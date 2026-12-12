import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getActiveSession, SESSION_COOKIE } from "@/lib/auth-service.ts";
import { STRICT_UUID_REGEX } from "@/lib/contact-service.ts";
import { withIdempotency } from "@/lib/idempotency-service.ts";
import { getPrismaClient } from "@/lib/prisma.ts";
import {
  AdhesionReceiptError,
  ensureAdhesionReceiptPdf,
  getAdhesionReceiptMetadata,
  loadAdhesionReceiptPdf,
} from "@/lib/adhesion-receipt-service.ts";

function resolveCorrelationId(request: NextRequest): string {
  const requested = request.headers?.get?.("x-correlation-id");
  return requested && STRICT_UUID_REGEX.test(requested)
    ? requested
    : randomUUID();
}

function safeDownloadFilename(raw: string): string {
  const cleaned = String(raw || "comprovante-adesao.pdf")
    .replace(/["\\\r\n]/g, "")
    .trim();
  return cleaned || "comprovante-adesao.pdf";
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
    console.error("Falha ao validar sessão para gerar comprovante de adesão.", error);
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

  const correlationId = resolveCorrelationId(request);
  const prisma = getPrismaClient();

  try {
    return await withIdempotency(
      request,
      {
        userId: authenticatedUser.id,
        operation: `POST:/api/contacts/${id}/comprovante-adesao`,
      },
      async (transaction) => {
        try {
          const result = await ensureAdhesionReceiptPdf(
            transaction ?? prisma,
            authenticatedUser,
            id,
            correlationId,
          );
          return NextResponse.json(
            {
              ...result,
              downloadUrl: `/api/contacts/${id}/comprovante-adesao`,
            },
            {
              status: result.alreadyGenerated ? 200 : 201,
              headers: { "x-correlation-id": correlationId },
            },
          );
        } catch (error) {
          if (error instanceof AdhesionReceiptError) {
            if (error.afterWrite) throw error;
            return NextResponse.json(
              {
                error: error.message,
                code: error.code,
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
    if (error instanceof AdhesionReceiptError) {
      return NextResponse.json(
        {
          error: error.message,
          code: error.code,
          correlationId,
        },
        {
          status: error.status >= 500 ? 500 : error.status,
          headers: { "x-correlation-id": correlationId },
        },
      );
    }
    console.error("Falha ao gerar comprovante institucional de adesão.", error);
    return NextResponse.json(
      {
        error: "Não foi possível gerar o comprovante de adesão.",
        correlationId,
      },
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
    authenticatedUser = await getActiveSession(
      request.cookies.get(SESSION_COOKIE)?.value,
      true,
    );
  } catch (error) {
    console.error("Falha ao validar sessão para consultar comprovante de adesão.", error);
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

  const correlationId = resolveCorrelationId(request);
  const prisma = getPrismaClient();
  const { searchParams } = new URL(request.url);
  const isMetaOnly =
    searchParams.get("meta") === "true" ||
    searchParams.get("format") === "json";
  const disposition =
    searchParams.get("disposition") === "inline" ? "inline" : "attachment";

  try {
    if (isMetaOnly) {
      const meta = await getAdhesionReceiptMetadata(
        prisma,
        authenticatedUser,
        id,
      );
      return NextResponse.json(
        {
          ...meta,
          downloadUrl: `/api/contacts/${id}/comprovante-adesao`,
          correlationId,
        },
        {
          status: 200,
          headers: { "x-correlation-id": correlationId },
        },
      );
    }

    const loaded = await loadAdhesionReceiptPdf(
      prisma,
      authenticatedUser,
      id,
      correlationId,
    );
    const filename = safeDownloadFilename(loaded.arquivo.nomeOriginal);

    return new NextResponse(new Uint8Array(loaded.bytes), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Length": String(loaded.bytes.length),
        "Content-Disposition": `${disposition}; filename="${filename}"`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
        "X-File-Sha256": loaded.arquivo.hashSha256,
        "x-correlation-id": correlationId,
      },
    });
  } catch (error) {
    if (error instanceof AdhesionReceiptError) {
      return NextResponse.json(
        {
          error: error.message,
          code: error.code,
          correlationId,
        },
        {
          status: error.status,
          headers: { "x-correlation-id": correlationId },
        },
      );
    }
    console.error("Falha ao carregar comprovante institucional de adesão.", error);
    return NextResponse.json(
      {
        error: "Não foi possível obter o comprovante de adesão.",
        correlationId,
      },
      { status: 500, headers: { "x-correlation-id": correlationId } },
    );
  }
}
