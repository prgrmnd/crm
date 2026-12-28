import type { Prisma, PrismaClient } from "@/generated/prisma/client.ts";
import { isValidUuid } from "@/lib/contact-service.ts";

export const ALLOWED_OPERATIONAL_ORIGINS = [
  "campanha",
  "automacao",
  "recibo",
  "manual",
] as const;

export type OperationalMessageOrigin =
  (typeof ALLOWED_OPERATIONAL_ORIGINS)[number];

export const ALLOWED_MESSAGE_CHANNELS = ["email"] as const;
export type MessageChannel = (typeof ALLOWED_MESSAGE_CHANNELS)[number];

export const ALLOWED_MESSAGE_STATUSES = [
  "pendente",
  "aceito",
  "entregue",
  "bloqueado",
  "falha",
] as const;
export type MessageDeliveryStatus = (typeof ALLOWED_MESSAGE_STATUSES)[number];

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;

export const ORIGIN_LABELS: Record<OperationalMessageOrigin, string> = {
  campanha: "Campanha",
  automacao: "Régua automática",
  recibo: "Recibo",
  manual: "Envio manual",
};

export const CHANNEL_LABELS: Record<MessageChannel, string> = {
  email: "E-mail",
};

export const STATUS_LABELS: Record<MessageDeliveryStatus, string> = {
  pendente: "Pendente",
  aceito: "Aceito",
  entregue: "Entregue",
  bloqueado: "Bloqueado",
  falha: "Falha",
};

const SENSITIVE_RECOVERY_IDEMPOTENCY_PATTERNS = [
  "recuperar-senha",
  "recuperacao-senha",
  "recuperacao_senha",
  "redefinir-senha",
  "redefinicao-senha",
  "redefinicao_senha",
  "password-reset",
  "password_reset",
  "pb-002",
  "pb_002",
] as const;

const SENSITIVE_RECOVERY_EVENT_PREFIXES = ["auth.", "autenticacao."] as const;

const SENSITIVE_RECOVERY_EVENT_TERMS = [
  "recuperar_senha",
  "recuperacao_senha",
  "redefinir_senha",
  "redefinicao_senha",
] as const;

const SENSITIVE_RECOVERY_SUBJECT_TERMS = [
  "recuperação de senha",
  "recuperacao de senha",
  "redefinição de senha",
  "redefinicao de senha",
] as const;

const SENSITIVE_KEY_PATTERN =
  /(senha|password|credential|credencial|token|secret|segredo|salt|hash|authorization|cookie|x-api-key|api[\s_-]?key|private[\s_-]?key|\bjwt\b)/i;

const SENSITIVE_SECRET_PATTERNS: readonly RegExp[] = [
  SENSITIVE_KEY_PATTERN,
  /\bbearer\s+\S+/i,
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/,
  /(?:^|[^A-Za-z0-9_])(?:(?:re|RE|sk|SK)_[A-Za-z0-9_-]{3,}|SG\.[A-Za-z0-9._-]{3,})/,
  /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@[^\s]+/i,
];

const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const PERIOD_REGEX = /^\d{4}-\d{2}$/;

export class MessageHistoryError extends Error {
  status: number;
  code: string;

  constructor(status: number, message: string, code: string) {
    super(message);
    this.name = "MessageHistoryError";
    this.status = status;
    this.code = code;
  }
}

export interface MessageHistoryQueryInput {
  page?: unknown;
  pageSize?: unknown;
  q?: unknown;
  origin?: unknown;
  channel?: unknown;
  status?: unknown;
  period?: unknown;
  dateFrom?: unknown;
  dateTo?: unknown;
}

export interface NormalizedMessageHistoryQuery {
  page: number;
  pageSize: number;
  q: string;
  origin: OperationalMessageOrigin | null;
  channel: MessageChannel | null;
  status: MessageDeliveryStatus | null;
  startAt: Date | null;
  endAt: Date | null;
}

export interface MessageSenderInfo {
  name: string;
  email: string | null;
  institutionName: string | null;
}

export interface MessageDeliveryTotals {
  total: number;
  pendente: number;
  aceito: number;
  entregue: number;
  bloqueado: number;
  falha: number;
}

export interface MessageHistoryItem {
  id: string;
  sentAt: string;
  acceptedAt: string | null;
  deliveredAt: string | null;
  blockedAt: string | null;
  failedAt: string | null;
  lastAttemptAt: string | null;
  channel: MessageChannel;
  channelLabel: string;
  originType: OperationalMessageOrigin;
  originLabel: string;
  originDetail: string | null;
  subject: string;
  recipientName: string | null;
  recipientEmail: string;
  senderName: string;
  senderEmail: string | null;
  requestedByName: string;
  status: MessageDeliveryStatus;
  statusLabel: string;
  totalAttempts: number;
  provider: string | null;
  blockReason: string | null;
  failureReason: string | null;
  providerErrorCode: string | null;
  campaignId: string | null;
  occurrenceId: string | null;
  occurrenceCompetence: string | null;
  receiptId: string | null;
  receiptCode: string | null;
  contactId: string | null;
}

export interface MessageAttemptItem {
  id: string;
  attemptNumber: number;
  createdAt: string;
  result: string;
  provider: string | null;
  providerMessageId: string | null;
  errorCode: string | null;
  detail: string | null;
  durationMs: number | null;
  nextAttemptAt: string | null;
}

export interface MessageWebhookItem {
  id: string;
  createdAt: string;
  occurredAt: string | null;
  processedAt: string | null;
  provider: string;
  eventType: string;
  mappedStatus: string | null;
  processingStatus: string;
  processingError: string | null;
}

export interface MessageHistoryDetail extends MessageHistoryItem {
  providerMessageId: string | null;
  attempts: MessageAttemptItem[];
  webhooks: MessageWebhookItem[];
}

export interface MessageHistoryResult {
  items: MessageHistoryItem[];
  pagination: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
  totals: MessageDeliveryTotals;
  sender: MessageSenderInfo;
}

type DbClient = PrismaClient | Prisma.TransactionClient;

function readOptionalText(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim();
}

function parsePositiveInt(
  value: unknown,
  fallback: number,
  max?: number,
): number {
  if (value === undefined || value === null || value === "") return fallback;
  let parsed: number;
  if (typeof value === "number") {
    parsed = value;
  } else {
    const raw = String(value).trim();
    if (!/^\d+$/.test(raw)) {
      throw new MessageHistoryError(
        400,
        "Parâmetro de paginação inválido.",
        "INVALID_PAGINATION",
      );
    }
    parsed = Number(raw);
  }
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new MessageHistoryError(
      400,
      "Parâmetro de paginação inválido.",
      "INVALID_PAGINATION",
    );
  }
  return typeof max === "number" ? Math.min(parsed, max) : parsed;
}

function parseDateBoundary(value: string, boundary: "start" | "end"): Date {
  if (DATE_ONLY_REGEX.test(value)) {
    const [year, month, day] = value.split("-").map(Number);
    const parsed =
      boundary === "start"
        ? new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0))
        : new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999));
    if (
      parsed.getUTCFullYear() !== year ||
      parsed.getUTCMonth() !== month - 1 ||
      parsed.getUTCDate() !== day
    ) {
      throw new MessageHistoryError(
        400,
        "Data de filtro inválida.",
        "INVALID_DATE_FILTER",
      );
    }
    return parsed;
  }

  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) {
    throw new MessageHistoryError(
      400,
      "Data de filtro inválida.",
      "INVALID_DATE_FILTER",
    );
  }
  return new Date(timestamp);
}

/**
 * Normaliza e valida filtros e paginação da consulta consolidada.
 * Rejeita explicitamente tentativas de filtrar por mensagens transacionais
 * (como recuperação de senha - PB-002).
 */
export function normalizeMessageHistoryQuery(
  input: MessageHistoryQueryInput = {},
): NormalizedMessageHistoryQuery {
  const page = parsePositiveInt(input.page, 1);
  const pageSize = parsePositiveInt(
    input.pageSize,
    DEFAULT_PAGE_SIZE,
    MAX_PAGE_SIZE,
  );
  const q = readOptionalText(input.q).slice(0, 180);

  const rawOrigin = readOptionalText(input.origin).toLowerCase();
  let origin: OperationalMessageOrigin | null = null;
  if (rawOrigin && rawOrigin !== "todas" && rawOrigin !== "all") {
    if (
      !(ALLOWED_OPERATIONAL_ORIGINS as readonly string[]).includes(rawOrigin)
    ) {
      throw new MessageHistoryError(
        400,
        "Origem de envio não permitida para o histórico operacional.",
        "INVALID_ORIGIN_FILTER",
      );
    }
    origin = rawOrigin as OperationalMessageOrigin;
  }

  const rawChannel = readOptionalText(input.channel).toLowerCase();
  let channel: MessageChannel | null = null;
  if (rawChannel && rawChannel !== "todos" && rawChannel !== "all") {
    if (!(ALLOWED_MESSAGE_CHANNELS as readonly string[]).includes(rawChannel)) {
      throw new MessageHistoryError(
        400,
        "Canal de envio inválido.",
        "INVALID_CHANNEL_FILTER",
      );
    }
    channel = rawChannel as MessageChannel;
  }

  const rawStatus = readOptionalText(input.status).toLowerCase();
  let status: MessageDeliveryStatus | null = null;
  if (
    rawStatus &&
    rawStatus !== "todos" &&
    rawStatus !== "todas" &&
    rawStatus !== "all"
  ) {
    if (!(ALLOWED_MESSAGE_STATUSES as readonly string[]).includes(rawStatus)) {
      throw new MessageHistoryError(
        400,
        "Situação de entrega inválida.",
        "INVALID_STATUS_FILTER",
      );
    }
    status = rawStatus as MessageDeliveryStatus;
  }

  let startAt: Date | null = null;
  let endAt: Date | null = null;
  const rawPeriod = readOptionalText(input.period);
  if (rawPeriod) {
    if (!PERIOD_REGEX.test(rawPeriod)) {
      throw new MessageHistoryError(
        400,
        "Período inválido. Use o formato AAAA-MM.",
        "INVALID_PERIOD_FILTER",
      );
    }
    const [year, month] = rawPeriod.split("-").map(Number);
    if (month < 1 || month > 12) {
      throw new MessageHistoryError(
        400,
        "Período inválido. Use o formato AAAA-MM.",
        "INVALID_PERIOD_FILTER",
      );
    }
    startAt = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
    endAt = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));
  }

  const rawDateFrom = readOptionalText(input.dateFrom);
  if (rawDateFrom) {
    startAt = parseDateBoundary(rawDateFrom, "start");
  }

  const rawDateTo = readOptionalText(input.dateTo);
  if (rawDateTo) {
    endAt = parseDateBoundary(rawDateTo, "end");
  }

  if (startAt && endAt && startAt.getTime() > endAt.getTime()) {
    throw new MessageHistoryError(
      400,
      "A data inicial não pode ser posterior à data final.",
      "INVALID_DATE_RANGE",
    );
  }

  return {
    page,
    pageSize,
    q,
    origin,
    channel,
    status,
    startAt,
    endAt,
  };
}

/**
 * Garante no nível de SQL/Prisma a exclusão de mensagens transacionais
 * e de recuperação/redefinição de senha (PB-002), de forma NULL-safe.
 */
export function buildOperationalHistoryBaseWhere(): Prisma.EnvioWhereInput {
  return {
    AND: [
      { origemTipo: { in: [...ALLOWED_OPERATIONAL_ORIGINS] } },
      { NOT: { origemTipo: "transacional" } },
      {
        OR: [
          { chaveIdempotencia: null },
          {
            NOT: {
              OR: SENSITIVE_RECOVERY_IDEMPOTENCY_PATTERNS.map((pattern) => ({
                chaveIdempotencia: {
                  contains: pattern,
                  mode: "insensitive" as const,
                },
              })),
            },
          },
        ],
      },
      {
        OR: [
          { eventoDominioId: null },
          {
            eventoDominio: {
              is: {
                AND: [
                  ...SENSITIVE_RECOVERY_EVENT_PREFIXES.map((prefix) => ({
                    NOT: {
                      tipo: {
                        startsWith: prefix,
                        mode: "insensitive" as const,
                      },
                    },
                  })),
                  ...SENSITIVE_RECOVERY_EVENT_TERMS.map((term) => ({
                    NOT: {
                      tipo: { contains: term, mode: "insensitive" as const },
                    },
                  })),
                ],
              },
            },
          },
        ],
      },
      {
        NOT: {
          OR: SENSITIVE_RECOVERY_SUBJECT_TERMS.map((term) => ({
            assunto: { contains: term, mode: "insensitive" as const },
          })),
        },
      },
    ],
  };
}

/**
 * Verificação defensiva em memória para impedir qualquer exposição acidental
 * de mensagens transacionais ou de recuperação de senha (PB-002).
 */
export function isExcludedPasswordRecoveryMessage(record: {
  origemTipo: string;
  chaveIdempotencia?: string | null;
  assunto?: string | null;
  eventoDominio?: { tipo?: string | null } | null;
}): boolean {
  if (
    record.origemTipo === "transacional" ||
    !(ALLOWED_OPERATIONAL_ORIGINS as readonly string[]).includes(
      record.origemTipo,
    )
  ) {
    return true;
  }

  const chave = (record.chaveIdempotencia ?? "").toLowerCase();
  if (
    chave &&
    SENSITIVE_RECOVERY_IDEMPOTENCY_PATTERNS.some((p) => chave.includes(p))
  ) {
    return true;
  }

  const eventType = (record.eventoDominio?.tipo ?? "").toLowerCase();
  if (
    eventType &&
    (SENSITIVE_RECOVERY_EVENT_PREFIXES.some((p) => eventType.startsWith(p)) ||
      SENSITIVE_RECOVERY_EVENT_TERMS.some((t) => eventType.includes(t)))
  ) {
    return true;
  }

  const assunto = (record.assunto ?? "").toLowerCase();
  if (
    assunto &&
    SENSITIVE_RECOVERY_SUBJECT_TERMS.some((t) => assunto.includes(t))
  ) {
    return true;
  }

  return false;
}

function buildWhere(
  query: NormalizedMessageHistoryQuery,
): Prisma.EnvioWhereInput {
  const clauses: Prisma.EnvioWhereInput[] = [
    buildOperationalHistoryBaseWhere(),
  ];

  if (query.origin) {
    clauses.push({ origemTipo: query.origin });
  }

  if (query.channel) {
    clauses.push({ canal: query.channel });
  }

  if (query.status) {
    clauses.push({ estado: query.status });
  }

  if (query.startAt || query.endAt) {
    const criadoEm: Prisma.DateTimeFilter = {};
    if (query.startAt) criadoEm.gte = query.startAt;
    if (query.endAt) criadoEm.lte = query.endAt;
    clauses.push({ criadoEm });
  }

  if (query.q) {
    clauses.push({
      OR: [
        { assunto: { contains: query.q, mode: "insensitive" } },
        { emailDestino: { contains: query.q, mode: "insensitive" } },
        { nomeDestino: { contains: query.q, mode: "insensitive" } },
        {
          contato: {
            is: { nome: { contains: query.q, mode: "insensitive" } },
          },
        },
        {
          campanha: {
            is: { assunto: { contains: query.q, mode: "insensitive" } },
          },
        },
        {
          recibo: {
            is: { codigo: { contains: query.q, mode: "insensitive" } },
          },
        },
        {
          eventoDominio: {
            is: { tipo: { contains: query.q, mode: "insensitive" } },
          },
        },
      ],
    });
  }

  return { AND: clauses };
}

const envioHistorySelect = {
  id: true,
  criadoEm: true,
  origemTipo: true,
  canal: true,
  contatoId: true,
  campanhaId: true,
  ocorrenciaId: true,
  reciboId: true,
  assunto: true,
  emailDestino: true,
  nomeDestino: true,
  estado: true,
  provedor: true,
  mensagemProvedorId: true,
  chaveIdempotencia: true,
  motivoBloqueio: true,
  motivoFalha: true,
  codigoErroProvedor: true,
  totalTentativas: true,
  aceitoEm: true,
  entregueEm: true,
  bloqueadoEm: true,
  falhouEm: true,
  ultimaTentativaEm: true,
  contato: {
    select: {
      id: true,
      nome: true,
    },
  },
  campanha: {
    select: {
      id: true,
      tipo: true,
      assunto: true,
    },
  },
  versao: {
    select: {
      numeroVersao: true,
    },
  },
  ocorrencia: {
    select: {
      competenciaLocal: true,
    },
  },
  recibo: {
    select: {
      id: true,
      codigo: true,
      instituicao: {
        select: {
          nome: true,
          nomeRemetente: true,
          emailRemetente: true,
        },
      },
    },
  },
  eventoDominio: {
    select: {
      tipo: true,
    },
  },
  solicitadoPor: {
    select: {
      id: true,
      nome: true,
    },
  },
} satisfies Prisma.EnvioSelect;

type EnvioHistoryRow = Prisma.EnvioGetPayload<{
  select: typeof envioHistorySelect;
}>;

function resolveOriginDetail(row: EnvioHistoryRow): string | null {
  if (row.origemTipo === "campanha") {
    const parts: string[] = [];
    if (row.campanha?.assunto) parts.push(row.campanha.assunto);
    if (row.versao?.numeroVersao != null) {
      parts.push(`v${row.versao.numeroVersao}`);
    }
    if (row.ocorrencia?.competenciaLocal) {
      parts.push(row.ocorrencia.competenciaLocal);
    }
    return parts.join(" · ") || null;
  }

  if (row.origemTipo === "recibo") {
    return row.recibo?.codigo ? `Recibo ${row.recibo.codigo}` : null;
  }

  if (row.origemTipo === "automacao") {
    return row.eventoDominio?.tipo || "Regra automática";
  }

  if (row.origemTipo === "manual") {
    return row.solicitadoPor?.nome
      ? `Solicitado por ${row.solicitadoPor.nome}`
      : "Disparo manual";
  }

  return null;
}

function resolveRowSender(
  row: EnvioHistoryRow,
  defaultSender: MessageSenderInfo,
): {
  senderName: string;
  senderEmail: string | null;
  requestedByName: string;
} {
  const inst = row.recibo?.instituicao;
  const senderName =
    inst?.nomeRemetente?.trim() || inst?.nome?.trim() || defaultSender.name;
  const senderEmail = inst?.emailRemetente?.trim() || defaultSender.email;
  const requestedByName =
    row.solicitadoPor?.nome?.trim() ||
    (row.origemTipo === "automacao" ? "Sistema (régua)" : "Sistema");

  return { senderName, senderEmail, requestedByName };
}

function toMessageHistoryItem(
  row: EnvioHistoryRow,
  defaultSender: MessageSenderInfo,
): MessageHistoryItem {
  const originType = (
    (ALLOWED_OPERATIONAL_ORIGINS as readonly string[]).includes(row.origemTipo)
      ? row.origemTipo
      : "manual"
  ) as OperationalMessageOrigin;
  const channel = (
    (ALLOWED_MESSAGE_CHANNELS as readonly string[]).includes(row.canal)
      ? row.canal
      : "email"
  ) as MessageChannel;
  const status = (
    (ALLOWED_MESSAGE_STATUSES as readonly string[]).includes(row.estado)
      ? row.estado
      : "pendente"
  ) as MessageDeliveryStatus;

  const { senderName, senderEmail, requestedByName } = resolveRowSender(
    row,
    defaultSender,
  );

  return {
    id: row.id,
    sentAt: row.criadoEm.toISOString(),
    acceptedAt: row.aceitoEm ? row.aceitoEm.toISOString() : null,
    deliveredAt: row.entregueEm ? row.entregueEm.toISOString() : null,
    blockedAt: row.bloqueadoEm ? row.bloqueadoEm.toISOString() : null,
    failedAt: row.falhouEm ? row.falhouEm.toISOString() : null,
    lastAttemptAt: row.ultimaTentativaEm
      ? row.ultimaTentativaEm.toISOString()
      : null,
    channel,
    channelLabel: CHANNEL_LABELS[channel],
    originType,
    originLabel: ORIGIN_LABELS[originType],
    originDetail: resolveOriginDetail(row),
    subject: row.assunto,
    recipientName: row.nomeDestino ?? row.contato?.nome ?? null,
    recipientEmail: row.emailDestino,
    senderName,
    senderEmail,
    requestedByName,
    status,
    statusLabel: STATUS_LABELS[status],
    totalAttempts: row.totalTentativas,
    provider: row.provedor,
    blockReason: row.motivoBloqueio
      ? sanitizeTextForDisplay(row.motivoBloqueio)
      : null,
    failureReason: row.motivoFalha
      ? sanitizeTextForDisplay(row.motivoFalha)
      : null,
    providerErrorCode: row.codigoErroProvedor,
    campaignId: row.campanhaId,
    occurrenceId: row.ocorrenciaId,
    occurrenceCompetence: row.ocorrencia?.competenciaLocal ?? null,
    receiptId: row.reciboId,
    receiptCode: row.recibo?.codigo ?? null,
    contactId: row.contatoId,
  };
}

export function isSensitiveText(value: string | null | undefined): boolean {
  if (!value) return false;
  return SENSITIVE_SECRET_PATTERNS.some((pattern) => pattern.test(value));
}

export function sanitizeTextForDisplay(value: string | null): string | null {
  if (!value) return null;
  return isSensitiveText(value) ? "Detalhe omitido por segurança." : value;
}

async function loadDefaultSender(db: DbClient): Promise<MessageSenderInfo> {
  const inst = await db.instituicao.findFirst({
    orderBy: { criadoEm: "asc" },
    select: {
      nome: true,
      nomeRemetente: true,
      emailRemetente: true,
    },
  });

  const institutionName = inst?.nome?.trim() || null;
  return {
    name: inst?.nomeRemetente?.trim() || institutionName || "Luz da Esperança",
    email: inst?.emailRemetente?.trim() || null,
    institutionName,
  };
}

function emptyTotals(): MessageDeliveryTotals {
  return {
    total: 0,
    pendente: 0,
    aceito: 0,
    entregue: 0,
    bloqueado: 0,
    falha: 0,
  };
}

/**
 * Consulta paginada, filtrável e consolidada do histórico operacional de envios
 * (campanhas, réguas automáticas, recibos e disparos manuais), com exclusão
 * explícita e garantida de mensagens de recuperação de senha (PB-002).
 */
export async function listMessageHistory(
  db: DbClient,
  input: MessageHistoryQueryInput = {},
): Promise<MessageHistoryResult> {
  const query = normalizeMessageHistoryQuery(input);
  const where = buildWhere(query);

  const [groupedTotals, defaultSender] = await Promise.all([
    db.envio.groupBy({
      by: ["estado"],
      where,
      _count: { _all: true },
    }),
    loadDefaultSender(db),
  ]);

  const totals = emptyTotals();
  for (const group of groupedTotals) {
    const count = group._count._all;
    totals.total += count;
    if (group.estado in totals && group.estado !== "total") {
      totals[group.estado as MessageDeliveryStatus] = count;
    }
  }

  const totalPages = Math.max(1, Math.ceil(totals.total / query.pageSize));
  const safePage = Math.min(query.page, totalPages);
  const skip = (safePage - 1) * query.pageSize;

  const rows =
    totals.total === 0
      ? []
      : await db.envio.findMany({
          where,
          select: envioHistorySelect,
          orderBy: [{ criadoEm: "desc" }, { id: "desc" }],
          skip,
          take: query.pageSize,
        });

  const safeRows = rows.filter(
    (row) => !isExcludedPasswordRecoveryMessage(row),
  );

  return {
    items: safeRows.map((row) => toMessageHistoryItem(row, defaultSender)),
    pagination: {
      page: safePage,
      pageSize: query.pageSize,
      total: totals.total,
      totalPages,
    },
    totals,
    sender: defaultSender,
  };
}

/**
 * Detalhe operacional de um envio, incluindo trilha de tentativas e eventos
 * de webhook. Envios transacionais / PB-002 retornam 404.
 */
export async function getMessageHistoryDetail(
  db: DbClient,
  id: string,
): Promise<MessageHistoryDetail> {
  if (!isValidUuid(id)) {
    throw new MessageHistoryError(
      400,
      "Identificador de envio inválido.",
      "INVALID_MESSAGE_ID",
    );
  }

  const [row, defaultSender] = await Promise.all([
    db.envio.findFirst({
      where: {
        AND: [{ id: id.trim() }, buildOperationalHistoryBaseWhere()],
      },
      select: {
        ...envioHistorySelect,
        tentativas: {
          orderBy: { numeroTentativa: "asc" },
          select: {
            id: true,
            numeroTentativa: true,
            criadoEm: true,
            resultado: true,
            provedor: true,
            mensagemProvedorId: true,
            codigoErro: true,
            detalhe: true,
            duracaoMs: true,
            proximaTentativaEm: true,
          },
        },
        webhooks: {
          orderBy: { criadoEm: "asc" },
          select: {
            id: true,
            criadoEm: true,
            ocorridoEm: true,
            processadoEm: true,
            provedor: true,
            tipoEvento: true,
            estadoMapeado: true,
            situacaoProcessamento: true,
            erroProcessamento: true,
          },
        },
      },
    }),
    loadDefaultSender(db),
  ]);

  if (!row || isExcludedPasswordRecoveryMessage(row)) {
    throw new MessageHistoryError(
      404,
      "Registro de envio não encontrado.",
      "MESSAGE_NOT_FOUND",
    );
  }

  return {
    ...toMessageHistoryItem(row, defaultSender),
    providerMessageId: row.mensagemProvedorId,
    attempts: row.tentativas.map((attempt) => ({
      id: attempt.id,
      attemptNumber: attempt.numeroTentativa,
      createdAt: attempt.criadoEm.toISOString(),
      result: attempt.resultado,
      provider: attempt.provedor,
      providerMessageId: attempt.mensagemProvedorId,
      errorCode: attempt.codigoErro,
      detail: sanitizeTextForDisplay(attempt.detalhe),
      durationMs: attempt.duracaoMs,
      nextAttemptAt: attempt.proximaTentativaEm
        ? attempt.proximaTentativaEm.toISOString()
        : null,
    })),
    webhooks: row.webhooks.map((wh) => ({
      id: wh.id,
      createdAt: wh.criadoEm.toISOString(),
      occurredAt: wh.ocorridoEm ? wh.ocorridoEm.toISOString() : null,
      processedAt: wh.processadoEm ? wh.processadoEm.toISOString() : null,
      provider: wh.provedor,
      eventType: wh.tipoEvento,
      mappedStatus: wh.estadoMapeado,
      processingStatus: wh.situacaoProcessamento,
      processingError: sanitizeTextForDisplay(wh.erroProcessamento),
    })),
  };
}
