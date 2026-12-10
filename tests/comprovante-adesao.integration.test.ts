import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import {
  GET as getAdhesionReceiptRoute,
  POST as generateAdhesionReceiptRoute,
} from "../src/app/api/contacts/[id]/comprovante-adesao/route.ts";
import { POST as convertContactRoute } from "../src/app/api/contacts/[id]/converter/route.ts";
import { GET as getContactRoute } from "../src/app/api/contacts/[id]/route.ts";
import { __testHooks } from "../src/lib/adhesion-receipt-service.ts";
import { computeSha256Hex } from "../src/lib/file-storage.ts";
import { getPrismaClient } from "../src/lib/prisma.ts";
import { SESSION_COOKIE } from "../src/lib/auth-service.ts";

const SENHA_HASH =
  "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0";

async function createSession(nome = "Operador PB-020") {
  const prisma = getPrismaClient();
  const actorId = randomUUID();
  const token = randomBytes(32).toString("base64url");
  await prisma.usuario.create({
    data: {
      id: actorId,
      nome,
      email: `${actorId}@luz.example`,
      senhaHash: SENHA_HASH,
      perfil: "administrador",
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
  method: "GET" | "POST",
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

async function cleanupTestRecords(contactIds: string[], actorId: string) {
  const prisma = getPrismaClient();

  if (contactIds.length > 0) {
    // planos_adesao referencia arquivos_anexos (append-only); remover planos sem recebimentos libera o contato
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

  if (actorId) {
    await prisma.requisicaoIdempotente.deleteMany({
      where: { usuarioId: actorId },
    });
  }
}

describe("Issue #46 [PB-020]: Integração PostgreSQL - Comprovante Institucional de Adesão (PDF)", () => {
  let sessionToken = "";
  let actorId = "";
  let origemSiteId = "";
  let etapaInicialId = "";
  let tempStorageDir = "";
  let previousStorageDir: string | undefined;

  before(async () => {
    previousStorageDir = process.env.CRM_STORAGE_DIR;
    tempStorageDir = await fs.mkdtemp(path.join(os.tmpdir(), "luz-crm-pb020-int-"));
    process.env.CRM_STORAGE_DIR = tempStorageDir;

    const prisma = getPrismaClient();
    const session = await createSession("Admin Comprovante PB-020");
    sessionToken = session.token;
    actorId = session.actorId;
    origemSiteId = (
      await prisma.origem.findFirstOrThrow({ where: { codigo: "site" } })
    ).id;
    etapaInicialId = (
      await prisma.etapaCaptacao.findFirstOrThrow({ where: { ordem: 1 } })
    ).id;
  });

  after(async () => {
    delete __testHooks.afterFilePersisted;
    if (previousStorageDir === undefined) {
      delete process.env.CRM_STORAGE_DIR;
    } else {
      process.env.CRM_STORAGE_DIR = previousStorageDir;
    }
    if (tempStorageDir) {
      await fs.rm(tempStorageDir, { recursive: true, force: true });
    }

    const prisma = getPrismaClient();
    if (actorId) {
      await prisma.requisicaoIdempotente.deleteMany({
        where: { usuarioId: actorId },
      });
      await prisma.sessao.deleteMany({
        where: { usuarioId: actorId },
      });
      await prisma.usuario.updateMany({
        where: { id: actorId },
        data: { ativo: false },
      });
    }
    await prisma.$disconnect();
  });

  async function criarContato(nome: string, contactIds: string[]) {
    const prisma = getPrismaClient();
    const created = await prisma.contato.create({
      data: {
        nome,
        tipoPessoa: "PF",
        email: `${randomUUID()}@luz.example`,
        telefone: "86999887766",
        origemId: origemSiteId,
        classificacao: "inbound",
        etapaCaptacaoId: etapaInicialId,
        responsavelId: actorId,
        criadoPorId: actorId,
        dataCadastro: new Date(),
      },
    });
    contactIds.push(created.id);
    return created;
  }

  test("exige sessão (401) e rejeita contato sem plano de adesão (404)", async (t) => {
    const contactIds: string[] = [];
    t.after(async () => {
      await cleanupTestRecords(contactIds, actorId);
    });

    const lead = await criarContato("Lead Sem Plano PB020", contactIds);

    const unauthPost = await generateAdhesionReceiptRoute(
      makeRequest(
        `http://localhost/api/contacts/${lead.id}/comprovante-adesao`,
        "POST",
      ),
      { params: Promise.resolve({ id: lead.id }) },
    );
    assert.equal(unauthPost.status, 401);

    const unauthGet = await getAdhesionReceiptRoute(
      makeRequest(
        `http://localhost/api/contacts/${lead.id}/comprovante-adesao`,
        "GET",
      ),
      { params: Promise.resolve({ id: lead.id }) },
    );
    assert.equal(unauthGet.status, 401);

    const noPlanPost = await generateAdhesionReceiptRoute(
      makeRequest(
        `http://localhost/api/contacts/${lead.id}/comprovante-adesao`,
        "POST",
        sessionToken,
      ),
      { params: Promise.resolve({ id: lead.id }) },
    );
    assert.equal(noPlanPost.status, 404);
    assert.equal((await noPlanPost.json()).code, "PLAN_NOT_FOUND");
  });

  test("gera PDF, persiste arquivo físico + arquivos_anexos com SHA-256, vincula plano, serve download e detecta adulteração", async (t) => {
    const prisma = getPrismaClient();
    const contactIds: string[] = [];
    t.after(async () => {
      await cleanupTestRecords(contactIds, actorId);
    });

    const contact = await criarContato("Mariana Adesão PDF", contactIds);

    // 1. Formaliza adesão via PB-019
    const convRes = await convertContactRoute(
      makeRequest(
        `http://localhost/api/contacts/${contact.id}/converter`,
        "POST",
        sessionToken,
        { modalidade: "Recorrente", valor: 185.75, diaVencimento: 12 },
        randomUUID(),
      ),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(convRes.status, 201);

    // 2. Gera comprovante PDF via POST (com idempotência)
    const idempotencyKey = randomUUID();
    const postRes = await generateAdhesionReceiptRoute(
      makeRequest(
        `http://localhost/api/contacts/${contact.id}/comprovante-adesao`,
        "POST",
        sessionToken,
        undefined,
        idempotencyKey,
      ),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(postRes.status, 201);
    const postBody = await postRes.json();
    assert.equal(postBody.alreadyGenerated, false);
    assert.equal(postBody.arquivo.mimeType, "application/pdf");
    assert.equal(postBody.arquivo.categoria, "comprovante_adesao");
    assert.match(postBody.arquivo.hashSha256, /^[0-9a-f]{64}$/);

    // 3. Confirma persistência física no disco e integridade SHA-256
    const diskPath = path.join(tempStorageDir, ...postBody.arquivo.caminho.split("/"));
    const diskBytes = await fs.readFile(diskPath);
    assert.equal(diskBytes.length, postBody.arquivo.tamanhoBytes);
    assert.equal(computeSha256Hex(diskBytes), postBody.arquivo.hashSha256);
    const pdfLatin1 = diskBytes.toString("latin1");
    assert.ok(pdfLatin1.startsWith("%PDF-1.4\n"));
    assert.ok(pdfLatin1.includes("Mariana Ades\xe3o PDF"));
    assert.ok(pdfLatin1.includes("Recorrente"));
    assert.ok(pdfLatin1.includes("R$ 185,75"));
    assert.ok(pdfLatin1.includes("Todo dia 12"));

    // 4. Confirma persistência no PostgreSQL (arquivos_anexos, planos_adesao, eventos_auditoria)
    const arquivoDb = await prisma.arquivoAnexo.findUniqueOrThrow({
      where: { id: postBody.arquivo.id },
    });
    assert.equal(arquivoDb.hashSha256, postBody.arquivo.hashSha256);
    assert.equal(arquivoDb.categoria, "comprovante_adesao");
    assert.equal(arquivoDb.mimeType, "application/pdf");

    const planoDb = await prisma.planoAdesao.findFirstOrThrow({
      where: { contatoId: contact.id },
    });
    assert.equal(planoDb.comprovanteArquivoId, arquivoDb.id);

    const audits = await prisma.eventoAuditoria.findMany({
      where: { contatoId: contact.id, acao: "Comprovante de adesão gerado" },
    });
    assert.equal(audits.length, 1);

    // 5. Rechamada POST sem chave repetida reutiliza o arquivo existente sem duplicar
    const secondPost = await generateAdhesionReceiptRoute(
      makeRequest(
        `http://localhost/api/contacts/${contact.id}/comprovante-adesao`,
        "POST",
        sessionToken,
      ),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(secondPost.status, 200);
    const secondBody = await secondPost.json();
    assert.equal(secondBody.alreadyGenerated, true);
    assert.equal(secondBody.arquivo.id, postBody.arquivo.id);

    // 6. GET ?meta=true e GET binário retornam PDF com cabeçalhos seguros
    const metaRes = await getAdhesionReceiptRoute(
      makeRequest(
        `http://localhost/api/contacts/${contact.id}/comprovante-adesao?meta=true`,
        "GET",
        sessionToken,
      ),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(metaRes.status, 200);
    assert.equal((await metaRes.json()).arquivo.id, arquivoDb.id);

    const downloadRes = await getAdhesionReceiptRoute(
      makeRequest(
        `http://localhost/api/contacts/${contact.id}/comprovante-adesao`,
        "GET",
        sessionToken,
      ),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(downloadRes.status, 200);
    assert.equal(downloadRes.headers.get("content-type"), "application/pdf");
    assert.equal(downloadRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(downloadRes.headers.get("x-file-sha256"), arquivoDb.hashSha256);
    assert.match(downloadRes.headers.get("content-disposition") || "", /^attachment; filename="/);
    const downloadedBytes = Buffer.from(await downloadRes.arrayBuffer());
    assert.deepEqual(downloadedBytes, diskBytes);

    // 7. Ficha 360° (GET /api/contacts/[id]) expõe plan.receiptFile
    const profileRes = await getContactRoute(
      makeRequest(
        `http://localhost/api/contacts/${contact.id}`,
        "GET",
        sessionToken,
      ),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(profileRes.status, 200);
    const profileContact = (await profileRes.json()).contact;
    assert.equal(profileContact.plan.receiptFile.id, arquivoDb.id);
    assert.equal(profileContact.plan.receiptFile.hashSha256, arquivoDb.hashSha256);

    // 8. Adulteração física no arquivo é detectada pela verificação SHA-256
    await fs.appendFile(diskPath, "CORROMPIDO");
    const tamperedRes = await getAdhesionReceiptRoute(
      makeRequest(
        `http://localhost/api/contacts/${contact.id}/comprovante-adesao`,
        "GET",
        sessionToken,
      ),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(tamperedRes.status, 500);
    assert.equal((await tamperedRes.json()).code, "INTEGRITY_MISMATCH");
  });

  test("falha pós-escrita com Idempotency-Key desfaz transação, remove arquivo órfão e permite nova tentativa", async (t) => {
    const prisma = getPrismaClient();
    const contactIds: string[] = [];
    t.after(async () => {
      delete __testHooks.afterFilePersisted;
      await cleanupTestRecords(contactIds, actorId);
    });

    const contact = await criarContato("Carlos Rollback PDF", contactIds);
    const convRes = await convertContactRoute(
      makeRequest(
        `http://localhost/api/contacts/${contact.id}/converter`,
        "POST",
        sessionToken,
        { modalidade: "Pontual", valor: 95 },
        randomUUID(),
      ),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(convRes.status, 201);

    const plano = await prisma.planoAdesao.findFirstOrThrow({
      where: { contatoId: contact.id },
    });
    const key = randomUUID();

    __testHooks.afterFilePersisted = async () => {
      __testHooks.afterFilePersisted = undefined;
      throw new Error("Erro simulado pós-persistência");
    };

    const failed = await generateAdhesionReceiptRoute(
      makeRequest(
        `http://localhost/api/contacts/${contact.id}/comprovante-adesao`,
        "POST",
        sessionToken,
        undefined,
        key,
      ),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(failed.status, 500);

    const planoAfterFail = await prisma.planoAdesao.findUniqueOrThrow({
      where: { id: plano.id },
    });
    assert.equal(planoAfterFail.comprovanteArquivoId, null);

    // Nenhum arquivo órfão deve restar na pasta do plano
    const planDir = path.join(tempStorageDir, "comprovantes-adesao", plano.id);
    const remainingFiles = await fs.readdir(planDir).catch(() => []);
    assert.equal(remainingFiles.length, 0);

    // Nova tentativa com a mesma chave de idempotência funciona normalmente
    const retry = await generateAdhesionReceiptRoute(
      makeRequest(
        `http://localhost/api/contacts/${contact.id}/comprovante-adesao`,
        "POST",
        sessionToken,
        undefined,
        key,
      ),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(retry.status, 201);
    const retryBody = await retry.json();
    assert.equal(retryBody.alreadyGenerated, false);
  });
});
