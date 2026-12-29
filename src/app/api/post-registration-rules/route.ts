import { NextRequest, NextResponse } from "next/server";
import { getActiveSession, SESSION_COOKIE } from "@/lib/auth-service.ts";
import { databaseNotConfigured } from "@/lib/list-route-helpers.ts";
import { STRICT_UUID_REGEX } from "@/lib/contact-service.ts";
import { getPrismaClient } from "@/lib/prisma.ts";
import { listRules } from "@/lib/post-registration-rule-service.ts";

export async function GET(request: NextRequest) {
  if (!process.env.DATABASE_URL) return databaseNotConfigured();
  try {
    const user = await getActiveSession(
      request.cookies.get(SESSION_COOKIE)?.value,
      false,
    );
    if (!user)
      return NextResponse.json(
        { error: "Sua sessão expirou. Entre novamente." },
        { status: 401 },
      );
    const params = request.nextUrl.searchParams;
    const origin = params.get("originId") ?? undefined;
    const classification = params.get("classification") ?? undefined;
    if (
      [...params.keys()].some(
        (k) =>
          !["originId", "classification"].includes(k) ||
          params.getAll(k).length !== 1,
      ) ||
      (origin !== undefined && !STRICT_UUID_REGEX.test(origin)) ||
      (classification !== undefined &&
        !["inbound", "outbound"].includes(classification))
    )
      return NextResponse.json(
        { error: "Filtros inválidos." },
        { status: 400 },
      );
    const groups = await listRules(
      getPrismaClient(),
      user,
      origin,
      classification,
    );
    return NextResponse.json(
      { groups },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch {
    return NextResponse.json(
      { error: "Não foi possível consultar as regras." },
      { status: 500 },
    );
  }
}
