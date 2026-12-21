import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE } from "@/lib/auth-service.ts";
import { getImportBatch } from "@/lib/import-service.ts";
import { ImportError } from "@/lib/import/index.ts";
import {
  databaseNotConfigured,
  requireSession,
  resolveCorrelationId,
} from "@/lib/list-route-helpers.ts";
import { getPrismaClient } from "@/lib/prisma.ts";

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function GET(request: NextRequest, context: RouteContext) {
  const correlationId = resolveCorrelationId(request);
  if (!request.cookies.get(SESSION_COOKIE)?.value) {
    return NextResponse.json(
      { error: "Sua sessão expirou. Entre novamente.", correlationId },
      { status: 401, headers: { "x-correlation-id": correlationId } },
    );
  }
  if (!process.env.DATABASE_URL) {
    const res = databaseNotConfigured();
    res.headers.set("x-correlation-id", correlationId);
    return res;
  }

  const actor = await requireSession(request);
  if (actor instanceof NextResponse) {
    actor.headers.set("x-correlation-id", correlationId);
    return actor;
  }

  try {
    const { id } = await context.params;
    const batch = await getImportBatch(getPrismaClient(), id);
    return NextResponse.json(
      { import: batch },
      {
        headers: {
          "x-correlation-id": correlationId,
          "cache-control": "no-store",
        },
      },
    );
  } catch (error) {
    if (error instanceof ImportError) {
      return NextResponse.json(
        { error: error.message, code: error.code, correlationId },
        {
          status: error.status,
          headers: { "x-correlation-id": correlationId },
        },
      );
    }
    console.error("Não foi possível consultar o status da importação.", error);
    return NextResponse.json(
      {
        error: "Não foi possível consultar o status da importação.",
        correlationId,
      },
      { status: 500, headers: { "x-correlation-id": correlationId } },
    );
  }
}
