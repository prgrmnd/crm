import { NextRequest, NextResponse } from "next/server";
import { getPrismaClient } from "@/lib/prisma.ts";
import { unlinkContactFromList } from "@/lib/list-service.ts";
import {
  databaseNotConfigured,
  listErrorResponse,
  requireSession,
  resolveCorrelationId,
} from "@/lib/list-route-helpers.ts";

/**
 * DELETE /api/lists/:id/contacts/:contactId — desvincula o contato da lista
 * (PB-023). Remove apenas o vínculo; o contato e seu histórico permanecem.
 */
export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string; contactId: string }> },
) {
  const user = await requireSession(request);
  if (user instanceof NextResponse) return user;
  if (!process.env.DATABASE_URL) return databaseNotConfigured();
  const { id, contactId } = await context.params;
  const correlationId = resolveCorrelationId(request);
  try {
    const list = await getPrismaClient().$transaction((tx) =>
      unlinkContactFromList(tx, user, id, contactId, correlationId),
    );
    return NextResponse.json(
      { list },
      { headers: { "x-correlation-id": correlationId } },
    );
  } catch (error) {
    return listErrorResponse(
      error,
      correlationId,
      "Não foi possível desvincular o contato da lista.",
    );
  }
}
