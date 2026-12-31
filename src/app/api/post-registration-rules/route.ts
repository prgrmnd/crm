import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE } from "@/lib/auth-service.ts";
import {
  databaseNotConfigured,
  requireSession,
  resolveCorrelationId,
} from "@/lib/list-route-helpers.ts";
import { STRICT_UUID_REGEX } from "@/lib/contact-service.ts";
import { getPrismaClient } from "@/lib/prisma.ts";
import { listRules } from "@/lib/post-registration-rule-service.ts";

function withSecurityHeaders(
  response: NextResponse,
  correlationId: string,
): NextResponse {
  response.headers.set("cache-control", "private, no-store");
  response.headers.set("x-correlation-id", correlationId);
  return response;
}

export async function GET(request: NextRequest) {
  const correlationId = resolveCorrelationId(request);
  const headers = {
    "cache-control": "private, no-store",
    "x-correlation-id": correlationId,
  };

  if (!request.cookies.get(SESSION_COOKIE)?.value) {
    return NextResponse.json(
      { error: "Sua sessão expirou. Entre novamente.", correlationId },
      { status: 401, headers },
    );
  }

  if (!process.env.DATABASE_URL) {
    return withSecurityHeaders(databaseNotConfigured(), correlationId);
  }

  const user = await requireSession(request);
  if (user instanceof NextResponse) {
    return withSecurityHeaders(user, correlationId);
  }

  try {
    const params = request.nextUrl.searchParams;
    const origin = params.get("originId") ?? undefined;
    const classification = params.get("classification") ?? undefined;
    if (
      [...params.keys()].some(
        (k) =>
          !["originId", "classification"].includes(k) ||
          params.getAll(k).length !== 1,
      ) ||
      (origin !== undefined && !STRICT_UUID_REGEX.test(origin)) ||
      (classification !== undefined &&
        !["inbound", "outbound"].includes(classification))
    )
      return NextResponse.json(
        { error: "Filtros inválidos.", correlationId },
        { status: 400, headers },
      );
    const groups = await listRules(
      getPrismaClient(),
      user,
      origin,
      classification,
    );
    return NextResponse.json({ groups }, { headers });
  } catch {
    return NextResponse.json(
      { error: "Não foi possível consultar as regras.", correlationId },
      { status: 500, headers },
    );
  }
}

import { configurationRequest } from "@/lib/post-registration-configuration-route.ts";
export async function POST(request: NextRequest) {
  return configurationRequest(request);
}
