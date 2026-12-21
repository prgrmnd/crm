import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getActiveSession, SESSION_COOKIE } from "@/lib/auth-service.ts";
import {
  ContactEmailError,
  sendIndividualContactEmail,
  type ContactEmailDb,
  type IndividualEmailInput,
} from "@/lib/contact-email-service.ts";
import { isValidUuid, STRICT_UUID_REGEX } from "@/lib/contact-service.ts";
import { withIdempotency } from "@/lib/idempotency-service.ts";
import { getPrismaClient } from "@/lib/prisma.ts";

function resolveCorrelationId(request: NextRequest): string {
  const requested = request.headers?.get?.("x-correlation-id");
  return requested && STRICT_UUID_REGEX.test(requested)
    ? requested
    : randomUUID();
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
    console.error("Falha ao validar sessão ao enviar e-mail individual.", error);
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

  if (!isValidUuid(id)) {
    return NextResponse.json(
      { error: "Contato não encontrado." },
      { status: 404 },
    );
  }

  let body: IndividualEmailInput;
  try {
    body = (await request.clone().json()) as IndividualEmailInput;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json(
        { error: "Requisição inválida." },
        { status: 400 },
      );
    }
  } catch {
    return NextResponse.json(
      { error: "Requisição inválida." },
      { status: 400 },
    );
  }

  const correlationId = resolveCorrelationId(request);
  const idempotencyKey = request.headers?.get?.("idempotency-key") ?? null;
  const prisma = getPrismaClient();

  try {
    return await withIdempotency(
      request,
      {
        userId: authenticatedUser.id,
        operation: `POST:/api/contacts/${id}/email`,
      },
      async (transaction) => {
        try {
          const result = await sendIndividualContactEmail({
            db: (transaction ?? prisma) as unknown as ContactEmailDb,
            actor: authenticatedUser,
            contactId: id,
            payload: body,
            correlationId,
            idempotencyKey,
          });

          if (!result.dispatched) {
            return NextResponse.json(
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
            );
          }

          return NextResponse.json(
            { delivery: result, correlationId },
            {
              status: 201,
              headers: { "x-correlation-id": correlationId },
            },
          );
        } catch (error) {
          if (error instanceof ContactEmailError) {
            return NextResponse.json(
              { error: error.message, code: error.code },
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
    console.error("Falha ao enviar e-mail individual no PostgreSQL.", error);
    return NextResponse.json(
      { error: "Não foi possível enviar o e-mail individual." },
      { status: 500, headers: { "x-correlation-id": correlationId } },
    );
  }
}
