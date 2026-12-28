import type { Prisma, PrismaClient } from "@/generated/prisma/client.ts";
import {
  CAMPAIGN_BLOCK_REASONS,
  CAMPAIGN_REASON_LABELS,
  type CampaignBlockReason,
} from "@/lib/campaign-service.ts";
import { isValidUuid } from "@/lib/contact-service.ts";
import {
  ALLOWED_MESSAGE_STATUSES,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  MessageHistoryError,
  STATUS_LABELS,
  buildOperationalHistoryBaseWhere,
  isExcludedPasswordRecoveryMessage,
  isSensitiveText,
  sanitizeTextForDisplay,
  type MessageDeliveryStatus,
  type MessageDeliveryTotals,
} from "@/lib/message-history-service.ts";

export { MessageHistoryError as OccurrenceAuditError };

export const OCCURRENCE_STATUS_LABELS: Record<string, string> = {
  agendada: "Agendada",
  processando: "Processando",
  executada: "Executada",
  ignorada_atraso: "Ignorada por atraso",
  cancelada: "Cancelada",
  falhou: "Falhou",
};

export const FORMAL_BLOCK_JUSTIFICATIONS: Record<string, string> = {
  [CAMPAIGN_BLOCK_REASONS.OPT_OUT]:
    "Opt-out vigente — contato descadastrado para recebimento de e-mails.",
  bloqueado_opt_out:
    "Opt-out vigente — contato descadastrado para recebimento de e-mails.",
  [CAMPAIGN_BLOCK_REASONS.EMAIL_AUSENTE]:
    "E-mail ausente — contato sem endereço de e-mail cadastrado.",
  [CAMPAIGN_BLOCK_REASONS.EMAIL_INVALIDO]:
    "E-mail inválido — endereço em formato incompatível para envio.",
  [CAMPAIGN_BLOCK_REASONS.CONTATO_INDISPONIVEL]:
    "Contato indisponível — registro inativo ou impedido para comunicação.",
  [CAMPAIGN_BLOCK_REASONS.PREFERENCIA_AUSENTE]:
    "Preferência de e-mail ausente — contato sem autorização de envio registrada.",
};

export interface OccurrenceAuditQueryInput {
  page?: unknown;
  pageSize?: unknown;
  status?: unknown;
  q?: unknown;
}

export interface NormalizedOccurrenceAuditQuery {
  page: number;
  pageSize: number;
  status: MessageDeliveryStatus | null;
  q: string;
}

export interface OccurrenceAuditSummary {
  id: string;
  campaignId: string;
  campaignSubject: string;
  campaignType: string;
  versionId: string;
  versionNumber: number;
  versionSubject: string;
  agendaId: string;
  scheduleType: string;
  timeZone: string;
  competence: string;
  scheduledFor: string;
  executedAt: string | null;
  status: string;
  statusLabel: string;
  ignoredReason: string | null;
  attempts: number;
}

export interface OccurrenceRecipientAuditItem {
  id: string;
  contactId: string | null;
  campaignRecipientId: string | null;
  recipientName: string | null;
  recipientEmail: string;
  status: MessageDeliveryStatus;
  statusLabel: string;
  justificationType: "bloqueio" | "falha" | null;
  justificationCode: string | null;
  formalJustification: string | null;
  blockReason: string | null;
  failureReason: string | null;
  providerErrorCode: string | null;
  provider: string | null;
  providerMessageId: string | null;
  totalAttempts: number;
  sentAt: string;
  acceptedAt: string | null;
  deliveredAt: string | null;
  blockedAt: string | null;
  failedAt: string | null;
  lastAttemptAt: string | null;
}

export interface OccurrenceRecipientsAuditResult {
  occurrence: OccurrenceAuditSummary;
  items: OccurrenceRecipientAuditItem[];
  pagination: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
  totals: MessageDeliveryTotals;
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

export function normalizeOccurrenceAuditQuery(
  input: OccurrenceAuditQueryInput = {},
): NormalizedOccurrenceAuditQuery {
  const page = parsePositiveInt(input.page, 1);
  const pageSize = parsePositiveInt(
    input.pageSize,
    DEFAULT_PAGE_SIZE,
    MAX_PAGE_SIZE,
  );
  const q = readOptionalText(input.q).slice(0, 180);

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
        "Estado do destinatário inválido para auditoria.",
        "INVALID_STATUS_FILTER",
      );
    }
    status = rawStatus as MessageDeliveryStatus;
  }

  return { page, pageSize, status, q };
}

/**
 * Resolve a justificativa formal de bloqueio ou falha para exibição na auditoria,
 * garantindo sanitização contra vazamento de credenciais ou tokens.
 */
export function resolveFormalRecipientJustification(input: {
  status: MessageDeliveryStatus;
  motivoBloqueio: string | null;
  motivoFalha: string | null;
  codigoErroProvedor: string | null;
}): {
  justificationType: "bloqueio" | "falha" | null;
  justificationCode: string | null;
  formalJustification: string | null;
  blockReason: string | null;
  failureReason: string | null;
} {
  const safeBlockReason = sanitizeTextForDisplay(input.motivoBloqueio);
  const safeFailureReason = sanitizeTextForDisplay(input.motivoFalha);
  const safeErrorCode = sanitizeTextForDisplay(input.codigoErroProvedor);

  if (input.status === "bloqueado") {
    const normalizedCode = (input.motivoBloqueio ?? "").trim().toLowerCase();
    const mappedFormal =
      FORMAL_BLOCK_JUSTIFICATIONS[normalizedCode] ??
      (normalizedCode in CAMPAIGN_REASON_LABELS
        ? CAMPAIGN_REASON_LABELS[normalizedCode as CampaignBlockReason]
        : null);

    return {
      justificationType: "bloqueio",
      justificationCode: safeBlockReason,
      formalJustification:
        mappedFormal ??
        safeBlockReason ??
        "Bloqueio operacional registrado sem detalhamento adicional.",
      blockReason: safeBlockReason,
      failureReason: safeFailureReason,
    };
  }

  if (input.status === "falha") {
    let formal =
      safeFailureReason ?? "Falha de entrega retornada pelo provedor.";
    if (
      safeErrorCode &&
      !formal.toLowerCase().includes(safeErrorCode.toLowerCase())
    ) {
      formal = `${formal} (código ${safeErrorCode})`;
    }

    return {
      justificationType: "falha",
      justificationCode: safeErrorCode,
      formalJustification: formal,
      blockReason: safeBlockReason,
      failureReason: safeFailureReason,
    };
  }

  return {
    justificationType: null,
    justificationCode: null,
    formalJustification: null,
    blockReason: safeBlockReason,
    failureReason: safeFailureReason,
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

const occurrenceRecipientSelect = {
  id: true,
  criadoEm: true,
  origemTipo: true,
  assunto: true,
  chaveIdempotencia: true,
  contatoId: true,
  campanhaDestinatarioId: true,
  emailDestino: true,
  nomeDestino: true,
  estado: true,
  provedor: true,
  mensagemProvedorId: true,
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
  eventoDominio: {
    select: {
      tipo: true,
    },
  },
} satisfies Prisma.EnvioSelect;

type OccurrenceRecipientRow = Prisma.EnvioGetPayload<{
  select: typeof occurrenceRecipientSelect;
}>;

function toRecipientAuditItem(
  row: OccurrenceRecipientRow,
): OccurrenceRecipientAuditItem {
  const status = (
    (ALLOWED_MESSAGE_STATUSES as readonly string[]).includes(row.estado)
      ? row.estado
      : "pendente"
  ) as MessageDeliveryStatus;

  const justification = resolveFormalRecipientJustification({
    status,
    motivoBloqueio: row.motivoBloqueio,
    motivoFalha: row.motivoFalha,
    codigoErroProvedor: row.codigoErroProvedor,
  });

  return {
    id: row.id,
    contactId: row.contatoId,
    campaignRecipientId: row.campanhaDestinatarioId,
    recipientName: row.nomeDestino ?? row.contato?.nome ?? null,
    recipientEmail: row.emailDestino,
    status,
    statusLabel: STATUS_LABELS[status],
    justificationType: justification.justificationType,
    justificationCode: justification.justificationCode,
    formalJustification: justification.formalJustification,
    blockReason: justification.blockReason,
    failureReason: justification.failureReason,
    providerErrorCode: sanitizeTextForDisplay(row.codigoErroProvedor),
    provider: row.provedor,
    providerMessageId: row.mensagemProvedorId,
    totalAttempts: row.totalTentativas,
    sentAt: row.criadoEm.toISOString(),
    acceptedAt: row.aceitoEm ? row.aceitoEm.toISOString() : null,
    deliveredAt: row.entregueEm ? row.entregueEm.toISOString() : null,
    blockedAt: row.bloqueadoEm ? row.bloqueadoEm.toISOString() : null,
    failedAt: row.falhouEm ? row.falhouEm.toISOString() : null,
    lastAttemptAt: row.ultimaTentativaEm
      ? row.ultimaTentativaEm.toISOString()
      : null,
  };
}

function matchesSafeAuditSearch(
  row: OccurrenceRecipientRow,
  rawQuery: string,
): boolean {
  const needle = rawQuery.trim().toLowerCase();
  if (!needle) return true;

  const searchableFields: Array<string | null | undefined> = [
    row.emailDestino,
    row.nomeDestino,
    row.contato?.nome,
  ];

  if (row.motivoBloqueio && !isSensitiveText(row.motivoBloqueio)) {
    searchableFields.push(row.motivoBloqueio);
  }
  if (row.motivoFalha && !isSensitiveText(row.motivoFalha)) {
    searchableFields.push(row.motivoFalha);
  }
  if (row.codigoErroProvedor && !isSensitiveText(row.codigoErroProvedor)) {
    searchableFields.push(row.codigoErroProvedor);
  }

  return searchableFields.some(
    (field) =>
      typeof field === "string" && field.toLowerCase().includes(needle),
  );
}

/**
 * Auditoria individual por destinatário de uma ocorrência de campanha (PB-033),
 * com totalizadores por estado, filtro por estado/busca e justificativa formal
 * de bloqueio ou falha retornada pelo provedor.
 */
export async function getOccurrenceRecipientsAudit(
  db: DbClient,
  occurrenceId: string,
  input: OccurrenceAuditQueryInput = {},
): Promise<OccurrenceRecipientsAuditResult> {
  if (!isValidUuid(occurrenceId)) {
    throw new MessageHistoryError(
      400,
      "Identificador de ocorrência inválido.",
      "INVALID_OCCURRENCE_ID",
    );
  }

  const query = normalizeOccurrenceAuditQuery(input);

  const occurrence = await db.campanhaOcorrencia.findUnique({
    where: { id: occurrenceId.trim() },
    select: {
      id: true,
      campanhaId: true,
      versaoId: true,
      agendaId: true,
      competenciaLocal: true,
      agendadaPara: true,
      executadaEm: true,
      status: true,
      ignoradaMotivo: true,
      tentativas: true,
      campanha: {
        select: {
          id: true,
          assunto: true,
          tipo: true,
        },
      },
      versao: {
        select: {
          id: true,
          numeroVersao: true,
          assunto: true,
        },
      },
      agenda: {
        select: {
          id: true,
          tipoAgenda: true,
          fusoHorario: true,
        },
      },
    },
  });

  if (!occurrence) {
    throw new MessageHistoryError(
      404,
      "Ocorrência de envio não encontrada.",
      "OCCURRENCE_NOT_FOUND",
    );
  }

  const baseClauses: Prisma.EnvioWhereInput[] = [
    { ocorrenciaId: occurrence.id },
    buildOperationalHistoryBaseWhere(),
  ];

  if (query.q) {
    baseClauses.push({
      OR: [
        { emailDestino: { contains: query.q, mode: "insensitive" } },
        { nomeDestino: { contains: query.q, mode: "insensitive" } },
        {
          contato: {
            is: { nome: { contains: query.q, mode: "insensitive" } },
          },
        },
        { motivoBloqueio: { contains: query.q, mode: "insensitive" } },
        { motivoFalha: { contains: query.q, mode: "insensitive" } },
        { codigoErroProvedor: { contains: query.q, mode: "insensitive" } },
      ],
    });
  }

  const totalsWhere: Prisma.EnvioWhereInput = { AND: baseClauses };
  const listWhere: Prisma.EnvioWhereInput = query.status
    ? { AND: [...baseClauses, { estado: query.status }] }
    : totalsWhere;

  const totals = emptyTotals();
  let filteredTotal = 0;
  let totalPages = 1;
  let safePage = 1;
  let safeRows: OccurrenceRecipientRow[] = [];

  if (!query.q) {
    const groupedTotals = await db.envio.groupBy({
      by: ["estado"],
      where: totalsWhere,
      _count: { _all: true },
    });

    for (const group of groupedTotals) {
      const count = group._count._all;
      totals.total += count;
      if (group.estado in totals && group.estado !== "total") {
        totals[group.estado as MessageDeliveryStatus] = count;
      }
    }

    filteredTotal = query.status ? totals[query.status] : totals.total;
    totalPages = Math.max(1, Math.ceil(filteredTotal / query.pageSize));
    safePage = Math.min(query.page, totalPages);
    const skip = (safePage - 1) * query.pageSize;

    const rows =
      filteredTotal === 0
        ? []
        : await db.envio.findMany({
            where: listWhere,
            select: occurrenceRecipientSelect,
            orderBy: [{ criadoEm: "desc" }, { id: "desc" }],
            skip,
            take: query.pageSize,
          });

    safeRows = rows.filter((row) => !isExcludedPasswordRecoveryMessage(row));
  } else {
    // Quando há busca textual `q`, filtramos em memória apenas sobre campos não
    // redigidos para impedir oráculo de busca sobre credenciais ou segredos.
    const candidateRows = await db.envio.findMany({
      where: totalsWhere,
      select: occurrenceRecipientSelect,
      orderBy: [{ criadoEm: "desc" }, { id: "desc" }],
    });

    const safeMatchedRows = candidateRows.filter(
      (row) =>
        !isExcludedPasswordRecoveryMessage(row) &&
        matchesSafeAuditSearch(row, query.q),
    );

    for (const row of safeMatchedRows) {
      const status = (
        (ALLOWED_MESSAGE_STATUSES as readonly string[]).includes(row.estado)
          ? row.estado
          : "pendente"
      ) as MessageDeliveryStatus;
      totals.total += 1;
      totals[status] += 1;
    }

    const statusRows = query.status
      ? safeMatchedRows.filter((row) => row.estado === query.status)
      : safeMatchedRows;
    filteredTotal = statusRows.length;
    totalPages = Math.max(1, Math.ceil(filteredTotal / query.pageSize));
    safePage = Math.min(query.page, totalPages);
    const skip = (safePage - 1) * query.pageSize;
    safeRows = statusRows.slice(skip, skip + query.pageSize);
  }

  return {
    occurrence: {
      id: occurrence.id,
      campaignId: occurrence.campanhaId,
      campaignSubject: occurrence.campanha.assunto,
      campaignType: occurrence.campanha.tipo,
      versionId: occurrence.versaoId,
      versionNumber: occurrence.versao.numeroVersao,
      versionSubject: occurrence.versao.assunto,
      agendaId: occurrence.agendaId,
      scheduleType: occurrence.agenda.tipoAgenda,
      timeZone: occurrence.agenda.fusoHorario,
      competence: occurrence.competenciaLocal,
      scheduledFor: occurrence.agendadaPara.toISOString(),
      executedAt: occurrence.executadaEm
        ? occurrence.executadaEm.toISOString()
        : null,
      status: occurrence.status,
      statusLabel: OCCURRENCE_STATUS_LABELS[occurrence.status] ?? occurrence.status,
      ignoredReason: sanitizeTextForDisplay(occurrence.ignoradaMotivo),
      attempts: occurrence.tentativas,
    },
    items: safeRows.map(toRecipientAuditItem),
    pagination: {
      page: safePage,
      pageSize: query.pageSize,
      total: filteredTotal,
      totalPages,
    },
    totals,
  };
}