import { NextRequest, NextResponse } from "next/server";
import { withIdempotency } from "@/lib/idempotency-service.ts";
import { getPrismaClient } from "@/lib/prisma.ts";
import { createContactList, listContactLists } from "@/lib/list-service.ts";
import {
  databaseNotConfigured,
  listErrorResponse,
  readJsonObject,
  requireSession,
  resolveCorrelationId,
} from "@/lib/list-route-helpers.ts";
import type { Prisma } from "@/generated/prisma/client.ts";

/** GET /api/lists?q=&category=&status=ativa|arquivada|todas — catálogo (PB-022). */
export async function GET(request: NextRequest) {
  const user = await requireSession(request);
  if (user instanceof NextResponse) return user;
  if (!process.env.DATABASE_URL) return databaseNotConfigured();
  const params = request.nextUrl.searchParams;
  try {
    const lists = await listContactLists(getPrismaClient(), {
      q: params.get("q"),
      category: params.get("category"),
      status: params.get("status"),
    });
    return NextResponse.json(
      { lists },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return listErrorResponse(
      error,
      resolveCorrelationId(request),
      "Não foi possível carregar as listas.",
    );
  }
}

/** POST /api/lists — cria lista `{ name, category?, description? }`. */
export async function POST(request: NextRequest) {
  const user = await requireSession(request);
  if (user instanceof NextResponse) return user;
  if (!process.env.DATABASE_URL) return databaseNotConfigured();
  const body = await readJsonObject(request);
  if (body instanceof NextResponse) return body;
  const correlationId = resolveCorrelationId(request);
  const prisma = getPrismaClient();

  // Erros de regra (ex.: 409 de nome duplicado) são propagados para fora de
  // withIdempotency: a transação, já abortada pelo 23505, sofre rollback antes
  // da resposta, sem tentar gravar a requisição idempotente nela.
  const respond = async (tx: Prisma.TransactionClient) => {
    const list = await createContactList(tx, user, body, correlationId);
    return NextResponse.json(
      { list },
      { status: 201, headers: { "x-correlation-id": correlationId } },
    );
  };

  try {
    return await withIdempotency(
      request,
      { userId: user.id, operation: "POST:/api/lists" },
      (transaction) =>
        transaction ? respond(transaction) : prisma.$transaction(respond),
      prisma,
    );
  } catch (error) {
    return listErrorResponse(
      error,
      correlationId,
      "Não foi possível criar a lista.",
    );
  }
}
