import { NextRequest, NextResponse } from "next/server";
import { resolveCorrelationId } from "@/lib/list-route-helpers.ts";
import { configurationSession } from "@/lib/post-registration-http.ts";
import { getPrismaClient } from "@/lib/prisma.ts";
export async function GET(request: NextRequest) {
  const correlationId = resolveCorrelationId(request);
  const user = await configurationSession(request, correlationId);
  if (user instanceof NextResponse) return user;
  const headers = {
    "cache-control": "private, no-store",
    "x-correlation-id": correlationId,
  };
  if (user.profile !== "administrador")
    return NextResponse.json(
      { error: "Acesso restrito a administradores." },
      { status: 403, headers },
    );
  try {
    const db = getPrismaClient();
    const [origins, stages, owners, lists] = await db.$transaction([
      db.origem.findMany({
        where: { ativo: true },
        select: { id: true, nome: true, classificacaoFixa: true },
        orderBy: [{ nome: "asc" }, { id: "asc" }],
      }),
      db.etapaCaptacao.findMany({
        select: { id: true, nome: true },
        orderBy: { ordem: "asc" },
      }),
      db.usuario.findMany({
        where: { ativo: true },
        select: { id: true, nome: true },
        orderBy: [{ nome: "asc" }, { id: "asc" }],
      }),
      db.listaContato.findMany({
        where: { situacao: "ativa" },
        select: { id: true, nome: true },
        orderBy: [{ nome: "asc" }, { id: "asc" }],
      }),
    ]);
    return NextResponse.json({ origins, stages, owners, lists }, { headers });
  } catch {
    return NextResponse.json(
      { error: "Não foi possível carregar as opções." },
      { status: 500, headers },
    );
  }
}
