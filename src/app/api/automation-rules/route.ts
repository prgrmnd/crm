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
  createAutomationRule,
  listAutomationRules,
} from "@/lib/automation-rule-service.ts";
import { automationRuleErrorResponse } from "@/lib/automation-rule-route-helpers.ts";

/** GET /api/automation-rules?event=&status=&q= — catálogo de regras (PB-034). */
export async function GET(request: NextRequest) {
  const user = await requireSession(request);
  if (user instanceof NextResponse) return user;
  if (!process.env.DATABASE_URL) return databaseNotConfigured();
  const correlationId = resolveCorrelationId(request);
  const params = request.nextUrl.searchParams;
  try {
    const rules = await listAutomationRules(getPrismaClient(), {
      event: params.get("event"),
      status: params.get("status"),
      q: params.get("q"),
    });
    return NextResponse.json(
      { rules },
      {
        headers: {
          "cache-control": "no-store",
          "x-correlation-id": correlationId,
        },
      },
    );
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
  const user = await requireSession(request);
  if (user instanceof NextResponse) return user;
  if (!process.env.DATABASE_URL) return databaseNotConfigured();
  const body = await readJsonObject(request);
  if (body instanceof NextResponse) return body;
  const correlationId = resolveCorrelationId(request);
  const prisma = getPrismaClient();
  // Erros de regra escapam do withIdempotency para provocar rollback.
  const respond = async (tx: Prisma.TransactionClient) => {
    const rule = await createAutomationRule(tx, user, body, correlationId);
    return NextResponse.json(
      { rule },
      { status: 201, headers: { "x-correlation-id": correlationId } },
    );
  };
  try {
    return await withIdempotency(
      request,
      { userId: user.id, operation: "POST:/api/automation-rules" },
      (transaction) =>
        transaction ? respond(transaction) : prisma.$transaction(respond),
      prisma,
    );
  } catch (error) {
    return automationRuleErrorResponse(
      error,
      correlationId,
      "Não foi possível salvar a regra de automação.",
    );
  }
}
