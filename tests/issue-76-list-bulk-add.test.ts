import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { POST } from "../src/app/api/lists/[id]/contacts/bulk/route.ts";
import { STRICT_UUID_REGEX } from "../src/lib/contact-service.ts";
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

function createRequest(
  url: string,
  body: unknown,
  token?: string,
  extraHeaders: Record<string, string> = {},
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...extraHeaders,
  };
  if (token) headers.cookie = `${SESSION_COOKIE}=${token}`;
  return new NextRequest(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

describe(
  "Issue #76: inclusão em lote de contatos em listas",
  { skip: !process.env.DATABASE_URL_TEST },
  () => {
    let sessionToken = "";
    let actorId = "";
    let origemSiteId = "";
    let origemWhatsAppId = "";
    let etapas: Array<{ id: string; ordem: number }> = [];
    const createdContactIds: string[] = [];
    const createdListIds: string[] = [];
    const createdUserIds: string[] = [];

    before(async () => {
      const prisma = getPrismaClient();
      const session = await createAuthenticatedSession();
      sessionToken = session.token;
      actorId = session.actorId;
      createdUserIds.push(actorId);

      const origens = await prisma.origem.findMany();
      origemSiteId = origens.find((o: any) => o.codigo === "site")!.id;
      origemWhatsAppId = origens.find((o: any) => o.codigo === "whatsapp")!.id;
      etapas = await prisma.etapaCaptacao.findMany({ orderBy: { ordem: "asc" } });
    });

    after(async () => {
      const prisma = getPrismaClient();
      try {
        if (createdListIds.length > 0) {
          await prisma.listaContatoVinculo
            .updateMany({
              where: { listaId: { in: createdListIds }, removidoEm: null },
              data: { removidoEm: new Date(), removidoPorId: actorId },
            })
            .catch(() => {});
          await prisma.listaContato
            .updateMany({
              where: { id: { in: createdListIds }, situacao: "ativa" },
              data: { situacao: "arquivada", arquivadaEm: new Date(), arquivadaPorId: actorId },
            })
            .catch(() => {});
        }
        if (createdContactIds.length > 0) {
          await prisma.listaContatoVinculo
            .updateMany({
              where: { contatoId: { in: createdContactIds }, removidoEm: null },
              data: { removidoEm: new Date(), removidoPorId: actorId },
            })
            .catch(() => {});
          await prisma.contato
            .updateMany({
              where: { id: { in: createdContactIds }, excluidoEm: null },
              data: { excluidoEm: new Date() },
            })
            .catch(() => {});
        }
        if (createdUserIds.length > 0) {
          await prisma.sessao
            .deleteMany({ where: { usuarioId: { in: createdUserIds } } })
            .catch(() => {});
          await prisma.requisicaoIdempotente
            .deleteMany({ where: { usuarioId: { in: createdUserIds } } })
            .catch(() => {});
          await prisma.usuario
            .updateMany({
              where: { id: { in: createdUserIds } },
              data: { ativo: false },
            })
            .catch(() => {});
        }
      } finally {
        await prisma.$disconnect();
      }
    });

    async function seedList(nome = "Lista Teste #76") {
      const prisma = getPrismaClient();
      const list = await prisma.listaContato.create({
        data: {
          id: randomUUID(),
          nome,
          categoria: "Teste",
          criadoPorId: actorId,
        },
      });
      createdListIds.push(list.id);
      return list;
    }

    async function seedContact(
      data: Partial<{
        nome: string;
        email: string;
        origemId: string;
        classificacao: string;
        etapaCaptacaoId: string;
        excluidoEm: Date | null;
        status: "lead" | "enrolled" | "active_donor" | "suspended_donor";
        modalidade: "Recorrente" | "Pontual";
      }>,
    ) {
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
          excluidoEm: data.excluidoEm ?? null,
        },
      });
      createdContactIds.push(contact.id);

      if (data.status && data.status !== "lead") {
        const plano = await prisma.planoAdesao.create({
          data: {
            contatoId: contact.id,
            modalidade: data.modalidade ?? "Recorrente",
            valorPactuado: 50,
            diaVencimento: 10,
            dataAdesao: new Date(),
          },
        });

        if (data.status === "suspended_donor") {
          await prisma.suspensaoPlano.create({
            data: {
              planoAdesaoId: plano.id,
              inicioEm: new Date(Date.now() - 60_000),
              fimEm: null,
            },
          });
          await prisma.recebimento.create({
            data: {
              contatoId: contact.id,
              planoAdesaoId: plano.id,
              valorRecebido: 50,
              dataPagamento: new Date(),
              formaPagamento: "pix",
              referenciaPix: `pix-${id}`,
              registradoPorId: actorId,
            },
          });
        } else if (data.status === "active_donor") {
          await prisma.recebimento.create({
            data: {
              contatoId: contact.id,
              planoAdesaoId: plano.id,
              valorRecebido: 50,
              dataPagamento: new Date(),
              formaPagamento: "pix",
              referenciaPix: `pix-${id}`,
              registradoPorId: actorId,
            },
          });
        }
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

    test("retorna HTTP 404 para lista inexistente sem criar lista fantasma", async () => {
      const prisma = getPrismaClient();
      const missingListId = randomUUID();
      const c1 = await seedContact({ nome: "Contato Lista Inexistente" });

      const req = createRequest(
        `http://localhost/api/lists/${missingListId}/contacts/bulk`,
        { selection: { mode: "explicit", contactIds: [c1.id] } },
        sessionToken,
      );
      const res = await POST(req, { params: Promise.resolve({ id: missingListId }) });
      assert.equal(res.status, 404);

      const found = await prisma.listaContato.findUnique({ where: { id: missingListId } });
      assert.equal(found, null);
    });

    test("higieniza x-correlation-id não-UUID sem retornar HTTP 500", async () => {
      const list = await seedList("Lista Correlation ID");
      const c1 = await seedContact({ nome: "Contato Correlation" });

      const req = createRequest(
        `http://localhost/api/lists/${list.id}/contacts/bulk`,
        { selection: { mode: "explicit", contactIds: [c1.id] } },
        sessionToken,
        { "x-correlation-id": "not-a-valid-uuid" },
      );
      const res = await POST(req, { params: Promise.resolve({ id: list.id }) });
      assert.equal(res.status, 200);
      const payload = await res.json();
      assert.equal(STRICT_UUID_REGEX.test(payload.correlationId), true);
      assert.equal(STRICT_UUID_REGEX.test(res.headers.get("x-correlation-id") || ""), true);
    });

    test("inclusão explícita ignora contatos excluídos logicamente e não duplica vínculos", async () => {
      const prisma = getPrismaClient();
      const list = await seedList("Lista #76 explícita");
      const c1 = await seedContact({ nome: "Ana Explicita" });
      const c2 = await seedContact({ nome: "Bruno Explicito" });
      const cDeleted = await seedContact({
        nome: "Carlos Excluido",
        excluidoEm: new Date(),
      });

      const body = {
        selection: { mode: "explicit", contactIds: [c1.id, c2.id, c1.id, cDeleted.id] },
      };

      const req1 = createRequest(
        `http://localhost/api/lists/${list.id}/contacts/bulk`,
        body,
        sessionToken,
      );
      const res1 = await POST(req1, { params: Promise.resolve({ id: list.id }) });
      assert.equal(res1.status, 200);
      const payload1 = await res1.json();
      assert.equal(payload1.requested, 3);
      assert.equal(payload1.matched, 2);
      assert.equal(payload1.added, 2);
      assert.equal(payload1.alreadyLinked, 0);

      const req2 = createRequest(
        `http://localhost/api/lists/${list.id}/contacts/bulk`,
        body,
        sessionToken,
      );
      const res2 = await POST(req2, { params: Promise.resolve({ id: list.id }) });
      assert.equal(res2.status, 200);
      const payload2 = await res2.json();
      assert.equal(payload2.added, 0);
      assert.equal(payload2.alreadyLinked, 2);

      const links = await prisma.listaContatoVinculo.findMany({ where: { listaId: list.id } });
      assert.equal(links.length, 2);
    });

    test("Idempotency-Key faz replay 200, retorna 409 em conflito e isola escopo por lista", async () => {
      const listA = await seedList("Lista Idempotency A");
      const listB = await seedList("Lista Idempotency B");
      const c1 = await seedContact({ nome: "Contato Idempotency 1" });
      const c2 = await seedContact({ nome: "Contato Idempotency 2" });
      const key = randomUUID();

      const bodyA = { selection: { mode: "explicit", contactIds: [c1.id] } };
      const req1 = createRequest(
        `http://localhost/api/lists/${listA.id}/contacts/bulk`,
        bodyA,
        sessionToken,
        { "idempotency-key": key },
      );
      const res1 = await POST(req1, { params: Promise.resolve({ id: listA.id }) });
      assert.equal(res1.status, 200);
      const payload1 = await res1.json();
      assert.equal(payload1.added, 1);

      // Replay com mesma chave e mesmo payload -> 200 com mesmo resultado em cache.
      const reqReplay = createRequest(
        `http://localhost/api/lists/${listA.id}/contacts/bulk`,
        bodyA,
        sessionToken,
        { "idempotency-key": key },
      );
      const resReplay = await POST(reqReplay, { params: Promise.resolve({ id: listA.id }) });
      assert.equal(resReplay.status, 200);
      const payloadReplay = await resReplay.json();
      assert.equal(payloadReplay.added, 1);
      assert.equal(payloadReplay.correlationId, payload1.correlationId);

      // Mesma chave com payload diferente na mesma lista -> 409 com x-correlation-id.
      const reqConflict = createRequest(
        `http://localhost/api/lists/${listA.id}/contacts/bulk`,
        { selection: { mode: "explicit", contactIds: [c2.id] } },
        sessionToken,
        { "idempotency-key": key },
      );
      const resConflict = await POST(reqConflict, { params: Promise.resolve({ id: listA.id }) });
      assert.equal(resConflict.status, 409);
      assert.equal(STRICT_UUID_REGEX.test(resConflict.headers.get("x-correlation-id") || ""), true);

      // Idempotency-Key inválida -> 400 com x-correlation-id.
      const reqInvalidKey = createRequest(
        `http://localhost/api/lists/${listA.id}/contacts/bulk`,
        bodyA,
        sessionToken,
        { "idempotency-key": "   " },
      );
      const resInvalidKey = await POST(reqInvalidKey, { params: Promise.resolve({ id: listA.id }) });
      assert.equal(resInvalidKey.status, 400);
      assert.equal(STRICT_UUID_REGEX.test(resInvalidKey.headers.get("x-correlation-id") || ""), true);

      // Mesma chave em outra lista -> escopo isolado por listId, executa normalmente (200).
      const reqOtherList = createRequest(
        `http://localhost/api/lists/${listB.id}/contacts/bulk`,
        { selection: { mode: "explicit", contactIds: [c2.id] } },
        sessionToken,
        { "idempotency-key": key },
      );
      const resOtherList = await POST(reqOtherList, { params: Promise.resolve({ id: listB.id }) });
      assert.equal(resOtherList.status, 200);
      const payloadOther = await resOtherList.json();
      assert.equal(payloadOther.listId, listB.id);
      assert.equal(payloadOther.added, 1);
    });

    test("requisições concorrentes com chaves distintas reportam contagem exata sem duplicidade", async () => {
      const prisma = getPrismaClient();
      const list = await seedList("Lista Concorrencia");
      const c1 = await seedContact({ nome: "Concorrente 1" });
      const c2 = await seedContact({ nome: "Concorrente 2" });
      const body = { selection: { mode: "explicit", contactIds: [c1.id, c2.id] } };

      const [res1, res2] = await Promise.all([
        POST(
          createRequest(`http://localhost/api/lists/${list.id}/contacts/bulk`, body, sessionToken, {
            "idempotency-key": randomUUID(),
          }),
          { params: Promise.resolve({ id: list.id }) },
        ),
        POST(
          createRequest(`http://localhost/api/lists/${list.id}/contacts/bulk`, body, sessionToken, {
            "idempotency-key": randomUUID(),
          }),
          { params: Promise.resolve({ id: list.id }) },
        ),
      ]);

      assert.equal(res1.status, 200);
      assert.equal(res2.status, 200);
      const p1 = await res1.json();
      const p2 = await res2.json();

      assert.equal(p1.added + p2.added, 2);
      assert.equal(p1.alreadyLinked + p2.alreadyLinked, 2);

      const links = await prisma.listaContatoVinculo.findMany({ where: { listaId: list.id } });
      assert.equal(links.length, 2);
    });

    test("all_matching respeita filtros combinados, status derivados e contatos excluídos logicamente", async () => {
      const prisma = getPrismaClient();
      const tag = `issue76-${randomUUID().slice(0, 8)}`;

      const leadA = await seedContact({
        nome: `Maria ${tag} Lead A`,
        email: `maria-a-${tag}@luz.example`,
        origemId: origemSiteId,
        classificacao: "inbound",
        etapaCaptacaoId: etapas[0].id,
        status: "lead",
      });
      const leadB = await seedContact({
        nome: `Maria ${tag} Lead B`,
        email: `maria-b-${tag}@luz.example`,
        origemId: origemSiteId,
        classificacao: "inbound",
        etapaCaptacaoId: etapas[0].id,
        status: "lead",
      });
      const leadExcludedByUser = await seedContact({
        nome: `Maria ${tag} Excluida`,
        email: `maria-c-${tag}@luz.example`,
        origemId: origemSiteId,
        classificacao: "inbound",
        etapaCaptacaoId: etapas[0].id,
        status: "lead",
      });
      await seedContact({
        nome: `Maria ${tag} SoftDeleted`,
        email: `maria-del-${tag}@luz.example`,
        origemId: origemSiteId,
        classificacao: "inbound",
        etapaCaptacaoId: etapas[0].id,
        status: "lead",
        excluidoEm: new Date(),
      });
      await seedContact({
        nome: `Maria ${tag} Outra origem`,
        email: `maria-d-${tag}@luz.example`,
        origemId: origemWhatsAppId,
        classificacao: "inbound",
        etapaCaptacaoId: etapas[0].id,
        status: "lead",
      });

      const activeDonor = await seedContact({
        nome: `Maria ${tag} Ativo`,
        email: `maria-ativo-${tag}@luz.example`,
        origemId: origemSiteId,
        classificacao: "inbound",
        etapaCaptacaoId: etapas[0].id,
        status: "active_donor",
        modalidade: "Recorrente",
      });
      const suspendedDonor = await seedContact({
        nome: `Maria ${tag} Suspenso`,
        email: `maria-susp-${tag}@luz.example`,
        origemId: origemSiteId,
        classificacao: "inbound",
        etapaCaptacaoId: etapas[0].id,
        status: "suspended_donor",
        modalidade: "Recorrente",
      });
      const enrolledDonor = await seedContact({
        nome: `Maria ${tag} Socio Inscrito`,
        email: `maria-insc-${tag}@luz.example`,
        origemId: origemSiteId,
        classificacao: "inbound",
        etapaCaptacaoId: etapas[0].id,
        status: "enrolled",
        modalidade: "Recorrente",
      });

      // 1. Filtro de potenciais doadores com exclusão explícita do usuário
      const listLeads = await seedList("Lista #76 leads");
      const resLeads = await POST(
        createRequest(
          `http://localhost/api/lists/${listLeads.id}/contacts/bulk`,
          {
            selection: {
              mode: "all_matching",
              filters: {
                q: tag,
                origin: "Site",
                stage: "0",
                tab: "leads",
                status: "Potencial doador",
                funnel: "Inbound",
              },
              excludedContactIds: [leadExcludedByUser.id],
            },
          },
          sessionToken,
        ),
        { params: Promise.resolve({ id: listLeads.id }) },
      );
      assert.equal(resLeads.status, 200);
      const payloadLeads = await resLeads.json();
      assert.equal(payloadLeads.matched, 3);
      assert.equal(payloadLeads.requested, 2);
      assert.equal(payloadLeads.added, 2);
      const linksLeads = await prisma.listaContatoVinculo.findMany({
        where: { listaId: listLeads.id },
      });
      assert.deepEqual(
        linksLeads.map((l) => l.contatoId).sort(),
        [leadA.id, leadB.id].sort(),
      );

      // 2. Status derivado: Ativo (inclui enrolledDonor sem suspensão ativa e activeDonor; exclui suspendedDonor)
      const listAtivo = await seedList("Lista #76 ativo");
      const resAtivo = await POST(
        createRequest(
          `http://localhost/api/lists/${listAtivo.id}/contacts/bulk`,
          {
            selection: {
              mode: "all_matching",
              filters: { q: tag, status: "Ativo", mode: "Recorrente" },
            },
          },
          sessionToken,
        ),
        { params: Promise.resolve({ id: listAtivo.id }) },
      );
      assert.equal(resAtivo.status, 200);
      const linksAtivo = await prisma.listaContatoVinculo.findMany({
        where: { listaId: listAtivo.id },
      });
      assert.deepEqual(
        linksAtivo.map((l) => l.contatoId).sort(),
        [activeDonor.id, enrolledDonor.id].sort(),
      );

      // 3. Status derivado: Suspenso
      const listSuspenso = await seedList("Lista #76 suspenso");
      const resSuspenso = await POST(
        createRequest(
          `http://localhost/api/lists/${listSuspenso.id}/contacts/bulk`,
          {
            selection: {
              mode: "all_matching",
              filters: { q: tag, status: "Suspenso" },
            },
          },
          sessionToken,
        ),
        { params: Promise.resolve({ id: listSuspenso.id }) },
      );
      assert.equal(resSuspenso.status, 200);
      const linksSuspenso = await prisma.listaContatoVinculo.findMany({
        where: { listaId: listSuspenso.id },
      });
      assert.deepEqual(
        linksSuspenso.map((l) => l.contatoId),
        [suspendedDonor.id],
      );

      // 4. Status derivado: Sócio Inscrito (com enrolled=true)
      const listInscrito = await seedList("Lista #76 socio inscrito");
      const resInscrito = await POST(
        createRequest(
          `http://localhost/api/lists/${listInscrito.id}/contacts/bulk`,
          {
            selection: {
              mode: "all_matching",
              filters: { q: tag, status: "Sócio Inscrito", enrolled: true },
            },
          },
          sessionToken,
        ),
        { params: Promise.resolve({ id: listInscrito.id }) },
      );
      assert.equal(resInscrito.status, 200);
      const linksInscrito = await prisma.listaContatoVinculo.findMany({
        where: { listaId: listInscrito.id },
      });
      assert.deepEqual(
        linksInscrito.map((l) => l.contatoId),
        [enrolledDonor.id],
      );
    });

    test("retorna HTTP 409 LIST_ARCHIVED para lista arquivada", async () => {
      const prisma = getPrismaClient();
      const list = await seedList("Lista Arquivada #76");
      await prisma.listaContato.update({
        where: { id: list.id },
        data: {
          situacao: "arquivada",
          arquivadaEm: new Date(),
          arquivadaPorId: actorId,
        },
      });
      const c1 = await seedContact({ nome: "Contato Lista Arquivada" });

      const req = createRequest(
        `http://localhost/api/lists/${list.id}/contacts/bulk`,
        { selection: { mode: "explicit", contactIds: [c1.id] } },
        sessionToken,
      );
      const res = await POST(req, { params: Promise.resolve({ id: list.id }) });
      assert.equal(res.status, 409);
      const payload = await res.json();
      assert.equal(payload.code, "LIST_ARCHIVED");
    });

    test("permite reincluir contato previamente desvinculado mantendo histórico append-only", async () => {
      const prisma = getPrismaClient();
      const list = await seedList("Lista Reinclusao #76");
      const c1 = await seedContact({ nome: "Contato Desvinculado" });

      const res1 = await POST(
        createRequest(
          `http://localhost/api/lists/${list.id}/contacts/bulk`,
          { selection: { mode: "explicit", contactIds: [c1.id] } },
          sessionToken,
        ),
        { params: Promise.resolve({ id: list.id }) },
      );
      assert.equal(res1.status, 200);
      const p1 = await res1.json();
      assert.equal(p1.added, 1);

      await prisma.listaContatoVinculo.updateMany({
        where: { listaId: list.id, contatoId: c1.id, removidoEm: null },
        data: { removidoEm: new Date(), removidoPorId: actorId },
      });

      const res2 = await POST(
        createRequest(
          `http://localhost/api/lists/${list.id}/contacts/bulk`,
          { selection: { mode: "explicit", contactIds: [c1.id] } },
          sessionToken,
        ),
        { params: Promise.resolve({ id: list.id }) },
      );
      assert.equal(res2.status, 200);
      const p2 = await res2.json();
      assert.equal(p2.added, 1);
      assert.equal(p2.alreadyLinked, 0);

      const activeLinks = await prisma.listaContatoVinculo.findMany({
        where: { listaId: list.id, contatoId: c1.id, removidoEm: null },
      });
      assert.equal(activeLinks.length, 1);
    });

    test("retorna HTTP 503 DATABASE_NOT_CONFIGURED quando autenticado sem DATABASE_URL", async () => {
      const listId = randomUUID();
      const prevUrl = process.env.DATABASE_URL;
      delete process.env.DATABASE_URL;
      try {
        const resNoCookie = await POST(
          createRequest(`http://localhost/api/lists/${listId}/contacts/bulk`, {
            selection: { mode: "explicit", contactIds: [randomUUID()] },
          }),
          { params: Promise.resolve({ id: listId }) },
        );
        assert.equal(resNoCookie.status, 401);

        const resWithCookie = await POST(
          createRequest(
            `http://localhost/api/lists/${listId}/contacts/bulk`,
            { selection: { mode: "explicit", contactIds: [randomUUID()] } },
            sessionToken,
          ),
          { params: Promise.resolve({ id: listId }) },
        );
        assert.equal(resWithCookie.status, 503);
        const payload = await resWithCookie.json();
        assert.equal(payload.code, "DATABASE_NOT_CONFIGURED");
      } finally {
        if (prevUrl !== undefined) process.env.DATABASE_URL = prevUrl;
      }
    });

    test("falha com payload inválido", async () => {
      const list = await seedList("Lista Payload Invalido");
      const req = createRequest(
        `http://localhost/api/lists/${list.id}/contacts/bulk`,
        { selection: { mode: "invalid" } },
        sessionToken,
      );
      const res = await POST(req, { params: Promise.resolve({ id: list.id }) });
      assert.equal(res.status, 400);
    });

    test("descarta UUID de contato inexistente em explicit (requested > matched)", async () => {
      const prisma = getPrismaClient();
      const list = await seedList("Lista UUID Inexistente #76");
      const c1 = await seedContact({ nome: "Contato Existente" });
      const missingContactId = randomUUID();

      const res = await POST(
        createRequest(
          `http://localhost/api/lists/${list.id}/contacts/bulk`,
          { selection: { mode: "explicit", contactIds: [c1.id, missingContactId] } },
          sessionToken,
        ),
        { params: Promise.resolve({ id: list.id }) },
      );
      assert.equal(res.status, 200);
      const payload = await res.json();
      assert.equal(payload.requested, 2);
      assert.equal(payload.matched, 1);
      assert.equal(payload.added, 1);
      assert.equal(payload.alreadyLinked, 0);

      const links = await prisma.listaContatoVinculo.findMany({ where: { listaId: list.id } });
      assert.deepEqual(
        links.map((l) => l.contatoId),
        [c1.id],
      );
    });

    test("retorna HTTP 400 quando contactIds ou excludedContactIds excedem 1000 itens", async () => {
      const list = await seedList("Lista Limite Lote #76");
      const overLimitIds = Array.from({ length: 1001 }, () => randomUUID());

      const resExplicit = await POST(
        createRequest(
          `http://localhost/api/lists/${list.id}/contacts/bulk`,
          { selection: { mode: "explicit", contactIds: overLimitIds } },
          sessionToken,
        ),
        { params: Promise.resolve({ id: list.id }) },
      );
      assert.equal(resExplicit.status, 400);

      const resExcluded = await POST(
        createRequest(
          `http://localhost/api/lists/${list.id}/contacts/bulk`,
          {
            selection: {
              mode: "all_matching",
              filters: {},
              excludedContactIds: overLimitIds,
            },
          },
          sessionToken,
        ),
        { params: Promise.resolve({ id: list.id }) },
      );
      assert.equal(resExcluded.status, 400);
    });
  },
);
