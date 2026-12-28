import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@/generated/prisma/client.ts";
import { NextResponse } from "next/server";
import { getPrismaClient } from "@/lib/prisma.ts";

const IDEMPOTENCY_KEY_HEADER = "idempotency-key";
const RETENTION_MS = 24 * 60 * 60 * 1000;

type TransactionClient = Prisma.TransactionClient;
type Handler = (transaction?: TransactionClient) => Promise<Response>;

interface IdempotencyOptions {
  userId: string;
  operation: string;
}

export interface PhasedIdempotencyHandlers<TPrepared, TExternalResult> {
  /**
   * Fase 1 (Transação curta 1): executada na mesma transação que reserva
   * `requisicoes_idempotentes` em estado `processando`. Não deve executar I/O de rede.
   */
  prepare: (transaction: TransactionClient) => Promise<TPrepared>;
  /**
   * Fase 2 (fora de qualquer transação DB): executa I/O externo (ex.: provedor de e-mail).
   * Deve capturar erros esperados e devolvê-los no resultado para que a Fase 3 finalize
   * `requisicoes_idempotentes` e o recurso de domínio de forma consistente.
   */
  execute: (prepared: TPrepared) => Promise<TExternalResult>;
  /**
   * Fase 3 (Transação curta 2): persiste o resultado final na mesma transação que
   * conclui `requisicoes_idempotentes` (`concluida` ou `falha`).
   */
  finalize: (
    prepared: TPrepared,
    externalResult: TExternalResult,
    transaction: TransactionClient,
  ) => Promise<{ response: Response; resourceId?: string | null }>;
}

function cachedResponse(value: Prisma.JsonValue | null): NextResponse {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !("status" in value) ||
    typeof value.status !== "number" ||
    !("body" in value)
  ) {
    throw new Error("Resposta armazenada para idempotência está inválida.");
  }

  const headers = new Headers();
  if ("correlationId" in value && typeof value.correlationId === "string") {
    headers.set("x-correlation-id", value.correlationId);
  }

  return NextResponse.json(value.body, {
    status: value.status,
    headers,
  });
}

function conflict(message: string): NextResponse {
  return NextResponse.json({ error: message }, { status: 409 });
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

function serializeResponse(response: Response): Promise<{
  status: number;
  body: Prisma.JsonValue;
  correlationId?: string;
}> {
  return response
    .clone()
    .json()
    .then((body: Prisma.JsonValue) => {
      const correlationId = response.headers.get("x-correlation-id");
      return {
        status: response.status,
        body,
        ...(correlationId ? { correlationId } : {}),
      };
    });
}

export async function withIdempotency(
  request: Request,
  options: IdempotencyOptions,
  handler: Handler,
  prisma?: PrismaClient,
): Promise<Response> {
  const key = request.headers?.get?.(IDEMPOTENCY_KEY_HEADER) ?? null;
  if (!key) {
    return handler();
  }

  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      key,
    )
  ) {
    return NextResponse.json(
      { error: "A chave de idempotência deve ser um UUID válido." },
      { status: 400 },
    );
  }

  const payload = Buffer.from(await request.clone().arrayBuffer());
  const requestHash = createHash("sha256").update(payload).digest("hex");
  const client = prisma ?? getPrismaClient();
  const uniqueKey = {
    usuarioId_operacao_chave: {
      usuarioId: options.userId,
      operacao: options.operation,
      chave: key,
    },
  };

  try {
    return await client.$transaction(async (transaction) => {
      const existing = await transaction.requisicaoIdempotente.findUnique({
        where: uniqueKey,
      });
      const now = new Date();

      if (existing && existing.expiraEm > now) {
        if (existing.hashRequisicao !== requestHash) {
          return conflict(
            "A chave de idempotência já foi usada com outro conteúdo.",
          );
        }
        if (existing.estado === "processando" || !existing.resposta) {
          return NextResponse.json(
            { error: "A requisição ainda está sendo processada." },
            { status: 409, headers: { "retry-after": "1" } },
          );
        }
        return cachedResponse(existing.resposta);
      }

      if (existing) {
        await transaction.requisicaoIdempotente.deleteMany({
          where: { id: existing.id, expiraEm: { lte: now } },
        });
      }

      const record = await transaction.requisicaoIdempotente.create({
        data: {
          usuarioId: options.userId,
          operacao: options.operation,
          chave: key,
          hashRequisicao: requestHash,
          estado: "processando",
          expiraEm: new Date(now.getTime() + RETENTION_MS),
        },
      });
      const response = await handler(transaction);
      const responseData = await serializeResponse(response);

      await transaction.requisicaoIdempotente.update({
        where: { id: record.id },
        data: {
          estado: responseData.status >= 500 ? "falha" : "concluida",
          resposta: JSON.parse(JSON.stringify(responseData)),
        },
      });

      return new NextResponse(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    });
  } catch (error) {
    if (!isUniqueConstraintError(error)) {
      throw error;
    }

    const existing = await client.requisicaoIdempotente.findUnique({
      where: uniqueKey,
    });
    if (!existing) {
      throw error;
    }
    if (existing.hashRequisicao !== requestHash) {
      return conflict(
        "A chave de idempotência já foi usada com outro conteúdo.",
      );
    }
    if (existing.estado === "processando" || !existing.resposta) {
      return NextResponse.json(
        { error: "A requisição ainda está sendo processada." },
        { status: 409, headers: { "retry-after": "1" } },
      );
    }
    return cachedResponse(existing.resposta);
  }
}

/**
 * Executa um comando idempotente em 3 fases sem I/O de rede dentro de `$transaction`:
 * 1. Transação curta 1: reserva `requisicoes_idempotentes` (`processando`) + `prepare(tx)`.
 * 2. Fora de qualquer transação DB: executa `execute(prepared)`.
 * 3. Transação curta 2: executa `finalize(prepared, externalResult, tx)` e conclui
 *    `requisicoes_idempotentes` (`concluida` ou `falha`).
 */
export async function withPhasedIdempotency<TPrepared, TExternalResult>(
  request: Request,
  options: IdempotencyOptions,
  handlers: PhasedIdempotencyHandlers<TPrepared, TExternalResult>,
  prisma?: PrismaClient,
): Promise<Response> {
  const key = request.headers?.get?.(IDEMPOTENCY_KEY_HEADER) ?? null;
  const client = prisma ?? getPrismaClient();

  if (!key) {
    const prepared = await client.$transaction((transaction) =>
      handlers.prepare(transaction),
    );
    const externalResult = await handlers.execute(prepared);
    const finalized = await client.$transaction((transaction) =>
      handlers.finalize(prepared, externalResult, transaction),
    );
    return finalized.response;
  }

  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      key,
    )
  ) {
    return NextResponse.json(
      { error: "A chave de idempotência deve ser um UUID válido." },
      { status: 400 },
    );
  }

  const payload = Buffer.from(await request.clone().arrayBuffer());
  const requestHash = createHash("sha256").update(payload).digest("hex");
  const uniqueKey = {
    usuarioId_operacao_chave: {
      usuarioId: options.userId,
      operacao: options.operation,
      chave: key,
    },
  };

  type Phase1Outcome =
    | { kind: "replay"; response: NextResponse }
    | { kind: "proceed"; recordId: string; prepared: TPrepared };

  let phase1: Phase1Outcome;
  try {
    phase1 = await client.$transaction(async (transaction) => {
      const existing = await transaction.requisicaoIdempotente.findUnique({
        where: uniqueKey,
      });
      const now = new Date();

      if (existing && existing.expiraEm > now) {
        if (existing.hashRequisicao !== requestHash) {
          return {
            kind: "replay" as const,
            response: conflict(
              "A chave de idempotência já foi usada com outro conteúdo.",
            ),
          };
        }
        if (existing.estado === "processando" || !existing.resposta) {
          return {
            kind: "replay" as const,
            response: NextResponse.json(
              { error: "A requisição ainda está sendo processada." },
              { status: 409, headers: { "retry-after": "1" } },
            ),
          };
        }
        return {
          kind: "replay" as const,
          response: cachedResponse(existing.resposta),
        };
      }

      if (existing) {
        await transaction.requisicaoIdempotente.deleteMany({
          where: { id: existing.id, expiraEm: { lte: now } },
        });
      }

      const record = await transaction.requisicaoIdempotente.create({
        data: {
          usuarioId: options.userId,
          operacao: options.operation,
          chave: key,
          hashRequisicao: requestHash,
          estado: "processando",
          expiraEm: new Date(now.getTime() + RETENTION_MS),
        },
      });

      const prepared = await handlers.prepare(transaction);
      return {
        kind: "proceed" as const,
        recordId: record.id,
        prepared,
      };
    });
  } catch (error) {
    if (!isUniqueConstraintError(error)) {
      throw error;
    }

    const existing = await client.requisicaoIdempotente.findUnique({
      where: uniqueKey,
    });
    if (!existing || existing.expiraEm <= new Date()) {
      throw error;
    }
    if (existing.hashRequisicao !== requestHash) {
      return conflict(
        "A chave de idempotência já foi usada com outro conteúdo.",
      );
    }
    if (existing.estado === "processando" || !existing.resposta) {
      return NextResponse.json(
        { error: "A requisição ainda está sendo processada." },
        { status: 409, headers: { "retry-after": "1" } },
      );
    }
    return cachedResponse(existing.resposta);
  }

  if (phase1.kind === "replay") {
    return phase1.response;
  }

  // Fase 2: execução externa fora de qualquer transação DB.
  const externalResult = await handlers.execute(phase1.prepared);

  // Fase 3: transação curta para persistir resultado e concluir idempotência.
  return client.$transaction(async (transaction) => {
    const { response, resourceId } = await handlers.finalize(
      phase1.prepared,
      externalResult,
      transaction,
    );
    const responseData = await serializeResponse(response);

    await transaction.requisicaoIdempotente.update({
      where: { id: phase1.recordId },
      data: {
        estado: responseData.status >= 500 ? "falha" : "concluida",
        ...(resourceId ? { recursoId: resourceId } : {}),
        resposta: JSON.parse(JSON.stringify(responseData)),
      },
    });

    return new NextResponse(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  });
}
