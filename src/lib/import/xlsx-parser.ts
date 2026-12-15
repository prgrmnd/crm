import * as XLSX from "xlsx";
import type { ImportParseResult, ParsedImportRow } from "./import-types.ts";

function normalizeHeader(h: string): string {
  return String(h || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

export function parseXlsxBuffer(buffer: Buffer): ImportParseResult {
  const workbook = XLSX.read(buffer, { type: "buffer" });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) {
    throw new Error("Nenhuma planilha encontrada no arquivo XLSX.");
  }
  const sheet = workbook.Sheets[sheetName];
  const rows = XLSX.utils.sheet_to_json<string[]>(sheet, { header: 1, defval: "" }) as string[][];
  if (!rows || rows.length < 2) {
    throw new Error("Arquivo sem contatos. Inclua cabeçalho e ao menos uma linha.");
  }
  const header = (rows[0] || []).map((c) => normalizeHeader(String(c || "")));
  const ni = header.findIndex((x) => ["nome", "name", "razao social", "razão social"].includes(x));
  const ei = header.findIndex((x) => ["email", "e-mail"].includes(x));
  const pi = header.findIndex((x) => ["telefone", "phone", "whatsapp", "celular"].includes(x));
  const di = header.findIndex((x) => ["documento", "cpf", "cnpj", "cpf/cnpj"].includes(x));
  if (ni < 0) {
    throw new Error("O arquivo precisa da coluna nome.");
  }

  const resultRows: ParsedImportRow[] = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i] || [];
    const nome = String(r[ni] || "").trim();
    const email = ei >= 0 ? String(r[ei] || "").trim().toLowerCase() || null : null;
    const telefone = pi >= 0 ? String(r[pi] || "").trim() || null : null;
    const documento = di >= 0 ? String(r[di] || "").replace(/\D/g, "") || null : null;
    if (!nome && !email && !telefone && !documento) continue;
    const rawObj: Record<string, string> = {};
    header.forEach((h, idx) => {
      rawObj[h] = String(r[idx] || "").trim();
    });
    resultRows.push({
      numeroLinha: i + 1,
      nome,
      email,
      telefone,
      documento,
      raw: rawObj,
    });
  }
  return { rows: resultRows, totalDataRows: resultRows.length };
}