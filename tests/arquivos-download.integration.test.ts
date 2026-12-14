import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { GET as downloadArquivoRoute } from "../src/app/api/arquivos/[id]/route.ts";
import { POST as generateAdhesionReceiptRoute } from "../src/app/api/contacts/[id]/comprovante-adesao/route.ts";
import { POST as convertContactRoute } from "../src/app/api/contacts/[id]/converter/route.ts";
import { SESSION_COOKIE } from "../src/lib/auth-service.ts";
import { computeSha256Hex } from "../src/lib/file-storage.ts";
import { storeManagedFile } from "../src/lib/file-service.ts";
import { getPrismaClient } from "../src/lib/prisma.ts";

const SENHA_HASH =
  "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0";

const VALID_PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");
const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const VALID_CSV = Buffer.from("nome,email\nAna Luz,ana@luz.example\n", "utf8");

async function createSession(
  nome: string,
  perfil: "administrador" | "operador_captacao" = "administrador",
) {
  const prisma = getPrismaClient();
  const actorId = randomUUID();
  const token = randomBytes(32).toString("base64url");
  await prisma.usuario.create({
    data: {
      id: actorId,
      nome,
      email: `${actorId}@luz.example`,
      senhaHash: SENHA_HASH,
      perfil,
    },
  });
  await prisma.sessao.create({
    data: {
      usuarioId: actorId,
      tokenHash: createHash("sha256").update(token).digest("hex"),
      expiraEm: new Date(Date.now() + 30 * 60 * 1000),
    },
  });
  return { actorId, token };
}

function makeRequest(
  url: string,
  method: "GET" | "POST" = "GET",
  token?: string,
  body?: unknown,
  idempotencyKey?: string,
) {
  const headers: Record<string, string> = {};
  if (token) headers.cookie = `${SESSION_COOKIE}=${token}`;
  if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
  if (body !== undefined) headers["content-type"] = "application/json";
  return new NextRequest(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

describe(
  "Issue #127 [INFRA-02]: Integração PostgreSQL - Storage e GET /api/arquivos/[id]",
  { skip: !process.env.DATABASE_URL_TEST },
  () => {
  let adminToken = "";
  let adminId = "";
  let operator1Token = "";
  let operator1Id = "";
  let operator2Token = "";
  let operator2Id = "";
  const createdActorIds: string[] = [];
  const createdContactIds: string[] = [];
  let tempStorageDir = "";
  let previousStorageDir: string | undefined;
  let previousStorageDriver: string | undefined;
  let origemSiteId = "";
  let etapaInicialId = "";

  async function cleanupMutableTestRecords(
    contactIds: string[],
    actorIds: string[],
  ) {
    const prisma = getPrismaClient();

    if (contactIds.length > 0) {
      await prisma.planoAdesao.deleteMany({
        where: {
          contatoId: { in: contactIds },
          recebimentos: { none: {} },
        },
      });
      await prisma.contato.updateMany({
        where: { id: { in: contactIds }, excluidoEm: null },
        data: { excluidoEm: new Date() },
      });
    }

    if (actorIds.length > 0) {
      await prisma.requisicaoIdempotente.deleteMany({
        where: { usuarioId: { in: actorIds } },
      });
      await prisma.sessao.deleteMany({
        where: { usuarioId: { in: actorIds } },
      });
      await prisma.usuario.updateMany({
        where: { id: { in: actorIds }, ativo: true },
        data: { ativo: false },
      });
    }
  }

  before(async () => {
    previousStorageDir = process.env.CRM_STORAGE_DIR;
    previousStorageDriver = process.env.CRM_STORAGE_DRIVER;
    tempStorageDir = await fs.mkdtemp(path.join(os.tmpdir(), "luz-crm-infra02-int-"));
    process.env.CRM_STORAGE_DIR = tempStorageDir;
    process.env.CRM_STORAGE_DRIVER = "local";

    const prisma = getPrismaClient();
    const admin = await createSession("Admin INFRA-02", "administrador");
    adminId = admin.actorId;
    adminToken = admin.token;
    createdActorIds.push(adminId);

    const op1 = await createSession("Operador 1 INFRA-02", "operador_captacao");
    operator1Id = op1.actorId;
    operator1Token = op1.token;
    createdActorIds.push(operator1Id);

    const op2 = await createSession("Operador 2 INFRA-02", "operador_captacao");
    operator2Id = op2.actorId;
    operator2Token = op2.token;
    createdActorIds.push(operator2Id);

    origemSiteId = (
      await prisma.origem.findFirstOrThrow({ where: { codigo: "site" } })
    ).id;
    etapaInicialId = (
      await prisma.etapaCaptacao.findFirstOrThrow({ where: { ordem: 1 } })
    ).id;
  });

  after(async () => {
    try {
      await cleanupMutableTestRecords(createdContactIds, createdActorIds);
    } finally {
      if (previousStorageDir === undefined) {
        delete process.env.CRM_STORAGE_DIR;
      } else {
        process.env.CRM_STORAGE_DIR = previousStorageDir;
      }
      if (previousStorageDriver === undefined) {
        delete process.env.CRM_STORAGE_DRIVER;
      } else {
        process.env.CRM_STORAGE_DRIVER = previousStorageDriver;
      }
      if (tempStorageDir) {
        await fs.rm(tempStorageDir, { recursive: true, force: true });
      }
      await getPrismaClient().$disconnect();
    }
  });

  test("rejeita acesso sem sessão (401), UUID inválido (400) e inexistente (404)", async () => {
    const randomId = randomUUID();

    const unauthRes = await downloadArquivoRoute(
      makeRequest(`http://localhost/api/arquivos/${randomId}`),
      { params: Promise.resolve({ id: randomId }) },
    );
    assert.equal(unauthRes.status, 401);

    const invalidUuidRes = await downloadArquivoRoute(
      makeRequest("http://localhost/api/arquivos/nao-e-uuid", "GET", adminToken),
      { params: Promise.resolve({ id: "nao-e-uuid" }) },
    );
    assert.equal(invalidUuidRes.status, 400);
    const invalidBody = await invalidUuidRes.json();
    assert.equal(invalidBody.code, "INVALID_FILE_ID");

    const notFoundRes = await downloadArquivoRoute(
      makeRequest(`http://localhost/api/arquivos/${randomId}`, "GET", adminToken),
      { params: Promise.resolve({ id: randomId }) },
    );
    assert.equal(notFoundRes.status, 404);
    const notFoundBody = await notFoundRes.json();
    assert.equal(notFoundBody.code, "FILE_NOT_FOUND");
  });

  test("persiste metadados PB-061 com SHA-256 e serve download autenticado com cabeçalhos seguros", async () => {
    const prisma = getPrismaClient();
    const stored = await storeManagedFile(prisma, {
      categoria: "recibo_doacao",
      nomeOriginal: "Recibo LUZ-00001 João.pdf",
      mimeType: "application/pdf",
      content: VALID_PDF,
      criadoPorId: adminId,
    });

    assert.equal(stored.categoria, "recibo_doacao");
    assert.equal(stored.mimeType, "application/pdf");
    assert.equal(stored.tamanhoBytes, VALID_PDF.length);
    assert.equal(stored.hashSha256, computeSha256Hex(VALID_PDF));
    assert.match(
      stored.caminho,
      /^recibos-doacao\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.pdf$/,
    );

    // Consulta de metadados (?meta=true)
    const metaRes = await downloadArquivoRoute(
      makeRequest(
        `http://localhost/api/arquivos/${stored.id}?meta=true`,
        "GET",
        operator1Token,
      ),
      { params: Promise.resolve({ id: stored.id }) },
    );
    assert.equal(metaRes.status, 200);
    const metaBody = await metaRes.json();
    assert.equal(metaBody.arquivo.id, stored.id);
    assert.equal(metaBody.arquivo.hashSha256, stored.hashSha256);
    assert.equal(metaBody.downloadUrl, `/api/arquivos/${stored.id}`);

    // Download binário (attachment padrão)
    const downloadRes = await downloadArquivoRoute(
      makeRequest(
        `http://localhost/api/arquivos/${stored.id}`,
        "GET",
        operator1Token,
      ),
      { params: Promise.resolve({ id: stored.id }) },
    );
    assert.equal(downloadRes.status, 200);
    assert.equal(downloadRes.headers.get("content-type"), "application/pdf");
    assert.equal(downloadRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(downloadRes.headers.get("cache-control"), "private, no-store");
    assert.equal(downloadRes.headers.get("x-file-sha256"), stored.hashSha256);
    assert.ok(
      downloadRes.headers
        .get("content-disposition")
        ?.startsWith('attachment; filename="Recibo LUZ-00001 Joao.pdf"'),
    );
    const bytes = Buffer.from(await downloadRes.arrayBuffer());
    assert.deepEqual(bytes, VALID_PDF);

    // Disposition inline permitido para PDF
    const inlineRes = await downloadArquivoRoute(
      makeRequest(
        `http://localhost/api/arquivos/${stored.id}?disposition=inline`,
        "GET",
        operator1Token,
      ),
      { params: Promise.resolve({ id: stored.id }) },
    );
    assert.equal(inlineRes.status, 200);
    assert.ok(inlineRes.headers.get("content-disposition")?.startsWith("inline;"));
  });

  test("aplica RBAC em importacao_contatos (criador ou admin) e força attachment para CSV", async () => {
    const prisma = getPrismaClient();
    const csvFile = await storeManagedFile(prisma, {
      categoria: "importacao_contatos",
      nomeOriginal: "planilha-doadores.csv",
      mimeType: "text/csv",
      content: VALID_CSV,
      criadoPorId: operator1Id,
    });

    // Outro operador não pode baixar planilha de importação de terceiro
    const forbiddenRes = await downloadArquivoRoute(
      makeRequest(
        `http://localhost/api/arquivos/${csvFile.id}`,
        "GET",
        operator2Token,
      ),
      { params: Promise.resolve({ id: csvFile.id }) },
    );
    assert.equal(forbiddenRes.status, 403);
    const forbiddenBody = await forbiddenRes.json();
    assert.equal(forbiddenBody.code, "FORBIDDEN");

    // Autor consegue baixar e mesmo com ?disposition=inline recebe attachment
    const ownerRes = await downloadArquivoRoute(
      makeRequest(
        `http://localhost/api/arquivos/${csvFile.id}?disposition=inline`,
        "GET",
        operator1Token,
      ),
      { params: Promise.resolve({ id: csvFile.id }) },
    );
    assert.equal(ownerRes.status, 200);
    assert.equal(ownerRes.headers.get("content-type"), "text/csv");
    assert.ok(ownerRes.headers.get("content-disposition")?.startsWith("attachment;"));
    assert.deepEqual(Buffer.from(await ownerRes.arrayBuffer()), VALID_CSV);

    // Administrador também consegue baixar
    const adminRes = await downloadArquivoRoute(
      makeRequest(
        `http://localhost/api/arquivos/${csvFile.id}`,
        "GET",
        adminToken,
      ),
      { params: Promise.resolve({ id: csvFile.id }) },
    );
    assert.equal(adminRes.status, 200);
  });

  test("limpa arquivo físico órfão quando a gravação no PostgreSQL falha", async () => {
    const prisma = getPrismaClient();
    const fileId = randomUUID();
    const nonExistentUserId = randomUUID();

    await assert.rejects(() =>
      storeManagedFile(prisma, {
        id: fileId,
        categoria: "comprovante_pagamento",
        nomeOriginal: "comprovante.png",
        mimeType: "image/png",
        content: VALID_PNG,
        criadoPorId: nonExistentUserId,
      }),
    );

    // Verifica que nenhum arquivo físico com o fileId ficou órfão no disco
    const entries = await fs.readdir(tempStorageDir, { recursive: true });
    const orphans = entries.filter((entry) => String(entry).includes(fileId));
    assert.equal(orphans.length, 0);
  });

  test("detecta adulteração física (SHA-256) e ausência do arquivo físico no storage", async () => {
    const prisma = getPrismaClient();
    const stored = await storeManagedFile(prisma, {
      categoria: "comprovante_pagamento",
      nomeOriginal: "pix.png",
      mimeType: "image/png",
      content: VALID_PNG,
      criadoPorId: adminId,
    });

    const physicalPath = path.join(tempStorageDir, ...stored.caminho.split("/"));

    // Adulteração de 1 byte preserva tamanho mas quebra SHA-256
    const tampered = Buffer.from(VALID_PNG);
    tampered[tampered.length - 1] ^= 0xff;
    await fs.writeFile(physicalPath, tampered);

    const tamperRes = await downloadArquivoRoute(
      makeRequest(`http://localhost/api/arquivos/${stored.id}`, "GET", adminToken),
      { params: Promise.resolve({ id: stored.id }) },
    );
    assert.equal(tamperRes.status, 500);
    const tamperBody = await tamperRes.json();
    assert.equal(tamperBody.code, "INTEGRITY_MISMATCH");

    // Remoção do arquivo físico -> 404 PHYSICAL_FILE_MISSING
    await fs.unlink(physicalPath);
    const missingRes = await downloadArquivoRoute(
      makeRequest(`http://localhost/api/arquivos/${stored.id}`, "GET", adminToken),
      { params: Promise.resolve({ id: stored.id }) },
    );
    assert.equal(missingRes.status, 404);
    const missingBody = await missingRes.json();
    assert.equal(missingBody.code, "PHYSICAL_FILE_MISSING");
  });

  test("reutiliza serviço com PB-020 e bloqueia operador para comprovante de contato excluído", async (t) => {
    const prisma = getPrismaClient();
    const contactId = randomUUID();
    createdContactIds.push(contactId);
    t.after(async () => {
      await cleanupMutableTestRecords([contactId], []);
    });

    await prisma.contato.create({
      data: {
        id: contactId,
        nome: "Doadora INFRA-02",
        tipoPessoa: "PF",
        email: `${contactId}@luz.example`,
        telefone: "86999887766",
        origemId: origemSiteId,
        classificacao: "inbound",
        etapaCaptacaoId: etapaInicialId,
        responsavelId: adminId,
        criadoPorId: adminId,
        dataCadastro: new Date(),
      },
    });

    // Converte em doador e gera comprovante PB-020
    const convertRes = await convertContactRoute(
      makeRequest(
        `http://localhost/api/contacts/${contactId}/converter`,
        "POST",
        adminToken,
        {
          modalidade: "Recorrente",
          valor: 120,
          diaVencimento: 15,
        },
        randomUUID(),
      ),
      { params: Promise.resolve({ id: contactId }) },
    );
    assert.equal(convertRes.status, 201);

    const receiptRes = await generateAdhesionReceiptRoute(
      makeRequest(
        `http://localhost/api/contacts/${contactId}/comprovante-adesao`,
        "POST",
        adminToken,
        undefined,
        randomUUID(),
      ),
      { params: Promise.resolve({ id: contactId }) },
    );
    assert.equal(receiptRes.status, 201);
    const receiptBody = await receiptRes.json();
    const arquivoId = receiptBody.arquivo.id;

    // Operador consegue baixar via GET /api/arquivos/[id] enquanto contato está ativo
    const opRes = await downloadArquivoRoute(
      makeRequest(`http://localhost/api/arquivos/${arquivoId}`, "GET", operator1Token),
      { params: Promise.resolve({ id: arquivoId }) },
    );
    assert.equal(opRes.status, 200);
    assert.equal(opRes.headers.get("content-type"), "application/pdf");

    // Após soft-delete do contato, apenas administrador pode baixar o comprovante
    await prisma.contato.update({
      where: { id: contactId },
      data: { excluidoEm: new Date() },
    });

    const opAfterDelete = await downloadArquivoRoute(
      makeRequest(`http://localhost/api/arquivos/${arquivoId}`, "GET", operator1Token),
      { params: Promise.resolve({ id: arquivoId }) },
    );
    assert.equal(opAfterDelete.status, 403);

    const adminAfterDelete = await downloadArquivoRoute(
      makeRequest(`http://localhost/api/arquivos/${arquivoId}`, "GET", adminToken),
      { params: Promise.resolve({ id: arquivoId }) },
    );
    assert.equal(adminAfterDelete.status, 200);
  });
  },
);
