import { NextRequest, NextResponse } from "next/server";
import type { AuthenticatedUser } from "./auth-service.ts";
import { SESSION_COOKIE } from "./auth-service.ts";
import { AutomationRuleError, isStrictUuid } from "./automation-rule-service.ts";
import {
  databaseNotConfigured,
  requireSession,
  resolveCorrelationId,
} from "./list-route-helpers.ts";

/** Anexa os cabeçalhos obrigatórios a qualquer resposta das rotas da PB-034. */
export function withSecurityHeaders<T extends Response>(
  response: T,
  correlationId: string,
): T {
  response.headers.set("cache-control", "private, no-store");
  response.headers.set("x-correlation-id", correlationId);
  return response;
}

export function automationJson(
  body: unknown,
  correlationId: string,
  init: { status?: number } = {},
) {
  return withSecurityHeaders(NextResponse.json(body, init), correlationId);
}

/**
 * Pré-checagens na ordem homologada: 401 sem cookie de sessão, 503 sem banco
 * configurado e só então a validação da sessão no PostgreSQL.
 */
export async function automationRoutePrelude(
  request: NextRequest,
): Promise<
  { user: AuthenticatedUser; correlationId: string } | Response
> {
  const correlationId = resolveCorrelationId(request);
  if (!request.cookies.get(SESSION_COOKIE)?.value)
    return automationJson(
      { error: "Sua sessão expirou. Entre novamente.", correlationId },
      correlationId,
      { status: 401 },
    );
  if (!process.env.DATABASE_URL)
    return withSecurityHeaders(databaseNotConfigured(), correlationId);
  const user = await requireSession(request);
  if (user instanceof NextResponse)
    return withSecurityHeaders(user, correlationId);
  return { user, correlationId };
}

/** Valida o `:id` antes de qualquer transação ou registro de idempotência. */
export function invalidRuleIdResponse(id: unknown, correlationId: string) {
  if (isStrictUuid(id)) return null;
  return automationJson(
    {
      error: "Identificador de regra inválido.",
      code: "INVALID_RULE_ID",
      correlationId,
    },
    correlationId,
    { status: 400 },
  );
}

/** Converte erros de regra e de banco em respostas HTTP (PB-034). */
export function automationRuleErrorResponse(
  error: unknown,
  correlationId: string,
  fallback: string,
) {
  if (error instanceof AutomationRuleError)
    return automationJson(
      {
        error: error.message,
        code: error.code,
        ...(error.details ? { details: error.details } : {}),
        correlationId,
      },
      correlationId,
      { status: error.status },
    );
  const code =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "";
  const message = error instanceof Error ? error.message : "";
  if (code === "P2002")
    return automationJson(
      {
        error: "Registro duplicado. Atualize e tente novamente.",
        code: "CONFLICT",
        correlationId,
      },
      correlationId,
      { status: 409 },
    );
  if (code === "P2034")
    return automationJson(
      {
        error: "Conflito de atualização. Atualize e tente novamente.",
        code: "CONFLICT",
        correlationId,
      },
      correlationId,
      { status: 409 },
    );
  // Violação de CHECK/trigger do banco (ex.: classificação fixa da origem).
  if (code === "P2010" || message.includes("23514"))
    return automationJson(
      {
        error: "Os dados da regra não respeitam as restrições do cadastro.",
        code: "INVALID_RULE",
        correlationId,
      },
      correlationId,
      { status: 400 },
    );
  console.error(fallback, error);
  return automationJson({ error: fallback, correlationId }, correlationId, {
    status: 500,
  });
}
