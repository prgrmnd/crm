import { randomUUID } from "node:crypto";
import type {
  Prisma,
  PrismaClient,
  RegraAutomacao,
} from "@/generated/prisma/client.ts";
import type { AuthenticatedUser } from "./auth-service.ts";
import { recordAuditEvent } from "./audit-service.ts";
import { STRICT_UUID_REGEX } from "./contact-service.ts";

type Db = PrismaClient | Prisma.TransactionClient;
type Tx = Prisma.TransactionClient;

// PB-034: catálogo de regras de automação de e-mail por evento de domínio.
export const AUTOMATION_EVENTS = {
  cadastro: "Cadastro",
  entrada_etapa: "Entrada em Etapa",
  contribuicao: "Contribuição",
} as const;
export type AutomationEvent = keyof typeof AUTOMATION_EVENTS;
export const AUTOMATION_RULE_STATUSES = ["rascunho", "ativa", "pausada"];
export const EXECUTION_STATUSES = [
  "agendada",
  "processando",
  "enviada",
  "bloqueada",
  "cancelada",
  "falha",
] as const;

const MAX_DELAY_MINUTES = 525_600;
const RECENT_EXECUTIONS = 20;
const EDIT_CANCEL_REASON = "regra_editada";
const PAUSE_CANCEL_REASON = "regra_pausada";

export class AutomationRuleError extends Error {
  status: number;
  code: string;
  details?: unknown;

  constructor(
    status: number,
    message: string,
    code: string,
    details?: unknown,
  ) {
    super(message);
    this.name = "AutomationRuleError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const invalid = (message: string, code = "INVALID_RULE") =>
  new AutomationRuleError(400, message, code);

/** UUID estrito (versão e variante), como nas demais rotas homologadas. */
export function isStrictUuid(value: unknown): value is string {
  return typeof value === "string" && STRICT_UUID_REGEX.test(value);
}

function isEvent(value: unknown): value is AutomationEvent {
  return typeof value === "string" && Object.hasOwn(AUTOMATION_EVENTS, value);
}

function normalizeFilter(value: unknown, allowed: string[], code: string) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw invalid("Filtro inválido.", code);
  const normalized = value.trim().toLowerCase();
  if (normalized && !allowed.includes(normalized))
    throw invalid("Filtro inválido.", code);
  return normalized;
}

function text(value: unknown, label: string, max: number) {
  if (typeof value !== "string" || !value.trim())
    throw invalid(`Informe ${label}.`);
  if (value.trim().length > max)
    throw invalid(
      `${label[0].toUpperCase() + label.slice(1)} excede ${max} caracteres.`,
    );
  return value.trim();
}

function optionalUuid(value: unknown, code: string) {
  if (value === undefined || value === null || value === "") return null;
  if (!isStrictUuid(value)) throw invalid("Identificador inválido.", code);
  return value;
}

export type AutomationRuleInput = {
  name: string;
  event: AutomationEvent;
  originId: string | null;
  classification: "inbound" | "outbound" | null;
  stageId: string | null;
  delayMinutes: number;
  subject: string;
  body: string;
};

/** Valida e normaliza os campos de gatilho, filtros, atraso e mensagem. */
export async function validateAutomationRuleInput(
  db: Db,
  raw: Record<string, unknown>,
): Promise<AutomationRuleInput> {
  const name = text(raw.name, "o nome da regra", 180);
  if (!isEvent(raw.event))
    throw invalid(
      "Selecione o evento disparador: Cadastro, Entrada em Etapa ou Contribuição.",
      "INVALID_EVENT",
    );
  const event = raw.event;
  const originId = optionalUuid(raw.originId, "INVALID_ORIGIN");
  let classification: AutomationRuleInput["classification"] = null;
  if (
    raw.classification !== undefined &&
    raw.classification !== null &&
    raw.classification !== ""
  ) {
    if (raw.classification !== "inbound" && raw.classification !== "outbound")
      throw invalid("Classificação inválida.", "INVALID_CLASSIFICATION");
    classification = raw.classification;
  }
  const stageId = optionalUuid(raw.stageId, "INVALID_STAGE");
  if (stageId && event !== "entrada_etapa")
    throw invalid(
      "O filtro de etapa só se aplica ao evento Entrada em Etapa.",
      "INVALID_STAGE",
    );
  const delayMinutes = raw.delayMinutes ?? 0;
  if (
    typeof delayMinutes !== "number" ||
    !Number.isInteger(delayMinutes) ||
    delayMinutes < 0 ||
    delayMinutes > MAX_DELAY_MINUTES
  )
    throw invalid(
      "Defina o atraso em minutos inteiros entre zero e um ano.",
      "INVALID_DELAY",
    );
  if (typeof raw.body === "string" && raw.body.length > 20_000)
    throw invalid("A mensagem excede 20000 caracteres.");
  const subject = text(raw.subject, "o assunto", 180);
  const body = text(raw.body, "a mensagem", 20_000);

  if (originId) {
    const origin = await db.origem.findUnique({ where: { id: originId } });
    if (!origin || !origin.ativo)
      throw invalid("Origem não encontrada.", "INVALID_ORIGIN");
    if (origin.classificacaoFixa) {
      if (classification && classification !== origin.classificacaoFixa)
        throw invalid(
          `A origem ${origin.nome} aceita somente a classificação ${origin.classificacaoFixa}.`,
          "INVALID_CLASSIFICATION",
        );
    }
  }
  if (
    stageId &&
    !(await db.etapaCaptacao.findUnique({ where: { id: stageId } }))
  )
    throw invalid("Etapa não encontrada.", "INVALID_STAGE");

  return {
    name,
    event,
    originId,
    classification,
    stageId,
    delayMinutes,
    subject,
    body,
  };
}

type RuleWithRelations = RegraAutomacao & {
  origem: { id: string; nome: string; classificacaoFixa: string | null } | null;
  etapaCaptacao: { id: string; nome: string; ordem: number } | null;
  criadoPor: { nome: string } | null;
  atualizadoPor: { nome: string } | null;
};

const ruleInclude = {
  origem: { select: { id: true, nome: true, classificacaoFixa: true } },
  etapaCaptacao: { select: { id: true, nome: true, ordem: true } },
  criadoPor: { select: { nome: true } },
  atualizadoPor: { select: { nome: true } },
} as const;

type ExecutionSummary = {
  total: number;
  byStatus: Record<string, number>;
  lastExecutionAt: string | null;
};

function emptySummary(): ExecutionSummary {
  return {
    total: 0,
    byStatus: Object.fromEntries(EXECUTION_STATUSES.map((s) => [s, 0])),
    lastExecutionAt: null,
  };
}

function toRuleDto(rule: RuleWithRelations, summary = emptySummary()) {
  return {
    id: rule.id,
    name: rule.nome,
    event: rule.tipoEvento,
    eventLabel:
      AUTOMATION_EVENTS[rule.tipoEvento as AutomationEvent] ?? rule.tipoEvento,
    originId: rule.origemId,
    originName: rule.origem?.nome ?? null,
    originFixedClassification: rule.origem?.classificacaoFixa ?? null,
    classification: rule.classificacao,
    stageId: rule.etapaCaptacaoId,
    stageName: rule.etapaCaptacao?.nome ?? null,
    delayMinutes: rule.atrasoMinutos,
    subject: rule.assunto,
    body: rule.corpo,
    status: rule.status,
    version: rule.versao,
    activatedAt: rule.ativadaEm?.toISOString() ?? null,
    pausedAt: rule.pausadaEm?.toISOString() ?? null,
    createdAt: rule.criadoEm.toISOString(),
    updatedAt: rule.atualizadoEm.toISOString(),
    createdByName: rule.criadoPor?.nome ?? null,
    updatedByName: rule.atualizadoPor?.nome ?? rule.criadoPor?.nome ?? null,
    executions: summary,
  };
}

async function summaries(db: Db, ruleIds: string[]) {
  const map = new Map<string, ExecutionSummary>();
  if (!ruleIds.length) return map;
  const grouped = await db.automacaoExecucao.groupBy({
    by: ["regraId", "status"],
    where: { regraId: { in: ruleIds } },
    _count: { _all: true },
    _max: { criadoEm: true },
  });
  for (const row of grouped) {
    const summary = map.get(row.regraId) ?? emptySummary();
    summary.byStatus[row.status] = row._count._all;
    summary.total += row._count._all;
    const last = row._max.criadoEm?.toISOString() ?? null;
    if (last && (!summary.lastExecutionAt || last > summary.lastExecutionAt))
      summary.lastExecutionAt = last;
    map.set(row.regraId, summary);
  }
  return map;
}

/** Catálogo filtrável por evento, situação e busca por nome/assunto. */
export async function listAutomationRules(
  db: Db,
  filters: { event?: unknown; status?: unknown; q?: unknown } = {},
) {
  const event = normalizeFilter(
    filters.event,
    Object.keys(AUTOMATION_EVENTS),
    "INVALID_EVENT",
  );
  const status = normalizeFilter(
    filters.status,
    AUTOMATION_RULE_STATUSES,
    "INVALID_STATUS",
  );
  const q = typeof filters.q === "string" ? filters.q.trim() : "";
  const where: Prisma.RegraAutomacaoWhereInput = {};
  if (event) where.tipoEvento = event;
  if (status) where.status = status;
  if (q)
    where.OR = [
      { nome: { contains: q, mode: "insensitive" } },
      { assunto: { contains: q, mode: "insensitive" } },
    ];
  const rules = await db.regraAutomacao.findMany({
    where,
    include: ruleInclude,
    orderBy: [{ tipoEvento: "asc" }, { nome: "asc" }, { id: "asc" }],
    take: 500,
  });
  const byRule = await summaries(
    db,
    rules.map((r) => r.id),
  );
  return rules.map((r) => toRuleDto(r, byRule.get(r.id)));
}

function assertRuleId(id: unknown): asserts id is string {
  if (!isStrictUuid(id))
    throw invalid("Identificador de regra inválido.", "INVALID_RULE_ID");
}

/** Detalhe da regra com o histórico resumido das execuções mais recentes. */
export async function getAutomationRule(db: Db, id: unknown) {
  assertRuleId(id);
  const rule = await db.regraAutomacao.findUnique({
    where: { id },
    include: ruleInclude,
  });
  if (!rule)
    throw new AutomationRuleError(
      404,
      "Regra não encontrada.",
      "RULE_NOT_FOUND",
    );
  const [byRule, recent] = await Promise.all([
    summaries(db, [id]),
    db.automacaoExecucao.findMany({
      where: { regraId: id },
      orderBy: [{ criadoEm: "desc" }, { id: "desc" }],
      take: RECENT_EXECUTIONS,
      include: { contato: { select: { id: true, nome: true } } },
    }),
  ]);
  return {
    rule: toRuleDto(rule, byRule.get(id)),
    recentExecutions: recent.map((e) => ({
      id: e.id,
      contactId: e.contato.id,
      contactName: e.contato.nome,
      ruleVersion: e.versaoRegra,
      status: e.status,
      reason: e.motivoStatus,
      scheduledFor: e.agendadoPara.toISOString(),
      executedAt: e.executadaEm?.toISOString() ?? null,
      createdAt: e.criadoEm.toISOString(),
    })),
  };
}

function snapshot(r: RegraAutomacao) {
  return {
    name: r.nome,
    event: r.tipoEvento,
    originId: r.origemId,
    classification: r.classificacao,
    stageId: r.etapaCaptacaoId,
    delayMinutes: r.atrasoMinutos,
    subject: r.assunto,
    status: r.status,
    version: r.versao,
  };
}

function data(input: AutomationRuleInput) {
  return {
    nome: input.name,
    tipoEvento: input.event,
    origemId: input.originId,
    classificacao: input.classification,
    etapaCaptacaoId: input.stageId,
    atrasoMinutos: input.delayMinutes,
    assunto: input.subject,
    corpo: input.body,
  };
}

/** Cria a regra sempre em rascunho: a ativação é explícita (PB-036). */
export async function createAutomationRule(
  tx: Tx,
  actor: AuthenticatedUser,
  raw: Record<string, unknown>,
  correlationId: string = randomUUID(),
) {
  const input = await validateAutomationRuleInput(tx, raw);
  const created = await tx.regraAutomacao.create({
    data: {
      ...data(input),
      status: "rascunho",
      criadoPorId: actor.id,
      atualizadoPorId: actor.id,
    },
  });
  await recordAuditEvent(
    {
      actorType: "usuario",
      actorId: actor.id,
      action: "automacao.regra_criada",
      entityType: "regra_automacao",
      entityId: created.id,
      correlationId,
      before: null,
      after: snapshot(created),
    },
    tx,
  );
  return (await getAutomationRule(tx, created.id)).rule;
}

async function lockRule(tx: Tx, id: string) {
  const rows = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM regras_automacao WHERE id=${id}::uuid FOR UPDATE`;
  if (!rows.length)
    throw new AutomationRuleError(
      404,
      "Regra não encontrada.",
      "RULE_NOT_FOUND",
    );
  return tx.regraAutomacao.findUniqueOrThrow({ where: { id } });
}

/**
 * Edita gatilho, filtros, atraso e mensagem com controle de versão otimista.
 * Uma regra ativa editada volta a rascunho e exige nova ativação explícita;
 * execuções ainda agendadas da versão anterior são canceladas.
 */
export async function updateAutomationRule(
  tx: Tx,
  actor: AuthenticatedUser,
  id: unknown,
  raw: Record<string, unknown>,
  correlationId: string = randomUUID(),
) {
  assertRuleId(id);
  if (!Number.isInteger(raw.expectedVersion))
    throw invalid(
      "Informe a versão da regra (expectedVersion).",
      "INVALID_VERSION",
    );
  const current = await lockRule(tx, id);
  if (current.versao !== raw.expectedVersion)
    throw new AutomationRuleError(
      409,
      "A regra foi alterada por outra pessoa. Atualize e tente novamente.",
      "VERSION_CONFLICT",
    );
  const input = await validateAutomationRuleInput(tx, raw);
  const wasActive = current.status === "ativa";
  const cancelled = await tx.automacaoExecucao.updateMany({
    where: { regraId: id, status: "agendada" },
    data: {
      status: "cancelada",
      canceladaEm: new Date(),
      motivoStatus: EDIT_CANCEL_REASON,
    },
  });
  const updated = await tx.regraAutomacao.update({
    where: { id },
    data: {
      ...data(input),
      versao: current.versao + 1,
      atualizadoPorId: actor.id,
      ...(wasActive
        ? {
            status: "rascunho",
            ativadaEm: null,
            pausadaEm: null,
            ativadaPorId: null,
          }
        : {}),
    },
  });
  await recordAuditEvent(
    {
      actorType: "usuario",
      actorId: actor.id,
      action: "automacao.regra_atualizada",
      entityType: "regra_automacao",
      entityId: id,
      correlationId,
      before: snapshot(current),
      after: { ...snapshot(updated), cancelledExecutions: cancelled.count },
    },
    tx,
  );
  return {
    rule: (await getAutomationRule(tx, id)).rule,
    cancelledExecutions: cancelled.count,
    returnedToDraft: wasActive,
  };
}

/** Exclui somente regras em rascunho que nunca geraram execução. */
export async function deleteAutomationRule(
  tx: Tx,
  actor: AuthenticatedUser,
  id: unknown,
  correlationId: string = randomUUID(),
) {
  assertRuleId(id);
  const current = await lockRule(tx, id);
  if (current.status !== "rascunho")
    throw new AutomationRuleError(
      409,
      "Somente regras em rascunho podem ser excluídas. Pause a regra para interromper os envios.",
      "RULE_NOT_DRAFT",
    );
  if (await tx.automacaoExecucao.count({ where: { regraId: id } }))
    throw new AutomationRuleError(
      409,
      "A regra já possui execuções registradas e é mantida para o histórico.",
      "RULE_HAS_EXECUTIONS",
    );
  await tx.regraAutomacao.delete({ where: { id } });
  await recordAuditEvent(
    {
      actorType: "usuario",
      actorId: actor.id,
      action: "automacao.regra_excluida",
      entityType: "regra_automacao",
      entityId: id,
      correlationId,
      before: snapshot(current),
      after: null,
    },
    tx,
  );
  return { id };
}

/**
 * Ativa (de forma estritamente não retroativa) ou pausa uma regra de automação
 * com controle de versão otimista (`expectedVersion`) (PB-036).
 * - Ativar (`rascunho`/`pausada` → `ativa`): grava `ativada_em = clock_timestamp()`
 *   no PostgreSQL para impedir qualquer disparo retroativo em eventos anteriores.
 * - Pausar (`ativa` → `pausada`): grava `pausada_em` e cancela execuções ainda
 *   `agendada` desta regra preservando estados terminais.
 */
export async function setAutomationRuleStatus(
  tx: Tx,
  actor: AuthenticatedUser,
  id: unknown,
  raw: Record<string, unknown>,
  correlationId: string = randomUUID(),
) {
  assertRuleId(id);
  const targetStatus =
    raw.status === "ativa" || raw.status === "pausada" ? raw.status : null;
  if (!targetStatus)
    throw invalid(
      "Informe o status desejado: ativa ou pausada.",
      "INVALID_STATUS",
    );
  if (
    typeof raw.expectedVersion !== "number" ||
    !Number.isInteger(raw.expectedVersion) ||
    raw.expectedVersion < 1
  )
    throw invalid(
      "Informe a versão da regra (expectedVersion).",
      "INVALID_VERSION",
    );

  const current = await lockRule(tx, id);
  if (current.versao !== raw.expectedVersion)
    throw new AutomationRuleError(
      409,
      "A regra foi alterada por outra pessoa. Atualize e tente novamente.",
      "VERSION_CONFLICT",
    );

  if (targetStatus === "ativa" && current.status === "ativa")
    throw new AutomationRuleError(
      409,
      "A regra já está ativa.",
      "INVALID_STATUS_TRANSITION",
    );
  if (targetStatus === "pausada" && current.status !== "ativa")
    throw new AutomationRuleError(
      409,
      current.status === "pausada"
        ? "A regra já está pausada."
        : "Somente regras ativas podem ser pausadas.",
      "INVALID_STATUS_TRANSITION",
    );

  const [{ agora }] = await tx.$queryRaw<{ agora: Date }[]>`
    SELECT clock_timestamp() AS agora
  `;

  if (targetStatus === "ativa") {
    await validateAutomationRuleInput(tx, {
      name: current.nome,
      event: current.tipoEvento,
      originId: current.origemId,
      classification: current.classificacao,
      stageId: current.etapaCaptacaoId,
      delayMinutes: current.atrasoMinutos,
      subject: current.assunto,
      body: current.corpo,
    });

    const updated = await tx.regraAutomacao.update({
      where: { id },
      data: {
        status: "ativa",
        ativadaEm: agora,
        pausadaEm: null,
        ativadaPorId: actor.id,
        atualizadoPorId: actor.id,
        versao: current.versao + 1,
      },
    });

    await recordAuditEvent(
      {
        actorType: "usuario",
        actorId: actor.id,
        action: "automacao.regra_ativada",
        entityType: "regra_automacao",
        entityId: id,
        correlationId,
        before: snapshot(current),
        after: {
          ...snapshot(updated),
          activatedAt: agora.toISOString(),
          nonRetroactive: true,
        },
      },
      tx,
    );

    return {
      rule: (await getAutomationRule(tx, id)).rule,
      cancelledExecutions: 0,
      activatedAt: agora.toISOString(),
    };
  }

  const cancelled = await tx.automacaoExecucao.updateMany({
    where: { regraId: id, status: "agendada" },
    data: {
      status: "cancelada",
      canceladaEm: agora,
      motivoStatus: PAUSE_CANCEL_REASON,
    },
  });

  const updated = await tx.regraAutomacao.update({
    where: { id },
    data: {
      status: "pausada",
      pausadaEm: agora,
      atualizadoPorId: actor.id,
      versao: current.versao + 1,
    },
  });

  await recordAuditEvent(
    {
      actorType: "usuario",
      actorId: actor.id,
      action: "automacao.regra_pausada",
      entityType: "regra_automacao",
      entityId: id,
      correlationId,
      before: snapshot(current),
      after: {
        ...snapshot(updated),
        pausedAt: agora.toISOString(),
        cancelledExecutions: cancelled.count,
      },
    },
    tx,
  );

  return {
    rule: (await getAutomationRule(tx, id)).rule,
    cancelledExecutions: cancelled.count,
    pausedAt: agora.toISOString(),
  };
}

/** Opções do formulário: origens ativas e etapas do funil de captação. */
export async function automationRuleOptions(db: Db) {
  const [origins, stages] = await Promise.all([
    db.origem.findMany({
      where: { ativo: true },
      orderBy: [{ nome: "asc" }, { id: "asc" }],
      select: { id: true, nome: true, classificacaoFixa: true },
    }),
    db.etapaCaptacao.findMany({
      orderBy: [{ ordem: "asc" }, { id: "asc" }],
      select: { id: true, nome: true, ordem: true },
    }),
  ]);
  return {
    events: Object.entries(AUTOMATION_EVENTS).map(([id, label]) => ({
      id,
      label,
    })),
    origins: origins.map((o) => ({
      id: o.id,
      name: o.nome,
      fixedClassification: o.classificacaoFixa,
    })),
    stages: stages.map((s) => ({ id: s.id, name: s.nome, order: s.ordem })),
  };
}
