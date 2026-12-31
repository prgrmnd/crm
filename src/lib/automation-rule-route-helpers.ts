import { NextResponse } from "next/server";
import { AutomationRuleError } from "./automation-rule-service.ts";

/** Converte erros de regra e de constraint em respostas HTTP (PB-034). */
export function automationRuleErrorResponse(
  error: unknown,
  correlationId: string,
  fallback: string,
) {
  const headers = { "x-correlation-id": correlationId };
  if (error instanceof AutomationRuleError)
    return NextResponse.json(
      {
        error: error.message,
        code: error.code,
        ...(error.details ? { details: error.details } : {}),
        correlationId,
      },
      { status: error.status, headers },
    );
  const code =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "";
  const message = error instanceof Error ? error.message : "";
  // Violação de CHECK/trigger do banco (ex.: classificação fixa da origem).
  if (code === "P2010" || message.includes("23514"))
    return NextResponse.json(
      {
        error: "Os dados da regra não respeitam as restrições do cadastro.",
        code: "INVALID_RULE",
        correlationId,
      },
      { status: 400, headers },
    );
  if (code === "P2034")
    return NextResponse.json(
      {
        error: "Conflito de atualização. Atualize e tente novamente.",
        code: "CONFLICT",
        correlationId,
      },
      { status: 409, headers },
    );
  console.error(fallback, error);
  return NextResponse.json(
    { error: fallback, correlationId },
    { status: 500, headers },
  );
}
