import { NextRequest, NextResponse } from "next/server";
import { getPrismaClient } from "@/lib/prisma.ts";
import { getContactList, updateContactList } from "@/lib/list-service.ts";
import {
  databaseNotConfigured,
  listErrorResponse,
  readJsonObject,
  requireSession,
  resolveCorrelationId,
} from "@/lib/list-route-helpers.ts";

type Context = { params: Promise<{ id: string }> };

/** GET /api/lists/:id — dados e contador da lista. */
export async function GET(request: NextRequest, context: Context) {
  const user = await requireSession(request);
  if (user instanceof NextResponse) return user;
  if (!process.env.DATABASE_URL) return databaseNotConfigured();
  const { id } = await context.params;
  try {
    const list = await getContactList(getPrismaClient(), id);
    return NextResponse.json(
      { list },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return listErrorResponse(
      error,
      resolveCorrelationId(request),
      "Não foi possível carregar a lista.",
    );
  }
}

/**
 * PATCH /api/lists/:id — edita `{ name?, category?, description? }` e
 * arquiva/reativa com `{ status: "arquivada" | "ativa" }`. Não existe DELETE:
 * listas não são excluídas fisicamente (PB-022).
 */
export async function PATCH(request: NextRequest, context: Context) {
  const user = await requireSession(request);
  if (user instanceof NextResponse) return user;
  if (!process.env.DATABASE_URL) return databaseNotConfigured();
  const { id } = await context.params;
  const body = await readJsonObject(request);
  if (body instanceof NextResponse) return body;
  const correlationId = resolveCorrelationId(request);
  try {
    const list = await getPrismaClient().$transaction((tx) =>
      updateContactList(tx, user, id, body, correlationId),
    );
    return NextResponse.json(
      { list },
      { headers: { "x-correlation-id": correlationId } },
    );
  } catch (error) {
    return listErrorResponse(
      error,
      correlationId,
      "Não foi possível atualizar a lista.",
    );
  }
}
