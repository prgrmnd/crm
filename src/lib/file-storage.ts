import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface StoredFileMetadata {
  relativePath: string;
  sizeBytes: number;
  sha256: string;
}

export interface FileStorageProvider {
  writeFile(relativePath: string, content: Buffer): Promise<StoredFileMetadata>;
  readFile(relativePath: string): Promise<Buffer>;
  deleteFile(relativePath: string): Promise<void>;
  exists(relativePath: string): Promise<boolean>;
}

export class FileStorageError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "FileStorageError";
    this.code = code;
  }
}

export function computeSha256Hex(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * Validates that a storage relative path satisfies all PB-061 physical
 * constraints (no path traversal, no backslashes, no leading slash, no empty
 * segments) and fits within VARCHAR(500).
 */
export function assertSafeRelativeStoragePath(relativePath: string): string {
  if (typeof relativePath !== "string") {
    throw new FileStorageError("INVALID_PATH", "Caminho de arquivo inválido.");
  }
  const trimmed = relativePath.trim();
  if (
    !trimmed ||
    trimmed !== relativePath ||
    trimmed.length > 500 ||
    trimmed.includes("..") ||
    trimmed.includes("\\") ||
    trimmed.includes("//") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    /[\x00-\x1f]/.test(trimmed)
  ) {
    throw new FileStorageError(
      "UNSAFE_PATH",
      "Caminho relativo de arquivo não permitido.",
    );
  }
  return trimmed;
}

export function resolveStorageRoot(customRoot?: string): string {
  if (customRoot && customRoot.trim()) {
    return path.resolve(customRoot.trim());
  }
  if (process.env.CRM_STORAGE_DIR && process.env.CRM_STORAGE_DIR.trim()) {
    return path.resolve(process.env.CRM_STORAGE_DIR.trim());
  }
  if (process.env.VERCEL === "1") {
    return path.join(os.tmpdir(), "luz-crm-storage");
  }
  return path.resolve(process.cwd(), "storage");
}

function resolveContainedAbsolutePath(rootDir: string, relativePath: string): string {
  const safeRelative = assertSafeRelativeStoragePath(relativePath);
  const resolvedRoot = path.resolve(rootDir);
  const absolutePath = path.resolve(resolvedRoot, ...safeRelative.split("/"));
  const rootPrefix = resolvedRoot.endsWith(path.sep)
    ? resolvedRoot
    : resolvedRoot + path.sep;
  if (!absolutePath.startsWith(rootPrefix)) {
    throw new FileStorageError(
      "PATH_ESCAPE",
      "O caminho resolvido ultrapassa o diretório base de armazenamento.",
    );
  }
  return absolutePath;
}

export function createLocalFileStorage(customRoot?: string): FileStorageProvider {
  const getRoot = () => resolveStorageRoot(customRoot);

  return {
    async writeFile(relativePath: string, content: Buffer): Promise<StoredFileMetadata> {
      if (!Buffer.isBuffer(content) || content.length === 0) {
        throw new FileStorageError(
          "EMPTY_CONTENT",
          "O conteúdo do arquivo não pode estar vazio.",
        );
      }
      const safeRelative = assertSafeRelativeStoragePath(relativePath);
      const absolutePath = resolveContainedAbsolutePath(getRoot(), safeRelative);
      await fs.mkdir(path.dirname(absolutePath), { recursive: true });
      await fs.writeFile(absolutePath, content, { flag: "wx" });
      return {
        relativePath: safeRelative,
        sizeBytes: content.length,
        sha256: computeSha256Hex(content),
      };
    },

    async readFile(relativePath: string): Promise<Buffer> {
      const absolutePath = resolveContainedAbsolutePath(getRoot(), relativePath);
      try {
        return await fs.readFile(absolutePath);
      } catch (error: any) {
        if (error?.code === "ENOENT") {
          throw new FileStorageError(
            "FILE_NOT_FOUND",
            "Arquivo físico não encontrado no armazenamento.",
          );
        }
        throw error;
      }
    },

    async deleteFile(relativePath: string): Promise<void> {
      const absolutePath = resolveContainedAbsolutePath(getRoot(), relativePath);
      try {
        await fs.unlink(absolutePath);
      } catch (error: any) {
        if (error?.code !== "ENOENT") throw error;
      }
    },

    async exists(relativePath: string): Promise<boolean> {
      const absolutePath = resolveContainedAbsolutePath(getRoot(), relativePath);
      try {
        await fs.access(absolutePath);
        return true;
      } catch {
        return false;
      }
    },
  };
}

export const defaultFileStorage = createLocalFileStorage();
