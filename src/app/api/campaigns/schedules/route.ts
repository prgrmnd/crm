import { NextRequest, NextResponse } from "next/server";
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

/** GET /api/campaigns/schedules?status=&type=&q= — painel de envios (PB-027). */
export async function GET(request: NextRequest) {
  const user = await requireSession(request);
  if (user instanceof NextResponse) return user;
  if (!process.env.DATABASE_URL) return databaseNotConfigured();
  const correlationId = resolveCorrelationId(request);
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
        { status: error.status },
      );
    console.error("Falha ao carregar o painel de envios.", error);
    return NextResponse.json(
      { error: "Não foi possível carregar os envios.", correlationId },
      { status: 500 },
    );
  }
}
