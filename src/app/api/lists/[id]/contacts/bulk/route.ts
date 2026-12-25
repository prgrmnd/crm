import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@/generated/prisma/client.ts";
import { SESSION_COOKIE } from "@/lib/auth-service.ts";
import { bulkAddContactsToList } from "@/lib/list-contact-service.ts";
import { ContactServiceError, isValidUuid } from "@/lib/contact-service.ts";
import { withIdempotency } from "@/lib/idempotency-service.ts";
import {
  databaseNotConfigured,
  requireSession,
  resolveCorrelationId,
} from "@/lib/list-route-helpers.ts";
import { getPrismaClient } from "@/lib/prisma.ts";

async function requireAuthenticatedDatabase(
  request: NextRequest,
  correlationId: string,
) {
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
  return actor;
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const correlationId = resolveCorrelationId(request);
  const authenticatedUser = await requireAuthenticatedDatabase(
    request,
    correlationId,
  );
  if (authenticatedUser instanceof NextResponse) {
    return authenticatedUser;
  }

  const { id } = await context.params;
  if (!isValidUuid(id)) {
    return NextResponse.json(
      { error: "Identificador de lista inválido.", correlationId },
      { status: 400, headers: { "x-correlation-id": correlationId } },
    );
  }

  let body: unknown = null;

  try {
    body = await request.clone().json();
  } catch {
    return NextResponse.json(
      { error: "Payload JSON inválido.", correlationId },
      { status: 400, headers: { "x-correlation-id": correlationId } },
    );
  }

  const prisma = getPrismaClient();

  try {
    const response = await withIdempotency(
      request,
      {
        userId: authenticatedUser.id,
        operation: `POST:/api/lists/${id}/contacts/bulk`,
      },
      async (transaction) => {
        const execute = (tx: Prisma.TransactionClient) =>
          bulkAddContactsToList(
            tx,
            authenticatedUser,
            id,
            (body ?? {}) as any,
            correlationId,
          );
        const result = transaction
          ? await execute(transaction)
          : await prisma.$transaction(execute);

        return NextResponse.json(result, {
          status: 200,
          headers: { "x-correlation-id": correlationId },
        });
      },
      prisma,
    );
    if (!response.headers.get("x-correlation-id")) {
      response.headers.set("x-correlation-id", correlationId);
    }
    return response;
  } catch (error) {
    if (error instanceof ContactServiceError) {
      return NextResponse.json(
        { error: error.message, code: error.code, correlationId },
        { status: error.status, headers: { "x-correlation-id": correlationId } },
      );
    }

    const prismaError = error as { code?: string };
    if (prismaError.code === "P2003") {
      return NextResponse.json(
        { error: "Lista ou contato não encontrado.", correlationId },
        { status: 404, headers: { "x-correlation-id": correlationId } },
      );
    }

    console.error("Falha ao incluir contatos em lote na lista.", error);
    return NextResponse.json(
      { error: "Não foi possível incluir os contatos na lista.", correlationId },
      { status: 500, headers: { "x-correlation-id": correlationId } },
    );
  }
}
