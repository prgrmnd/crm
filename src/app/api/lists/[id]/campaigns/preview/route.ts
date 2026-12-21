import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getActiveSession, SESSION_COOKIE } from "@/lib/auth-service.ts";
import {
  CampaignServiceError,
  createCampaignPreview,
  type CampaignPreviewInput,
} from "@/lib/campaign-service.ts";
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

export async function POST(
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
    console.error("Falha ao validar a sessão na prévia de campanha.", error);
    return respond(
      { error: "Não foi possível validar sua sessão." },
      500,
    );
  }

  if (!authenticatedUser) {
    return respond(
      { error: "Sua sessão expirou. Entre novamente." },
      401,
    );
  }

  if (!isValidUuid(id)) {
    return respond({ error: "Lista de contatos inválida." }, 400);
  }

  let body: CampaignPreviewInput;
  try {
    body = (await request.json()) as CampaignPreviewInput;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return respond({ error: "Requisição inválida." }, 400);
    }
  } catch {
    return respond({ error: "Requisição inválida." }, 400);
  }

  try {
    const preview = await createCampaignPreview(
      getPrismaClient(),
      authenticatedUser,
      id,
      body,
    );
    return respond(preview, 201);
  } catch (error) {
    if (error instanceof CampaignServiceError) {
      return respond(
        { error: error.message, code: error.code },
        error.status,
      );
    }
    console.error("Falha ao gerar prévia de campanha.", error);
    return respond(
      { error: "Não foi possível gerar a prévia da campanha." },
      500,
    );
  }
}
