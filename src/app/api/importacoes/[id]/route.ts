import { NextRequest, NextResponse } from "next/server";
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
  if (!process.env.DATABASE_URL) return databaseNotConfigured();
  const actor = await requireSession(request);
  if (actor instanceof NextResponse) return actor;

  const correlationId = resolveCorrelationId(request);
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
