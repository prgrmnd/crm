import { Prisma } from "@/generated/prisma/client.ts";
import { recordAuditEvent } from "@/lib/audit-service.ts";
import type { AuthenticatedUser } from "@/lib/auth-service.ts";
import { isValidUuid } from "@/lib/contact-service.ts";

/** Erro de regra das listas (PB-022/PB-023) com status HTTP e código estável. */
export class ListServiceError extends Error {
  status: number;
  code: string;

  constructor(status: number, message: string, code: string) {
    super(message);
    this.name = "ListServiceError";
    this.status = status;
    this.code = code;
  }
}

export type ListStatus = "ativa" | "arquivada";

export interface ContactList {
  id: string;
  name: string;
  category: string;
  description: string;
  status: ListStatus;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Vínculos vigentes com contatos não excluídos (contador em tempo real). */
  contactCount: number;
}

export interface ListFilters {
  q?: string | null;
  category?: string | null;
  status?: string | null;
}

type ListRow = Prisma.ListaContatoGetPayload<Record<string, never>>;

const NAME_MAX = 180;
const CATEGORY_MAX = 100;
const DESCRIPTION_MAX = 2000;
const DEFAULT_CATEGORY = "Sem categoria";

function toContactList(row: ListRow, contactCount: number): ContactList {
  return {
    id: row.id,
    name: row.nome,
    category: row.categoria,
    description: row.descricao ?? "",
    status: row.situacao === "arquivada" ? "arquivada" : "ativa",
    archivedAt: row.arquivadaEm ? row.arquivadaEm.toISOString() : null,
    createdAt: row.criadoEm.toISOString(),
    updatedAt: row.atualizadoEm.toISOString(),
    contactCount,
  };
}

/** Conta, em uma única consulta, os vínculos vigentes de cada lista. */
async function countActiveMembers(
  db: Prisma.TransactionClient,
  listIds: string[],
): Promise<Map<string, number>> {
  if (!listIds.length) return new Map();
  const groups = await db.listaContatoVinculo.groupBy({
    by: ["listaId"],
    where: {
      listaId: { in: listIds },
      removidoEm: null,
      contato: { excluidoEm: null },
    },
    _count: { _all: true },
  });
  return new Map(groups.map((g) => [g.listaId, g._count._all]));
}

function readText(
  value: unknown,
  { field, max, required }: { field: string; max: number; required: boolean },
): string | null {
  if (value === undefined || value === null) {
    if (required) {
      throw new ListServiceError(400, `Informe ${field}.`, "VALIDATION_ERROR");
    }
    return null;
  }
  if (typeof value !== "string") {
    throw new ListServiceError(
      400,
      `Valor inválido para ${field}.`,
      "VALIDATION_ERROR",
    );
  }
  const text = value.trim().replace(/\s+/g, " ");
  if (!text) {
    if (required) {
      throw new ListServiceError(400, `Informe ${field}.`, "VALIDATION_ERROR");
    }
    return null;
  }
  if (text.length > max) {
    throw new ListServiceError(
      400,
      `${field[0].toUpperCase()}${field.slice(1)} deve ter no máximo ${max} caracteres.`,
      "VALIDATION_ERROR",
    );
  }
  return text;
}

function readDescription(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new ListServiceError(
      400,
      "Valor inválido para a descrição.",
      "VALIDATION_ERROR",
    );
  }
  const text = value.trim();
  if (text.length > DESCRIPTION_MAX) {
    throw new ListServiceError(
      400,
      `A descrição deve ter no máximo ${DESCRIPTION_MAX} caracteres.`,
      "VALIDATION_ERROR",
    );
  }
  return text || null;
}

// O único índice único de listas_contatos (além da PK) é o de nome ativo.
function isDuplicateActiveName(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

const invalidListId = () =>
  new ListServiceError(
    400,
    "Identificador de lista inválido.",
    "INVALID_LIST_ID",
  );

const DUPLICATE_NAME = () =>
  new ListServiceError(
    409,
    "Já existe uma lista ativa com este nome.",
    "LIST_NAME_TAKEN",
  );

/** Catálogo de listas (PB-022) com contadores de membros vigentes. */
export async function listContactLists(
  db: Prisma.TransactionClient,
  filters: ListFilters = {},
): Promise<ContactList[]> {
  const where: Prisma.ListaContatoWhereInput = {};
  const status =
    (typeof filters.status === "string" ? filters.status.trim() : "") ||
    "ativa";
  if (status === "ativa" || status === "arquivada") where.situacao = status;
  else if (status !== "todas") {
    throw new ListServiceError(
      400,
      "Situação inválida. Use ativa, arquivada ou todas.",
      "VALIDATION_ERROR",
    );
  }
  const q = typeof filters.q === "string" ? filters.q.trim() : "";
  if (q) {
    where.OR = [
      { nome: { contains: q, mode: "insensitive" } },
      { descricao: { contains: q, mode: "insensitive" } },
      { categoria: { contains: q, mode: "insensitive" } },
    ];
  }
  const category =
    typeof filters.category === "string" ? filters.category.trim() : "";
  if (category) where.categoria = { equals: category, mode: "insensitive" };

  const rows = await db.listaContato.findMany({
    where,
    orderBy: [{ situacao: "asc" }, { nome: "asc" }, { id: "asc" }],
    take: 500,
  });
  const counts = await countActiveMembers(
    db,
    rows.map((r) => r.id),
  );
  return rows.map((row) => toContactList(row, counts.get(row.id) ?? 0));
}

export async function getContactList(
  db: Prisma.TransactionClient,
  id: string,
): Promise<ContactList> {
  if (!isValidUuid(id)) throw invalidListId();
  const row = await db.listaContato.findUnique({ where: { id } });
  if (!row) {
    throw new ListServiceError(404, "Lista não encontrada.", "LIST_NOT_FOUND");
  }
  const counts = await countActiveMembers(db, [id]);
  return toContactList(row, counts.get(id) ?? 0);
}

export interface ListInput {
  name?: unknown;
  category?: unknown;
  description?: unknown;
  status?: unknown;
}

export async function createContactList(
  tx: Prisma.TransactionClient,
  actor: AuthenticatedUser,
  input: ListInput,
  correlationId: string,
): Promise<ContactList> {
  const name = readText(input.name, {
    field: "o nome da lista",
    max: NAME_MAX,
    required: true,
  })!;
  const category =
    readText(input.category, {
      field: "a categoria",
      max: CATEGORY_MAX,
      required: false,
    }) ?? DEFAULT_CATEGORY;
  const description = readDescription(input.description);

  let row: ListRow;
  try {
    row = await tx.listaContato.create({
      data: {
        nome: name,
        categoria: category,
        descricao: description,
        criadoPorId: actor.id,
      },
    });
  } catch (error) {
    if (isDuplicateActiveName(error)) throw DUPLICATE_NAME();
    throw error;
  }

  await recordAuditEvent(
    {
      actorType: "usuario",
      actorId: actor.id,
      action: "lista.criada",
      entityType: "ListaContato",
      entityId: row.id,
      correlationId,
      after: { nome: row.nome, categoria: row.categoria },
    },
    tx,
  );
  return toContactList(row, 0);
}

/**
 * Edita nome, categoria e descrição e controla o arquivamento (PB-022). Não há
 * exclusão física: `status: "arquivada"` retira a lista do catálogo ativo e
 * preserva vínculos e histórico; `status: "ativa"` a restaura.
 */
export async function updateContactList(
  tx: Prisma.TransactionClient,
  actor: AuthenticatedUser,
  id: string,
  input: ListInput,
  correlationId: string,
): Promise<ContactList> {
  if (!isValidUuid(id)) throw invalidListId();
  const existing = await tx.listaContato.findUnique({ where: { id } });
  if (!existing) {
    throw new ListServiceError(404, "Lista não encontrada.", "LIST_NOT_FOUND");
  }

  const data: Prisma.ListaContatoUncheckedUpdateInput = {};
  if (input.name !== undefined) {
    data.nome = readText(input.name, {
      field: "o nome da lista",
      max: NAME_MAX,
      required: true,
    })!;
  }
  if (input.category !== undefined) {
    data.categoria =
      readText(input.category, {
        field: "a categoria",
        max: CATEGORY_MAX,
        required: false,
      }) ?? DEFAULT_CATEGORY;
  }
  if (input.description !== undefined)
    data.descricao = readDescription(input.description);
  if (input.status !== undefined) {
    if (input.status !== "ativa" && input.status !== "arquivada") {
      throw new ListServiceError(
        400,
        "Situação da lista inválida.",
        "VALIDATION_ERROR",
      );
    }
    if (input.status !== existing.situacao) {
      data.situacao = input.status;
      data.arquivadaEm = input.status === "arquivada" ? new Date() : null;
      data.arquivadaPorId = input.status === "arquivada" ? actor.id : null;
    }
  }
  if (Object.keys(data).length === 0) {
    throw new ListServiceError(
      400,
      "Nenhuma alteração informada.",
      "VALIDATION_ERROR",
    );
  }

  let row: ListRow;
  try {
    row = await tx.listaContato.update({ where: { id }, data });
  } catch (error) {
    if (isDuplicateActiveName(error)) throw DUPLICATE_NAME();
    throw error;
  }

  const action =
    data.situacao === "arquivada"
      ? "lista.arquivada"
      : data.situacao === "ativa"
        ? "lista.reativada"
        : "lista.atualizada";
  await recordAuditEvent(
    {
      actorType: "usuario",
      actorId: actor.id,
      action,
      entityType: "ListaContato",
      entityId: id,
      correlationId,
      before: {
        nome: existing.nome,
        categoria: existing.categoria,
        descricao: existing.descricao,
        situacao: existing.situacao,
      },
      after: {
        nome: row.nome,
        categoria: row.categoria,
        descricao: row.descricao,
        situacao: row.situacao,
      },
    },
    tx,
  );

  const counts = await countActiveMembers(tx, [id]);
  return toContactList(row, counts.get(id) ?? 0);
}
