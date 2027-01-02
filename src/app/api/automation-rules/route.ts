import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@/generated/prisma/client.ts";
import { withIdempotency } from "@/lib/idempotency-service.ts";
import { getPrismaClient } from "@/lib/prisma.ts";
import { readJsonObject } from "@/lib/list-route-helpers.ts";
import {
  createAutomationRule,
  listAutomationRules,
} from "@/lib/automation-rule-service.ts";
import {
  automationJson,
  automationRoutePrelude,
  automationRuleErrorResponse,
  withSecurityHeaders,
} from "@/lib/automation-rule-route-helpers.ts";

/** GET /api/automation-rules?event=&status=&q= — catálogo de regras (PB-034). */
export async function GET(request: NextRequest) {
  const ctx = await automationRoutePrelude(request);
  if (ctx instanceof Response) return ctx;
  const { correlationId } = ctx;
  const params = request.nextUrl.searchParams;
  try {
    const rules = await listAutomationRules(getPrismaClient(), {
      event: params.get("event"),
      status: params.get("status"),
      q: params.get("q"),
    });
    return automationJson({ rules }, correlationId);
  } catch (error) {
    return automationRuleErrorResponse(
      error,
      correlationId,
      "Não foi possível carregar as regras de automação.",
    );
  }
}

/** POST /api/automation-rules — cria regra em rascunho (PB-034). */
export async function POST(request: NextRequest) {
  const ctx = await automationRoutePrelude(request);
  if (ctx instanceof Response) return ctx;
  const { user, correlationId } = ctx;
  const body = await readJsonObject(request);
  if (body instanceof NextResponse)
    return withSecurityHeaders(body, correlationId);
  const prisma = getPrismaClient();
  // Erros de regra escapam do withIdempotency para provocar rollback.
  const respond = async (tx: Prisma.TransactionClient) => {
    const rule = await createAutomationRule(tx, user, body, correlationId);
    return automationJson({ rule }, correlationId, { status: 201 });
  };
  try {
    const response = await withIdempotency(
      request,
      { userId: user.id, operation: "POST:/api/automation-rules" },
      (transaction) =>
        transaction ? respond(transaction) : prisma.$transaction(respond),
      prisma,
    );
    return withSecurityHeaders(response, correlationId);
  } catch (error) {
    return automationRuleErrorResponse(
      error,
      correlationId,
      "Não foi possível salvar a regra de automação.",
    );
  }
}
