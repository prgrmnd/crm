import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@/generated/prisma/client.ts";
import {
  getActiveSession,
  SESSION_COOKIE,
} from "@/lib/auth-service.ts";
import { withIdempotency } from "@/lib/idempotency-service.ts";
import { getPrismaClient } from "@/lib/prisma.ts";
import {
  STRICT_UUID_REGEX,
} from "@/lib/contact-service.ts";
import {
  convertContactToDonor,
  PlanServiceError,
} from "@/lib/plan-service.ts";
import type { PlanAdhesionInput } from "@/lib/plan-validation.ts";

function resolveCorrelationId(request: NextRequest): string {
  const requested = request.headers?.get?.("x-correlation-id");
  return requested && STRICT_UUID_REGEX.test(requested)
    ? requested
    : randomUUID();
}

function toPlanInput(body: Record<string, unknown>): PlanAdhesionInput {
  return {
    modalidade: body.modalidade ?? body.mode,
    valor: body.valor ?? body.amount,
    diaVencimento: body.diaVencimento ?? body.due,
  };
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  let authenticatedUser;
  try {
    authenticatedUser = await getActiveSession(
      request.cookies.get(SESSION_COOKIE)?.value,
      true,
    );
  } catch (error) {
    console.error("Falha ao validar sessão para converter contato em doador.", error);
    return NextResponse.json(
      { error: "Não foi possível validar sua sessão." },
      { status: 500 },
    );
  }

  if (!authenticatedUser) {
    return NextResponse.json(
      { error: "Sua sessão expirou. Entre novamente." },
      { status: 401 },
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.clone().json()) as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Requisição inválida." }, { status: 400 });
    }
  } catch {
    return NextResponse.json({ error: "Requisição inválida." }, { status: 400 });
  }

  const correlationId = resolveCorrelationId(request);
  const prisma = getPrismaClient();
  const payload = toPlanInput(body);

  try {
    return await withIdempotency(
      request,
      {
        userId: authenticatedUser.id,
        operation: `POST:/api/contacts/${id}/converter`,
      },
      async (transaction) => {
        try {
          const result = transaction
            ? await convertContactToDonor(
                transaction,
                authenticatedUser,
                id,
                payload,
                correlationId,
              )
            : await convertContactToDonor(
                prisma,
                authenticatedUser,
                id,
                payload,
                correlationId,
              );

          return NextResponse.json(
            result,
            {
              status: 201,
              headers: { "x-correlation-id": correlationId },
            },
          );
        } catch (error) {
          if (error instanceof PlanServiceError) {
            if (error.afterWrite) throw error;
            return NextResponse.json(
              {
                error: error.message,
                code: error.code,
                ...(error.field ? { field: error.field } : {}),
                correlationId,
              },
              {
                status: error.status,
                headers: { "x-correlation-id": correlationId },
              },
            );
          }
          throw error;
        }
      },
      prisma,
    );
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return NextResponse.json(
        {
          error: "A adesão já foi registrada para este contato.",
          code: "PLAN_ALREADY_EXISTS",
          correlationId,
        },
        {
          status: 409,
          headers: { "x-correlation-id": correlationId },
        },
      );
    }
    if (error instanceof PlanServiceError) {
      console.error("Falha pós-escrita ao converter contato em doador.", error);
      return NextResponse.json(
        {
          error: "Não foi possível formalizar a adesão.",
          code: error.code,
          correlationId,
        },
        {
          status: error.status >= 500 ? 500 : error.status,
          headers: { "x-correlation-id": correlationId },
        },
      );
    }
    console.error("Falha ao converter contato em doador.", error);
    return NextResponse.json(
      { error: "Não foi possível formalizar a adesão.", correlationId },
      { status: 500, headers: { "x-correlation-id": correlationId } },
    );
  }
}
