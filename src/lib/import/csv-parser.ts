import {
  buildParsedRow,
  IMPORT_MAX_FILE_SIZE_BYTES,
  IMPORT_MAX_ROWS,
  ImportError,
  resolveImportColumnMap,
  type ImportParseResult,
  type ParsedImportRow,
} from "./import-types.ts";

interface IndexedRawRow {
  /** Número físico da linha inicial deste registro no arquivo (base 1). */
  lineNumber: number;
  cells: string[];
}

function stripBom(text: string): string {
  return text.replace(/^\uFEFF/, "");
}

function detectDelimiter(text: string): "," | ";" {
  let commas = 0;
  let semicolons = 0;
  let quoted = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (quoted && text[i + 1] === '"') {
        i++;
      } else {
        quoted = !quoted;
      }
      continue;
    }
    if (!quoted) {
      if (ch === "\n" || ch === "\r") break;
      if (ch === ",") commas++;
      else if (ch === ";") semicolons++;
    }
  }

  return semicolons > commas ? ";" : ",";
}

/**
 * Faz o parse de CSV preservando o número exato de cada linha no arquivo
 * original (`lineNumber`, base 1), mesmo na presença de linhas em branco ou
 * quebras de linha dentro de campos entre aspas.
 */
function parseCsvWithLineNumbers(text: string): IndexedRawRow[] {
  const cleaned = stripBom(text);
  const sep = detectDelimiter(cleaned);

  const rows: IndexedRawRow[] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let currentPhysicalLine = 1;
  let rowStartLine = 1;
  let rowHasStarted = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (!rowHasStarted) {
      rowStartLine = currentPhysicalLine;
      rowHasStarted = true;
    }

    if (ch === '"') {
      if (quoted && cleaned[i + 1] === '"') {
        cell += '"';
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (ch === sep && !quoted) {
      row.push(cell);
      cell = "";
    } else if ((ch === "\n" || ch === "\r") && !quoted) {
      if (ch === "\r" && cleaned[i + 1] === "\n") i++;
      row.push(cell);
      if (row.some((v) => v.trim().length > 0)) {
        rows.push({ lineNumber: rowStartLine, cells: row });
      }
      row = [];
      cell = "";
      currentPhysicalLine++;
      rowHasStarted = false;
    } else {
      if (ch === "\r" && cleaned[i + 1] === "\n") {
        cell += "\n";
        i++;
        currentPhysicalLine++;
      } else if (ch === "\n" || ch === "\r") {
        cell += "\n";
        currentPhysicalLine++;
      } else {
        cell += ch;
      }
    }
  }

  if (quoted) {
    throw new ImportError(
      400,
      "INVALID_CSV_FILE",
      "Arquivo CSV inválido: aspas não fechadas.",
    );
  }

  if (rowHasStarted) {
    row.push(cell);
    if (row.some((v) => v.trim().length > 0)) {
      rows.push({ lineNumber: rowStartLine, cells: row });
    }
  }

  return rows;
}

export function parseCsvBuffer(buffer: Buffer): ImportParseResult {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new ImportError(
      400,
      "EMPTY_FILE",
      "O arquivo CSV enviado está vazio.",
    );
  }
  if (buffer.length > IMPORT_MAX_FILE_SIZE_BYTES) {
    throw new ImportError(
      413,
      "FILE_TOO_LARGE",
      "O arquivo excede o limite máximo de 5 MB.",
    );
  }
  if (buffer.includes(0)) {
    throw new ImportError(
      400,
      "INVALID_CSV_FILE",
      "O arquivo CSV contém conteúdo binário inválido.",
    );
  }

  const text = buffer.toString("utf8");
  const rawRows = parseCsvWithLineNumbers(text);
  if (rawRows.length < 2) {
    throw new ImportError(
      400,
      "EMPTY_IMPORT_ROWS",
      "Arquivo sem contatos. Inclua o cabeçalho e ao menos uma linha de dados.",
    );
  }

  const headerCells = rawRows[0].cells;
  const colMap = resolveImportColumnMap(headerCells);

  const rows: ParsedImportRow[] = [];
  for (let i = 1; i < rawRows.length; i++) {
    const rawRow = rawRows[i];
    const parsed = buildParsedRow(
      rawRow.lineNumber,
      rawRow.cells,
      headerCells,
      colMap,
    );
    if (!parsed) continue;
    rows.push(parsed);
    if (rows.length > IMPORT_MAX_ROWS) {
      throw new ImportError(
        400,
        "IMPORT_ROW_LIMIT_EXCEEDED",
        `O arquivo excede o limite máximo de ${IMPORT_MAX_ROWS.toLocaleString("pt-BR")} contatos por lote.`,
      );
    }
  }

  if (rows.length === 0) {
    throw new ImportError(
      400,
      "EMPTY_IMPORT_ROWS",
      "Arquivo sem contatos válidos para processamento.",
    );
  }

  return {
    rows,
    totalDataRows: rows.length,
    format: "csv",
  };
}
