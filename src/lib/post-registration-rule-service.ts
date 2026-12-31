import type { Prisma } from "@/generated/prisma/client.ts";
import { recordAuditEvent } from "@/lib/audit-service.ts";
import type { AuthenticatedUser } from "@/lib/auth-service.ts";

type Db = Prisma.TransactionClient;
type PolicyInput = {
  ativa: boolean;
  classificacao: string;
  tarefaPrazoDias: number | null;
  origem: { classificacaoFixa: string | null; codigo: string };
};

export class RuleError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function canManage(user: AuthenticatedUser) {
  return user.profile === "administrador";
}

function fixed(origin: PolicyInput["origem"]) {
  return ["site", "instagram"].includes(origin.codigo)
    ? "inbound"
    : origin.classificacaoFixa;
}

const duplicate = "Já existe uma regra ativa para esta origem e classificação.";

// O índice parcial permite no máximo uma regra ativa por origem e classificação.
export function transitionBlock(rule: PolicyInput, hasActive: boolean) {
  if (rule.ativa) return null;
  const required = fixed(rule.origem);
  if (required && required !== rule.classificacao)
    return "Classificação incompatível com a origem.";
  if (hasActive) return duplicate;
  if (rule.tarefaPrazoDias === 0)
    return "Ativação exige prazo de tarefa positivo.";
  return null;
}

const policyFields = {
  ativa: true,
  classificacao: true,
  tarefaPrazoDias: true,
  origemId: true,
  versao: true,
  origem: { select: { codigo: true, nome: true, classificacaoFixa: true } },
} as const;

export async function listRules(
  db: Db,
  user: AuthenticatedUser,
  originId?: string,
  classification?: string,
) {
  const rows = await db.postCadastroRegra.findMany({
    where: { origemId: originId, classificacao: classification },
    select: {
      ...policyFields,
      id: true,
      nome: true,
      etapaInicial: { select: { nome: true } },
      lista: { select: { nome: true } },
    },
    orderBy: [
      { origemId: "asc" },
      { classificacao: "asc" },
      { ativa: "desc" },
      { nome: "asc" },
      { id: "asc" },
    ],
  });
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    const key = row.origemId + ":" + row.classificacao;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return Array.from(groups.values(), (rows) => {
    const first = rows[0];
    const hasActive = rows.some((row) => row.ativa);
    return {
      originId: first.origemId,
      originName: first.origem.nome,
      classification: first.classificacao,
      fixedClassification: fixed(first.origem),
      rules: rows.map((row) => ({
        id: row.id,
        name: row.nome,
        active: row.ativa,
        version: row.versao,
        canToggle: canManage(user) && !transitionBlock(row, hasActive),
        summary: {
          stage: row.etapaInicial?.nome ?? null,
          list: row.lista?.nome ?? null,
          days: row.tarefaPrazoDias,
        },
      })),
    };
  });
}

export type Replacement = { id: string; expectedVersion: number };
export async function setRuleStatus(
  tx: Db,
  user: AuthenticatedUser,
  id: string,
  active: boolean,
  expectedVersion: number,
  correlationId: string,
  replaceActive?: Replacement,
) {
  if (!canManage(user)) throw new RuleError(403, "Acesso negado.");
  if (replaceActive && (!active || replaceActive.id === id))
    throw new RuleError(400, "Substituição inválida.");
  const ids = [id, ...(replaceActive ? [replaceActive.id] : [])].sort();
  for (const lockedId of ids)
    await tx.$queryRaw`SELECT id FROM regras_pos_cadastro WHERE id=${lockedId}::uuid FOR UPDATE`;
  let current = await tx.postCadastroRegra.findUnique({
    where: { id },
    select: policyFields,
  });
  if (!current) throw new RuleError(404, "Regra não encontrada.");
  await tx.$queryRaw`SELECT id FROM origens WHERE id=${current.origemId}::uuid FOR SHARE`;
  current = await tx.postCadastroRegra.findUnique({
    where: { id },
    select: policyFields,
  });
  if (!current) throw new RuleError(404, "Regra não encontrada.");

  if (current.versao !== expectedVersion)
    throw new RuleError(409, "Versão desatualizada. Recarregue as regras.");
  let previous: null | typeof current = null;
  if (replaceActive) {
    previous = await tx.postCadastroRegra.findUnique({
      where: { id: replaceActive.id },
      select: policyFields,
    });
    if (
      !previous ||
      previous.origemId !== current.origemId ||
      previous.classificacao !== current.classificacao
    )
      throw new RuleError(
        409,
        "A regra substituída deve pertencer à mesma combinação.",
      );
    if (previous.versao !== replaceActive.expectedVersion)
      throw new RuleError(409, "Versão da regra vigente desatualizada.");
  }
  const rule = { id, active, version: current.versao };
  if (current.ativa === active) return { rule, changed: false };
  if (active) {
    const existing = await tx.postCadastroRegra.findFirst({
      where: {
        origemId: current.origemId,
        classificacao: current.classificacao,
        ativa: true,
      },
      select: { id: true },
    });
    const block = transitionBlock(
      current,
      !!existing && existing.id !== replaceActive?.id,
    );
    if (block) throw new RuleError(409, block);
    if (previous && !previous.ativa)
      throw new RuleError(
        409,
        "A regra vigente não está mais ativa. Atualize a consulta.",
      );
  }
  const write = async (
    ruleId: string,
    before: boolean,
    next: boolean,
    version: number,
  ) => {
    await tx.postCadastroRegra.update({
      where: { id: ruleId },
      data: { ativa: next, atualizadoEm: new Date() },
      select: { id: true },
    });
    await recordAuditEvent(
      {
        actorType: "usuario",
        actorId: user.id,
        action: next
          ? "regra_pos_cadastro.ativada"
          : "regra_pos_cadastro.pausada",
        entityType: "regra_pos_cadastro",
        entityId: ruleId,
        correlationId,
        before: { active: before, version },
        after: { active: next, version },
      },
      tx,
    );
  };
  try {
    if (previous) await write(replaceActive!.id, true, false, previous.versao);
    await write(id, current.ativa, active, current.versao);
  } catch (error) {
    if (isActiveConflict(error)) throw new RuleError(409, duplicate);
    throw error;
  }
  return { rule, changed: true };
}

export function isActiveConflict(error: unknown) {
  const index = "regras_pos_cadastro_ativa_unica";
  const e = error as {
    code?: string;
    constraint?: string;
    meta?: {
      driverAdapterError?: {
        cause?: { originalCode?: string; constraint?: { index?: string } };
      };
    };
  } | null;
  if (e?.code === "23505") return e.constraint === index;
  const cause = e?.meta?.driverAdapterError?.cause;
  return (
    e?.code === "P2002" &&
    cause?.originalCode === "23505" &&
    cause.constraint?.index === index
  );
}
