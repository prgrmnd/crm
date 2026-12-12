import { NextRequest, NextResponse } from "next/server";
import { getActiveSession, SESSION_COOKIE } from "@/lib/auth-service.ts";
import {
  CampaignServiceError,
  createCampaignPreview,
  type CampaignPreviewInput,
} from "@/lib/campaign-service.ts";
import { isValidUuid } from "@/lib/contact-service.ts";
import { getPrismaClient } from "@/lib/prisma.ts";

export async function POST(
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
    console.error("Falha ao validar a sessão na prévia de campanha.", error);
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

  if (!isValidUuid(id)) {
    return NextResponse.json(
      { error: "Lista de contatos inválida." },
      { status: 400 },
    );
  }

  let body: CampaignPreviewInput;
  try {
    body = (await request.json()) as CampaignPreviewInput;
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

  try {
    const preview = await createCampaignPreview(
      getPrismaClient(),
      authenticatedUser,
      id,
      body,
    );
    return NextResponse.json(preview, { status: 201 });
  } catch (error) {
    if (error instanceof CampaignServiceError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status },
      );
    }
    console.error("Falha ao gerar prévia de campanha.", error);
    return NextResponse.json(
      { error: "Não foi possível gerar a prévia da campanha." },
      { status: 500 },
    );
  }
}
