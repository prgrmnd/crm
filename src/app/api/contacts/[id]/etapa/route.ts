import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@/generated/prisma/client.ts";
import { getActiveSession, SESSION_COOKIE } from "@/lib/auth-service.ts";
import { withIdempotency } from "@/lib/idempotency-service.ts";
import { getPrismaClient } from "@/lib/prisma.ts";
import {
  ContactServiceError,
  moveContactStageInDatabase,
  STRICT_UUID_REGEX,
} from "@/lib/contact-service.ts";

function resolveCorrelationId(request: NextRequest): string {
  const requested = request.headers?.get?.("x-correlation-id");
  return requested && STRICT_UUID_REGEX.test(requested)
    ? requested
    : randomUUID();
}

/**
 * PATCH /api/contacts/:id/etapa — move o contato entre as etapas do funil de
 * captação (PB-012). Corpo: `{ stage: 0..3, version: number, note: string }`.
 * A versão lida pelo operador é obrigatória (optimistic locking); divergência
 * retorna 409. A anotação é obrigatória e a mudança grava histórico e evento
 * de domínio no Outbox na mesma transação (PB-013). Com `Idempotency-Key`, um
 * reenvio do mesmo clique devolve a resposta original sem novo evento.
 */
export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  let authenticatedUser;
  try {
    authenticatedUser = await getActiveSession(
      request.cookies.get(SESSION_COOKIE)?.value,
      true,
    );
  } catch (error) {
    console.error("Falha ao validar a sessão ao mover etapa.", error);
    return NextResponse.json(
      { error: "Não foi possível validar sua sessão." },
      { status: 500 },
    );
  }
  if (!authenticatedUser) {
    return NextResponse.json(
      { error: "Sua sessão expirou. Entre novamente." },
      { status: 401 },
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.clone().json()) as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json(
        { error: "Requisição inválida." },
        { status: 400 },
      );
    }
  } catch {
    return NextResponse.json(
      { error: "Requisição inválida." },
      { status: 400 },
    );
  }

  const correlationId = resolveCorrelationId(request);
  const prisma = getPrismaClient();
  const input = { stage: body.stage, version: body.version, note: body.note };

  const respond = async (tx: Prisma.TransactionClient) => {
    try {
      const contact = await moveContactStageInDatabase(
        tx,
        authenticatedUser,
        id,
        input,
        correlationId,
      );
      return NextResponse.json(
        { contact },
        { headers: { "x-correlation-id": correlationId } },
      );
    } catch (error) {
      if (error instanceof ContactServiceError) {
        // Rejeições de regra não gravam nada; a resposta pode ser memorizada.
        return NextResponse.json(
          {
            error: error.message,
            ...(error.code ? { code: error.code } : {}),
            correlationId,
          },
          {
            status: error.status,
            headers: { "x-correlation-id": correlationId },
          },
        );
      }
      throw error;
    }
  };

  try {
    return await withIdempotency(
      request,
      {
        userId: authenticatedUser.id,
        operation: `PATCH:/api/contacts/${id}/etapa`,
      },
      (transaction) =>
        transaction ? respond(transaction) : prisma.$transaction(respond),
      prisma,
    );
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      // Chave de deduplicação do evento: a mesma movimentação já foi registrada.
      return NextResponse.json(
        {
          error:
            "Esta movimentação já foi registrada. O quadro foi atualizado; confira a etapa atual.",
          code: "VERSION_CONFLICT",
          correlationId,
        },
        { status: 409, headers: { "x-correlation-id": correlationId } },
      );
    }
    console.error("Falha ao mover a etapa do contato.", error);
    return NextResponse.json(
      { error: "Não foi possível mover a etapa do contato.", correlationId },
      { status: 500, headers: { "x-correlation-id": correlationId } },
    );
  }
}
