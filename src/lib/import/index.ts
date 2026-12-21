import { parseCsvBuffer } from "./csv-parser.ts";
import {
  IMPORT_TEMPLATE_HEADERS,
  ImportError,
  sanitizeCsvExportCell,
  type ImportParseResult,
} from "./import-types.ts";
import { buildMinimalXlsxBuffer, parseXlsxBuffer } from "./xlsx-parser.ts";

export * from "./import-types.ts";
export { parseCsvBuffer } from "./csv-parser.ts";
export {
  buildMinimalXlsxBuffer,
  buildZipBuffer,
  parseXlsxBuffer,
} from "./xlsx-parser.ts";

const XLSX_MIME =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const CSV_MIMES = new Set([
  "text/csv",
  "application/csv",
  "text/plain",
  "application/vnd.ms-excel",
]);

export function resolveImportFileFormat(
  fileName: string,
  mimeType?: string | null,
): { format: "csv" | "xlsx"; canonicalMimeType: string } {
  const lowerName = String(fileName ?? "").trim().toLowerCase();
  const normalizedMime = String(mimeType ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();

  if (lowerName.endsWith(".xlsx")) {
    if (
      normalizedMime &&
      normalizedMime !== XLSX_MIME &&
      normalizedMime !== "application/octet-stream"
    ) {
      throw new ImportError(
        415,
        "UNSUPPORTED_FILE_TYPE",
        "Tipo MIME incompatível com arquivo XLSX.",
      );
    }
    return { format: "xlsx", canonicalMimeType: XLSX_MIME };
  }

  if (lowerName.endsWith(".csv")) {
    if (
      normalizedMime &&
      !CSV_MIMES.has(normalizedMime) &&
      normalizedMime !== "application/octet-stream"
    ) {
      throw new ImportError(
        415,
        "UNSUPPORTED_FILE_TYPE",
        "Tipo MIME incompatível com arquivo CSV.",
      );
    }
    return { format: "csv", canonicalMimeType: "text/csv" };
  }

  throw new ImportError(
    415,
    "UNSUPPORTED_FILE_TYPE",
    "Formato não suportado. Envie um arquivo .csv ou .xlsx.",
  );
}

export function parseImportBuffer(
  buffer: Buffer,
  fileName: string,
  mimeType?: string | null,
): ImportParseResult {
  const { format } = resolveImportFileFormat(fileName, mimeType);
  return format === "xlsx" ? parseXlsxBuffer(buffer) : parseCsvBuffer(buffer);
}

const TEMPLATE_SAMPLE_ROWS: string[][] = [
  [...IMPORT_TEMPLATE_HEADERS],
  [
    "Maria das Graças Silva",
    "maria.silva@exemplo.org",
    "86999887766",
    "52998224725",
    "PF",
    "Site",
    "Inbound",
  ],
  [
    "Associação Amigos da Luz",
    "contato@amigosdaluz.org",
    "8633214567",
    "11222333000181",
    "PJ",
    "Evento",
    "Outbound",
  ],
];

export function buildImportTemplateCsv(): string {
  const lines = TEMPLATE_SAMPLE_ROWS.map((row) =>
    row.map(sanitizeCsvExportCell).join(","),
  );
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

export function buildImportTemplateXlsx(): Buffer {
  return buildMinimalXlsxBuffer(TEMPLATE_SAMPLE_ROWS);
}
