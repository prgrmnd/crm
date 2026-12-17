import { NextRequest, NextResponse } from "next/server";
import { getPrismaClient } from "@/lib/prisma.ts";
import { listMessageHistory } from "@/lib/message-history-service.ts";
import { messageHistoryErrorResponse } from "@/lib/message-history-route.ts";
import {
  databaseNotConfigured,
  requireSession,
  resolveCorrelationId,
} from "@/lib/list-route-helpers.ts";

/**
 * GET /api/messages/history
 * Consulta paginada e filtrável do histórico consolidado de envios
 * (campanhas, réguas automáticas, recibos e envios manuais), excluindo
 * mensagens transacionais de recuperação de senha (PB-032 / PB-002).
 */
export async function GET(request: NextRequest) {
  const user = await requireSession(request);
  if (user instanceof NextResponse) return user;
  if (!process.env.DATABASE_URL) return databaseNotConfigured();

  const params = request.nextUrl.searchParams;
  const correlationId = resolveCorrelationId(request);

  try {
    const result = await listMessageHistory(getPrismaClient(), {
      page: params.get("page"),
      pageSize: params.get("pageSize") ?? params.get("limit"),
      q: params.get("q"),
      origin: params.get("origin"),
      channel: params.get("channel"),
      status: params.get("status"),
      period: params.get("period"),
      dateFrom: params.get("dateFrom"),
      dateTo: params.get("dateTo"),
    });

    return NextResponse.json(result, {
      headers: {
        "cache-control": "no-store",
        "x-correlation-id": correlationId,
      },
    });
  } catch (error) {
    return messageHistoryErrorResponse(
      error,
      correlationId,
      "Não foi possível carregar o histórico consolidado de mensagens.",
    );
  }
}
