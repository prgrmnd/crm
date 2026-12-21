import { after, NextRequest, NextResponse } from "next/server";
import { Prisma } from "@/generated/prisma/client.ts";
import { SESSION_COOKIE } from "@/lib/auth-service.ts";
import { withIdempotency } from "@/lib/idempotency-service.ts";
import {
  createImportBatch,
  listImportBatchesByList,
  processNextPendingImport,
} from "@/lib/import-service.ts";
import {
  IMPORT_MAX_FILE_SIZE_BYTES,
  ImportError,
} from "@/lib/import/index.ts";
import {
  databaseNotConfigured,
  requireSession,
  resolveCorrelationId,
} from "@/lib/list-route-helpers.ts";
import { getPrismaClient } from "@/lib/prisma.ts";

interface RouteContext {
  params: Promise<{ id: string }>;
}

function importErrorResponse(
  error: unknown,
  correlationId: string,
  fallback: string,
): NextResponse {
  if (error instanceof ImportError) {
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
        error: "Esta chave de idempotência já foi utilizada em outra importação.",
        code: "IDEMPOTENCY_KEY_REUSED",
        correlationId,
      },
      {
        status: 409,
        headers: { "x-correlation-id": correlationId },
      },
    );
  }
  console.error(fallback, error);
  return NextResponse.json(
    { error: fallback, correlationId },
    { status: 500, headers: { "x-correlation-id": correlationId } },
  );
}

function scheduleAsyncProcessing(importId: string, correlationId: string): void {
  const run = async () => {
    try {
      await processNextPendingImport(getPrismaClient(), {
        importId,
        correlationId,
      });
    } catch (error) {
      console.error(
        `Falha no processamento assíncrono da importação ${importId}.`,
        error,
      );
    }
  };

  try {
    after(run);
  } catch {
    // Fora do ciclo de requisição Next.js (ex.: invocação direta em testes):
    // o processamento pode ser acionado explicitamente pelo worker/teste.
  }
}

async function requireAuthenticatedDatabase(
  request: NextRequest,
  correlationId: string,
) {
  if (!request.cookies.get(SESSION_COOKIE)?.value) {
    return NextResponse.json(
      { error: "Sua sessão expirou. Entre novamente.", correlationId },
      { status: 401, headers: { "x-correlation-id": correlationId } },
    );
  }
  if (!process.env.DATABASE_URL) {
    const res = databaseNotConfigured();
    res.headers.set("x-correlation-id", correlationId);
    return res;
  }
  const actor = await requireSession(request);
  if (actor instanceof NextResponse) {
    actor.headers.set("x-correlation-id", correlationId);
    return actor;
  }
  return actor;
}

export async function GET(request: NextRequest, context: RouteContext) {
  const correlationId = resolveCorrelationId(request);
  const actor = await requireAuthenticatedDatabase(request, correlationId);
  if (actor instanceof NextResponse) return actor;

  try {
    const { id } = await context.params;
    const imports = await listImportBatchesByList(getPrismaClient(), id);
    return NextResponse.json(
      { imports },
      {
        headers: {
          "x-correlation-id": correlationId,
          "cache-control": "no-store",
        },
      },
    );
  } catch (error) {
    return importErrorResponse(
      error,
      correlationId,
      "Não foi possível listar as importações da lista.",
    );
  }
}

export async function POST(request: NextRequest, context: RouteContext) {
  const correlationId = resolveCorrelationId(request);
  const actor = await requireAuthenticatedDatabase(request, correlationId);
  if (actor instanceof NextResponse) return actor;

  const { id: listId } = await context.params;

  const contentLength = Number.parseInt(
    request.headers.get("content-length") ?? "",
    10,
  );
  // Margem de 256 KB para cabeçalhos multipart/form-data
  if (
    Number.isFinite(contentLength) &&
    contentLength > IMPORT_MAX_FILE_SIZE_BYTES + 256 * 1024
  ) {
    return NextResponse.json(
      {
        error: "O arquivo excede o limite máximo de 5 MB.",
        code: "FILE_TOO_LARGE",
        correlationId,
      },
      { status: 413, headers: { "x-correlation-id": correlationId } },
    );
  }

  let fileName = "";
  let mimeType = "";
  let content: Buffer;

  try {
    const formData = await request.clone().formData();
    const uploaded = formData.get("file");
    if (!uploaded || typeof uploaded === "string") {
      return NextResponse.json(
        {
          error: "Envie um arquivo CSV ou XLSX no campo 'file'.",
          code: "FILE_REQUIRED",
          correlationId,
        },
        { status: 400, headers: { "x-correlation-id": correlationId } },
      );
    }
    fileName = uploaded.name || "contatos.csv";
    mimeType = uploaded.type || "";
    content = Buffer.from(await uploaded.arrayBuffer());
  } catch {
    return NextResponse.json(
      {
        error: "Não foi possível ler o upload multipart/form-data.",
        code: "INVALID_MULTIPART",
        correlationId,
      },
      { status: 400, headers: { "x-correlation-id": correlationId } },
    );
  }

  const prisma = getPrismaClient();
  const idempotencyKey = request.headers.get("idempotency-key");
  let createdImportId: string | null = null;

  try {
    const response = await withIdempotency(
      request,
      { userId: actor.id, operation: `lists.import:${listId}` },
      async (tx) => {
        const created = await createImportBatch(tx ?? prisma, actor, {
          listId,
          fileName,
          mimeType,
          content,
          idempotencyKey,
          correlationId,
        });
        createdImportId = created.id;
        return NextResponse.json(
          { import: created },
          {
            status: 202,
            headers: { "x-correlation-id": correlationId },
          },
        );
      },
      prisma,
    );

    if (createdImportId && response.status === 202) {
      scheduleAsyncProcessing(createdImportId, correlationId);
    }

    return response;
  } catch (error) {
    return importErrorResponse(
      error,
      correlationId,
      "Não foi possível iniciar a importação de contatos.",
    );
  }
}
