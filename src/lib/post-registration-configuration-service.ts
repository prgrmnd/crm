import type { Prisma } from "@/generated/prisma/client.ts";
import type { AuthenticatedUser } from "@/lib/auth-service.ts";
import { recordAuditEvent } from "@/lib/audit-service.ts";
import { STRICT_UUID_REGEX } from "@/lib/contact-service.ts";

type Db = Prisma.TransactionClient;
export class ConfigurationError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
// Política provisória da #98. Não inferir permissão a partir da autoria.
export function requireConfigurationAdmin(actor: AuthenticatedUser) {
  if (actor.profile !== "administrador")
    throw new ConfigurationError(403, "Acesso restrito a administradores.");
}
function invalid(message: string): never {
  throw new ConfigurationError(400, message);
}
function uuid(value: unknown, label: string): string {
  if (typeof value !== "string" || !STRICT_UUID_REGEX.test(value))
    return invalid(label + " inválido.");
  return value.toLowerCase();
}
function optionalId(value: unknown, label: string) {
  return value === null || value === undefined ? null : uuid(value, label);
}
export function parseConfiguration(
  body: Record<string, unknown>,
  editing: boolean,
) {
  const fields = [
    "name",
    "originId",
    "classification",
    "stageId",
    "ownerId",
    "listId",
    "task",
    ...(editing ? ["expectedVersion"] : []),
  ];
  if (Object.keys(body).some((k) => !fields.includes(k)))
    invalid("Campo não permitido.");
  if (
    typeof body.name !== "string" ||
    !body.name.trim() ||
    body.name.trim().length > 180
  )
    invalid("Informe nome de até 180 caracteres.");
  if (
    !["inbound", "outbound"].includes(String(body.classification)) ||
    typeof body.classification !== "string"
  )
    invalid("Classificação inválida.");
  let taskText: string | null = null,
    days: number | null = null;
  if (body.task !== null && body.task !== undefined) {
    const task = body.task;
    if (typeof task !== "object" || Array.isArray(task))
      invalid("Tarefa inválida.");
    const t = task as Record<string, unknown>;
    if (
      Object.keys(t).some((k) => !["text", "days"].includes(k)) ||
      typeof t.text !== "string" ||
      !t.text.trim() ||
      t.text.trim().length > 1000
    )
      invalid("Informe texto de tarefa de até 1000 caracteres.");
    if (
      typeof t.days !== "number" ||
      !Number.isInteger(t.days) ||
      t.days < 1 ||
      t.days > 365
    )
      invalid("Prazo deve ser inteiro entre 1 e 365 dias.");
    taskText = t.text.trim();
    days = t.days;
  }
  const expected = body.expectedVersion;
  if (
    editing &&
    (typeof expected !== "number" ||
      !Number.isInteger(expected) ||
      expected < 1 ||
      expected > 2147483647)
  )
    invalid("expectedVersion inválida.");
  return {
    data: {
      nome: body.name.trim(),
      origemId: uuid(body.originId, "Origem"),
      classificacao: body.classification as string,
      etapaInicialId: optionalId(body.stageId, "Etapa"),
      responsavelId: optionalId(body.ownerId, "Responsável"),
      listaId: optionalId(body.listId, "Lista"),
      tarefaTexto: taskText,
      tarefaPrazoDias: days,
    },
    expectedVersion: expected as number,
  };
}
const projection = {
  id: true,
  nome: true,
  origemId: true,
  classificacao: true,
  etapaInicialId: true,
  responsavelId: true,
  listaId: true,
  tarefaTexto: true,
  tarefaPrazoDias: true,
  ativa: true,
  versao: true,
} as const;
type Rule = Prisma.PostCadastroRegraGetPayload<{ select: typeof projection }>;
function dto(r: Rule) {
  return {
    id: r.id,
    name: r.nome,
    originId: r.origemId,
    classification: r.classificacao,
    stageId: r.etapaInicialId,
    ownerId: r.responsavelId,
    listId: r.listaId,
    task:
      r.tarefaTexto === null
        ? null
        : { text: r.tarefaTexto, days: r.tarefaPrazoDias },
    active: r.ativa,
    version: r.versao,
  };
}
export async function getConfiguration(
  db: Db,
  actor: AuthenticatedUser,
  id: string,
) {
  requireConfigurationAdmin(actor);
  const r = await db.postCadastroRegra.findUnique({
    where: { id },
    select: projection,
  });
  if (!r) throw new ConfigurationError(404, "Regra não encontrada.");
  return dto(r);
}
async function validateReferences(
  tx: Db,
  d: ReturnType<typeof parseConfiguration>["data"],
) {
  await tx.$queryRaw`SELECT id FROM origens WHERE id=${d.origemId}::uuid FOR SHARE`;
  const origin = await tx.origem.findUnique({
    where: { id: d.origemId },
    select: { ativo: true, codigo: true, classificacaoFixa: true },
  });
  if (!origin || !origin.ativo) invalid("Origem inexistente ou inativa.");
  const fixed = ["site", "instagram"].includes(origin.codigo)
    ? "inbound"
    : origin.classificacaoFixa;
  if (fixed && fixed !== d.classificacao)
    invalid("Classificação incompatível com a origem.");
  if (d.etapaInicialId) {
    await tx.$queryRaw`SELECT id FROM etapas_captacao WHERE id=${d.etapaInicialId}::uuid FOR SHARE`;
    if (
      !(await tx.etapaCaptacao.findUnique({
        where: { id: d.etapaInicialId },
        select: { id: true },
      }))
    )
      invalid("Etapa inexistente.");
  }
  if (d.responsavelId) {
    await tx.$queryRaw`SELECT id FROM usuarios WHERE id=${d.responsavelId}::uuid FOR SHARE`;
    if (
      !(await tx.usuario.findFirst({
        where: { id: d.responsavelId, ativo: true },
        select: { id: true },
      }))
    )
      invalid("Responsável inexistente ou inativo.");
  }
  if (d.listaId) {
    await tx.$queryRaw`SELECT id FROM listas_contatos WHERE id=${d.listaId}::uuid FOR SHARE`;
    if (
      !(await tx.listaContato.findFirst({
        where: { id: d.listaId, situacao: "ativa" },
        select: { id: true },
      }))
    )
      invalid("Lista inexistente ou arquivada.");
  }
}
export async function saveConfiguration(
  tx: Db,
  actor: AuthenticatedUser,
  body: Record<string, unknown>,
  correlationId: string,
  id?: string,
) {
  requireConfigurationAdmin(actor);
  const { data, expectedVersion } = parseConfiguration(body, !!id);
  let before: Rule | null = null;
  if (id) {
    await tx.$queryRaw`SELECT id FROM regras_pos_cadastro WHERE id=${id}::uuid FOR UPDATE`;
    before = await tx.postCadastroRegra.findUnique({
      where: { id },
      select: projection,
    });
    if (!before) throw new ConfigurationError(404, "Regra não encontrada.");
    if (before.ativa)
      throw new ConfigurationError(
        409,
        "Edição de regra ativa aguarda homologação.",
      );
    if (before.versao !== expectedVersion)
      throw new ConfigurationError(
        409,
        "Versão desatualizada. Recarregue a configuração.",
      );
    if (before.tarefaPrazoDias === 0)
      throw new ConfigurationError(
        409,
        "Edição de regra com prazo zero aguarda homologação.",
      );
  }
  await validateReferences(tx, data);
  if (
    before &&
    Object.entries(data).every(([k, v]) => before![k as keyof Rule] === v)
  )
    return { rule: dto(before), changed: false };
  if (before?.versao === 2147483647)
    throw new ConfigurationError(409, "Limite de versão atingido.");
  const after = before
    ? await tx.postCadastroRegra.update({
        where: { id: before.id },
        data: { ...data, versao: { increment: 1 }, atualizadoPorId: actor.id },
        select: projection,
      })
    : await tx.postCadastroRegra.create({
        data: {
          ...data,
          ativa: false,
          versao: 1,
          criadoPorId: actor.id,
          atualizadoPorId: actor.id,
        },
        select: projection,
      });
  await recordAuditEvent(
    {
      actorType: "usuario",
      actorId: actor.id,
      action: before
        ? "regra_pos_cadastro.configurada"
        : "regra_pos_cadastro.criada",
      entityType: "regra_pos_cadastro",
      entityId: after.id,
      correlationId,
      before: before ? dto(before) : null,
      after: dto(after),
    },
    tx,
  );
  return { rule: dto(after), changed: true };
}
