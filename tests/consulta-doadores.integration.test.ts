import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { GET as listContactsRoute } from "../src/app/api/contacts/route.ts";
import { GET as getContactRoute } from "../src/app/api/contacts/[id]/route.ts";
import { POST as convertContactRoute } from "../src/app/api/contacts/[id]/converter/route.ts";
import { getPrismaClient } from "../src/lib/prisma.ts";
import { SESSION_COOKIE } from "../src/lib/auth-service.ts";

const SENHA_HASH =
  "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0";

function pastUtcDate(daysAgo: number): Date {
  const d = new Date(Date.now() - daysAgo * 86_400_000);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

async function createSession(nome = "Operador PB-018") {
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

function makeGetRequest(url: string, token?: string) {
  const headers: Record<string, string> = {};
  if (token) headers.cookie = `${SESSION_COOKIE}=${token}`;
  return new NextRequest(url, { method: "GET", headers });
}

function makePostRequest(url: string, token: string, body: unknown) {
  return new NextRequest(url, {
    method: "POST",
    headers: {
      cookie: `${SESSION_COOKIE}=${token}`,
      "content-type": "application/json",
      "idempotency-key": randomUUID(),
    },
    body: JSON.stringify(body),
  });
}

describe("Issue #44 [PB-018]: Integração PostgreSQL - Consulta de Doadores e tag dinâmica Sócio Inscrito", () => {
  let sessionToken = "";
  let actorId = "";
  let origemSiteId = "";
  let origemWhatsAppId = "";
  let etapaInicialId = "";

  before(async () => {
    const prisma = getPrismaClient();
    const session = await createSession("Admin Consulta Doadores");
    sessionToken = session.token;
    actorId = session.actorId;
    const origens = await prisma.origem.findMany();
    origemSiteId = origens.find((o) => o.codigo === "site")!.id;
    origemWhatsAppId = origens.find((o) => o.codigo === "whatsapp")!.id;
    etapaInicialId = (
      await prisma.etapaCaptacao.findFirstOrThrow({ where: { ordem: 1 } })
    ).id;
  });

  after(async () => {
    await getPrismaClient().$disconnect();
  });

  async function criarContato(nome: string, batchTag: string, inbound = true) {
    const prisma = getPrismaClient();
    return prisma.contato.create({
      data: {
        nome: `${nome} ${batchTag}`,
        tipoPessoa: "PF",
        email: `${randomUUID()}@luz.example`,
        telefone: "86999887766",
        origemId: inbound ? origemSiteId : origemWhatsAppId,
        classificacao: inbound ? "inbound" : "outbound",
        etapaCaptacaoId: etapaInicialId,
        responsavelId: actorId,
        criadoPorId: actorId,
        dataCadastro: new Date(),
      },
    });
  }

  test("consulta dedicada de doadores no PostgreSQL, tag dinâmica Sócio Inscrito e remoção automática no primeiro pagamento", async () => {
    const prisma = getPrismaClient();
    const batchTag = `pb018-${randomUUID().slice(0, 8)}`;

    const lead = await criarContato("Potencial", batchTag, true);
    const doadorRecorrente = await criarContato("Maria Recorrente", batchTag, true);
    const doadorPontual = await criarContato("Carlos Pontual", batchTag, false);
    const doadorExcluido = await criarContato("Doador Removido", batchTag, true);

    // 1. Converte os doadores via rota oficial PB-019 (sem pagamento financeiro)
    const convRec = await convertContactRoute(
      makePostRequest(
        `http://localhost/api/contacts/${doadorRecorrente.id}/converter`,
        sessionToken,
        { modalidade: "Recorrente", valor: 120, diaVencimento: 10 },
      ),
      { params: Promise.resolve({ id: doadorRecorrente.id }) },
    );
    assert.equal(convRec.status, 201);
    const convRecBody = await convRec.json();
    assert.equal(convRecBody.contact.socioInscrito, true);
    assert.equal(convRecBody.contact.receivedCount, 0);
    assert.equal(convRecBody.contact.totalReceived, 0);

    const convPont = await convertContactRoute(
      makePostRequest(
        `http://localhost/api/contacts/${doadorPontual.id}/converter`,
        sessionToken,
        { modalidade: "Pontual", valor: 250, diaVencimento: null },
      ),
      { params: Promise.resolve({ id: doadorPontual.id }) },
    );
    assert.equal(convPont.status, 201);

    // Doador excluído logicamente nunca deve aparecer na base de doadores
    await prisma.planoAdesao.create({
      data: {
        contatoId: doadorExcluido.id,
        modalidade: "Pontual",
        valorPactuado: 50,
        diaVencimento: null,
        dataAdesao: new Date(),
      },
    });
    await prisma.contato.update({
      where: { id: doadorExcluido.id },
      data: { excluidoEm: new Date() },
    });

    // 2. Filtro dedicado na base de doadores (tab=donors e donorsOnly=true) exclui leads e excluídos
    const resDonors = await listContactsRoute(
      makeGetRequest(
        `http://localhost/api/contacts?tab=donors&q=${batchTag}`,
        sessionToken,
      ),
    );
    assert.equal(resDonors.status, 200);
    const bodyDonors = await resDonors.json();
    assert.equal(bodyDonors.total, 2);
    const donorIds = new Set(bodyDonors.contacts.map((c: any) => c.id));
    assert.ok(donorIds.has(doadorRecorrente.id));
    assert.ok(donorIds.has(doadorPontual.id));
    assert.equal(donorIds.has(lead.id), false);
    assert.equal(donorIds.has(doadorExcluido.id), false);
    assert.ok(bodyDonors.contacts.every((c: any) => c.socioInscrito === true));
    assert.ok(bodyDonors.contacts.every((c: any) => c.receivedCount === 0));
    assert.ok(bodyDonors.contacts.every((c: any) => c.totalReceived === 0));

    // Parâmetro booleano dedicado donorsOnly=true + modalidade
    const resDonorsOnlyPontual = await listContactsRoute(
      makeGetRequest(
        `http://localhost/api/contacts?donorsOnly=true&mode=Pontual&q=${batchTag}`,
        sessionToken,
      ),
    );
    assert.equal(resDonorsOnlyPontual.status, 200);
    const bodyPontual = await resDonorsOnlyPontual.json();
    assert.equal(bodyPontual.total, 1);
    assert.equal(bodyPontual.contacts[0].id, doadorPontual.id);
    assert.equal(bodyPontual.contacts[0].socioInscrito, true);

    // Filtro explícito por status=Sócio Inscrito retorna ambos os doadores sem pagamento
    const resSocioBefore = await listContactsRoute(
      makeGetRequest(
        `http://localhost/api/contacts?tab=donors&status=${encodeURIComponent("Sócio Inscrito")}&q=${batchTag}`,
        sessionToken,
      ),
    );
    assert.equal(resSocioBefore.status, 200);
    assert.equal((await resSocioBefore.json()).total, 2);

    // CSV antes do primeiro pagamento inclui "Sócio Inscrito" para ambos
    const csvBeforeRes = await listContactsRoute(
      makeGetRequest(
        `http://localhost/api/contacts?tab=donors&export=csv&q=${batchTag}`,
        sessionToken,
      ),
    );
    assert.equal(csvBeforeRes.status, 200);
    const csvBefore = await csvBeforeRes.text();
    assert.equal((csvBefore.match(/"Sócio Inscrito"/g) || []).length, 2);

    // 3. Confirma o primeiro pagamento do doador recorrente na tabela recebimentos
    const planoRecorrente = await prisma.planoAdesao.findFirstOrThrow({
      where: { contatoId: doadorRecorrente.id },
    });
    await prisma.recebimento.create({
      data: {
        contatoId: doadorRecorrente.id,
        planoAdesaoId: planoRecorrente.id,
        valorRecebido: 120,
        dataPagamento: pastUtcDate(2),
        formaPagamento: "pix",
        referenciaPix: `PIX-PB018-${randomUUID()}`,
        registradoPorId: actorId,
      },
    });

    // 4. Recálculo dinâmico imediato: doadorRecorrente deixa de ser Sócio Inscrito
    const resDonorsAfter = await listContactsRoute(
      makeGetRequest(
        `http://localhost/api/contacts?tab=donors&q=${batchTag}`,
        sessionToken,
      ),
    );
    assert.equal(resDonorsAfter.status, 200);
    const bodyDonorsAfter = await resDonorsAfter.json();
    assert.equal(bodyDonorsAfter.total, 2);
    const recAfter = bodyDonorsAfter.contacts.find(
      (c: any) => c.id === doadorRecorrente.id,
    );
    const pontAfter = bodyDonorsAfter.contacts.find(
      (c: any) => c.id === doadorPontual.id,
    );
    assert.equal(recAfter.socioInscrito, false);
    assert.equal(recAfter.receivedCount, 1);
    assert.equal(recAfter.totalReceived, 120);
    assert.equal(pontAfter.socioInscrito, true);
    assert.equal(pontAfter.receivedCount, 0);
    assert.equal(pontAfter.totalReceived, 0);

    // Filtro status=Sócio Inscrito e enrolled=true agora retorna apenas doadorPontual
    const resSocioAfter = await listContactsRoute(
      makeGetRequest(
        `http://localhost/api/contacts?tab=donors&status=${encodeURIComponent("Sócio Inscrito")}&q=${batchTag}`,
        sessionToken,
      ),
    );
    const bodySocioAfter = await resSocioAfter.json();
    assert.equal(bodySocioAfter.total, 1);
    assert.equal(bodySocioAfter.contacts[0].id, doadorPontual.id);

    const resEnrolledTrue = await listContactsRoute(
      makeGetRequest(
        `http://localhost/api/contacts?tab=donors&enrolled=true&q=${batchTag}`,
        sessionToken,
      ),
    );
    const bodyEnrolledTrue = await resEnrolledTrue.json();
    assert.equal(bodyEnrolledTrue.total, 1);
    assert.equal(bodyEnrolledTrue.contacts[0].id, doadorPontual.id);

    // Filtro enrolled=false na base de doadores retorna apenas quem já possui pagamento
    const resEnrolledFalse = await listContactsRoute(
      makeGetRequest(
        `http://localhost/api/contacts?tab=donors&enrolled=false&q=${batchTag}`,
        sessionToken,
      ),
    );
    const bodyEnrolledFalse = await resEnrolledFalse.json();
    assert.equal(bodyEnrolledFalse.total, 1);
    assert.equal(bodyEnrolledFalse.contacts[0].id, doadorRecorrente.id);

    // Ficha 360° (GET /api/contacts/[id]) reflete dinamicamente os pagamentos e a remoção da tag
    const resProfilePaid = await getContactRoute(
      makeGetRequest(
        `http://localhost/api/contacts/${doadorRecorrente.id}`,
        sessionToken,
      ),
      { params: Promise.resolve({ id: doadorRecorrente.id }) },
    );
    assert.equal(resProfilePaid.status, 200);
    const profilePaid = (await resProfilePaid.json()).contact;
    assert.equal(profilePaid.socioInscrito, false);
    assert.equal(profilePaid.receivedCount, 1);
    assert.equal(profilePaid.totalReceived, 120);
    assert.equal(profilePaid.payments.length, 1);
    assert.equal(profilePaid.payments[0].amount, 120);

    const resProfileUnpaid = await getContactRoute(
      makeGetRequest(
        `http://localhost/api/contacts/${doadorPontual.id}`,
        sessionToken,
      ),
      { params: Promise.resolve({ id: doadorPontual.id }) },
    );
    const profileUnpaid = (await resProfileUnpaid.json()).contact;
    assert.equal(profileUnpaid.socioInscrito, true);
    assert.equal(profileUnpaid.receivedCount, 0);
    assert.equal(profileUnpaid.payments.length, 0);

    // CSV após o primeiro pagamento marca apenas o doador ainda sem recebimento
    const csvAfterRes = await listContactsRoute(
      makeGetRequest(
        `http://localhost/api/contacts?tab=donors&export=csv&q=${batchTag}`,
        sessionToken,
      ),
    );
    const csvAfter = await csvAfterRes.text();
    assert.equal((csvAfter.match(/"Sócio Inscrito"/g) || []).length, 1);
    const csvLines = csvAfter.trim().split("\r\n");
    const recLine = csvLines.find((l) => l.includes("Maria Recorrente"))!;
    const pontLine = csvLines.find((l) => l.includes("Carlos Pontual"))!;
    assert.match(recLine, /""$/);
    assert.match(pontLine, /"Sócio Inscrito"$/);

    // 5. Segundo recebimento soma o total recebido e mantém socioInscrito=false
    await prisma.recebimento.create({
      data: {
        contatoId: doadorRecorrente.id,
        planoAdesaoId: planoRecorrente.id,
        valorRecebido: 80.5,
        dataPagamento: pastUtcDate(1),
        formaPagamento: "pix",
        referenciaPix: `PIX-PB018-2-${randomUUID()}`,
        registradoPorId: actorId,
      },
    });
    const resSecondPayment = await listContactsRoute(
      makeGetRequest(
        `http://localhost/api/contacts?tab=donors&ids=${doadorRecorrente.id}`,
        sessionToken,
      ),
    );
    const secondPaymentContact = (await resSecondPayment.json()).contacts[0];
    assert.equal(secondPaymentContact.socioInscrito, false);
    assert.equal(secondPaymentContact.receivedCount, 2);
    assert.equal(secondPaymentContact.totalReceived, 200.5);
  });

  test("integração com suspensão ativa (PB-021) e rejeição de filtros contraditórios", async () => {
    const prisma = getPrismaClient();
    const batchTag = `pb018-susp-${randomUUID().slice(0, 8)}`;

    const doadorSuspenso = await criarContato("Ana Suspensa", batchTag, true);
    const doadorAtivo = await criarContato("João Ativo", batchTag, true);

    const planoSuspenso = await prisma.planoAdesao.create({
      data: {
        contatoId: doadorSuspenso.id,
        modalidade: "Recorrente",
        valorPactuado: 90,
        diaVencimento: 15,
        dataAdesao: new Date(Date.now() - 86_400_000),
      },
    });
    await prisma.suspensaoPlano.create({
      data: {
        planoAdesaoId: planoSuspenso.id,
        inicioEm: new Date(Date.now() - 3_600_000),
        fimEm: new Date(Date.now() + 86_400_000 * 30),
      },
    });

    await prisma.planoAdesao.create({
      data: {
        contatoId: doadorAtivo.id,
        modalidade: "Recorrente",
        valorPactuado: 90,
        diaVencimento: 15,
        dataAdesao: new Date(Date.now() - 86_400_000),
      },
    });

    const resSuspenso = await listContactsRoute(
      makeGetRequest(
        `http://localhost/api/contacts?tab=donors&status=Suspenso&q=${batchTag}`,
        sessionToken,
      ),
    );
    const bodySuspenso = await resSuspenso.json();
    assert.equal(bodySuspenso.total, 1);
    assert.equal(bodySuspenso.contacts[0].id, doadorSuspenso.id);
    assert.equal(bodySuspenso.contacts[0].plan.status, "Suspenso");
    assert.equal(bodySuspenso.contacts[0].socioInscrito, true);

    const resAtivo = await listContactsRoute(
      makeGetRequest(
        `http://localhost/api/contacts?tab=donors&status=Ativo&q=${batchTag}`,
        sessionToken,
      ),
    );
    const bodyAtivo = await resAtivo.json();
    assert.equal(bodyAtivo.total, 1);
    assert.equal(bodyAtivo.contacts[0].id, doadorAtivo.id);
    assert.equal(bodyAtivo.contacts[0].plan.status, "Ativo");

    // Filtros contraditórios retornam lista vazia sem erro
    for (const query of [
      `tab=donors&status=${encodeURIComponent("Potencial doador")}&q=${batchTag}`,
      `donorsOnly=true&tab=leads&q=${batchTag}`,
      `tab=leads&status=${encodeURIComponent("Sócio Inscrito")}&q=${batchTag}`,
      `tab=donors&status=${encodeURIComponent("Sócio Inscrito")}&enrolled=false&q=${batchTag}`,
      `tab=donors&mode=Invalida&q=${batchTag}`,
    ]) {
      const res = await listContactsRoute(
        makeGetRequest(`http://localhost/api/contacts?${query}`, sessionToken),
      );
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.total, 0);
      assert.deepEqual(body.contacts, []);
    }
  });
});
