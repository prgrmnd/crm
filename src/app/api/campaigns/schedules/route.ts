import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE } from "@/lib/auth-service.ts";
import { getPrismaClient } from "@/lib/prisma.ts";
import {
  databaseNotConfigured,
  requireSession,
  resolveCorrelationId,
} from "@/lib/list-route-helpers.ts";
import {
  listScheduledSends,
  ScheduleServiceError,
} from "@/lib/campaign-schedule-service.ts";

function withCorrelationHeader(
  response: Response,
  correlationId: string,
): NextResponse {
  if (
    response instanceof NextResponse &&
    response.headers.get("x-correlation-id") === correlationId
  ) {
    return response;
  }
  const headers = new Headers(response.headers);
  if (!headers.has("x-correlation-id")) {
    headers.set("x-correlation-id", correlationId);
  }
  return new NextResponse(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  }) as unknown as NextResponse;
}

/** GET /api/campaigns/schedules?status=&type=&q= — painel de envios (PB-027). */
export async function GET(request: NextRequest) {
  const correlationId = resolveCorrelationId(request);

  if (!request.cookies.get(SESSION_COOKIE)?.value) {
    return NextResponse.json(
      { error: "Sua sessão expirou. Entre novamente.", correlationId },
      { status: 401, headers: { "x-correlation-id": correlationId } },
    );
  }

  if (!process.env.DATABASE_URL) {
    const response = databaseNotConfigured();
    response.headers.set("x-correlation-id", correlationId);
    return response;
  }

  const user = await requireSession(request);
  if (user instanceof NextResponse) {
    return withCorrelationHeader(user, correlationId);
  }

  const params = request.nextUrl.searchParams;
  try {
    const items = await listScheduledSends(getPrismaClient(), user, {
      status: params.get("status"),
      type: params.get("type"),
      q: params.get("q"),
    });
    return NextResponse.json(
      { items },
      {
        headers: {
          "cache-control": "no-store",
          "x-correlation-id": correlationId,
        },
      },
    );
  } catch (error) {
    if (error instanceof ScheduleServiceError)
      return NextResponse.json(
        { error: error.message, code: error.code, correlationId },
        {
          status: error.status,
          headers: { "x-correlation-id": correlationId },
        },
      );
    console.error("Falha ao carregar o painel de envios.", error);
    return NextResponse.json(
      { error: "Não foi possível carregar os envios.", correlationId },
      { status: 500, headers: { "x-correlation-id": correlationId } },
    );
  }
}
