import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  assertSafeRelativeStoragePath,
  buildDeterministicStorageKey,
  computeSha256Hex,
  createLocalFileStorage,
  createS3FileStorage,
  createStorageProviderFromEnv,
  FileStorageError,
  resolveStorageDriver,
  signS3Request,
} from "../src/lib/file-storage.ts";
import {
  assertCanAccessManagedFile,
  buildContentDispositionHeader,
  FileServiceError,
  loadManagedFile,
  matchesMagicBytes,
  resolveSafeDisposition,
  sanitizeOriginalFilename,
  storeManagedFile,
  validateManagedFileInput,
} from "../src/lib/file-service.ts";

const VALID_PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const VALID_WEBP = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);
const VALID_XLSX = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
const VALID_CSV = Buffer.from("nome,email,telefone\nMaria Luz,maria@luz.example,86999990000\n", "utf8");

describe("Issue #127 [INFRA-02]: StorageProvider local e chaves determinísticas", () => {
  test("bloqueia path traversal, barras invertidas, caminhos absolutos e segmentos inválidos", () => {
    const unsafePaths = [
      "",
      "   ",
      "/etc/passwd",
      "\\windows\\system32",
      "comprovantes/../segredo.pdf",
      "a/./b.pdf",
      "a//b.pdf",
      "a/b/",
      "a\0b.pdf",
      "a\nb.pdf",
      "a".repeat(501),
    ];

    for (const badPath of unsafePaths) {
      assert.throws(
        () => assertSafeRelativeStoragePath(badPath),
        (err: any) => err instanceof FileStorageError && err.code === "UNSAFE_PATH",
        `Deveria rejeitar caminho inseguro: ${JSON.stringify(badPath)}`,
      );
    }
  });

  test("gera chaves determinísticas por categoria + UUID (com data UTC ou scopeId)", () => {
    const fileId = "A1B2C3D4-E5F6-4789-ABCD-0123456789EF";
    const scopeId = "11111111-2222-4333-8444-555555555555";
    const fixedDate = new Date("2026-12-14T12:00:00.000Z");

    const datedKey = buildDeterministicStorageKey({
      category: "importacoes-contatos",
      fileId,
      extension: ".CSV",
      date: fixedDate,
    });
    assert.equal(
      datedKey,
      "importacoes-contatos/2026/12/a1b2c3d4-e5f6-4789-abcd-0123456789ef.csv",
    );

    const scopedKey = buildDeterministicStorageKey({
      category: "comprovantes-adesao",
      fileId,
      extension: "pdf",
      scopeId,
    });
    assert.equal(
      scopedKey,
      `comprovantes-adesao/${scopeId}/a1b2c3d4-e5f6-4789-abcd-0123456789ef.pdf`,
    );

    assert.throws(
      () =>
        buildDeterministicStorageKey({
          category: "importacoes-contatos",
          fileId: "nao-e-uuid",
          extension: "csv",
        }),
      (err: any) => err instanceof FileStorageError && err.code === "INVALID_FILE_ID",
    );
  });

  test("executa writeFile/readFile/exists/deleteFile no driver local sem sobrescrita", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "luz-crm-infra02-local-"));
    try {
      const storage = createLocalFileStorage(tmpRoot);
      const key = buildDeterministicStorageKey({
        category: "recibos-doacao",
        fileId: randomUUID(),
        extension: "pdf",
        date: new Date("2026-12-14T00:00:00Z"),
      });

      assert.equal(await storage.exists(key), false);

      const meta = await storage.writeFile(key, VALID_PDF, {
        contentType: "application/pdf",
      });
      assert.equal(meta.relativePath, key);
      assert.equal(meta.sizeBytes, VALID_PDF.length);
      assert.equal(meta.sha256, computeSha256Hex(VALID_PDF));
      assert.equal(await storage.exists(key), true);

      // Imutabilidade: recusa sobrescrever o mesmo arquivo
      await assert.rejects(
        () => storage.writeFile(key, VALID_PDF),
        (err: any) => err instanceof FileStorageError && err.code === "FILE_ALREADY_EXISTS",
      );

      const loaded = await storage.readFile(key);
      assert.deepEqual(loaded, VALID_PDF);

      await storage.deleteFile(key);
      assert.equal(await storage.exists(key), false);

      // Remoção idempotente não falha se arquivo já não existe
      await storage.deleteFile(key);

      await assert.rejects(
        () => storage.readFile(key),
        (err: any) => err instanceof FileStorageError && err.code === "FILE_NOT_FOUND",
      );
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  test("rejeita links simbólicos dentro do diretório de storage local", async (t) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "luz-crm-infra02-sym-"));
    const outsideFile = path.join(os.tmpdir(), `luz-crm-outside-${randomUUID()}.txt`);
    try {
      await fs.writeFile(outsideFile, "segredo");
      const linkPath = path.join(tmpRoot, "escape.pdf");
      try {
        await fs.symlink(outsideFile, linkPath);
      } catch (error: any) {
        if (error?.code === "EPERM" || error?.code === "EACCES") {
          t.skip("Ambiente Windows sem privilégio de criação de symlink.");
          return;
        }
        throw error;
      }

      const storage = createLocalFileStorage(tmpRoot);
      await assert.rejects(
        () => storage.readFile("escape.pdf"),
        (err: any) => err instanceof FileStorageError && err.code === "SYMLINK_NOT_ALLOWED",
      );
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
      await fs.rm(outsideFile, { force: true });
    }
  });
});

describe("Issue #127 [INFRA-02]: Driver S3-compatível com SigV4 nativo", () => {
  test("gera assinatura AWS4-HMAC-SHA256 determinística e válida", () => {
    const signed = signS3Request({
      method: "GET",
      url: new URL("https://r2.example.com/crm-arquivos/recibos-doacao/2026/12/test.pdf"),
      region: "auto",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      sessionToken: "temp-session-token",
      date: new Date("2026-12-14T10:20:30.000Z"),
    });

    assert.equal(signed.headers["x-amz-date"], "20261214T102030Z");
    assert.equal(
      signed.headers["x-amz-content-sha256"],
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    assert.equal(signed.headers["x-amz-security-token"], "temp-session-token");
    assert.match(
      signed.headers.authorization,
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20261214\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
    );

    // Determinismo absoluto com mesma entrada e relógio
    const signedAgain = signS3Request({
      method: "GET",
      url: new URL("https://r2.example.com/crm-arquivos/recibos-doacao/2026/12/test.pdf"),
      region: "auto",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      sessionToken: "temp-session-token",
      date: new Date("2026-12-14T10:20:30.000Z"),
    });
    assert.equal(signed.headers.authorization, signedAgain.headers.authorization);

    // Ordenação ASCII estrita de query params (A < a < b) na assinatura SigV4
    const signedUnsortedQuery = signS3Request({
      method: "GET",
      url: new URL("https://r2.example.com/crm-arquivos/test.pdf?b=1&a=3&A=2"),
      region: "auto",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      date: new Date("2026-12-14T10:20:30.000Z"),
    });
    const signedAsciiQuery = signS3Request({
      method: "GET",
      url: new URL("https://r2.example.com/crm-arquivos/test.pdf?A=2&a=3&b=1"),
      region: "auto",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      date: new Date("2026-12-14T10:20:30.000Z"),
    });
    assert.equal(
      signedUnsortedQuery.headers.authorization,
      signedAsciiQuery.headers.authorization,
    );

    // Confirma via vetor independente que a canonical query string usa ordem ASCII ("A=2&a=3&b=1")
    const emptyHash =
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const expectedCanonical = [
      "GET",
      "/crm-arquivos/test.pdf",
      "A=2&a=3&b=1",
      `host:r2.example.com\nx-amz-content-sha256:${emptyHash}\nx-amz-date:20261214T102030Z\n`,
      "host;x-amz-content-sha256;x-amz-date",
      emptyHash,
    ].join("\n");
    const expectedStringToSign = [
      "AWS4-HMAC-SHA256",
      "20261214T102030Z",
      "20261214/auto/s3/aws4_request",
      computeSha256Hex(expectedCanonical),
    ].join("\n");
    const kDate = createHmac("sha256", "AWS4wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY")
      .update("20261214")
      .digest();
    const kRegion = createHmac("sha256", kDate).update("auto").digest();
    const kService = createHmac("sha256", kRegion).update("s3").digest();
    const kSigning = createHmac("sha256", kService).update("aws4_request").digest();
    const expectedSig = createHmac("sha256", kSigning)
      .update(expectedStringToSign)
      .digest("hex");
    assert.ok(
      signedUnsortedQuery.headers.authorization.endsWith(`Signature=${expectedSig}`),
      "Assinatura SigV4 deve refletir ordenação ASCII estrita (A=2&a=3&b=1)",
    );
  });

  test("executa PUT/GET/HEAD/DELETE no driver S3/R2/MinIO (path-style e keyPrefix)", async () => {
    const store = new Map<string, { body: Buffer; contentType: string }>();
    const observedRequests: Array<{ method: string; url: string; headers: Record<string, string> }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      observedRequests.push({ method, url, headers });

      assert.ok(
        headers.authorization?.startsWith("AWS4-HMAC-SHA256 "),
        "Toda requisição S3 deve conter Authorization SigV4",
      );
      assert.ok(headers["x-amz-date"], "Cabeçalho x-amz-date obrigatório");
      assert.ok(headers["x-amz-content-sha256"], "Cabeçalho x-amz-content-sha256 obrigatório");

      if (method === "PUT") {
        if (headers["if-none-match"] === "*" && store.has(url)) {
          return new Response(null, { status: 412 });
        }
        const bodyBuf = Buffer.from(init?.body as Uint8Array);
        assert.equal(headers["x-amz-content-sha256"], computeSha256Hex(bodyBuf));
        store.set(url, {
          body: bodyBuf,
          contentType: headers["content-type"] || "application/octet-stream",
        });
        return new Response(null, { status: 200 });
      }

      if (method === "GET") {
        const entry = store.get(url);
        if (!entry) return new Response(null, { status: 404 });
        return new Response(new Uint8Array(entry.body), {
          status: 200,
          headers: { "content-type": entry.contentType },
        });
      }

      if (method === "HEAD") {
        return new Response(null, { status: store.has(url) ? 200 : 404 });
      }

      if (method === "DELETE") {
        store.delete(url);
        return new Response(null, { status: 204 });
      }

      return new Response(null, { status: 405 });
    };

    const s3 = createS3FileStorage({
      bucket: "crm-bucket",
      region: "auto",
      endpoint: "http://127.0.0.1:9000",
      accessKeyId: "minioadmin",
      secretAccessKey: "minioadminsecret",
      keyPrefix: "prod",
      fetchImpl: mockFetch,
      now: () => new Date("2026-12-14T15:00:00Z"),
    });

    const key = buildDeterministicStorageKey({
      category: "importacoes-contatos",
      fileId: randomUUID(),
      extension: "csv",
      date: new Date("2026-12-14T15:00:00Z"),
    });

    assert.equal(await s3.exists(key), false);

    const stored = await s3.writeFile(key, VALID_CSV, { contentType: "text/csv" });
    assert.equal(stored.relativePath, key);
    assert.equal(stored.sizeBytes, VALID_CSV.length);
    assert.equal(stored.sha256, computeSha256Hex(VALID_CSV));

    const expectedUrl = `http://127.0.0.1:9000/crm-bucket/prod/${key}`;
    assert.equal(observedRequests.at(-1)?.url, expectedUrl);

    assert.equal(await s3.exists(key), true);

    await assert.rejects(
      () => s3.writeFile(key, VALID_CSV, { contentType: "text/csv" }),
      (err: any) => err instanceof FileStorageError && err.code === "FILE_ALREADY_EXISTS",
    );

    const downloaded = await s3.readFile(key);
    assert.deepEqual(downloaded, VALID_CSV);

    await s3.deleteFile(key);
    assert.equal(await s3.exists(key), false);

    await assert.rejects(
      () => s3.readFile(key),
      (err: any) => err instanceof FileStorageError && err.code === "FILE_NOT_FOUND",
    );
  });

  test("seleciona driver via variáveis de ambiente e valida configurações inválidas", () => {
    assert.equal(resolveStorageDriver({}), "local");
    assert.equal(resolveStorageDriver({ CRM_STORAGE_DRIVER: "local" }), "local");
    assert.equal(resolveStorageDriver({ CRM_STORAGE_DRIVER: "s3" }), "s3");
    assert.equal(resolveStorageDriver({ CRM_STORAGE_DRIVER: "r2" }), "s3");
    assert.equal(resolveStorageDriver({ CRM_STORAGE_DRIVER: "minio" }), "s3");

    assert.throws(
      () => resolveStorageDriver({ CRM_STORAGE_DRIVER: "ftp" }),
      (err: any) => err instanceof FileStorageError && err.code === "INVALID_DRIVER",
    );

    assert.throws(
      () =>
        createStorageProviderFromEnv({
          CRM_STORAGE_DRIVER: "s3",
          CRM_S3_BUCKET: "crm-bucket",
        }),
      (err: any) => err instanceof FileStorageError && err.code === "INVALID_S3_CONFIG",
    );

    const s3FromEnv = createStorageProviderFromEnv({
      CRM_STORAGE_DRIVER: "s3",
      CRM_S3_BUCKET: "crm-bucket",
      CRM_S3_REGION: "us-east-1",
      CRM_S3_ACCESS_KEY_ID: "key",
      CRM_S3_SECRET_ACCESS_KEY: "secret",
    });
    assert.equal(s3FromEnv.driver, "s3");
  });
});

describe("Issue #127 [INFRA-02]: Validação de arquivos, MIME, magic bytes e cabeçalhos", () => {
  test("valida magic bytes para PDF, PNG, JPEG, WebP, XLSX e CSV", () => {
    assert.equal(matchesMagicBytes("application/pdf", VALID_PDF), true);
    assert.equal(matchesMagicBytes("image/png", VALID_PNG), true);
    assert.equal(matchesMagicBytes("image/jpeg", VALID_JPEG), true);
    assert.equal(matchesMagicBytes("image/webp", VALID_WEBP), true);
    assert.equal(
      matchesMagicBytes(
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        VALID_XLSX,
      ),
      true,
    );
    assert.equal(matchesMagicBytes("text/csv", VALID_CSV), true);

    // Conteúdo falsificado e UTF-8 inválido sem bytes 0x00
    assert.equal(matchesMagicBytes("application/pdf", VALID_CSV), false);
    assert.equal(matchesMagicBytes("image/png", VALID_JPEG), false);
    assert.equal(matchesMagicBytes("text/csv", VALID_PDF), false);
    assert.equal(matchesMagicBytes("text/csv", Buffer.from("a,b\0c")), false);
    assert.equal(
      matchesMagicBytes("text/csv", Buffer.from([0x80, 0x81, 0xfe, 0xff])),
      false,
    );
  });

  test("aplica limites por categoria (ex.: 5 MB para importacao_contatos) e bloqueia SVG/spoofing", () => {
    const validImport = validateManagedFileInput({
      categoria: "importacao_contatos",
      nomeOriginal: "../uploads/Contatos Março.csv",
      mimeType: "text/csv; charset=utf-8",
      content: VALID_CSV,
    });
    assert.equal(validImport.mimeType, "text/csv");
    assert.equal(validImport.extension, "csv");
    assert.equal(validImport.nomeOriginal, "Contatos Março.csv");

    // Excede 5 MB em importacao_contatos (PB-025)
    const oversizedCsv = Buffer.alloc(5 * 1024 * 1024 + 1, 0x61);
    assert.throws(
      () =>
        validateManagedFileInput({
          categoria: "importacao_contatos",
          nomeOriginal: "grande.csv",
          mimeType: "text/csv",
          content: oversizedCsv,
        }),
      (err: any) => err instanceof FileServiceError && err.status === 413 && err.code === "FILE_TOO_LARGE",
    );

    // SVG bloqueado para logo institucional
    assert.throws(
      () =>
        validateManagedFileInput({
          categoria: "logo_instituicao",
          nomeOriginal: "logo.svg",
          mimeType: "image/svg+xml",
          content: Buffer.from("<svg></svg>"),
        }),
      (err: any) =>
        err instanceof FileServiceError &&
        err.status === 415 &&
        err.code === "UNSUPPORTED_MIME_TYPE",
    );

    // Conteúdo falsificado (texto fingindo ser PDF)
    assert.throws(
      () =>
        validateManagedFileInput({
          categoria: "recibo_doacao",
          nomeOriginal: "recibo.pdf",
          mimeType: "application/pdf",
          content: Buffer.from("nao sou um pdf"),
        }),
      (err: any) =>
        err instanceof FileServiceError &&
        err.status === 422 &&
        err.code === "MIME_SIGNATURE_MISMATCH",
    );

    // Extensão enganosa incompatível com MIME validado
    assert.throws(
      () =>
        validateManagedFileInput({
          categoria: "recibo_doacao",
          nomeOriginal: "recibo.html",
          mimeType: "application/pdf",
          content: VALID_PDF,
        }),
      (err: any) =>
        err instanceof FileServiceError &&
        err.status === 422 &&
        err.code === "FILENAME_EXTENSION_MISMATCH",
    );

    // Aceita .jpg e .jpeg para image/jpeg e aceita nome sem extensão
    const validJpeg = validateManagedFileInput({
      categoria: "comprovante_pagamento",
      nomeOriginal: "comprovante.jpeg",
      mimeType: "image/jpeg",
      content: VALID_JPEG,
    });
    assert.equal(validJpeg.nomeOriginal, "comprovante.jpeg");

    const validNoExt = validateManagedFileInput({
      categoria: "recibo_doacao",
      nomeOriginal: "recibo-sem-extensao",
      mimeType: "application/pdf",
      content: VALID_PDF,
    });
    assert.equal(validNoExt.nomeOriginal, "recibo-sem-extensao");
  });

  test("sanitiza nomes e gera Content-Disposition seguro contra injeção de cabeçalho", () => {
    const cleaned = sanitizeOriginalFilename('../../Recibo "João"\r\nX-Evil: 1.pdf', "pdf");
    assert.equal(cleaned.includes("\r"), false);
    assert.equal(cleaned.includes("\n"), false);
    assert.equal(cleaned.includes('"'), false);
    assert.equal(cleaned.includes(".."), false);

    const header = buildContentDispositionHeader("Comprovante Adesão João.pdf", "attachment");
    assert.ok(header.startsWith('attachment; filename="Comprovante Adesao Joao.pdf"; filename*=UTF-8\'\''));
    assert.ok(header.includes("Ades%C3%A3o"));

    // Força attachment para CSV/XLSX mesmo quando inline é solicitado
    assert.equal(resolveSafeDisposition("importacao_contatos", "inline"), "attachment");
    assert.equal(resolveSafeDisposition("anexo_geral", "inline"), "attachment");
    assert.equal(resolveSafeDisposition("recibo_doacao", "inline"), "inline");
    assert.equal(resolveSafeDisposition("recibo_doacao", null), "attachment");
  });
});

describe("Issue #127 [INFRA-02]: Fluxo completo de serviço (storeManagedFile / loadManagedFile / RBAC / S3)", () => {
  test("persiste via S3 mock, carrega verificando SHA-256, aplica RBAC e limpa órfão em falha de banco", async () => {
    const s3Objects = new Map<string, Buffer>();
    const s3 = createS3FileStorage({
      bucket: "crm-arquivos",
      region: "auto",
      endpoint: "https://r2.example.com",
      accessKeyId: "test-key",
      secretAccessKey: "test-secret",
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "PUT") {
          if (s3Objects.has(url)) return new Response(null, { status: 412 });
          s3Objects.set(url, Buffer.from(init?.body as Uint8Array));
          return new Response(null, { status: 200 });
        }
        if (method === "GET") {
          const data = s3Objects.get(url);
          return data
            ? new Response(new Uint8Array(data), { status: 200 })
            : new Response(null, { status: 404 });
        }
        if (method === "DELETE") {
          s3Objects.delete(url);
          return new Response(null, { status: 204 });
        }
        if (method === "HEAD") {
          return new Response(null, { status: s3Objects.has(url) ? 200 : 404 });
        }
        return new Response(null, { status: 405 });
      },
    });

    const dbFiles = new Map<string, any>();
    const adminId = randomUUID();
    const op1Id = randomUUID();
    const op2Id = randomUUID();
    let failNextInsert = false;

    const mockPrisma = {
      usuario: {
        async findFirst({ where }: any) {
          if ([adminId, op1Id, op2Id].includes(where.id) && where.ativo) {
            return { id: where.id };
          }
          return null;
        },
      },
      arquivoAnexo: {
        async create({ data }: any) {
          if (failNextInsert) {
            failNextInsert = false;
            throw new Error("Simulated DB failure");
          }
          const row = { ...data, criadoEm: new Date("2026-12-14T12:00:00Z") };
          dbFiles.set(row.id, row);
          return row;
        },
        async findUnique({ where }: any) {
          return dbFiles.get(where.id) ?? null;
        },
      },
    };

    // 1. Armazenamento e leitura íntegra via driver S3
    const stored = await storeManagedFile(
      mockPrisma,
      {
        categoria: "importacao_contatos",
        nomeOriginal: "lote.csv",
        mimeType: "text/csv",
        content: VALID_CSV,
        criadoPorId: op1Id,
      },
      s3,
    );
    assert.equal(stored.hashSha256, computeSha256Hex(VALID_CSV));
    assert.equal(await s3.exists(stored.caminho), true);

    const loadedByOwner = await loadManagedFile(
      mockPrisma,
      { id: op1Id, name: "Op 1", email: "op1@luz.example", profile: "operador_captacao" },
      stored.id,
      s3,
    );
    assert.deepEqual(loadedByOwner.bytes, VALID_CSV);

    // 2. Outro operador é bloqueado (403)
    await assert.rejects(
      () =>
        loadManagedFile(
          mockPrisma,
          { id: op2Id, name: "Op 2", email: "op2@luz.example", profile: "operador_captacao" },
          stored.id,
          s3,
        ),
      (err: any) => err instanceof FileServiceError && err.status === 403 && err.code === "FORBIDDEN",
    );

    // 3. Administrador tem acesso total
    const loadedByAdmin = await loadManagedFile(
      mockPrisma,
      { id: adminId, name: "Admin", email: "admin@luz.example", profile: "administrador" },
      stored.id,
      s3,
    );
    assert.deepEqual(loadedByAdmin.bytes, VALID_CSV);

    // 4. Rollback remove arquivo físico órfão no S3 se o banco falhar
    failNextInsert = true;
    const orphanId = randomUUID();
    await assert.rejects(
      () =>
        storeManagedFile(
          mockPrisma,
          {
            id: orphanId,
            categoria: "recibo_doacao",
            nomeOriginal: "recibo.pdf",
            mimeType: "application/pdf",
            content: VALID_PDF,
            criadoPorId: adminId,
          },
          s3,
        ),
      /Simulated DB failure/,
    );
    assert.equal(
      Array.from(s3Objects.keys()).some((k) => k.includes(orphanId)),
      false,
    );

    // 5. Adulteração física no storage dispara INTEGRITY_MISMATCH (500)
    const targetUrl = Array.from(s3Objects.keys()).find((k) => k.includes(stored.id))!;
    const corrupted = Buffer.from(VALID_CSV);
    corrupted[0] ^= 0x01;
    s3Objects.set(targetUrl, corrupted);

    await assert.rejects(
      () =>
        loadManagedFile(
          mockPrisma,
          { id: adminId, name: "Admin", email: "admin@luz.example", profile: "administrador" },
          stored.id,
          s3,
        ),
      (err: any) =>
        err instanceof FileServiceError &&
        err.status === 500 &&
        err.code === "INTEGRITY_MISMATCH",
    );

    // 6. Regra de contato excluído em comprovante_adesao
    assert.throws(
      () =>
        assertCanAccessManagedFile(
          { id: op1Id, name: "Op 1", email: "op1@luz.example", profile: "operador_captacao" },
          {
            categoria: "comprovante_adesao",
            planoComprovanteAdesao: { contato: { excluidoEm: new Date() } },
          },
        ),
      (err: any) => err instanceof FileServiceError && err.status === 403,
    );
  });
});
