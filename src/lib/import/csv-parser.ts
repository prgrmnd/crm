import type { ImportParseResult, ParsedImportRow } from "./import-types.ts";

function stripBom(text: string): string {
  return text.replace(/^\uFEFF/, "");
}

function normalizeHeader(h: string): string {
  return String(h || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function parseCsvText(text: string): string[][] {
  text = stripBom(text);
  const firstLine = text.split(/\r?\n/)[0] || "";
  const sep = firstLine.includes(";") && !firstLine.includes(",") ? ";" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (quoted && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (ch === sep && !quoted) {
      row.push(cell.trim());
      cell = "";
    } else if ((ch === "\n" || ch === "\r") && !quoted) {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell.trim());
      if (row.some((v) => String(v).trim().length > 0)) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (quoted) throw new Error("CSV inválido: aspas não fechadas.");
  row.push(cell.trim());
  if (row.some((v) => String(v).trim().length > 0)) rows.push(row);
  return rows;
}

export function parseCsvBuffer(buffer: Buffer): ImportParseResult {
  const text = buffer.toString("utf-8");
  const rawRows = parseCsvText(text);
  if (rawRows.length < 2) {
    throw new Error("Arquivo sem contatos. Inclua cabeçalho e ao menos uma linha.");
  }
  const header = rawRows[0].map(normalizeHeader);
  const ni = header.findIndex((x) => ["nome", "name", "razao social", "razão social"].includes(x));
  const ei = header.findIndex((x) => ["email", "e-mail"].includes(x));
  const pi = header.findIndex((x) => ["telefone", "phone", "whatsapp", "celular"].includes(x));
  const di = header.findIndex((x) => ["documento", "cpf", "cnpj", "cpf/cnpj"].includes(x));

  if (ni < 0) {
    throw new Error("O arquivo precisa da coluna nome.");
  }

  const rows: ParsedImportRow[] = [];
  for (let i = 1; i < rawRows.length; i++) {
    const r = rawRows[i];
    const nome = String(r[ni] || "").trim();
    const email = ei >= 0 ? String(r[ei] || "").trim().toLowerCase() || null : null;
    const telefone = pi >= 0 ? String(r[pi] || "").trim() || null : null;
    const documento = di >= 0 ? String(r[di] || "").replace(/\D/g, "") || null : null;
    // Skip fully empty rows
    if (!nome && !email && !telefone && !documento) continue;
    const rawObj: Record<string, string> = {};
    header.forEach((h, idx) => {
      rawObj[h] = String(r[idx] || "").trim();
    });
    rows.push({
      numeroLinha: i + 1, // 1-based including header => data row i+1 in file
      nome,
      email,
      telefone,
      documento,
      raw: rawObj,
    });
  }
  return { rows, totalDataRows: rows.length };
}