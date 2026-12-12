import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@/generated/prisma/client.ts";
import { getActiveSession, SESSION_COOKIE } from "@/lib/auth-service.ts";
import { bulkAddContactsToList } from "@/lib/list-contact-service.ts";
import { ContactServiceError, isValidUuid, STRICT_UUID_REGEX } from "@/lib/contact-service.ts";
import { withIdempotency } from "@/lib/idempotency-service.ts";
import { getPrismaClient } from "@/lib/prisma.ts";

function resolveCorrelationId(request: NextRequest): string {
  const requested = request.headers?.get?.("x-correlation-id")?.trim();
  return requested && STRICT_UUID_REGEX.test(requested) ? requested : randomUUID();
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  let authenticatedUser;
  try {
    authenticatedUser = await getActiveSession(request.cookies.get(SESSION_COOKIE)?.value, true);
  } catch (error) {
    console.error("Falha ao validar a sessão da inclusão em lote na lista.", error);
    return NextResponse.json({ error: "Não foi possível validar sua sessão." }, { status: 500 });
  }

  if (!authenticatedUser) {
    return NextResponse.json({ error: "Sua sessão expirou. Entre novamente." }, { status: 401 });
  }

  const { id } = await context.params;
  const correlationId = resolveCorrelationId(request);
  if (!isValidUuid(id)) {
    return NextResponse.json(
      { error: "Identificador de lista inválido." },
      { status: 400, headers: { "x-correlation-id": correlationId } },
    );
  }

  let body: unknown = null;

  try {
    body = await request.clone().json();
  } catch {
    return NextResponse.json(
      { error: "Payload JSON inválido." },
      { status: 400, headers: { "x-correlation-id": correlationId } },
    );
  }

  const prisma = getPrismaClient();

  try {
    return await withIdempotency(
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
  } catch (error) {
    if (error instanceof ContactServiceError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status, headers: { "x-correlation-id": correlationId } },
      );
    }

    const prismaError = error as { code?: string };
    if (prismaError.code === "P2003") {
      return NextResponse.json(
        { error: "Lista ou contato não encontrado." },
        { status: 404, headers: { "x-correlation-id": correlationId } },
      );
    }

    console.error("Falha ao incluir contatos em lote na lista.", error);
    return NextResponse.json(
      { error: "Não foi possível incluir os contatos na lista." },
      { status: 500, headers: { "x-correlation-id": correlationId } },
    );
  }
}
