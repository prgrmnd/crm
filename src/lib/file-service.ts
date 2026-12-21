import { randomUUID } from "node:crypto";
import type { AuthenticatedUser } from "@/lib/auth-service.ts";
import { isValidUuid } from "@/lib/contact-service.ts";
import {
  assertSafeRelativeStoragePath,
  buildDeterministicStorageKey,
  computeSha256Hex,
  defaultFileStorage,
  FileStorageError,
  type StorageProvider,
} from "@/lib/file-storage.ts";

const MIME_TYPE_REGEX = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;
const MB = 1024 * 1024;

export const FILE_CATEGORIES = [
  "comprovante_adesao",
  "comprovante_pagamento",
  "recibo_doacao",
  "logo_instituicao",
  "importacao_contatos",
  "anexo_geral",
] as const;

export type ArquivoCategoria = (typeof FILE_CATEGORIES)[number];

export interface FileCategoryPolicy {
  readonly allowedMimeTypes: readonly string[];
  readonly maxBytes: number;
  readonly inlineAllowed: boolean;
  readonly storageFolder: string;
}

export const FILE_CATEGORY_POLICIES: Record<ArquivoCategoria, FileCategoryPolicy> = {
  comprovante_adesao: {
    allowedMimeTypes: ["application/pdf"],
    maxBytes: 10 * MB,
    inlineAllowed: true,
    storageFolder: "comprovantes-adesao",
  },
  comprovante_pagamento: {
    allowedMimeTypes: [
      "application/pdf",
      "image/png",
      "image/jpeg",
      "image/webp",
    ],
    maxBytes: 10 * MB,
    inlineAllowed: true,
    storageFolder: "comprovantes-pagamento",
  },
  recibo_doacao: {
    allowedMimeTypes: ["application/pdf"],
    maxBytes: 10 * MB,
    inlineAllowed: true,
    storageFolder: "recibos-doacao",
  },
  logo_instituicao: {
    allowedMimeTypes: ["image/png", "image/jpeg", "image/webp"],
    maxBytes: 2 * MB,
    inlineAllowed: true,
    storageFolder: "logos-instituicao",
  },
  importacao_contatos: {
    allowedMimeTypes: [
      "text/csv",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ],
    maxBytes: 5 * MB,
    inlineAllowed: false,
    storageFolder: "importacoes-contatos",
  },
  anexo_geral: {
    allowedMimeTypes: [
      "application/pdf",
      "image/png",
      "image/jpeg",
      "image/webp",
      "text/csv",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ],
    maxBytes: 10 * MB,
    inlineAllowed: false,
    storageFolder: "anexos-gerais",
  },
};

const MIME_TO_EXTENSION: Record<string, string> = {
  "application/pdf": "pdf",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "text/csv": "csv",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
};

const ALLOWED_EXTENSIONS_BY_MIME: Record<string, readonly string[]> = {
  "application/pdf": ["pdf"],
  "image/png": ["png"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/webp": ["webp"],
  "text/csv": ["csv"],
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ["xlsx"],
};

export interface ManagedFileMetadata {
  id: string;
  nomeOriginal: string;
  mimeType: string;
  tamanhoBytes: number;
  caminho: string;
  hashSha256: string;
  categoria: ArquivoCategoria;
  criadoPorId: string | null;
  criadoEm: string;
}

export interface StoreManagedFileInput {
  id?: string;
  categoria: ArquivoCategoria;
  nomeOriginal: string;
  mimeType: string;
  content: Buffer;
  criadoPorId?: string | null;
  scopeId?: string;
  relativePath?: string;
  maxBytes?: number;
  date?: Date;
}

export interface LoadedManagedFile {
  arquivo: ManagedFileMetadata;
  bytes: Buffer;
}

export class FileServiceError extends Error {
  status: number;
  code: string;

  constructor(status: number, message: string, code: string) {
    super(message);
    this.name = "FileServiceError";
    this.status = status;
    this.code = code;
  }
}

export function isArquivoCategoria(value: unknown): value is ArquivoCategoria {
  return (
    typeof value === "string" &&
    (FILE_CATEGORIES as readonly string[]).includes(value)
  );
}

export function normalizeMimeType(rawMimeType: string): string {
  if (typeof rawMimeType !== "string") {
    throw new FileServiceError(
      400,
      "Tipo MIME do arquivo é obrigatório.",
      "INVALID_MIME_TYPE",
    );
  }
  const base = rawMimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!base || base.length > 120 || !MIME_TYPE_REGEX.test(base)) {
    throw new FileServiceError(
      400,
      "Tipo MIME do arquivo é inválido.",
      "INVALID_MIME_TYPE",
    );
  }
  return base;
}

export function extensionForMimeType(mimeType: string): string {
  const ext = MIME_TO_EXTENSION[mimeType];
  if (!ext) {
    throw new FileServiceError(
      415,
      `Tipo de arquivo não suportado (${mimeType}).`,
      "UNSUPPORTED_MIME_TYPE",
    );
  }
  return ext;
}

export function sanitizeOriginalFilename(
  rawFilename: string,
  fallbackExtension = "bin",
): string {
  const base = String(rawFilename || "")
    .replace(/\\/g, "/")
    .split("/")
    .pop() ?? "";
  const cleaned = base
    .replace(/[\x00-\x1f\x7f"<>|:*?]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 255);

  if (!cleaned || cleaned === "." || cleaned === "..") {
    return `arquivo.${fallbackExtension}`;
  }
  return cleaned;
}

/**
 * Builds a safe Content-Disposition header with both an ASCII fallback
 * `filename` and an RFC 5987 UTF-8 `filename*` parameter to prevent header
 * injection while preserving accented characters.
 */
export function buildContentDispositionHeader(
  rawFilename: string,
  disposition: "attachment" | "inline" = "attachment",
): string {
  const safeName = sanitizeOriginalFilename(rawFilename);
  const asciiFallback = safeName
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["\\;\r\n]/g, "")
    .trim() || "arquivo";
  const encodedUtf8 = encodeURIComponent(safeName).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
}

/**
 * Verifies the physical file signature (magic bytes) against the declared MIME
 * type so spoofed extensions/headers cannot bypass PB-061 / INFRA-02 policies.
 */
export function matchesMagicBytes(mimeType: string, content: Buffer): boolean {
  if (!Buffer.isBuffer(content) || content.length === 0) return false;

  switch (mimeType) {
    case "application/pdf":
      return (
        content.length >= 5 &&
        content.subarray(0, 5).toString("ascii") === "%PDF-"
      );

    case "image/png":
      return (
        content.length >= 8 &&
        content[0] === 0x89 &&
        content[1] === 0x50 &&
        content[2] === 0x4e &&
        content[3] === 0x47 &&
        content[4] === 0x0d &&
        content[5] === 0x0a &&
        content[6] === 0x1a &&
        content[7] === 0x0a
      );

    case "image/jpeg":
      return (
        content.length >= 3 &&
        content[0] === 0xff &&
        content[1] === 0xd8 &&
        content[2] === 0xff
      );

    case "image/webp":
      return (
        content.length >= 12 &&
        content.subarray(0, 4).toString("ascii") === "RIFF" &&
        content.subarray(8, 12).toString("ascii") === "WEBP"
      );

    case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
      return (
        content.length >= 4 &&
        content[0] === 0x50 &&
        content[1] === 0x4b &&
        ((content[2] === 0x03 && content[3] === 0x04) ||
          (content[2] === 0x05 && content[3] === 0x06))
      );

    case "text/csv": {
      if (content.includes(0x00)) return false;
      const head4 = content.subarray(0, 4);
      const isZip =
        head4.length >= 4 &&
        head4[0] === 0x50 &&
        head4[1] === 0x4b &&
        (head4[2] === 0x03 || head4[2] === 0x05);
      const isPdf =
        content.length >= 5 &&
        content.subarray(0, 5).toString("ascii") === "%PDF-";
      const isPng =
        head4.length >= 4 &&
        head4[0] === 0x89 &&
        head4[1] === 0x50 &&
        head4[2] === 0x4e &&
        head4[3] === 0x47;
      const isPe =
        head4.length >= 2 && head4[0] === 0x4d && head4[1] === 0x5a;
      const isElf =
        head4.length >= 4 &&
        head4[0] === 0x7f &&
        head4[1] === 0x45 &&
        head4[2] === 0x4c &&
        head4[3] === 0x46;
      if (isZip || isPdf || isPng || isPe || isElf) return false;
      let decoded: string;
      try {
        decoded = new TextDecoder("utf-8", { fatal: true }).decode(content);
      } catch {
        return false;
      }
      return decoded.trim().length > 0;
    }

    default:
      return false;
  }
}

export function validateManagedFileInput(input: StoreManagedFileInput): {
  id: string;
  categoria: ArquivoCategoria;
  mimeType: string;
  extension: string;
  nomeOriginal: string;
  tamanhoBytes: number;
  policy: FileCategoryPolicy;
} {
  if (!isArquivoCategoria(input.categoria)) {
    throw new FileServiceError(
      400,
      "Categoria de arquivo inválida.",
      "INVALID_CATEGORY",
    );
  }

  const policy = FILE_CATEGORY_POLICIES[input.categoria];
  const fileId = input.id ? input.id.trim().toLowerCase() : randomUUID();
  if (!isValidUuid(fileId)) {
    throw new FileServiceError(
      400,
      "Identificador UUID do arquivo inválido.",
      "INVALID_FILE_ID",
    );
  }

  if (!Buffer.isBuffer(input.content) || input.content.length === 0) {
    throw new FileServiceError(
      400,
      "O arquivo não pode estar vazio.",
      "EMPTY_FILE",
    );
  }

  const effectiveMaxBytes =
    input.maxBytes !== undefined
      ? Math.min(input.maxBytes, policy.maxBytes)
      : policy.maxBytes;

  if (input.content.length > effectiveMaxBytes) {
    const maxMb = (effectiveMaxBytes / MB).toFixed(
      effectiveMaxBytes % MB === 0 ? 0 : 1,
    );
    throw new FileServiceError(
      413,
      `O arquivo excede o tamanho máximo permitido de ${maxMb} MB.`,
      "FILE_TOO_LARGE",
    );
  }

  const mimeType = normalizeMimeType(input.mimeType);
  if (!policy.allowedMimeTypes.includes(mimeType)) {
    throw new FileServiceError(
      415,
      `Tipo MIME "${mimeType}" não permitido para a categoria "${input.categoria}".`,
      "UNSUPPORTED_MIME_TYPE",
    );
  }

  if (!matchesMagicBytes(mimeType, input.content)) {
    throw new FileServiceError(
      422,
      "O conteúdo binário do arquivo não corresponde ao tipo MIME informado.",
      "MIME_SIGNATURE_MISMATCH",
    );
  }

  const extension = extensionForMimeType(mimeType);
  const nomeOriginal = sanitizeOriginalFilename(input.nomeOriginal, extension);

  const lastDot = nomeOriginal.lastIndexOf(".");
  if (lastDot > 0 && lastDot < nomeOriginal.length - 1) {
    const filenameExtension = nomeOriginal.slice(lastDot + 1).toLowerCase();
    const allowedExtensions = ALLOWED_EXTENSIONS_BY_MIME[mimeType] ?? [extension];
    if (!allowedExtensions.includes(filenameExtension)) {
      throw new FileServiceError(
        422,
        `A extensão ".${filenameExtension}" do arquivo não corresponde ao tipo MIME "${mimeType}".`,
        "FILENAME_EXTENSION_MISMATCH",
      );
    }
  }

  return {
    id: fileId,
    categoria: input.categoria,
    mimeType,
    extension,
    nomeOriginal,
    tamanhoBytes: input.content.length,
    policy,
  };
}

export function mapArquivoRow(row: any): ManagedFileMetadata {
  return {
    id: row.id,
    nomeOriginal: row.nomeOriginal,
    mimeType: row.mimeType,
    tamanhoBytes: Number(row.tamanhoBytes),
    caminho: row.caminho,
    hashSha256: row.hashSha256,
    categoria: row.categoria as ArquivoCategoria,
    criadoPorId: row.criadoPorId ?? null,
    criadoEm:
      row.criadoEm instanceof Date
        ? row.criadoEm.toISOString()
        : String(row.criadoEm),
  };
}

/**
 * Persists physical bytes via `StorageProvider` and records immutable metadata
 * (size, validated MIME type, deterministic path, and SHA-256) in
 * `arquivos_anexos` (`PB-061`). Cleans up the physical file if database
 * persistence fails.
 */
export async function storeManagedFile(
  client: any,
  input: StoreManagedFileInput,
  storage: StorageProvider = defaultFileStorage,
): Promise<ManagedFileMetadata> {
  const validated = validateManagedFileInput(input);

  if (input.criadoPorId && !isValidUuid(input.criadoPorId)) {
    throw new FileServiceError(
      400,
      "Identificador do usuário criador é inválido.",
      "INVALID_ACTOR_ID",
    );
  }

  const targetRelativePath = input.relativePath
    ? assertSafeRelativeStoragePath(input.relativePath)
    : buildDeterministicStorageKey({
        category: validated.policy.storageFolder,
        fileId: validated.id,
        extension: validated.extension,
        scopeId: input.scopeId,
        date: input.date,
      });

  const stored = await storage.writeFile(targetRelativePath, input.content, {
    contentType: validated.mimeType,
  });

  try {
    const row = await client.arquivoAnexo.create({
      data: {
        id: validated.id,
        nomeOriginal: validated.nomeOriginal,
        mimeType: validated.mimeType,
        tamanhoBytes: stored.sizeBytes,
        caminho: stored.relativePath,
        hashSha256: stored.sha256,
        categoria: validated.categoria,
        criadoPorId: input.criadoPorId ?? null,
      },
    });
    return mapArquivoRow(row);
  } catch (error) {
    await storage.deleteFile(stored.relativePath).catch(() => {});
    throw error;
  }
}

export function verifyStoredFileIntegrity(
  bytes: Buffer,
  expected: { hashSha256: string; tamanhoBytes?: number },
): void {
  if (
    expected.tamanhoBytes !== undefined &&
    bytes.length !== expected.tamanhoBytes
  ) {
    throw new FileServiceError(
      500,
      "Falha na verificação de tamanho físico do arquivo.",
      "INTEGRITY_MISMATCH",
    );
  }

  const actualSha256 = computeSha256Hex(bytes);
  if (actualSha256 !== expected.hashSha256) {
    throw new FileServiceError(
      500,
      "Falha na verificação de integridade SHA-256 do arquivo.",
      "INTEGRITY_MISMATCH",
    );
  }
}

export function assertCanAccessManagedFile(
  actor: AuthenticatedUser,
  arquivoRow: {
    categoria: string;
    criadoPorId?: string | null;
    planoComprovanteAdesao?: {
      contato?: { excluidoEm?: Date | string | null } | null;
    } | null;
  },
): void {
  if (
    actor.profile !== "administrador" &&
    actor.profile !== "operador_captacao"
  ) {
    throw new FileServiceError(
      403,
      "Perfil de usuário sem permissão para acessar arquivos.",
      "FORBIDDEN",
    );
  }

  if (actor.profile === "administrador") {
    return;
  }

  if (
    arquivoRow.categoria === "comprovante_adesao" &&
    arquivoRow.planoComprovanteAdesao?.contato?.excluidoEm
  ) {
    throw new FileServiceError(
      403,
      "Somente administradores podem acessar comprovantes de contatos excluídos.",
      "FORBIDDEN",
    );
  }

  if (
    (arquivoRow.categoria === "importacao_contatos" ||
      arquivoRow.categoria === "anexo_geral") &&
    arquivoRow.criadoPorId &&
    arquivoRow.criadoPorId !== actor.id
  ) {
    throw new FileServiceError(
      403,
      "Você não tem permissão para acessar este arquivo.",
      "FORBIDDEN",
    );
  }
}

export async function getManagedFileMetadata(
  client: any,
  actor: AuthenticatedUser,
  fileId: string,
): Promise<ManagedFileMetadata> {
  if (!isValidUuid(fileId)) {
    throw new FileServiceError(
      400,
      "Identificador de arquivo inválido.",
      "INVALID_FILE_ID",
    );
  }

  const activeUser = await client.usuario.findFirst({
    where: { id: actor.id, ativo: true },
    select: { id: true },
  });
  if (!activeUser) {
    throw new FileServiceError(
      401,
      "Sua sessão expirou. Entre novamente.",
      "UNAUTHENTICATED",
    );
  }

  const row = await client.arquivoAnexo.findUnique({
    where: { id: fileId },
    include: {
      planoComprovanteAdesao: {
        select: {
          id: true,
          contato: {
            select: {
              id: true,
              excluidoEm: true,
            },
          },
        },
      },
    },
  });

  if (!row) {
    throw new FileServiceError(
      404,
      "Arquivo não encontrado.",
      "FILE_NOT_FOUND",
    );
  }

  assertCanAccessManagedFile(actor, row);

  return mapArquivoRow(row);
}

/**
 * Loads a managed file after validating session, RBAC permissions, physical
 * existence, byte size, and SHA-256 integrity against `arquivos_anexos`.
 */
export async function loadManagedFile(
  client: any,
  actor: AuthenticatedUser,
  fileId: string,
  storage: StorageProvider = defaultFileStorage,
): Promise<LoadedManagedFile> {
  const arquivo = await getManagedFileMetadata(client, actor, fileId);

  let bytes: Buffer;
  try {
    bytes = await storage.readFile(arquivo.caminho);
  } catch (error) {
    if (error instanceof FileStorageError && error.code === "FILE_NOT_FOUND") {
      throw new FileServiceError(
        404,
        "Arquivo físico não encontrado no armazenamento.",
        "PHYSICAL_FILE_MISSING",
      );
    }
    throw error;
  }

  verifyStoredFileIntegrity(bytes, {
    hashSha256: arquivo.hashSha256,
    tamanhoBytes: arquivo.tamanhoBytes,
  });

  return { arquivo, bytes };
}

export function resolveSafeDisposition(
  categoria: ArquivoCategoria,
  requested: string | null,
): "attachment" | "inline" {
  if (requested === "inline") {
    const policy = FILE_CATEGORY_POLICIES[categoria];
    if (policy?.inlineAllowed) {
      return "inline";
    }
  }
  return "attachment";
}
