import { NextResponse } from "next/server";
import { MessageHistoryError } from "@/lib/message-history-service.ts";

/** Converte erros do histórico de mensagens em respostas HTTP padronizadas. */
export function messageHistoryErrorResponse(
  error: unknown,
  correlationId: string,
  fallback: string,
): NextResponse {
  if (error instanceof MessageHistoryError) {
    return NextResponse.json(
      { error: error.message, code: error.code, correlationId },
      {
        status: error.status,
        headers: {
          "x-correlation-id": correlationId,
          "cache-control": "no-store",
        },
      },
    );
  }
  console.error(fallback, error);
  return NextResponse.json(
    { error: fallback, correlationId },
    {
      status: 500,
      headers: {
        "x-correlation-id": correlationId,
        "cache-control": "no-store",
      },
    },
  );
}
