import { NextRequest, NextResponse } from "next/server";
import { getActiveSession, SESSION_COOKIE } from "@/lib/auth-service.ts";
import { getCampaignById } from "@/lib/campaign-service.ts";
import { isValidUuid } from "@/lib/contact-service.ts";
import { getPrismaClient } from "@/lib/prisma.ts";

export async function GET(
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
    console.error("Falha ao validar a sessão ao consultar campanha.", error);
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
      { error: "Identificador de campanha inválido." },
      { status: 400 },
    );
  }

  try {
    const campaign = await getCampaignById(getPrismaClient(), id);
    if (!campaign) {
      return NextResponse.json(
        { error: "Campanha não encontrada." },
        { status: 404 },
      );
    }
    return NextResponse.json({ campaign });
  } catch (error) {
    console.error("Falha ao consultar campanha.", error);
    return NextResponse.json(
      { error: "Não foi possível consultar a campanha." },
      { status: 500 },
    );
  }
}
