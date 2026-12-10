export const ADHESION_LEGAL_DISCLAIMER =
  "AVISO LEGAL: Este Comprovante Institucional de Adesão formaliza exclusivamente o compromisso cadastral de contribuição junto à instituição e não comprova liquidação financeira de doação, não substituindo recibo de pagamento efetivado.";

export interface AdhesionPdfInput {
  protocolo: string;
  emitidoEm: Date;
  instituicao: {
    nome: string;
    documento?: string | null;
    cidade: string;
    uf: string;
  };
  contato: {
    nome: string;
    tipoPessoa: "PF" | "PJ" | string;
    documento?: string | null;
    email?: string | null;
    telefone?: string | null;
  };
  plano: {
    id: string;
    modalidade: "Pontual" | "Recorrente" | string;
    valorPactuado: number;
    diaVencimento: number | null;
    dataAdesao: Date;
    status: string;
  };
}

// Unicode code points above 0xFF that exist in PDF WinAnsiEncoding (Windows-1252).
const WINANSI_SPECIAL_MAP: Record<number, number> = {
  0x20ac: 0x80, // €
  0x201a: 0x82, // ‚
  0x0192: 0x83, // ƒ
  0x201e: 0x84, // „
  0x2026: 0x85, // …
  0x2020: 0x86, // †
  0x2021: 0x87, // ‡
  0x02c6: 0x88, // ˆ
  0x2030: 0x89, // ‰
  0x0160: 0x8a, // Š
  0x2039: 0x8b, // ‹
  0x0152: 0x8c, // Œ
  0x017d: 0x8e, // Ž
  0x2018: 0x91, // ‘
  0x2019: 0x92, // ’
  0x201c: 0x93, // “
  0x201d: 0x94, // ”
  0x2022: 0x95, // •
  0x2013: 0x96, // –
  0x2014: 0x97, // —
  0x02dc: 0x98, // ˜
  0x2122: 0x99, // ™
  0x0161: 0x9a, // š
  0x203a: 0x9b, // ›
  0x0153: 0x9c, // œ
  0x017e: 0x9e, // ž
  0x0178: 0x9f, // Ÿ
};

/**
 * Encodes a Unicode string into a PDF literal string `(...)` using
 * WinAnsiEncoding (Latin-1 / Windows-1252), escaping parentheses and backslashes.
 */
function encodePdfLiteral(text: string): Buffer {
  const bytes: number[] = [0x28]; // '('
  const normalized = String(text ?? "")
    .normalize("NFC")
    .replace(/[\r\n\t]+/g, " ");
  for (const ch of normalized) {
    const code = ch.codePointAt(0) ?? 0x20;
    let b: number;
    if (code >= 0x20 && code <= 0x7e) {
      b = code;
    } else if (code >= 0xa0 && code <= 0xff) {
      b = code;
    } else if (WINANSI_SPECIAL_MAP[code] !== undefined) {
      b = WINANSI_SPECIAL_MAP[code];
    } else {
      // Safe ASCII fallback for unsupported characters outside WinAnsi.
      const folded = ch
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "");
      const fallbackCode = folded.codePointAt(0);
      b =
        fallbackCode && fallbackCode >= 0x20 && fallbackCode <= 0x7e
          ? fallbackCode
          : 0x3f; // '?'
    }

    if (b === 0x28 || b === 0x29 || b === 0x5c) {
      bytes.push(0x5c, b);
    } else {
      bytes.push(b);
    }
  }
  bytes.push(0x29); // ')'
  return Buffer.from(bytes);
}

function formatMoneyBRL(amount: number): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  const fixed = safe.toFixed(2);
  const [intPart, decPart] = fixed.split(".");
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `R$ ${grouped},${decPart}`;
}

function formatDocument(raw: string | null | undefined): string {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.length === 11) {
    return `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6, 9)}-${digits.slice(9)}`;
  }
  if (digits.length === 14) {
    return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8, 12)}-${digits.slice(12)}`;
  }
  return digits || "Não informado";
}

function formatPhone(raw: string | null | undefined): string {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.length === 11) {
    return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
  }
  if (digits.length === 10) {
    return `(${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}`;
  }
  return digits || "Não informado";
}

function formatDateSaoPaulo(date: Date, includeTime = false): string {
  const opts: Intl.DateTimeFormatOptions = includeTime
    ? {
        timeZone: "America/Sao_Paulo",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }
    : {
        timeZone: "America/Sao_Paulo",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
      };
  return new Intl.DateTimeFormat("pt-BR", opts).format(date);
}

function wrapText(text: string, maxChars: number): string[] {
  const words = String(text ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return [""];

  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    if (!current) {
      if (word.length <= maxChars) {
        current = word;
      } else {
        for (let i = 0; i < word.length; i += maxChars) {
          lines.push(word.slice(i, i + maxChars));
        }
      }
      continue;
    }
    if (current.length + 1 + word.length <= maxChars) {
      current += " " + word;
    } else {
      lines.push(current);
      if (word.length <= maxChars) {
        current = word;
      } else {
        for (let i = 0; i < word.length; i += maxChars) {
          const chunk = word.slice(i, i + maxChars);
          if (i + maxChars >= word.length) {
            current = chunk;
          } else {
            lines.push(chunk);
          }
        }
      }
    }
  }
  if (current) lines.push(current);
  return lines;
}

class PdfContentBuilder {
  private readonly chunks: Buffer[] = [];

  raw(command: string): void {
    this.chunks.push(Buffer.from(command + "\n", "latin1"));
  }

  fillRect(x: number, y: number, w: number, h: number, r: number, g: number, b: number): void {
    this.raw(`${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg`);
    this.raw(`${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`);
  }

  strokeRect(
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
    g: number,
    b: number,
    lineWidth = 0.75,
  ): void {
    this.raw(`${lineWidth.toFixed(2)} w`);
    this.raw(`${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} RG`);
    this.raw(`${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re S`);
  }

  line(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    r: number,
    g: number,
    b: number,
    lineWidth = 0.75,
  ): void {
    this.raw(`${lineWidth.toFixed(2)} w`);
    this.raw(`${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} RG`);
    this.raw(`${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S`);
  }

  text(
    x: number,
    y: number,
    value: string,
    options: {
      font?: "F1" | "F2";
      size?: number;
      color?: [number, number, number];
    } = {},
  ): void {
    const font = options.font ?? "F1";
    const size = options.size ?? 10.5;
    const [r, g, b] = options.color ?? [0.12, 0.16, 0.14];
    this.chunks.push(
      Buffer.from(
        `BT /${font} ${size.toFixed(2)} Tf ${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg 1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm `,
        "latin1",
      ),
    );
    this.chunks.push(encodePdfLiteral(value));
    this.chunks.push(Buffer.from(" Tj ET\n", "latin1"));
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

/**
 * Generates a self-contained A4 PDF 1.4 document for the Institutional Adhesion
 * Receipt (PB-020), including donor registration data, adhesion plan details,
 * and the mandatory non-payment legal disclaimer.
 */
export function generateAdhesionReceiptPdf(input: AdhesionPdfInput): Buffer {
  const builder = new PdfContentBuilder();

  const pageWidth = 595.28; // A4 width in pt
  const pageHeight = 841.89; // A4 height in pt
  const margin = 48;
  const contentWidth = pageWidth - margin * 2;

  const brandGreen: [number, number, number] = [0.184, 0.365, 0.275]; // #2F5D46
  const brandGold: [number, number, number] = [0.722, 0.545, 0.29]; // #B88B4A
  const softCream: [number, number, number] = [0.973, 0.969, 0.953]; // #F8F7F3
  const warnBg: [number, number, number] = [0.992, 0.961, 0.902]; // #FDF5E6
  const warnBorder: [number, number, number] = [0.78, 0.52, 0.16];
  const inkDark: [number, number, number] = [0.12, 0.15, 0.13];
  const inkMuted: [number, number, number] = [0.38, 0.42, 0.4];
  const white: [number, number, number] = [1, 1, 1];
  const lineGray: [number, number, number] = [0.85, 0.87, 0.85];

  // Header band
  const headerHeight = 96;
  builder.fillRect(0, pageHeight - headerHeight, pageWidth, headerHeight, ...brandGreen);
  builder.fillRect(0, pageHeight - headerHeight - 4, pageWidth, 4, ...brandGold);

  const instNameLines = wrapText(input.instituicao.nome, 52).slice(0, 2);
  let headerY = pageHeight - 36;
  for (const line of instNameLines) {
    builder.text(margin, headerY, line, { font: "F2", size: 15, color: white });
    headerY -= 18;
  }

  const instSubtitleParts = [
    `${input.instituicao.cidade}, ${input.instituicao.uf}`,
    input.instituicao.documento
      ? `CNPJ ${formatDocument(input.instituicao.documento)}`
      : null,
  ].filter(Boolean);
  builder.text(margin, pageHeight - 78, instSubtitleParts.join(" · "), {
    font: "F1",
    size: 9.5,
    color: [0.88, 0.93, 0.9],
  });

  // Document title & metadata
  let y = pageHeight - headerHeight - 38;
  builder.text(margin, y, "COMPROVANTE INSTITUCIONAL DE ADESÃO", {
    font: "F2",
    size: 15.5,
    color: brandGreen,
  });
  y -= 18;
  builder.text(
    margin,
    y,
    "Termo de Compromisso de Contribuição · Registro Cadastral",
    { font: "F1", size: 10.5, color: inkMuted },
  );
  y -= 18;
  builder.text(
    margin,
    y,
    `Protocolo: ${input.protocolo}   ·   Emitido em: ${formatDateSaoPaulo(input.emitidoEm, true)} (Horário de Brasília)`,
    { font: "F1", size: 9, color: inkMuted },
  );
  y -= 14;
  builder.line(margin, y, pageWidth - margin, y, ...lineGray, 1);

  // Highlighted commitment summary box
  y -= 16;
  const summaryBoxHeight = 68;
  builder.fillRect(margin, y - summaryBoxHeight, contentWidth, summaryBoxHeight, ...softCream);
  builder.strokeRect(margin, y - summaryBoxHeight, contentWidth, summaryBoxHeight, ...lineGray, 0.8);

  const valorFmt = formatMoneyBRL(input.plano.valorPactuado);
  const vencimentoFmt =
    input.plano.modalidade === "Recorrente" && input.plano.diaVencimento
      ? `Todo dia ${input.plano.diaVencimento}`
      : "Contribuição única";

  builder.text(margin + 16, y - 22, "COMPROMISSO PACTUADO", {
    font: "F2",
    size: 8.5,
    color: brandGold,
  });
  builder.text(margin + 16, y - 46, valorFmt, {
    font: "F2",
    size: 20,
    color: brandGreen,
  });
  builder.text(
    margin + 210,
    y - 26,
    `Modalidade: ${input.plano.modalidade}`,
    { font: "F2", size: 10.5, color: inkDark },
  );
  builder.text(
    margin + 210,
    y - 44,
    `Vencimento: ${vencimentoFmt}`,
    { font: "F1", size: 10, color: inkMuted },
  );
  builder.text(
    margin + 210,
    y - 59,
    `Situação do plano: ${input.plano.status}`,
    { font: "F1", size: 9.5, color: inkMuted },
  );

  y -= summaryBoxHeight + 28;

  // Section 1: Donor registration details
  const drawSectionTitle = (title: string) => {
    builder.text(margin, y, title, {
      font: "F2",
      size: 11,
      color: brandGreen,
    });
    y -= 6;
    builder.line(margin, y, pageWidth - margin, y, ...brandGold, 1);
    y -= 18;
  };

  const drawFieldRow = (label: string, value: string) => {
    const valueLines = wrapText(value, 56);
    builder.text(margin, y, label, {
      font: "F2",
      size: 9.5,
      color: inkMuted,
    });
    for (let i = 0; i < valueLines.length; i++) {
      builder.text(margin + 145, y - i * 14, valueLines[i], {
        font: "F1",
        size: 10,
        color: inkDark,
      });
    }
    y -= Math.max(1, valueLines.length) * 14 + 6;
  };

  drawSectionTitle("1. DADOS CADASTRAIS DO DOADOR");
  const tipoLabel =
    input.contato.tipoPessoa === "PJ"
      ? "Pessoa Jurídica (PJ)"
      : "Pessoa Física (PF)";
  drawFieldRow("Nome / Razão Social:", input.contato.nome);
  drawFieldRow("Tipo de Pessoa:", tipoLabel);
  drawFieldRow(
    input.contato.tipoPessoa === "PJ" ? "CNPJ:" : "CPF:",
    formatDocument(input.contato.documento),
  );
  drawFieldRow("E-mail:", input.contato.email?.trim() || "Não informado");
  drawFieldRow("Telefone:", formatPhone(input.contato.telefone));

  y -= 10;

  // Section 2: Adhesion plan details
  drawSectionTitle("2. DADOS DO PLANO DE ADESÃO");
  drawFieldRow("Identificador do Plano:", input.plano.id);
  drawFieldRow("Modalidade:", input.plano.modalidade);
  drawFieldRow("Valor Pactuado:", valorFmt);
  drawFieldRow("Dia de Vencimento:", vencimentoFmt);
  drawFieldRow("Data da Adesão:", formatDateSaoPaulo(input.plano.dataAdesao, true));
  drawFieldRow("Situação:", input.plano.status);

  y -= 12;

  // Section 3: Mandatory legal disclaimer box
  const legalLines = wrapText(ADHESION_LEGAL_DISCLAIMER, 74);
  const legalBoxHeight = 30 + legalLines.length * 14;
  builder.fillRect(margin, y - legalBoxHeight, contentWidth, legalBoxHeight, ...warnBg);
  builder.strokeRect(margin, y - legalBoxHeight, contentWidth, legalBoxHeight, ...warnBorder, 1.2);
  builder.fillRect(margin, y - legalBoxHeight, 5, legalBoxHeight, ...warnBorder);

  builder.text(margin + 16, y - 18, "DECLARAÇÃO E AVISO LEGAL OBRIGATÓRIO", {
    font: "F2",
    size: 9.5,
    color: [0.55, 0.34, 0.06],
  });
  let legalY = y - 34;
  for (const line of legalLines) {
    builder.text(margin + 16, legalY, line, {
      font: "F1",
      size: 9.5,
      color: inkDark,
    });
    legalY -= 14;
  }

  y -= legalBoxHeight + 24;

  // Institutional gratitude note
  builder.text(
    margin,
    Math.max(y, 96),
    `Obrigado por caminhar com ${input.instituicao.nome}.`,
    { font: "F1", size: 10, color: inkMuted },
  );

  // Footer
  builder.line(margin, 64, pageWidth - margin, 64, ...lineGray, 0.75);
  builder.text(
    margin,
    48,
    `${input.instituicao.nome} · ${input.instituicao.cidade}, ${input.instituicao.uf}`,
    { font: "F1", size: 8.5, color: inkMuted },
  );
  builder.text(
    margin,
    35,
    "Documento institucional gerado eletronicamente · Termo de adesão sem validade como comprovante de pagamento.",
    { font: "F1", size: 8, color: inkMuted },
  );

  const streamContent = builder.toBuffer();

  // Assemble PDF 1.4 objects with exact byte offsets for xref table
  const objects: Buffer[] = [
    Buffer.from("<< /Type /Catalog /Pages 2 0 R >>", "latin1"),
    Buffer.from("<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "latin1"),
    Buffer.from(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth.toFixed(2)} ${pageHeight.toFixed(2)}] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>`,
      "latin1",
    ),
    Buffer.from(
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
      "latin1",
    ),
    Buffer.from(
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
      "latin1",
    ),
    Buffer.concat([
      Buffer.from(`<< /Length ${streamContent.length} >>\nstream\n`, "latin1"),
      streamContent,
      Buffer.from("endstream", "latin1"),
    ]),
  ];

  const header = Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n", "latin1");
  const parts: Buffer[] = [header];
  const offsets: number[] = [0]; // Object 0 is always free
  let offset = header.length;

  for (let i = 0; i < objects.length; i++) {
    offsets.push(offset);
    const objHeader = Buffer.from(`${i + 1} 0 obj\n`, "latin1");
    const objFooter = Buffer.from("\nendobj\n", "latin1");
    const fullObj = Buffer.concat([objHeader, objects[i], objFooter]);
    parts.push(fullObj);
    offset += fullObj.length;
  }

  const xrefOffset = offset;
  const xrefLines = [
    "xref",
    `0 ${objects.length + 1}`,
    "0000000000 65535 f ",
    ...offsets.slice(1).map((o) => `${String(o).padStart(10, "0")} 00000 n `),
    "trailer",
    `<< /Size ${objects.length + 1} /Root 1 0 R >>`,
    "startxref",
    String(xrefOffset),
    "%%EOF",
    "",
  ];
  parts.push(Buffer.from(xrefLines.join("\n"), "latin1"));

  return Buffer.concat(parts);
}
