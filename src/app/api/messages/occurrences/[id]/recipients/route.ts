import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE } from "@/lib/auth-service.ts";
import { getPrismaClient } from "@/lib/prisma.ts";
import { getOccurrenceRecipientsAudit } from "@/lib/occurrence-audit-service.ts";
import { messageHistoryErrorResponse } from "@/lib/message-history-route.ts";
import {
  databaseNotConfigured,
  requireSession,
  resolveCorrelationId,
} from "@/lib/list-route-helpers.ts";

function attachAuditHeaders(
  response: NextResponse,
  correlationId: string,
): NextResponse {
  response.headers.set("cache-control", "no-store");
  response.headers.set("x-correlation-id", correlationId);
  return response;
}

/**
 * GET /api/messages/occurrences/[id]/recipients
 * Auditoria individual por destinatário dentro de uma ocorrência de envio,
 * com estado atual, justificativa formal de bloqueio/falha e filtro por estado (PB-033).
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const correlationId = resolveCorrelationId(request);

  if (!request.cookies.get(SESSION_COOKIE)?.value) {
    return NextResponse.json(
      { error: "Sua sessão expirou. Entre novamente." },
      {
        status: 401,
        headers: {
          "cache-control": "no-store",
          "x-correlation-id": correlationId,
        },
      },
    );
  }

  if (!process.env.DATABASE_URL) {
    return attachAuditHeaders(databaseNotConfigured(), correlationId);
  }

  const user = await requireSession(request);
  if (user instanceof NextResponse) {
    return attachAuditHeaders(user, correlationId);
  }

  const { id } = await context.params;
  const params = request.nextUrl.searchParams;

  try {
    const result = await getOccurrenceRecipientsAudit(getPrismaClient(), id, {
      page: params.get("page"),
      pageSize: params.get("pageSize") ?? params.get("limit"),
      status: params.get("status"),
      q: params.get("q"),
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
      "Não foi possível carregar a auditoria da ocorrência por destinatário.",
    );
  }
}
