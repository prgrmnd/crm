import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@/generated/prisma/client.ts";
import { withIdempotency } from "@/lib/idempotency-service.ts";
import { getPrismaClient } from "@/lib/prisma.ts";
import { readJsonObject } from "@/lib/list-route-helpers.ts";
import {
  deleteAutomationRule,
  getAutomationRule,
  updateAutomationRule,
} from "@/lib/automation-rule-service.ts";
import {
  automationJson,
  automationRoutePrelude,
  automationRuleErrorResponse,
  invalidRuleIdResponse,
  withSecurityHeaders,
} from "@/lib/automation-rule-route-helpers.ts";

type Context = { params: Promise<{ id: string }> };

/** GET /api/automation-rules/:id — regra e execuções recentes (PB-034). */
export async function GET(request: NextRequest, context: Context) {
  const ctx = await automationRoutePrelude(request);
  if (ctx instanceof Response) return ctx;
  const { correlationId } = ctx;
  const { id } = await context.params;
  const invalid = invalidRuleIdResponse(id, correlationId);
  if (invalid) return invalid;
  try {
    return automationJson(
      await getAutomationRule(getPrismaClient(), id),
      correlationId,
    );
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
  const ctx = await automationRoutePrelude(request);
  if (ctx instanceof Response) return ctx;
  const { user, correlationId } = ctx;
  const { id } = await context.params;
  // O id é validado antes de abrir transação ou registrar a idempotência.
  const invalid = invalidRuleIdResponse(id, correlationId);
  if (invalid) return invalid;
  const body = await readJsonObject(request);
  if (body instanceof NextResponse)
    return withSecurityHeaders(body, correlationId);
  const prisma = getPrismaClient();
  const respond = async (tx: Prisma.TransactionClient) => {
    const result = await updateAutomationRule(
      tx,
      user,
      id,
      body,
      correlationId,
    );
    return automationJson(result, correlationId);
  };
  try {
    const response = await withIdempotency(
      request,
      {
        userId: user.id,
        // Uma chave reaproveitada em outra regra nunca devolve esta resposta.
        operation: `PATCH:/api/automation-rules/${id.toLowerCase()}`,
      },
      (transaction) =>
        transaction ? respond(transaction) : prisma.$transaction(respond),
      prisma,
    );
    return withSecurityHeaders(response, correlationId);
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
  const ctx = await automationRoutePrelude(request);
  if (ctx instanceof Response) return ctx;
  const { user, correlationId } = ctx;
  const { id } = await context.params;
  const invalid = invalidRuleIdResponse(id, correlationId);
  if (invalid) return invalid;
  try {
    const result = await getPrismaClient().$transaction((tx) =>
      deleteAutomationRule(tx, user, id, correlationId),
    );
    return automationJson(result, correlationId);
  } catch (error) {
    return automationRuleErrorResponse(
      error,
      correlationId,
      "Não foi possível excluir a regra de automação.",
    );
  }
}
