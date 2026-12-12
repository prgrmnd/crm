import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { POST } from "../src/app/api/lists/[id]/contacts/bulk/route.ts";
import { getPrismaClient } from "../src/lib/prisma.ts";
import { SESSION_COOKIE } from "../src/lib/auth-service.ts";

const SENHA_HASH =
  "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0";

async function createAuthenticatedSession(nome = "Admin Issue 76") {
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

function createRequest(url: string, body: unknown, token?: string, idempotencyKey?: string) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.cookie = `${SESSION_COOKIE}=${token}`;
  if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
  return new NextRequest(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

describe("Issue #76: inclusão em lote de contatos em listas", () => {
  let sessionToken = "";
  let actorId = "";
  let origemSiteId = "";
  let origemWhatsAppId = "";
  let etapas: Array<{ id: string; ordem: number }> = [];
  const createdContactIds: string[] = [];
  const createdListIds: string[] = [];

  before(async () => {
    const prisma = getPrismaClient();
    const session = await createAuthenticatedSession();
    sessionToken = session.token;
    actorId = session.actorId;

    const origens = await prisma.origem.findMany();
    origemSiteId = origens.find((o: any) => o.codigo === "site")!.id;
    origemWhatsAppId = origens.find((o: any) => o.codigo === "whatsapp")!.id;
    etapas = await prisma.etapaCaptacao.findMany({ orderBy: { ordem: "asc" } });
  });

  after(async () => {
    const prisma = getPrismaClient();
    try {
      if (createdListIds.length > 0) {
        await prisma.listaContatoVinculo.deleteMany({ where: { listaId: { in: createdListIds } } }).catch(() => {});
        await prisma.listaContato.deleteMany({ where: { id: { in: createdListIds } } }).catch(() => {});
      }
      if (createdContactIds.length > 0) {
        await prisma.listaContatoVinculo.deleteMany({ where: { contatoId: { in: createdContactIds } } }).catch(() => {});
        await prisma.planoAdesao.deleteMany({ where: { contatoId: { in: createdContactIds } } }).catch(() => {});
        await prisma.respostaContato.deleteMany({ where: { contatoId: { in: createdContactIds } } }).catch(() => {});
        await prisma.interacao.deleteMany({ where: { contatoId: { in: createdContactIds } } }).catch(() => {});
        await prisma.contato.deleteMany({ where: { id: { in: createdContactIds } } }).catch(() => {});
      }
    } finally {
      await prisma.$disconnect();
    }
  });

  async function seedContact(data: Partial<{ nome: string; email: string; origemId: string; classificacao: string; etapaCaptacaoId: string; status: "lead" | "donor" }>) {
    const prisma = getPrismaClient();
    const id = randomUUID();
    const contact = await prisma.contato.create({
      data: {
        id,
        nome: data.nome ?? `Contato ${id.slice(0, 8)}`,
        tipoPessoa: "PF",
        email: data.email ?? `${id}@luz.example`,
        origemId: data.origemId ?? origemSiteId,
        classificacao: data.classificacao ?? "inbound",
        etapaCaptacaoId: data.etapaCaptacaoId ?? etapas[0].id,
        responsavelId: actorId,
        criadoPorId: actorId,
        dataCadastro: new Date(),
      },
    });
    createdContactIds.push(contact.id);

    if (data.status === "donor") {
      await prisma.planoAdesao.create({
        data: {
          contatoId: contact.id,
          modalidade: "Recorrente",
          valorPactuado: 50,
          diaVencimento: 10,
          dataAdesao: new Date(),
        },
      });
    }

    return contact;
  }

  test("rejeita requisição sem sessão válida", async () => {
    const listId = randomUUID();
    const req = createRequest(`http://localhost/api/lists/${listId}/contacts/bulk`, {
      selection: { mode: "explicit", contactIds: [randomUUID()] },
    });
    const res = await POST(req, { params: Promise.resolve({ id: listId }) });
    assert.equal(res.status, 401);
  });

  test("inclusão explícita é idempotente e não duplica vínculos", async () => {
    const prisma = getPrismaClient();
    const listId = randomUUID();
    createdListIds.push(listId);
    const c1 = await seedContact({ nome: "Ana Explicita" });
    const c2 = await seedContact({ nome: "Bruno Explicito" });

    const body = {
      selection: { mode: "explicit", contactIds: [c1.id, c2.id, c1.id] },
      list: { name: "Lista #76 explícita", category: "Teste" },
    };

    const req1 = createRequest(`http://localhost/api/lists/${listId}/contacts/bulk`, body, sessionToken);
    const res1 = await POST(req1, { params: Promise.resolve({ id: listId }) });
    assert.equal(res1.status, 200);
    const payload1 = await res1.json();
    assert.equal(payload1.added, 2);
    assert.equal(payload1.alreadyLinked, 0);

    const req2 = createRequest(`http://localhost/api/lists/${listId}/contacts/bulk`, body, sessionToken);
    const res2 = await POST(req2, { params: Promise.resolve({ id: listId }) });
    assert.equal(res2.status, 200);
    const payload2 = await res2.json();
    assert.equal(payload2.added, 0);
    assert.equal(payload2.alreadyLinked, 2);

    const links = await prisma.listaContatoVinculo.findMany({ where: { listaId: listId } });
    assert.equal(links.length, 2);
  });

  test("all_matching usa filtros combinados, inclui não carregados na página e respeita exclusões", async () => {
    const prisma = getPrismaClient();
    const listId = randomUUID();
    createdListIds.push(listId);
    const tag = `issue76-${randomUUID().slice(0, 8)}`;

    const includedA = await seedContact({
      nome: `Maria ${tag} A`,
      email: `maria-a-${tag}@luz.example`,
      origemId: origemSiteId,
      classificacao: "inbound",
      etapaCaptacaoId: etapas[0].id,
      status: "lead",
    });
    const includedB = await seedContact({
      nome: `Maria ${tag} B`,
      email: `maria-b-${tag}@luz.example`,
      origemId: origemSiteId,
      classificacao: "inbound",
      etapaCaptacaoId: etapas[0].id,
      status: "lead",
    });
    const excludedByUser = await seedContact({
      nome: `Maria ${tag} Excluida`,
      email: `maria-c-${tag}@luz.example`,
      origemId: origemSiteId,
      classificacao: "inbound",
      etapaCaptacaoId: etapas[0].id,
      status: "lead",
    });
    // Não deve entrar: outra origem
    await seedContact({
      nome: `Maria ${tag} Outra origem`,
      email: `maria-d-${tag}@luz.example`,
      origemId: origemWhatsAppId,
      classificacao: "inbound",
      etapaCaptacaoId: etapas[0].id,
      status: "lead",
    });
    // Não deve entrar: doador (status/tipo diferente)
    await seedContact({
      nome: `Maria ${tag} Doador`,
      email: `maria-e-${tag}@luz.example`,
      origemId: origemSiteId,
      classificacao: "inbound",
      etapaCaptacaoId: etapas[0].id,
      status: "donor",
    });

    const body = {
      selection: {
        mode: "all_matching",
        filters: {
          q: tag,
          origin: "Site",
          stage: "0",
          tab: "leads",
          status: "Potencial doador",
        },
        excludedContactIds: [excludedByUser.id],
      },
      list: { name: "Lista #76 filtros", category: "Teste" },
    };

    const req = createRequest(`http://localhost/api/lists/${listId}/contacts/bulk`, body, sessionToken);
    const res = await POST(req, { params: Promise.resolve({ id: listId }) });
    assert.equal(res.status, 200);
    const payload = await res.json();

    assert.equal(payload.matched, 3);
    assert.equal(payload.requested, 2);
    assert.equal(payload.added, 2);
    assert.equal(payload.alreadyLinked, 0);

    const links = await prisma.listaContatoVinculo.findMany({ where: { listaId: listId } });
    const linkedIds = links.map((l: any) => l.contatoId).sort();
    assert.deepEqual(linkedIds, [includedA.id, includedB.id].sort());

    // Repetição: não duplica e reporta já vinculados
    const req2 = createRequest(`http://localhost/api/lists/${listId}/contacts/bulk`, body, sessionToken);
    const res2 = await POST(req2, { params: Promise.resolve({ id: listId }) });
    const payload2 = await res2.json();
    assert.equal(payload2.added, 0);
    assert.equal(payload2.alreadyLinked, 2);

    const linksAfter = await prisma.listaContatoVinculo.findMany({ where: { listaId: listId } });
    assert.equal(linksAfter.length, 2);
  });

  test("falha com payload inválido", async () => {
    const listId = randomUUID();
    const req = createRequest(
      `http://localhost/api/lists/${listId}/contacts/bulk`,
      { selection: { mode: "invalid" } },
      sessionToken,
    );
    const res = await POST(req, { params: Promise.resolve({ id: listId }) });
    assert.equal(res.status, 400);
  });
});
