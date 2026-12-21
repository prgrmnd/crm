import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE } from "@/lib/auth-service.ts";
import { requireSession } from "@/lib/list-route-helpers.ts";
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
  if (!request.cookies.get(SESSION_COOKIE)?.value) {
    return NextResponse.json(
      { error: "Sua sessão expirou. Entre novamente." },
      { status: 401 },
    );
  }
  const actor = await requireSession(request);
  if (actor instanceof NextResponse) return actor;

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
      },
    });
  }

  if (formato !== "csv") {
    return NextResponse.json(
      { error: "Formato inválido. Use csv ou xlsx.", code: "INVALID_FORMAT" },
      { status: 400 },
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
    },
  });
}
