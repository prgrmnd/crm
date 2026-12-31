import { NextRequest } from "next/server";
import { getPrismaClient } from "@/lib/prisma.ts";
import { automationRuleOptions } from "@/lib/automation-rule-service.ts";
import {
  automationJson,
  automationRoutePrelude,
  automationRuleErrorResponse,
} from "@/lib/automation-rule-route-helpers.ts";

/** GET /api/automation-rules/options — eventos, origens e etapas (PB-034). */
export async function GET(request: NextRequest) {
  const ctx = await automationRoutePrelude(request);
  if (ctx instanceof Response) return ctx;
  const { correlationId } = ctx;
  try {
    return automationJson(
      await automationRuleOptions(getPrismaClient()),
      correlationId,
    );
  } catch (error) {
    return automationRuleErrorResponse(
      error,
      correlationId,
      "Não foi possível carregar as opções das regras.",
    );
  }
}
