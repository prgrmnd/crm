import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@/generated/prisma/client.ts";
import { getActiveSession, SESSION_COOKIE } from "@/lib/auth-service.ts";
import { withIdempotency } from "@/lib/idempotency-service.ts";
import { getPrismaClient } from "@/lib/prisma.ts";
import { STRICT_UUID_REGEX } from "@/lib/contact-service.ts";
import {
  createPlanSuspension,
  listPlanSuspensions,
  SuspensionServiceError,
} from "@/lib/suspension-service.ts";
import type { SuspensionInput } from "@/lib/suspension-validation.ts";

function resolveCorrelationId(request: NextRequest): string {
  const requested = request.headers?.get?.("x-correlation-id");
  return requested && STRICT_UUID_REGEX.test(requested) ? requested : randomUUID();
}

function isOverlapError(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (!["P2004", "P2010"].includes(error.code)) return false;
  const meta = (error.meta ?? {}) as Record<string, unknown>;
  const haystack = [error.message, meta.constraint, meta.message, meta.code, meta.database_error]
    .filter((v): v is string => typeof v === "string")
    .join(" ");
  return haystack.includes("suspensoes_plano_sem_sobreposicao") || haystack.includes("23P01");
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  let authenticatedUser;
  try {
    authenticatedUser = await getActiveSession(request.cookies.get(SESSION_COOKIE)?.value, true);
  } catch (error) {
    console.error("Falha ao validar sessão para registrar suspensão de plano.", error);
    return NextResponse.json({ error: "Não foi possível validar sua sessão." }, { status: 500 });
  }

  if (!authenticatedUser) {
    return NextResponse.json({ error: "Sua sessão expirou. Entre novamente." }, { status: 401 });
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
  const payload: SuspensionInput = {
    inicioEm: body.inicioEm ?? body.inicio,
    fimEm: body.fimEm ?? body.fim,
    motivo: body.motivo ?? body.reason,
  };

  try {
    return await withIdempotency(
      request,
      { userId: authenticatedUser.id, operation: `POST:/api/plans/${id}/suspensions` },
      async (transaction) => {
        try {
          const result = await createPlanSuspension(
            transaction ?? prisma,
            authenticatedUser,
            id,
            payload,
            correlationId,
          );
          return NextResponse.json(result, {
            status: 201,
            headers: { "x-correlation-id": correlationId },
          });
        } catch (error) {
          if (isOverlapError(error)) {
            return NextResponse.json(
              {
                error: "Já existe uma suspensão sobreposta para este plano.",
                code: "PLAN_SUSPENSION_OVERLAP",
                field: "inicioEm",
                correlationId,
              },
              { status: 409, headers: { "x-correlation-id": correlationId } },
            );
          }
          if (error instanceof SuspensionServiceError) {
            return NextResponse.json(
              {
                error: error.message,
                code: error.code,
                ...(error.field ? { field: error.field } : {}),
                correlationId,
              },
              { status: error.status, headers: { "x-correlation-id": correlationId } },
            );
          }
          throw error;
        }
      },
      prisma,
    );
  } catch (error) {
    if (isOverlapError(error)) {
      return NextResponse.json(
        {
          error: "Já existe uma suspensão sobreposta para este plano.",
          code: "PLAN_SUSPENSION_OVERLAP",
          field: "inicioEm",
          correlationId,
        },
        { status: 409, headers: { "x-correlation-id": correlationId } },
      );
    }
    if (error instanceof SuspensionServiceError) {
      return NextResponse.json(
        {
          error: error.message,
          code: error.code,
          ...(error.field ? { field: error.field } : {}),
          correlationId,
        },
        { status: error.status, headers: { "x-correlation-id": correlationId } },
      );
    }
    console.error("Falha ao registrar suspensão de plano.", error);
    return NextResponse.json(
      { error: "Não foi possível registrar a suspensão.", correlationId },
      { status: 500, headers: { "x-correlation-id": correlationId } },
    );
  }
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  let authenticatedUser;
  try {
    authenticatedUser = await getActiveSession(request.cookies.get(SESSION_COOKIE)?.value, true);
  } catch (error) {
    console.error("Falha ao validar sessão para listar suspensões de plano.", error);
    return NextResponse.json({ error: "Não foi possível validar sua sessão." }, { status: 500 });
  }
  if (!authenticatedUser) {
    return NextResponse.json({ error: "Sua sessão expirou. Entre novamente." }, { status: 401 });
  }
  try {
    const suspensions = await listPlanSuspensions(getPrismaClient(), authenticatedUser, id);
    return NextResponse.json({ suspensions });
  } catch (error) {
    if (error instanceof SuspensionServiceError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status },
      );
    }
    console.error("Falha ao listar suspensões de plano.", error);
    return NextResponse.json({ error: "Não foi possível carregar as suspensões." }, { status: 500 });
  }
}
