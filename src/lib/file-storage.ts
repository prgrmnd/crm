import { createHash, createHmac } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const STRICT_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CATEGORY_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const EXTENSION_REGEX = /^[a-z0-9]{1,10}$/;
const EMPTY_SHA256_HEX =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export type StorageDriver = "local" | "s3";

export interface WriteFileOptions {
  contentType?: string;
}

export interface StoredFileMetadata {
  relativePath: string;
  sizeBytes: number;
  sha256: string;
}

export interface StorageProvider {
  readonly driver?: StorageDriver;
  writeFile(
    relativePath: string,
    content: Buffer,
    options?: WriteFileOptions,
  ): Promise<StoredFileMetadata>;
  readFile(relativePath: string): Promise<Buffer>;
  deleteFile(relativePath: string): Promise<void>;
  exists(relativePath: string): Promise<boolean>;
}

/** Backwards-compatible alias kept for PB-020 callers and tests. */
export type FileStorageProvider = StorageProvider;

export interface DeterministicStorageKeyOptions {
  category: string;
  fileId: string;
  extension: string;
  scopeId?: string;
  date?: Date;
}

export interface S3StorageConfig {
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  endpoint?: string;
  sessionToken?: string;
  forcePathStyle?: boolean;
  keyPrefix?: string;
  preventOverwrite?: boolean;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export interface SignedS3Request {
  url: string;
  method: "GET" | "PUT" | "HEAD" | "DELETE";
  headers: Record<string, string>;
}

export class FileStorageError extends Error {
  code: string;
  status?: number;

  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = "FileStorageError";
    this.code = code;
    this.status = status;
  }
}

export function computeSha256Hex(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeS3UriPath(pathname: string): string {
  const normalized = pathname.startsWith("/") ? pathname : `/${pathname}`;
  return normalized
    .split("/")
    .map((segment) => encodeRfc3986(segment))
    .join("/");
}

function formatAmzTimestamps(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  const dateStamp = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
  const timeStamp = `${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
  return {
    dateStamp,
    amzDate: `${dateStamp}T${timeStamp}Z`,
  };
}

/**
 * Validates that a storage relative path satisfies all PB-061 physical
 * constraints (no path traversal, no backslashes, no leading slash, no empty
 * or dot segments) and fits within VARCHAR(500).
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
    /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw new FileStorageError(
      "UNSAFE_PATH",
      "Caminho relativo de arquivo não permitido.",
    );
  }

  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      throw new FileStorageError(
        "UNSAFE_PATH",
        "Caminho relativo de arquivo não permitido.",
      );
    }
  }

  return trimmed;
}

/**
 * Builds a deterministic, collision-free relative storage key rooted in the
 * file category and UUID:
 * - with scopeId: `<category>/<scopeId>/<fileId>.<ext>`
 * - default:      `<category>/<YYYY>/<MM>/<fileId>.<ext>`
 */
export function buildDeterministicStorageKey(
  options: DeterministicStorageKeyOptions,
): string {
  const category = String(options.category || "").trim().toLowerCase();
  if (!CATEGORY_SLUG_REGEX.test(category)) {
    throw new FileStorageError(
      "INVALID_CATEGORY",
      "Categoria de arquivo inválida para geração de caminho no storage.",
    );
  }

  const fileId = String(options.fileId || "").trim().toLowerCase();
  if (!STRICT_UUID_REGEX.test(fileId)) {
    throw new FileStorageError(
      "INVALID_FILE_ID",
      "Identificador UUID do arquivo inválido para geração de caminho.",
    );
  }

  const rawExtension = String(options.extension || "")
    .trim()
    .replace(/^\./, "")
    .toLowerCase();
  if (!EXTENSION_REGEX.test(rawExtension)) {
    throw new FileStorageError(
      "INVALID_EXTENSION",
      "Extensão de arquivo inválida para armazenamento.",
    );
  }

  if (options.scopeId !== undefined) {
    const scopeId = String(options.scopeId || "").trim().toLowerCase();
    if (!STRICT_UUID_REGEX.test(scopeId)) {
      throw new FileStorageError(
        "INVALID_SCOPE_ID",
        "Identificador UUID de escopo inválido para geração de caminho.",
      );
    }
    return assertSafeRelativeStoragePath(
      `${category}/${scopeId}/${fileId}.${rawExtension}`,
    );
  }

  const referenceDate = options.date ?? new Date();
  if (Number.isNaN(referenceDate.getTime())) {
    throw new FileStorageError(
      "INVALID_DATE",
      "Data inválida para geração de caminho no storage.",
    );
  }
  const year = String(referenceDate.getUTCFullYear());
  const month = String(referenceDate.getUTCMonth() + 1).padStart(2, "0");

  return assertSafeRelativeStoragePath(
    `${category}/${year}/${month}/${fileId}.${rawExtension}`,
  );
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

function resolveContainedAbsolutePath(
  rootDir: string,
  relativePath: string,
): { safeRelative: string; resolvedRoot: string; absolutePath: string } {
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
  return { safeRelative, resolvedRoot, absolutePath };
}

/**
 * Prevents symlink traversal attacks by inspecting every existing segment
 * inside the storage root and confirming the resolved real path stays inside
 * the canonical storage root.
 */
async function assertNoSymlinkEscape(
  resolvedRoot: string,
  safeRelative: string,
): Promise<void> {
  let canonicalRoot = resolvedRoot;
  try {
    canonicalRoot = await fs.realpath(resolvedRoot);
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
    return;
  }

  const rootPrefix = canonicalRoot.endsWith(path.sep)
    ? canonicalRoot
    : canonicalRoot + path.sep;

  let current = resolvedRoot;
  for (const segment of safeRelative.split("/")) {
    current = path.join(current, segment);
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) {
        throw new FileStorageError(
          "SYMLINK_NOT_ALLOWED",
          "Links simbólicos não são permitidos dentro do diretório de armazenamento.",
        );
      }
      const realCurrent = await fs.realpath(current);
      if (realCurrent !== canonicalRoot && !realCurrent.startsWith(rootPrefix)) {
        throw new FileStorageError(
          "PATH_ESCAPE",
          "O caminho resolvido ultrapassa o diretório base de armazenamento.",
        );
      }
    } catch (error: any) {
      if (error?.code === "ENOENT") {
        break;
      }
      throw error;
    }
  }
}

export function createLocalFileStorage(customRoot?: string): StorageProvider {
  const getRoot = () => resolveStorageRoot(customRoot);

  return {
    driver: "local",

    async writeFile(
      relativePath: string,
      content: Buffer,
    ): Promise<StoredFileMetadata> {
      if (!Buffer.isBuffer(content) || content.length === 0) {
        throw new FileStorageError(
          "EMPTY_CONTENT",
          "O conteúdo do arquivo não pode estar vazio.",
        );
      }
      const { safeRelative, resolvedRoot, absolutePath } =
        resolveContainedAbsolutePath(getRoot(), relativePath);

      await assertNoSymlinkEscape(resolvedRoot, safeRelative);
      await fs.mkdir(path.dirname(absolutePath), { recursive: true });
      await assertNoSymlinkEscape(resolvedRoot, safeRelative);

      try {
        await fs.writeFile(absolutePath, content, { flag: "wx" });
      } catch (error: any) {
        if (error?.code === "EEXIST") {
          throw new FileStorageError(
            "FILE_ALREADY_EXISTS",
            "Já existe um arquivo armazenado no caminho informado.",
          );
        }
        throw error;
      }

      return {
        relativePath: safeRelative,
        sizeBytes: content.length,
        sha256: computeSha256Hex(content),
      };
    },

    async readFile(relativePath: string): Promise<Buffer> {
      const { safeRelative, resolvedRoot, absolutePath } =
        resolveContainedAbsolutePath(getRoot(), relativePath);
      await assertNoSymlinkEscape(resolvedRoot, safeRelative);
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
      const { safeRelative, resolvedRoot, absolutePath } =
        resolveContainedAbsolutePath(getRoot(), relativePath);
      await assertNoSymlinkEscape(resolvedRoot, safeRelative);
      try {
        await fs.unlink(absolutePath);
      } catch (error: any) {
        if (error?.code !== "ENOENT") throw error;
      }
    },

    async exists(relativePath: string): Promise<boolean> {
      const { safeRelative, resolvedRoot, absolutePath } =
        resolveContainedAbsolutePath(getRoot(), relativePath);
      await assertNoSymlinkEscape(resolvedRoot, safeRelative);
      try {
        await fs.access(absolutePath);
        return true;
      } catch {
        return false;
      }
    },
  };
}

function normalizeS3Bucket(bucket: string): string {
  const trimmed = String(bucket || "").trim();
  if (!trimmed || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/i.test(trimmed)) {
    throw new FileStorageError(
      "INVALID_S3_CONFIG",
      "Bucket S3 inválido na configuração de armazenamento.",
    );
  }
  return trimmed;
}

function normalizeS3KeyPrefix(prefix?: string): string {
  if (!prefix || !prefix.trim()) return "";
  const cleaned = prefix.trim().replace(/^\/+|\/+$/g, "");
  if (!cleaned) return "";
  return assertSafeRelativeStoragePath(cleaned);
}

function buildS3ObjectUrl(
  config: S3StorageConfig,
  objectKey: string,
): URL {
  const bucket = normalizeS3Bucket(config.bucket);
  const safeKey = assertSafeRelativeStoragePath(objectKey);
  const encodedKey = safeKey
    .split("/")
    .map((segment) => encodeRfc3986(segment))
    .join("/");

  if (config.endpoint && config.endpoint.trim()) {
    let base: URL;
    try {
      base = new URL(config.endpoint.trim());
    } catch {
      throw new FileStorageError(
        "INVALID_S3_CONFIG",
        "CRM_S3_ENDPOINT deve ser uma URL HTTP/HTTPS válida.",
      );
    }
    if (base.protocol !== "http:" && base.protocol !== "https:") {
      throw new FileStorageError(
        "INVALID_S3_CONFIG",
        "CRM_S3_ENDPOINT deve utilizar protocolo http ou https.",
      );
    }

    const usePathStyle = config.forcePathStyle ?? true;
    const basePath = base.pathname.replace(/\/+$/, "");

    if (usePathStyle) {
      base.pathname = `${basePath}/${encodeRfc3986(bucket)}/${encodedKey}`;
      return base;
    }

    base.hostname = `${bucket}.${base.hostname}`;
    base.pathname = `${basePath}/${encodedKey}`;
    return base;
  }

  const region = String(config.region || "").trim();
  if (!region) {
    throw new FileStorageError(
      "INVALID_S3_CONFIG",
      "CRM_S3_REGION é obrigatório para o driver S3.",
    );
  }

  const usePathStyle = config.forcePathStyle ?? false;
  if (usePathStyle) {
    return new URL(
      `https://s3.${region}.amazonaws.com/${encodeRfc3986(bucket)}/${encodedKey}`,
    );
  }
  return new URL(
    `https://${bucket}.s3.${region}.amazonaws.com/${encodedKey}`,
  );
}

/**
 * Generates an AWS Signature Version 4 signed request for S3-compatible
 * providers (AWS S3, Cloudflare R2, MinIO) using only Node's `node:crypto`.
 */
export function signS3Request(params: {
  method: "GET" | "PUT" | "HEAD" | "DELETE";
  url: URL;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  payloadSha256?: string;
  extraHeaders?: Record<string, string>;
  date?: Date;
}): SignedS3Request {
  const {
    method,
    url,
    region,
    accessKeyId,
    secretAccessKey,
    sessionToken,
    payloadSha256 = EMPTY_SHA256_HEX,
    extraHeaders = {},
    date = new Date(),
  } = params;

  const { amzDate, dateStamp } = formatAmzTimestamps(date);
  const canonicalUri = encodeS3UriPath(
    url.pathname
      .split("/")
      .map((segment) => decodeURIComponent(segment))
      .join("/"),
  );

  const compareAscii = (a: string, b: string): number =>
    a < b ? -1 : a > b ? 1 : 0;

  const queryPairs: Array<[string, string]> = [];
  url.searchParams.forEach((value, key) => {
    queryPairs.push([encodeRfc3986(key), encodeRfc3986(value)]);
  });
  queryPairs.sort((a, b) =>
    a[0] === b[0] ? compareAscii(a[1], b[1]) : compareAscii(a[0], b[0]),
  );
  const canonicalQueryString = queryPairs
    .map(([k, v]) => `${k}=${v}`)
    .join("&");

  const headerMap = new Map<string, string>();
  headerMap.set("host", url.host);
  headerMap.set("x-amz-content-sha256", payloadSha256);
  headerMap.set("x-amz-date", amzDate);
  if (sessionToken) {
    headerMap.set("x-amz-security-token", sessionToken);
  }

  for (const [rawKey, rawValue] of Object.entries(extraHeaders)) {
    const key = rawKey.trim().toLowerCase();
    if (!key) continue;
    headerMap.set(key, String(rawValue).trim().replace(/\s+/g, " "));
  }

  const sortedHeaderKeys = Array.from(headerMap.keys()).sort(compareAscii);
  const canonicalHeaders = sortedHeaderKeys
    .map((key) => `${key}:${headerMap.get(key)}\n`)
    .join("");
  const signedHeaders = sortedHeaderKeys.join(";");

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadSha256,
  ].join("\n");

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    computeSha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, "s3");
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = hmacSha256(kSigning, stringToSign).toString("hex");

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const outboundHeaders: Record<string, string> = {};
  for (const [key, value] of headerMap.entries()) {
    if (key === "host") continue;
    outboundHeaders[key] = value;
  }
  outboundHeaders.authorization = authorization;

  return {
    url: url.toString(),
    method,
    headers: outboundHeaders,
  };
}

export function createS3FileStorage(config: S3StorageConfig): StorageProvider {
  const bucket = normalizeS3Bucket(config.bucket);
  const region = String(config.region || "").trim();
  const accessKeyId = String(config.accessKeyId || "").trim();
  const secretAccessKey = String(config.secretAccessKey || "").trim();
  const keyPrefix = normalizeS3KeyPrefix(config.keyPrefix);
  const preventOverwrite = config.preventOverwrite ?? true;
  const fetchFn = config.fetchImpl ?? globalThis.fetch;
  const nowFn = config.now ?? (() => new Date());

  if (!region) {
    throw new FileStorageError(
      "INVALID_S3_CONFIG",
      "CRM_S3_REGION é obrigatório para o driver S3.",
    );
  }
  if (!accessKeyId || !secretAccessKey) {
    throw new FileStorageError(
      "INVALID_S3_CONFIG",
      "Credenciais S3 (CRM_S3_ACCESS_KEY_ID e CRM_S3_SECRET_ACCESS_KEY) são obrigatórias.",
    );
  }

  const normalizedConfig: S3StorageConfig = {
    ...config,
    bucket,
    region,
    accessKeyId,
    secretAccessKey,
    keyPrefix,
  };

  const resolveObjectKey = (relativePath: string): {
    safeRelative: string;
    objectKey: string;
  } => {
    const safeRelative = assertSafeRelativeStoragePath(relativePath);
    const objectKey = keyPrefix ? `${keyPrefix}/${safeRelative}` : safeRelative;
    return { safeRelative, objectKey };
  };

  return {
    driver: "s3",

    async writeFile(
      relativePath: string,
      content: Buffer,
      options?: WriteFileOptions,
    ): Promise<StoredFileMetadata> {
      if (!Buffer.isBuffer(content) || content.length === 0) {
        throw new FileStorageError(
          "EMPTY_CONTENT",
          "O conteúdo do arquivo não pode estar vazio.",
        );
      }

      const { safeRelative, objectKey } = resolveObjectKey(relativePath);
      const url = buildS3ObjectUrl(normalizedConfig, objectKey);
      const sha256 = computeSha256Hex(content);
      const extraHeaders: Record<string, string> = {
        "content-type": options?.contentType || "application/octet-stream",
        "content-length": String(content.length),
      };
      if (preventOverwrite) {
        extraHeaders["if-none-match"] = "*";
      }

      const signed = signS3Request({
        method: "PUT",
        url,
        region,
        accessKeyId,
        secretAccessKey,
        sessionToken: config.sessionToken,
        payloadSha256: sha256,
        extraHeaders,
        date: nowFn(),
      });

      const response = await fetchFn(signed.url, {
        method: signed.method,
        headers: signed.headers,
        body: new Uint8Array(content),
      });

      if (response.status === 412) {
        throw new FileStorageError(
          "FILE_ALREADY_EXISTS",
          "Já existe um arquivo armazenado na chave informada no storage S3.",
          412,
        );
      }
      if (!response.ok) {
        throw new FileStorageError(
          "S3_WRITE_FAILED",
          `Falha ao gravar arquivo no storage S3 (HTTP ${response.status}).`,
          response.status,
        );
      }

      return {
        relativePath: safeRelative,
        sizeBytes: content.length,
        sha256,
      };
    },

    async readFile(relativePath: string): Promise<Buffer> {
      const { objectKey } = resolveObjectKey(relativePath);
      const url = buildS3ObjectUrl(normalizedConfig, objectKey);
      const signed = signS3Request({
        method: "GET",
        url,
        region,
        accessKeyId,
        secretAccessKey,
        sessionToken: config.sessionToken,
        payloadSha256: EMPTY_SHA256_HEX,
        date: nowFn(),
      });

      const response = await fetchFn(signed.url, {
        method: signed.method,
        headers: signed.headers,
      });

      if (response.status === 404) {
        throw new FileStorageError(
          "FILE_NOT_FOUND",
          "Arquivo físico não encontrado no armazenamento.",
          404,
        );
      }
      if (!response.ok) {
        throw new FileStorageError(
          "S3_READ_FAILED",
          `Falha ao ler arquivo no storage S3 (HTTP ${response.status}).`,
          response.status,
        );
      }

      return Buffer.from(await response.arrayBuffer());
    },

    async deleteFile(relativePath: string): Promise<void> {
      const { objectKey } = resolveObjectKey(relativePath);
      const url = buildS3ObjectUrl(normalizedConfig, objectKey);
      const signed = signS3Request({
        method: "DELETE",
        url,
        region,
        accessKeyId,
        secretAccessKey,
        sessionToken: config.sessionToken,
        payloadSha256: EMPTY_SHA256_HEX,
        date: nowFn(),
      });

      const response = await fetchFn(signed.url, {
        method: signed.method,
        headers: signed.headers,
      });

      if (response.status === 404 || response.ok) {
        return;
      }

      throw new FileStorageError(
        "S3_DELETE_FAILED",
        `Falha ao remover arquivo no storage S3 (HTTP ${response.status}).`,
        response.status,
      );
    },

    async exists(relativePath: string): Promise<boolean> {
      const { objectKey } = resolveObjectKey(relativePath);
      const url = buildS3ObjectUrl(normalizedConfig, objectKey);
      const signed = signS3Request({
        method: "HEAD",
        url,
        region,
        accessKeyId,
        secretAccessKey,
        sessionToken: config.sessionToken,
        payloadSha256: EMPTY_SHA256_HEX,
        date: nowFn(),
      });

      const response = await fetchFn(signed.url, {
        method: signed.method,
        headers: signed.headers,
      });

      if (response.status === 404) return false;
      if (response.ok) return true;

      throw new FileStorageError(
        "S3_HEAD_FAILED",
        `Falha ao verificar arquivo no storage S3 (HTTP ${response.status}).`,
        response.status,
      );
    },
  };
}

function parseOptionalBoolean(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  throw new FileStorageError(
    "INVALID_S3_CONFIG",
    `Valor booleano inválido na configuração de storage: "${value}".`,
  );
}

export function resolveStorageDriver(
  env: Record<string, string | undefined> = process.env,
): StorageDriver {
  const raw = env.CRM_STORAGE_DRIVER?.trim().toLowerCase();
  if (!raw || raw === "local") return "local";
  if (raw === "s3" || raw === "r2" || raw === "minio") return "s3";
  throw new FileStorageError(
    "INVALID_DRIVER",
    `Driver de storage não suportado: "${env.CRM_STORAGE_DRIVER}". Use "local" ou "s3".`,
  );
}

export function resolveS3StorageConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
  overrides?: Pick<S3StorageConfig, "fetchImpl" | "now">,
): S3StorageConfig {
  const endpoint = env.CRM_S3_ENDPOINT?.trim() || undefined;
  const region =
    env.CRM_S3_REGION?.trim() || (endpoint ? "auto" : "us-east-1");
  const forcePathStyle = parseOptionalBoolean(env.CRM_S3_FORCE_PATH_STYLE);

  return {
    bucket: env.CRM_S3_BUCKET?.trim() || "",
    region,
    endpoint,
    accessKeyId: env.CRM_S3_ACCESS_KEY_ID?.trim() || "",
    secretAccessKey: env.CRM_S3_SECRET_ACCESS_KEY?.trim() || "",
    sessionToken: env.CRM_S3_SESSION_TOKEN?.trim() || undefined,
    forcePathStyle,
    keyPrefix: env.CRM_S3_KEY_PREFIX?.trim() || undefined,
    fetchImpl: overrides?.fetchImpl,
    now: overrides?.now,
  };
}

export function createStorageProviderFromEnv(
  env: Record<string, string | undefined> = process.env,
  options?: {
    localRoot?: string;
    fetchImpl?: typeof fetch;
    now?: () => Date;
  },
): StorageProvider {
  const driver = resolveStorageDriver(env);
  if (driver === "s3") {
    return createS3FileStorage(
      resolveS3StorageConfigFromEnv(env, {
        fetchImpl: options?.fetchImpl,
        now: options?.now,
      }),
    );
  }
  const root = options?.localRoot ?? env.CRM_STORAGE_DIR;
  return createLocalFileStorage(root);
}

/**
 * Default environment-aware storage provider. Delegates dynamically on each
 * call so runtime/test changes to `CRM_STORAGE_DRIVER`, `CRM_STORAGE_DIR`, or
 * `CRM_S3_*` are respected immediately.
 */
export const defaultFileStorage: StorageProvider = {
  get driver(): StorageDriver {
    return resolveStorageDriver(process.env);
  },
  writeFile(relativePath, content, options) {
    return createStorageProviderFromEnv(process.env).writeFile(
      relativePath,
      content,
      options,
    );
  },
  readFile(relativePath) {
    return createStorageProviderFromEnv(process.env).readFile(relativePath);
  },
  deleteFile(relativePath) {
    return createStorageProviderFromEnv(process.env).deleteFile(relativePath);
  },
  exists(relativePath) {
    return createStorageProviderFromEnv(process.env).exists(relativePath);
  },
};
