import { NextRequest, NextResponse } from "next/server";
import { getPrismaClient } from "@/lib/prisma.ts";
import {
  databaseNotConfigured,
  requireSession,
  resolveCorrelationId,
} from "@/lib/list-route-helpers.ts";
import { automationRuleOptions } from "@/lib/automation-rule-service.ts";
import { automationRuleErrorResponse } from "@/lib/automation-rule-route-helpers.ts";

/** GET /api/automation-rules/options — eventos, origens e etapas (PB-034). */
export async function GET(request: NextRequest) {
  const user = await requireSession(request);
  if (user instanceof NextResponse) return user;
  if (!process.env.DATABASE_URL) return databaseNotConfigured();
  const correlationId = resolveCorrelationId(request);
  try {
    return NextResponse.json(await automationRuleOptions(getPrismaClient()), {
      headers: {
        "cache-control": "no-store",
        "x-correlation-id": correlationId,
      },
    });
  } catch (error) {
    return automationRuleErrorResponse(
      error,
      correlationId,
      "Não foi possível carregar as opções das regras.",
    );
  }
}
