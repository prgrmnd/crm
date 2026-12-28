import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@/generated/prisma/client.ts";
import { SESSION_COOKIE } from "@/lib/auth-service.ts";
import {
  ContactEmailError,
  dispatchPreparedContactEmail,
  finalizeIndividualContactEmail,
  prepareIndividualContactEmail,
  type ContactEmailTx,
  type IndividualEmailInput,
} from "@/lib/contact-email-service.ts";
import { STRICT_UUID_REGEX } from "@/lib/contact-service.ts";
import { withPhasedIdempotency } from "@/lib/idempotency-service.ts";
import { requireSession } from "@/lib/list-route-helpers.ts";
import { getPrismaClient } from "@/lib/prisma.ts";

function resolveCorrelationId(request: NextRequest): string {
  const requested = request.headers?.get?.("x-correlation-id");
  return requested && STRICT_UUID_REGEX.test(requested)
    ? requested
    : randomUUID();
}

function withCorrelationHeader(
  response: Response,
  correlationId: string,
): NextResponse {
  if (
    response instanceof NextResponse &&
    response.headers.get("x-correlation-id") === correlationId
  ) {
    return response;
  }
  const headers = new Headers(response.headers);
  if (!headers.has("x-correlation-id")) {
    headers.set("x-correlation-id", correlationId);
  }
  return new NextResponse(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  }) as unknown as NextResponse;
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const correlationId = resolveCorrelationId(request);
  const { id } = await context.params;

  if (!request.cookies.get(SESSION_COOKIE)?.value) {
    return NextResponse.json(
      { error: "Sua sessão expirou. Entre novamente.", correlationId },
      { status: 401, headers: { "x-correlation-id": correlationId } },
    );
  }

  if (!process.env.DATABASE_URL) {
    return NextResponse.json(
      {
        error: "Banco de dados não configurado.",
        code: "DATABASE_NOT_CONFIGURED",
        correlationId,
      },
      { status: 503, headers: { "x-correlation-id": correlationId } },
    );
  }

  const authenticatedUser = await requireSession(request);
  if (authenticatedUser instanceof NextResponse) {
    return withCorrelationHeader(authenticatedUser, correlationId);
  }

  if (!STRICT_UUID_REGEX.test(id)) {
    return NextResponse.json(
      {
        error: "Identificador de contato inválido.",
        code: "INVALID_CONTACT_ID",
        correlationId,
      },
      { status: 400, headers: { "x-correlation-id": correlationId } },
    );
  }

  let body: IndividualEmailInput;
  try {
    body = (await request.clone().json()) as IndividualEmailInput;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json(
        {
          error: "Requisição inválida.",
          code: "INVALID_PAYLOAD",
          correlationId,
        },
        { status: 400, headers: { "x-correlation-id": correlationId } },
      );
    }
  } catch {
    return NextResponse.json(
      {
        error: "Requisição inválida.",
        code: "INVALID_PAYLOAD",
        correlationId,
      },
      { status: 400, headers: { "x-correlation-id": correlationId } },
    );
  }

  const idempotencyKey = request.headers?.get?.("idempotency-key") ?? null;
  const prisma = getPrismaClient();

  try {
    const response = await withPhasedIdempotency(
      request,
      {
        userId: authenticatedUser.id,
        operation: `POST:/api/contacts/${id}/email`,
      },
      {
        // Fase 1 (Transação curta 1): reserva idempotência ('processando'),
        // trava contatos + preferencias_comunicacao (FOR SHARE) e cria envios ('pendente').
        prepare: (transaction) =>
          prepareIndividualContactEmail({
            tx: transaction as unknown as ContactEmailTx,
            actor: authenticatedUser,
            contactId: id,
            payload: body,
            correlationId,
            idempotencyKey,
          }),

        // Fase 2 (fora de qualquer transação DB): executa I/O de rede no provedor.
        execute: (prepared) => dispatchPreparedContactEmail(prepared),

        // Fase 3 (Transação curta 2): grava envio_tentativas, atualiza envios,
        // registra eventos_auditoria e conclui requisicoes_idempotentes.
        finalize: async (prepared, outcome, transaction) => {
          const result = await finalizeIndividualContactEmail({
            tx: transaction as unknown as ContactEmailTx,
            actor: authenticatedUser,
            prepared,
            outcome,
            correlationId,
          });

          if (!result.dispatched) {
            return {
              resourceId: result.envioId,
              response: NextResponse.json(
                {
                  error:
                    result.errorMessage ||
                    "Não foi possível enviar o e-mail pelo provedor configurado.",
                  code: result.errorCode || "EMAIL_SEND_FAILED",
                  delivery: result,
                  correlationId,
                },
                {
                  status: 502,
                  headers: { "x-correlation-id": correlationId },
                },
              ),
            };
          }

          return {
            resourceId: result.envioId,
            response: NextResponse.json(
              { delivery: result, correlationId },
              {
                status: 201,
                headers: { "x-correlation-id": correlationId },
              },
            ),
          };
        },
      },
      prisma,
    );
    return withCorrelationHeader(response, correlationId);
  } catch (error) {
    if (error instanceof ContactEmailError) {
      return NextResponse.json(
        { error: error.message, code: error.code, correlationId },
        {
          status: error.status,
          headers: { "x-correlation-id": correlationId },
        },
      );
    }
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return NextResponse.json(
        {
          error: "A chave de idempotência está em conflito com outra requisição.",
          code: "IDEMPOTENCY_CONFLICT",
          correlationId,
        },
        {
          status: 409,
          headers: { "x-correlation-id": correlationId },
        },
      );
    }
    console.error("Falha ao enviar e-mail individual no PostgreSQL.", error);
    return NextResponse.json(
      {
        error: "Não foi possível enviar o e-mail individual.",
        correlationId,
      },
      { status: 500, headers: { "x-correlation-id": correlationId } },
    );
  }
}
