import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import {
  getActiveSession,
  SESSION_COOKIE,
  type AuthenticatedUser,
} from "@/lib/auth-service.ts";
import { STRICT_UUID_REGEX } from "@/lib/contact-service.ts";
import { ListServiceError } from "@/lib/list-service.ts";

export function resolveCorrelationId(request: NextRequest): string {
  const requested = request.headers?.get?.("x-correlation-id");
  return requested && STRICT_UUID_REGEX.test(requested)
    ? requested
    : randomUUID();
}

/** Sessão ativa ou resposta 401/500 pronta para devolver. */
export async function requireSession(
  request: NextRequest,
): Promise<AuthenticatedUser | NextResponse> {
  try {
    const user = await getActiveSession(
      request.cookies.get(SESSION_COOKIE)?.value,
      true,
    );
    if (user) return user;
    return NextResponse.json(
      { error: "Sua sessão expirou. Entre novamente." },
      { status: 401 },
    );
  } catch (error) {
    console.error("Falha ao validar a sessão nas listas.", error);
    return NextResponse.json(
      { error: "Não foi possível validar sua sessão." },
      { status: 500 },
    );
  }
}

export async function readJsonObject(
  request: NextRequest,
): Promise<Record<string, unknown> | NextResponse> {
  try {
    const body = (await request.clone().json()) as unknown;
    if (body && typeof body === "object" && !Array.isArray(body)) {
      return body as Record<string, unknown>;
    }
  } catch {
    // corpo inválido
  }
  return NextResponse.json({ error: "Requisição inválida." }, { status: 400 });
}

export function listErrorResponse(
  error: unknown,
  correlationId: string,
  fallback: string,
): NextResponse {
  if (error instanceof ListServiceError) {
    return NextResponse.json(
      { error: error.message, code: error.code, correlationId },
      { status: error.status, headers: { "x-correlation-id": correlationId } },
    );
  }
  console.error(fallback, error);
  return NextResponse.json(
    { error: fallback, correlationId },
    { status: 500, headers: { "x-correlation-id": correlationId } },
  );
}

/** Sem banco configurado o front-end mantém as listas locais de demonstração. */
export function databaseNotConfigured(): NextResponse {
  return NextResponse.json(
    {
      error: "Banco de dados não configurado.",
      code: "DATABASE_NOT_CONFIGURED",
    },
    { status: 503 },
  );
}
