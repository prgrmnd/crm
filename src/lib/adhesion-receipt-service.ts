import { randomUUID } from "node:crypto";
import type { AuthenticatedUser } from "@/lib/auth-service.ts";
import { recordAuditEvent } from "@/lib/audit-service.ts";
import { isValidUuid } from "@/lib/contact-service.ts";
import { generateAdhesionReceiptPdf } from "@/lib/adhesion-pdf.ts";
import {
  defaultFileStorage,
  FileStorageError,
  type StorageProvider,
} from "@/lib/file-storage.ts";
import {
  FileServiceError,
  storeManagedFile,
  verifyStoredFileIntegrity,
} from "@/lib/file-service.ts";
import type { AdhesionReceiptFile } from "@/types/crm.ts";

const DEFAULT_INSTITUTION = {
  nome: "Centro Espírita e Obras Sociais Luz da Esperança",
  documento: null as string | null,
  cidade: "Parnaíba",
  uf: "PI",
};

export class AdhesionReceiptError extends Error {
  status: number;
  code: string;
  afterWrite: boolean;

  constructor(
    status: number,
    message: string,
    code: string,
    afterWrite = false,
  ) {
    super(message);
    this.name = "AdhesionReceiptError";
    this.status = status;
    this.code = code;
    this.afterWrite = afterWrite;
  }
}

export interface EnsureAdhesionReceiptResult {
  arquivo: AdhesionReceiptFile;
  planoAdesaoId: string;
  alreadyGenerated: boolean;
  correlationId: string;
}

export interface LoadAdhesionReceiptResult extends EnsureAdhesionReceiptResult {
  bytes: Buffer;
}

export const __testHooks: {
  afterFilePersisted?: () => void | Promise<void>;
} = {};

function toNumericAmount(value: unknown): number {
  if (value && typeof value === "object" && "toNumber" in value) {
    const num = (value as { toNumber: () => number }).toNumber();
    return Number.isFinite(num) ? num : 0;
  }
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

function mapArquivoRow(row: any): AdhesionReceiptFile {
  return {
    id: row.id,
    nomeOriginal: row.nomeOriginal,
    mimeType: row.mimeType,
    tamanhoBytes: Number(row.tamanhoBytes),
    caminho: row.caminho,
    hashSha256: row.hashSha256,
    categoria: row.categoria,
    criadoEm:
      row.criadoEm instanceof Date
        ? row.criadoEm.toISOString()
        : String(row.criadoEm),
  };
}

export function buildAdhesionFilename(contactName: string, planId: string): string {
  const slug = String(contactName || "doador")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  const shortPlan = String(planId || "").replace(/[^a-f0-9]/gi, "").slice(0, 8).toLowerCase();
  const base = `comprovante-adesao-${slug || "doador"}${shortPlan ? "-" + shortPlan : ""}.pdf`;
  return base.slice(0, 255);
}

export function buildAdhesionProtocol(planId: string): string {
  const shortId = String(planId || "").replace(/[^a-f0-9]/gi, "").slice(0, 8).toUpperCase();
  return `ADESAO-${shortId || "00000000"}`;
}

/**
 * Generates (when missing) and persists the Institutional Adhesion Receipt PDF
 * (PB-020), recording its metadata and SHA-256 hash in `arquivos_anexos` and
 * linking `planos_adesao.comprovante_arquivo_id` atomically under a lock.
 */
export async function ensureAdhesionReceiptPdf(
  client: any,
  actor: AuthenticatedUser,
  contactId: string,
  correlationId: string,
  storage: StorageProvider = defaultFileStorage,
): Promise<EnsureAdhesionReceiptResult> {
  if (!isValidUuid(contactId)) {
    throw new AdhesionReceiptError(
      404,
      "Contato não encontrado.",
      "CONTACT_NOT_FOUND",
    );
  }

  let writtenPath: string | null = null;

  const execute = async (tx: any): Promise<EnsureAdhesionReceiptResult> => {
    const activeUser = await tx.usuario.findFirst({
      where: { id: actor.id, ativo: true },
      select: { id: true },
    });
    if (!activeUser) {
      throw new AdhesionReceiptError(
        401,
        "Sua sessão expirou. Entre novamente.",
        "UNAUTHENTICATED",
      );
    }

    if (typeof tx.$executeRaw === "function") {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${contactId}::text, 20))`;
    }
    if (typeof tx.$queryRaw === "function") {
      await tx.$queryRaw`
        SELECT p.id
        FROM planos_adesao p
        JOIN contatos c ON c.id = p.contato_id
        WHERE p.contato_id = ${contactId}::uuid
          AND c.excluido_em IS NULL
        FOR UPDATE OF p
      `;
    }

    const now = new Date();
    const contact = await tx.contato.findFirst({
      where: { id: contactId, excluidoEm: null },
      include: {
        planosAdesao: {
          orderBy: { criadoEm: "desc" },
          take: 1,
          include: {
            comprovanteArquivo: true,
            suspensoes: {
              where: {
                inicioEm: { lte: now },
                OR: [{ fimEm: null }, { fimEm: { gt: now } }],
              },
              select: { id: true },
            },
          },
        },
      },
    });

    if (!contact) {
      throw new AdhesionReceiptError(
        404,
        "Contato não encontrado.",
        "CONTACT_NOT_FOUND",
      );
    }

    const plano = contact.planosAdesao?.[0];
    if (!plano) {
      throw new AdhesionReceiptError(
        404,
        "Este contato não possui plano de adesão confirmado.",
        "PLAN_NOT_FOUND",
      );
    }

    if (plano.comprovanteArquivo) {
      return {
        arquivo: mapArquivoRow(plano.comprovanteArquivo),
        planoAdesaoId: plano.id,
        alreadyGenerated: true,
        correlationId,
      };
    }

    const instituicaoRow =
      typeof tx.instituicao?.findFirst === "function"
        ? await tx.instituicao.findFirst({
            orderBy: { criadoEm: "asc" },
          })
        : null;

    const instituicao = instituicaoRow
      ? {
          nome: instituicaoRow.nome,
          documento: instituicaoRow.documento ?? null,
          cidade: instituicaoRow.cidade,
          uf: instituicaoRow.uf,
        }
      : DEFAULT_INSTITUTION;

    const status =
      Array.isArray(plano.suspensoes) && plano.suspensoes.length > 0
        ? "Suspenso"
        : "Ativo";
    const dataAdesao =
      plano.dataAdesao instanceof Date
        ? plano.dataAdesao
        : new Date(plano.dataAdesao);

    const pdfBuffer = generateAdhesionReceiptPdf({
      protocolo: buildAdhesionProtocol(plano.id),
      emitidoEm: now,
      instituicao,
      contato: {
        nome: contact.nome,
        tipoPessoa: contact.tipoPessoa,
        documento: contact.documento ?? null,
        email: contact.email ?? null,
        telefone: contact.telefone ?? null,
      },
      plano: {
        id: plano.id,
        modalidade: plano.modalidade,
        valorPactuado: toNumericAmount(plano.valorPactuado),
        diaVencimento: plano.diaVencimento ?? null,
        dataAdesao,
        status,
      },
    });

    const arquivoId = randomUUID();
    const nomeOriginal = buildAdhesionFilename(contact.nome, plano.id);

    let wroteDb = false;
    try {
      const arquivo = await storeManagedFile(
        tx,
        {
          id: arquivoId,
          categoria: "comprovante_adesao",
          nomeOriginal,
          mimeType: "application/pdf",
          content: pdfBuffer,
          criadoPorId: actor.id,
          scopeId: plano.id,
        },
        storage,
      );
      writtenPath = arquivo.caminho;
      wroteDb = true;

      await __testHooks.afterFilePersisted?.();

      const updated = await tx.planoAdesao.updateMany({
        where: { id: plano.id, comprovanteArquivoId: null },
        data: { comprovanteArquivoId: arquivo.id },
      });

      if (updated.count !== 1) {
        throw new AdhesionReceiptError(
          409,
          "O comprovante de adesão já foi vinculado por outra operação.",
          "RECEIPT_ALREADY_LINKED",
          true,
        );
      }

      // PB-070 sanitização: não incluir chaves contendo 'hash' em eventos_auditoria.depois.
      await recordAuditEvent(
        {
          actorType: "usuario",
          actorId: actor.id,
          contactId,
          action: "Comprovante de adesão gerado",
          entityType: "ArquivoAnexo",
          entityId: arquivo.id,
          reason:
            "Emissão do Comprovante Institucional de Adesão (PDF sem efeito de quitação financeira)",
          correlationId,
          after: {
            arquivoId: arquivo.id,
            planoAdesaoId: plano.id,
            nomeOriginal: arquivo.nomeOriginal,
            mimeType: arquivo.mimeType,
            tamanhoBytes: arquivo.tamanhoBytes,
            categoria: arquivo.categoria,
          },
        },
        tx,
      );

      return {
        arquivo: mapArquivoRow(arquivo),
        planoAdesaoId: plano.id,
        alreadyGenerated: false,
        correlationId,
      };
    } catch (error) {
      if (error instanceof AdhesionReceiptError && wroteDb && !error.afterWrite) {
        error.afterWrite = true;
      }
      throw error;
    }
  };

  try {
    if (typeof client?.$transaction === "function") {
      return await client.$transaction(execute);
    }
    return await execute(client);
  } catch (error) {
    if (writtenPath) {
      await storage.deleteFile(writtenPath).catch(() => {});
    }
    throw error;
  }
}

export async function getAdhesionReceiptMetadata(
  client: any,
  actor: AuthenticatedUser,
  contactId: string,
): Promise<{
  planoAdesaoId: string;
  arquivo: AdhesionReceiptFile | null;
}> {
  if (!isValidUuid(contactId)) {
    throw new AdhesionReceiptError(
      404,
      "Contato não encontrado.",
      "CONTACT_NOT_FOUND",
    );
  }
  const activeUser = await client.usuario.findFirst({
    where: { id: actor.id, ativo: true },
    select: { id: true },
  });
  if (!activeUser) {
    throw new AdhesionReceiptError(
      401,
      "Sua sessão expirou. Entre novamente.",
      "UNAUTHENTICATED",
    );
  }

  const contact = await client.contato.findFirst({
    where: { id: contactId, excluidoEm: null },
    include: {
      planosAdesao: {
        orderBy: { criadoEm: "desc" },
        take: 1,
        include: { comprovanteArquivo: true },
      },
    },
  });
  if (!contact) {
    throw new AdhesionReceiptError(
      404,
      "Contato não encontrado.",
      "CONTACT_NOT_FOUND",
    );
  }
  const plano = contact.planosAdesao?.[0];
  if (!plano) {
    throw new AdhesionReceiptError(
      404,
      "Este contato não possui plano de adesão confirmado.",
      "PLAN_NOT_FOUND",
    );
  }

  return {
    planoAdesaoId: plano.id,
    arquivo: plano.comprovanteArquivo
      ? mapArquivoRow(plano.comprovanteArquivo)
      : null,
  };
}

/**
 * Ensures the adhesion PDF exists in storage + database, reads the physical
 * bytes, and verifies its SHA-256 digest before serving it.
 */
export async function loadAdhesionReceiptPdf(
  client: any,
  actor: AuthenticatedUser,
  contactId: string,
  correlationId: string,
  storage: StorageProvider = defaultFileStorage,
): Promise<LoadAdhesionReceiptResult> {
  const ensured = await ensureAdhesionReceiptPdf(
    client,
    actor,
    contactId,
    correlationId,
    storage,
  );

  let bytes: Buffer;
  try {
    bytes = await storage.readFile(ensured.arquivo.caminho);
  } catch (error) {
    if (error instanceof FileStorageError && error.code === "FILE_NOT_FOUND") {
      throw new AdhesionReceiptError(
        404,
        "Arquivo físico do comprovante de adesão não encontrado.",
        "PHYSICAL_FILE_MISSING",
      );
    }
    throw error;
  }

  try {
    verifyStoredFileIntegrity(bytes, {
      hashSha256: ensured.arquivo.hashSha256,
      tamanhoBytes: ensured.arquivo.tamanhoBytes,
    });
  } catch (error) {
    if (error instanceof FileServiceError && error.code === "INTEGRITY_MISMATCH") {
      throw new AdhesionReceiptError(
        500,
        "Falha na verificação de integridade SHA-256 do comprovante de adesão.",
        "INTEGRITY_MISMATCH",
      );
    }
    throw error;
  }

  return {
    ...ensured,
    bytes,
  };
}
