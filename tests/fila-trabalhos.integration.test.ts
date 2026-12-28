import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { PrismaClient } from "../src/generated/prisma/client.ts";
import {
  cancelJob,
  claimJobs,
  claimNextJob,
  completeJob,
  enqueueJob,
  failJob,
  recoverExpiredLeases,
  renewJobLease,
} from "../src/lib/job-queue-service.ts";

const { Client } = pg;
const DB_URL = process.env.DATABASE_URL_TEST;

function createPrismaForTest(connectionString: string) {
  const adapter = new PrismaPg({ connectionString });
  return new PrismaClient({ adapter });
}

function uniqueQueue(prefix: string) {
  return `${prefix}_${randomUUID().slice(0, 8)}`;
}

async function cleanupQueue(prisma: PrismaClient, queue: string) {
  // Encerra trabalhos ativos antes do DELETE para respeitar o trigger de ciclo de vida.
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

async function assertPgRejects(
  client: pg.Client,
  operation: () => Promise<unknown>,
  code: string,
  constraint?: string,
) {
  await client.query("SAVEPOINT invalid_fila_trabalho");
  try {
    await assert.rejects(operation, (error: unknown) => {
      const pgError = error as { code?: string; constraint?: string };
      assert.equal(pgError.code, code);
      if (constraint) {
        assert.equal(pgError.constraint, constraint);
      }
      return true;
    });
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT invalid_fila_trabalho");
    await client.query("RELEASE SAVEPOINT invalid_fila_trabalho");
  }
}

describe(
  "[PB-069] Fila durável de trabalhos com SKIP LOCKED e recuperação de lease",
  { skip: !DB_URL && "Configure DATABASE_URL_TEST para executar testes de integração PostgreSQL." },
  () => {
    let prisma: PrismaClient;

    before(() => {
      prisma = createPrismaForTest(DB_URL!);
    });

    after(async () => {
      await prisma.$disconnect();
    });

    it("aplica a migration, cria índices parciais de elegibilidade/lease e vincula eventos de domínio", async () => {
      const client = new Client({ connectionString: DB_URL });
      await client.connect();
      try {
        await client.query("BEGIN");

        const migration = await client.query(
          `SELECT 1 FROM _prisma_migrations
           WHERE migration_name = '20261228120000_create_fila_trabalhos'
             AND finished_at IS NOT NULL
             AND rolled_back_at IS NULL`,
        );
        assert.equal(migration.rowCount, 1);

        const { rows: indexes } = await client.query<{
          indexname: string;
          indexdef: string;
        }>(
          `SELECT indexname, indexdef
           FROM pg_indexes
           WHERE schemaname = 'public' AND tablename = 'fila_trabalhos'`,
        );
        const byName = new Map(indexes.map((row) => [row.indexname, row.indexdef]));

        assert.match(
          byName.get("fila_trabalhos_elegiveis_fila_idx") ?? "",
          /WHERE \(\(situacao\)::text = 'pendente'::text\)/,
        );
        assert.match(
          byName.get("fila_trabalhos_elegiveis_global_idx") ?? "",
          /WHERE \(\(situacao\)::text = 'pendente'::text\)/,
        );
        assert.match(
          byName.get("fila_trabalhos_lease_ativo_idx") ?? "",
          /WHERE \(\(situacao\)::text = 'processando'::text\)/,
        );
        assert.match(
          byName.get("fila_trabalhos_evento_dominio_idx") ?? "",
          /WHERE \(evento_dominio_id IS NOT NULL\)/,
        );

        const correlacaoId = randomUUID();
        const {
          rows: [evento],
        } = await client.query<{ id: string }>(
          `INSERT INTO eventos_dominio
             (tipo, agregado_tipo, agregado_id, ator_tipo, payload, correlacao_id)
           VALUES ('captacao.etapa_alterada', 'contato', $1, 'sistema', '{"etapa":"decisao"}'::jsonb, $2)
           RETURNING id`,
          [randomUUID(), correlacaoId],
        );

        const {
          rows: [job],
        } = await client.query(
          `INSERT INTO fila_trabalhos
             (tipo, fila, prioridade, payload, evento_dominio_id, correlacao_id)
           VALUES ('automacao.disparar', 'automacoes', 50, '{"regra":"boas_vindas"}'::jsonb, $1, $2)
           RETURNING *`,
          [evento.id, correlacaoId],
        );

        assert.equal(job.situacao, "pendente");
        assert.equal(job.tentativas, 0);
        assert.equal(job.max_tentativas, 5);
        assert.equal(job.backoff_base_segundos, 30);
        assert.equal(job.evento_dominio_id, evento.id);
        assert.equal(job.lease_ate, null);
        assert.equal(job.lease_token, null);

        await client.query("ROLLBACK");
      } finally {
        await client.end();
      }
    });

    it("impõe constraints de sanitização, ciclo de vida e triggers de imutabilidade no banco", async () => {
      const client = new Client({ connectionString: DB_URL });
      await client.connect();
      try {
        await client.query("BEGIN");

        const validCorr = randomUUID();
        const invalidCases: Array<[string, unknown[], string, string?]> = [
          [
            `INSERT INTO fila_trabalhos (tipo, correlacao_id) VALUES ('TipoInvalido', $1)`,
            [validCorr],
            "23514",
            "fila_trabalhos_tipo_formato",
          ],
          [
            `INSERT INTO fila_trabalhos (tipo, fila, correlacao_id) VALUES ('automacao.disparar', 'Fila Invalida', $1)`,
            [validCorr],
            "23514",
            "fila_trabalhos_fila_formato",
          ],
          [
            `INSERT INTO fila_trabalhos (tipo, prioridade, correlacao_id) VALUES ('automacao.disparar', 1500, $1)`,
            [validCorr],
            "23514",
            "fila_trabalhos_prioridade_valida",
          ],
          [
            `INSERT INTO fila_trabalhos (tipo, payload, correlacao_id) VALUES ('automacao.disparar', '[1,2]'::jsonb, $1)`,
            [validCorr],
            "23514",
            "fila_trabalhos_payload_objeto",
          ],
          [
            `INSERT INTO fila_trabalhos (tipo, payload, correlacao_id) VALUES ('automacao.disparar', '{"nested":{"senhaHash":"abc"}}'::jsonb, $1)`,
            [validCorr],
            "23514",
            "fila_trabalhos_payload_sanitizado",
          ],
          [
            `INSERT INTO fila_trabalhos (tipo, evento_dominio_id, correlacao_id) VALUES ('automacao.disparar', $1, $2)`,
            [randomUUID(), validCorr],
            "23503",
            "fila_trabalhos_evento_dominio_id_fkey",
          ],
          [
            `INSERT INTO fila_trabalhos (tipo, situacao, correlacao_id) VALUES ('automacao.disparar', 'processando', $1)`,
            [validCorr],
            "23514",
            "fila_trabalhos_lease_consistente",
          ],
        ];

        for (const [sql, params, code, constraint] of invalidCases) {
          await assertPgRejects(
            client,
            () => client.query(sql, params),
            code,
            constraint,
          );
        }

        const {
          rows: [job],
        } = await client.query<{ id: string }>(
          `INSERT INTO fila_trabalhos (tipo, correlacao_id)
           VALUES ('automacao.disparar', $1)
           RETURNING id`,
          [validCorr],
        );

        // Não pode concluir diretamente sem reservar.
        await assertPgRejects(
          client,
          () =>
            client.query(
              `UPDATE fila_trabalhos SET situacao = 'concluido', concluido_em = CURRENT_TIMESTAMP WHERE id = $1`,
              [job.id],
            ),
          "55000",
        );

        // Não pode alterar metadados imutáveis nem excluir trabalho pendente nem truncar.
        await assertPgRejects(
          client,
          () =>
            client.query(
              `UPDATE fila_trabalhos SET tipo = 'outro.tipo' WHERE id = $1`,
              [job.id],
            ),
          "55000",
        );
        await assertPgRejects(
          client,
          () =>
            client.query(`DELETE FROM fila_trabalhos WHERE id = $1`, [job.id]),
          "55000",
        );
        await assertPgRejects(
          client,
          () => client.query(`TRUNCATE fila_trabalhos`),
          "55000",
        );

        // Reserva válida -> conclusão -> imutabilidade terminal -> remoção permitida.
        await client.query(
          `UPDATE fila_trabalhos
           SET situacao = 'processando',
               tentativas = tentativas + 1,
               reservado_por = 'worker-sql',
               reservado_em = CURRENT_TIMESTAMP,
               lease_ate = CURRENT_TIMESTAMP + INTERVAL '30 seconds',
               lease_token = gen_random_uuid()
           WHERE id = $1`,
          [job.id],
        );
        await assertPgRejects(
          client,
          () =>
            client.query(
              `UPDATE fila_trabalhos SET tentativas = 0 WHERE id = $1`,
              [job.id],
            ),
          "55000",
        );

        await client.query(
          `UPDATE fila_trabalhos
           SET situacao = 'concluido',
               concluido_em = CURRENT_TIMESTAMP,
               reservado_por = NULL,
               reservado_em = NULL,
               lease_ate = NULL,
               lease_token = NULL,
               resultado = '{"ok":true}'::jsonb
           WHERE id = $1`,
          [job.id],
        );
        await assertPgRejects(
          client,
          () =>
            client.query(
              `UPDATE fila_trabalhos SET situacao = 'pendente', concluido_em = NULL WHERE id = $1`,
              [job.id],
            ),
          "55000",
        );

        const deleted = await client.query(
          `DELETE FROM fila_trabalhos WHERE id = $1`,
          [job.id],
        );
        assert.equal(deleted.rowCount, 1);

        await client.query("ROLLBACK");
      } finally {
        await client.end();
      }
    });

    it("enfileira de forma idempotente via chaveDeduplicacao inclusive sob concorrência", async () => {
      const queue = uniqueQueue("dedup");
      const key = `automacao:regra:${randomUUID()}`;
      try {
        const first = await enqueueJob(prisma, {
          tipo: "automacao.disparar",
          fila: queue,
          chaveDeduplicacao: key,
          payload: { passo: 1 },
        });
        assert.equal(first.deduplicated, false);

        const second = await enqueueJob(prisma, {
          tipo: "automacao.disparar",
          fila: queue,
          chaveDeduplicacao: key,
          payload: { passo: 2 },
        });
        assert.equal(second.deduplicated, true);
        assert.equal(second.job.id, first.job.id);
        assert.deepEqual(second.job.payload, { passo: 1 });

        const concurrentKey = `inadimplencia:2026-12:${randomUUID()}`;
        const results = await Promise.all(
          Array.from({ length: 4 }, (_, index) =>
            enqueueJob(prisma, {
              tipo: "inadimplencia.reconciliar",
              fila: queue,
              chaveDeduplicacao: concurrentKey,
              payload: { tentativaChamada: index },
            }),
          ),
        );
        const ids = new Set(results.map((item) => item.job.id));
        assert.equal(ids.size, 1);
        assert.equal(
          results.filter((item) => !item.deduplicated).length,
          1,
        );
      } finally {
        await cleanupQueue(prisma, queue);
      }
    });

    it("reserva concorrentemente via FOR UPDATE SKIP LOCKED sem disputa nem execução duplicada", async () => {
      const queue = uniqueQueue("skip");
      const otherQueue = uniqueQueue("other");
      const baseTime = new Date("2026-12-28T12:00:00.000Z");

      try {
        // 4 trabalhos elegíveis na fila principal (com prioridades distintas),
        // 1 trabalho futuro (não elegível ainda) e 1 trabalho em outra fila.
        const j1 = (
          await enqueueJob(prisma, {
            tipo: "automacao.disparar",
            fila: queue,
            prioridade: 10,
            disponivelEm: new Date(baseTime.getTime() - 4000),
            payload: { ordem: 1 },
          })
        ).job;
        const j2 = (
          await enqueueJob(prisma, {
            tipo: "automacao.disparar",
            fila: queue,
            prioridade: 20,
            disponivelEm: new Date(baseTime.getTime() - 3000),
            payload: { ordem: 2 },
          })
        ).job;
        const j3 = (
          await enqueueJob(prisma, {
            tipo: "importacao.processar",
            fila: queue,
            prioridade: 30,
            disponivelEm: new Date(baseTime.getTime() - 2000),
            payload: { ordem: 3 },
          })
        ).job;
        const j4 = (
          await enqueueJob(prisma, {
            tipo: "importacao.processar",
            fila: queue,
            prioridade: 40,
            disponivelEm: new Date(baseTime.getTime() - 1000),
            payload: { ordem: 4 },
          })
        ).job;
        const futureJob = (
          await enqueueJob(prisma, {
            tipo: "automacao.disparar",
            fila: queue,
            prioridade: 0,
            disponivelEm: new Date(baseTime.getTime() + 60_000),
            payload: { futuro: true },
          })
        ).job;
        const otherQueueJob = (
          await enqueueJob(prisma, {
            tipo: "automacao.disparar",
            fila: otherQueue,
            prioridade: 0,
            disponivelEm: new Date(baseTime.getTime() - 5000),
            payload: { outraFila: true },
          })
        ).job;

        // Prova real de SKIP LOCKED com duas transações abertas simultaneamente:
        // Worker A reserva j1 e j2 e mantém os locks de linha abertos;
        // Worker B entra em paralelo, pula j1/j2 sem bloquear e reserva j3 e j4.
        let workerAClaimed!: () => void;
        let releaseWorkerA!: () => void;
        const waitForWorkerAClaim = new Promise<void>((resolve) => {
          workerAClaimed = resolve;
        });
        const holdWorkerATx = new Promise<void>((resolve) => {
          releaseWorkerA = resolve;
        });

        const prismaB = createPrismaForTest(DB_URL!);
        try {
          const workerAPromise = prisma.$transaction(async (tx) => {
            const claimed = await claimJobs(tx, {
              workerId: "worker-a",
              queue,
              limit: 2,
              leaseMs: 30_000,
              now: baseTime,
              recoverExpired: false,
            });
            workerAClaimed();
            await holdWorkerATx;
            return claimed;
          });

          await waitForWorkerAClaim;

          const startedB = performance.now();
          const workerBClaimed = await prismaB.$transaction((tx) =>
            claimJobs(tx, {
              workerId: "worker-b",
              queue,
              limit: 2,
              leaseMs: 30_000,
              now: baseTime,
              recoverExpired: false,
            }),
          );
          const elapsedB = performance.now() - startedB;

          releaseWorkerA();
          const workerAClaimedJobs = await workerAPromise;

          assert.equal(workerAClaimedJobs.length, 2);
          assert.equal(workerBClaimed.length, 2);
          assert.deepEqual(
            workerAClaimedJobs.map((j) => j.id),
            [j1.id, j2.id],
          );
          assert.deepEqual(
            workerBClaimed.map((j) => j.id),
            [j3.id, j4.id],
          );
          assert.ok(
            elapsedB < 5_000,
            `Worker B não deveria bloquear esperando Worker A (levou ${elapsedB}ms).`,
          );

          // Nenhuma interseção de IDs nem de tokens de fencing.
          const allClaimed = [...workerAClaimedJobs, ...workerBClaimed];
          assert.equal(new Set(allClaimed.map((j) => j.id)).size, 4);
          assert.equal(new Set(allClaimed.map((j) => j.leaseToken)).size, 4);
          assert.ok(
            allClaimed.every(
              (j) =>
                j.situacao === "processando" &&
                j.tentativas === 1 &&
                j.leaseAte?.getTime() === baseTime.getTime() + 30_000,
            ),
          );

          // Futuro e outra fila permanecem intocados.
          const noneLeft = await claimNextJob(prisma, {
            workerId: "worker-c",
            queue,
            now: baseTime,
          });
          assert.equal(noneLeft, null);

          // Filtro por `types` respeita a lista de tipos solicitada.
          const filtered = await claimJobs(prisma, {
            workerId: "worker-other",
            queue: otherQueue,
            types: ["importacao.processar"],
            now: baseTime,
          });
          assert.equal(filtered.length, 0);

          const matched = await claimJobs(prisma, {
            workerId: "worker-other",
            queue: otherQueue,
            types: ["automacao.disparar"],
            now: baseTime,
          });
          assert.equal(matched.length, 1);
          assert.equal(matched[0].id, otherQueueJob.id);

          // Futuro fica elegível quando o relógio avança.
          const claimedFuture = await claimNextJob(prisma, {
            workerId: "worker-future",
            queue,
            now: new Date(baseTime.getTime() + 60_000),
            recoverExpired: false,
          });
          assert.equal(claimedFuture?.id, futureJob.id);
        } finally {
          await prismaB.$disconnect();
        }
      } finally {
        await cleanupQueue(prisma, queue);
        await cleanupQueue(prisma, otherQueue);
      }
    });

    it("distribui jobs entre vários workers paralelos sem duplicidade em Promise.all", async () => {
      const queue = uniqueQueue("fanout");
      const now = new Date("2026-12-28T13:00:00.000Z");
      try {
        const createdIds = new Set<string>();
        for (let i = 0; i < 4; i++) {
          const { job } = await enqueueJob(prisma, {
            tipo: "outbox.publicar",
            fila: queue,
            disponivelEm: now,
            payload: { indice: i },
          });
          createdIds.add(job.id);
        }

        const results = await Promise.all(
          Array.from({ length: 6 }, (_, idx) =>
            claimNextJob(prisma, {
              workerId: `worker-${idx + 1}`,
              queue,
              leaseMs: 30_000,
              now,
            }),
          ),
        );

        const claimed = results.filter((job) => job !== null);
        assert.equal(claimed.length, 4);
        assert.equal(results.filter((job) => job === null).length, 2);
        assert.deepEqual(new Set(claimed.map((job) => job.id)), createdIds);
      } finally {
        await cleanupQueue(prisma, queue);
      }
    });

    it("recupera automaticamente jobs com lease expirado, aplica backoff exponencial, protege por fencing token e encerra em falhou ao esgotar tentativas", async () => {
      const queue = uniqueQueue("lease");
      const t0 = new Date("2026-12-28T14:00:00.000Z");

      try {
        const { job } = await enqueueJob(prisma, {
          tipo: "automacao.disparar",
          fila: queue,
          maxTentativas: 3,
          backoffBaseSegundos: 10,
          disponivelEm: t0,
          payload: { contatoId: randomUUID() },
        });

        // Tentativa 1: Worker A reserva por 5 segundos.
        const attempt1 = await claimNextJob(prisma, {
          workerId: "worker-a",
          queue,
          leaseMs: 5_000,
          now: t0,
        });
        assert.ok(attempt1);
        assert.equal(attempt1.id, job.id);
        assert.equal(attempt1.tentativas, 1);
        assert.equal(attempt1.leaseAte?.getTime(), t0.getTime() + 5_000);
        const token1 = attempt1.leaseToken!;

        // Antes de vencer (t0 + 4s): nada a recuperar e renovação de lease funciona.
        const t4 = new Date(t0.getTime() + 4_000);
        const earlyRecovery = await recoverExpiredLeases(prisma, {
          queue,
          now: t4,
        });
        assert.equal(earlyRecovery.recovered.length, 0);

        const renewed = await renewJobLease(prisma, {
          jobId: job.id,
          workerId: "worker-a",
          leaseToken: token1,
          leaseMs: 10_000,
          now: t4,
        });
        assert.ok(renewed);
        assert.equal(renewed.leaseAte?.getTime(), t4.getTime() + 10_000);

        // Após vencer (t0 + 15s): claimJobs dispara recuperação automática com backoff 10s (10 * 2^0).
        const t15 = new Date(t0.getTime() + 15_000);
        const claimedDuringBackoff = await claimJobs(prisma, {
          workerId: "worker-b",
          queue,
          leaseMs: 5_000,
          now: t15,
        });
        assert.equal(
          claimedDuringBackoff.length,
          0,
          "Job recém-recuperado deve respeitar a janela de backoff antes da nova coleta.",
        );

        const afterRecovery = await prisma.filaTrabalho.findUniqueOrThrow({
          where: { id: job.id },
        });
        assert.equal(afterRecovery.situacao, "pendente");
        assert.equal(afterRecovery.tentativas, 1);
        assert.equal(afterRecovery.reservadoPor, null);
        assert.equal(afterRecovery.leaseAte, null);
        assert.equal(afterRecovery.leaseToken, null);
        assert.equal(
          afterRecovery.disponivelEm.getTime(),
          t15.getTime() + 10_000,
        );

        // Worker A zumbi acorda com token1 antigo: todas as mutações devem ser rejeitadas com null.
        assert.equal(
          await renewJobLease(prisma, {
            jobId: job.id,
            workerId: "worker-a",
            leaseToken: token1,
            now: t15,
          }),
          null,
        );
        assert.equal(
          await completeJob(prisma, {
            jobId: job.id,
            workerId: "worker-a",
            leaseToken: token1,
            now: t15,
          }),
          null,
        );
        assert.equal(
          await failJob(prisma, {
            jobId: job.id,
            workerId: "worker-a",
            leaseToken: token1,
            error: "erro tardio",
            now: t15,
          }),
          null,
        );

        // Tentativa 2 após backoff (t0 + 25s): Worker B reserva com novo token e registra falha retentável.
        const t25 = new Date(t0.getTime() + 25_000);
        const attempt2 = await claimNextJob(prisma, {
          workerId: "worker-b",
          queue,
          leaseMs: 5_000,
          now: t25,
        });
        assert.ok(attempt2);
        assert.equal(attempt2.tentativas, 2);
        assert.notEqual(attempt2.leaseToken, token1);

        const t26 = new Date(t0.getTime() + 26_000);
        const failedTransient = await failJob(prisma, {
          jobId: job.id,
          workerId: "worker-b",
          leaseToken: attempt2.leaseToken!,
          error: new Error("SMTP timeout token=segredo_super_secreto"),
          retryable: true,
          now: t26,
        });
        assert.ok(failedTransient);
        assert.equal(failedTransient.situacao, "pendente");
        // Backoff na tentativa 2: 10 * 2^(2-1) = 20s -> t26 + 20s = t0 + 46s.
        assert.equal(
          failedTransient.disponivelEm.getTime(),
          t26.getTime() + 20_000,
        );
        assert.doesNotMatch(
          failedTransient.ultimoErro ?? "",
          /segredo_super_secreto/,
        );

        // Tentativa 3 (última) em t0 + 46s: Worker C deixa o lease expirar -> dead-letter (`falhou`).
        const t46 = new Date(t0.getTime() + 46_000);
        const attempt3 = await claimNextJob(prisma, {
          workerId: "worker-c",
          queue,
          leaseMs: 5_000,
          now: t46,
        });
        assert.ok(attempt3);
        assert.equal(attempt3.tentativas, 3);

        const t52 = new Date(t0.getTime() + 52_000);
        const finalRecovery = await recoverExpiredLeases(prisma, {
          queue,
          now: t52,
        });
        assert.equal(finalRecovery.requeued.length, 0);
        assert.equal(finalRecovery.deadLettered.length, 1);
        assert.equal(finalRecovery.deadLettered[0].id, job.id);
        assert.equal(finalRecovery.deadLettered[0].situacao, "falhou");
        assert.equal(
          finalRecovery.deadLettered[0].falhouEm?.getTime(),
          t52.getTime(),
        );
        assert.equal(finalRecovery.deadLettered[0].leaseAte, null);
        assert.equal(finalRecovery.deadLettered[0].leaseToken, null);

        // Não volta mais a ser coletado.
        const neverAgain = await claimNextJob(prisma, {
          workerId: "worker-d",
          queue,
          now: new Date(t52.getTime() + 3_600_000),
        });
        assert.equal(neverAgain, null);
      } finally {
        await cleanupQueue(prisma, queue);
      }
    });

    it("conclui com resultado, aplica falha não-retentável e cancela pendentes com segurança", async () => {
      const queue = uniqueQueue("lifecycle");
      const now = new Date("2026-12-28T15:00:00.000Z");

      try {
        // 1. Conclusão bem-sucedida com resultado JSON.
        const { job: okJob } = await enqueueJob(prisma, {
          tipo: "campanha.executar",
          fila: queue,
          disponivelEm: now,
        });
        const claimedOk = await claimNextJob(prisma, {
          workerId: "worker-ok",
          queue,
          now,
        });
        assert.ok(claimedOk);
        const completed = await completeJob(prisma, {
          jobId: okJob.id,
          workerId: "worker-ok",
          leaseToken: claimedOk.leaseToken!,
          result: { enviados: 12, bloqueados: 1 },
          now: new Date(now.getTime() + 1_000),
        });
        assert.ok(completed);
        assert.equal(completed.situacao, "concluido");
        assert.deepEqual(completed.resultado, { enviados: 12, bloqueados: 1 });
        // Segunda conclusão ou cancelamento em estado terminal retorna null sem erro 55000.
        assert.equal(
          await completeJob(prisma, {
            jobId: okJob.id,
            workerId: "worker-ok",
            leaseToken: claimedOk.leaseToken!,
            now,
          }),
          null,
        );
        assert.equal(await cancelJob(prisma, { jobId: okJob.id, now }), null);

        // 2. Falha definitiva (retryable: false) encerra na tentativa 1 mesmo com maxTentativas = 5.
        const { job: fatalJob } = await enqueueJob(prisma, {
          tipo: "importacao.processar",
          fila: queue,
          maxTentativas: 5,
          disponivelEm: now,
        });
        const claimedFatal = await claimNextJob(prisma, {
          workerId: "worker-fatal",
          queue,
          now,
        });
        assert.ok(claimedFatal);
        const failed = await failJob(prisma, {
          jobId: fatalJob.id,
          workerId: "worker-fatal",
          leaseToken: claimedFatal.leaseToken!,
          error: "Arquivo corrompido",
          retryable: false,
          now,
        });
        assert.ok(failed);
        assert.equal(failed.situacao, "falhou");
        assert.equal(failed.tentativas, 1);

        // 3. Cancelamento de trabalho pendente.
        const { job: pendingJob } = await enqueueJob(prisma, {
          tipo: "automacao.disparar",
          fila: queue,
          disponivelEm: new Date(now.getTime() + 60_000),
        });
        const canceled = await cancelJob(prisma, {
          jobId: pendingJob.id,
          reason: "Contato registrou opt-out antes do disparo.",
          now,
        });
        assert.ok(canceled);
        assert.equal(canceled.situacao, "cancelado");
        assert.equal(canceled.canceladoEm?.getTime(), now.getTime());
        assert.match(canceled.ultimoErro ?? "", /opt-out/);
      } finally {
        await cleanupQueue(prisma, queue);
      }
    });
  },
);
