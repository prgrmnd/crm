import { NextRequest, NextResponse } from "next/server";
import { getPrismaClient } from "@/lib/prisma.ts";
import { getListDetail } from "@/lib/list-service.ts";
import {
  databaseNotConfigured,
  listErrorResponse,
  requireSession,
  resolveCorrelationId,
} from "@/lib/list-route-helpers.ts";

/**
 * GET /api/lists/:id/contacts?q=&origin=&funnel= — membros vigentes da lista e
 * resumo do último lote importado (PB-023).
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const user = await requireSession(request);
  if (user instanceof NextResponse) return user;
  if (!process.env.DATABASE_URL) return databaseNotConfigured();
  const { id } = await context.params;
  const params = request.nextUrl.searchParams;
  try {
    const detail = await getListDetail(getPrismaClient(), id, {
      q: params.get("q"),
      origin: params.get("origin"),
      funnel: params.get("funnel"),
    });
    return NextResponse.json(detail, {
      headers: { "cache-control": "no-store" },
    });
  } catch (error) {
    return listErrorResponse(
      error,
      resolveCorrelationId(request),
      "Não foi possível carregar os contatos da lista.",
    );
  }
}
