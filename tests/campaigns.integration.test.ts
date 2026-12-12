import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { POST as previewCampaign } from "../src/app/api/lists/[id]/campaigns/preview/route.ts";
import { POST as confirmCampaignRoute } from "../src/app/api/campaigns/route.ts";
import { GET as getCampaignRoute } from "../src/app/api/campaigns/[id]/route.ts";
import { getPrismaClient } from "../src/lib/prisma.ts";
import { SESSION_COOKIE } from "../src/lib/auth-service.ts";

const SENHA_HASH =
  "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0";
const BATCH = `issue78-${randomUUID().slice(0, 8)}`;

interface RequestOptions {
  method?: string;
  token?: string | null;
  body?: unknown;
  headers?: Record<string, string>;
}

function createRequest(url: string, options: RequestOptions = {}) {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers.cookie = `${SESSION_COOKIE}=${options.token}`;

  let body: string | undefined;
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }

  return new NextRequest(url, {
    method: options.method ?? "GET",
    headers,
    ...(body === undefined ? {} : { body }),
  });
}

function listContext(id: string) {
  return { params: Promise.resolve({ id }) };
}

describe("Issue #78: campanhas a partir de listas e snapshot congelado", () => {
  const prisma = getPrismaClient();
  let sessionToken = "";
  let ownerId = "";
  let origemId = "";
  let etapaId = "";
  let sequence = 0;

  before(async () => {
    const actorId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    await prisma.usuario.create({
      data: {
        id: actorId,
        nome: "Admin Teste Campanhas",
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
    sessionToken = token;
    ownerId = actorId;

    const origem =
      (await prisma.origem.findFirst({ where: { codigo: "site" } })) ??
      (await prisma.origem.findFirst());
    const etapa = await prisma.etapaCaptacao.findFirst({
      where: { ordem: 1 },
    });
    assert.ok(origem, "Origem padrão deve existir nas migrations.");
    assert.ok(etapa, "Etapa de captação padrão deve existir nas migrations.");
    origemId = origem.id;
    etapaId = etapa.id;
  });

  after(async () => {
    await prisma.$disconnect();
  });

  async function createContact(
    label: string,
    email: string | null = `${BATCH}-${++sequence}@luz.example`,
  ) {
    return prisma.contato.create({
      data: {
        nome: `${label} ${BATCH}`,
        tipoPessoa: "PF",
        email,
        telefone: email ? null : `8699999${String(sequence).padStart(4, "0")}`,
        origemId,
        classificacao: "inbound",
        etapaCaptacaoId: etapaId,
        responsavelId: ownerId,
        criadoPorId: ownerId,
        dataCadastro: new Date(),
      },
    });
  }

  async function createList(label: string) {
    return prisma.listaContato.create({
      data: {
        nome: `Lista ${label} ${BATCH}`,
        categoria: "Teste #78",
        criadoPorId: ownerId,
      },
    });
  }

  async function addToList(listId: string, contactId: string) {
    await prisma.listaContatoVinculo.create({
      data: { listaId: listId, contatoId: contactId, adicionadoPorId: ownerId },
    });
  }

  async function registerOptOut(contactId: string) {
    await prisma.respostaContato.create({
      data: {
        contatoId: contactId,
        classificacao: "descadastro",
        conteudo: "Descadastro de teste #78",
        autorId: ownerId,
      },
    });
  }

  async function requestPreview(
    listId: string,
    body: Record<string, unknown>,
    token: string | null = sessionToken,
  ) {
    const response = await previewCampaign(
      createRequest(`http://localhost/api/lists/${listId}/campaigns/preview`, {
        method: "POST",
        token,
        body,
      }),
      listContext(listId),
    );
    return { response, body: await response.json() };
  }

  async function requestConfirmation(
    body: Record<string, unknown>,
    token: string | null = sessionToken,
    idempotencyKey?: string,
  ) {
    const response = await confirmCampaignRoute(
      createRequest("http://localhost/api/campaigns", {
        method: "POST",
        token,
        body,
        headers: idempotencyKey
          ? { "idempotency-key": idempotencyKey }
          : undefined,
      }),
    );
    return { response, body: await response.json() };
  }

  async function requestCampaign(
    campaignId: string,
    token: string | null = sessionToken,
  ) {
    const response = await getCampaignRoute(
      createRequest(`http://localhost/api/campaigns/${campaignId}`, { token }),
      listContext(campaignId),
    );
    return { response, body: await response.json() };
  }

  test("rotas exigem sessão válida (401)", async () => {
    const preview = await requestPreview(
      randomUUID(),
      { subject: "Assunto", body: "Corpo" },
      null,
    );
    assert.equal(preview.response.status, 401);

    const confirmation = await requestConfirmation(
      {
        listId: randomUUID(),
        previewToken: randomUUID(),
        subject: "Assunto",
        body: "Corpo",
      },
      null,
    );
    assert.equal(confirmation.response.status, 401);

    const detail = await requestCampaign(randomUUID(), null);
    assert.equal(detail.response.status, 401);
  });

  test("UUIDs inválidos retornam 400", async () => {
    const preview = await requestPreview("lista-invalida", {
      subject: "Assunto",
      body: "Corpo",
    });
    assert.equal(preview.response.status, 400);

    const confirmation = await requestConfirmation({
      listId: randomUUID(),
      previewToken: "token-invalido",
      subject: "Assunto",
      body: "Corpo",
    });
    assert.equal(confirmation.response.status, 400);

    const detail = await requestCampaign("campanha-invalida");
    assert.equal(detail.response.status, 400);
  });

  test("prévia discrimina elegíveis e bloqueados com totais globais e paginação", async () => {
    const list = await createList("triagem");
    const eligible = await createContact("A Elegível");
    const optedOut = await createContact("B Opt-out");
    const noEmail = await createContact("C Sem E-mail", null);
    await addToList(list.id, eligible.id);
    await addToList(list.id, optedOut.id);
    await addToList(list.id, noEmail.id);
    await registerOptOut(optedOut.id);

    const firstPage = await requestPreview(list.id, {
      subject: "  Assunto da campanha  ",
      body: "Corpo confirmado",
      page: 1,
      pageSize: 2,
    });
    assert.equal(firstPage.response.status, 201);
    assert.ok(firstPage.body.previewToken);
    assert.equal(firstPage.body.listId, list.id);
    assert.equal(firstPage.body.total, 3);
    assert.equal(firstPage.body.eligibleCount, 1);
    assert.equal(firstPage.body.blockedCount, 2);
    assert.equal(firstPage.body.page, 1);
    assert.equal(firstPage.body.pageSize, 2);
    assert.equal(firstPage.body.totalPages, 2);
    assert.equal(firstPage.body.recipients.length, 2);
    assert.equal(firstPage.body.recipients[0].name, `A Elegível ${BATCH}`);
    assert.equal(firstPage.body.recipients[0].status, "elegivel");
    assert.equal(firstPage.body.recipients[0].reason, null);
    assert.equal(firstPage.body.recipients[1].name, `B Opt-out ${BATCH}`);
    assert.equal(firstPage.body.recipients[1].status, "bloqueado");
    assert.equal(firstPage.body.recipients[1].reason, "opt_out");

    const secondPage = await requestPreview(list.id, {
      subject: "Assunto da campanha",
      body: "Corpo confirmado",
      page: 2,
      pageSize: 2,
    });
    assert.equal(secondPage.response.status, 201);
    assert.equal(secondPage.body.total, 3);
    assert.equal(secondPage.body.eligibleCount, 1);
    assert.equal(secondPage.body.blockedCount, 2);
    assert.equal(secondPage.body.recipients.length, 1);
    assert.equal(secondPage.body.recipients[0].name, `C Sem E-mail ${BATCH}`);
    assert.equal(secondPage.body.recipients[0].reason, "email_ausente");
  });

  test("confirmação congela conteúdo, totais e somente destinatários elegíveis", async () => {
    const list = await createList("confirmacao");
    const eligible = await createContact("A Confirmada");
    const optedOut = await createContact("B Bloqueada");
    const noEmail = await createContact("C Bloqueada Sem E-mail", null);
    await addToList(list.id, eligible.id);
    await addToList(list.id, optedOut.id);
    await addToList(list.id, noEmail.id);
    await registerOptOut(optedOut.id);

    const preview = await requestPreview(list.id, {
      subject: "Assunto congelado",
      body: "Corpo congelado",
    });
    assert.equal(preview.response.status, 201);
    assert.equal(preview.body.total, 3);
    assert.equal(preview.body.eligibleCount, 1);
    assert.equal(preview.body.blockedCount, 2);

    const confirmation = await requestConfirmation({
      listId: list.id,
      previewToken: preview.body.previewToken,
      subject: "Assunto congelado",
      body: "Corpo congelado",
    });
    assert.equal(confirmation.response.status, 201);
    const campaign = confirmation.body.campaign;
    assert.ok(campaign.id);
    assert.equal(campaign.listId, list.id);
    assert.equal(campaign.listName, list.nome);
    assert.equal(campaign.subject, "Assunto congelado");
    assert.equal(campaign.body, "Corpo congelado");
    assert.equal(campaign.status, "confirmada");
    assert.equal(campaign.totalAnalyzed, 3);
    assert.equal(campaign.eligibleCount, 1);
    assert.equal(campaign.blockedCount, 2);
    assert.equal(campaign.recipients.length, 1);
    assert.equal(campaign.recipients[0].contactId, eligible.id);
    assert.equal(campaign.recipients[0].name, eligible.nome);
    assert.equal(campaign.recipients[0].email, eligible.email);
    assert.equal(campaign.recipients[0].status, "pendente");

    // Alterações posteriores na lista e no cadastro não mudam o snapshot.
    const lateContact = await createContact("D Adicionada Depois");
    await addToList(list.id, lateContact.id);
    await prisma.contato.update({
      where: { id: eligible.id },
      data: {
        email: `${BATCH}-alterado-${randomUUID().slice(0, 4)}@luz.example`,
      },
    });
    await prisma.listaContatoVinculo.deleteMany({
      where: { listaId: list.id, contatoId: eligible.id },
    });

    const detail = await requestCampaign(campaign.id);
    assert.equal(detail.response.status, 200);
    assert.equal(detail.body.campaign.recipients.length, 1);
    assert.equal(detail.body.campaign.recipients[0].contactId, eligible.id);
    assert.equal(detail.body.campaign.recipients[0].email, eligible.email);
    assert.equal(detail.body.campaign.totalAnalyzed, 3);
    assert.equal(detail.body.campaign.eligibleCount, 1);

    const repeated = await requestConfirmation({
      listId: list.id,
      previewToken: preview.body.previewToken,
      subject: "Assunto congelado",
      body: "Corpo congelado",
    });
    assert.equal(repeated.response.status, 409);
    assert.equal(repeated.body.code, "PREVIA_CONSUMIDA");
  });

  test("descadastro entre prévia e confirmação retorna 409 e não cria campanha", async () => {
    const list = await createList("optout-concorrente");
    const contact = await createContact("Opt-out Posterior");
    await addToList(list.id, contact.id);

    const preview = await requestPreview(list.id, {
      subject: "Assunto opt-out",
      body: "Corpo opt-out",
    });
    assert.equal(preview.response.status, 201);
    assert.equal(preview.body.eligibleCount, 1);

    await registerOptOut(contact.id);

    const confirmation = await requestConfirmation({
      listId: list.id,
      previewToken: preview.body.previewToken,
      subject: "Assunto opt-out",
      body: "Corpo opt-out",
    });
    assert.equal(confirmation.response.status, 409);
    assert.equal(confirmation.body.code, "PREVIA_DESATUALIZADA");

    const campaign = await prisma.campanha.findFirst({
      where: { previaId: preview.body.previewToken },
    });
    assert.equal(campaign, null);
  });

  test("mudança de e-mail entre prévia e confirmação invalida a revisão", async () => {
    const list = await createList("email-alterado");
    const contact = await createContact("E-mail Mutável");
    await addToList(list.id, contact.id);

    const preview = await requestPreview(list.id, {
      subject: "Assunto e-mail",
      body: "Corpo e-mail",
    });
    assert.equal(preview.response.status, 201);

    await prisma.contato.update({
      where: { id: contact.id },
      data: { email: `${BATCH}-novo-${randomUUID().slice(0, 4)}@luz.example` },
    });

    const confirmation = await requestConfirmation({
      listId: list.id,
      previewToken: preview.body.previewToken,
      subject: "Assunto e-mail",
      body: "Corpo e-mail",
    });
    assert.equal(confirmation.response.status, 409);
    assert.equal(confirmation.body.code, "PREVIA_DESATUALIZADA");
  });

  test("alteração na composição da lista invalida a revisão", async () => {
    const list = await createList("lista-alterada");
    const contact = await createContact("Composição Original");
    const extra = await createContact("Composição Adicionada");
    await addToList(list.id, contact.id);

    const preview = await requestPreview(list.id, {
      subject: "Assunto composição",
      body: "Corpo composição",
    });
    assert.equal(preview.response.status, 201);

    await addToList(list.id, extra.id);

    const confirmation = await requestConfirmation({
      listId: list.id,
      previewToken: preview.body.previewToken,
      subject: "Assunto composição",
      body: "Corpo composição",
    });
    assert.equal(confirmation.response.status, 409);
    assert.equal(confirmation.body.code, "PREVIA_DESATUALIZADA");
  });

  test("lista sem elegíveis retorna 422 na confirmação", async () => {
    const list = await createList("sem-elegiveis");
    const noEmail = await createContact("Sem E-mail 422", null);
    await addToList(list.id, noEmail.id);

    const preview = await requestPreview(list.id, {
      subject: "Assunto 422",
      body: "Corpo 422",
    });
    assert.equal(preview.response.status, 201);
    assert.equal(preview.body.total, 1);
    assert.equal(preview.body.eligibleCount, 0);
    assert.equal(preview.body.blockedCount, 1);

    const confirmation = await requestConfirmation({
      listId: list.id,
      previewToken: preview.body.previewToken,
      subject: "Assunto 422",
      body: "Corpo 422",
    });
    assert.equal(confirmation.response.status, 422);
    assert.equal(confirmation.body.code, "SEM_DESTINATARIOS_ELEGIVEIS");

    const emptyList = await createList("vazia");
    const emptyPreview = await requestPreview(emptyList.id, {
      subject: "Assunto vazia",
      body: "Corpo vazia",
    });
    assert.equal(emptyPreview.response.status, 201);
    assert.equal(emptyPreview.body.total, 0);
    assert.equal(emptyPreview.body.eligibleCount, 0);
    assert.equal(emptyPreview.body.blockedCount, 0);
  });

  test("mesma chave idempotente devolve a mesma campanha sem duplicar", async () => {
    const list = await createList("idempotencia");
    const contact = await createContact("Idempotente");
    await addToList(list.id, contact.id);

    const preview = await requestPreview(list.id, {
      subject: "Assunto idempotente",
      body: "Corpo idempotente",
    });
    assert.equal(preview.response.status, 201);

    const idempotencyKey = randomUUID();
    const payload = {
      listId: list.id,
      previewToken: preview.body.previewToken,
      subject: "Assunto idempotente",
      body: "Corpo idempotente",
    };

    const first = await requestConfirmation(
      payload,
      sessionToken,
      idempotencyKey,
    );
    assert.equal(first.response.status, 201);
    const second = await requestConfirmation(
      payload,
      sessionToken,
      idempotencyKey,
    );
    assert.equal(second.response.status, 201);
    assert.equal(second.body.campaign.id, first.body.campaign.id);

    const count = await prisma.campanha.count({
      where: { previaId: preview.body.previewToken },
    });
    assert.equal(count, 1);
  });

  test("snapshot não pode ser alterado nem excluído; status operacional pode avançar", async () => {
    const list = await createList("imutabilidade");
    const contact = await createContact("Imutável");
    await addToList(list.id, contact.id);

    const preview = await requestPreview(list.id, {
      subject: "Assunto imutável",
      body: "Corpo imutável",
    });
    const confirmation = await requestConfirmation({
      listId: list.id,
      previewToken: preview.body.previewToken,
      subject: "Assunto imutável",
      body: "Corpo imutável",
    });
    assert.equal(confirmation.response.status, 201);
    const campaign = confirmation.body.campaign;
    const recipientId = campaign.recipients[0].id;

    await assert.rejects(
      prisma.$executeRawUnsafe(
        "UPDATE campanhas SET assunto = 'Assunto adulterado' WHERE id = $1",
        campaign.id,
      ),
      /imutáveis/i,
    );
    await assert.rejects(
      prisma.$executeRawUnsafe(
        "UPDATE campanhas SET lista_id = $2 WHERE id = $1",
        campaign.id,
        randomUUID(),
      ),
      /imutáveis/i,
    );
    await assert.rejects(
      prisma.$executeRawUnsafe(
        "DELETE FROM campanhas WHERE id = $1",
        campaign.id,
      ),
      /não podem ser excluídas/i,
    );
    await assert.rejects(
      prisma.$executeRawUnsafe(
        "UPDATE campanha_destinatarios SET email_snapshot = 'outro@example.org' WHERE id = $1",
        recipientId,
      ),
      /imutáveis/i,
    );
    await assert.rejects(
      prisma.$executeRawUnsafe(
        "DELETE FROM campanha_destinatarios WHERE id = $1",
        recipientId,
      ),
      /não podem ser excluídos/i,
    );

    const updated = await prisma.$executeRawUnsafe(
      "UPDATE campanha_destinatarios SET status = 'enviado' WHERE id = $1",
      recipientId,
    );
    assert.equal(updated, 1);

    const detail = await requestCampaign(campaign.id);
    assert.equal(detail.response.status, 200);
    assert.equal(detail.body.campaign.recipients[0].status, "enviado");
  });

  test("prévia compatibiliza lista do editor e confirma snapshot congelado", async () => {
    const listId = randomUUID();
    const eligible = await createContact("A Lista Compatível");
    const noEmail = await createContact("B Lista Compatível Sem E-mail", null);

    const preview = await requestPreview(listId, {
      subject: "Assunto lista compatível",
      body: "Corpo lista compatível",
      list: {
        name: `Lista local ${BATCH}`,
        category: "Editor #80",
        description: "Lista mantida pelo localStorage até a integração definitiva.",
        compatibility: true,
      },
      contactIds: [eligible.id, noEmail.id, eligible.id, "id-invalido"],
    });

    assert.equal(preview.response.status, 201);
    assert.equal(preview.body.listId, listId);
    assert.equal(preview.body.total, 2);
    assert.equal(preview.body.eligibleCount, 1);
    assert.equal(preview.body.blockedCount, 1);

    const persistedList = await prisma.listaContato.findUnique({
      where: { id: listId },
      include: { vinculos: true },
    });
    assert.ok(persistedList);
    assert.equal(persistedList.nome, `Lista local ${BATCH}`);
    assert.equal(persistedList.categoria, "Editor #80");
    assert.deepEqual(
      persistedList.vinculos.map((link) => link.contatoId).sort(),
      [eligible.id, noEmail.id].sort(),
    );

    const confirmation = await requestConfirmation({
      listId,
      previewToken: preview.body.previewToken,
      subject: "Assunto lista compatível",
      body: "Corpo lista compatível",
    });
    assert.equal(confirmation.response.status, 201);
    const campaign = confirmation.body.campaign;
    assert.equal(campaign.recipients.length, 1);
    assert.equal(campaign.recipients[0].contactId, eligible.id);
    assert.equal(campaign.recipients[0].name, eligible.nome);
    assert.equal(campaign.recipients[0].email, eligible.email);

    const late = await createContact("C Adicionada Após Aprovação #80");
    await addToList(listId, late.id);

    const detail = await requestCampaign(campaign.id);
    assert.equal(detail.response.status, 200);
    assert.equal(detail.body.campaign.recipients.length, 1);
    assert.equal(detail.body.campaign.recipients[0].contactId, eligible.id);
    assert.equal(detail.body.campaign.recipients[0].email, eligible.email);
  });

  test("lista desconhecida sem metadados do editor continua retornando 404", async () => {
    const preview = await requestPreview(randomUUID(), {
      subject: "Assunto lista ausente",
      body: "Corpo lista ausente",
    });
    assert.equal(preview.response.status, 404);
    assert.equal(preview.body.code, "LISTA_NAO_ENCONTRADA");
  });
});
