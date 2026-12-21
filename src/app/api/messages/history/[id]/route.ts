import { NextRequest, NextResponse } from "next/server";
import { getPrismaClient } from "@/lib/prisma.ts";
import { getMessageHistoryDetail } from "@/lib/message-history-service.ts";
import { messageHistoryErrorResponse } from "@/lib/message-history-route.ts";
import {
  databaseNotConfigured,
  requireSession,
  resolveCorrelationId,
} from "@/lib/list-route-helpers.ts";

type Context = { params: Promise<{ id: string }> };

/**
 * GET /api/messages/history/:id
 * Detalhe operacional de um envio com trilha de tentativas e webhooks.
 * Envios transacionais / recuperação de senha (PB-002) retornam 404.
 */
export async function GET(request: NextRequest, context: Context) {
  const user = await requireSession(request);
  if (user instanceof NextResponse) return user;
  if (!process.env.DATABASE_URL) return databaseNotConfigured();

  const { id } = await context.params;
  const correlationId = resolveCorrelationId(request);

  try {
    const item = await getMessageHistoryDetail(getPrismaClient(), id);
    return NextResponse.json(
      { item },
      {
        headers: {
          "cache-control": "no-store",
          "x-correlation-id": correlationId,
        },
      },
    );
  } catch (error) {
    return messageHistoryErrorResponse(
      error,
      correlationId,
      "Não foi possível carregar os detalhes do envio.",
    );
  }
}
