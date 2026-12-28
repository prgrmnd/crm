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
  buildCampaignJobDedupKey,
  buildImportJobDedupKey,
  CAMPAIGN_JOB_TYPE,
  createEmailCampaignTransport,
  createStructuredLogger,
  createWorkerRuntime,
  formatMonthlyCompetence,
  IMPORT_JOB_TYPE,
  NonRetryableJobError,
  runWorkerCycle,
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

    // Fencing por tentativa em markOutboxPublished e failOutboxMessage
    const fencedQueries: string[] = [];
    const fencedDb = {
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const flattened = strings
          .map((part, idx) => {
            const v = values[idx];
            if (v && typeof v === "object" && "strings" in v) {
              return part + (v as { strings: string[] }).strings.join("?");
            }
            return part;
          })
          .join("?");
        fencedQueries.push(flattened);
        return [];
      },
    } as unknown as OutboxDb;

    await markOutboxPublished(fencedDb, {
      messageId: randomUUID(),
      expectedAttempt: 2,
    });
    await failOutboxMessage(fencedDb, {
      messageId: randomUUID(),
      expectedAttempt: 2,
      error: "timeout",
    });
    assert.match(fencedQueries[0], /AND c\.tentativas =/);
    assert.match(fencedQueries[1], /AND c\.tentativas =/);
  });

  it("runtime executa encerramento gracioso (SIGINT/SIGTERM), propaga AbortSignal e não abandona jobs reservados", async () => {
    let claimCount = 0;
    let releaseJob1!: () => void;
    let job1Started!: () => void;
    let observedSignalAborted = false;
    let completeNowParam: unknown = "unset";
    const waitStarted = new Promise<void>((resolve) => {
      job1Started = resolve;
    });
    const holdJob1 = new Promise<void>((resolve) => {
      releaseJob1 = resolve;
    });

    const job1Id = randomUUID();
    const job2Id = randomUUID();
    const leaseToken1 = randomUUID();
    const corrId = randomUUID();
    let completedJob1 = false;
    let job2Started = false;

    const makeRow = (id: string, situacao: string, leaseToken: string | null) => {
      const nowIso = new Date().toISOString();
      return {
        id,
        criado_em: nowIso,
        atualizado_em: nowIso,
        tipo: "teste.longo",
        fila: "padrao",
        prioridade: 100,
        situacao,
        payload: {},
        chave_deduplicacao: null,
        evento_dominio_id: null,
        correlacao_id: corrId,
        tentativas: 1,
        max_tentativas: 3,
        backoff_base_segundos: 10,
        disponivel_em: nowIso,
        reservado_por: situacao === "processando" ? "worker-graceful" : null,
        reservado_em: situacao === "processando" ? nowIso : null,
        lease_ate:
          situacao === "processando"
            ? new Date(Date.now() + 60_000).toISOString()
            : null,
        lease_token: leaseToken,
        concluido_em: situacao === "concluido" ? nowIso : null,
        falhou_em: null,
        cancelado_em: null,
        ultimo_erro: null,
        resultado: situacao === "concluido" ? { ok: true } : null,
      };
    };

    const fakePrisma = {
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        if (
          sql.includes("UPDATE fila_trabalhos") &&
          sql.includes("f.situacao = 'pendente'")
        ) {
          claimCount += 1;
          if (claimCount === 1) return [makeRow(job1Id, "processando", leaseToken1)];
          if (claimCount === 2) return [makeRow(job2Id, "processando", randomUUID())];
          return [];
        }
        if (sql.includes("situacao = 'concluido'")) {
          completedJob1 = true;
          completeNowParam = values[0];
          return [makeRow(job1Id, "concluido", null)];
        }
        return [];
      },
    } as unknown as Parameters<typeof createWorkerRuntime>[0];

    const logs: WorkerLogEntry[] = [];
    const runtime = createWorkerRuntime(fakePrisma, {
      workerId: "worker-graceful",
      batchSize: 5,
      pollIntervalMs: 50,
      shutdownTimeoutMs: 5_000,
      enableOutboxRelay: false,
      enableCampaignScheduler: false,
      enableImportScheduler: false,
      enableDelinquencyScheduler: false,
      logger: createStructuredLogger("worker-graceful", (e) => logs.push(e)),
      handlers: {
        "teste.longo": async (ctx) => {
          if (ctx.job.id === job2Id) {
            job2Started = true;
            return { ok: true };
          }
          ctx.signal.addEventListener("abort", () => {
            observedSignalAborted = true;
          });
          job1Started();
          await holdJob1;
          observedSignalAborted = observedSignalAborted || ctx.signal.aborted;
          return { ok: true };
        },
      },
    });

    const startPromise = runtime.start();
    await waitStarted;
    assert.equal(runtime.isRunning(), true);
    assert.equal(claimCount, 1, "deve reservar 1 job por vez via claimNextJob");

    const stopPromise = runtime.stop("SIGINT");
    assert.equal(runtime.isStopping(), true);
    assert.equal(observedSignalAborted, true, "stop() deve abortar cycleSignal imediatamente");
    assert.equal(completedJob1, false, "stop() deve aguardar job em andamento");

    releaseJob1();
    await Promise.all([stopPromise, startPromise]);

    assert.equal(completedJob1, true);
    assert.equal(
      completeNowParam,
      null,
      "em runtime real sem nowProvider, completeJob deve usar clock_timestamp() (now = null)",
    );
    assert.equal(claimCount, 1, "não deve reservar o 2º job após SIGINT");
    assert.equal(job2Started, false);
    assert.equal(runtime.isRunning(), false);
    assert.ok(logs.some((l) => l.event === "worker.runtime.stopping"));
    assert.ok(logs.some((l) => l.event === "worker.runtime.stopped"));
  });

  it("renova lease periodicamente via heartbeat, detecta leaseLost e diferencia erro transitório vs. definitivo", async () => {
    const now = new Date("2026-12-28T15:00:00.000Z");
    const corrId = randomUUID();

    // 1. Heartbeat renewJobLease em execução longa + detecção de leaseLost em completeJob
    const longJobId = randomUUID();
    const longToken = randomUUID();
    let renewCalls = 0;
    let claimStep = 0;

    const makeProcessingRow = (id: string, tipo: string, token: string, tentativas = 1, maxTentativas = 3) => ({
      id,
      criado_em: now.toISOString(),
      atualizado_em: now.toISOString(),
      tipo,
      fila: "padrao",
      prioridade: 100,
      situacao: "processando",
      payload: {},
      chave_deduplicacao: null,
      evento_dominio_id: null,
      correlacao_id: corrId,
      tentativas,
      max_tentativas: maxTentativas,
      backoff_base_segundos: 10,
      disponivel_em: now.toISOString(),
      reservado_por: "worker-hb",
      reservado_em: now.toISOString(),
      lease_ate: new Date(now.getTime() + 1_000).toISOString(),
      lease_token: token,
      concluido_em: null,
      falhou_em: null,
      cancelado_em: null,
      ultimo_erro: null,
      resultado: null,
    });

    const hbLogs: WorkerLogEntry[] = [];
    const hbPrisma = {
      $queryRaw: async (strings: TemplateStringsArray) => {
        const sql = strings.join("?");
        if (sql.includes("f.situacao = 'pendente'") && sql.includes("FOR UPDATE OF f SKIP LOCKED")) {
          claimStep += 1;
          if (claimStep === 1) return [makeProcessingRow(longJobId, "teste.heartbeat", longToken)];
          return [];
        }
        if (sql.includes("lease_ate = GREATEST")) {
          renewCalls += 1;
          return [makeProcessingRow(longJobId, "teste.heartbeat", longToken)];
        }
        if (sql.includes("situacao = 'concluido'")) {
          // Simula que outro worker retomou o lease antes do completeJob
          return [];
        }
        return [];
      },
    } as unknown as Parameters<typeof runWorkerCycle>[0];

    const hbRes = await runWorkerCycle(hbPrisma, {
      workerId: "worker-hb",
      leaseMs: 1_000, // heartbeat a cada 500ms
      batchSize: 2,
      enableOutboxRelay: false,
      enableCampaignScheduler: false,
      enableImportScheduler: false,
      enableDelinquencyScheduler: false,
      logger: createStructuredLogger("worker-hb", (e) => hbLogs.push(e)),
      handlers: {
        "teste.heartbeat": async () => {
          await new Promise((r) => setTimeout(r, 650));
          return { done: true };
        },
      },
    });

    assert.ok(renewCalls >= 1, `esperava ao menos 1 renovação de lease (recebeu ${renewCalls})`);
    assert.equal(hbRes.queue.claimed, 1);
    assert.equal(hbRes.queue.completed, 0);
    assert.equal(hbRes.queue.leaseLost, 1);
    assert.ok(hbLogs.some((l) => l.event === "worker.job.lease_lost_on_complete"));

    // 2. Erro transitório -> retry com backoff (retried: 1); tentativa final / NonRetryable -> deadLettered: 1
    const retryJobId = randomUUID();
    const deadJobId = randomUUID();
    let failStep = 0;
    const failCalls: Array<{ retryable: unknown; errorText: unknown }> = [];

    const failPrisma = {
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        if (sql.includes("f.situacao = 'pendente'") && sql.includes("FOR UPDATE OF f SKIP LOCKED")) {
          failStep += 1;
          if (failStep === 1) return [makeProcessingRow(retryJobId, "teste.transitorio", randomUUID(), 1, 3)];
          if (failStep === 2) return [makeProcessingRow(deadJobId, "teste.definitivo", randomUUID(), 3, 3)];
          return [];
        }
        if (sql.includes("ultimo_erro =") && sql.includes("f.lease_token =")) {
          const isRetry = Boolean(values[1]);
          failCalls.push({ retryable: isRetry, errorText: values[6] });
          const nextStatus = isRetry && failStep === 1 ? "pendente" : "falhou";
          return [
            {
              ...makeProcessingRow(
                failStep === 1 ? retryJobId : deadJobId,
                failStep === 1 ? "teste.transitorio" : "teste.definitivo",
                null as unknown as string,
                failStep === 1 ? 1 : 3,
                3,
              ),
              situacao: nextStatus,
              reservado_por: null,
              reservado_em: null,
              lease_ate: null,
              lease_token: null,
              disponivel_em: new Date(now.getTime() + 10_000).toISOString(),
              falhou_em: nextStatus === "falhou" ? now.toISOString() : null,
              ultimo_erro: String(values[7]),
            },
          ];
        }
        return [];
      },
    } as unknown as Parameters<typeof runWorkerCycle>[0];

    const failRes = await runWorkerCycle(failPrisma, {
      workerId: "worker-fail",
      now,
      batchSize: 5,
      enableOutboxRelay: false,
      enableCampaignScheduler: false,
      enableImportScheduler: false,
      enableDelinquencyScheduler: false,
      handlers: {
        "teste.transitorio": async () => {
          throw new Error("Timeout temporário api_key=re_leak_999");
        },
        "teste.definitivo": async () => {
          throw new NonRetryableJobError("Payload inválido");
        },
      },
    });

    assert.equal(failRes.queue.claimed, 2);
    assert.equal(failRes.queue.retried, 1);
    assert.equal(failRes.queue.deadLettered, 1);
    assert.equal(failRes.queue.failed, 2);
    assert.equal(failCalls[0].retryable, true);
    assert.doesNotMatch(String(failCalls[0].errorText), /re_leak_999/);
    assert.equal(failCalls[1].retryable, false);
  });

  it("agendadores de campanha e importação versionam chaveDeduplicacao por tentativa e reagendam retomada sem starvation", async () => {
    const agendaId = randomUUID();
    const importId = randomUUID();
    const dueAt = new Date("2026-12-28T15:00:00.000Z");

    assert.equal(
      buildCampaignJobDedupKey(agendaId, dueAt, 0),
      `campanha:${agendaId}:2026-12-28T15:00:00.000Z:t0`,
    );
    assert.equal(
      buildCampaignJobDedupKey(agendaId, dueAt, 2),
      `campanha:${agendaId}:2026-12-28T15:00:00.000Z:t2`,
    );
    assert.equal(
      buildImportJobDedupKey(importId, 0),
      `importacao:${importId}:t0`,
    );
    assert.equal(
      buildImportJobDedupKey(importId, 1),
      `importacao:${importId}:t1`,
    );

    const enqueuedKeys: string[] = [];
    const claimedJobsQueue: Array<Record<string, unknown>> = [];
    const jobTransitions: Array<{ tipo: string; action: string }> = [];

    const fakePrisma = {
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        // 1. scheduleDueCampaigns retorna agenda com tentativas_ocorrencia = 1
        if (sql.includes("FROM campanhas AS c") && sql.includes("tentativas_ocorrencia")) {
          return [{ id: agendaId, proxima_execucao_em: dueAt, tentativas_ocorrencia: 1 }];
        }
        // 2. schedulePendingImports retorna lote com lease expirado e tentativas = 2
        if (sql.includes("FROM importacoes_contatos AS i")) {
          return [{ id: importId, tentativas: 2 }];
        }
        // 3. enqueueJob
        if (sql.includes("INSERT INTO fila_trabalhos")) {
          const tipo = String(values[0]);
          const dedupKey = String(values[4]);
          enqueuedKeys.push(dedupKey);
          const row = {
            id: randomUUID(),
            criado_em: dueAt.toISOString(),
            atualizado_em: dueAt.toISOString(),
            tipo,
            fila: String(values[1]),
            prioridade: Number(values[2]),
            situacao: "pendente",
            payload: JSON.parse(String(values[3])),
            chave_deduplicacao: dedupKey,
            evento_dominio_id: null,
            correlacao_id: String(values[6]),
            tentativas: 0,
            max_tentativas: 5,
            backoff_base_segundos: 30,
            disponivel_em: dueAt.toISOString(),
            reservado_por: null,
            reservado_em: null,
            lease_ate: null,
            lease_token: null,
            concluido_em: null,
            falhou_em: null,
            cancelado_em: null,
            ultimo_erro: null,
            resultado: null,
          };
          claimedJobsQueue.push(row);
          return [row];
        }
        // 4. claimNextJob
        if (sql.includes("f.situacao = 'pendente'") && sql.includes("FOR UPDATE OF f SKIP LOCKED")) {
          const next = claimedJobsQueue.shift();
          if (!next) return [];
          return [
            {
              ...next,
              situacao: "processando",
              tentativas: 1,
              reservado_por: "worker-sched",
              reservado_em: dueAt.toISOString(),
              lease_ate: new Date(dueAt.getTime() + 60_000).toISOString(),
              lease_token: randomUUID(),
            },
          ];
        }
        // 5. Re-verificação de status do lote de importação quando importProcessor retorna null
        if (sql.includes("SELECT status") && sql.includes("FROM importacoes_contatos")) {
          return [{ status: "processando" }];
        }
        // 6. failJob (retomada com backoff, NÃO concluido!)
        if (sql.includes("ultimo_erro =") && sql.includes("f.lease_token =")) {
          const jobId = String(values[7]);
          jobTransitions.push({ tipo: jobId, action: "retried" });
          return [
            {
              id: jobId,
              criado_em: dueAt.toISOString(),
              atualizado_em: dueAt.toISOString(),
              tipo: CAMPAIGN_JOB_TYPE,
              fila: "campanhas",
              prioridade: 40,
              situacao: "pendente",
              payload: {},
              chave_deduplicacao: null,
              evento_dominio_id: null,
              correlacao_id: randomUUID(),
              tentativas: 1,
              max_tentativas: 5,
              backoff_base_segundos: 30,
              disponivel_em: new Date(dueAt.getTime() + 30_000).toISOString(),
              reservado_por: null,
              reservado_em: null,
              lease_ate: null,
              lease_token: null,
              concluido_em: null,
              falhou_em: null,
              cancelado_em: null,
              ultimo_erro: String(values[7]),
              resultado: null,
            },
          ];
        }
        return [];
      },
    } as unknown as Parameters<typeof runWorkerCycle>[0];

    const res = await runWorkerCycle(fakePrisma, {
      workerId: "worker-sched",
      now: dueAt,
      batchSize: 5,
      enableOutboxRelay: false,
      enableCampaignScheduler: true,
      enableImportScheduler: true,
      enableDelinquencyScheduler: false,
      // Campanha retorna pending > 0 (envio transitório falhou) -> deve ir para retry (failJob), NÃO concluido!
      campaignExecutor: async () => ({
        agendaId,
        occurrenceId: randomUUID(),
        status: "processando",
        ignored: 0,
        pending: 2,
        failed: 0,
      }),
      // Importação retorna null por contenção transitória enquanto lote ainda está 'processando' -> retry!
      importProcessor: async () => null,
    });

    assert.deepEqual(enqueuedKeys, [
      `campanha:${agendaId}:2026-12-28T15:00:00.000Z:t1`,
      `importacao:${importId}:t2`,
    ]);
    assert.equal(res.scheduler.campaignsEnqueued, 1);
    assert.equal(res.scheduler.importsEnqueued, 1);
    assert.equal(res.queue.claimed, 2);
    assert.equal(res.queue.completed, 0, "nenhum trabalho com retomada pendente deve ser queimado como concluido");
    assert.equal(res.queue.retried, 2);
    assert.equal(jobTransitions.length, 2);
  });

  it("modo --once (runOnce) propaga AbortSignal ao receber stop('SIGTERM') e aguarda activeCycle", async () => {
    let started!: () => void;
    let release!: () => void;
    let abortedInOnce = false;
    const waitStarted = new Promise<void>((r) => {
      started = r;
    });
    const hold = new Promise<void>((r) => {
      release = r;
    });

    const jobId = randomUUID();
    const token = randomUUID();
    const nowIso = new Date().toISOString();
    let claims = 0;

    const fakePrisma = {
      $queryRaw: async (strings: TemplateStringsArray) => {
        const sql = strings.join("?");
        if (sql.includes("f.situacao = 'pendente'") && sql.includes("FOR UPDATE OF f SKIP LOCKED")) {
          claims += 1;
          if (claims > 1) return [];
          return [
            {
              id: jobId,
              criado_em: nowIso,
              atualizado_em: nowIso,
              tipo: "teste.once",
              fila: "padrao",
              prioridade: 100,
              situacao: "processando",
              payload: {},
              chave_deduplicacao: null,
              evento_dominio_id: null,
              correlacao_id: randomUUID(),
              tentativas: 1,
              max_tentativas: 3,
              backoff_base_segundos: 10,
              disponivel_em: nowIso,
              reservado_por: "worker-once",
              reservado_em: nowIso,
              lease_ate: new Date(Date.now() + 60_000).toISOString(),
              lease_token: token,
              concluido_em: null,
              falhou_em: null,
              cancelado_em: null,
              ultimo_erro: null,
              resultado: null,
            },
          ];
        }
        if (sql.includes("situacao = 'concluido'")) {
          return [
            {
              id: jobId,
              criado_em: nowIso,
              atualizado_em: nowIso,
              tipo: "teste.once",
              fila: "padrao",
              prioridade: 100,
              situacao: "concluido",
              payload: {},
              chave_deduplicacao: null,
              evento_dominio_id: null,
              correlacao_id: randomUUID(),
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

    const runtime = createWorkerRuntime(fakePrisma, {
      workerId: "worker-once",
      batchSize: 5,
      shutdownTimeoutMs: 5_000,
      enableOutboxRelay: false,
      enableCampaignScheduler: false,
      enableImportScheduler: false,
      enableDelinquencyScheduler: false,
      handlers: {
        "teste.once": async (ctx) => {
          ctx.signal.addEventListener("abort", () => {
            abortedInOnce = true;
          });
          started();
          await hold;
          return { ok: true };
        },
      },
    });

    const oncePromise = runtime.runOnce();
    await waitStarted;

    const stopPromise = runtime.stop("SIGTERM");
    assert.equal(abortedInOnce, true);

    release();
    const [summary] = await Promise.all([oncePromise, stopPromise]);
    assert.equal(summary.queue.claimed, 1);
    assert.equal(summary.queue.completed, 1);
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
