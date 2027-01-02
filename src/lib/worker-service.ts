import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@/generated/prisma/client.ts";
import { recordAuditEvent } from "@/lib/audit-service.ts";
import {
  AUTOMATION_JOB_TYPE,
  consumeAutomationDomainEvent,
  executeAutomationExecution,
  scheduleDueAutomationExecutions,
} from "@/lib/automation-engine-service.ts";
import {
  executeDueCampaign,
  type CampaignTransport,
} from "@/lib/campaign-execution.ts";
import {
  EmailProviderError,
  getEmailProvider,
  type EmailProvider,
} from "@/lib/email-provider.ts";
import type { StorageProvider } from "@/lib/file-storage.ts";
import { processNextPendingImport } from "@/lib/import-service.ts";
import {
  claimNextJob,
  completeJob,
  DEFAULT_LEASE_MS,
  enqueueJob,
  failJob,
  renewJobLease,
  sanitizeJobError,
  type DurableJob,
} from "@/lib/job-queue-service.ts";
import {
  OUTBOX_DEFAULT_BATCH_LIMIT,
  OUTBOX_DEFAULT_QUEUE,
  OUTBOX_JOB_TYPE,
  relayOutboxBatch,
  type RelayOutboxBatchResult,
} from "@/lib/outbox-relay-service.ts";

export const CAMPAIGN_JOB_TYPE = "campanha.executar";
export const IMPORT_JOB_TYPE = "importacao.processar";
export const DELINQUENCY_JOB_TYPE = "inadimplencia.reconciliar";
export { AUTOMATION_JOB_TYPE };

export const WORKER_DEFAULT_POLL_MS = 5_000;
export const WORKER_DEFAULT_BATCH_SIZE = 10;
export const WORKER_DEFAULT_LEASE_MS = DEFAULT_LEASE_MS;
export const WORKER_DEFAULT_SHUTDOWN_TIMEOUT_MS = 15_000;

export type WorkerLogLevel = "info" | "warn" | "error";

export interface WorkerLogEntry {
  timestamp: string;
  level: WorkerLogLevel;
  event: string;
  workerId: string;
  correlationId?: string;
  data?: Record<string, unknown>;
}

export type WorkerLogSink = (entry: WorkerLogEntry) => void;

export interface WorkerLogger {
  info(event: string, data?: Record<string, unknown>, correlationId?: string): void;
  warn(event: string, data?: Record<string, unknown>, correlationId?: string): void;
  error(event: string, data?: Record<string, unknown>, correlationId?: string): void;
}

export interface JobExecutionContext {
  prisma: PrismaClient;
  workerId: string;
  job: DurableJob;
  now: Date;
  signal: AbortSignal;
  logger: WorkerLogger;
}

export type JobHandler = (
  ctx: JobExecutionContext,
) => Promise<Record<string, unknown> | void>;

export interface DomainEventDispatchContext {
  prisma: PrismaClient;
  workerId: string;
  job: DurableJob;
  evento: {
    id: string;
    tipo: string;
    versaoEsquema: number;
    agregadoTipo: string;
    agregadoId: string;
    contatoId: string | null;
    correlacaoId: string;
    criadoEm: Date;
    payload: Record<string, unknown>;
  };
  now: Date;
  signal: AbortSignal;
  logger: WorkerLogger;
}

export type DomainEventConsumer = (
  ctx: DomainEventDispatchContext,
) => Promise<Record<string, unknown> | void>;

export interface DelinquencyHookContext {
  prisma: PrismaClient;
  competence: string;
  reference: Date;
  correlationId: string;
  signal: AbortSignal;
}

export type DelinquencyReconcileHook = (
  ctx: DelinquencyHookContext,
) => Promise<Record<string, unknown> | void>;

export class NonRetryableJobError extends Error {
  readonly retryable = false;

  constructor(message: string) {
    super(message);
    this.name = "NonRetryableJobError";
  }
}

export class RetryableJobError extends Error {
  readonly retryable = true;

  constructor(message: string) {
    super(message);
    this.name = "RetryableJobError";
  }
}

export interface WorkerCycleOptions {
  workerId?: string;
  now?: Date;
  signal?: AbortSignal;
  queues?: string[];
  batchSize?: number;
  outboxBatchSize?: number;
  leaseMs?: number;
  maxBackoffSeconds?: number;
  outboxMaxAttempts?: number;
  outboxBackoffBaseSeconds?: number;
  campaignScheduleLimit?: number;
  importScheduleLimit?: number;
  automationScheduleLimit?: number;
  enableOutboxRelay?: boolean;
  enableCampaignScheduler?: boolean;
  enableImportScheduler?: boolean;
  enableAutomationScheduler?: boolean;
  enableAutomationConsumer?: boolean;
  enableDelinquencyScheduler?: boolean;
  campaignTransport?: CampaignTransport;
  campaignExecutor?: typeof executeDueCampaign;
  emailProvider?: EmailProvider;
  storage?: StorageProvider;
  importProcessor?: typeof processNextPendingImport;
  handlers?: Record<string, JobHandler>;
  domainEventConsumers?: Record<string, DomainEventConsumer>;
  onDelinquencyReconcile?: DelinquencyReconcileHook;
  logger?: WorkerLogger;
  correlationId?: string;
}

export interface SchedulerTickSummary {
  campaignsEnqueued: number;
  campaignsDeduplicated: number;
  importsEnqueued: number;
  importsDeduplicated: number;
  automationsEnqueued: number;
  automationsDeduplicated: number;
  delinquencyCompetence: string | null;
  delinquencyEnqueued: boolean;
  delinquencyDeduplicated: boolean;
}

export interface QueueBatchSummary {
  claimed: number;
  completed: number;
  failed: number;
  retried: number;
  deadLettered: number;
  leaseLost: number;
}

export interface WorkerCycleResult {
  workerId: string;
  correlationId: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  outbox: RelayOutboxBatchResult;
  scheduler: SchedulerTickSummary;
  queue: QueueBatchSummary;
}

export interface WorkerRuntimeOptions extends Omit<WorkerCycleOptions, "now" | "signal"> {
  pollIntervalMs?: number;
  shutdownTimeoutMs?: number;
  nowProvider?: () => Date;
}

export interface WorkerRuntime {
  readonly workerId: string;
  isRunning(): boolean;
  isStopping(): boolean;
  runOnce(): Promise<WorkerCycleResult>;
  start(): Promise<void>;
  stop(reason?: string): Promise<void>;
}

const SENSITIVE_LOG_KEY_REGEX =
  /(senha|password|passwd|credential|credencial|token|secret|segredo|salt|hash|authorization|cookie|api[_-]?key|private[_-]?key|payload|body|html|text|email|cpf|cnpj|telefone|phone)/i;

const MAX_LOG_DEPTH = 4;
const MAX_LOG_ARRAY_ITEMS = 25;

/**
 * Sanitiza recursivamente um objeto de log removendo chaves sensíveis/PII
 * e aplicando redação em strings de erro via `sanitizeJobError`.
 */
export function sanitizeLogData(
  value: unknown,
  depth = 0,
): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return sanitizeLogObject(value as Record<string, unknown>, depth);
}

function sanitizeLogObject(
  input: Record<string, unknown>,
  depth: number,
): Record<string, unknown> {
  if (depth >= MAX_LOG_DEPTH) {
    return { truncated: true };
  }
  const output: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(input)) {
    if (SENSITIVE_LOG_KEY_REGEX.test(key)) {
      output[key] = "[omitido]";
      continue;
    }
    output[key] = sanitizeLogValue(raw, depth + 1);
  }
  return output;
}

function sanitizeLogValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return sanitizeJobError(value);
  if (typeof value === "string") return sanitizeJobError(value);
  if (Array.isArray(value)) {
    if (depth >= MAX_LOG_DEPTH) return `[array:${value.length}]`;
    return value
      .slice(0, MAX_LOG_ARRAY_ITEMS)
      .map((item) => sanitizeLogValue(item, depth + 1));
  }
  if (typeof value === "object") {
    return sanitizeLogObject(value as Record<string, unknown>, depth);
  }
  return String(value);
}

/**
 * Cria um logger JSON estruturado com redação garantida de segredos e payloads.
 */
export function createStructuredLogger(
  workerId: string,
  sink?: WorkerLogSink,
): WorkerLogger {
  const emit: WorkerLogSink =
    sink ??
    ((entry) => {
      const line = JSON.stringify(entry);
      if (entry.level === "error") {
        console.error(line);
      } else if (entry.level === "warn") {
        console.warn(line);
      } else {
        console.log(line);
      }
    });

  const log = (
    level: WorkerLogLevel,
    event: string,
    data?: Record<string, unknown>,
    correlationId?: string,
  ) => {
    const entry: WorkerLogEntry = {
      timestamp: new Date().toISOString(),
      level,
      event,
      workerId,
      ...(correlationId ? { correlationId } : {}),
      ...(data ? { data: sanitizeLogData(data) } : {}),
    };
    emit(entry);
  };

  return {
    info: (event, data, correlationId) => log("info", event, data, correlationId),
    warn: (event, data, correlationId) => log("warn", event, data, correlationId),
    error: (event, data, correlationId) => log("error", event, data, correlationId),
  };
}

/**
 * Converte o `EmailProvider` institucional (INFRA-01) para a interface
 * `CampaignTransport` exigida por `executeDueCampaign` (PB-031).
 */
export function createEmailCampaignTransport(
  provider?: EmailProvider,
): CampaignTransport {
  return {
    async send(message) {
      if (message.signal?.aborted) {
        return { rejected: true, transient: true };
      }

      const activeProvider = provider ?? getEmailProvider();
      try {
        const result = await activeProvider.send({
          to: message.to,
          subject: message.subject,
          text: message.text,
          idempotencyKey: message.idempotencyKey,
          correlationId: message.correlationId,
        });
        return {
          driver: result.driver,
          providerMessageId: result.providerMessageId,
          acceptedAt: result.acceptedAt,
          simulated: result.simulated,
        };
      } catch (error) {
        if (error instanceof EmailProviderError) {
          return {
            rejected: true,
            transient: error.transient,
          };
        }
        throw error;
      }
    },
  };
}

/**
 * Formata a competência mensal de referência (`YYYY-MM`) no fuso operacional
 * da instituição (`America/Sao_Paulo`) para deduplicação do gatilho PB-047.
 */
export function formatMonthlyCompetence(
  reference: Date,
  timeZone = "America/Sao_Paulo",
): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
  }).formatToParts(reference);

  const year = parts.find((p) => p.type === "year")?.value;
  const month = parts.find((p) => p.type === "month")?.value;
  if (!year || !month) {
    throw new Error("Não foi possível derivar a competência mensal.");
  }
  return `${year}-${month}`;
}

/**
 * Agenda o gatilho mensal de inadimplência (PB-047) de forma estritamente
 * idempotente via `chaveDeduplicacao = 'inadimplencia:reconciliar:<YYYY-MM>'`.
 */
export async function scheduleMonthlyDelinquencyCheck(
  prisma: PrismaClient,
  options: {
    now?: Date;
    correlationId?: string;
    timeZone?: string;
  } = {},
): Promise<{
  competence: string;
  job: DurableJob;
  deduplicated: boolean;
}> {
  const reference = options.now ?? new Date();
  const competence = formatMonthlyCompetence(reference, options.timeZone);
  const dedupKey = `inadimplencia:reconciliar:${competence}`;

  const result = await enqueueJob(prisma, {
    tipo: DELINQUENCY_JOB_TYPE,
    fila: "inadimplencia",
    prioridade: 80,
    chaveDeduplicacao: dedupKey,
    correlacaoId: options.correlationId,
    disponivelEm: options.now,
    payload: {
      competencia: competence,
      referenciaIso: reference.toISOString(),
    },
  });

  return {
    competence,
    job: result.job,
    deduplicated: result.deduplicated,
  };
}

/**
 * Chave natural determinística para agendamento de campanhas por ocorrência/tentativa,
 * permitindo retomada após falhas transitórias ou expiração de lease sem starvation.
 */
export function buildCampaignJobDedupKey(
  agendaId: string,
  dueAt: Date | string,
  occurrenceAttempts = 0,
): string {
  const dueIso =
    dueAt instanceof Date ? dueAt.toISOString() : new Date(dueAt).toISOString();
  const safeAttempt = Math.max(0, Math.trunc(occurrenceAttempts));
  return `campanha:${agendaId}:${dueIso}:t${safeAttempt}`;
}

/**
 * Chave natural determinística para processamento/retomada de lotes de importação
 * por contador de tentativas do lote.
 */
export function buildImportJobDedupKey(
  importId: string,
  batchAttempts = 0,
): string {
  const safeAttempt = Math.max(0, Math.trunc(batchAttempts));
  return `importacao:${importId}:t${safeAttempt}`;
}

async function scheduleDueCampaigns(
  prisma: PrismaClient,
  options: { now?: Date; limit: number; correlationId: string },
): Promise<{ enqueued: number; deduplicated: number }> {
  const dueAgendas = await prisma.$queryRaw<
    Array<{
      id: string;
      proxima_execucao_em: Date;
      tentativas_ocorrencia: number;
    }>
  >`
    WITH referencia AS (
      SELECT COALESCE(${options.now ?? null}::timestamptz, clock_timestamp()) AS agora
    )
    SELECT
      a.id,
      a.proxima_execucao_em,
      COALESCE(o.tentativas, 0)::integer AS tentativas_ocorrencia
    FROM campanhas AS c
    INNER JOIN campanha_agendas AS a ON a.campanha_id = c.id
    INNER JOIN campanha_versoes AS v
      ON v.id = a.versao_id AND v.campanha_id = c.id
    INNER JOIN campanhas_previas AS p
      ON p.id = v.id
      AND p.consumida_em IS NOT NULL
      AND p.hash_conteudo = v.hash_conteudo
      AND p.hash_destinatarios = v.hash_destinatarios
      AND p.lista_id = v.lista_origem_id
      AND p.criada_por = v.congelada_por
    LEFT JOIN campanha_ocorrencias AS o
      ON o.agenda_id = a.id
      AND o.agendada_para = a.proxima_execucao_em
    CROSS JOIN referencia AS r
    WHERE c.status = 'ativa'
      AND c.confirmada_em IS NOT NULL
      AND a.status = 'ativa'
      AND v.status = 'ativa'
      AND v.congelada_em IS NOT NULL
      AND a.proxima_execucao_em <= r.agora
      AND NOT EXISTS (
        SELECT 1
        FROM campanha_ocorrencias AS o_ativo
        WHERE o_ativo.agenda_id = a.id
          AND o_ativo.status = 'processando'
          AND (o_ativo.lease_ate IS NULL OR o_ativo.lease_ate > r.agora)
      )
    ORDER BY a.proxima_execucao_em ASC, a.id ASC
    LIMIT ${options.limit}::integer
  `;

  let enqueued = 0;
  let deduplicated = 0;
  for (const agenda of dueAgendas) {
    const dueIso =
      agenda.proxima_execucao_em instanceof Date
        ? agenda.proxima_execucao_em.toISOString()
        : new Date(agenda.proxima_execucao_em).toISOString();
    const occurrenceAttempts = Number(agenda.tentativas_ocorrencia ?? 0);
    const res = await enqueueJob(prisma, {
      tipo: CAMPAIGN_JOB_TYPE,
      fila: "campanhas",
      prioridade: 40,
      chaveDeduplicacao: buildCampaignJobDedupKey(
        agenda.id,
        dueIso,
        occurrenceAttempts,
      ),
      correlacaoId: options.correlationId,
      disponivelEm: options.now,
      payload: {
        agendaId: agenda.id,
        agendadaParaIso: dueIso,
        tentativasOcorrencia: occurrenceAttempts,
      },
    });
    if (res.deduplicated) deduplicated += 1;
    else enqueued += 1;
  }

  return { enqueued, deduplicated };
}

async function schedulePendingImports(
  prisma: PrismaClient,
  options: { now?: Date; limit: number; correlationId: string },
): Promise<{ enqueued: number; deduplicated: number }> {
  const pendingBatches = await prisma.$queryRaw<
    Array<{ id: string; tentativas: number }>
  >`
    WITH referencia AS (
      SELECT COALESCE(${options.now ?? null}::timestamptz, clock_timestamp()) AS agora
    )
    SELECT i.id, i.tentativas
    FROM importacoes_contatos AS i
    CROSS JOIN referencia AS r
    WHERE i.status = 'pendente'
       OR (
         i.status = 'processando'
         AND i.lease_ate IS NOT NULL
         AND i.lease_ate <= r.agora
       )
    ORDER BY i.criado_em ASC, i.id ASC
    LIMIT ${options.limit}::integer
  `;

  let enqueued = 0;
  let deduplicated = 0;
  for (const batch of pendingBatches) {
    const batchAttempts = Number(batch.tentativas ?? 0);
    const res = await enqueueJob(prisma, {
      tipo: IMPORT_JOB_TYPE,
      fila: "importacoes",
      prioridade: 60,
      chaveDeduplicacao: buildImportJobDedupKey(batch.id, batchAttempts),
      correlacaoId: options.correlationId,
      disponivelEm: options.now,
      payload: {
        importId: batch.id,
        tentativasLote: batchAttempts,
      },
    });
    if (res.deduplicated) deduplicated += 1;
    else enqueued += 1;
  }

  return { enqueued, deduplicated };
}

function buildDefaultHandlers(
  options: WorkerCycleOptions,
): Record<string, JobHandler> {
  const domainConsumers = options.domainEventConsumers ?? {};

  const defaults: Record<string, JobHandler> = {
    [OUTBOX_JOB_TYPE]: async (ctx) => {
      const eventoId =
        ctx.job.eventoDominioId ??
        (typeof ctx.job.payload.eventoId === "string"
          ? ctx.job.payload.eventoId
          : null);

      if (!eventoId) {
        throw new NonRetryableJobError(
          "Trabalho outbox.publicar sem eventoDominioId válido.",
        );
      }

      const evento = await ctx.prisma.eventoDominio.findUnique({
        where: { id: eventoId },
      });

      if (!evento) {
        throw new NonRetryableJobError(
          `Evento de domínio ${eventoId} não encontrado para publicação.`,
        );
      }

      const defaultAutomationConsumer: DomainEventConsumer | undefined =
        options.enableAutomationConsumer !== false
          ? async (dispatchCtx) => {
              const res = await consumeAutomationDomainEvent(
                dispatchCtx.prisma,
                dispatchCtx.evento,
                { now: dispatchCtx.now },
              );
              return res as unknown as Record<string, unknown>;
            }
          : undefined;

      const consumer =
        domainConsumers[evento.tipo] ??
        domainConsumers["*"] ??
        defaultAutomationConsumer;

      let consumerResult: Record<string, unknown> | undefined;
      if (consumer) {
        const res = await consumer({
          prisma: ctx.prisma,
          workerId: ctx.workerId,
          job: ctx.job,
          evento: {
            id: evento.id,
            tipo: evento.tipo,
            versaoEsquema: evento.versaoEsquema,
            agregadoTipo: evento.agregadoTipo,
            agregadoId: evento.agregadoId,
            contatoId: evento.contatoId,
            correlacaoId: evento.correlacaoId,
            criadoEm: evento.criadoEm,
            payload:
              evento.payload &&
              typeof evento.payload === "object" &&
              !Array.isArray(evento.payload)
                ? (evento.payload as Record<string, unknown>)
                : {},
          },
          now: ctx.now,
          signal: ctx.signal,
          logger: ctx.logger,
        });
        if (res && typeof res === "object") {
          consumerResult = res;
        }
      }

      return {
        eventoId: evento.id,
        eventoTipo: evento.tipo,
        agregadoTipo: evento.agregadoTipo,
        consumidoPorHandler: Boolean(consumer),
        ...(consumerResult ? { detalhes: consumerResult } : {}),
      };
    },

    [CAMPAIGN_JOB_TYPE]: async (ctx) => {
      const agendaId =
        typeof ctx.job.payload.agendaId === "string"
          ? ctx.job.payload.agendaId
          : undefined;
      const transport =
        options.campaignTransport ??
        createEmailCampaignTransport(options.emailProvider);
      const executeCampaign = options.campaignExecutor ?? executeDueCampaign;

      const execution = await executeCampaign(
        ctx.prisma,
        transport,
        ctx.now,
        agendaId,
      );

      if (!execution) {
        // Verifica se a agenda ainda está ativa e vencida (contenção transitória)
        // antes de concluir; caso contrário, a ocorrência já foi processada/pausada.
        if (agendaId) {
          const rows = await ctx.prisma.$queryRaw<
            Array<{ status: string; proxima_execucao_em: Date | null }>
          >`
            SELECT status, proxima_execucao_em
            FROM campanha_agendas
            WHERE id = ${agendaId}::uuid
            LIMIT 1
          `;
          const agenda = rows[0];
          const dueMs = agenda?.proxima_execucao_em
            ? new Date(agenda.proxima_execucao_em).getTime()
            : Number.POSITIVE_INFINITY;
          if (agenda?.status === "ativa" && dueMs <= ctx.now.getTime()) {
            throw new RetryableJobError(
              "Agenda de campanha ainda vencida e aguardando liberação de reserva para retomada.",
            );
          }
        }
        return {
          executada: false,
          agendaId: agendaId ?? null,
        };
      }

      if (execution.pending > 0 || execution.status === "processando") {
        throw new RetryableJobError(
          `Ocorrência de campanha possui ${execution.pending} envio(s) pendente(s) para retomada com backoff.`,
        );
      }

      return {
        executada: true,
        agendaId: execution.agendaId,
        occurrenceId: execution.occurrenceId,
        status: execution.status,
        ignored: execution.ignored,
        pending: execution.pending,
        failed: execution.failed,
      };
    },

    [IMPORT_JOB_TYPE]: async (ctx) => {
      const importId =
        typeof ctx.job.payload.importId === "string"
          ? ctx.job.payload.importId
          : undefined;
      const runImport = options.importProcessor ?? processNextPendingImport;

      const batch = await runImport(ctx.prisma, {
        importId,
        storage: options.storage,
        leaseMs: options.leaseMs,
        correlationId: ctx.job.correlacaoId,
      });

      if (!batch) {
        if (importId) {
          const rows = await ctx.prisma.$queryRaw<Array<{ status: string }>>`
            SELECT status
            FROM importacoes_contatos
            WHERE id = ${importId}::uuid
            LIMIT 1
          `;
          const currentStatus = rows[0]?.status;
          if (currentStatus === "pendente" || currentStatus === "processando") {
            throw new RetryableJobError(
              `Lote de importação ainda está em estado '${currentStatus}' e aguarda retomada.`,
            );
          }
        }
        return {
          processado: false,
          importId: importId ?? null,
        };
      }

      if (batch.status === "pendente" || batch.status === "processando") {
        throw new RetryableJobError(
          `Lote de importação retornou em estado '${batch.status}' e requer retomada.`,
        );
      }

      return {
        processado: true,
        importId: batch.id,
        status: batch.status,
        totalLinhas: batch.totalLines,
        processadas: batch.processed,
        importadas: batch.imported,
        duplicadas: batch.duplicates,
        invalidas: batch.invalid,
      };
    },

    [AUTOMATION_JOB_TYPE]: async (ctx) => {
      const execucaoId =
        typeof ctx.job.payload.execucaoId === "string"
          ? ctx.job.payload.execucaoId
          : null;
      if (!execucaoId) {
        throw new NonRetryableJobError(
          "Trabalho automacao.executar sem execucaoId válido.",
        );
      }

      const result = await executeAutomationExecution(ctx.prisma, execucaoId, {
        now: ctx.now,
        emailProvider: options.emailProvider,
      });

      if (result.outcome === "deferred") {
        throw new RetryableJobError(
          "Execução de automação ainda não atingiu o horário agendado.",
        );
      }

      return {
        execucaoId: result.execucaoId,
        outcome: result.outcome,
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.envioId ? { envioId: result.envioId } : {}),
      };
    },

    [DELINQUENCY_JOB_TYPE]: async (ctx) => {
      const competence =
        typeof ctx.job.payload.competencia === "string"
          ? ctx.job.payload.competencia
          : formatMonthlyCompetence(ctx.now);

      if (options.onDelinquencyReconcile) {
        const custom = await options.onDelinquencyReconcile({
          prisma: ctx.prisma,
          competence,
          reference: ctx.now,
          correlationId: ctx.job.correlacaoId,
          signal: ctx.signal,
        });
        return {
          competencia: competence,
          modo: "handler_customizado",
          ...(custom && typeof custom === "object" ? { detalhes: custom } : {}),
        };
      }

      const [yearStr, monthStr] = competence.split("-");
      const competenceDate = new Date(
        Date.UTC(Number(yearStr), Number(monthStr) - 1, 1),
      );

      const overdueCount = await ctx.prisma.competenciaRecorrente.count({
        where: {
          situacao: "agendada",
          competencia: { lte: competenceDate },
          vencimentoEm: { lt: ctx.now },
        },
      });

      await recordAuditEvent(
        {
          actorType: "sistema",
          actorId: null,
          action: "inadimplencia.gatilho_mensal_executado",
          entityType: "CompetenciaRecorrente",
          entityId: null,
          correlationId: ctx.job.correlacaoId,
          after: {
            competencia: competence,
            competenciasVencidasAbertas: overdueCount,
          },
        },
        ctx.prisma,
      );

      return {
        competencia: competence,
        competenciasVencidasAbertas: overdueCount,
      };
    },
  };

  return {
    ...defaults,
    ...(options.handlers ?? {}),
  };
}

function isRetryableError(error: unknown): boolean {
  if (error instanceof NonRetryableJobError) return false;
  if (
    error &&
    typeof error === "object" &&
    "retryable" in error &&
    (error as { retryable?: unknown }).retryable === false
  ) {
    return false;
  }
  return true;
}

async function executeClaimedJob(
  prisma: PrismaClient,
  job: DurableJob,
  handlers: Record<string, JobHandler>,
  options: {
    workerId: string;
    leaseMs: number;
    maxBackoffSeconds?: number;
    /** Quando definido pelo chamador (ex.: testes determinísticos), fixa o relógio; em produção fica `undefined` para usar `clock_timestamp()`. */
    explicitNow?: Date;
    signal: AbortSignal;
    logger: WorkerLogger;
  },
): Promise<"completed" | "retried" | "deadLettered" | "leaseLost"> {
  const leaseToken = job.leaseToken;
  if (!leaseToken) {
    return "leaseLost";
  }

  const handler = handlers[job.tipo];
  if (!handler) {
    const failed = await failJob(prisma, {
      jobId: job.id,
      workerId: options.workerId,
      leaseToken,
      error: new NonRetryableJobError(
        `Nenhum handler registrado para o tipo de trabalho '${job.tipo}'.`,
      ),
      retryable: false,
      now: options.explicitNow,
    });
    options.logger.error(
      "worker.job.unhandled_type",
      { jobId: job.id, tipo: job.tipo, fila: job.fila },
      job.correlacaoId,
    );
    return failed ? "deadLettered" : "leaseLost";
  }

  const heartbeatIntervalMs = Math.max(500, Math.floor(options.leaseMs / 2));
  let heartbeatInFlight = false;
  const heartbeat = setInterval(() => {
    if (heartbeatInFlight) return;
    heartbeatInFlight = true;
    renewJobLease(prisma, {
      jobId: job.id,
      workerId: options.workerId,
      leaseToken,
      leaseMs: options.leaseMs,
      now: options.explicitNow,
    })
      .catch((err) => {
        options.logger.warn(
          "worker.job.lease_renew_failed",
          { jobId: job.id, tipo: job.tipo, erro: err },
          job.correlacaoId,
        );
      })
      .finally(() => {
        heartbeatInFlight = false;
      });
  }, heartbeatIntervalMs);
  heartbeat.unref?.();

  try {
    const result = await handler({
      prisma,
      workerId: options.workerId,
      job,
      now: options.explicitNow ?? new Date(),
      signal: options.signal,
      logger: options.logger,
    });

    const completed = await completeJob(prisma, {
      jobId: job.id,
      workerId: options.workerId,
      leaseToken,
      result: result && typeof result === "object" ? result : null,
      now: options.explicitNow,
    });

    if (!completed) {
      options.logger.warn(
        "worker.job.lease_lost_on_complete",
        { jobId: job.id, tipo: job.tipo, tentativa: job.tentativas },
        job.correlacaoId,
      );
      return "leaseLost";
    }

    options.logger.info(
      "worker.job.completed",
      {
        jobId: job.id,
        tipo: job.tipo,
        fila: job.fila,
        tentativa: job.tentativas,
      },
      job.correlacaoId,
    );
    return "completed";
  } catch (error) {
    const retryable = isRetryableError(error);
    const updated = await failJob(prisma, {
      jobId: job.id,
      workerId: options.workerId,
      leaseToken,
      error,
      retryable,
      maxBackoffSeconds: options.maxBackoffSeconds,
      now: options.explicitNow,
    });

    if (!updated) {
      options.logger.warn(
        "worker.job.lease_lost_on_fail",
        { jobId: job.id, tipo: job.tipo, erro: error },
        job.correlacaoId,
      );
      return "leaseLost";
    }

    const deadLettered = updated.situacao === "falhou";
    options.logger.error(
      deadLettered ? "worker.job.dead_lettered" : "worker.job.retry_scheduled",
      {
        jobId: job.id,
        tipo: job.tipo,
        fila: job.fila,
        tentativa: job.tentativas,
        maxTentativas: job.maxTentativas,
        proximaTentativaEm: deadLettered
          ? null
          : updated.disponivelEm.toISOString(),
        erro: error,
      },
      job.correlacaoId,
    );
    return deadLettered ? "deadLettered" : "retried";
  } finally {
    clearInterval(heartbeat);
  }
}

/**
 * Executa um ciclo completo do Worker + Agendador:
 * 1. Outbox Relay (`caixa_saida` via `FOR UPDATE SKIP LOCKED` -> `fila_trabalhos`);
 * 2. Agendamento idempotente de recorrências (`PB-031`), importações (`PB-025`) e inadimplência mensal (`PB-047`);
 * 3. Consumo sequencial 1-a-1 (`claimNextJob`) da fila durável (`PB-069`) com renovação de lease e backoff.
 */
export async function runWorkerCycle(
  prisma: PrismaClient,
  options: WorkerCycleOptions = {},
): Promise<WorkerCycleResult> {
  const startedAt = new Date();
  const explicitNow = options.now;
  const workerId =
    options.workerId?.trim() || `worker-${process.pid}-${randomUUID().slice(0, 8)}`;
  const correlationId = options.correlationId ?? randomUUID();
  const signal = options.signal ?? new AbortController().signal;
  const leaseMs = options.leaseMs ?? WORKER_DEFAULT_LEASE_MS;
  const batchSize = options.batchSize ?? WORKER_DEFAULT_BATCH_SIZE;
  const logger = options.logger ?? createStructuredLogger(workerId);

  const emptyOutbox: RelayOutboxBatchResult = {
    recovered: 0,
    claimed: 0,
    published: 0,
    deduplicated: 0,
    failed: 0,
    items: [],
  };

  let outbox = emptyOutbox;
  if (options.enableOutboxRelay !== false && !signal.aborted) {
    outbox = await relayOutboxBatch(prisma, {
      limit: options.outboxBatchSize ?? OUTBOX_DEFAULT_BATCH_LIMIT,
      leaseMs,
      maxAttempts: options.outboxMaxAttempts,
      backoffBaseSeconds: options.outboxBackoffBaseSeconds,
      maxBackoffSeconds: options.maxBackoffSeconds,
      targetQueue: OUTBOX_DEFAULT_QUEUE,
      now: explicitNow,
    });
  }

  const scheduler: SchedulerTickSummary = {
    campaignsEnqueued: 0,
    campaignsDeduplicated: 0,
    importsEnqueued: 0,
    importsDeduplicated: 0,
    automationsEnqueued: 0,
    automationsDeduplicated: 0,
    delinquencyCompetence: null,
    delinquencyEnqueued: false,
    delinquencyDeduplicated: false,
  };

  if (options.enableCampaignScheduler !== false && !signal.aborted) {
    const campaignRes = await scheduleDueCampaigns(prisma, {
      now: explicitNow,
      limit: options.campaignScheduleLimit ?? 10,
      correlationId,
    });
    scheduler.campaignsEnqueued = campaignRes.enqueued;
    scheduler.campaignsDeduplicated = campaignRes.deduplicated;
  }

  if (options.enableImportScheduler !== false && !signal.aborted) {
    const importRes = await schedulePendingImports(prisma, {
      now: explicitNow,
      limit: options.importScheduleLimit ?? 10,
      correlationId,
    });
    scheduler.importsEnqueued = importRes.enqueued;
    scheduler.importsDeduplicated = importRes.deduplicated;
  }

  if (options.enableAutomationScheduler !== false && !signal.aborted) {
    const automationRes = await scheduleDueAutomationExecutions(prisma, {
      now: explicitNow,
      limit: options.automationScheduleLimit ?? 25,
      correlationId,
    });
    scheduler.automationsEnqueued = automationRes.enqueued;
    scheduler.automationsDeduplicated = automationRes.deduplicated;
  }

  if (options.enableDelinquencyScheduler !== false && !signal.aborted) {
    const delinq = await scheduleMonthlyDelinquencyCheck(prisma, {
      now: explicitNow,
      correlationId,
    });
    scheduler.delinquencyCompetence = delinq.competence;
    scheduler.delinquencyEnqueued = !delinq.deduplicated;
    scheduler.delinquencyDeduplicated = delinq.deduplicated;
  }

  const queueSummary: QueueBatchSummary = {
    claimed: 0,
    completed: 0,
    failed: 0,
    retried: 0,
    deadLettered: 0,
    leaseLost: 0,
  };

  if (!signal.aborted) {
    const handlers = buildDefaultHandlers(options);
    const queuesToPoll =
      options.queues && options.queues.length > 0 ? options.queues : [undefined];

    let remaining = batchSize;
    for (const queueName of queuesToPoll) {
      let isFirstInQueue = true;
      while (remaining > 0 && !signal.aborted) {
        const job = await claimNextJob(prisma, {
          workerId,
          queue: queueName,
          leaseMs,
          maxBackoffSeconds: options.maxBackoffSeconds,
          recoverExpired: isFirstInQueue,
          now: explicitNow,
        });
        isFirstInQueue = false;
        if (!job) break;

        queueSummary.claimed += 1;
        remaining -= 1;

        const outcome = await executeClaimedJob(prisma, job, handlers, {
          workerId,
          leaseMs,
          maxBackoffSeconds: options.maxBackoffSeconds,
          explicitNow,
          signal,
          logger,
        });
        if (outcome === "completed") {
          queueSummary.completed += 1;
        } else if (outcome === "retried") {
          queueSummary.failed += 1;
          queueSummary.retried += 1;
        } else if (outcome === "deadLettered") {
          queueSummary.failed += 1;
          queueSummary.deadLettered += 1;
        } else {
          queueSummary.leaseLost += 1;
        }
      }
    }
  }

  const finishedAt = new Date();
  const durationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime());

  const result: WorkerCycleResult = {
    workerId,
    correlationId,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs,
    outbox,
    scheduler,
    queue: queueSummary,
  };

  if (
    outbox.claimed > 0 ||
    outbox.recovered > 0 ||
    queueSummary.claimed > 0 ||
    scheduler.campaignsEnqueued > 0 ||
    scheduler.importsEnqueued > 0 ||
    scheduler.automationsEnqueued > 0 ||
    scheduler.delinquencyEnqueued
  ) {
    logger.info(
      "worker.cycle.summary",
      {
        durationMs,
        outboxClaimed: outbox.claimed,
        outboxPublished: outbox.published,
        outboxFailed: outbox.failed,
        campaignsEnqueued: scheduler.campaignsEnqueued,
        importsEnqueued: scheduler.importsEnqueued,
        automationsEnqueued: scheduler.automationsEnqueued,
        delinquencyEnqueued: scheduler.delinquencyEnqueued,
        jobsClaimed: queueSummary.claimed,
        jobsCompleted: queueSummary.completed,
        jobsRetried: queueSummary.retried,
        jobsDeadLettered: queueSummary.deadLettered,
      },
      correlationId,
    );
  }

  return result;
}

function waitInterruptible(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Runtime contínuo de worker com controle de reentrância e encerramento
 * gracioso (`stop()` acionado por `SIGTERM`/`SIGINT`), aguardando a
 * finalização limpa do ciclo em andamento antes de sair.
 */
export function createWorkerRuntime(
  prisma: PrismaClient,
  options: WorkerRuntimeOptions = {},
): WorkerRuntime {
  const workerId =
    options.workerId?.trim() || `worker-${process.pid}-${randomUUID().slice(0, 8)}`;
  const pollIntervalMs = options.pollIntervalMs ?? WORKER_DEFAULT_POLL_MS;
  const shutdownTimeoutMs =
    options.shutdownTimeoutMs ?? WORKER_DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const nowProvider = options.nowProvider;
  const logger = options.logger ?? createStructuredLogger(workerId);

  let running = false;
  let stopping = false;
  let sleepAbort: AbortController | null = null;
  let cycleAbort: AbortController | null = null;
  let activeCycle: Promise<WorkerCycleResult> | null = null;
  let loopPromise: Promise<void> | null = null;

  const runOnce = async (): Promise<WorkerCycleResult> => {
    if (activeCycle) {
      return activeCycle;
    }
    const controller = new AbortController();
    if (stopping) {
      controller.abort();
    }
    cycleAbort = controller;
    const promise = runWorkerCycle(prisma, {
      ...options,
      workerId,
      now: nowProvider ? nowProvider() : undefined,
      signal: controller.signal,
      logger,
    });
    activeCycle = promise;
    try {
      return await promise;
    } finally {
      if (activeCycle === promise) {
        activeCycle = null;
      }
      if (cycleAbort === controller) {
        cycleAbort = null;
      }
    }
  };

  const start = async (): Promise<void> => {
    if (running) return;
    running = true;
    stopping = false;

    logger.info("worker.runtime.started", {
      pollIntervalMs,
      batchSize: options.batchSize ?? WORKER_DEFAULT_BATCH_SIZE,
      leaseMs: options.leaseMs ?? WORKER_DEFAULT_LEASE_MS,
    });

    const loop = (async () => {
      while (!stopping) {
        try {
          await runOnce();
        } catch (error) {
          logger.error("worker.cycle.error", { erro: error });
        }
        if (stopping) break;
        sleepAbort = new AbortController();
        await waitInterruptible(pollIntervalMs, sleepAbort.signal);
        sleepAbort = null;
      }
    })();

    loopPromise = loop;
    try {
      await loop;
    } finally {
      running = false;
      loopPromise = null;
      logger.info("worker.runtime.stopped");
    }
  };

  const stop = async (reason = "manual"): Promise<void> => {
    if (stopping) {
      const inFlight = loopPromise ?? activeCycle;
      if (inFlight) await inFlight;
      return;
    }
    stopping = true;
    logger.info("worker.runtime.stopping", { reason });
    sleepAbort?.abort();
    cycleAbort?.abort();

    const pendingWork = loopPromise ?? activeCycle;
    if (!pendingWork) return;

    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        pendingWork,
        new Promise<void>((resolve) => {
          timeoutTimer = setTimeout(() => {
            logger.warn("worker.runtime.shutdown_timeout", {
              shutdownTimeoutMs,
            });
            resolve();
          }, shutdownTimeoutMs);
          timeoutTimer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timeoutTimer);
    }
  };

  return {
    workerId,
    isRunning: () => running,
    isStopping: () => stopping,
    runOnce,
    start,
    stop,
  };
}
