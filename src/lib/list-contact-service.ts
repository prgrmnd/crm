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
  mode?: string;
  enrolled?: boolean;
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

const MAX_EXPLICIT_IDS = 1000;
const MAX_EXCLUDED_IDS = 1000;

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
  const allowed = [
    "q",
    "origin",
    "stage",
    "tab",
    "status",
    "funnel",
    "owner",
    "period",
    "mode",
    "enrolled",
  ];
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
  if (typeof raw.mode === "string" && raw.mode.trim()) filters.mode = raw.mode.trim();
  if (typeof raw.enrolled === "boolean") filters.enrolled = raw.enrolled;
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
  const list = await tx.listaContato.findUnique({ where: { id: listId } });
  if (!list) {
    throw new ContactServiceError(404, "Lista de contatos não encontrada.", "LIST_NOT_FOUND");
  }
  if (list.situacao === "arquivada") {
    throw new ContactServiceError(
      409,
      "Não é possível adicionar contatos a uma lista arquivada.",
      "LIST_ARCHIVED",
    );
  }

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

  let added = 0;
  const INSERT_BATCH_SIZE = 1000;
  for (let offset = 0; offset < targetIds.length; offset += INSERT_BATCH_SIZE) {
    const batch = targetIds.slice(offset, offset + INSERT_BATCH_SIZE);
    const insertResult = await tx.listaContatoVinculo.createMany({
      data: batch.map((contatoId) => ({
        listaId: list.id,
        contatoId,
        adicionadoPorId: actor.id,
      })),
      skipDuplicates: true,
    });
    added += insertResult.count;
  }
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
