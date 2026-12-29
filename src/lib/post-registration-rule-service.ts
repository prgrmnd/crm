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

// Política temporária do Gate 1. O índice parcial permite no máximo uma ativa.
export function transitionBlock(rule: PolicyInput, hasActive: boolean) {
  if (rule.ativa)
    return "A última regra ativa da combinação não pode ser pausada.";
  const required = fixed(rule.origem);
  if (required && required !== rule.classificacao)
    return "Classificação incompatível com a origem.";
  if (hasActive) return duplicate;
  if (rule.tarefaPrazoDias === 0)
    return "Ativação com prazo zero pendente de homologação.";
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

export async function setRuleStatus(
  tx: Db,
  user: AuthenticatedUser,
  id: string,
  active: boolean,
  expectedVersion: number,
  correlationId: string,
) {
  if (!canManage(user)) throw new RuleError(403, "Acesso negado.");
  const [locked] = await tx.$queryRaw<
    { origem_id: string }[]
  >`SELECT origem_id FROM regras_pos_cadastro WHERE id=${id}::uuid FOR UPDATE`;
  if (!locked) throw new RuleError(404, "Regra não encontrada.");
  // Impede mudança da classificação fixa até o commit sem serializar leitores.
  await tx.$queryRaw`SELECT id FROM origens WHERE id=${locked.origem_id}::uuid FOR SHARE`;
  const current = await tx.postCadastroRegra.findUnique({
    where: { id },
    select: policyFields,
  });
  if (!current) throw new RuleError(404, "Regra não encontrada.");
  if (current.versao !== expectedVersion)
    throw new RuleError(409, "Versão desatualizada. Recarregue as regras.");
  const rule = { id, active, version: current.versao };
  if (current.ativa === active) return { rule, changed: false };
  const existing = await tx.postCadastroRegra.findFirst({
    where: {
      origemId: current.origemId,
      classificacao: current.classificacao,
      ativa: true,
    },
    select: { id: true },
  });
  const block = transitionBlock(current, !!existing);
  if (block) throw new RuleError(409, block);
  try {
    await tx.postCadastroRegra.update({
      where: { id },
      data: { ativa: active, atualizadoEm: new Date() },
      select: { id: true },
    });
  } catch (error) {
    if (isActiveConflict(error)) throw new RuleError(409, duplicate);
    throw error;
  }
  await recordAuditEvent(
    {
      actorType: "usuario",
      actorId: user.id,
      action: active
        ? "regra_pos_cadastro.ativada"
        : "regra_pos_cadastro.pausada",
      entityType: "regra_pos_cadastro",
      entityId: id,
      correlationId,
      before: { active: current.ativa, version: current.versao },
      after: { active, version: current.versao },
    },
    tx,
  );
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
