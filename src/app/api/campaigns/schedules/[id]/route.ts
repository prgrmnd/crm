import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@/generated/prisma/client.ts";
import { SESSION_COOKIE } from "@/lib/auth-service.ts";
import { isValidUuid } from "@/lib/contact-service.ts";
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

/**
 * POST /api/campaigns/schedules/:campaignId
 * `{ action: "pause" | "resume" | "cancel", agendaId, reason? }` (PB-027).
 */
export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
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

  const { id } = await context.params;
  if (!isValidUuid(id)) {
    return NextResponse.json(
      {
        error: "Identificador de campanha inválido.",
        code: "INVALID_CAMPAIGN_ID",
        correlationId,
      },
      { status: 400, headers: { "x-correlation-id": correlationId } },
    );
  }

  const body = await readJsonObject(request);
  if (body instanceof NextResponse) {
    return withCorrelationHeader(body, correlationId);
  }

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
    const response = await withIdempotency(
      request,
      { userId: user.id, operation: `POST:/api/campaigns/schedules/${id}` },
      (transaction) =>
        transaction ? respond(transaction) : prisma.$transaction(respond),
      prisma,
    );
    return withCorrelationHeader(response, correlationId);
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
        { status: 409, headers: { "x-correlation-id": correlationId } },
      );
    console.error("Falha ao alterar a agenda de envio.", error);
    return NextResponse.json(
      { error: "Não foi possível atualizar o envio.", correlationId },
      { status: 500, headers: { "x-correlation-id": correlationId } },
    );
  }
}
