export type ImportStatus = "pendente" | "processando" | "concluida" | "falhou";
export type ImportLineStatus = "importado" | "duplicado" | "invalido";

export interface ParsedImportRow {
  numeroLinha: number; // 1-based line number in the original file (including header)
  nome: string;
  email: string | null;
  telefone: string | null;
  documento: string | null;
  raw: Record<string, string>;
}

export interface ImportParseResult {
  rows: ParsedImportRow[];
  totalDataRows: number;
}

export const IMPORT_MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB
export const IMPORT_MAX_ROWS = 10000;