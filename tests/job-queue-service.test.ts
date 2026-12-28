import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  cancelJob,
  claimJobs,
  completeJob,
  computeBackoffSeconds,
  enqueueJob,
  failJob,
  recoverExpiredLeases,
  renewJobLease,
  sanitizeJobError,
  type JobQueueDb,
} from "../src/lib/job-queue-service.ts";

const unusedDb = {
  $queryRaw: async () => {
    throw new Error("Banco não deveria ser consultado para entrada inválida.");
  },
} as unknown as JobQueueDb;

describe("[PB-069] Serviço de fila durável — regras puras e validação", () => {
  it("calcula backoff exponencial determinístico respeitando teto máximo", () => {
    assert.equal(computeBackoffSeconds(1, 30, 3600), 30);
    assert.equal(computeBackoffSeconds(2, 30, 3600), 60);
    assert.equal(computeBackoffSeconds(3, 30, 3600), 120);
    assert.equal(computeBackoffSeconds(4, 30, 3600), 240);
    assert.equal(computeBackoffSeconds(8, 30, 3600), 3600);
    assert.equal(computeBackoffSeconds(25, 10, 600), 600);
  });

  it("rejeita parâmetros fora de faixa em computeBackoffSeconds", () => {
    assert.throws(() => computeBackoffSeconds(0, 30, 3600), RangeError);
    assert.throws(() => computeBackoffSeconds(1.5, 30, 3600), RangeError);
    assert.throws(() => computeBackoffSeconds(1, 0, 3600), RangeError);
    assert.throws(() => computeBackoffSeconds(1, 30, 0), RangeError);
  });

  it("redige credenciais, tokens e normaliza tamanho em sanitizeJobError", () => {
    const raw = new Error(
      "Falha ao conectar em postgres://admin:segredo123@db.local/crm com Authorization: Bearer eyJhbGciOi.abc.def e password=minhasenha\nlinha2",
    );
    const sanitized = sanitizeJobError(raw);
    assert.doesNotMatch(sanitized, /segredo123/);
    assert.doesNotMatch(sanitized, /eyJhbGciOi/);
    assert.doesNotMatch(sanitized, /minhasenha/);
    assert.doesNotMatch(sanitized, /\n/);
    assert.match(sanitized, /\[redigido\]/);

    // JSON / chaves entre aspas
    const jsonSanitized = sanitizeJobError(
      '{"api_key":"re_secret123","token":"tok_999","client_secret":"cli_abc"}',
    );
    assert.doesNotMatch(jsonSanitized, /re_secret123|tok_999|cli_abc/);
    assert.equal(
      jsonSanitized,
      '{"api_key":"[redigido]","token":"[redigido]","client_secret":"[redigido]"}',
    );

    // Atribuição com valor entre aspas simples ou duplas
    const quotedAssignment = sanitizeJobError(
      `password="minhaSenha" secret='meu segredo'`,
    );
    assert.doesNotMatch(quotedAssignment, /minhaSenha|meu segredo/);
    assert.equal(quotedAssignment, `password="[redigido]" secret='[redigido]'`);

    // Headers com hífen e Authorization fora de Bearer/Basic
    const headerSanitized = sanitizeJobError(
      "Erro provedor x-api-key: sk_live_12345 Authorization: Token mysecret",
    );
    assert.doesNotMatch(headerSanitized, /sk_live_12345|mysecret/);
    assert.equal(
      headerSanitized,
      "Erro provedor x-api-key: [redigido] Authorization: [redigido]",
    );

    // JWT solto e prefixos de chaves de provedor (Resend, Stripe, SendGrid)
    const standaloneSecrets = sanitizeJobError(
      "JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.assinatura chave re_prod_987 sk_test_456 SG.sendgrid_key.123",
    );
    assert.doesNotMatch(
      standaloneSecrets,
      /eyJhbGciOiJIUzI1NiJ9|assinatura|re_prod_987|sk_test_456|SG\.sendgrid_key/,
    );
    assert.equal(
      standaloneSecrets,
      "JWT [redigido] chave [redigido] [redigido] [redigido]",
    );

    // Mensagem operacional sem segredos permanece intacta
    assert.equal(
      sanitizeJobError("Timeout ao entregar e-mail para o provedor SMTP."),
      "Timeout ao entregar e-mail para o provedor SMTP.",
    );

    const huge = "x".repeat(2500);
    assert.equal(sanitizeJobError(huge).length, 2000);
    assert.equal(
      sanitizeJobError(null),
      "Erro inesperado na execução do trabalho.",
    );
  });

  it("valida parâmetros antes de consultar o banco de dados", async () => {
    await assert.rejects(
      () => enqueueJob(unusedDb, { tipo: "TipoInvalido" }),
      RangeError,
    );
    await assert.rejects(
      () => enqueueJob(unusedDb, { tipo: "automacao.disparar", fila: "Fila Ruim" }),
      RangeError,
    );
    await assert.rejects(
      () =>
        enqueueJob(unusedDb, {
          tipo: "automacao.disparar",
          prioridade: -1,
        }),
      RangeError,
    );
    await assert.rejects(
      () =>
        enqueueJob(unusedDb, {
          tipo: "automacao.disparar",
          maxTentativas: 0,
        }),
      RangeError,
    );
    await assert.rejects(
      () =>
        enqueueJob(unusedDb, {
          tipo: "automacao.disparar",
          chaveDeduplicacao: "   ",
        }),
      RangeError,
    );
    await assert.rejects(
      () =>
        enqueueJob(unusedDb, {
          tipo: "automacao.disparar",
          correlacaoId: "nao-e-uuid",
        }),
      RangeError,
    );
    await assert.rejects(
      () =>
        enqueueJob(unusedDb, {
          tipo: "automacao.disparar",
          payload: [] as unknown as Record<string, unknown>,
        }),
      RangeError,
    );

    await assert.rejects(
      () => claimJobs(unusedDb, { workerId: "   " }),
      RangeError,
    );
    await assert.rejects(
      () => claimJobs(unusedDb, { workerId: "w1", limit: 0 }),
      RangeError,
    );
    await assert.rejects(
      () => claimJobs(unusedDb, { workerId: "w1", leaseMs: 500 }),
      RangeError,
    );
    await assert.rejects(
      () => claimJobs(unusedDb, { workerId: "w1", types: [] }),
      RangeError,
    );

    await assert.rejects(
      () => recoverExpiredLeases(unusedDb, { limit: 500 }),
      RangeError,
    );

    await assert.rejects(
      () =>
        renewJobLease(unusedDb, {
          jobId: "invalido",
          workerId: "w1",
          leaseToken: randomUUID(),
        }),
      RangeError,
    );
    await assert.rejects(
      () =>
        completeJob(unusedDb, {
          jobId: randomUUID(),
          workerId: "w1",
          leaseToken: randomUUID(),
          result: [] as unknown as Record<string, unknown>,
        }),
      RangeError,
    );
    await assert.rejects(
      () =>
        failJob(unusedDb, {
          jobId: randomUUID(),
          workerId: "w1",
          leaseToken: "invalido",
          error: "falha",
        }),
      RangeError,
    );
    await assert.rejects(
      () => cancelJob(unusedDb, { jobId: "invalido" }),
      RangeError,
    );
  });

  it("gera SQL parametrizado com FOR UPDATE OF f SKIP LOCKED e filtros opcionais", async () => {
    const captured: Array<{ strings: string[]; values: unknown[] }> = [];
    const spyDb = {
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        captured.push({ strings: [...strings], values });
        return [];
      },
    } as unknown as JobQueueDb;

    const ref = new Date("2026-12-28T15:00:00.000Z");
    await claimJobs(spyDb, {
      workerId: "worker-1",
      queue: "automacoes",
      types: ["automacao.disparar", "outbox.publicar"],
      limit: 5,
      leaseMs: 30_000,
      now: ref,
      recoverExpired: true,
    });

    assert.equal(captured.length, 2, "deve executar recuperação de lease seguida da coleta");
    const recoverSql = captured[0].strings.join("?");
    const claimSql = captured[1].strings.join("?");
    assert.match(recoverSql, /FOR UPDATE OF f SKIP LOCKED/);
    assert.match(recoverSql, /f\.situacao = 'processando'/);
    assert.match(claimSql, /FOR UPDATE OF f SKIP LOCKED/);
    assert.match(claimSql, /f\.situacao = 'pendente'/);
    assert.match(claimSql, /f\.tentativas < f\.max_tentativas/);
  });
});
