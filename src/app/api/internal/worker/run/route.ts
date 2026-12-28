import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getPrismaClient } from "@/lib/prisma.ts";
import {
  createStructuredLogger,
  runWorkerCycle,
  WORKER_DEFAULT_BATCH_SIZE,
  WORKER_DEFAULT_LEASE_MS,
} from "@/lib/worker-service.ts";
import { OUTBOX_DEFAULT_BATCH_LIMIT } from "@/lib/outbox-relay-service.ts";

const MAX_BODY_BYTES = 8 * 1024;

function jsonResponse(
  body: Record<string, unknown>,
  status: number,
  correlationId: string,
) {
  return NextResponse.json(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-correlation-id": correlationId,
    },
  });
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function extractPresentedSecret(request: NextRequest): string | null {
  const auth = request.headers.get("authorization")?.trim();
  if (auth) {
    const match = /^Bearer\s+(.+)$/i.exec(auth);
    if (match?.[1]?.trim()) return match[1].trim();
  }
  const headerSecret = request.headers.get("x-worker-secret")?.trim();
  if (headerSecret) return headerSecret;
  return null;
}

function secretsMatch(presented: string, expected: string): boolean {
  return timingSafeEqual(sha256(presented), sha256(expected));
}

function parseOptionalInt(
  value: unknown,
  min: number,
  max: number,
  label: string,
): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${label} deve ser um inteiro entre ${min} e ${max}.`);
  }
  return value;
}

/**
 * POST /api/internal/worker/run — acionador HTTP protegido por segredo
 * dedicado (`CRM_WORKER_SECRET`) para executar um ciclo completo do worker e
 * agendador (Outbox, Recorrências, Importação e Inadimplência) em ambientes
 * serverless/cron sem sessão de navegador.
 */
export async function POST(request: NextRequest) {
  const correlationId = randomUUID();
  const configuredSecret = process.env.CRM_WORKER_SECRET?.trim();

  if (!configuredSecret) {
    return jsonResponse(
      {
        error: "Agendador HTTP do worker não está configurado no ambiente.",
        code: "WORKER_NOT_CONFIGURED",
        correlationId,
      },
      503,
      correlationId,
    );
  }

  const presentedSecret = extractPresentedSecret(request);
  if (!presentedSecret || !secretsMatch(presentedSecret, configuredSecret)) {
    return jsonResponse(
      {
        error: "Credencial do worker ausente ou inválida.",
        code: "UNAUTHORIZED",
        correlationId,
      },
      401,
      correlationId,
    );
  }

  if (!process.env.DATABASE_URL?.trim()) {
    return jsonResponse(
      {
        error: "Banco de dados não configurado no ambiente.",
        code: "DATABASE_NOT_CONFIGURED",
        correlationId,
      },
      503,
      correlationId,
    );
  }

  const contentLength = Number.parseInt(
    request.headers.get("content-length") ?? "",
    10,
  );
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return jsonResponse(
      {
        error: "Payload da requisição excede o limite permitido.",
        code: "PAYLOAD_TOO_LARGE",
        correlationId,
      },
      413,
      correlationId,
    );
  }

  let body: Record<string, unknown> = {};
  const rawBody = await request.text().catch(() => "");
  if (Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) {
    return jsonResponse(
      {
        error: "Payload da requisição excede o limite permitido.",
        code: "PAYLOAD_TOO_LARGE",
        correlationId,
      },
      413,
      correlationId,
    );
  }

  if (rawBody.trim().length > 0) {
    try {
      const parsed = JSON.parse(rawBody);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return jsonResponse(
          {
            error: "Corpo JSON inválido; informe um objeto opcional de parâmetros.",
            code: "INVALID_PAYLOAD",
            correlationId,
          },
          400,
          correlationId,
        );
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return jsonResponse(
        {
          error: "Corpo JSON malformado.",
          code: "INVALID_PAYLOAD",
          correlationId,
        },
        400,
        correlationId,
      );
    }
  }

  let batchSize: number | undefined;
  let outboxBatchSize: number | undefined;
  let leaseMs: number | undefined;
  try {
    batchSize = parseOptionalInt(body.batchSize, 1, 100, "batchSize");
    outboxBatchSize = parseOptionalInt(
      body.outboxBatchSize,
      1,
      100,
      "outboxBatchSize",
    );
    leaseMs = parseOptionalInt(body.leaseMs, 1_000, 3_600_000, "leaseMs");
  } catch (error) {
    return jsonResponse(
      {
        error: error instanceof Error ? error.message : "Parâmetros inválidos.",
        code: "INVALID_PARAMETERS",
        correlationId,
      },
      400,
      correlationId,
    );
  }

  const workerId = `http-cron-${correlationId.slice(0, 8)}`;
  const logger = createStructuredLogger(workerId);

  try {
    const prisma = getPrismaClient();
    const result = await runWorkerCycle(prisma, {
      workerId,
      correlationId,
      signal: request.signal,
      batchSize: batchSize ?? WORKER_DEFAULT_BATCH_SIZE,
      outboxBatchSize: outboxBatchSize ?? OUTBOX_DEFAULT_BATCH_LIMIT,
      leaseMs: leaseMs ?? WORKER_DEFAULT_LEASE_MS,
      logger,
    });

    return jsonResponse(
      {
        ok: true,
        workerId: result.workerId,
        correlationId: result.correlationId,
        durationMs: result.durationMs,
        outbox: {
          recovered: result.outbox.recovered,
          claimed: result.outbox.claimed,
          published: result.outbox.published,
          deduplicated: result.outbox.deduplicated,
          failed: result.outbox.failed,
        },
        scheduler: result.scheduler,
        queue: result.queue,
      },
      200,
      correlationId,
    );
  } catch (error) {
    logger.error("worker.http_trigger.error", { erro: error }, correlationId);
    return jsonResponse(
      {
        error: "Erro interno ao executar o ciclo do worker.",
        code: "INTERNAL_ERROR",
        correlationId,
      },
      500,
      correlationId,
    );
  }
}
