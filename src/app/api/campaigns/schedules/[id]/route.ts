import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@/generated/prisma/client.ts";
import { withIdempotency } from "@/lib/idempotency-service.ts";
import { getPrismaClient } from "@/lib/prisma.ts";
import {
  databaseNotConfigured,
  readJsonObject,
  requireSession,
  resolveCorrelationId,
} from "@/lib/list-route-helpers.ts";
import {
  changeSchedule,
  ScheduleServiceError,
} from "@/lib/campaign-schedule-service.ts";

/**
 * POST /api/campaigns/schedules/:campaignId
 * `{ action: "pause" | "resume" | "cancel", agendaId, reason? }` (PB-027).
 */
export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const user = await requireSession(request);
  if (user instanceof NextResponse) return user;
  if (!process.env.DATABASE_URL) return databaseNotConfigured();
  const { id } = await context.params;
  const body = await readJsonObject(request);
  if (body instanceof NextResponse) return body;
  const correlationId = resolveCorrelationId(request);
  const prisma = getPrismaClient();

  // Erros de regra escapam do withIdempotency para que a transação sofra
  // rollback antes da resposta (mesmo padrão das rotas de listas).
  const respond = async (tx: Prisma.TransactionClient) => {
    const schedule = await changeSchedule(tx, user, id, body, correlationId);
    return NextResponse.json(
      { schedule },
      { headers: { "x-correlation-id": correlationId } },
    );
  };

  try {
    return await withIdempotency(
      request,
      { userId: user.id, operation: "POST:/api/campaigns/schedules" },
      (transaction) =>
        transaction ? respond(transaction) : prisma.$transaction(respond),
      prisma,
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
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      ["P2002", "P2034"].includes(String(error.code))
    )
      return NextResponse.json(
        {
          error: "Conflito de atualização. Atualize o painel.",
          code: "CONFLICT",
          correlationId,
        },
        { status: 409 },
      );
    console.error("Falha ao alterar a agenda de envio.", error);
    return NextResponse.json(
      { error: "Não foi possível atualizar o envio.", correlationId },
      { status: 500 },
    );
  }
}
