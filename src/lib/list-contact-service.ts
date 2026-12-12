import type { Prisma } from "@/generated/prisma/client.ts";
import type { AuthenticatedUser } from "@/lib/auth-service.ts";
import { recordAuditEvent } from "@/lib/audit-service.ts";
import {
  ContactServiceError,
  isValidUuid,
  resolveContactIdsByFilters,
  type ContactQueryParams,
} from "@/lib/contact-service.ts";

export type ContactSelection =
  | {
      mode: "explicit";
      contactIds: string[];
    }
  | {
      mode: "all_matching";
      filters: ContactListFilters;
      excludedContactIds?: string[];
    };

export interface ContactListFilters {
  q?: string;
  origin?: string;
  stage?: string | number;
  tab?: "all" | "leads" | "donors" | string;
  status?: string;
  funnel?: string;
  owner?: string;
  period?: string;
}

export interface BulkAddContactsInput {
  selection?: unknown;
  list?: {
    name?: unknown;
    category?: unknown;
    description?: unknown;
  };
}

export interface BulkAddContactsResult {
  listId: string;
  requested: number;
  matched: number;
  added: number;
  alreadyLinked: number;
  correlationId: string;
}

const MAX_EXPLICIT_IDS = 5000;
const MAX_EXCLUDED_IDS = 5000;

function normalizeIds(value: unknown, fieldName: string, max: number): string[] {
  if (!Array.isArray(value)) {
    throw new ContactServiceError(400, `Campo ${fieldName} deve ser uma lista.`);
  }
  if (value.length > max) {
    throw new ContactServiceError(400, `Campo ${fieldName} excede o limite de ${max} itens.`);
  }

  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !isValidUuid(item)) {
      throw new ContactServiceError(400, `Campo ${fieldName} contém ID inválido.`);
    }
    const normalized = item.trim().toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    ids.push(normalized);
  }
  return ids;
}

function normalizeFilters(value: unknown): ContactListFilters {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ContactServiceError(400, "Filtros inválidos.");
  }
  const raw = value as Record<string, unknown>;
  const allowed = ["q", "origin", "stage", "tab", "status", "funnel", "owner", "period"];
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      throw new ContactServiceError(400, `Filtro não suportado: ${key}.`);
    }
  }

  const filters: ContactListFilters = {};
  if (typeof raw.q === "string" && raw.q.trim()) filters.q = raw.q.trim();
  if (typeof raw.origin === "string" && raw.origin.trim()) filters.origin = raw.origin.trim();
  if (typeof raw.status === "string" && raw.status.trim()) filters.status = raw.status.trim();
  if (typeof raw.funnel === "string" && raw.funnel.trim()) filters.funnel = raw.funnel.trim();
  if (typeof raw.owner === "string" && raw.owner.trim()) filters.owner = raw.owner.trim();
  if (typeof raw.period === "string" && raw.period.trim()) filters.period = raw.period.trim();
  if (typeof raw.tab === "string" && raw.tab.trim()) filters.tab = raw.tab.trim();
  if (typeof raw.stage === "number" || (typeof raw.stage === "string" && raw.stage.trim() !== "")) {
    filters.stage = raw.stage as string | number;
  }

  return filters;
}

function parseSelection(input: BulkAddContactsInput): ContactSelection {
  const selection = input.selection;
  if (!selection || typeof selection !== "object" || Array.isArray(selection)) {
    throw new ContactServiceError(400, "Seleção inválida.");
  }
  const raw = selection as Record<string, unknown>;
  if (raw.mode === "explicit") {
    const allowed = ["mode", "contactIds"];
    for (const key of Object.keys(raw)) {
      if (!allowed.includes(key)) {
        throw new ContactServiceError(400, `Campo não permitido na seleção explícita: ${key}.`);
      }
    }
    return {
      mode: "explicit",
      contactIds: normalizeIds(raw.contactIds, "contactIds", MAX_EXPLICIT_IDS),
    };
  }

  if (raw.mode === "all_matching") {
    const allowed = ["mode", "filters", "excludedContactIds"];
    for (const key of Object.keys(raw)) {
      if (!allowed.includes(key)) {
        throw new ContactServiceError(400, `Campo não permitido na seleção global: ${key}.`);
      }
    }
    const excludedContactIds = raw.excludedContactIds === undefined
      ? []
      : normalizeIds(raw.excludedContactIds, "excludedContactIds", MAX_EXCLUDED_IDS);
    return {
      mode: "all_matching",
      filters: normalizeFilters(raw.filters ?? {}),
      excludedContactIds,
    };
  }

  throw new ContactServiceError(400, "Modo de seleção inválido.");
}

async function ensureList(
  tx: Prisma.TransactionClient,
  listId: string,
  actor: AuthenticatedUser,
  input: BulkAddContactsInput,
) {
  const existing = await tx.listaContato.findUnique({ where: { id: listId } });
  if (existing) return existing;

  const meta = input.list;
  const name = typeof meta?.name === "string" && meta.name.trim() ? meta.name.trim().slice(0, 180) : "Lista";
  const category = typeof meta?.category === "string" && meta.category.trim()
    ? meta.category.trim().slice(0, 100)
    : "Sem categoria";
  const description = typeof meta?.description === "string" && meta.description.trim()
    ? meta.description.trim().slice(0, 2000)
    : null;

  // Cria registro mínimo para compatibilizar UI localStorage com persistência da issue #76.
  try {
    return await tx.listaContato.create({
      data: {
        id: listId,
        nome: name,
        categoria: category,
        descricao: description,
        criadoPorId: actor.id,
      },
    });
  } catch (error) {
    const prismaError = error as { code?: string };
    if (prismaError.code === "P2002") {
      const created = await tx.listaContato.findUnique({ where: { id: listId } });
      if (created) return created;
    }
    throw error;
  }
}

export async function bulkAddContactsToList(
  tx: Prisma.TransactionClient,
  actor: AuthenticatedUser,
  listId: string,
  input: BulkAddContactsInput,
  correlationId: string,
): Promise<BulkAddContactsResult> {
  if (!isValidUuid(listId)) {
    throw new ContactServiceError(400, "Identificador de lista inválido.");
  }

  const selection = parseSelection(input);
  const list = await ensureList(tx, listId, actor, input);

  let targetIds: string[] = [];
  let requested = 0;
  let matched = 0;

  if (selection.mode === "explicit") {
    requested = selection.contactIds.length;
    if (selection.contactIds.length === 0) {
      return { listId: list.id, requested, matched: 0, added: 0, alreadyLinked: 0, correlationId };
    }
    const existing = await tx.contato.findMany({
      where: { id: { in: selection.contactIds }, excluidoEm: null },
      select: { id: true },
    });
    const existingSet = new Set(existing.map((row) => row.id));
    targetIds = selection.contactIds.filter((id) => existingSet.has(id));
    matched = targetIds.length;
  } else {
    const filters = selection.filters as ContactQueryParams;
    const resolved = await resolveContactIdsByFilters(tx, filters);
    matched = resolved.length;
    const excluded = new Set((selection.excludedContactIds ?? []).map((id) => id.toLowerCase()));
    targetIds = resolved.filter((id) => !excluded.has(id.toLowerCase()));
    requested = targetIds.length;
  }

  if (targetIds.length === 0) {
    await recordAuditEvent(
      {
        actorType: "usuario",
        actorId: actor.id,
        action: "Contatos adicionados à lista",
        entityType: "ListaContato",
        entityId: list.id,
        correlationId,
        after: {
          mode: selection.mode,
          requested,
          matched,
          added: 0,
          alreadyLinked: 0,
          filters: selection.mode === "all_matching" ? selection.filters : undefined,
        },
      },
      tx,
    );
    return { listId: list.id, requested, matched, added: 0, alreadyLinked: 0, correlationId };
  }

  const existingLinks = await tx.listaContatoVinculo.findMany({
    where: { listaId: list.id, contatoId: { in: targetIds } },
    select: { contatoId: true },
  });
  const alreadyLinkedSet = new Set(existingLinks.map((row) => row.contatoId));
  const toInsert = targetIds.filter((id) => !alreadyLinkedSet.has(id));

  if (toInsert.length > 0) {
    await tx.listaContatoVinculo.createMany({
      data: toInsert.map((contatoId) => ({
        listaId: list.id,
        contatoId,
        adicionadoPorId: actor.id,
      })),
      skipDuplicates: true,
    });
  }

  // Reconta para refletir a realidade após concorrência/skipDuplicates.
  const linkedAfter = await tx.listaContatoVinculo.count({
    where: { listaId: list.id, contatoId: { in: targetIds } },
  });
  const added = Math.max(0, linkedAfter - existingLinks.length);
  const alreadyLinked = Math.max(0, targetIds.length - added);

  await recordAuditEvent(
    {
      actorType: "usuario",
      actorId: actor.id,
      action: "Contatos adicionados à lista",
      entityType: "ListaContato",
      entityId: list.id,
      correlationId,
      after: {
        mode: selection.mode,
        requested,
        matched,
        added,
        alreadyLinked,
        excludedCount: selection.mode === "all_matching" ? (selection.excludedContactIds?.length ?? 0) : 0,
        filters: selection.mode === "all_matching" ? selection.filters : undefined,
      },
    },
    tx,
  );

  return {
    listId: list.id,
    requested,
    matched,
    added,
    alreadyLinked,
    correlationId,
  };
}
