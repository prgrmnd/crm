import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@/generated/prisma/client.ts";

export type JobStatus =
  | "pendente"
  | "processando"
  | "concluido"
  | "falhou"
  | "cancelado";

export type JobQueueDb =
  | Pick<PrismaClient, "$queryRaw">
  | Pick<Prisma.TransactionClient, "$queryRaw">;

export interface DurableJob {
  id: string;
  criadoEm: Date;
  atualizadoEm: Date;
  tipo: string;
  fila: string;
  prioridade: number;
  situacao: JobStatus;
  payload: Record<string, unknown>;
  chaveDeduplicacao: string | null;
  eventoDominioId: string | null;
  correlacaoId: string;
  tentativas: number;
  maxTentativas: number;
  backoffBaseSegundos: number;
  disponivelEm: Date;
  reservadoPor: string | null;
  reservadoEm: Date | null;
  leaseAte: Date | null;
  leaseToken: string | null;
  concluidoEm: Date | null;
  falhouEm: Date | null;
  canceladoEm: Date | null;
  ultimoErro: string | null;
  resultado: Record<string, unknown> | null;
}

export interface EnqueueJobInput {
  tipo: string;
  fila?: string;
  prioridade?: number;
  payload?: Record<string, unknown>;
  chaveDeduplicacao?: string | null;
  eventoDominioId?: string | null;
  correlacaoId?: string;
  maxTentativas?: number;
  backoffBaseSegundos?: number;
  disponivelEm?: Date;
}

export interface EnqueueJobResult {
  job: DurableJob;
  deduplicated: boolean;
}

export interface RecoverExpiredLeasesOptions {
  queue?: string;
  limit?: number;
  now?: Date;
  maxBackoffSeconds?: number;
}

export interface RecoverExpiredLeasesResult {
  recovered: DurableJob[];
  requeued: DurableJob[];
  deadLettered: DurableJob[];
}

export interface ClaimJobsOptions {
  workerId: string;
  queue?: string;
  types?: string[];
  limit?: number;
  leaseMs?: number;
  now?: Date;
  recoverExpired?: boolean;
  recoverLimit?: number;
  maxBackoffSeconds?: number;
}

export interface RenewJobLeaseInput {
  jobId: string;
  workerId: string;
  leaseToken: string;
  leaseMs?: number;
  now?: Date;
}

export interface CompleteJobInput {
  jobId: string;
  workerId: string;
  leaseToken: string;
  result?: Record<string, unknown> | null;
  now?: Date;
}

export interface FailJobInput {
  jobId: string;
  workerId: string;
  leaseToken: string;
  error: unknown;
  retryable?: boolean;
  retryDelaySeconds?: number;
  maxBackoffSeconds?: number;
  now?: Date;
}

export interface CancelJobInput {
  jobId: string;
  reason?: string | null;
  now?: Date;
}

export const DEFAULT_QUEUE = "padrao";
export const DEFAULT_PRIORITY = 100;
export const DEFAULT_MAX_ATTEMPTS = 5;
export const DEFAULT_BACKOFF_BASE_SECONDS = 30;
export const DEFAULT_MAX_BACKOFF_SECONDS = 3600;
export const DEFAULT_LEASE_MS = 60_000;
export const DEFAULT_CLAIM_LIMIT = 1;
export const DEFAULT_RECOVER_LIMIT = 50;

const MIN_PRIORITY = 0;
const MAX_PRIORITY = 1000;
const MIN_ATTEMPTS = 1;
const MAX_ATTEMPTS = 100;
const MIN_BACKOFF_SECONDS = 1;
const MAX_BACKOFF_SECONDS = 86_400;
const MIN_LEASE_MS = 1_000;
const MAX_LEASE_MS = 3_600_000;
const MAX_BATCH_LIMIT = 100;
const MAX_ERROR_LENGTH = 2_000;
const MAX_WORKER_ID_LENGTH = 120;
const MAX_DEDUP_KEY_LENGTH = 200;

const JOB_TYPE_REGEX = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const QUEUE_NAME_REGEX = /^[a-z][a-z0-9_-]*$/;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SENSITIVE_KEY_SEGMENTS =
  "(?:x-api-key|api[_-]?key|private[_-]?key|set-cookie|cookie|authorization|password|passwd|senha|credential|credencial|token|secret|segredo|salt|hash|jwt)";
const QUOTED_SENSITIVE_VALUE_REGEX = new RegExp(
  `(["'\`]?[A-Za-z0-9_.-]*${SENSITIVE_KEY_SEGMENTS}[A-Za-z0-9_.-]*["'\`]?\\s*[:=]\\s*)(["'\`])(?:\\\\.|(?!\\2)[^\\r\\n])*\\2`,
  "gi",
);
const AUTHORIZATION_ASSIGNMENT_REGEX =
  /\b(authorization)(\s*[:=]\s*)(?:(?:bearer|basic|token|apikey|api-key|digest|jwt)\s+)?(?:(["'`])(?:\\.|(?!\3)[^\r\n])*\3|[^\s,;'"}`\]&]+)/gi;
const AUTH_SCHEME_TOKEN_REGEX =
  /\b(Bearer|Basic)\s+(?:(["'`])(?:\\.|(?!\2)[^\r\n])*\2|[^\s,;'"}`\]&]+)/gi;
const UNQUOTED_SENSITIVE_ASSIGNMENT_REGEX = new RegExp(
  `(["'\`]?[A-Za-z0-9_.-]*${SENSITIVE_KEY_SEGMENTS}[A-Za-z0-9_.-]*["'\`]?\\s*[:=]\\s*)(?!\\[redigido\\])([^\\s,;'"\`}\\]&]+)`,
  "gi",
);
const STANDALONE_JWT_REGEX =
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g;
const PROVIDER_KEY_REGEX =
  /(^|[^A-Za-z0-9_])(?:(?:re|RE|sk|SK)_[A-Za-z0-9_-]{3,}|SG\.[A-Za-z0-9._-]{3,})/g;
const URL_CREDENTIALS_REGEX = /([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi;

interface FilaTrabalhoRow {
  id: string;
  criado_em: Date | string;
  atualizado_em: Date | string;
  tipo: string;
  fila: string;
  prioridade: number;
  situacao: JobStatus;
  payload: Record<string, unknown>;
  chave_deduplicacao: string | null;
  evento_dominio_id: string | null;
  correlacao_id: string;
  tentativas: number;
  max_tentativas: number;
  backoff_base_segundos: number;
  disponivel_em: Date | string;
  reservado_por: string | null;
  reservado_em: Date | string | null;
  lease_ate: Date | string | null;
  lease_token: string | null;
  concluido_em: Date | string | null;
  falhou_em: Date | string | null;
  cancelado_em: Date | string | null;
  ultimo_erro: string | null;
  resultado: Record<string, unknown> | null;
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function toNullableDate(value: Date | string | null): Date | null {
  return value === null ? null : toDate(value);
}

function mapJobRow(row: FilaTrabalhoRow): DurableJob {
  return {
    id: row.id,
    criadoEm: toDate(row.criado_em),
    atualizadoEm: toDate(row.atualizado_em),
    tipo: row.tipo,
    fila: row.fila,
    prioridade: Number(row.prioridade),
    situacao: row.situacao,
    payload: row.payload,
    chaveDeduplicacao: row.chave_deduplicacao,
    eventoDominioId: row.evento_dominio_id,
    correlacaoId: row.correlacao_id,
    tentativas: Number(row.tentativas),
    maxTentativas: Number(row.max_tentativas),
    backoffBaseSegundos: Number(row.backoff_base_segundos),
    disponivelEm: toDate(row.disponivel_em),
    reservadoPor: row.reservado_por,
    reservadoEm: toNullableDate(row.reservado_em),
    leaseAte: toNullableDate(row.lease_ate),
    leaseToken: row.lease_token,
    concluidoEm: toNullableDate(row.concluido_em),
    falhouEm: toNullableDate(row.falhou_em),
    canceladoEm: toNullableDate(row.cancelado_em),
    ultimoErro: row.ultimo_erro,
    resultado: row.resultado,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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

function assertJobType(value: string): string {
  if (
    typeof value !== "string" ||
    value.length > 100 ||
    !JOB_TYPE_REGEX.test(value)
  ) {
    throw new RangeError(
      "tipo deve seguir o padrão <contexto>.<acao> em letras minúsculas (máx. 100 caracteres).",
    );
  }
  return value;
}

function assertQueueName(value: string): string {
  if (
    typeof value !== "string" ||
    value.length > 60 ||
    !QUEUE_NAME_REGEX.test(value)
  ) {
    throw new RangeError(
      "fila deve conter apenas letras minúsculas, dígitos, '_' ou '-' (máx. 60 caracteres).",
    );
  }
  return value;
}

function assertWorkerId(value: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || trimmed.length > MAX_WORKER_ID_LENGTH) {
    throw new RangeError(
      `workerId deve ser uma string não vazia com até ${MAX_WORKER_ID_LENGTH} caracteres.`,
    );
  }
  return trimmed;
}

/**
 * Calcula o atraso de backoff exponencial determinístico em segundos:
 * min(maxSeconds, baseSeconds * 2^(attempt - 1)).
 */
export function computeBackoffSeconds(
  attempt: number,
  baseSeconds: number = DEFAULT_BACKOFF_BASE_SECONDS,
  maxSeconds: number = DEFAULT_MAX_BACKOFF_SECONDS,
): number {
  assertIntegerInRange(attempt, MIN_ATTEMPTS, MAX_ATTEMPTS, "attempt");
  assertIntegerInRange(
    baseSeconds,
    MIN_BACKOFF_SECONDS,
    MAX_BACKOFF_SECONDS,
    "baseSeconds",
  );
  assertIntegerInRange(
    maxSeconds,
    MIN_BACKOFF_SECONDS,
    MAX_BACKOFF_SECONDS,
    "maxSeconds",
  );

  const exponent = Math.min(attempt - 1, 20);
  const raw = baseSeconds * 2 ** exponent;
  return Math.min(maxSeconds, raw);
}

/**
 * Normaliza e redige eventuais segredos de uma mensagem de erro antes de gravar em ultimo_erro.
 */
export function sanitizeJobError(error: unknown): string {
  let raw: string;
  if (error instanceof Error) {
    raw = error.message || error.name;
  } else if (typeof error === "string") {
    raw = error;
  } else {
    raw = "Erro inesperado na execução do trabalho.";
  }

  const redacted = raw
    .replace(URL_CREDENTIALS_REGEX, "$1[redigido]:[redigido]@")
    .replace(QUOTED_SENSITIVE_VALUE_REGEX, "$1$2[redigido]$2")
    .replace(AUTHORIZATION_ASSIGNMENT_REGEX, "$1$2[redigido]")
    .replace(AUTH_SCHEME_TOKEN_REGEX, "$1 [redigido]")
    .replace(UNQUOTED_SENSITIVE_ASSIGNMENT_REGEX, "$1[redigido]")
    .replace(STANDALONE_JWT_REGEX, "[redigido]")
    .replace(PROVIDER_KEY_REGEX, "$1[redigido]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

  const normalized = redacted || "Erro inesperado na execução do trabalho.";
  return normalized.length > MAX_ERROR_LENGTH
    ? normalized.slice(0, MAX_ERROR_LENGTH)
    : normalized;
}

/**
 * Enfileira um trabalho transacional na tabela `fila_trabalhos`.
 * Quando `chaveDeduplicacao` já existe, retorna o trabalho existente sem duplicar.
 */
export async function enqueueJob(
  db: JobQueueDb,
  input: EnqueueJobInput,
): Promise<EnqueueJobResult> {
  const tipo = assertJobType(input.tipo);
  const fila = assertQueueName(input.fila ?? DEFAULT_QUEUE);
  const prioridade = assertIntegerInRange(
    input.prioridade ?? DEFAULT_PRIORITY,
    MIN_PRIORITY,
    MAX_PRIORITY,
    "prioridade",
  );
  const maxTentativas = assertIntegerInRange(
    input.maxTentativas ?? DEFAULT_MAX_ATTEMPTS,
    MIN_ATTEMPTS,
    MAX_ATTEMPTS,
    "maxTentativas",
  );
  const backoffBaseSegundos = assertIntegerInRange(
    input.backoffBaseSegundos ?? DEFAULT_BACKOFF_BASE_SECONDS,
    MIN_BACKOFF_SECONDS,
    MAX_BACKOFF_SECONDS,
    "backoffBaseSegundos",
  );

  const payload = input.payload ?? {};
  if (!isPlainObject(payload)) {
    throw new RangeError("payload deve ser um objeto JSON.");
  }

  let chaveDeduplicacao: string | null = null;
  if (input.chaveDeduplicacao !== undefined && input.chaveDeduplicacao !== null) {
    const trimmed = input.chaveDeduplicacao.trim();
    if (!trimmed || trimmed.length > MAX_DEDUP_KEY_LENGTH) {
      throw new RangeError(
        `chaveDeduplicacao deve ser não vazia com até ${MAX_DEDUP_KEY_LENGTH} caracteres.`,
      );
    }
    chaveDeduplicacao = trimmed;
  }

  const eventoDominioId =
    input.eventoDominioId !== undefined && input.eventoDominioId !== null
      ? assertUuid(input.eventoDominioId, "eventoDominioId")
      : null;

  const correlacaoId =
    input.correlacaoId !== undefined
      ? assertUuid(input.correlacaoId, "correlacaoId")
      : randomUUID();

  const disponivelEm =
    input.disponivelEm !== undefined
      ? assertValidDate(input.disponivelEm, "disponivelEm")
      : null;

  const payloadJson = JSON.stringify(payload);

  const inserted = await db.$queryRaw<FilaTrabalhoRow[]>`
    INSERT INTO fila_trabalhos (
      tipo,
      fila,
      prioridade,
      payload,
      chave_deduplicacao,
      evento_dominio_id,
      correlacao_id,
      max_tentativas,
      backoff_base_segundos,
      disponivel_em
    )
    VALUES (
      ${tipo}::varchar,
      ${fila}::varchar,
      ${prioridade}::smallint,
      ${payloadJson}::jsonb,
      ${chaveDeduplicacao}::varchar,
      ${eventoDominioId}::uuid,
      ${correlacaoId}::uuid,
      ${maxTentativas}::integer,
      ${backoffBaseSegundos}::integer,
      COALESCE(${disponivelEm}::timestamptz, CURRENT_TIMESTAMP)
    )
    ON CONFLICT (chave_deduplicacao) DO NOTHING
    RETURNING *
  `;

  if (inserted.length > 0) {
    return { job: mapJobRow(inserted[0]), deduplicated: false };
  }

  if (chaveDeduplicacao) {
    const existing = await db.$queryRaw<FilaTrabalhoRow[]>`
      SELECT *
      FROM fila_trabalhos
      WHERE chave_deduplicacao = ${chaveDeduplicacao}::varchar
      LIMIT 1
    `;
    if (existing.length > 0) {
      return { job: mapJobRow(existing[0]), deduplicated: true };
    }
  }

  throw new Error(
    "Não foi possível enfileirar ou localizar o trabalho deduplicado.",
  );
}

/**
 * Recupera trabalhos cujo lease expirou via `FOR UPDATE SKIP LOCKED`.
 * - Se `tentativas < max_tentativas`, retorna para `pendente` com backoff exponencial.
 * - Se `tentativas >= max_tentativas`, encerra como `falhou` (dead-letter).
 */
export async function recoverExpiredLeases(
  db: JobQueueDb,
  options: RecoverExpiredLeasesOptions = {},
): Promise<RecoverExpiredLeasesResult> {
  const queue =
    options.queue !== undefined ? assertQueueName(options.queue) : null;
  const limit = assertIntegerInRange(
    options.limit ?? DEFAULT_RECOVER_LIMIT,
    1,
    MAX_BATCH_LIMIT,
    "limit",
  );
  const maxBackoffSeconds = assertIntegerInRange(
    options.maxBackoffSeconds ?? DEFAULT_MAX_BACKOFF_SECONDS,
    MIN_BACKOFF_SECONDS,
    MAX_BACKOFF_SECONDS,
    "maxBackoffSeconds",
  );
  const now =
    options.now !== undefined ? assertValidDate(options.now, "now") : null;

  const queueFilter = queue
    ? Prisma.sql`AND f.fila = ${queue}::varchar`
    : Prisma.empty;

  const rows = await db.$queryRaw<FilaTrabalhoRow[]>`
    WITH referencia AS (
      SELECT COALESCE(${now}::timestamptz, clock_timestamp()) AS agora
    ),
    expirados AS (
      SELECT f.id, f.tentativas, f.max_tentativas, f.backoff_base_segundos
      FROM fila_trabalhos AS f
      CROSS JOIN referencia AS r
      WHERE f.situacao = 'processando'
        AND f.lease_ate <= r.agora
        ${queueFilter}
      ORDER BY f.lease_ate ASC, f.id ASC
      LIMIT ${limit}::integer
      FOR UPDATE OF f SKIP LOCKED
    )
    UPDATE fila_trabalhos AS f
    SET
      situacao = CASE
        WHEN e.tentativas >= e.max_tentativas THEN 'falhou'
        ELSE 'pendente'
      END,
      disponivel_em = CASE
        WHEN e.tentativas >= e.max_tentativas THEN f.disponivel_em
        ELSE r.agora + (
          LEAST(
            ${maxBackoffSeconds}::bigint,
            e.backoff_base_segundos::bigint * (1::bigint << LEAST(GREATEST(e.tentativas - 1, 0), 20))
          ) * INTERVAL '1 second'
        )
      END,
      falhou_em = CASE
        WHEN e.tentativas >= e.max_tentativas THEN r.agora
        ELSE NULL
      END,
      reservado_por = NULL,
      reservado_em = NULL,
      lease_ate = NULL,
      lease_token = NULL,
      ultimo_erro = CASE
        WHEN e.tentativas >= e.max_tentativas
          THEN 'Lease expirado após esgotar o limite de tentativas.'
        ELSE 'Lease expirado; trabalho reenfileirado com backoff.'
      END
    FROM expirados AS e
    CROSS JOIN referencia AS r
    WHERE f.id = e.id
    RETURNING f.*
  `;

  const recovered = rows.map(mapJobRow);
  const requeued = recovered.filter((job) => job.situacao === "pendente");
  const deadLettered = recovered.filter((job) => job.situacao === "falhou");

  return { recovered, requeued, deadLettered };
}

/**
 * Reserva até `limit` trabalhos elegíveis via `FOR UPDATE SKIP LOCKED` sem disputa
 * entre workers concorrentes. Por padrão, recupera leases expirados antes da coleta.
 */
export async function claimJobs(
  db: JobQueueDb,
  options: ClaimJobsOptions,
): Promise<DurableJob[]> {
  const workerId = assertWorkerId(options.workerId);
  const queue =
    options.queue !== undefined ? assertQueueName(options.queue) : null;
  const limit = assertIntegerInRange(
    options.limit ?? DEFAULT_CLAIM_LIMIT,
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
  const now =
    options.now !== undefined ? assertValidDate(options.now, "now") : null;

  let types: string[] | null = null;
  if (options.types !== undefined) {
    if (!Array.isArray(options.types) || options.types.length === 0) {
      throw new RangeError("types deve ser uma lista não vazia quando informado.");
    }
    types = options.types.map((t) => assertJobType(t));
  }

  if (options.recoverExpired !== false) {
    await recoverExpiredLeases(db, {
      queue: queue ?? undefined,
      limit: options.recoverLimit ?? DEFAULT_RECOVER_LIMIT,
      now: now ?? undefined,
      maxBackoffSeconds: options.maxBackoffSeconds ?? DEFAULT_MAX_BACKOFF_SECONDS,
    });
  }

  const queueFilter = queue
    ? Prisma.sql`AND f.fila = ${queue}::varchar`
    : Prisma.empty;
  const typeFilter = types
    ? Prisma.sql`AND f.tipo IN (${Prisma.join(types)})`
    : Prisma.empty;

  const rows = await db.$queryRaw<FilaTrabalhoRow[]>`
    WITH referencia AS (
      SELECT COALESCE(${now}::timestamptz, clock_timestamp()) AS agora
    ),
    selecionados AS (
      SELECT f.id
      FROM fila_trabalhos AS f
      CROSS JOIN referencia AS r
      WHERE f.situacao = 'pendente'
        AND f.disponivel_em <= r.agora
        AND f.tentativas < f.max_tentativas
        ${queueFilter}
        ${typeFilter}
      ORDER BY f.prioridade ASC, f.disponivel_em ASC, f.criado_em ASC, f.id ASC
      LIMIT ${limit}::integer
      FOR UPDATE OF f SKIP LOCKED
    )
    UPDATE fila_trabalhos AS f
    SET
      situacao = 'processando',
      tentativas = f.tentativas + 1,
      reservado_por = ${workerId}::varchar,
      reservado_em = r.agora,
      lease_ate = r.agora + (${leaseMs}::bigint * INTERVAL '1 millisecond'),
      lease_token = gen_random_uuid()
    FROM selecionados AS s
    CROSS JOIN referencia AS r
    WHERE f.id = s.id
    RETURNING f.*
  `;

  return rows
    .map(mapJobRow)
    .sort(
      (a, b) =>
        a.prioridade - b.prioridade ||
        a.disponivelEm.getTime() - b.disponivelEm.getTime() ||
        a.criadoEm.getTime() - b.criadoEm.getTime() ||
        a.id.localeCompare(b.id),
    );
}

/**
 * Atalho para reservar exatamente 1 trabalho elegível.
 */
export async function claimNextJob(
  db: JobQueueDb,
  options: Omit<ClaimJobsOptions, "limit">,
): Promise<DurableJob | null> {
  const [job] = await claimJobs(db, { ...options, limit: 1 });
  return job ?? null;
}

/**
 * Renova o lease de um trabalho em execução, exigindo titularidade válida (`leaseToken` + `workerId`)
 * e lease ainda não expirado. Retorna `null` se o lease já foi perdido.
 */
export async function renewJobLease(
  db: JobQueueDb,
  input: RenewJobLeaseInput,
): Promise<DurableJob | null> {
  const jobId = assertUuid(input.jobId, "jobId");
  const workerId = assertWorkerId(input.workerId);
  const leaseToken = assertUuid(input.leaseToken, "leaseToken");
  const leaseMs = assertIntegerInRange(
    input.leaseMs ?? DEFAULT_LEASE_MS,
    MIN_LEASE_MS,
    MAX_LEASE_MS,
    "leaseMs",
  );
  const now =
    input.now !== undefined ? assertValidDate(input.now, "now") : null;

  const rows = await db.$queryRaw<FilaTrabalhoRow[]>`
    WITH referencia AS (
      SELECT COALESCE(${now}::timestamptz, clock_timestamp()) AS agora
    )
    UPDATE fila_trabalhos AS f
    SET
      lease_ate = GREATEST(
        f.lease_ate,
        r.agora + (${leaseMs}::bigint * INTERVAL '1 millisecond')
      )
    FROM referencia AS r
    WHERE f.id = ${jobId}::uuid
      AND f.situacao = 'processando'
      AND f.reservado_por = ${workerId}::varchar
      AND f.lease_token = ${leaseToken}::uuid
      AND f.lease_ate > r.agora
    RETURNING f.*
  `;

  return rows.length > 0 ? mapJobRow(rows[0]) : null;
}

/**
 * Conclui um trabalho reservado, validando o token de fencing (`leaseToken` + `workerId`).
 * Retorna `null` se outro worker já recuperou o trabalho após expiração do lease.
 */
export async function completeJob(
  db: JobQueueDb,
  input: CompleteJobInput,
): Promise<DurableJob | null> {
  const jobId = assertUuid(input.jobId, "jobId");
  const workerId = assertWorkerId(input.workerId);
  const leaseToken = assertUuid(input.leaseToken, "leaseToken");
  const now =
    input.now !== undefined ? assertValidDate(input.now, "now") : null;

  let resultJson: string | null = null;
  if (input.result !== undefined && input.result !== null) {
    if (!isPlainObject(input.result)) {
      throw new RangeError("result deve ser um objeto JSON quando informado.");
    }
    resultJson = JSON.stringify(input.result);
  }

  const rows = await db.$queryRaw<FilaTrabalhoRow[]>`
    WITH referencia AS (
      SELECT COALESCE(${now}::timestamptz, clock_timestamp()) AS agora
    )
    UPDATE fila_trabalhos AS f
    SET
      situacao = 'concluido',
      concluido_em = r.agora,
      reservado_por = NULL,
      reservado_em = NULL,
      lease_ate = NULL,
      lease_token = NULL,
      ultimo_erro = NULL,
      resultado = ${resultJson}::jsonb
    FROM referencia AS r
    WHERE f.id = ${jobId}::uuid
      AND f.situacao = 'processando'
      AND f.reservado_por = ${workerId}::varchar
      AND f.lease_token = ${leaseToken}::uuid
    RETURNING f.*
  `;

  return rows.length > 0 ? mapJobRow(rows[0]) : null;
}

/**
 * Registra falha na execução de um trabalho reservado (com validação de `leaseToken` + `workerId`).
 * - Quando `retryable !== false` e ainda restam tentativas, retorna para `pendente` com backoff.
 * - Caso contrário, encerra em `falhou` (dead-letter).
 */
export async function failJob(
  db: JobQueueDb,
  input: FailJobInput,
): Promise<DurableJob | null> {
  const jobId = assertUuid(input.jobId, "jobId");
  const workerId = assertWorkerId(input.workerId);
  const leaseToken = assertUuid(input.leaseToken, "leaseToken");
  const retryable = input.retryable !== false;
  const maxBackoffSeconds = assertIntegerInRange(
    input.maxBackoffSeconds ?? DEFAULT_MAX_BACKOFF_SECONDS,
    MIN_BACKOFF_SECONDS,
    MAX_BACKOFF_SECONDS,
    "maxBackoffSeconds",
  );
  const retryDelaySeconds =
    input.retryDelaySeconds !== undefined
      ? assertIntegerInRange(
          input.retryDelaySeconds,
          0,
          MAX_BACKOFF_SECONDS,
          "retryDelaySeconds",
        )
      : null;
  const now =
    input.now !== undefined ? assertValidDate(input.now, "now") : null;
  const sanitizedError = sanitizeJobError(input.error);

  const rows = await db.$queryRaw<FilaTrabalhoRow[]>`
    WITH referencia AS (
      SELECT COALESCE(${now}::timestamptz, clock_timestamp()) AS agora
    )
    UPDATE fila_trabalhos AS f
    SET
      situacao = CASE
        WHEN ${retryable}::boolean AND f.tentativas < f.max_tentativas THEN 'pendente'
        ELSE 'falhou'
      END,
      disponivel_em = CASE
        WHEN ${retryable}::boolean AND f.tentativas < f.max_tentativas THEN
          r.agora + (
            COALESCE(
              ${retryDelaySeconds}::bigint,
              LEAST(
                ${maxBackoffSeconds}::bigint,
                f.backoff_base_segundos::bigint * (1::bigint << LEAST(GREATEST(f.tentativas - 1, 0), 20))
              )
            ) * INTERVAL '1 second'
          )
        ELSE f.disponivel_em
      END,
      falhou_em = CASE
        WHEN ${retryable}::boolean AND f.tentativas < f.max_tentativas THEN NULL
        ELSE r.agora
      END,
      reservado_por = NULL,
      reservado_em = NULL,
      lease_ate = NULL,
      lease_token = NULL,
      ultimo_erro = ${sanitizedError}::varchar
    FROM referencia AS r
    WHERE f.id = ${jobId}::uuid
      AND f.situacao = 'processando'
      AND f.reservado_por = ${workerId}::varchar
      AND f.lease_token = ${leaseToken}::uuid
    RETURNING f.*
  `;

  return rows.length > 0 ? mapJobRow(rows[0]) : null;
}

/**
 * Cancela com segurança um trabalho ainda `pendente`.
 * Retorna `null` se o trabalho já estiver em execução ou finalizado (sem disparar erro 55000).
 */
export async function cancelJob(
  db: JobQueueDb,
  input: CancelJobInput,
): Promise<DurableJob | null> {
  const jobId = assertUuid(input.jobId, "jobId");
  const now =
    input.now !== undefined ? assertValidDate(input.now, "now") : null;
  const sanitizedReason =
    input.reason !== undefined && input.reason !== null && input.reason.trim()
      ? sanitizeJobError(input.reason)
      : null;

  const rows = await db.$queryRaw<FilaTrabalhoRow[]>`
    WITH referencia AS (
      SELECT COALESCE(${now}::timestamptz, clock_timestamp()) AS agora
    )
    UPDATE fila_trabalhos AS f
    SET
      situacao = 'cancelado',
      cancelado_em = r.agora,
      ultimo_erro = COALESCE(${sanitizedReason}::varchar, f.ultimo_erro)
    FROM referencia AS r
    WHERE f.id = ${jobId}::uuid
      AND f.situacao = 'pendente'
    RETURNING f.*
  `;

  return rows.length > 0 ? mapJobRow(rows[0]) : null;
}
