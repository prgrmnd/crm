import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getActiveSession, SESSION_COOKIE } from "@/lib/auth-service.ts";
import { STRICT_UUID_REGEX } from "@/lib/contact-service.ts";
import { FileStorageError } from "@/lib/file-storage.ts";
import {
  buildContentDispositionHeader,
  FileServiceError,
  getManagedFileMetadata,
  loadManagedFile,
  resolveSafeDisposition,
} from "@/lib/file-service.ts";
import { getPrismaClient } from "@/lib/prisma.ts";

function resolveCorrelationId(request: NextRequest): string {
  const requested = request.headers?.get?.("x-correlation-id");
  return requested && STRICT_UUID_REGEX.test(requested)
    ? requested
    : randomUUID();
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  const correlationId = resolveCorrelationId(request);

  let authenticatedUser;
  try {
    authenticatedUser = await getActiveSession(
      request.cookies.get(SESSION_COOKIE)?.value,
      true,
    );
  } catch (error) {
    console.error("Falha ao validar sessão para download de arquivo.", error);
    return NextResponse.json(
      { error: "Não foi possível validar sua sessão.", correlationId },
      { status: 500, headers: { "x-correlation-id": correlationId } },
    );
  }

  if (!authenticatedUser) {
    return NextResponse.json(
      { error: "Sua sessão expirou. Entre novamente.", correlationId },
      {
        status: 401,
        headers: {
          "Cache-Control": "no-store",
          "x-correlation-id": correlationId,
        },
      },
    );
  }

  const prisma = getPrismaClient();
  const { searchParams } = new URL(request.url);
  const isMetaOnly =
    searchParams.get("meta") === "true" ||
    searchParams.get("format") === "json";

  try {
    if (isMetaOnly) {
      const arquivo = await getManagedFileMetadata(
        prisma,
        authenticatedUser,
        id,
      );
      return NextResponse.json(
        {
          arquivo,
          downloadUrl: `/api/arquivos/${arquivo.id}`,
          correlationId,
        },
        {
          status: 200,
          headers: {
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
            "x-correlation-id": correlationId,
          },
        },
      );
    }

    const loaded = await loadManagedFile(prisma, authenticatedUser, id);
    const disposition = resolveSafeDisposition(
      loaded.arquivo.categoria,
      searchParams.get("disposition"),
    );

    return new NextResponse(new Uint8Array(loaded.bytes), {
      status: 200,
      headers: {
        "Content-Type": loaded.arquivo.mimeType,
        "Content-Length": String(loaded.bytes.length),
        "Content-Disposition": buildContentDispositionHeader(
          loaded.arquivo.nomeOriginal,
          disposition,
        ),
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
        "X-File-Sha256": loaded.arquivo.hashSha256,
        "x-correlation-id": correlationId,
      },
    });
  } catch (error) {
    if (error instanceof FileServiceError) {
      return NextResponse.json(
        {
          error: error.message,
          code: error.code,
          correlationId,
        },
        {
          status: error.status,
          headers: {
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
            "x-correlation-id": correlationId,
          },
        },
      );
    }

    if (error instanceof FileStorageError) {
      const status =
        error.code === "UNSAFE_PATH" || error.code === "INVALID_PATH"
          ? 400
          : error.code === "FILE_NOT_FOUND"
            ? 404
            : 500;
      return NextResponse.json(
        {
          error: error.message,
          code: error.code,
          correlationId,
        },
        {
          status,
          headers: {
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
            "x-correlation-id": correlationId,
          },
        },
      );
    }

    console.error("Falha ao processar download autenticado de arquivo.", error);
    return NextResponse.json(
      {
        error: "Não foi possível obter o arquivo solicitado.",
        correlationId,
      },
      {
        status: 500,
        headers: {
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
          "x-correlation-id": correlationId,
        },
      },
    );
  }
}
