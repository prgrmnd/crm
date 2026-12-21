import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE } from "@/lib/auth-service.ts";
import {
  databaseNotConfigured,
  requireSession,
  resolveCorrelationId,
} from "@/lib/list-route-helpers.ts";
import {
  buildImportTemplateCsv,
  buildImportTemplateXlsx,
} from "@/lib/import/index.ts";

/**
 * GET /api/importacoes/modelo — disponibiliza a planilha modelo oficial de
 * importação de contatos (`?formato=csv` padrão ou `?formato=xlsx`) para
 * operadores autenticados.
 */
export async function GET(request: NextRequest) {
  const correlationId = resolveCorrelationId(request);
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

  const { searchParams } = new URL(request.url);
  const formato = (searchParams.get("formato") ?? "csv").trim().toLowerCase();

  if (formato === "xlsx") {
    const xlsx = buildImportTemplateXlsx();
    return new NextResponse(new Uint8Array(xlsx), {
      status: 200,
      headers: {
        "Content-Type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition":
          'attachment; filename="modelo-importacao-contatos.xlsx"',
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "x-correlation-id": correlationId,
      },
    });
  }

  if (formato !== "csv") {
    return NextResponse.json(
      {
        error: "Formato inválido. Use csv ou xlsx.",
        code: "INVALID_FORMAT",
        correlationId,
      },
      { status: 400, headers: { "x-correlation-id": correlationId } },
    );
  }

  const csv = buildImportTemplateCsv();
  return new NextResponse(csv, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition":
        'attachment; filename="modelo-importacao-contatos.csv"',
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "x-correlation-id": correlationId,
    },
  });
}
