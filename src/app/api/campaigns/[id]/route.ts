import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getActiveSession, SESSION_COOKIE } from "@/lib/auth-service.ts";
import { getCampaignById } from "@/lib/campaign-service.ts";
import {
  isValidUuid,
  STRICT_UUID_REGEX,
} from "@/lib/contact-service.ts";
import { getPrismaClient } from "@/lib/prisma.ts";

function resolveCorrelationId(request: NextRequest): string {
  const requested = request.headers?.get?.("x-correlation-id");
  return requested && STRICT_UUID_REGEX.test(requested)
    ? requested
    : randomUUID();
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  const correlationId = resolveCorrelationId(request);
  const respond = (payload: object, status: number) =>
    NextResponse.json(
      { ...payload, correlationId },
      { status, headers: { "x-correlation-id": correlationId } },
    );

  let authenticatedUser;
  try {
    authenticatedUser = await getActiveSession(
      request.cookies.get(SESSION_COOKIE)?.value,
      true,
    );
  } catch (error) {
    console.error("Falha ao validar a sessão ao consultar campanha.", error);
    return respond({ error: "Não foi possível validar sua sessão." }, 500);
  }

  if (!authenticatedUser) {
    return respond({ error: "Sua sessão expirou. Entre novamente." }, 401);
  }

  if (!isValidUuid(id)) {
    return respond(
      { error: "Identificador de campanha inválido." },
      400,
    );
  }

  try {
    const campaign = await getCampaignById(getPrismaClient(), id);
    if (!campaign) {
      return respond({ error: "Campanha não encontrada." }, 404);
    }
    return respond({ campaign }, 200);
  } catch (error) {
    console.error("Falha ao consultar campanha.", error);
    return respond(
      { error: "Não foi possível consultar a campanha." },
      500,
    );
  }
}
