import { randomUUID } from "node:crypto";
import type {
  CampanhaAgenda,
  Prisma,
  PrismaClient,
} from "@/generated/prisma/client.ts";
import type { AuthenticatedUser } from "./auth-service.ts";
import { recordAuditEvent } from "./audit-service.ts";
import { isValidUuid } from "./contact-service.ts";
import { nextOccurrence } from "./recurrence-calendar.ts";

type Db = PrismaClient | Prisma.TransactionClient;
type Tx = Prisma.TransactionClient;

const SEARCH_MS = 366 * 86_400_000;
const LIST_LIMIT = 200;
const REASON_MAX = 500;
const INTERRUPTED = "interrompido_pela_pausa";
const CANCELLED = "interrompido_pelo_cancelamento";

export class ScheduleServiceError extends Error {
  status: number;
  code: string;

  constructor(status: number, message: string, code: string) {
    super(message);
    this.name = "ScheduleServiceError";
    this.status = status;
    this.code = code;
  }
}

export type ScheduleAction = "pause" | "resume" | "cancel";

const STATUS_FILTERS = [
  "todas",
  "ativa",
  "pausada",
  "inativa",
  "concluida",
  "cancelada",
];
const TYPE_FILTERS = ["todos", "unica", "recorrente"];

function normalizeFilter(
  value: unknown,
  allowed: string[],
  fallback: string,
  code: string,
) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "string") throw invalidFilter(code);
  const normalized = value.trim().toLowerCase();
  if (!normalized) return fallback;
  if (!allowed.includes(normalized)) throw invalidFilter(code);
  return normalized;
}

function invalidFilter(code: string) {
  return new ScheduleServiceError(400, "Filtro inválido.", code);
}

function canManage(actor: AuthenticatedUser, ownerId: string) {
  return actor.profile === "administrador" || actor.id === ownerId;
}

/** Ações coerentes com o estado da agenda vigente (PB-027). */
export function availableActions(
  campaignStatus: string,
  agendaStatus: string | null,
): ScheduleAction[] {
  if (agendaStatus === "ativa" && campaignStatus === "ativa")
    return ["pause", "cancel"];
  if (agendaStatus === "pausada" && campaignStatus === "pausada")
    return ["resume", "cancel"];
  if (
    agendaStatus === "inativa" &&
    !["cancelada", "concluida"].includes(campaignStatus)
  )
    return ["cancel"];
  return [];
}

function calendarRule(a: CampanhaAgenda) {
  return {
    frequency: a.frequencia === "semanal" ? "weekly" : "monthly",
    weekday: a.diaSemana,
    localTime: a.horarioLocal,
    timeZone: a.fusoHorario,
    ordinal:
      a.ordinalMensal === null
        ? undefined
        : a.ordinalMensal === "ultima"
          ? "last"
          : Number(a.ordinalMensal),
  };
}

/**
 * Próxima execução estritamente futura ao retomar. As competências vencidas
 * durante a pausa são descartadas: nunca geram disparo acumulado.
 */
export function nextRunAfterResume(a: CampanhaAgenda, now: Date): Date {
  const nowMs = now.getTime();
  const end = a.fimVigencia?.getTime() ?? Infinity;
  if (a.tipoAgenda === "unico") {
    const at = a.agendadoPara?.getTime();
    if (at === undefined || at <= nowMs || at > end)
      throw new ScheduleServiceError(
        422,
        "O horário deste envio único já passou. Cancele ou programe uma nova revisão.",
        "SCHEDULE_EXPIRED",
      );
    return a.agendadoPara!;
  }
  const start = a.inicioVigencia?.getTime() ?? -Infinity;
  const futureStart = start > nowMs;
  const reference = futureStart ? start : nowMs;
  if (reference > end)
    throw new ScheduleServiceError(
      422,
      "A vigência desta recorrência terminou. Cancele ou programe uma nova revisão.",
      "NO_NEXT_RUN",
    );
  const result = nextOccurrence(calendarRule(a), reference, {
    boundary: futureStart ? "inclusive" : "exclusive",
    horizonMs: Math.min(end, reference + SEARCH_MS),
  });
  if (!result.ok)
    throw new ScheduleServiceError(
      422,
      "Calendário da recorrência inválido: " + result.code,
      "INVALID_CALENDAR",
    );
  if (!result.value)
    throw new ScheduleServiceError(
      422,
      "Não há próxima execução dentro da vigência. Cancele ou programe uma nova revisão.",
      "NO_NEXT_RUN",
    );
  return new Date(result.value.instantMs);
}

/** Painel central de envios únicos e recorrentes com a agenda mais recente. */
export async function listScheduledSends(
  db: Db,
  actor: AuthenticatedUser,
  filters: { status?: unknown; type?: unknown; q?: unknown } = {},
) {
  const status = normalizeFilter(
    filters.status,
    STATUS_FILTERS,
    "todas",
    "INVALID_STATUS",
  );
  const type = normalizeFilter(
    filters.type,
    TYPE_FILTERS,
    "todos",
    "INVALID_TYPE",
  );
  const q = typeof filters.q === "string" ? filters.q.trim() : "";

  const where: Prisma.CampanhaWhereInput = {};
  if (actor.profile !== "administrador") where.criadaPorId = actor.id;
  if (type !== "todos") where.tipo = type;
  if (q) where.assunto = { contains: q, mode: "insensitive" };
  if (status !== "todas") where.agendas = { some: { status } };

  const campaigns = await db.campanha.findMany({
    where,
    orderBy: [{ criadoEm: "desc" }, { id: "desc" }],
    take: LIST_LIMIT,
    include: {
      lista: { select: { id: true, nome: true } },
      criadaPor: { select: { nome: true } },
      agendas: {
        orderBy: [{ criadoEm: "desc" }, { id: "desc" }],
        take: 1,
        include: {
          versao: { select: { numeroVersao: true, totalDestinatarios: true } },
          ocorrencias: {
            orderBy: [{ agendadaPara: "desc" }, { id: "desc" }],
            take: 1,
            select: { status: true, agendadaPara: true, executadaEm: true },
          },
        },
      },
    },
  });

  return campaigns
    .map((c) => {
      const a = c.agendas[0] ?? null;
      // O filtro de situação vale para a agenda vigente, não para agendas antigas.
      if (status !== "todas" && a?.status !== status) return null;
      const last = a?.ocorrencias[0] ?? null;
      return {
        id: c.id,
        subject: c.assunto,
        type: c.tipo,
        campaignStatus: c.status,
        listId: c.lista?.id ?? null,
        listName: c.lista?.nome ?? null,
        createdByName: c.criadaPor.nome,
        createdAt: c.criadoEm.toISOString(),
        recipients: a?.versao.totalDestinatarios ?? c.totalElegiveis,
        schedule: a
          ? {
              agendaId: a.id,
              versionNumber: a.versao.numeroVersao,
              status: a.status,
              kind: a.tipoAgenda,
              frequency: a.frequencia,
              weekday: a.diaSemana,
              ordinal: a.ordinalMensal,
              localTime: a.horarioLocal,
              timeZone: a.fusoHorario,
              scheduledAt: a.agendadoPara?.toISOString() ?? null,
              startAt: a.inicioVigencia?.toISOString() ?? null,
              endAt: a.fimVigencia?.toISOString() ?? null,
              nextRunAt:
                a.status === "ativa"
                  ? (a.proximaExecucaoEm?.toISOString() ?? null)
                  : null,
              lastRunAt: a.ultimaExecucaoEm?.toISOString() ?? null,
              pausedAt: a.pausadaEm?.toISOString() ?? null,
              cancelledAt: a.canceladaEm?.toISOString() ?? null,
              cancelReason: a.motivoCancelamento,
              lastOccurrence: last
                ? {
                    status: last.status,
                    scheduledFor: last.agendadaPara.toISOString(),
                    executedAt: last.executadaEm?.toISOString() ?? null,
                  }
                : null,
            }
          : null,
        actions: canManage(actor, c.criadaPorId)
          ? availableActions(c.status, a?.status ?? null)
          : [],
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);
}

/**
 * Encerra a execução em andamento: envios ainda pendentes viram falha
 * auditável e a ocorrência é finalizada. O lock da campanha (mesma ordem do
 * worker da PB-031) garante que nenhum disparo esteja dentro da transação.
 */
async function closeOpenOccurrences(
  tx: Tx,
  agendaId: string,
  reason: string,
  now: Date = new Date(),
) {
  const open = await tx.campanhaOcorrencia.findMany({
    where: { agendaId, status: { in: ["agendada", "processando"] } },
    orderBy: [{ agendadaPara: "asc" }, { id: "asc" }],
  });
  let interruptedSends = 0;
  for (const o of open) {
    if (o.status === "agendada") {
      await tx.campanhaOcorrencia.update({
        where: { id: o.id },
        data: { status: "cancelada", leaseAte: null },
      });
      continue;
    }
    const pending = await tx.envio.findMany({
      where: { ocorrenciaId: o.id, estado: "pendente" },
      orderBy: { id: "asc" },
    });
    for (const e of pending) {
      await tx.envioTentativa.create({
        data: {
          envioId: e.id,
          numeroTentativa: e.totalTentativas + 1,
          resultado: "falha",
          codigoErro: reason,
          detalhe: reason,
        },
      });
      await tx.envio.update({
        where: { id: e.id },
        data: {
          estado: "falha",
          falhouEm: now,
          motivoFalha: reason,
          codigoErroProvedor: reason,
        },
      });
      interruptedSends++;
    }
    const failed = await tx.envio.count({
      where: { ocorrenciaId: o.id, estado: "falha" },
    });
    await tx.campanhaOcorrencia.update({
      where: { id: o.id },
      data: {
        status: failed ? "falhou" : "executada",
        executadaEm: now,
        leaseAte: null,
      },
    });
  }
  return interruptedSends;
}

function scheduleSnapshot(
  a: Pick<
    CampanhaAgenda,
    "status" | "proximaExecucaoEm" | "pausadaEm" | "canceladaEm"
  >,
  campaignStatus: string,
) {
  return {
    campaignStatus,
    status: a.status,
    nextRunAt: a.proximaExecucaoEm?.toISOString() ?? null,
    pausedAt: a.pausadaEm?.toISOString() ?? null,
    cancelledAt: a.canceladaEm?.toISOString() ?? null,
  };
}

/**
 * Pausa, retoma ou cancela a agenda vigente. Executar dentro da transação do
 * withIdempotency; erros devem escapar para provocar rollback.
 */
export async function changeSchedule(
  tx: Tx,
  actor: AuthenticatedUser,
  campaignId: unknown,
  input: Record<string, unknown>,
  correlationId: string = randomUUID(),
  now: Date = new Date(),
) {
  if (!isValidUuid(campaignId))
    throw new ScheduleServiceError(
      400,
      "Identificador de campanha inválido.",
      "INVALID_CAMPAIGN_ID",
    );
  const action = input?.action;
  if (action !== "pause" && action !== "resume" && action !== "cancel")
    throw new ScheduleServiceError(400, "Ação inválida.", "INVALID_ACTION");
  if (!isValidUuid(input.agendaId))
    throw new ScheduleServiceError(
      400,
      "Identificador de agenda inválido.",
      "INVALID_AGENDA_ID",
    );
  let reason: string | null = null;
  if (action === "cancel" && input.reason != null) {
    if (typeof input.reason !== "string" || input.reason.length > REASON_MAX)
      throw new ScheduleServiceError(
        400,
        "Motivo do cancelamento inválido.",
        "INVALID_REASON",
      );
    reason = input.reason.trim() || null;
  }

  // Mesma ordem de locks do ciclo de vida (PB-030) e do worker (PB-031).
  const locked = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM campanhas WHERE id=${campaignId}::uuid FOR UPDATE`;
  if (!locked.length)
    throw new ScheduleServiceError(
      404,
      "Campanha não encontrada.",
      "CAMPAIGN_NOT_FOUND",
    );
  const c = await tx.campanha.findUniqueOrThrow({ where: { id: campaignId } });
  if (!canManage(actor, c.criadaPorId))
    throw new ScheduleServiceError(403, "Acesso negado.", "FORBIDDEN");
  const a = await tx.campanhaAgenda.findFirst({
    where: { campanhaId: c.id },
    orderBy: [{ criadoEm: "desc" }, { id: "desc" }],
    include: { versao: true },
  });
  if (!a || a.id !== input.agendaId)
    throw new ScheduleServiceError(
      409,
      "A agenda foi alterada. Atualize o painel.",
      "STALE_SCHEDULE",
    );
  await tx.$queryRaw`SELECT id FROM campanha_agendas WHERE id=${a.id}::uuid FOR UPDATE`;
  if (!availableActions(c.status, a.status).includes(action))
    throw new ScheduleServiceError(
      409,
      "Esta ação não está disponível na situação atual do envio.",
      "INVALID_TRANSITION",
    );

  const before = scheduleSnapshot(a, c.status);
  let interruptedSends = 0;
  let campaignStatus: string;
  let agenda: CampanhaAgenda;

  if (action === "pause") {
    // A coleta (PB-031) exige campanha e agenda ativas: a pausa vale na hora.
    interruptedSends = await closeOpenOccurrences(tx, a.id, INTERRUPTED, now);
    campaignStatus = "pausada";
    agenda = await tx.campanhaAgenda.update({
      where: { id: a.id },
      data: { status: "pausada", pausadaEm: now, proximaExecucaoEm: null },
    });
  } else if (action === "resume") {
    if (a.versao.status !== "ativa" || !a.versao.congeladaEm)
      throw new ScheduleServiceError(
        409,
        "A versão desta agenda não está mais vigente.",
        "INVALID_TRANSITION",
      );
    const next = nextRunAfterResume(a, now);
    await closeOpenOccurrences(tx, a.id, INTERRUPTED, now);
    campaignStatus = "ativa";
    agenda = await tx.campanhaAgenda.update({
      where: { id: a.id },
      data: { status: "ativa", pausadaEm: null, proximaExecucaoEm: next },
    });
  } else {
    interruptedSends = await closeOpenOccurrences(tx, a.id, CANCELLED, now);
    campaignStatus = "cancelada";
    agenda = await tx.campanhaAgenda.update({
      where: { id: a.id },
      data: {
        status: "cancelada",
        canceladaEm: now,
        pausadaEm: null,
        proximaExecucaoEm: null,
        motivoCancelamento: reason ?? "Cancelada pelo painel de envios",
      },
    });
    if (!["substituida", "cancelada"].includes(a.versao.status))
      await tx.campanhaVersao.update({
        where: { id: a.versaoId },
        data: { status: "cancelada" },
      });
  }

  await tx.campanha.update({
    where: { id: c.id },
    data: { status: campaignStatus, atualizadoEm: now },
  });

  const after = scheduleSnapshot(agenda, campaignStatus);
  await recordAuditEvent(
    {
      actorType: "usuario",
      actorId: actor.id,
      action:
        action === "pause"
          ? "agenda.pausada"
          : action === "resume"
            ? "agenda.retomada"
            : "agenda.cancelada",
      entityType: "campanha_agenda",
      entityId: a.id,
      reason:
        action === "cancel"
          ? (agenda.motivoCancelamento ?? undefined)
          : undefined,
      correlationId,
      before,
      after: { ...after, campaignId: c.id, interruptedSends },
    },
    tx,
  );

  return {
    campaignId: c.id,
    agendaId: a.id,
    campaignStatus,
    status: agenda.status,
    nextRunAt: agenda.proximaExecucaoEm?.toISOString() ?? null,
    pausedAt: agenda.pausadaEm?.toISOString() ?? null,
    cancelledAt: agenda.canceladaEm?.toISOString() ?? null,
    interruptedSends,
    actions: availableActions(campaignStatus, agenda.status),
  };
}
