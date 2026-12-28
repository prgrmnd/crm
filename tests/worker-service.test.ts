import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import {
  buildOutboxJobDedupKey,
  claimOutboxMessages,
  failOutboxMessage,
  markOutboxPublished,
  recoverExpiredOutboxMessages,
  type OutboxDb,
} from "../src/lib/outbox-relay-service.ts";
import {
  createEmailCampaignTransport,
  createStructuredLogger,
  createWorkerRuntime,
  formatMonthlyCompetence,
  sanitizeLogData,
  type WorkerLogEntry,
} from "../src/lib/worker-service.ts";
import {
  EmailProviderError,
  type EmailProvider,
} from "../src/lib/email-provider.ts";
import { POST as runWorkerHttp } from "../src/app/api/internal/worker/run/route.ts";
import { proxy } from "../src/proxy.ts";

const unusedOutboxDb = {
  $queryRaw: async () => {
    throw new Error("Banco não deveria ser consultado para entrada inválida.");
  },
} as unknown as OutboxDb;

describe("[INFRA-03] Worker e Agendador — regras puras, sanitização e contratos", () => {
  it("sanitiza logs estruturados omitindo chaves sensíveis/PII e redigindo segredos em erros", () => {
    const entries: WorkerLogEntry[] = [];
    const logger = createStructuredLogger("worker-test-1", (entry) =>
      entries.push(entry),
    );

    logger.error(
      "worker.job.failed",
      {
        jobId: "11111111-1111-4111-8111-111111111111",
        tentativa: 2,
        password: "segredo-direto",
        token: "tok_abc",
        payload: { contatoEmail: "maria@exemplo.org" },
        email: "joao@exemplo.org",
        nested: {
          api_key: "re_secret_999",
          ok: true,
        },
        erro: new Error(
          'Falha SMTP Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.assinatura {"api_key":"re_live_123"} postgres://u:p@db/crm',
        ),
      },
      "22222222-2222-4222-8222-222222222222",
    );

    assert.equal(entries.length, 1);
    const serialized = JSON.stringify(entries[0]);
    assert.doesNotMatch(serialized, /segredo-direto/);
    assert.doesNotMatch(serialized, /tok_abc/);
    assert.doesNotMatch(serialized, /maria@exemplo\.org/);
    assert.doesNotMatch(serialized, /joao@exemplo\.org/);
    assert.doesNotMatch(serialized, /re_secret_999/);
    assert.doesNotMatch(serialized, /re_live_123/);
    assert.doesNotMatch(serialized, /eyJhbGciOiJIUzI1NiJ9/);
    assert.doesNotMatch(serialized, /u:p@db/);

    assert.equal(entries[0].data?.password, "[omitido]");
    assert.equal(entries[0].data?.payload, "[omitido]");
    assert.equal(entries[0].data?.email, "[omitido]");
    assert.equal(
      (entries[0].data?.nested as Record<string, unknown>)?.api_key,
      "[omitido]",
    );
    assert.equal(entries[0].data?.tentativa, 2);
    assert.equal(sanitizeLogData(null), undefined);
  });

  it("deriva competência mensal no fuso America/Sao_Paulo sem erro na virada UTC", () => {
    // 2026-12-01T01:30:00Z ainda é 2026-11-30 22:30 em America/Sao_Paulo (-03:00).
    assert.equal(
      formatMonthlyCompetence(new Date("2026-12-01T01:30:00.000Z")),
      "2026-11",
    );
    // 2026-12-01T03:00:00Z já é 2026-12-01 00:00 em America/Sao_Paulo.
    assert.equal(
      formatMonthlyCompetence(new Date("2026-12-01T03:00:00.000Z")),
      "2026-12",
    );
  });

  it("adapta EmailProvider para CampaignTransport diferenciando erro transitório, definitivo e abort", async () => {
    const okProvider: EmailProvider = {
      driver: "api",
      async send() {
        return {
          driver: "api",
          providerMessageId: "msg-123",
          acceptedAt: "2026-12-28T14:00:00.000Z",
          simulated: false,
        };
      },
    };
    const okTransport = createEmailCampaignTransport(okProvider);
    const okResult = await okTransport.send({
      to: "doador@exemplo.org",
      subject: "Assunto",
      text: "Corpo",
      idempotencyKey: "idem-1",
      correlationId: randomUUID(),
    });
    assert.deepEqual(okResult, {
      driver: "api",
      providerMessageId: "msg-123",
      acceptedAt: "2026-12-28T14:00:00.000Z",
      simulated: false,
    });

    const aborted = new AbortController();
    aborted.abort();
    const abortedResult = await okTransport.send({
      to: "doador@exemplo.org",
      subject: "Assunto",
      text: "Corpo",
      idempotencyKey: "idem-2",
      correlationId: randomUUID(),
      signal: aborted.signal,
    });
    assert.deepEqual(abortedResult, { rejected: true, transient: true });

    const transientProvider: EmailProvider = {
      driver: "smtp",
      async send() {
        throw new EmailProviderError("SMTP_TEMP", "421 try again", {
          transient: true,
        });
      },
    };
    assert.deepEqual(
      await createEmailCampaignTransport(transientProvider).send({
        to: "a@b.org",
        subject: "S",
        text: "T",
        idempotencyKey: "k",
        correlationId: randomUUID(),
      }),
      { rejected: true, transient: true },
    );

    const fatalProvider: EmailProvider = {
      driver: "api",
      async send() {
        throw new EmailProviderError("INVALID_RECIPIENT", "550 rejected", {
          transient: false,
        });
      },
    };
    assert.deepEqual(
      await createEmailCampaignTransport(fatalProvider).send({
        to: "a@b.org",
        subject: "S",
        text: "T",
        idempotencyKey: "k",
        correlationId: randomUUID(),
      }),
      { rejected: true, transient: false },
    );
  });

  it("valida parâmetros da Outbox antes do banco e gera SQL com FOR UPDATE OF c SKIP LOCKED", async () => {
    assert.throws(() => buildOutboxJobDedupKey("invalido"), RangeError);
    await assert.rejects(
      () => recoverExpiredOutboxMessages(unusedOutboxDb, { limit: 0 }),
      RangeError,
    );
    await assert.rejects(
      () => claimOutboxMessages(unusedOutboxDb, { leaseMs: 500 }),
      RangeError,
    );
    await assert.rejects(
      () => markOutboxPublished(unusedOutboxDb, { messageId: "invalido" }),
      RangeError,
    );
    await assert.rejects(
      () =>
        failOutboxMessage(unusedOutboxDb, {
          messageId: "invalido",
          error: "falha",
        }),
      RangeError,
    );

    const captured: string[] = [];
    const spyDb = {
      $queryRaw: async (strings: TemplateStringsArray) => {
        captured.push(strings.join("?"));
        return [];
      },
    } as unknown as OutboxDb;

    await claimOutboxMessages(spyDb, {
      limit: 10,
      leaseMs: 30_000,
      recoverExpired: true,
      now: new Date("2026-12-28T15:00:00.000Z"),
    });

    assert.equal(captured.length, 2);
    assert.match(captured[0], /FOR UPDATE OF c SKIP LOCKED/);
    assert.match(captured[0], /c\.situacao = 'processando'/);
    assert.match(captured[1], /FOR UPDATE OF c SKIP LOCKED/);
    assert.match(captured[1], /c\.situacao = 'pendente'/);
  });

  it("runtime executa encerramento gracioso aguardando o ciclo em andamento terminar sem iniciar outro", async () => {
    let cycleCalls = 0;
    let releaseJob!: () => void;
    let jobStarted!: () => void;
    const waitStarted = new Promise<void>((resolve) => {
      jobStarted = resolve;
    });
    const holdJob = new Promise<void>((resolve) => {
      releaseJob = resolve;
    });

    const jobId = randomUUID();
    const leaseToken = randomUUID();
    const corrId = randomUUID();
    let completedInDb = false;

    const fakePrisma = {
      $queryRaw: async (strings: TemplateStringsArray) => {
        const sql = strings.join("?");
        if (
          sql.includes("UPDATE fila_trabalhos") &&
          sql.includes("f.situacao = 'pendente'")
        ) {
          cycleCalls += 1;
          if (cycleCalls > 1) return [];
          const nowIso = new Date().toISOString();
          return [
            {
              id: jobId,
              criado_em: nowIso,
              atualizado_em: nowIso,
              tipo: "teste.longo",
              fila: "padrao",
              prioridade: 100,
              situacao: "processando",
              payload: {},
              chave_deduplicacao: null,
              evento_dominio_id: null,
              correlacao_id: corrId,
              tentativas: 1,
              max_tentativas: 3,
              backoff_base_segundos: 10,
              disponivel_em: nowIso,
              reservado_por: "worker-graceful",
              reservado_em: nowIso,
              lease_ate: new Date(Date.now() + 60_000).toISOString(),
              lease_token: leaseToken,
              concluido_em: null,
              falhou_em: null,
              cancelado_em: null,
              ultimo_erro: null,
              resultado: null,
            },
          ];
        }
        if (sql.includes("situacao = 'concluido'")) {
          completedInDb = true;
          const nowIso = new Date().toISOString();
          return [
            {
              id: jobId,
              criado_em: nowIso,
              atualizado_em: nowIso,
              tipo: "teste.longo",
              fila: "padrao",
              prioridade: 100,
              situacao: "concluido",
              payload: {},
              chave_deduplicacao: null,
              evento_dominio_id: null,
              correlacao_id: corrId,
              tentativas: 1,
              max_tentativas: 3,
              backoff_base_segundos: 10,
              disponivel_em: nowIso,
              reservado_por: null,
              reservado_em: null,
              lease_ate: null,
              lease_token: null,
              concluido_em: nowIso,
              falhou_em: null,
              cancelado_em: null,
              ultimo_erro: null,
              resultado: { ok: true },
            },
          ];
        }
        return [];
      },
    } as unknown as Parameters<typeof createWorkerRuntime>[0];

    const logs: WorkerLogEntry[] = [];
    const runtime = createWorkerRuntime(fakePrisma, {
      workerId: "worker-graceful",
      pollIntervalMs: 50,
      shutdownTimeoutMs: 5_000,
      enableOutboxRelay: false,
      enableCampaignScheduler: false,
      enableImportScheduler: false,
      enableDelinquencyScheduler: false,
      logger: createStructuredLogger("worker-graceful", (e) => logs.push(e)),
      handlers: {
        "teste.longo": async () => {
          jobStarted();
          await holdJob;
          return { ok: true };
        },
      },
    });

    const startPromise = runtime.start();
    await waitStarted;
    assert.equal(runtime.isRunning(), true);

    const stopPromise = runtime.stop("SIGTERM");
    assert.equal(runtime.isStopping(), true);
    assert.equal(completedInDb, false, "stop() deve aguardar job em andamento");

    releaseJob();
    await Promise.all([stopPromise, startPromise]);

    assert.equal(completedInDb, true);
    assert.equal(cycleCalls, 1, "não deve iniciar novo ciclo após SIGTERM");
    assert.equal(runtime.isRunning(), false);
    assert.ok(logs.some((l) => l.event === "worker.runtime.stopping"));
    assert.ok(logs.some((l) => l.event === "worker.runtime.stopped"));
  });
});

describe("[INFRA-03] Endpoint HTTP protegido POST /api/internal/worker/run", () => {
  it("impõe 503 sem segredo, 401 sem/com segredo inválido, 503 sem DB, 400/413 e headers no-store + correlation-id", async () => {
    const prevSecret = process.env.CRM_WORKER_SECRET;
    const prevDb = process.env.DATABASE_URL;
    try {
      delete process.env.CRM_WORKER_SECRET;
      delete process.env.DATABASE_URL;

      // 1. Sem CRM_WORKER_SECRET -> 503 WORKER_NOT_CONFIGURED
      const resNotConfigured = await runWorkerHttp(
        new NextRequest("http://localhost/api/internal/worker/run", {
          method: "POST",
        }),
      );
      assert.equal(resNotConfigured.status, 503);
      assert.equal(resNotConfigured.headers.get("cache-control"), "no-store");
      assert.ok(resNotConfigured.headers.get("x-correlation-id"));
      assert.equal((await resNotConfigured.json()).code, "WORKER_NOT_CONFIGURED");

      // 2. Com segredo configurado, sem header -> 401
      process.env.CRM_WORKER_SECRET = "segredo-super-forte-cron-123";
      const resMissingAuth = await runWorkerHttp(
        new NextRequest("http://localhost/api/internal/worker/run", {
          method: "POST",
        }),
      );
      assert.equal(resMissingAuth.status, 401);
      assert.equal(resMissingAuth.headers.get("cache-control"), "no-store");
      assert.ok(resMissingAuth.headers.get("x-correlation-id"));

      // 3. Com segredo errado -> 401
      const resWrongAuth = await runWorkerHttp(
        new NextRequest("http://localhost/api/internal/worker/run", {
          method: "POST",
          headers: { authorization: "Bearer errado" },
        }),
      );
      assert.equal(resWrongAuth.status, 401);

      // 4. Com segredo válido, mas sem DATABASE_URL -> 503 DATABASE_NOT_CONFIGURED
      const resNoDb = await runWorkerHttp(
        new NextRequest("http://localhost/api/internal/worker/run", {
          method: "POST",
          headers: { authorization: "Bearer segredo-super-forte-cron-123" },
        }),
      );
      assert.equal(resNoDb.status, 503);
      assert.equal(resNoDb.headers.get("cache-control"), "no-store");
      assert.equal((await resNoDb.json()).code, "DATABASE_NOT_CONFIGURED");

      // 5. Com DATABASE_URL definida, payload malformado -> 400
      process.env.DATABASE_URL = "postgresql://user:pass@127.0.0.1:5432/db";
      const resBadJson = await runWorkerHttp(
        new NextRequest("http://localhost/api/internal/worker/run", {
          method: "POST",
          headers: {
            "x-worker-secret": "segredo-super-forte-cron-123",
            "content-type": "application/json",
          },
          body: "{invalido",
        }),
      );
      assert.equal(resBadJson.status, 400);
      assert.equal(resBadJson.headers.get("cache-control"), "no-store");

      // 6. Parâmetro fora da faixa -> 400 INVALID_PARAMETERS
      const resBadParam = await runWorkerHttp(
        new NextRequest("http://localhost/api/internal/worker/run", {
          method: "POST",
          headers: {
            "x-worker-secret": "segredo-super-forte-cron-123",
            "content-type": "application/json",
          },
          body: JSON.stringify({ batchSize: 999 }),
        }),
      );
      assert.equal(resBadParam.status, 400);
      assert.equal((await resBadParam.json()).code, "INVALID_PARAMETERS");

      // 7. Payload acima do limite -> 413 PAYLOAD_TOO_LARGE
      const resTooLarge = await runWorkerHttp(
        new NextRequest("http://localhost/api/internal/worker/run", {
          method: "POST",
          headers: {
            "x-worker-secret": "segredo-super-forte-cron-123",
            "content-type": "application/json",
          },
          body: JSON.stringify({ junk: "a".repeat(9_000) }),
        }),
      );
      assert.equal(resTooLarge.status, 413);
      assert.equal((await resTooLarge.json()).code, "PAYLOAD_TOO_LARGE");

      // 8. Proxy bloqueia cross-site de navegador (403) e libera server-to-server
      const crossSiteRes = proxy(
        new NextRequest("http://localhost/api/internal/worker/run", {
          method: "POST",
          headers: {
            host: "localhost",
            origin: "https://evil.example",
          },
        }),
      );
      assert.equal(crossSiteRes.status, 403);

      const serverToServerRes = proxy(
        new NextRequest("http://localhost/api/internal/worker/run", {
          method: "POST",
          headers: {
            host: "localhost",
            authorization: "Bearer segredo-super-forte-cron-123",
          },
        }),
      );
      assert.notEqual(serverToServerRes.status, 403);
    } finally {
      if (prevSecret === undefined) delete process.env.CRM_WORKER_SECRET;
      else process.env.CRM_WORKER_SECRET = prevSecret;
      if (prevDb === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDb;
    }
  });
});
