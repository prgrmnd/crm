import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@/generated/prisma/client.ts";
import { withIdempotency } from "@/lib/idempotency-service.ts";
import { getPrismaClient } from "@/lib/prisma.ts";
import { readJsonObject } from "@/lib/list-route-helpers.ts";
import { setAutomationRuleStatus } from "@/lib/automation-rule-service.ts";
import {
  automationJson,
  automationRoutePrelude,
  automationRuleErrorResponse,
  invalidRuleIdResponse,
  withSecurityHeaders,
} from "@/lib/automation-rule-route-helpers.ts";

type Context = { params: Promise<{ id: string }> };

/**
 * PATCH /api/automation-rules/:id/status — ativação explícita não retroativa
 * (`ativa`) ou pausa com cancelamento de pendentes (`pausada`) (PB-036).
 */
export async function PATCH(request: NextRequest, context: Context) {
  const ctx = await automationRoutePrelude(request);
  if (ctx instanceof Response) return ctx;
  const { user, correlationId } = ctx;
  const { id } = await context.params;
  // O id é validado antes de ler o JSON ou registrar a chave de idempotência.
  const invalid = invalidRuleIdResponse(id, correlationId);
  if (invalid) return invalid;
  const body = await readJsonObject(request);
  if (body instanceof NextResponse)
    return withSecurityHeaders(body, correlationId);
  const prisma = getPrismaClient();
  const respond = async (tx: Prisma.TransactionClient) => {
    const result = await setAutomationRuleStatus(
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
        operation: `PATCH:/api/automation-rules/${id.toLowerCase()}/status`,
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
      "Não foi possível alterar o status da regra de automação.",
    );
  }
}
