import { deflateRawSync, inflateRawSync } from "node:zlib";
import { Parser } from "htmlparser2";
import {
  buildParsedRow,
  IMPORT_MAX_FILE_SIZE_BYTES,
  IMPORT_MAX_ROWS,
  IMPORT_MAX_XLSX_COMPRESSION_RATIO,
  IMPORT_MAX_XLSX_UNCOMPRESSED_BYTES,
  ImportError,
  resolveImportColumnMap,
  type ImportParseResult,
  type ParsedImportRow,
} from "./import-types.ts";

const ZIP_LOCAL_HEADER_SIGNATURE = 0x04034b50;
const ZIP_CENTRAL_DIR_SIGNATURE = 0x02014b50;
const ZIP_EOCD_SIGNATURE = 0x06054b50;
const MAX_ZIP_ENTRIES = 1024;
const ONE_MB = 1024 * 1024;

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function assertZipMagicBytes(buffer: Buffer): void {
  if (
    buffer.length < 22 ||
    buffer[0] !== 0x50 ||
    buffer[1] !== 0x4b ||
    buffer[2] !== 0x03 ||
    buffer[3] !== 0x04
  ) {
    throw new ImportError(
      400,
      "INVALID_XLSX_FILE",
      "Arquivo XLSX inválido (assinatura ZIP ausente ou corrompida).",
    );
  }
}

function findEndOfCentralDirectory(buffer: Buffer): number {
  const minOffset = Math.max(0, buffer.length - 65_557);
  for (let i = buffer.length - 22; i >= minOffset; i--) {
    if (buffer.readUInt32LE(i) === ZIP_EOCD_SIGNATURE) {
      return i;
    }
  }
  throw new ImportError(
    400,
    "INVALID_XLSX_FILE",
    "Arquivo XLSX inválido ou corrompido (estrutura ZIP incompleta).",
  );
}

function normalizeZipPath(rawName: string): string {
  const normalized = rawName.replace(/\\/g, "/");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.includes("\0") ||
    normalized.split("/").includes("..")
  ) {
    throw new ImportError(
      400,
      "INVALID_XLSX_FILE",
      "Arquivo XLSX contém caminhos internos inválidos.",
    );
  }
  return normalized;
}

function readZipCentralDirectory(buffer: Buffer): Map<string, ZipEntry> {
  const eocdOffset = findEndOfCentralDirectory(buffer);
  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (
    entryCount === 0 ||
    entryCount > MAX_ZIP_ENTRIES ||
    centralDirOffset + centralDirSize > eocdOffset
  ) {
    throw new ImportError(
      400,
      "INVALID_XLSX_FILE",
      "Estrutura interna do arquivo XLSX inválida ou excede o limite permitido.",
    );
  }

  const entries = new Map<string, ZipEntry>();
  let pos = centralDirOffset;

  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > centralDirOffset + centralDirSize) {
      throw new ImportError(
        400,
        "INVALID_XLSX_FILE",
        "Diretório central do arquivo XLSX truncado.",
      );
    }
    if (buffer.readUInt32LE(pos) !== ZIP_CENTRAL_DIR_SIGNATURE) {
      throw new ImportError(
        400,
        "INVALID_XLSX_FILE",
        "Assinatura de entrada ZIP inválida no arquivo XLSX.",
      );
    }

    const method = buffer.readUInt16LE(pos + 10);
    const compressedSize = buffer.readUInt32LE(pos + 20);
    const uncompressedSize = buffer.readUInt32LE(pos + 24);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const localHeaderOffset = buffer.readUInt32LE(pos + 42);

    const nextPos = pos + 46 + nameLen + extraLen + commentLen;
    if (nextPos > centralDirOffset + centralDirSize) {
      throw new ImportError(
        400,
        "INVALID_XLSX_FILE",
        "Entrada de metadados truncada no arquivo XLSX.",
      );
    }

    const name = normalizeZipPath(
      buffer.subarray(pos + 46, pos + 46 + nameLen).toString("utf8"),
    );

    entries.set(name, {
      name,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    pos = nextPos;
  }

  return entries;
}

function extractZipEntryText(
  buffer: Buffer,
  entry: ZipEntry,
  budget: { remainingBytes: number },
): string {
  const offset = entry.localHeaderOffset;
  if (offset + 30 > buffer.length) {
    throw new ImportError(
      400,
      "INVALID_XLSX_FILE",
      "Cabeçalho local truncado no arquivo XLSX.",
    );
  }
  if (buffer.readUInt32LE(offset) !== ZIP_LOCAL_HEADER_SIGNATURE) {
    throw new ImportError(
      400,
      "INVALID_XLSX_FILE",
      "Cabeçalho local inválido no arquivo XLSX.",
    );
  }

  const localNameLen = buffer.readUInt16LE(offset + 26);
  const localExtraLen = buffer.readUInt16LE(offset + 28);
  const dataStart = offset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;

  if (dataEnd > buffer.length || dataStart < 0) {
    throw new ImportError(
      400,
      "INVALID_XLSX_FILE",
      "Conteúdo comprimido truncado no arquivo XLSX.",
    );
  }

  if (entry.uncompressedSize > budget.remainingBytes) {
    throw new ImportError(
      400,
      "XLSX_DECOMPRESSION_LIMIT",
      "O arquivo XLSX excede o limite seguro de conteúdo descompactado.",
    );
  }

  if (
    entry.compressedSize > 0 &&
    entry.uncompressedSize > ONE_MB &&
    entry.uncompressedSize / entry.compressedSize >
      IMPORT_MAX_XLSX_COMPRESSION_RATIO
  ) {
    throw new ImportError(
      400,
      "XLSX_DECOMPRESSION_LIMIT",
      "Taxa de compressão suspeita detectada no arquivo XLSX.",
    );
  }

  const slice = buffer.subarray(dataStart, dataEnd);
  let out: Buffer;

  if (entry.method === 0) {
    if (slice.length > budget.remainingBytes) {
      throw new ImportError(
        400,
        "XLSX_DECOMPRESSION_LIMIT",
        "O arquivo XLSX excede o limite seguro de conteúdo descompactado.",
      );
    }
    out = slice;
  } else if (entry.method === 8) {
    try {
      out = inflateRawSync(slice, {
        maxOutputLength: budget.remainingBytes,
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ERR_BUFFER_TOO_LARGE") {
        throw new ImportError(
          400,
          "XLSX_DECOMPRESSION_LIMIT",
          "O arquivo XLSX excede o limite seguro de conteúdo descompactado.",
        );
      }
      throw new ImportError(
        400,
        "INVALID_XLSX_FILE",
        "Falha ao descompactar a planilha XLSX.",
      );
    }
  } else {
    throw new ImportError(
      400,
      "INVALID_XLSX_FILE",
      "Método de compressão ZIP não suportado no arquivo XLSX.",
    );
  }

  if (
    entry.compressedSize > 0 &&
    out.length > ONE_MB &&
    out.length / entry.compressedSize > IMPORT_MAX_XLSX_COMPRESSION_RATIO
  ) {
    throw new ImportError(
      400,
      "XLSX_DECOMPRESSION_LIMIT",
      "Taxa de compressão suspeita detectada no arquivo XLSX.",
    );
  }

  budget.remainingBytes -= out.length;
  return out.toString("utf8");
}

function parseSharedStringsXml(xml: string): string[] {
  const strings: string[] = [];
  let inSi = false;
  let inText = false;
  let current = "";

  const parser = new Parser(
    {
      onopentag(name) {
        const local = name.includes(":") ? name.split(":").pop()! : name;
        if (local === "si") {
          inSi = true;
          current = "";
        } else if (inSi && local === "t") {
          inText = true;
        }
      },
      ontext(text) {
        if (inSi && inText) current += text;
      },
      onclosetag(name) {
        const local = name.includes(":") ? name.split(":").pop()! : name;
        if (local === "t") {
          inText = false;
        } else if (local === "si") {
          strings.push(current);
          inSi = false;
          current = "";
        }
      },
    },
    { xmlMode: true, decodeEntities: true },
  );

  parser.write(xml);
  parser.end();
  return strings;
}

function resolveFirstWorksheetPath(
  entries: Map<string, ZipEntry>,
  buffer: Buffer,
  budget: { remainingBytes: number },
): string {
  const workbookEntry = entries.get("xl/workbook.xml");
  const relsEntry = entries.get("xl/_rels/workbook.xml.rels");

  if (workbookEntry && relsEntry) {
    let firstRid: string | null = null;
    const wbXml = extractZipEntryText(buffer, workbookEntry, budget);
    const wbParser = new Parser(
      {
        onopentag(name, attribs) {
          const local = name.includes(":") ? name.split(":").pop()! : name;
          if (local === "sheet" && !firstRid) {
            firstRid = attribs["r:id"] || attribs.id || null;
          }
        },
      },
      { xmlMode: true },
    );
    wbParser.write(wbXml);
    wbParser.end();

    if (firstRid) {
      let target: string | null = null;
      const relsXml = extractZipEntryText(buffer, relsEntry, budget);
      const relsParser = new Parser(
        {
          onopentag(name, attribs) {
            const local = name.includes(":") ? name.split(":").pop()! : name;
            if (local === "Relationship" && attribs.Id === firstRid) {
              target = attribs.Target || null;
            }
          },
        },
        { xmlMode: true },
      );
      relsParser.write(relsXml);
      relsParser.end();

      if (target) {
        const cleaned = String(target).replace(/^\/+/, "");
        const candidate = cleaned.startsWith("xl/") ? cleaned : `xl/${cleaned}`;
        if (entries.has(candidate)) {
          return candidate;
        }
      }
    }
  }

  const fallback = [...entries.keys()]
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))[0];

  if (!fallback) {
    throw new ImportError(
      400,
      "INVALID_XLSX_FILE",
      "Nenhuma aba de planilha encontrada no arquivo XLSX.",
    );
  }
  return fallback;
}

function columnLettersToIndex(letters: string): number {
  let index = 0;
  for (let i = 0; i < letters.length; i++) {
    const code = letters.charCodeAt(i) - 64;
    if (code < 1 || code > 26) return -1;
    index = index * 26 + code;
  }
  return index - 1;
}

interface SheetRow {
  lineNumber: number;
  cells: string[];
}

function parseWorksheetXml(xml: string, sharedStrings: string[]): SheetRow[] {
  const rows: SheetRow[] = [];
  let inRow = false;
  let currentLineNumber = 0;
  let currentCells: string[] = [];
  let nextColFallback = 0;

  let inCell = false;
  let cellCol = 0;
  let cellType = "";
  let inValue = false;
  let inInlineText = false;
  let cellBuffer = "";

  const parser = new Parser(
    {
      onopentag(name, attribs) {
        const local = name.includes(":") ? name.split(":").pop()! : name;
        if (local === "row") {
          inRow = true;
          const rAttr = Number.parseInt(attribs.r ?? "", 10);
          currentLineNumber =
            Number.isInteger(rAttr) && rAttr > 0
              ? rAttr
              : currentLineNumber + 1;
          currentCells = [];
          nextColFallback = 0;
        } else if (inRow && local === "c") {
          inCell = true;
          cellType = attribs.t ?? "";
          cellBuffer = "";
          const refLetters = (attribs.r ?? "").replace(/\d+/g, "").toUpperCase();
          const parsedCol = refLetters ? columnLettersToIndex(refLetters) : -1;
          cellCol = parsedCol >= 0 ? parsedCol : nextColFallback;
          nextColFallback = cellCol + 1;
        } else if (inCell && local === "v") {
          inValue = true;
        } else if (inCell && local === "t") {
          inInlineText = true;
        }
      },
      ontext(text) {
        if (inCell && (inValue || inInlineText)) {
          cellBuffer += text;
        }
      },
      onclosetag(name) {
        const local = name.includes(":") ? name.split(":").pop()! : name;
        if (local === "v") {
          inValue = false;
        } else if (local === "t") {
          inInlineText = false;
        } else if (local === "c" && inCell) {
          let resolved = cellBuffer;
          if (cellType === "s") {
            const idx = Number.parseInt(cellBuffer.trim(), 10);
            resolved =
              Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length
                ? sharedStrings[idx]
                : "";
          } else if (cellType === "b") {
            resolved = cellBuffer.trim() === "1" ? "true" : "false";
          }
          if (cellCol >= 0 && cellCol < 256) {
            currentCells[cellCol] = resolved;
          }
          inCell = false;
          cellBuffer = "";
        } else if (local === "row" && inRow) {
          if (currentCells.some((c) => String(c ?? "").trim().length > 0)) {
            rows.push({
              lineNumber: currentLineNumber,
              cells: currentCells,
            });
          }
          inRow = false;
        }
      },
    },
    { xmlMode: true, decodeEntities: true },
  );

  parser.write(xml);
  parser.end();
  return rows;
}

export function parseXlsxBuffer(buffer: Buffer): ImportParseResult {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new ImportError(
      400,
      "EMPTY_FILE",
      "O arquivo XLSX enviado está vazio.",
    );
  }
  if (buffer.length > IMPORT_MAX_FILE_SIZE_BYTES) {
    throw new ImportError(
      413,
      "FILE_TOO_LARGE",
      "O arquivo excede o limite máximo de 5 MB.",
    );
  }

  assertZipMagicBytes(buffer);
  const entries = readZipCentralDirectory(buffer);
  const budget = { remainingBytes: IMPORT_MAX_XLSX_UNCOMPRESSED_BYTES };

  const sharedStringsEntry = entries.get("xl/sharedStrings.xml");
  const sharedStrings = sharedStringsEntry
    ? parseSharedStringsXml(
        extractZipEntryText(buffer, sharedStringsEntry, budget),
      )
    : [];

  const worksheetPath = resolveFirstWorksheetPath(entries, buffer, budget);
  const worksheetEntry = entries.get(worksheetPath);
  if (!worksheetEntry) {
    throw new ImportError(
      400,
      "INVALID_XLSX_FILE",
      "Planilha principal não encontrada no arquivo XLSX.",
    );
  }

  const worksheetXml = extractZipEntryText(buffer, worksheetEntry, budget);
  const rawRows = parseWorksheetXml(worksheetXml, sharedStrings);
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
    format: "xlsx",
  };
}

// ---------------------------------------------------------------------------
// Gerador minimalista de arquivo XLSX válido (ZIP + XML) para modelo oficial
// e testes, sem dependências externas vulneráveis.
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    c = CRC32_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function escapeXml(value: string): string {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (ch) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&apos;",
      })[ch] ?? ch,
  );
}

function indexToColumnLetters(index: number): string {
  let n = index + 1;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

export function buildZipBuffer(
  files: Array<{ name: string; content: Buffer; compress?: boolean }>,
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, "utf8");
    const raw = file.content;
    const compress = file.compress ?? true;
    const compressed = compress ? deflateRawSync(raw) : raw;
    const method = compress ? 8 : 0;
    const crc = crc32(raw);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(ZIP_LOCAL_HEADER_SIGNATURE, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(ZIP_CENTRAL_DIR_SIGNATURE, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(ZIP_EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

export function buildMinimalXlsxBuffer(
  rows: Array<{ lineNumber?: number; cells: string[] } | string[]>,
): Buffer {
  const sheetRowsXml = rows
    .map((entry, idx) => {
      const cells = Array.isArray(entry) ? entry : entry.cells;
      const lineNumber = Array.isArray(entry)
        ? idx + 1
        : (entry.lineNumber ?? idx + 1);
      const cellsXml = cells
        .map((val, colIdx) => {
          const ref = `${indexToColumnLetters(colIdx)}${lineNumber}`;
          return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(val)}</t></is></c>`;
        })
        .join("");
      return `<row r="${lineNumber}">${cellsXml}</row>`;
    })
    .join("");

  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    "</Types>";

  const rootRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    "</Relationships>";

  const workbook =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<sheets><sheet name="Contatos" sheetId="1" r:id="rId1"/></sheets>' +
    "</workbook>";

  const workbookRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    "</Relationships>";

  const sheet1 =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<sheetData>${sheetRowsXml}</sheetData>` +
    "</worksheet>";

  return buildZipBuffer([
    { name: "[Content_Types].xml", content: Buffer.from(contentTypes, "utf8") },
    { name: "_rels/.rels", content: Buffer.from(rootRels, "utf8") },
    { name: "xl/workbook.xml", content: Buffer.from(workbook, "utf8") },
    {
      name: "xl/_rels/workbook.xml.rels",
      content: Buffer.from(workbookRels, "utf8"),
    },
    {
      name: "xl/worksheets/sheet1.xml",
      content: Buffer.from(sheet1, "utf8"),
    },
  ]);
}
