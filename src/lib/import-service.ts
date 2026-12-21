import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@/generated/prisma/client.ts";
import { recordAuditEvent } from "@/lib/audit-service.ts";
import type { AuthenticatedUser } from "@/lib/auth-service.ts";
import { isValidUuid } from "@/lib/contact-service.ts";
import D from "@/lib/domain.cjs";
import {
  FileServiceError,
  storeManagedFile,
  verifyStoredFileIntegrity,
} from "@/lib/file-service.ts";
import {
  defaultFileStorage,
  FileStorageError,
  type StorageProvider,
} from "@/lib/file-storage.ts";
import {
  IMPORT_MAX_FILE_SIZE_BYTES,
  IMPORT_MAX_ROWS,
  ImportError,
  parseImportBuffer,
  resolveImportFileFormat,
  type ImportLineStatus,
  type ImportStatus,
  type ParsedImportRow,
} from "@/lib/import/index.ts";

const CHUNK_SIZE = 200;
const DEFAULT_LEASE_MS = 5 * 60 * 1000;
const MAX_LINE_PAGE_SIZE = 200;
const DEFAULT_LINE_PAGE_SIZE = 50;

export interface ImportBatchView {
  id: string;
  listId: string | null;
  listName?: string | null;
  fileId: string;
  fileName: string | null;
  fileSizeBytes: number | null;
  status: ImportStatus;
  totalLines: number | null;
  processed: number;
  imported: number;
  duplicates: number;
  invalid: number;
  attempts: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  lastError: string | null;
}

export interface ImportLineView {
  id: string;
  lineNumber: number;
  status: ImportLineStatus;
  contactId: string | null;
  reason: string | null;
  rawData: Record<string, string> | null;
  createdAt: string;
}

export interface PaginatedImportLinesResult {
  importId: string;
  status: ImportStatus;
  totals: {
    totalLines: number | null;
    processed: number;
    imported: number;
    duplicates: number;
    invalid: number;
  };
  lines: ImportLineView[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface OriginLookup {
  id: string;
  codigo: string;
  nome: string;
  classificacaoFixa: string | null;
}

export interface ValidatedImportContact {
  nome: string;
  tipoPessoa: "PF" | "PJ";
  email: string | null;
  telefone: string | null;
  documento: string | null;
  origemId: string;
  classificacao: "inbound" | "outbound";
}

export type ImportRowValidationResult =
  | { valid: true; data: ValidatedImportContact }
  | { valid: false; reason: string };

function normalizeLookupKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function resolveOriginFromLookup(
  rawOrigin: string | null,
  origins: readonly OriginLookup[],
  defaultOrigin: OriginLookup,
): OriginLookup | null {
  if (!rawOrigin || !rawOrigin.trim()) {
    return defaultOrigin;
  }
  const key = normalizeLookupKey(rawOrigin);
  return (
    origins.find(
      (o) =>
        normalizeLookupKey(o.codigo) === key ||
        normalizeLookupKey(o.nome) === key,
    ) ?? null
  );
}

/**
 * Valida e normaliza uma linha de importação usando exatamente as mesmas regras
 * de domínio de `contact-service.ts` e das constraints do PostgreSQL (`contatos`).
 */
export function validateImportRow(
  row: ParsedImportRow,
  origins: readonly OriginLookup[],
  defaultOrigin: OriginLookup,
): ImportRowValidationResult {
  const nome = D.normalizeName(row.nome ?? "");
  if (!nome || nome.length > 180 || !D.nameValid(nome)) {
    return {
      valid: false,
      reason:
        "Nome ou razão social inválido (mínimo 2 caracteres com letras, até 180).",
    };
  }

  const emailRaw = row.email ? row.email.trim().toLowerCase() : "";
  const email = emailRaw || null;
  if (email && (email.length > 254 || !D.emailValid(email))) {
    return { valid: false, reason: "E-mail inválido." };
  }

  const phoneDigits = row.telefone ? D.normalizePhoneDigits(row.telefone) : "";
  const telefone = phoneDigits || null;
  if (telefone && !D.phoneValid(telefone)) {
    return {
      valid: false,
      reason: "Telefone inválido (informe DDD + 10 ou 11 dígitos).",
    };
  }

  if (!email && !telefone) {
    return {
      valid: false,
      reason: "Informe ao menos um e-mail ou telefone válido.",
    };
  }

  const docRaw = row.documento ? row.documento.trim() : "";
  const docDigits = docRaw.replace(/\D/g, "");
  if (docRaw && !docDigits) {
    return { valid: false, reason: "CPF/CNPJ inválido." };
  }
  const documento = docDigits || null;

  const rawTipo = (row.tipo ?? "").trim().toUpperCase();
  let tipoPessoa: "PF" | "PJ";
  if (rawTipo === "PJ" || rawTipo === "PESSOA JURIDICA" || rawTipo === "PESSOA JURÍDICA") {
    tipoPessoa = "PJ";
  } else if (
    rawTipo === "PF" ||
    rawTipo === "PESSOA FISICA" ||
    rawTipo === "PESSOA FÍSICA"
  ) {
    tipoPessoa = "PF";
  } else if (!rawTipo) {
    tipoPessoa = documento && documento.length === 14 ? "PJ" : "PF";
  } else {
    return {
      valid: false,
      reason: "Tipo de pessoa inválido (use PF ou PJ).",
    };
  }

  if (documento && !D.documentValid(documento, tipoPessoa)) {
    return {
      valid: false,
      reason:
        tipoPessoa === "PF"
          ? "CPF inválido. Confira os 11 dígitos."
          : "CNPJ inválido. Confira os 14 dígitos.",
    };
  }

  const origem = resolveOriginFromLookup(row.origem, origins, defaultOrigin);
  if (!origem) {
    return {
      valid: false,
      reason: `Origem inválida: "${row.origem}".`,
    };
  }

  const rawClassificacao = (row.classificacao ?? "").trim().toLowerCase();
  let classificacao: "inbound" | "outbound";
  if (!rawClassificacao) {
    classificacao = "inbound";
  } else if (rawClassificacao === "inbound" || rawClassificacao === "outbound") {
    classificacao = rawClassificacao;
  } else {
    return {
      valid: false,
      reason: "Classificação inválida (use Inbound ou Outbound).",
    };
  }

  if (origem.classificacaoFixa === "inbound") {
    classificacao = "inbound";
  }

  return {
    valid: true,
    data: {
      nome,
      tipoPessoa,
      email,
      telefone,
      documento,
      origemId: origem.id,
      classificacao,
    },
  };
}

function mapBatchView(
  row: {
    id: string;
    listaId: string | null;
    arquivoId: string;
    status: string;
    totalLinhas: number | null;
    processados: number;
    importados: number;
    duplicados: number;
    invalidos: number;
    tentativas: number;
    criadoEm: Date;
    iniciadoEm: Date | null;
    concluidoEm: Date | null;
    ultimoErro: string | null;
    lista?: { nome: string } | null;
    arquivo?: { nomeOriginal: string; tamanhoBytes: number } | null;
  },
): ImportBatchView {
  return {
    id: row.id,
    listId: row.listaId,
    listName: row.lista?.nome ?? null,
    fileId: row.arquivoId,
    fileName: row.arquivo?.nomeOriginal ?? null,
    fileSizeBytes: row.arquivo?.tamanhoBytes ?? null,
    status: row.status as ImportStatus,
    totalLines: row.totalLinhas,
    processed: row.processados,
    imported: row.importados,
    duplicates: row.duplicados,
    invalid: row.invalidos,
    attempts: row.tentativas,
    createdAt: row.criadoEm.toISOString(),
    startedAt: row.iniciadoEm?.toISOString() ?? null,
    finishedAt: row.concluidoEm?.toISOString() ?? null,
    lastError: row.ultimoErro,
  };
}

export interface CreateImportBatchInput {
  listId: string;
  fileName: string;
  mimeType?: string | null;
  content: Buffer;
  idempotencyKey?: string | null;
  correlationId: string;
  storage?: StorageProvider;
}

/**
 * Valida o upload (CSV/XLSX <= 5 MB, <= 10.000 linhas), armazena o arquivo em
 * `arquivos_anexos` (`categoria = 'importacao_contatos'`, SHA-256) e registra
 * o lote em `importacoes_contatos` com status `pendente` para processamento
 * assíncrono seguro.
 */
export async function createImportBatch(
  db: Prisma.TransactionClient,
  actor: AuthenticatedUser,
  input: CreateImportBatchInput,
): Promise<ImportBatchView> {
  if (!isValidUuid(input.listId)) {
    throw new ImportError(
      400,
      "INVALID_LIST_ID",
      "Identificador de lista inválido.",
    );
  }

  const list = await db.listaContato.findUnique({
    where: { id: input.listId },
    select: { id: true, nome: true, situacao: true },
  });
  if (!list) {
    throw new ImportError(404, "LIST_NOT_FOUND", "Lista não encontrada.");
  }
  if (list.situacao === "arquivada") {
    throw new ImportError(
      409,
      "LIST_ARCHIVED",
      "Não é possível importar contatos para uma lista arquivada.",
    );
  }

  if (!Buffer.isBuffer(input.content) || input.content.length === 0) {
    throw new ImportError(400, "EMPTY_FILE", "Envie um arquivo CSV ou XLSX.");
  }
  if (input.content.length > IMPORT_MAX_FILE_SIZE_BYTES) {
    throw new ImportError(
      413,
      "FILE_TOO_LARGE",
      "O arquivo excede o limite máximo de 5 MB.",
    );
  }

  const { canonicalMimeType } = resolveImportFileFormat(
    input.fileName,
    input.mimeType,
  );

  // Validação estrutural prévia: rejeita arquivos corrompidos, zip bombs,
  // ausência da coluna nome ou acima de 10.000 linhas antes de ocupar fila.
  const parsed = parseImportBuffer(
    input.content,
    input.fileName,
    input.mimeType,
  );
  if (parsed.totalDataRows > IMPORT_MAX_ROWS) {
    throw new ImportError(
      400,
      "IMPORT_ROW_LIMIT_EXCEEDED",
      `O arquivo excede o limite máximo de ${IMPORT_MAX_ROWS.toLocaleString("pt-BR")} contatos por lote.`,
    );
  }

  const idempotencyKey = input.idempotencyKey?.trim() || null;

  // Pré-checagem explícita antes de gravar no storage ou inserir no banco,
  // evitando P2002 / 25P02 dentro de transação externa (ex.: withIdempotency)
  // quando a mesma chave é reutilizada em outra lista ou após 24h.
  if (idempotencyKey) {
    const existingBatch = await db.importacaoContato.findFirst({
      where: {
        criadoPorId: actor.id,
        chaveIdempotencia: idempotencyKey,
      },
      select: { id: true },
    });
    if (existingBatch) {
      throw new ImportError(
        409,
        "IDEMPOTENCY_KEY_REUSED",
        "Esta chave de idempotência já foi utilizada em outra importação.",
      );
    }
  }

  let storedFile;
  try {
    storedFile = await storeManagedFile(
      db,
      {
        categoria: "importacao_contatos",
        nomeOriginal: input.fileName,
        mimeType: canonicalMimeType,
        content: input.content,
        criadoPorId: actor.id,
        scopeId: list.id,
      },
      input.storage ?? defaultFileStorage,
    );
  } catch (error) {
    if (error instanceof FileServiceError) {
      throw new ImportError(error.status, error.code, error.message);
    }
    throw error;
  }

  const created = await db.importacaoContato.create({
    data: {
      listaId: list.id,
      arquivoId: storedFile.id,
      criadoPorId: actor.id,
      status: "pendente",
      totalLinhas: parsed.totalDataRows,
      chaveIdempotencia: idempotencyKey,
    },
    include: {
      lista: { select: { nome: true } },
      arquivo: { select: { nomeOriginal: true, tamanhoBytes: true } },
    },
  });

  await recordAuditEvent(
    {
      actorType: "usuario",
      actorId: actor.id,
      action: "importacao.lote_criado",
      entityType: "ImportacaoContato",
      entityId: created.id,
      correlationId: input.correlationId,
      after: {
        listaId: list.id,
        listaNome: list.nome,
        arquivoId: storedFile.id,
        totalLinhas: parsed.totalDataRows,
        status: "pendente",
      },
    },
    db,
  );

  return mapBatchView(created);
}

/**
 * Reivindica atomicamente o próximo lote elegível (`pendente` ou `processando`
 * com `lease_ate` expirado) utilizando `FOR UPDATE SKIP LOCKED`.
 */
export async function claimNextPendingImport(
  prisma: PrismaClient,
  options: { importId?: string; leaseMs?: number } = {},
): Promise<{ id: string } | null> {
  const leaseMs = Math.max(30_000, options.leaseMs ?? DEFAULT_LEASE_MS);
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + leaseMs);

  return prisma.$transaction(async (tx) => {
    const rows = options.importId
      ? await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id
          FROM importacoes_contatos
          WHERE id = ${options.importId}::uuid
            AND (
              status = 'pendente'
              OR (status = 'processando' AND (lease_ate IS NULL OR lease_ate < ${now}))
            )
          FOR UPDATE SKIP LOCKED
          LIMIT 1
        `
      : await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id
          FROM importacoes_contatos
          WHERE status = 'pendente'
             OR (status = 'processando' AND (lease_ate IS NULL OR lease_ate < ${now}))
          ORDER BY criado_em ASC, id ASC
          FOR UPDATE SKIP LOCKED
          LIMIT 1
        `;

    if (rows.length === 0) return null;
    const targetId = rows[0].id;

    await tx.$executeRaw`
      UPDATE importacoes_contatos
      SET status = 'processando',
          iniciado_em = COALESCE(iniciado_em, ${now}),
          tentativas = tentativas + 1,
          lease_ate = ${leaseUntil}
      WHERE id = ${targetId}::uuid
    `;

    return { id: targetId };
  });
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

/**
 * Processa um lote reivindicado linha a linha com importação parcial segura:
 * registros válidos são inseridos em `contatos` e vinculados à lista de forma
 * idempotente; duplicados e inválidos são isolados em `importacao_linhas` sem
 * abortar o lote.
 */
export async function processClaimedImportBatch(
  prisma: PrismaClient,
  importId: string,
  options: {
    storage?: StorageProvider;
    leaseMs?: number;
    correlationId?: string;
  } = {},
): Promise<ImportBatchView> {
  const storage = options.storage ?? defaultFileStorage;
  const leaseMs = Math.max(30_000, options.leaseMs ?? DEFAULT_LEASE_MS);
  const correlationId = options.correlationId ?? randomUUID();

  const batch = await prisma.importacaoContato.findUnique({
    where: { id: importId },
    include: {
      arquivo: true,
      lista: { select: { id: true, nome: true } },
    },
  });

  if (!batch) {
    throw new ImportError(
      404,
      "IMPORT_NOT_FOUND",
      "Lote de importação não encontrado.",
    );
  }

  try {
    let bytes: Buffer;
    try {
      bytes = await storage.readFile(batch.arquivo.caminho);
    } catch (error) {
      if (
        error instanceof FileStorageError &&
        error.code === "FILE_NOT_FOUND"
      ) {
        throw new ImportError(
          404,
          "PHYSICAL_FILE_MISSING",
          "Arquivo físico da importação não encontrado no armazenamento.",
        );
      }
      throw error;
    }

    verifyStoredFileIntegrity(bytes, {
      hashSha256: batch.arquivo.hashSha256,
      tamanhoBytes: batch.arquivo.tamanhoBytes,
    });

    const parsed = parseImportBuffer(
      bytes,
      batch.arquivo.nomeOriginal,
      batch.arquivo.mimeType,
    );

    const [origins, firstStage, existingProcessedRows] = await Promise.all([
      prisma.origem.findMany({
        select: {
          id: true,
          codigo: true,
          nome: true,
          classificacaoFixa: true,
        },
        orderBy: { nome: "asc" },
      }),
      prisma.etapaCaptacao.findFirst({
        orderBy: { ordem: "asc" },
        select: { id: true },
      }),
      prisma.importacaoLinha.findMany({
        where: { importacaoId: batch.id },
        select: { numeroLinha: true },
      }),
    ]);

    if (origins.length === 0 || !firstStage) {
      throw new ImportError(
        500,
        "CATALOG_NOT_READY",
        "Catálogos obrigatórios de origens ou etapas de captação não estão disponíveis.",
      );
    }

    const defaultOrigin =
      origins.find((o) => normalizeLookupKey(o.codigo) === "email") ??
      origins.find((o) => normalizeLookupKey(o.codigo) === "site") ??
      origins[0];

    const alreadyLoggedLines = new Set(
      existingProcessedRows.map((r) => r.numeroLinha),
    );
    const seenEmailsInBatch = new Set<string>();
    const seenDocsInBatch = new Set<string>();

    // Se total_linhas ainda era null, fixa agora antes de incrementar contadores.
    if (batch.totalLinhas !== parsed.totalDataRows) {
      await prisma.importacaoContato.update({
        where: { id: batch.id },
        data: { totalLinhas: parsed.totalDataRows },
      });
    }

    for (let offset = 0; offset < parsed.rows.length; offset += CHUNK_SIZE) {
      const chunk = parsed.rows.slice(offset, offset + CHUNK_SIZE);
      const pendingChunk = chunk.filter(
        (r) => !alreadyLoggedLines.has(r.numeroLinha),
      );
      if (pendingChunk.length === 0) continue;

      // 1. Validação em memória + deduplicação interna do lote
      const validCandidates: Array<{
        row: ParsedImportRow;
        data: ValidatedImportContact;
      }> = [];
      const lineLogs: Array<{
        importacaoId: string;
        numeroLinha: number;
        status: ImportLineStatus;
        contatoId: string | null;
        dadosLinha: Prisma.InputJsonValue;
        motivo: string | null;
      }> = [];

      for (const row of pendingChunk) {
        const validation = validateImportRow(row, origins, defaultOrigin);
        if (!validation.valid) {
          lineLogs.push({
            importacaoId: batch.id,
            numeroLinha: row.numeroLinha,
            status: "invalido",
            contatoId: null,
            dadosLinha: row.raw,
            motivo: validation.reason,
          });
          continue;
        }

        const { email, documento } = validation.data;
        if (email && seenEmailsInBatch.has(email)) {
          lineLogs.push({
            importacaoId: batch.id,
            numeroLinha: row.numeroLinha,
            status: "duplicado",
            contatoId: null,
            dadosLinha: row.raw,
            motivo: "E-mail duplicado no mesmo arquivo.",
          });
          continue;
        }
        if (documento && seenDocsInBatch.has(documento)) {
          lineLogs.push({
            importacaoId: batch.id,
            numeroLinha: row.numeroLinha,
            status: "duplicado",
            contatoId: null,
            dadosLinha: row.raw,
            motivo: "Documento (CPF/CNPJ) duplicado no mesmo arquivo.",
          });
          continue;
        }

        if (email) seenEmailsInBatch.add(email);
        if (documento) seenDocsInBatch.add(documento);
        validCandidates.push({ row, data: validation.data });
      }

      // 2. Consulta em lote de duplicidades existentes no PostgreSQL
      const candidateEmails = validCandidates
        .map((c) => c.data.email)
        .filter((e): e is string => Boolean(e));
      const candidateDocs = validCandidates
        .map((c) => c.data.documento)
        .filter((d): d is string => Boolean(d));

      const existingByEmail = new Map<
        string,
        { id: string; excluidoEm: Date | null }
      >();
      const existingByDoc = new Map<
        string,
        { id: string; excluidoEm: Date | null }
      >();

      if (candidateEmails.length > 0 || candidateDocs.length > 0) {
        const orFilters: Prisma.ContatoWhereInput[] = [];
        if (candidateEmails.length > 0) {
          orFilters.push({ email: { in: candidateEmails } });
        }
        if (candidateDocs.length > 0) {
          orFilters.push({ documento: { in: candidateDocs } });
        }
        const existingContacts = await prisma.contato.findMany({
          where: { OR: orFilters },
          select: { id: true, email: true, documento: true, excluidoEm: true },
        });
        for (const c of existingContacts) {
          if (c.email) {
            existingByEmail.set(c.email.toLowerCase(), {
              id: c.id,
              excluidoEm: c.excluidoEm,
            });
          }
          if (c.documento) {
            existingByDoc.set(c.documento, {
              id: c.id,
              excluidoEm: c.excluidoEm,
            });
          }
        }
      }

      const toCreate: Array<{
        id: string;
        row: ParsedImportRow;
        data: ValidatedImportContact;
      }> = [];

      for (const candidate of validCandidates) {
        const emailHit = candidate.data.email
          ? existingByEmail.get(candidate.data.email)
          : undefined;
        if (emailHit) {
          lineLogs.push({
            importacaoId: batch.id,
            numeroLinha: candidate.row.numeroLinha,
            status: "duplicado",
            contatoId: emailHit.excluidoEm ? null : emailHit.id,
            dadosLinha: candidate.row.raw,
            motivo: emailHit.excluidoEm
              ? "E-mail já vinculado a um contato excluído na base."
              : "Contato já cadastrado com este e-mail.",
          });
          continue;
        }

        const docHit = candidate.data.documento
          ? existingByDoc.get(candidate.data.documento)
          : undefined;
        if (docHit) {
          lineLogs.push({
            importacaoId: batch.id,
            numeroLinha: candidate.row.numeroLinha,
            status: "duplicado",
            contatoId: docHit.excluidoEm ? null : docHit.id,
            dadosLinha: candidate.row.raw,
            motivo: docHit.excluidoEm
              ? "Documento já vinculado a um contato excluído na base."
              : "Contato já cadastrado com este CPF/CNPJ.",
          });
          continue;
        }

        toCreate.push({
          id: randomUUID(),
          row: candidate.row,
          data: candidate.data,
        });
      }

      // 3. Persistência segura do bloco: cria contatos válidos, vincula à lista
      // de forma idempotente, grava importacao_linhas e atualiza totalizadores.
      const nowChunk = new Date();
      const createdContactIds: string[] = [];

      if (toCreate.length > 0) {
        try {
          await prisma.contato.createMany({
            data: toCreate.map((item) => ({
              id: item.id,
              tipoPessoa: item.data.tipoPessoa,
              nome: item.data.nome,
              email: item.data.email,
              telefone: item.data.telefone,
              documento: item.data.documento,
              origemId: item.data.origemId,
              classificacao: item.data.classificacao,
              etapaCaptacaoId: firstStage.id,
              responsavelId: batch.criadoPorId,
              criadoPorId: batch.criadoPorId,
              dataCadastro: nowChunk,
            })),
          });
          for (const item of toCreate) {
            createdContactIds.push(item.id);
            lineLogs.push({
              importacaoId: batch.id,
              numeroLinha: item.row.numeroLinha,
              status: "importado",
              contatoId: item.id,
              dadosLinha: item.row.raw,
              motivo: null,
            });
          }
        } catch (bulkError) {
          // Fallback por linha para isolar colisões concorrentes (P2002) ou
          // rejeições pontuais de constraint sem abortar o lote inteiro.
          if (!isUniqueViolation(bulkError) && !(bulkError instanceof Prisma.PrismaClientKnownRequestError)) {
            throw bulkError;
          }
          for (const item of toCreate) {
            try {
              await prisma.contato.create({
                data: {
                  id: item.id,
                  tipoPessoa: item.data.tipoPessoa,
                  nome: item.data.nome,
                  email: item.data.email,
                  telefone: item.data.telefone,
                  documento: item.data.documento,
                  origemId: item.data.origemId,
                  classificacao: item.data.classificacao,
                  etapaCaptacaoId: firstStage.id,
                  responsavelId: batch.criadoPorId,
                  criadoPorId: batch.criadoPorId,
                  dataCadastro: nowChunk,
                },
              });
              createdContactIds.push(item.id);
              lineLogs.push({
                importacaoId: batch.id,
                numeroLinha: item.row.numeroLinha,
                status: "importado",
                contatoId: item.id,
                dadosLinha: item.row.raw,
                motivo: null,
              });
            } catch (rowError) {
              if (isUniqueViolation(rowError)) {
                lineLogs.push({
                  importacaoId: batch.id,
                  numeroLinha: item.row.numeroLinha,
                  status: "duplicado",
                  contatoId: null,
                  dadosLinha: item.row.raw,
                  motivo:
                    "Contato já cadastrado (conflito concorrente de e-mail ou CPF/CNPJ).",
                });
              } else {
                lineLogs.push({
                  importacaoId: batch.id,
                  numeroLinha: item.row.numeroLinha,
                  status: "invalido",
                  contatoId: null,
                  dadosLinha: item.row.raw,
                  motivo: "Registro rejeitado pelas regras de validação do cadastro.",
                });
              }
            }
          }
        }
      }

      await prisma.$transaction(async (tx) => {
        if (batch.listaId && createdContactIds.length > 0) {
          await tx.listaContatoVinculo.createMany({
            data: createdContactIds.map((contatoId) => ({
              listaId: batch.listaId!,
              contatoId,
              adicionadoPorId: batch.criadoPorId,
            })),
            skipDuplicates: true,
          });
        }

        if (lineLogs.length > 0) {
          await tx.importacaoLinha.createMany({
            data: lineLogs,
            skipDuplicates: true,
          });
        }

        // Recalcula contadores a partir do log append-only para garantir exatidão
        // mesmo em retomadas após expiração de lease.
        const counts = await tx.importacaoLinha.groupBy({
          by: ["status"],
          where: { importacaoId: batch.id },
          _count: { _all: true },
        });
        const countByStatus = new Map(
          counts.map((c) => [c.status, c._count._all]),
        );
        const importedCount = countByStatus.get("importado") ?? 0;
        const duplicatesCount = countByStatus.get("duplicado") ?? 0;
        const invalidCount = countByStatus.get("invalido") ?? 0;
        const processedCount = importedCount + duplicatesCount + invalidCount;

        await tx.importacaoContato.update({
          where: { id: batch.id },
          data: {
            importados: importedCount,
            duplicados: duplicatesCount,
            invalidos: invalidCount,
            processados: processedCount,
            leaseAte: new Date(Date.now() + leaseMs),
          },
        });
      });
    }

    const finishedAt = new Date();
    const finalRow = await prisma.$transaction(async (tx) => {
      const counts = await tx.importacaoLinha.groupBy({
        by: ["status"],
        where: { importacaoId: batch.id },
        _count: { _all: true },
      });
      const countByStatus = new Map(
        counts.map((c) => [c.status, c._count._all]),
      );
      const importedCount = countByStatus.get("importado") ?? 0;
      const duplicatesCount = countByStatus.get("duplicado") ?? 0;
      const invalidCount = countByStatus.get("invalido") ?? 0;
      const processedCount = importedCount + duplicatesCount + invalidCount;

      const updated = await tx.importacaoContato.update({
        where: { id: batch.id },
        data: {
          status: "concluida",
          totalLinhas: parsed.totalDataRows,
          importados: importedCount,
          duplicados: duplicatesCount,
          invalidos: invalidCount,
          processados: processedCount,
          concluidoEm: finishedAt,
          leaseAte: null,
          ultimoErro: null,
        },
        include: {
          lista: { select: { nome: true } },
          arquivo: { select: { nomeOriginal: true, tamanhoBytes: true } },
        },
      });

      await recordAuditEvent(
        {
          actorType: "sistema",
          actorId: null,
          action: "importacao.lote_concluido",
          entityType: "ImportacaoContato",
          entityId: batch.id,
          correlationId,
          after: {
            listaId: batch.listaId,
            status: "concluida",
            totalLinhas: parsed.totalDataRows,
            importados: importedCount,
            duplicados: duplicatesCount,
            invalidos: invalidCount,
          },
        },
        tx,
      );

      return updated;
    });

    return mapBatchView(finalRow);
  } catch (error) {
    const safeError =
      error instanceof ImportError || error instanceof FileServiceError
        ? error.message
        : "Falha interna ao processar o lote de importação.";
    const failedAt = new Date();

    const failedRow = await prisma.$transaction(async (tx) => {
      const updated = await tx.importacaoContato.update({
        where: { id: batch.id },
        data: {
          status: "falhou",
          concluidoEm: failedAt,
          leaseAte: null,
          ultimoErro: safeError.slice(0, 2000),
        },
        include: {
          lista: { select: { nome: true } },
          arquivo: { select: { nomeOriginal: true, tamanhoBytes: true } },
        },
      });

      await recordAuditEvent(
        {
          actorType: "sistema",
          actorId: null,
          action: "importacao.lote_falhou",
          entityType: "ImportacaoContato",
          entityId: batch.id,
          correlationId,
          after: {
            listaId: batch.listaId,
            status: "falhou",
            motivo: safeError.slice(0, 500),
          },
        },
        tx,
      );

      return updated;
    });

    return mapBatchView(failedRow);
  }
}

/**
 * Consome e processa o próximo lote pendente (ou um lote específico via
 * `importId`) respeitando `FOR UPDATE SKIP LOCKED` + `lease_ate`.
 */
export async function processNextPendingImport(
  prisma: PrismaClient,
  options: {
    importId?: string;
    storage?: StorageProvider;
    leaseMs?: number;
    correlationId?: string;
  } = {},
): Promise<ImportBatchView | null> {
  const claimed = await claimNextPendingImport(prisma, {
    importId: options.importId,
    leaseMs: options.leaseMs,
  });
  if (!claimed) return null;
  return processClaimedImportBatch(prisma, claimed.id, options);
}

export async function getImportBatch(
  db: Prisma.TransactionClient,
  importId: string,
): Promise<ImportBatchView> {
  if (!isValidUuid(importId)) {
    throw new ImportError(
      400,
      "INVALID_IMPORT_ID",
      "Identificador de importação inválido.",
    );
  }

  const row = await db.importacaoContato.findUnique({
    where: { id: importId },
    include: {
      lista: { select: { nome: true } },
      arquivo: { select: { nomeOriginal: true, tamanhoBytes: true } },
    },
  });

  if (!row) {
    throw new ImportError(
      404,
      "IMPORT_NOT_FOUND",
      "Lote de importação não encontrado.",
    );
  }

  return mapBatchView(row);
}

export async function listImportBatchesByList(
  db: Prisma.TransactionClient,
  listId: string,
  limit = 20,
): Promise<ImportBatchView[]> {
  if (!isValidUuid(listId)) {
    throw new ImportError(
      400,
      "INVALID_LIST_ID",
      "Identificador de lista inválido.",
    );
  }

  const list = await db.listaContato.findUnique({
    where: { id: listId },
    select: { id: true },
  });
  if (!list) {
    throw new ImportError(404, "LIST_NOT_FOUND", "Lista não encontrada.");
  }

  const rows = await db.importacaoContato.findMany({
    where: { listaId: listId },
    orderBy: [{ criadoEm: "desc" }, { id: "desc" }],
    take: Math.min(Math.max(1, limit), 100),
    include: {
      lista: { select: { nome: true } },
      arquivo: { select: { nomeOriginal: true, tamanhoBytes: true } },
    },
  });

  return rows.map(mapBatchView);
}

export async function listImportBatchLines(
  db: Prisma.TransactionClient,
  importId: string,
  options: {
    status?: string | null;
    page?: number;
    pageSize?: number;
  } = {},
): Promise<PaginatedImportLinesResult> {
  if (!isValidUuid(importId)) {
    throw new ImportError(
      400,
      "INVALID_IMPORT_ID",
      "Identificador de importação inválido.",
    );
  }

  const batch = await db.importacaoContato.findUnique({
    where: { id: importId },
    select: {
      id: true,
      status: true,
      totalLinhas: true,
      processados: true,
      importados: true,
      duplicados: true,
      invalidos: true,
    },
  });

  if (!batch) {
    throw new ImportError(
      404,
      "IMPORT_NOT_FOUND",
      "Lote de importação não encontrado.",
    );
  }

  const rawStatus = (options.status ?? "").trim().toLowerCase();
  const where: Prisma.ImportacaoLinhaWhereInput = { importacaoId: importId };
  if (rawStatus) {
    if (
      rawStatus !== "importado" &&
      rawStatus !== "duplicado" &&
      rawStatus !== "invalido"
    ) {
      throw new ImportError(
        400,
        "INVALID_LINE_STATUS",
        "Filtro de status inválido. Use importado, duplicado ou invalido.",
      );
    }
    where.status = rawStatus;
  }

  const page = Math.max(1, Math.floor(Number(options.page) || 1));
  const pageSize = Math.min(
    MAX_LINE_PAGE_SIZE,
    Math.max(1, Math.floor(Number(options.pageSize) || DEFAULT_LINE_PAGE_SIZE)),
  );
  const skip = (page - 1) * pageSize;

  const [total, rows] = await Promise.all([
    db.importacaoLinha.count({ where }),
    db.importacaoLinha.findMany({
      where,
      orderBy: [{ numeroLinha: "asc" }, { id: "asc" }],
      skip,
      take: pageSize,
    }),
  ]);

  return {
    importId: batch.id,
    status: batch.status as ImportStatus,
    totals: {
      totalLines: batch.totalLinhas,
      processed: batch.processados,
      imported: batch.importados,
      duplicates: batch.duplicados,
      invalid: batch.invalidos,
    },
    lines: rows.map((row) => ({
      id: row.id,
      lineNumber: row.numeroLinha,
      status: row.status as ImportLineStatus,
      contactId: row.contatoId,
      reason: row.motivo,
      rawData:
        row.dadosLinha &&
        typeof row.dadosLinha === "object" &&
        !Array.isArray(row.dadosLinha)
          ? (row.dadosLinha as Record<string, string>)
          : null,
      createdAt: row.criadoEm.toISOString(),
    })),
    total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  };
}
