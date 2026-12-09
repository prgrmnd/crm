import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getActiveSession, SESSION_COOKIE } from "@/lib/auth-service.ts";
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
 * captação (PB-012). Corpo: `{ stage: 0..3, version: number }`. A versão lida
 * pelo operador é obrigatória (optimistic locking); divergência retorna 409.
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
    body = (await request.json()) as Record<string, unknown>;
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
  try {
    const contact = await getPrismaClient().$transaction((tx) =>
      moveContactStageInDatabase(
        tx,
        authenticatedUser,
        id,
        { stage: body.stage, version: body.version },
        correlationId,
      ),
    );
    return NextResponse.json(
      { contact },
      { headers: { "x-correlation-id": correlationId } },
    );
  } catch (error) {
    if (error instanceof ContactServiceError) {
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
    console.error("Falha ao mover a etapa do contato.", error);
    return NextResponse.json(
      { error: "Não foi possível mover a etapa do contato.", correlationId },
      { status: 500, headers: { "x-correlation-id": correlationId } },
    );
  }
}
