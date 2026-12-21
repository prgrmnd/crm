export type ImportStatus = "pendente" | "processando" | "concluida" | "falhou";
export type ImportLineStatus = "importado" | "duplicado" | "invalido";

export const IMPORT_MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB
export const IMPORT_MAX_ROWS = 10_000;
export const IMPORT_MAX_XLSX_UNCOMPRESSED_BYTES = 25 * 1024 * 1024; // 25 MB anti-zip-bomb
export const IMPORT_MAX_XLSX_COMPRESSION_RATIO = 100;

export const IMPORT_TEMPLATE_HEADERS = [
  "nome",
  "email",
  "telefone",
  "documento",
  "tipo",
  "origem",
  "classificacao",
] as const;

export interface ParsedImportRow {
  /** Número real da linha no arquivo original (base 1, incluindo cabeçalho). */
  numeroLinha: number;
  nome: string;
  email: string | null;
  telefone: string | null;
  documento: string | null;
  tipo: string | null;
  origem: string | null;
  classificacao: string | null;
  raw: Record<string, string>;
}

export interface ImportParseResult {
  rows: ParsedImportRow[];
  totalDataRows: number;
  format: "csv" | "xlsx";
}

export interface ImportColumnMap {
  nome: number;
  email: number;
  telefone: number;
  documento: number;
  tipo: number;
  origem: number;
  classificacao: number;
}

export class ImportError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ImportError";
    this.status = status;
    this.code = code;
  }
}

export function normalizeImportHeader(header: string): string {
  return String(header ?? "")
    .replace(/^\uFEFF/, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ");
}

const FORMULA_INJECTION_LEADING_REGEX = /^[\t\r=+\-@]+/;
const PHONE_COUNTRY_PLUS_REGEX = /^\+55[\s().\-\d]{8,20}$/;

/**
 * Neutraliza prefixos de fórmula / CSV injection (`=`, `+`, `-`, `@`, `\t`, `\r`)
 * ao armazenar dados importados em texto ou JSON.
 */
export function neutralizeFormulaInjection(
  value: string,
  options: { allowPhonePlus?: boolean } = {},
): string {
  const raw = String(value ?? "").replace(/\0/g, "");
  const trimmed = raw.trim();
  if (!trimmed) return "";

  if (options.allowPhonePlus && PHONE_COUNTRY_PLUS_REGEX.test(trimmed)) {
    return trimmed;
  }

  // Remove prefixos de controle/fórmula no início da célula (incluindo `\t=` ou `\r+`)
  const stripped = raw.replace(/^[\s\t\r]*/, "");
  if (FORMULA_INJECTION_LEADING_REGEX.test(stripped)) {
    return stripped.replace(FORMULA_INJECTION_LEADING_REGEX, "").trim();
  }
  return trimmed;
}

/**
 * Escapa uma célula para exportação CSV protegendo contra CSV/formula injection.
 */
export function sanitizeCsvExportCell(value: string): string {
  const str = String(value ?? "");
  const safe = /^[\t\r=+\-@]/.test(str) ? `'${str}` : str;
  if (/[",\r\n;]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function resolveImportColumnMap(headers: string[]): ImportColumnMap {
  const normalized = headers.map(normalizeImportHeader);

  const findCol = (aliases: readonly string[]) =>
    normalized.findIndex((h) => aliases.includes(h));

  const nome = findCol([
    "nome",
    "name",
    "nome completo",
    "razao social",
    "contato",
  ]);
  const email = findCol(["email", "e-mail", "correio eletronico", "mail"]);
  const telefone = findCol([
    "telefone",
    "phone",
    "whatsapp",
    "celular",
    "fone",
    "tel",
  ]);
  const documento = findCol([
    "documento",
    "cpf",
    "cnpj",
    "cpf/cnpj",
    "cpf_cnpj",
    "cpf ou cnpj",
  ]);
  const tipo = findCol(["tipo", "tipo_pessoa", "tipo pessoa", "pf/pj"]);
  const origem = findCol(["origem", "canal", "canal de origem"]);
  const classificacao = findCol([
    "classificacao",
    "funil",
    "direcao",
    "inbound/outbound",
  ]);

  if (nome < 0) {
    throw new ImportError(
      400,
      "MISSING_REQUIRED_COLUMN",
      "O arquivo precisa conter a coluna obrigatória 'nome'.",
    );
  }

  return { nome, email, telefone, documento, tipo, origem, classificacao };
}

export function buildParsedRow(
  numeroLinha: number,
  cells: string[],
  headers: string[],
  colMap: ImportColumnMap,
): ParsedImportRow | null {
  const getCell = (idx: number) => (idx >= 0 ? String(cells[idx] ?? "") : "");

  const hasAnyContent = cells.some((c) => String(c ?? "").trim().length > 0);
  if (!hasAnyContent) return null;

  const nome = neutralizeFormulaInjection(getCell(colMap.nome));
  const rawEmail = neutralizeFormulaInjection(getCell(colMap.email));
  const email = rawEmail ? rawEmail.toLowerCase() : null;

  const rawPhone = neutralizeFormulaInjection(getCell(colMap.telefone), {
    allowPhonePlus: true,
  });
  const telefone = rawPhone || null;

  const rawDoc = neutralizeFormulaInjection(getCell(colMap.documento));
  const documento = rawDoc ? rawDoc.replace(/\D/g, "") || rawDoc : null;

  const tipo = neutralizeFormulaInjection(getCell(colMap.tipo)) || null;
  const origem = neutralizeFormulaInjection(getCell(colMap.origem)) || null;
  const classificacao =
    neutralizeFormulaInjection(getCell(colMap.classificacao)) || null;

  const raw: Record<string, string> = {};
  headers.forEach((h, idx) => {
    const key = normalizeImportHeader(h) || `coluna_${idx + 1}`;
    raw[key] = neutralizeFormulaInjection(String(cells[idx] ?? ""), {
      allowPhonePlus: idx === colMap.telefone,
    });
  });

  return {
    numeroLinha,
    nome,
    email,
    telefone,
    documento,
    tipo,
    origem,
    classificacao,
    raw,
  };
}
