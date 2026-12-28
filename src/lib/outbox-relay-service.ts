import { Prisma, type PrismaClient } from "@/generated/prisma/client.ts";
import {
  DEFAULT_BACKOFF_BASE_SECONDS,
  DEFAULT_LEASE_MS,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_MAX_BACKOFF_SECONDS,
  enqueueJob,
  sanitizeJobError,
  type DurableJob,
} from "@/lib/job-queue-service.ts";

export type OutboxStatus = "pendente" | "processando" | "publicado" | "falhou";

export type OutboxDb =
  | Pick<PrismaClient, "$queryRaw">
  | Pick<Prisma.TransactionClient, "$queryRaw">;

export interface OutboxDomainEvent {
  id: string;
  criadoEm: Date;
  tipo: string;
  versaoEsquema: number;
  agregadoTipo: string;
  agregadoId: string;
  contatoId: string | null;
  atorTipo: string;
  atorId: string | null;
  payload: Record<string, unknown>;
  chaveDeduplicacao: string | null;
  correlacaoId: string;
}

export interface ClaimedOutboxMessage {
  id: string;
  criadoEm: Date;
  atualizadoEm: Date;
  eventoId: string;
  topico: string;
  situacao: OutboxStatus;
  tentativas: number;
  disponivelEm: Date;
  bloqueadoAte: Date | null;
  publicadoEm: Date | null;
  ultimoErro: string | null;
  evento: OutboxDomainEvent;
}

export interface OutboxMessageRecord {
  id: string;
  criadoEm: Date;
  atualizadoEm: Date;
  eventoId: string;
  topico: string;
  situacao: OutboxStatus;
  tentativas: number;
  disponivelEm: Date;
  bloqueadoAte: Date | null;
  publicadoEm: Date | null;
  ultimoErro: string | null;
}

export interface RecoverExpiredOutboxOptions {
  limit?: number;
  maxAttempts?: number;
  backoffBaseSeconds?: number;
  maxBackoffSeconds?: number;
  now?: Date;
}

export interface RecoverExpiredOutboxResult {
  recovered: OutboxMessageRecord[];
  requeued: OutboxMessageRecord[];
  deadLettered: OutboxMessageRecord[];
}

export interface ClaimOutboxMessagesOptions {
  limit?: number;
  leaseMs?: number;
  maxAttempts?: number;
  backoffBaseSeconds?: number;
  maxBackoffSeconds?: number;
  recoverExpired?: boolean;
  recoverLimit?: number;
  now?: Date;
}

export interface FailOutboxMessageInput {
  messageId: string;
  error: unknown;
  expectedAttempt?: number;
  maxAttempts?: number;
  backoffBaseSeconds?: number;
  maxBackoffSeconds?: number;
  retryable?: boolean;
  now?: Date;
}

export interface RelayOutboxOptions extends ClaimOutboxMessagesOptions {
  targetQueue?: string;
  jobPriority?: number;
  jobMaxAttempts?: number;
  jobBackoffBaseSeconds?: number;
}

export interface RelayOutboxItemResult {
  messageId: string;
  eventoId: string;
  topico: string;
  status: "publicado" | "reagendado" | "falhou";
  jobId: string | null;
  deduplicated: boolean;
}

export interface RelayOutboxBatchResult {
  recovered: number;
  claimed: number;
  published: number;
  deduplicated: number;
  failed: number;
  items: RelayOutboxItemResult[];
}

export const OUTBOX_JOB_TYPE = "outbox.publicar";
export const OUTBOX_DEFAULT_QUEUE = "outbox";
export const OUTBOX_DEFAULT_BATCH_LIMIT = 25;
export const OUTBOX_DEFAULT_RECOVER_LIMIT = 50;

const MIN_ATTEMPTS = 1;
const MAX_ATTEMPTS = 100;
const MIN_BACKOFF_SECONDS = 1;
const MAX_BACKOFF_SECONDS = 86_400;
const MIN_LEASE_MS = 1_000;
const MAX_LEASE_MS = 3_600_000;
const MAX_BATCH_LIMIT = 100;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface CaixaSaidaRow {
  id: string;
  criado_em: Date | string;
  atualizado_em: Date | string;
  evento_id: string;
  topico: string;
  situacao: OutboxStatus;
  tentativas: number;
  disponivel_em: Date | string;
  bloqueado_ate: Date | string | null;
  publicado_em: Date | string | null;
  ultimo_erro: string | null;
}

interface ClaimedOutboxRow extends CaixaSaidaRow {
  evento_criado_em: Date | string;
  evento_tipo: string;
  evento_versao_esquema: number;
  evento_agregado_tipo: string;
  evento_agregado_id: string;
  evento_contato_id: string | null;
  evento_ator_tipo: string;
  evento_ator_id: string | null;
  evento_payload: Record<string, unknown>;
  evento_chave_deduplicacao: string | null;
  evento_correlacao_id: string;
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function toNullableDate(value: Date | string | null): Date | null {
  return value === null ? null : toDate(value);
}

function assertIntegerInRange(
  value: number,
  min: number,
  max: number,
  label: string,
): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${label} deve ser um inteiro entre ${min} e ${max}.`);
  }
  return value;
}

function assertValidDate(value: Date, label: string): Date {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new RangeError(`${label} deve ser uma data válida.`);
  }
  return value;
}

function assertUuid(value: string, label: string): string {
  if (typeof value !== "string" || !UUID_REGEX.test(value)) {
    throw new RangeError(`${label} deve ser um UUID válido.`);
  }
  return value;
}

function mapOutboxRow(row: CaixaSaidaRow): OutboxMessageRecord {
  return {
    id: row.id,
    criadoEm: toDate(row.criado_em),
    atualizadoEm: toDate(row.atualizado_em),
    eventoId: row.evento_id,
    topico: row.topico,
    situacao: row.situacao,
    tentativas: Number(row.tentativas),
    disponivelEm: toDate(row.disponivel_em),
    bloqueadoAte: toNullableDate(row.bloqueado_ate),
    publicadoEm: toNullableDate(row.publicado_em),
    ultimoErro: row.ultimo_erro,
  };
}

function mapClaimedOutboxRow(row: ClaimedOutboxRow): ClaimedOutboxMessage {
  return {
    ...mapOutboxRow(row),
    evento: {
      id: row.evento_id,
      criadoEm: toDate(row.evento_criado_em),
      tipo: row.evento_tipo,
      versaoEsquema: Number(row.evento_versao_esquema),
      agregadoTipo: row.evento_agregado_tipo,
      agregadoId: row.evento_agregado_id,
      contatoId: row.evento_contato_id,
      atorTipo: row.evento_ator_tipo,
      atorId: row.evento_ator_id,
      payload: row.evento_payload ?? {},
      chaveDeduplicacao: row.evento_chave_deduplicacao,
      correlacaoId: row.evento_correlacao_id,
    },
  };
}

/**
 * Chave natural determinística usada ao encaminhar um evento da Outbox
 * (`caixa_saida`) para a fila durável (`fila_trabalhos`).
 */
export function buildOutboxJobDedupKey(eventoId: string): string {
  assertUuid(eventoId, "eventoId");
  return `outbox:${eventoId}`;
}

/**
 * Recupera mensagens da Outbox (`caixa_saida`) cujo lease (`bloqueado_ate`)
 * expirou, usando `FOR UPDATE OF c SKIP LOCKED`.
 * - Se `tentativas < maxAttempts`, volta para `pendente` com backoff exponencial.
 * - Se `tentativas >= maxAttempts`, encerra como `falhou` (dead-letter).
 */
export async function recoverExpiredOutboxMessages(
  db: OutboxDb,
  options: RecoverExpiredOutboxOptions = {},
): Promise<RecoverExpiredOutboxResult> {
  const limit = assertIntegerInRange(
    options.limit ?? OUTBOX_DEFAULT_RECOVER_LIMIT,
    1,
    MAX_BATCH_LIMIT,
    "limit",
  );
  const maxAttempts = assertIntegerInRange(
    options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    MIN_ATTEMPTS,
    MAX_ATTEMPTS,
    "maxAttempts",
  );
  const backoffBaseSeconds = assertIntegerInRange(
    options.backoffBaseSeconds ?? DEFAULT_BACKOFF_BASE_SECONDS,
    MIN_BACKOFF_SECONDS,
    MAX_BACKOFF_SECONDS,
    "backoffBaseSeconds",
  );
  const maxBackoffSeconds = assertIntegerInRange(
    options.maxBackoffSeconds ?? DEFAULT_MAX_BACKOFF_SECONDS,
    MIN_BACKOFF_SECONDS,
    MAX_BACKOFF_SECONDS,
    "maxBackoffSeconds",
  );
  const now =
    options.now !== undefined ? assertValidDate(options.now, "now") : null;

  const rows = await db.$queryRaw<CaixaSaidaRow[]>`
    WITH referencia AS (
      SELECT COALESCE(${now}::timestamptz, clock_timestamp()) AS agora
    ),
    expirados AS (
      SELECT c.id, c.tentativas
      FROM caixa_saida AS c
      CROSS JOIN referencia AS r
      WHERE c.situacao = 'processando'
        AND c.bloqueado_ate IS NOT NULL
        AND c.bloqueado_ate <= r.agora
      ORDER BY c.bloqueado_ate ASC, c.id ASC
      LIMIT ${limit}::integer
      FOR UPDATE OF c SKIP LOCKED
    )
    UPDATE caixa_saida AS c
    SET
      situacao = CASE
        WHEN e.tentativas >= ${maxAttempts}::integer THEN 'falhou'
        ELSE 'pendente'
      END,
      disponivel_em = CASE
        WHEN e.tentativas >= ${maxAttempts}::integer THEN c.disponivel_em
        ELSE r.agora + (
          LEAST(
            ${maxBackoffSeconds}::bigint,
            ${backoffBaseSeconds}::bigint * (1::bigint << LEAST(GREATEST(e.tentativas - 1, 0), 20))
          ) * INTERVAL '1 second'
        )
      END,
      bloqueado_ate = NULL,
      ultimo_erro = CASE
        WHEN e.tentativas >= ${maxAttempts}::integer
          THEN 'Lease expirado na caixa_saida após esgotar o limite de tentativas.'
        ELSE 'Lease expirado na caixa_saida; mensagem reenfileirada com backoff.'
      END
    FROM expirados AS e
    CROSS JOIN referencia AS r
    WHERE c.id = e.id
    RETURNING c.*
  `;

  const recovered = rows.map(mapOutboxRow);
  return {
    recovered,
    requeued: recovered.filter((item) => item.situacao === "pendente"),
    deadLettered: recovered.filter((item) => item.situacao === "falhou"),
  };
}

/**
 * Reserva até `limit` mensagens elegíveis de `caixa_saida` usando
 * `FOR UPDATE OF c SKIP LOCKED` e aplica lease em `bloqueado_ate`.
 */
export async function claimOutboxMessages(
  db: OutboxDb,
  options: ClaimOutboxMessagesOptions = {},
): Promise<{
  messages: ClaimedOutboxMessage[];
  recoveredCount: number;
}> {
  const limit = assertIntegerInRange(
    options.limit ?? OUTBOX_DEFAULT_BATCH_LIMIT,
    1,
    MAX_BATCH_LIMIT,
    "limit",
  );
  const leaseMs = assertIntegerInRange(
    options.leaseMs ?? DEFAULT_LEASE_MS,
    MIN_LEASE_MS,
    MAX_LEASE_MS,
    "leaseMs",
  );
  const maxAttempts = assertIntegerInRange(
    options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    MIN_ATTEMPTS,
    MAX_ATTEMPTS,
    "maxAttempts",
  );
  const now =
    options.now !== undefined ? assertValidDate(options.now, "now") : null;

  let recoveredCount = 0;
  if (options.recoverExpired !== false) {
    const recovery = await recoverExpiredOutboxMessages(db, {
      limit: options.recoverLimit ?? OUTBOX_DEFAULT_RECOVER_LIMIT,
      maxAttempts,
      backoffBaseSeconds:
        options.backoffBaseSeconds ?? DEFAULT_BACKOFF_BASE_SECONDS,
      maxBackoffSeconds:
        options.maxBackoffSeconds ?? DEFAULT_MAX_BACKOFF_SECONDS,
      now: now ?? undefined,
    });
    recoveredCount = recovery.recovered.length;
  }

  const rows = await db.$queryRaw<ClaimedOutboxRow[]>`
    WITH referencia AS (
      SELECT COALESCE(${now}::timestamptz, clock_timestamp()) AS agora
    ),
    selecionados AS (
      SELECT c.id
      FROM caixa_saida AS c
      CROSS JOIN referencia AS r
      WHERE c.situacao = 'pendente'
        AND c.disponivel_em <= r.agora
        AND c.tentativas < ${maxAttempts}::integer
      ORDER BY c.disponivel_em ASC, c.criado_em ASC, c.id ASC
      LIMIT ${limit}::integer
      FOR UPDATE OF c SKIP LOCKED
    ),
    atualizados AS (
      UPDATE caixa_saida AS c
      SET
        situacao = 'processando',
        tentativas = c.tentativas + 1,
        bloqueado_ate = r.agora + (${leaseMs}::bigint * INTERVAL '1 millisecond')
      FROM selecionados AS s
      CROSS JOIN referencia AS r
      WHERE c.id = s.id
      RETURNING c.*
    )
    SELECT
      a.*,
      e.criado_em AS evento_criado_em,
      e.tipo AS evento_tipo,
      e.versao_esquema AS evento_versao_esquema,
      e.agregado_tipo AS evento_agregado_tipo,
      e.agregado_id AS evento_agregado_id,
      e.contato_id AS evento_contato_id,
      e.ator_tipo AS evento_ator_tipo,
      e.ator_id AS evento_ator_id,
      e.payload AS evento_payload,
      e.chave_deduplicacao AS evento_chave_deduplicacao,
      e.correlacao_id AS evento_correlacao_id
    FROM atualizados AS a
    INNER JOIN eventos_dominio AS e ON e.id = a.evento_id
    ORDER BY a.disponivel_em ASC, a.criado_em ASC, a.id ASC
  `;

  return {
    messages: rows.map(mapClaimedOutboxRow),
    recoveredCount,
  };
}

/**
 * Conclui a publicação de uma mensagem da `caixa_saida`.
 * Quando `expectedAttempt` é informado, impede sobrescrita por worker atrasado (fencing).
 * Retorna `null` se a mensagem já tiver sido finalizada ou retomada por outro worker (sem erro 55000).
 */
export async function markOutboxPublished(
  db: OutboxDb,
  input: { messageId: string; expectedAttempt?: number; now?: Date },
): Promise<OutboxMessageRecord | null> {
  const messageId = assertUuid(input.messageId, "messageId");
  const expectedAttempt =
    input.expectedAttempt !== undefined
      ? assertIntegerInRange(
          input.expectedAttempt,
          MIN_ATTEMPTS,
          MAX_ATTEMPTS,
          "expectedAttempt",
        )
      : null;
  const now =
    input.now !== undefined ? assertValidDate(input.now, "now") : null;
  const attemptFilter =
    expectedAttempt !== null
      ? Prisma.sql`AND c.tentativas = ${expectedAttempt}::integer`
      : Prisma.empty;

  const rows = await db.$queryRaw<CaixaSaidaRow[]>`
    WITH referencia AS (
      SELECT COALESCE(${now}::timestamptz, clock_timestamp()) AS agora
    )
    UPDATE caixa_saida AS c
    SET
      situacao = 'publicado',
      publicado_em = r.agora,
      bloqueado_ate = NULL,
      ultimo_erro = NULL
    FROM referencia AS r
    WHERE c.id = ${messageId}::uuid
      AND c.situacao = 'processando'
      ${attemptFilter}
    RETURNING c.*
  `;

  return rows.length > 0 ? mapOutboxRow(rows[0]) : null;
}

/**
 * Registra falha na publicação de uma mensagem da `caixa_saida` com erro sanitizado,
 * aplicando backoff exponencial ou encerrando como `falhou` (dead-letter).
 * Quando `expectedAttempt` é informado, impede sobrescrita por worker atrasado (fencing).
 */
export async function failOutboxMessage(
  db: OutboxDb,
  input: FailOutboxMessageInput,
): Promise<OutboxMessageRecord | null> {
  const messageId = assertUuid(input.messageId, "messageId");
  const expectedAttempt =
    input.expectedAttempt !== undefined
      ? assertIntegerInRange(
          input.expectedAttempt,
          MIN_ATTEMPTS,
          MAX_ATTEMPTS,
          "expectedAttempt",
        )
      : null;
  const maxAttempts = assertIntegerInRange(
    input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    MIN_ATTEMPTS,
    MAX_ATTEMPTS,
    "maxAttempts",
  );
  const backoffBaseSeconds = assertIntegerInRange(
    input.backoffBaseSeconds ?? DEFAULT_BACKOFF_BASE_SECONDS,
    MIN_BACKOFF_SECONDS,
    MAX_BACKOFF_SECONDS,
    "backoffBaseSeconds",
  );
  const maxBackoffSeconds = assertIntegerInRange(
    input.maxBackoffSeconds ?? DEFAULT_MAX_BACKOFF_SECONDS,
    MIN_BACKOFF_SECONDS,
    MAX_BACKOFF_SECONDS,
    "maxBackoffSeconds",
  );
  const retryable = input.retryable !== false;
  const now =
    input.now !== undefined ? assertValidDate(input.now, "now") : null;
  const sanitizedError = sanitizeJobError(input.error);
  const attemptFilter =
    expectedAttempt !== null
      ? Prisma.sql`AND c.tentativas = ${expectedAttempt}::integer`
      : Prisma.empty;

  const rows = await db.$queryRaw<CaixaSaidaRow[]>`
    WITH referencia AS (
      SELECT COALESCE(${now}::timestamptz, clock_timestamp()) AS agora
    )
    UPDATE caixa_saida AS c
    SET
      situacao = CASE
        WHEN ${retryable}::boolean AND c.tentativas < ${maxAttempts}::integer THEN 'pendente'
        ELSE 'falhou'
      END,
      disponivel_em = CASE
        WHEN ${retryable}::boolean AND c.tentativas < ${maxAttempts}::integer THEN
          r.agora + (
            LEAST(
              ${maxBackoffSeconds}::bigint,
              ${backoffBaseSeconds}::bigint * (1::bigint << LEAST(GREATEST(c.tentativas - 1, 0), 20))
            ) * INTERVAL '1 second'
          )
        ELSE c.disponivel_em
      END,
      bloqueado_ate = NULL,
      ultimo_erro = ${sanitizedError}::varchar
    FROM referencia AS r
    WHERE c.id = ${messageId}::uuid
      AND c.situacao = 'processando'
      ${attemptFilter}
    RETURNING c.*
  `;

  return rows.length > 0 ? mapOutboxRow(rows[0]) : null;
}

/**
 * Coleta um lote da Outbox (`caixa_saida`) com `FOR UPDATE SKIP LOCKED` e
 * encaminha cada evento de forma transacional e idempotente para `fila_trabalhos`
 * (`tipo = 'outbox.publicar'`, `chaveDeduplicacao = 'outbox:<eventoId>'`).
 *
 * Não executa nenhum I/O externo dentro de `$transaction`.
 */
export async function relayOutboxBatch(
  prisma: PrismaClient,
  options: RelayOutboxOptions = {},
): Promise<RelayOutboxBatchResult> {
  const { messages, recoveredCount } = await claimOutboxMessages(prisma, options);
  const items: RelayOutboxItemResult[] = [];
  let published = 0;
  let deduplicated = 0;
  let failed = 0;

  for (const message of messages) {
    try {
      const outcome = await prisma.$transaction(async (tx) => {
        const enqueued = await enqueueJob(tx, {
          tipo: OUTBOX_JOB_TYPE,
          fila: options.targetQueue ?? OUTBOX_DEFAULT_QUEUE,
          prioridade: options.jobPriority ?? 50,
          chaveDeduplicacao: buildOutboxJobDedupKey(message.eventoId),
          eventoDominioId: message.eventoId,
          correlacaoId: message.evento.correlacaoId,
          maxTentativas: options.jobMaxAttempts ?? DEFAULT_MAX_ATTEMPTS,
          backoffBaseSegundos:
            options.jobBackoffBaseSeconds ?? DEFAULT_BACKOFF_BASE_SECONDS,
          disponivelEm: options.now,
          payload: {
            outboxMessageId: message.id,
            eventoId: message.eventoId,
            eventoTipo: message.evento.tipo,
            topico: message.topico,
            versaoEsquema: message.evento.versaoEsquema,
            agregadoTipo: message.evento.agregadoTipo,
            agregadoId: message.evento.agregadoId,
            contatoId: message.evento.contatoId,
          },
        });

        const marked = await markOutboxPublished(tx, {
          messageId: message.id,
          expectedAttempt: message.tentativas,
          now: options.now,
        });

        return { enqueued, marked };
      });

      if (!outcome.marked) {
        continue;
      }

      published += 1;
      if (outcome.enqueued.deduplicated) deduplicated += 1;
      items.push({
        messageId: message.id,
        eventoId: message.eventoId,
        topico: message.topico,
        status: "publicado",
        jobId: outcome.enqueued.job.id,
        deduplicated: outcome.enqueued.deduplicated,
      });
    } catch (error) {
      failed += 1;
      const updated = await failOutboxMessage(prisma, {
        messageId: message.id,
        expectedAttempt: message.tentativas,
        error,
        maxAttempts: options.maxAttempts,
        backoffBaseSeconds: options.backoffBaseSeconds,
        maxBackoffSeconds: options.maxBackoffSeconds,
        now: options.now,
      });
      items.push({
        messageId: message.id,
        eventoId: message.eventoId,
        topico: message.topico,
        status: updated?.situacao === "falhou" ? "falhou" : "reagendado",
        jobId: null,
        deduplicated: false,
      });
    }
  }

  return {
    recovered: recoveredCount,
    claimed: messages.length,
    published,
    deduplicated,
    failed,
    items,
  };
}

export type { DurableJob };
