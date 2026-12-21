import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import {
  buildImportTemplateCsv,
  buildImportTemplateXlsx,
  buildMinimalXlsxBuffer,
  buildZipBuffer,
  IMPORT_MAX_FILE_SIZE_BYTES,
  IMPORT_MAX_ROWS,
  ImportError,
  neutralizeFormulaInjection,
  parseCsvBuffer,
  parseImportBuffer,
  parseXlsxBuffer,
  resolveImportFileFormat,
  sanitizeCsvExportCell,
} from "../src/lib/import/index.ts";
import {
  validateImportRow,
  type OriginLookup,
} from "../src/lib/import-service.ts";
import { GET as getModeloRoute } from "../src/app/api/importacoes/modelo/route.ts";
import { GET as getBatchRoute } from "../src/app/api/importacoes/[id]/route.ts";
import { GET as getLinesRoute } from "../src/app/api/importacoes/[id]/linhas/route.ts";
import {
  GET as getListImportsRoute,
  POST as postListImportsRoute,
} from "../src/app/api/lists/[id]/imports/route.ts";
import { SESSION_COOKIE } from "../src/lib/auth-service.ts";

const ORIGINS: OriginLookup[] = [
  { id: "orig-site", codigo: "site", nome: "Site", classificacaoFixa: "inbound" },
  {
    id: "orig-email",
    codigo: "email",
    nome: "E-mail",
    classificacaoFixa: null,
  },
  {
    id: "orig-evento",
    codigo: "evento",
    nome: "Evento",
    classificacaoFixa: null,
  },
];

describe("Issue #77 [PB-025]: Parsers CSV e XLSX endurecidos", () => {
  test("parseCsvBuffer suporta BOM UTF-8, separador ponto e vírgula e preserva numeroLinha exato com linhas vazias", () => {
    const csv =
      "\uFEFFnome;e-mail;telefone;cpf/cnpj\r\n" +
      "Maria Clara;maria@exemplo.org;(86) 99988-7766;529.982.247-25\r\n" +
      "\r\n" +
      "   ;   ;   ;   \r\n" +
      "João Pedro;joao@exemplo.org;86988776655;\r\n";

    const result = parseCsvBuffer(Buffer.from(csv, "utf8"));
    assert.equal(result.format, "csv");
    assert.equal(result.totalDataRows, 2);
    assert.equal(result.rows[0].numeroLinha, 2);
    assert.equal(result.rows[0].nome, "Maria Clara");
    assert.equal(result.rows[0].email, "maria@exemplo.org");
    assert.equal(result.rows[0].documento, "52998224725");
    // Duas linhas em branco (linhas 3 e 4) não deslocam a linha 5
    assert.equal(result.rows[1].numeroLinha, 5);
    assert.equal(result.rows[1].nome, "João Pedro");
  });

  test("parseCsvBuffer neutraliza CSV injection (=, +, -, @, tab, cr) mantendo +55 em telefone", () => {
    const csv = [
      "nome,email,telefone,origem",
      '=CMD|" /C calc"!A0,teste@exemplo.org,+55 (86) 99988-7766,@Evento',
      '+SUM(1;2),outro@exemplo.org,86988776655,-Site',
      '"\t=1+1",tab@exemplo.org,86988776655,"\r+Site"',
    ].join("\r\n");

    const result = parseCsvBuffer(Buffer.from(csv, "utf8"));
    assert.equal(result.totalDataRows, 3);
    assert.ok(!result.rows[0].nome.startsWith("="));
    assert.equal(result.rows[0].telefone, "+55 (86) 99988-7766");
    assert.equal(result.rows[0].origem, "Evento");
    assert.ok(!result.rows[1].nome.startsWith("+"));
    assert.equal(result.rows[1].origem, "Site");
    assert.ok(!result.rows[2].nome.startsWith("\t"));
    assert.ok(!result.rows[2].nome.startsWith("="));
    assert.equal(result.rows[2].origem, "Site");

    assert.equal(neutralizeFormulaInjection("=HYPERLINK(1)"), "HYPERLINK(1)");
    assert.equal(sanitizeCsvExportCell("=1+1"), "'=1+1");
  });

  test("parseCsvBuffer rejeita arquivo > 5 MB, > 10.000 linhas, aspas abertas e binário", () => {
    const oversized = Buffer.alloc(IMPORT_MAX_FILE_SIZE_BYTES + 1, 0x61);
    assert.throws(
      () => parseCsvBuffer(oversized),
      (err: unknown) => err instanceof ImportError && err.status === 413,
    );

    const lines = ["nome,email"];
    for (let i = 1; i <= IMPORT_MAX_ROWS + 1; i++) {
      lines.push(`Contato ${i},c${i}@exemplo.org`);
    }
    assert.throws(
      () => parseCsvBuffer(Buffer.from(lines.join("\n"), "utf8")),
      (err: unknown) =>
        err instanceof ImportError && err.code === "IMPORT_ROW_LIMIT_EXCEEDED",
    );

    assert.throws(
      () => parseCsvBuffer(Buffer.from('nome,email\n"Sem fim,a@b.com', "utf8")),
      (err: unknown) =>
        err instanceof ImportError && err.code === "INVALID_CSV_FILE",
    );

    assert.throws(
      () => parseCsvBuffer(Buffer.from([0x6e, 0x6f, 0x00, 0x65])),
      (err: unknown) =>
        err instanceof ImportError && err.code === "INVALID_CSV_FILE",
    );
  });

  test("parseXlsxBuffer lê XLSX nativamente preservando numeroLinha real e neutralizando fórmulas", () => {
    const xlsx = buildMinimalXlsxBuffer([
      { lineNumber: 1, cells: ["nome", "email", "telefone", "origem"] },
      {
        lineNumber: 2,
        cells: ["Ana Paula", "ana@exemplo.org", "86999887766", "Site"],
      },
      {
        lineNumber: 6,
        cells: ["=Malicioso", "mal@exemplo.org", "86988776655", "Evento"],
      },
    ]);

    const result = parseXlsxBuffer(xlsx);
    assert.equal(result.format, "xlsx");
    assert.equal(result.totalDataRows, 2);
    assert.equal(result.rows[0].numeroLinha, 2);
    assert.equal(result.rows[0].nome, "Ana Paula");
    assert.equal(result.rows[1].numeroLinha, 6);
    assert.equal(result.rows[1].nome, "Malicioso");
  });

  test("parseXlsxBuffer rejeita magic bytes inválidos, arquivo corrompido e zip bomb", () => {
    assert.throws(
      () => parseXlsxBuffer(Buffer.from("nao e um zip", "utf8")),
      (err: unknown) =>
        err instanceof ImportError && err.code === "INVALID_XLSX_FILE",
    );

    assert.throws(
      () =>
        parseXlsxBuffer(Buffer.alloc(IMPORT_MAX_FILE_SIZE_BYTES + 1, 0x50)),
      (err: unknown) => err instanceof ImportError && err.status === 413,
    );

    // Simula entrada altamente comprimida (> 25 MB descompactados, poucos KB compactados)
    const bombContent = Buffer.alloc(26 * 1024 * 1024, 0x41);
    const bombZip = buildZipBuffer([
      {
        name: "xl/worksheets/sheet1.xml",
        content: bombContent,
        compress: true,
      },
    ]);
    assert.ok(bombZip.length < IMPORT_MAX_FILE_SIZE_BYTES);
    assert.throws(
      () => parseXlsxBuffer(bombZip),
      (err: unknown) =>
        err instanceof ImportError && err.code === "XLSX_DECOMPRESSION_LIMIT",
    );
  });

  test("planilhas modelo CSV e XLSX oficiais passam nos respectivos parsers", () => {
    const csvResult = parseImportBuffer(
      Buffer.from(buildImportTemplateCsv(), "utf8"),
      "modelo-importacao-contatos.csv",
      "text/csv",
    );
    assert.equal(csvResult.totalDataRows, 2);
    assert.equal(csvResult.rows[0].numeroLinha, 2);

    const xlsxResult = parseImportBuffer(
      buildImportTemplateXlsx(),
      "modelo-importacao-contatos.xlsx",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    assert.equal(xlsxResult.totalDataRows, 2);
    assert.equal(xlsxResult.rows[1].tipo, "PJ");

    assert.throws(
      () => resolveImportFileFormat("arquivo.pdf", "application/pdf"),
      (err: unknown) => err instanceof ImportError && err.status === 415,
    );
  });

  test("validateImportRow aplica regras de contact-service.ts e força Inbound em Site", () => {
    const defaultOrigin = ORIGINS[1];

    const validPf = validateImportRow(
      {
        numeroLinha: 2,
        nome: "Maria Clara",
        email: "maria@exemplo.org",
        telefone: "(86) 99988-7766",
        documento: "52998224725",
        tipo: "PF",
        origem: "Site",
        classificacao: "Outbound",
        raw: {},
      },
      ORIGINS,
      defaultOrigin,
    );
    assert.equal(validPf.valid, true);
    if (validPf.valid) {
      assert.equal(validPf.data.classificacao, "inbound");
      assert.equal(validPf.data.telefone, "86999887766");
    }

    const noContactChannel = validateImportRow(
      {
        numeroLinha: 3,
        nome: "Sem Canal",
        email: null,
        telefone: null,
        documento: null,
        tipo: null,
        origem: null,
        classificacao: null,
        raw: {},
      },
      ORIGINS,
      defaultOrigin,
    );
    assert.equal(noContactChannel.valid, false);

    const invalidCpf = validateImportRow(
      {
        numeroLinha: 4,
        nome: "CPF Errado",
        email: "cpf@exemplo.org",
        telefone: null,
        documento: "11111111111",
        tipo: "PF",
        origem: null,
        classificacao: null,
        raw: {},
      },
      ORIGINS,
      defaultOrigin,
    );
    assert.equal(invalidCpf.valid, false);
  });

  test("rotas de importação aplicam ordem 401 -> 503 DATABASE_NOT_CONFIGURED e x-correlation-id", async () => {
    const previousDbUrl = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const dummyId = "00000000-0000-4000-8000-000000000001";
      const ctx = { params: Promise.resolve({ id: dummyId }) };

      // 1. Sem cookie: todas devolvem 401 + x-correlation-id (antes de checar DATABASE_URL)
      const unauthCalls = [
        await getModeloRoute(
          new NextRequest("http://127.0.0.1:3000/api/importacoes/modelo"),
        ),
        await getBatchRoute(
          new NextRequest(`http://127.0.0.1:3000/api/importacoes/${dummyId}`),
          ctx,
        ),
        await getLinesRoute(
          new NextRequest(
            `http://127.0.0.1:3000/api/importacoes/${dummyId}/linhas`,
          ),
          ctx,
        ),
        await getListImportsRoute(
          new NextRequest(
            `http://127.0.0.1:3000/api/lists/${dummyId}/imports`,
          ),
          ctx,
        ),
        await postListImportsRoute(
          new NextRequest(
            `http://127.0.0.1:3000/api/lists/${dummyId}/imports`,
            { method: "POST" },
          ),
          ctx,
        ),
      ];

      for (const res of unauthCalls) {
        assert.equal(res.status, 401);
        assert.ok(res.headers.get("x-correlation-id"));
      }

      // 2. Com cookie e sem DATABASE_URL: todas devolvem 503 DATABASE_NOT_CONFIGURED + x-correlation-id
      const cookieHeader = { cookie: `${SESSION_COOKIE}=fake-session-token` };
      const noDbCalls = [
        await getModeloRoute(
          new NextRequest("http://127.0.0.1:3000/api/importacoes/modelo", {
            headers: cookieHeader,
          }),
        ),
        await getBatchRoute(
          new NextRequest(`http://127.0.0.1:3000/api/importacoes/${dummyId}`, {
            headers: cookieHeader,
          }),
          ctx,
        ),
        await getLinesRoute(
          new NextRequest(
            `http://127.0.0.1:3000/api/importacoes/${dummyId}/linhas`,
            { headers: cookieHeader },
          ),
          ctx,
        ),
        await getListImportsRoute(
          new NextRequest(
            `http://127.0.0.1:3000/api/lists/${dummyId}/imports`,
            { headers: cookieHeader },
          ),
          ctx,
        ),
        await postListImportsRoute(
          new NextRequest(
            `http://127.0.0.1:3000/api/lists/${dummyId}/imports`,
            { method: "POST", headers: cookieHeader },
          ),
          ctx,
        ),
      ];

      for (const res of noDbCalls) {
        assert.equal(res.status, 503);
        assert.ok(res.headers.get("x-correlation-id"));
        const body = await res.json();
        assert.equal(body.code, "DATABASE_NOT_CONFIGURED");
      }
    } finally {
      if (previousDbUrl !== undefined) {
        process.env.DATABASE_URL = previousDbUrl;
      }
    }
  });
});
