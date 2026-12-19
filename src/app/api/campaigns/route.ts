import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@/generated/prisma/client.ts";
import { getActiveSession, SESSION_COOKIE } from "@/lib/auth-service.ts";
import {
  CampaignServiceError,
  confirmCampaign,
  type ConfirmCampaignInput,
} from "@/lib/campaign-service.ts";
import { STRICT_UUID_REGEX } from "@/lib/contact-service.ts";
import { withIdempotency } from "@/lib/idempotency-service.ts";
import { getPrismaClient } from "@/lib/prisma.ts";

function resolveCorrelationId(request: NextRequest): string {
  const requested = request.headers?.get?.("x-correlation-id");
  return requested && STRICT_UUID_REGEX.test(requested)
    ? requested
    : randomUUID();
}

export async function POST(request: NextRequest) {
  const correlationId = resolveCorrelationId(request);
  const respond = (payload: object, status: number) =>
    NextResponse.json(
      { ...payload, correlationId },
      { status, headers: { "x-correlation-id": correlationId } },
    );

  let authenticatedUser;
  try {
    authenticatedUser = await getActiveSession(
      request.cookies.get(SESSION_COOKIE)?.value,
      true,
    );
  } catch (error) {
    console.error("Falha ao validar a sessão ao confirmar campanha.", error);
    return respond({ error: "Não foi possível validar sua sessão." }, 500);
  }

  if (!authenticatedUser) {
    return respond({ error: "Sua sessão expirou. Entre novamente." }, 401);
  }

  let body: ConfirmCampaignInput;
  try {
    body = (await request.clone().json()) as ConfirmCampaignInput;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return respond({ error: "Requisição inválida." }, 400);
    }
  } catch {
    return respond({ error: "Requisição inválida." }, 400);
  }

  const prisma = getPrismaClient();

  try {
    return await withIdempotency(
      request,
      {
        userId: authenticatedUser.id,
        operation: "POST:/api/campaigns",
      },
      async (transaction) => {
        try {
          const execute = (tx: Prisma.TransactionClient) =>
            confirmCampaign(tx, authenticatedUser, body, correlationId);
          const campaign = transaction
            ? await execute(transaction)
            : await prisma.$transaction(execute);

          return respond({ campaign }, 201);
        } catch (error) {
          if (error instanceof CampaignServiceError) {
            return respond(
              { error: error.message, code: error.code },
              error.status,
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
      return respond(
        {
          error: "Esta revisão já foi confirmada. Gere uma nova prévia.",
          code: "PREVIA_CONSUMIDA",
        },
        409,
      );
    }
    console.error("Falha ao confirmar campanha.", error);
    return respond({ error: "Não foi possível confirmar a campanha." }, 500);
  }
}
