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
  deleteAutomationRule,
  getAutomationRule,
  updateAutomationRule,
} from "@/lib/automation-rule-service.ts";
import { automationRuleErrorResponse } from "@/lib/automation-rule-route-helpers.ts";

type Context = { params: Promise<{ id: string }> };

/** GET /api/automation-rules/:id — regra e execuções recentes (PB-034). */
export async function GET(request: NextRequest, context: Context) {
  const user = await requireSession(request);
  if (user instanceof NextResponse) return user;
  if (!process.env.DATABASE_URL) return databaseNotConfigured();
  const { id } = await context.params;
  const correlationId = resolveCorrelationId(request);
  try {
    const detail = await getAutomationRule(getPrismaClient(), id);
    return NextResponse.json(detail, {
      headers: {
        "cache-control": "no-store",
        "x-correlation-id": correlationId,
      },
    });
  } catch (error) {
    return automationRuleErrorResponse(
      error,
      correlationId,
      "Não foi possível carregar a regra de automação.",
    );
  }
}

/** PATCH /api/automation-rules/:id — edição com `expectedVersion` (PB-034). */
export async function PATCH(request: NextRequest, context: Context) {
  const user = await requireSession(request);
  if (user instanceof NextResponse) return user;
  if (!process.env.DATABASE_URL) return databaseNotConfigured();
  const { id } = await context.params;
  const body = await readJsonObject(request);
  if (body instanceof NextResponse) return body;
  const correlationId = resolveCorrelationId(request);
  const prisma = getPrismaClient();
  const respond = async (tx: Prisma.TransactionClient) => {
    const result = await updateAutomationRule(
      tx,
      user,
      id,
      body,
      correlationId,
    );
    return NextResponse.json(result, {
      headers: { "x-correlation-id": correlationId },
    });
  };
  try {
    return await withIdempotency(
      request,
      { userId: user.id, operation: "PATCH:/api/automation-rules/:id" },
      (transaction) =>
        transaction ? respond(transaction) : prisma.$transaction(respond),
      prisma,
    );
  } catch (error) {
    return automationRuleErrorResponse(
      error,
      correlationId,
      "Não foi possível atualizar a regra de automação.",
    );
  }
}

/** DELETE /api/automation-rules/:id — só rascunho sem execuções (PB-034). */
export async function DELETE(request: NextRequest, context: Context) {
  const user = await requireSession(request);
  if (user instanceof NextResponse) return user;
  if (!process.env.DATABASE_URL) return databaseNotConfigured();
  const { id } = await context.params;
  const correlationId = resolveCorrelationId(request);
  try {
    const result = await getPrismaClient().$transaction((tx) =>
      deleteAutomationRule(tx, user, id, correlationId),
    );
    return NextResponse.json(result, {
      headers: { "x-correlation-id": correlationId },
    });
  } catch (error) {
    return automationRuleErrorResponse(
      error,
      correlationId,
      "Não foi possível excluir a regra de automação.",
    );
  }
}
