import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../src/generated/prisma/client.ts";
import { enqueueJob } from "../src/lib/job-queue-service.ts";
import {
  buildOutboxJobDedupKey,
  claimOutboxMessages,
  failOutboxMessage,
  markOutboxPublished,
  recoverExpiredOutboxMessages,
} from "../src/lib/outbox-relay-service.ts";
import {
  createStructuredLogger,
  createWorkerRuntime,
  formatMonthlyCompetence,
  NonRetryableJobError,
  runWorkerCycle,
  scheduleMonthlyDelinquencyCheck,
  type WorkerLogEntry,
} from "../src/lib/worker-service.ts";

const execFileAsync = promisify(execFile);
const DB_URL = process.env.DATABASE_URL_TEST;

function createPrismaForTest(connectionString: string) {
  const adapter = new PrismaPg({ connectionString });
  return new PrismaClient({ adapter });
}

function uniqueQueue(prefix: string) {
  return `${prefix}_${randomUUID().slice(0, 8)}`;
}

async function cleanupJobsByQueue(prisma: PrismaClient, queue: string) {
  await prisma.$executeRaw`
    UPDATE fila_trabalhos
    SET
      situacao = 'cancelado',
      cancelado_em = CURRENT_TIMESTAMP,
      reservado_por = NULL,
      reservado_em = NULL,
      lease_ate = NULL,
      lease_token = NULL
    WHERE fila = ${queue}::varchar
      AND situacao IN ('pendente', 'processando')
  `;
  await prisma.$executeRaw`
    DELETE FROM fila_trabalhos
    WHERE fila = ${queue}::varchar
  `;
}

async function cleanupJobByDedupKey(prisma: PrismaClient, dedupKey: string) {
  await prisma.$executeRaw`
    UPDATE fila_trabalhos
    SET
      situacao = 'cancelado',
      cancelado_em = CURRENT_TIMESTAMP,
      reservado_por = NULL,
      reservado_em = NULL,
      lease_ate = NULL,
      lease_token = NULL
    WHERE chave_deduplicacao = ${dedupKey}::varchar
      AND situacao IN ('pendente', 'processando')
  `;
  await prisma.$executeRaw`
    DELETE FROM fila_trabalhos
    WHERE chave_deduplicacao = ${dedupKey}::varchar
  `;
}

async function publishOutboxMessagesForTest(
  prisma: PrismaClient,
  eventoIds: string[],
) {
  if (eventoIds.length === 0) return;
  for (const eventoId of eventoIds) {
    await prisma.$executeRaw`
      UPDATE caixa_saida
      SET
        situacao = 'publicado',
        publicado_em = COALESCE(publicado_em, CURRENT_TIMESTAMP),
        bloqueado_ate = NULL
      WHERE evento_id = ${eventoId}::uuid
        AND situacao IN ('pendente', 'processando', 'falhou')
    `;
  }
}

describe(
  "[INFRA-03] Processo Worker e Agendador — integração PostgreSQL",
  {
    skip:
      !DB_URL &&
      "Configure DATABASE_URL_TEST para executar testes de integração PostgreSQL.",
  },
  () => {
    let prisma: PrismaClient;

    before(() => {
      prisma = createPrismaForTest(DB_URL!);
    });

    after(async () => {
      await prisma.$disconnect();
    });

    it("consome caixa_saida concorrentemente com FOR UPDATE SKIP LOCKED sem duplicidade nem bloqueio", async () => {
      const eventoIds: string[] = [];
      const baseTime = new Date("2026-12-28T16:00:00.000Z");

      try {
        for (let i = 0; i < 4; i++) {
          const ev = await prisma.eventoDominio.create({
            data: {
              tipo: "captacao.pos_cadastro_concluido",
              agregadoTipo: "Contato",
              agregadoId: randomUUID(),
              atorTipo: "sistema",
              correlacaoId: randomUUID(),
              chaveDeduplicacao: `infra03:skip:${randomUUID()}`,
              payload: { indice: i, situacao: "concluida" },
            },
          });
          eventoIds.push(ev.id);
        }

        // Garante disponivel_em elegível na caixa_saida para as 4 mensagens criadas pelo trigger.
        for (const evId of eventoIds) {
          await prisma.$executeRaw`
            UPDATE caixa_saida
            SET disponivel_em = ${new Date(baseTime.getTime() - 5_000)}::timestamptz
            WHERE evento_id = ${evId}::uuid
          `;
        }

        let workerAClaimed!: () => void;
        let releaseWorkerA!: () => void;
        const waitA = new Promise<void>((r) => {
          workerAClaimed = r;
        });
        const holdA = new Promise<void>((r) => {
          releaseWorkerA = r;
        });

        const prismaB = createPrismaForTest(DB_URL!);
        try {
          const workerAPromise = prisma.$transaction(async (tx) => {
            const res = await claimOutboxMessages(tx, {
              limit: 2,
              leaseMs: 30_000,
              recoverExpired: false,
              now: baseTime,
            });
            workerAClaimed();
            await holdA;
            return res.messages;
          });

          await waitA;

          const startB = performance.now();
          const workerBMessages = await prismaB.$transaction(async (tx) => {
            const res = await claimOutboxMessages(tx, {
              limit: 2,
              leaseMs: 30_000,
              recoverExpired: false,
              now: baseTime,
            });
            return res.messages;
          });
          const elapsedB = performance.now() - startB;

          releaseWorkerA();
          const workerAMessages = await workerAPromise;

          assert.equal(workerAMessages.length, 2);
          assert.equal(workerBMessages.length, 2);
          assert.ok(
            elapsedB < 5_000,
            `Worker B não deveria bloquear no SKIP LOCKED (levou ${elapsedB}ms).`,
          );

          const claimedIds = new Set([
            ...workerAMessages.map((m) => m.id),
            ...workerBMessages.map((m) => m.id),
          ]);
          assert.equal(claimedIds.size, 4);

          // Marca como publicado e comprova idempotência pós-publicação (sem 55000).
          for (const msg of [...workerAMessages, ...workerBMessages]) {
            const pub = await markOutboxPublished(prisma, {
              messageId: msg.id,
              now: baseTime,
            });
            assert.equal(pub?.situacao, "publicado");
            const secondPub = await markOutboxPublished(prisma, {
              messageId: msg.id,
              now: baseTime,
            });
            assert.equal(secondPub, null);
          }
        } finally {
          await prismaB.$disconnect();
        }
      } finally {
        await publishOutboxMessagesForTest(prisma, eventoIds);
      }
    });

    it("recupera lease vencido na caixa_saida com backoff exponencial e encerra em falhou ao esgotar tentativas", async () => {
      const t0 = new Date("2026-12-28T17:00:00.000Z");
      const ev = await prisma.eventoDominio.create({
        data: {
          tipo: "captacao.etapa_alterada",
          agregadoTipo: "Contato",
          agregadoId: randomUUID(),
          atorTipo: "sistema",
          correlacaoId: randomUUID(),
          chaveDeduplicacao: `infra03:outbox-lease:${randomUUID()}`,
          payload: { etapa: "decisao" },
        },
      });

      try {
        await prisma.$executeRaw`
          UPDATE caixa_saida
          SET disponivel_em = ${t0}::timestamptz
          WHERE evento_id = ${ev.id}::uuid
        `;

        // Tentativa 1: reserva com lease de 5s.
        const claim1 = await claimOutboxMessages(prisma, {
          limit: 10,
          leaseMs: 5_000,
          maxAttempts: 2,
          backoffBaseSeconds: 10,
          now: t0,
        });
        const msg1 = claim1.messages.find((m) => m.eventoId === ev.id);
        assert.ok(msg1);
        assert.equal(msg1.tentativas, 1);

        // Após vencer (t0 + 6s): recupera com backoff de 10s (disponivel_em = t0 + 16s).
        const t6 = new Date(t0.getTime() + 6_000);
        const rec1 = await recoverExpiredOutboxMessages(prisma, {
          maxAttempts: 2,
          backoffBaseSeconds: 10,
          now: t6,
        });
        const requeued = rec1.requeued.find((m) => m.eventoId === ev.id);
        assert.ok(requeued);
        assert.equal(requeued.situacao, "pendente");
        assert.equal(requeued.bloqueadoAte, null);
        assert.equal(requeued.disponivelEm.getTime(), t6.getTime() + 10_000);

        // Tentativa 2 após backoff (t0 + 16s): falha com segredo -> sanitizado e vai para `falhou` (maxAttempts = 2).
        const t16 = new Date(t0.getTime() + 16_000);
        const claim2 = await claimOutboxMessages(prisma, {
          limit: 10,
          leaseMs: 5_000,
          maxAttempts: 2,
          backoffBaseSeconds: 10,
          now: t16,
        });
        const msg2 = claim2.messages.find((m) => m.eventoId === ev.id);
        assert.ok(msg2);
        assert.equal(msg2.tentativas, 2);

        const failed = await failOutboxMessage(prisma, {
          messageId: msg2.id,
          error: new Error('Erro HTTP {"api_key":"re_secret_outbox_99"}'),
          maxAttempts: 2,
          backoffBaseSeconds: 10,
          now: t16,
        });
        assert.ok(failed);
        assert.equal(failed.situacao, "falhou");
        assert.equal(failed.bloqueadoAte, null);
        assert.doesNotMatch(failed.ultimoErro ?? "", /re_secret_outbox_99/);
      } finally {
        await publishOutboxMessagesForTest(prisma, [ev.id]);
      }
    });

    it("orquestra Outbox -> fila durável -> consumidor de evento e gatilho mensal de inadimplência sem duplicidade", async () => {
      const now = new Date("2026-12-28T18:00:00.000Z");
      const ev = await prisma.eventoDominio.create({
        data: {
          tipo: "captacao.pos_cadastro_concluido",
          agregadoTipo: "Contato",
          agregadoId: randomUUID(),
          atorTipo: "sistema",
          correlacaoId: randomUUID(),
          chaveDeduplicacao: `infra03:relay:${randomUUID()}`,
          payload: {
            situacao: "concluida",
            etapaFinal: "aprendizado",
          },
        },
      });
      const outboxJobKey = buildOutboxJobDedupKey(ev.id);
      const competence = "2026-12";
      const delinquencyKey = `inadimplencia:reconciliar:${competence}`;

      try {
        await prisma.$executeRaw`
          UPDATE caixa_saida
          SET disponivel_em = ${now}::timestamptz
          WHERE evento_id = ${ev.id}::uuid
        `;

        // 4 workers disputam o agendamento mensal simultaneamente -> apenas 1 job criado.
        const concurrentSchedule = await Promise.all(
          Array.from({ length: 4 }, () =>
            scheduleMonthlyDelinquencyCheck(prisma, { now }),
          ),
        );
        const uniqueDelinqJobIds = new Set(
          concurrentSchedule.map((item) => item.job.id),
        );
        assert.equal(uniqueDelinqJobIds.size, 1);

        const dispatchedEvents: string[] = [];
        const logs: WorkerLogEntry[] = [];
        let delinquencyRan = 0;

        const cycle = await runWorkerCycle(prisma, {
          workerId: "worker-orchestrator-test",
          now,
          queues: ["outbox", "inadimplencia"],
          batchSize: 20,
          enableCampaignScheduler: false,
          enableImportScheduler: false,
          logger: createStructuredLogger("worker-orchestrator-test", (e) =>
            logs.push(e),
          ),
          domainEventConsumers: {
            "captacao.pos_cadastro_concluido": async (ctx) => {
              dispatchedEvents.push(ctx.evento.id);
              return { triagemNotificada: true };
            },
          },
          onDelinquencyReconcile: async (ctx) => {
            delinquencyRan += 1;
            assert.equal(ctx.competence, competence);
            return { verificadas: 0 };
          },
        });

        assert.ok(cycle.outbox.published >= 1);
        assert.ok(dispatchedEvents.includes(ev.id));
        assert.equal(delinquencyRan, 1);
        assert.equal(cycle.scheduler.delinquencyCompetence, competence);
        assert.equal(cycle.scheduler.delinquencyDeduplicated, true);

        const outboxRow = await prisma.caixaSaida.findUniqueOrThrow({
          where: { eventoId: ev.id },
        });
        assert.equal(outboxRow.situacao, "publicado");
        assert.ok(outboxRow.publicadoEm);

        const outboxJob = await prisma.filaTrabalho.findUniqueOrThrow({
          where: { chaveDeduplicacao: outboxJobKey },
        });
        assert.equal(outboxJob.situacao, "concluido");

        // Segundo ciclo não duplica o evento nem a reconciliação mensal.
        await runWorkerCycle(prisma, {
          workerId: "worker-orchestrator-test",
          now,
          queues: ["outbox", "inadimplencia"],
          enableCampaignScheduler: false,
          enableImportScheduler: false,
          domainEventConsumers: {
            "captacao.pos_cadastro_concluido": async (ctx) => {
              dispatchedEvents.push(ctx.evento.id);
            },
          },
          onDelinquencyReconcile: async () => {
            delinquencyRan += 1;
          },
        });
        assert.equal(
          dispatchedEvents.filter((id) => id === ev.id).length,
          1,
        );
        assert.equal(delinquencyRan, 1);
      } finally {
        await publishOutboxMessagesForTest(prisma, [ev.id]);
        await cleanupJobByDedupKey(prisma, outboxJobKey);
        await cleanupJobByDedupKey(prisma, delinquencyKey);
      }
    });

    it("renova lease via heartbeat, detecta leaseLost e aplica backoff exponencial até dead-letter em erro transitório", async () => {
      const queue = uniqueQueue("retry_hb");
      try {
        // 1. Heartbeat renova lease_ate em job demorado no PostgreSQL real
        const { job: hbJob } = await enqueueJob(prisma, {
          tipo: "infra.heartbeat_pg",
          fila: queue,
          maxTentativas: 3,
          backoffBaseSegundos: 5,
        });

        let initialLeaseMs = 0;
        let renewedLeaseMs = 0;
        const hbCycle = await runWorkerCycle(prisma, {
          workerId: "worker-pg-hb",
          queues: [queue],
          batchSize: 1,
          leaseMs: 1_000, // heartbeat a cada 500ms
          enableOutboxRelay: false,
          enableCampaignScheduler: false,
          enableImportScheduler: false,
          enableDelinquencyScheduler: false,
          handlers: {
            "infra.heartbeat_pg": async (ctx) => {
              initialLeaseMs = ctx.job.leaseAte?.getTime() ?? 0;
              await new Promise((r) => setTimeout(r, 750));
              const current = await prisma.filaTrabalho.findUniqueOrThrow({
                where: { id: hbJob.id },
              });
              renewedLeaseMs = current.leaseAte?.getTime() ?? 0;
              return { renewed: renewedLeaseMs > initialLeaseMs };
            },
          },
        });
        assert.equal(hbCycle.queue.completed, 1);
        assert.ok(
          renewedLeaseMs > initialLeaseMs,
          "heartbeat deve estender lease_ate no PostgreSQL durante execução longa",
        );

        // 2. Perda de lease (outro worker substituiu lease_token) -> leaseLost: 1
        const { job: lostJob } = await enqueueJob(prisma, {
          tipo: "infra.lease_lost_pg",
          fila: queue,
          maxTentativas: 3,
        });
        const lostCycle = await runWorkerCycle(prisma, {
          workerId: "worker-pg-lost",
          queues: [queue],
          batchSize: 1,
          leaseMs: 30_000,
          enableOutboxRelay: false,
          enableCampaignScheduler: false,
          enableImportScheduler: false,
          enableDelinquencyScheduler: false,
          handlers: {
            "infra.lease_lost_pg": async () => {
              await prisma.$executeRaw`
                UPDATE fila_trabalhos
                SET lease_token = gen_random_uuid(),
                    reservado_por = 'outro-worker'
                WHERE id = ${lostJob.id}::uuid
              `;
              return { deveriaSerIgnorado: true };
            },
          },
        });
        assert.equal(lostCycle.queue.leaseLost, 1);
        assert.equal(lostCycle.queue.completed, 0);

        // 3. Erro transitório -> backoff exponencial -> dead-letter ao atingir maxTentativas
        const t0 = new Date("2026-12-28T19:00:00.000Z");
        const { job: transientJob } = await enqueueJob(prisma, {
          tipo: "infra.transitorio_pg",
          fila: queue,
          maxTentativas: 2,
          backoffBaseSegundos: 15,
          disponivelEm: t0,
        });

        const cycle1 = await runWorkerCycle(prisma, {
          workerId: "worker-pg-retry",
          queues: [queue],
          now: t0,
          batchSize: 1,
          enableOutboxRelay: false,
          enableCampaignScheduler: false,
          enableImportScheduler: false,
          enableDelinquencyScheduler: false,
          handlers: {
            "infra.transitorio_pg": async () => {
              throw new Error('Falha transitória {"api_key":"re_pg_secret_1"}');
            },
          },
        });
        assert.equal(cycle1.queue.retried, 1);
        assert.equal(cycle1.queue.deadLettered, 0);

        const afterRetry = await prisma.filaTrabalho.findUniqueOrThrow({
          where: { id: transientJob.id },
        });
        assert.equal(afterRetry.situacao, "pendente");
        assert.equal(afterRetry.tentativas, 1);
        assert.equal(afterRetry.disponivelEm.getTime(), t0.getTime() + 15_000);
        assert.doesNotMatch(afterRetry.ultimoErro ?? "", /re_pg_secret_1/);

        // Tentativa 2 (última) após backoff -> dead-letter (`falhou`)
        const t15 = new Date(t0.getTime() + 15_000);
        const cycle2 = await runWorkerCycle(prisma, {
          workerId: "worker-pg-retry",
          queues: [queue],
          now: t15,
          batchSize: 1,
          enableOutboxRelay: false,
          enableCampaignScheduler: false,
          enableImportScheduler: false,
          enableDelinquencyScheduler: false,
          handlers: {
            "infra.transitorio_pg": async () => {
              throw new Error("Falha persistente na tentativa final");
            },
          },
        });
        assert.equal(cycle2.queue.deadLettered, 1);
        const afterDead = await prisma.filaTrabalho.findUniqueOrThrow({
          where: { id: transientJob.id },
        });
        assert.equal(afterDead.situacao, "falhou");
        assert.equal(afterDead.tentativas, 2);
        assert.ok(afterDead.falhouEm);
      } finally {
        await cleanupJobsByQueue(prisma, queue);
      }
    });

    it("agendador de importações retoma lote com lease expirado usando chave versionada por tentativa sem starvation", async () => {
      const t0 = new Date("2026-12-28T20:00:00.000Z");
      const senhaHash =
        "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0";
      const user = await prisma.usuario.create({
        data: {
          nome: "Operador Worker Import",
          email: `worker-imp-${randomUUID()}@luz.example`,
          senhaHash,
          perfil: "operador_captacao",
        },
      });
      const arquivo = await prisma.arquivoAnexo.create({
        data: {
          nomeOriginal: "lote-worker.csv",
          mimeType: "text/csv",
          tamanhoBytes: 128,
          caminho: `importacao_contatos/${randomUUID()}.csv`,
          hashSha256: "a".repeat(64),
          categoria: "importacao_contatos",
          enviadoPorId: user.id,
        },
      });
      const batch = await prisma.importacaoContato.create({
        data: {
          arquivoId: arquivo.id,
          criadoPorId: user.id,
          status: "processando",
          tentativas: 1,
          iniciadoEm: new Date(t0.getTime() - 120_000),
          leaseAte: new Date(t0.getTime() - 10_000),
        },
      });

      const keyT0 = `importacao:${batch.id}:t0`;
      const keyT1 = `importacao:${batch.id}:t1`;

      try {
        // Simula job anterior (`t0`) já finalizado/queimado na fila_trabalhos.
        await enqueueJob(prisma, {
          tipo: "importacao.processar",
          fila: "importacoes",
          chaveDeduplicacao: keyT0,
          disponivelEm: new Date(t0.getTime() - 120_000),
          payload: { importId: batch.id, tentativasLote: 0 },
        });
        await prisma.$executeRaw`
          UPDATE fila_trabalhos
          SET situacao = 'cancelado', cancelado_em = CURRENT_TIMESTAMP
          WHERE chave_deduplicacao = ${keyT0}::varchar AND situacao = 'pendente'
        `;

        // Ciclo 1: agendador encontra lote em `processando` com lease expirado (tentativas = 1),
        // gera nova chave `t1` (sem colidir com `t0`) e, se importProcessor retornar null por contenção,
        // reagenda via failJob com backoff em vez de marcar concluido.
        const cycle1 = await runWorkerCycle(prisma, {
          workerId: "worker-pg-import",
          queues: ["importacoes"],
          now: t0,
          batchSize: 5,
          enableOutboxRelay: false,
          enableCampaignScheduler: false,
          enableImportScheduler: true,
          enableDelinquencyScheduler: false,
          importProcessor: async () => null,
        });

        assert.equal(cycle1.scheduler.importsEnqueued, 1);
        assert.equal(cycle1.queue.retried, 1);
        assert.equal(cycle1.queue.completed, 0);

        const jobT1AfterRetry = await prisma.filaTrabalho.findUniqueOrThrow({
          where: { chaveDeduplicacao: keyT1 },
        });
        assert.equal(jobT1AfterRetry.situacao, "pendente");
        assert.ok(jobT1AfterRetry.disponivelEm.getTime() > t0.getTime());

        // Ciclo 2 após backoff: importProcessor conclui o lote -> job `t1` concluído.
        const cycle2 = await runWorkerCycle(prisma, {
          workerId: "worker-pg-import",
          queues: ["importacoes"],
          now: jobT1AfterRetry.disponivelEm,
          batchSize: 5,
          enableOutboxRelay: false,
          enableCampaignScheduler: false,
          enableImportScheduler: true,
          enableDelinquencyScheduler: false,
          importProcessor: async () => {
            await prisma.importacaoContato.update({
              where: { id: batch.id },
              data: {
                status: "concluida",
                concluidoEm: jobT1AfterRetry.disponivelEm,
                leaseAte: null,
              },
            });
            return {
              id: batch.id,
              listId: null,
              listName: null,
              fileId: arquivo.id,
              fileName: arquivo.nomeOriginal,
              fileSizeBytes: arquivo.tamanhoBytes,
              status: "concluida",
              totalLines: 1,
              processed: 1,
              imported: 1,
              duplicates: 0,
              invalid: 0,
              attempts: 2,
              createdAt: t0.toISOString(),
              startedAt: t0.toISOString(),
              finishedAt: jobT1AfterRetry.disponivelEm.toISOString(),
              lastError: null,
            };
          },
        });

        assert.equal(cycle2.queue.completed, 1);
        const jobT1Final = await prisma.filaTrabalho.findUniqueOrThrow({
          where: { chaveDeduplicacao: keyT1 },
        });
        assert.equal(jobT1Final.situacao, "concluido");
      } finally {
        await cleanupJobByDedupKey(prisma, keyT0);
        await cleanupJobByDedupKey(prisma, keyT1);
        await prisma.importacaoContato.updateMany({
          where: { id: batch.id, status: { in: ["pendente", "processando"] } },
          data: { status: "falhou", leaseAte: null, ultimoErro: "cleanup teste" },
        });
      }
    });

    it("executa parada limpa no PostgreSQL propagando AbortSignal sem abandonar o 2º job em processando", async () => {
      const queue = uniqueQueue("graceful");
      const now = new Date();
      try {
        const { job: okJob } = await enqueueJob(prisma, {
          tipo: "infra.parada_limpa",
          fila: queue,
          prioridade: 10,
          disponivelEm: now,
          maxTentativas: 3,
        });
        const { job: secondJob } = await enqueueJob(prisma, {
          tipo: "infra.parada_limpa",
          fila: queue,
          prioridade: 20,
          disponivelEm: now,
          maxTentativas: 3,
        });
        const { job: fatalJob } = await enqueueJob(prisma, {
          tipo: "infra.falha_definitiva",
          fila: queue,
          prioridade: 5,
          disponivelEm: now,
          maxTentativas: 3,
        });

        let started!: () => void;
        let release!: () => void;
        let abortObserved = false;
        const waitStarted = new Promise<void>((r) => {
          started = r;
        });
        const hold = new Promise<void>((r) => {
          release = r;
        });

        const logs: WorkerLogEntry[] = [];
        const runtime = createWorkerRuntime(prisma, {
          workerId: "worker-pg-graceful",
          queues: [queue],
          batchSize: 5,
          pollIntervalMs: 50,
          shutdownTimeoutMs: 10_000,
          enableOutboxRelay: false,
          enableCampaignScheduler: false,
          enableImportScheduler: false,
          enableDelinquencyScheduler: false,
          logger: createStructuredLogger("worker-pg-graceful", (e) =>
            logs.push(e),
          ),
          handlers: {
            "infra.parada_limpa": async (ctx) => {
              ctx.signal.addEventListener("abort", () => {
                abortObserved = true;
              });
              started();
              await hold;
              abortObserved = abortObserved || ctx.signal.aborted;
              return { concluidoComGracefulShutdown: true };
            },
            "infra.falha_definitiva": async () => {
              throw new NonRetryableJobError(
                "Erro definitivo token=segredo_nao_vazar",
              );
            },
          },
        });

        const runPromise = runtime.start();
        await waitStarted;

        const stopPromise = runtime.stop("SIGTERM");
        release();
        await Promise.all([stopPromise, runPromise]);

        assert.equal(abortObserved, true, "AbortSignal deve ser propagado ao handler em execução");

        const fatalAfter = await prisma.filaTrabalho.findUniqueOrThrow({
          where: { id: fatalJob.id },
        });
        assert.equal(fatalAfter.situacao, "falhou");
        assert.equal(fatalAfter.tentativas, 1);
        assert.doesNotMatch(fatalAfter.ultimoErro ?? "", /segredo_nao_vazar/);

        const okAfter = await prisma.filaTrabalho.findUniqueOrThrow({
          where: { id: okJob.id },
        });
        assert.equal(okAfter.situacao, "concluido");
        assert.equal(okAfter.leaseAte, null);

        // Como claimNextJob reserva 1 por vez e checa signal.aborted, secondJob fica intacto em pendente.
        const secondAfter = await prisma.filaTrabalho.findUniqueOrThrow({
          where: { id: secondJob.id },
        });
        assert.equal(secondAfter.situacao, "pendente");
        assert.equal(secondAfter.tentativas, 0);

        const serializedLogs = JSON.stringify(logs);
        assert.doesNotMatch(serializedLogs, /segredo_nao_vazar/);
      } finally {
        await cleanupJobsByQueue(prisma, queue);
      }
    });

    it("executa o entrypoint CLI scripts/worker.mjs --once com sucesso contra PostgreSQL", async () => {
      const delinquencyKey = `inadimplencia:reconciliar:${formatMonthlyCompetence(new Date())}`;
      try {
        const { stdout } = await execFileAsync(
          process.execPath,
          ["--experimental-strip-types", "scripts/worker.mjs", "--once"],
          {
            cwd: process.cwd(),
            env: {
              ...process.env,
              DATABASE_URL: DB_URL!,
              CRM_WORKER_ID: "worker-cli-smoke",
            },
            timeout: 30_000,
          },
        );

        assert.match(stdout, /"event":"worker\.once\.finished"/);
        assert.match(stdout, /"workerId":"worker-cli-smoke"/);
      } finally {
        await cleanupJobByDedupKey(prisma, delinquencyKey);
      }
    });
  },
);
