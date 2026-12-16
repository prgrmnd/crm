import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import {
  EmailWebhookError,
  processEmailWebhook,
} from "@/lib/email-webhook-service.ts";

const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;

/**
 * POST /api/webhooks/email — recebe eventos assinados de entrega/falha do
 * provedor de e-mail e aplica atualizações idempotentes (`aceito`, `entregue`,
 * `falha`). Liberada de CSRF de navegador em `src/proxy.ts` por exigir
 * assinatura criptográfica HMAC-SHA256.
 */
export async function POST(request: NextRequest) {
  const correlationId = randomUUID();
  const contentLength = Number.parseInt(
    request.headers.get("content-length") ?? "",
    10,
  );
  if (Number.isFinite(contentLength) && contentLength > MAX_WEBHOOK_BODY_BYTES) {
    return NextResponse.json(
      {
        error: "Payload do webhook excede o limite permitido.",
        code: "PAYLOAD_TOO_LARGE",
        correlationId,
      },
      {
        status: 413,
        headers: {
          "cache-control": "no-store",
          "x-correlation-id": correlationId,
        },
      },
    );
  }

  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch {
    return NextResponse.json(
      {
        error: "Não foi possível ler o corpo do webhook.",
        code: "INVALID_WEBHOOK_PAYLOAD",
        correlationId,
      },
      {
        status: 400,
        headers: {
          "cache-control": "no-store",
          "x-correlation-id": correlationId,
        },
      },
    );
  }

  if (Buffer.byteLength(rawBody, "utf8") > MAX_WEBHOOK_BODY_BYTES) {
    return NextResponse.json(
      {
        error: "Payload do webhook excede o limite permitido.",
        code: "PAYLOAD_TOO_LARGE",
        correlationId,
      },
      {
        status: 413,
        headers: {
          "cache-control": "no-store",
          "x-correlation-id": correlationId,
        },
      },
    );
  }

  try {
    const result = await processEmailWebhook({
      rawBody,
      headers: request.headers,
    });
    return NextResponse.json(
      {
        ok: true,
        ...result,
        correlationId,
      },
      {
        status: 200,
        headers: {
          "cache-control": "no-store",
          "x-correlation-id": correlationId,
        },
      },
    );
  } catch (error) {
    if (error instanceof EmailWebhookError) {
      return NextResponse.json(
        {
          error: error.message,
          code: error.code,
          correlationId,
        },
        {
          status: error.status,
          headers: {
            "cache-control": "no-store",
            "x-correlation-id": correlationId,
          },
        },
      );
    }

    console.error(
      `Erro inesperado no webhook de e-mail | correlationId=${correlationId}`,
    );
    return NextResponse.json(
      {
        error: "Erro interno ao processar webhook de e-mail.",
        code: "INTERNAL_ERROR",
        correlationId,
      },
      {
        status: 500,
        headers: {
          "cache-control": "no-store",
          "x-correlation-id": correlationId,
        },
      },
    );
  }
}
