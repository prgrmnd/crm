import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import type { Prisma } from "../src/generated/prisma/client.ts";
import { POST as previewCampaign } from "../src/app/api/lists/[id]/campaigns/preview/route.ts";
import { POST as confirmCampaignRoute } from "../src/app/api/campaigns/route.ts";
import { GET as getCampaignRoute } from "../src/app/api/campaigns/[id]/route.ts";
import { STRICT_UUID_REGEX } from "../src/lib/contact-service.ts";
import { SESSION_COOKIE } from "../src/lib/auth-service.ts";
import { getPrismaClient } from "../src/lib/prisma.ts";

const SENHA_HASH =
  "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0";
const BATCH = `issue78-${randomUUID().slice(0, 8)}`;

const EMPTY_REASON_COUNTS = {
  opt_out: 0,
  email_ausente: 0,
  email_invalido: 0,
  contato_indisponivel: 0,
  preferencia_ausente: 0,
};

function reasons(overrides: Partial<typeof EMPTY_REASON_COUNTS> = {}) {
  return { ...EMPTY_REASON_COUNTS, ...overrides };
}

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

describe(
  "Issue #78: campanhas a partir de listas e snapshot congelado",
  { skip: !process.env.DATABASE_URL_TEST },
  () => {
    let prisma: ReturnType<typeof getPrismaClient>;
    let sessionToken = "";
    let ownerId = "";
    let origemId = "";
    let etapaId = "";
    let sequence = 0;
    const createdActorIds: string[] = [];
    const createdContactIds: string[] = [];
    const createdListIds: string[] = [];
    const createdVinculoIds: string[] = [];

    before(async () => {
      prisma = getPrismaClient();
      const actor = await createSessionUser("Admin Teste Campanhas");
      sessionToken = actor.token;
      ownerId = actor.actorId;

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

    // Listas, vínculos, campanhas, prévias, destinatários, respostas e eventos
    // são append-only; a limpeza encerra vínculos/arquiva listas, faz
    // soft-delete dos contatos e preserva o histórico gerado.
    after(async () => {
      try {
        if (createdVinculoIds.length > 0) {
          await prisma.listaContatoVinculo.updateMany({
            where: { id: { in: createdVinculoIds }, removidoEm: null },
            data: { removidoEm: new Date(), removidoPorId: ownerId },
          });
        }
        if (createdListIds.length > 0) {
          await prisma.listaContato.updateMany({
            where: { id: { in: createdListIds }, situacao: "ativa" },
            data: {
              situacao: "arquivada",
              arquivadaEm: new Date(),
              arquivadaPorId: ownerId,
            },
          });
        }
        if (createdContactIds.length > 0) {
          await prisma.contato.updateMany({
            where: { id: { in: createdContactIds }, excluidoEm: null },
            data: { excluidoEm: new Date() },
          });
        }
        if (createdActorIds.length > 0) {
          await prisma.requisicaoIdempotente.deleteMany({
            where: { usuarioId: { in: createdActorIds } },
          });
          await prisma.sessao.deleteMany({
            where: { usuarioId: { in: createdActorIds } },
          });
          await prisma.usuario.updateMany({
            where: { id: { in: createdActorIds }, ativo: true },
            data: { ativo: false },
          });
        }
      } finally {
        await prisma.$disconnect();
      }
    });

    async function createSessionUser(nome: string) {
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
      createdActorIds.push(actorId);
      return { actorId, token };
    }

    async function createContact(
      label: string,
      email: string | null = `${BATCH}-${++sequence}@luz.example`,
    ) {
      const contact = await prisma.contato.create({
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
      createdContactIds.push(contact.id);
      return contact;
    }

    async function createList(label: string) {
      const list = await prisma.listaContato.create({
        data: {
          nome: `Lista ${label} ${BATCH}`,
          categoria: "Teste #78",
          criadoPorId: ownerId,
        },
      });
      createdListIds.push(list.id);
      return list;
    }

    async function addToList(listId: string, contactId: string) {
      const vinculo = await prisma.listaContatoVinculo.create({
        data: {
          listaId: listId,
          contatoId: contactId,
          adicionadoPorId: ownerId,
        },
      });
      createdVinculoIds.push(vinculo.id);
      return vinculo;
    }

    /** Arquivamento lógico conforme a DDL de listas (PB-022/#71). */
    async function archiveList(listId: string) {
      await prisma.listaContato.update({
        where: { id: listId, situacao: "ativa" },
        data: {
          situacao: "arquivada",
          arquivadaEm: new Date(),
          arquivadaPorId: ownerId,
        },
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

    /** Descadastro já vigente, mas com vigente_ate no futuro. */
    async function registerFutureOptOut(contactId: string) {
      const current = await prisma.preferenciaComunicacao.findFirstOrThrow({
        where: { contatoId: contactId, canal: "email", vigenteAte: null },
      });
      const inicio = current.vigenteDesde.getTime();
      await prisma.preferenciaComunicacao.update({
        where: { id: current.id },
        data: { vigenteAte: new Date(inicio + 1) },
      });
      await prisma.preferenciaComunicacao.create({
        data: {
          contatoId: contactId,
          canal: "email",
          situacao: "descadastrado",
          vigenteDesde: new Date(inicio + 2),
          vigenteAte: new Date(Date.now() + 60 * 60 * 1_000),
          motivo: "Descadastro com vigência futura",
          autorId: ownerId,
        },
      });
    }

    async function requestPreview(
      listId: string,
      body: Record<string, unknown>,
      token: string | null = sessionToken,
      headers: Record<string, string> = {},
    ) {
      const response = await previewCampaign(
        createRequest(
          `http://localhost/api/lists/${listId}/campaigns/preview`,
          { method: "POST", token, body, headers },
        ),
        listContext(listId),
      );
      return { response, body: await response.json() };
    }

    async function requestConfirmation(
      body: Record<string, unknown>,
      token: string | null = sessionToken,
      idempotencyKey?: string,
      headers: Record<string, string> = {},
    ) {
      const response = await confirmCampaignRoute(
        createRequest("http://localhost/api/campaigns", {
          method: "POST",
          token,
          body,
          headers: {
            ...headers,
            ...(idempotencyKey
              ? { "idempotency-key": idempotencyKey }
              : {}),
          },
        }),
      );
      return { response, body: await response.json() };
    }

    async function requestCampaign(
      campaignId: string,
      token: string | null = sessionToken,
      headers: Record<string, string> = {},
    ) {
      const response = await getCampaignRoute(
        createRequest(`http://localhost/api/campaigns/${campaignId}`, {
          token,
          headers,
        }),
        listContext(campaignId),
      );
      return { response, body: await response.json() };
    }

    /** Insere uma prévia já vencida (o trigger impede alterar expira_em). */
    async function createExpiredPreview(
      listId: string,
      subject: string,
      body: string,
    ) {
      const baseline = await requestPreview(listId, { subject, body });
      assert.equal(baseline.response.status, 201);
      const original = await prisma.campanhaPrevia.findUniqueOrThrow({
        where: { id: baseline.body.previewToken },
      });
      const expired = await prisma.campanhaPrevia.create({
        data: {
          criadoEm: new Date(Date.now() - 2 * 60 * 60 * 1000),
          listaId: listId,
          criadaPorId: ownerId,
          hashConteudo: original.hashConteudo,
          hashDestinatarios: original.hashDestinatarios,
          totalAnalisado: original.totalAnalisado,
          totalElegiveis: original.totalElegiveis,
          totalBloqueados: original.totalBloqueados,
          bloqueadosPorMotivo:
            original.bloqueadosPorMotivo as Prisma.InputJsonValue,
          expiraEm: new Date(Date.now() - 60 * 60 * 1000),
        },
      });
      return expired.id;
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

    test("prévia discrimina elegíveis, bloqueios por motivo e paginação", async () => {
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
      assert.deepEqual(
        firstPage.body.blockedByReason,
        reasons({ opt_out: 1, email_ausente: 1 }),
      );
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
      assert.deepEqual(
        secondPage.body.blockedByReason,
        reasons({ opt_out: 1, email_ausente: 1 }),
      );
      assert.equal(secondPage.body.recipients.length, 1);
      assert.equal(secondPage.body.recipients[0].name, `C Sem E-mail ${BATCH}`);
      assert.equal(secondPage.body.recipients[0].reason, "email_ausente");
    });

    test("descadastrado com vigente_ate futuro permanece vigente na prévia", async () => {
      const list = await createList("vigencia-futura");
      const contact = await createContact("Opt-out Vigente Futuramente");
      await addToList(list.id, contact.id);
      await registerFutureOptOut(contact.id);

      const preview = await requestPreview(list.id, {
        subject: "Assunto vigência futura",
        body: "Corpo vigência futura",
      });
      assert.equal(preview.response.status, 201);
      assert.equal(preview.body.total, 1);
      assert.equal(preview.body.eligibleCount, 0);
      assert.equal(preview.body.blockedCount, 1);
      assert.deepEqual(
        preview.body.blockedByReason,
        reasons({ opt_out: 1 }),
      );
      assert.equal(preview.body.recipients[0].reason, "opt_out");
    });

    test("lista arquivada recusa prévia e confirmação (inclusive arquivada após a prévia)", async () => {
      const archivedList = await createList("arquivada");
      const archivedContact = await createContact("Arquivada Antes");
      await addToList(archivedList.id, archivedContact.id);
      await archiveList(archivedList.id);

      const refusedPreview = await requestPreview(archivedList.id, {
        subject: "Assunto lista arquivada",
        body: "Corpo lista arquivada",
      });
      assert.equal(refusedPreview.response.status, 409);
      assert.equal(refusedPreview.body.code, "LISTA_ARQUIVADA");

      const previewCount = await prisma.campanhaPrevia.count({
        where: { listaId: archivedList.id },
      });
      assert.equal(previewCount, 0);

      const list = await createList("arquivada-apos-previa");
      const contact = await createContact("Arquivada Depois");
      await addToList(list.id, contact.id);

      const preview = await requestPreview(list.id, {
        subject: "Assunto arquivado depois",
        body: "Corpo arquivado depois",
      });
      assert.equal(preview.response.status, 201);
      assert.equal(preview.body.eligibleCount, 1);

      await archiveList(list.id);

      const confirmation = await requestConfirmation({
        listId: list.id,
        previewToken: preview.body.previewToken,
        subject: "Assunto arquivado depois",
        body: "Corpo arquivado depois",
      });
      assert.equal(confirmation.response.status, 409);
      assert.equal(confirmation.body.code, "LISTA_ARQUIVADA");

      const campaign = await prisma.campanha.findFirst({
        where: { previaId: preview.body.previewToken },
      });
      assert.equal(campaign, null);
    });

    test("contato com excluidoEm preenchido é bloqueado como contato_indisponivel", async () => {
      const list = await createList("contato-excluido");
      const contact = await createContact("Excluído");
      await addToList(list.id, contact.id);
      await prisma.contato.update({
        where: { id: contact.id, excluidoEm: null },
        data: { excluidoEm: new Date() },
      });

      const preview = await requestPreview(list.id, {
        subject: "Assunto contato excluído",
        body: "Corpo contato excluído",
      });
      assert.equal(preview.response.status, 201);
      assert.equal(preview.body.total, 1);
      assert.equal(preview.body.eligibleCount, 0);
      assert.equal(preview.body.blockedCount, 1);
      assert.deepEqual(
        preview.body.blockedByReason,
        reasons({ contato_indisponivel: 1 }),
      );
      assert.equal(preview.body.recipients[0].status, "bloqueado");
      assert.equal(
        preview.body.recipients[0].reason,
        "contato_indisponivel",
      );

      const confirmation = await requestConfirmation({
        listId: list.id,
        previewToken: preview.body.previewToken,
        subject: "Assunto contato excluído",
        body: "Corpo contato excluído",
      });
      assert.equal(confirmation.response.status, 422);
      assert.equal(confirmation.body.code, "SEM_DESTINATARIOS_ELEGIVEIS");
    });

    test("x-correlation-id é validado e propagado na prévia, confirmação e consulta", async () => {
      const list = await createList("correlacao");
      const contact = await createContact("Correlacionado");
      await addToList(list.id, contact.id);
      const correlationId = randomUUID();
      const payload = {
        listId: list.id,
        subject: "Assunto correlacionado",
        body: "Corpo correlacionado",
      };

      const preview = await requestPreview(
        list.id,
        { subject: payload.subject, body: payload.body },
        sessionToken,
        { "x-correlation-id": correlationId },
      );
      assert.equal(preview.response.status, 201);
      assert.equal(
        preview.response.headers.get("x-correlation-id"),
        correlationId,
      );
      assert.equal(preview.body.correlationId, correlationId);

      const confirmation = await requestConfirmation(
        { ...payload, previewToken: preview.body.previewToken },
        sessionToken,
        undefined,
        { "x-correlation-id": correlationId },
      );
      assert.equal(confirmation.response.status, 201);
      assert.equal(
        confirmation.response.headers.get("x-correlation-id"),
        correlationId,
      );
      assert.equal(confirmation.body.correlationId, correlationId);

      const detail = await requestCampaign(
        confirmation.body.campaign.id,
        sessionToken,
        { "x-correlation-id": correlationId },
      );
      assert.equal(detail.response.status, 200);
      assert.equal(
        detail.response.headers.get("x-correlation-id"),
        correlationId,
      );
      assert.equal(detail.body.correlationId, correlationId);

      const invalid = await requestPreview(
        list.id,
        { subject: payload.subject, body: payload.body },
        sessionToken,
        { "x-correlation-id": "correlacao-invalida" },
      );
      const generated = invalid.response.headers.get("x-correlation-id");
      assert.ok(generated);
      assert.match(generated, STRICT_UUID_REGEX);
      assert.equal(invalid.body.correlationId, generated);
    });

    test("confirmação congela conteúdo, totais e resumo por motivo", async () => {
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
      assert.deepEqual(
        campaign.blockedByReason,
        reasons({ opt_out: 1, email_ausente: 1 }),
      );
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
      await prisma.listaContatoVinculo.updateMany({
        where: {
          listaId: list.id,
          contatoId: eligible.id,
          removidoEm: null,
        },
        data: { removidoEm: new Date(), removidoPorId: ownerId },
      });

      const detail = await requestCampaign(campaign.id);
      assert.equal(detail.response.status, 200);
      assert.equal(detail.body.campaign.recipients.length, 1);
      assert.equal(detail.body.campaign.recipients[0].contactId, eligible.id);
      assert.equal(detail.body.campaign.recipients[0].email, eligible.email);
      assert.equal(detail.body.campaign.totalAnalyzed, 3);
      assert.equal(detail.body.campaign.eligibleCount, 1);
      assert.deepEqual(
        detail.body.campaign.blockedByReason,
        reasons({ opt_out: 1, email_ausente: 1 }),
      );

      const repeated = await requestConfirmation({
        listId: list.id,
        previewToken: preview.body.previewToken,
        subject: "Assunto congelado",
        body: "Corpo congelado",
      });
      assert.equal(repeated.response.status, 409);
      assert.equal(repeated.body.code, "PREVIA_CONSUMIDA");
    });

    test("alteração de assunto ou corpo entre prévia e confirmação retorna 409", async () => {
      const list = await createList("conteudo-alterado");
      const contact = await createContact("Conteúdo Alterado");
      await addToList(list.id, contact.id);

      const preview = await requestPreview(list.id, {
        subject: "Assunto original",
        body: "Corpo original",
      });
      assert.equal(preview.response.status, 201);

      const confirmation = await requestConfirmation({
        listId: list.id,
        previewToken: preview.body.previewToken,
        subject: "Assunto modificado",
        body: "Corpo original",
      });
      assert.equal(confirmation.response.status, 409);
      assert.equal(confirmation.body.code, "PREVIA_DESATUALIZADA");

      const bodyChange = await requestConfirmation({
        listId: list.id,
        previewToken: preview.body.previewToken,
        subject: "Assunto original",
        body: "Corpo modificado",
      });
      assert.equal(bodyChange.response.status, 409);
      assert.equal(bodyChange.body.code, "PREVIA_DESATUALIZADA");

      const count = await prisma.campanha.count({
        where: { previaId: preview.body.previewToken },
      });
      assert.equal(count, 0);
    });

    test("prévia expirada retorna 409 PREVIA_EXPIRADA", async () => {
      const list = await createList("expirada");
      const contact = await createContact("Prévia Expirada");
      await addToList(list.id, contact.id);
      const previewToken = await createExpiredPreview(
        list.id,
        "Assunto expirado",
        "Corpo expirado",
      );

      const confirmation = await requestConfirmation({
        listId: list.id,
        previewToken,
        subject: "Assunto expirado",
        body: "Corpo expirado",
      });
      assert.equal(confirmation.response.status, 409);
      assert.equal(confirmation.body.code, "PREVIA_EXPIRADA");

      const count = await prisma.campanha.count({
        where: { previaId: previewToken },
      });
      assert.equal(count, 0);
    });

    test("prévia de outro usuário retorna 403 PREVIA_DE_OUTRO_USUARIO", async () => {
      const list = await createList("outro-usuario");
      const contact = await createContact("Prévia Alheia");
      await addToList(list.id, contact.id);
      const other = await createSessionUser("Outro Usuário Campanhas");

      const preview = await requestPreview(list.id, {
        subject: "Assunto alheio",
        body: "Corpo alheio",
      });
      assert.equal(preview.response.status, 201);

      const confirmation = await requestConfirmation(
        {
          listId: list.id,
          previewToken: preview.body.previewToken,
          subject: "Assunto alheio",
          body: "Corpo alheio",
        },
        other.token,
      );
      assert.equal(confirmation.response.status, 403);
      assert.equal(confirmation.body.code, "PREVIA_DE_OUTRO_USUARIO");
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
      assert.deepEqual(
        preview.body.blockedByReason,
        reasons({ email_ausente: 1 }),
      );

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
      assert.deepEqual(emptyPreview.body.blockedByReason, reasons());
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

    test("confirmações simultâneas da mesma prévia geram apenas uma campanha", async () => {
      const list = await createList("concorrencia");
      const contact = await createContact("Concorrência");
      await addToList(list.id, contact.id);

      const preview = await requestPreview(list.id, {
        subject: "Assunto concorrente",
        body: "Corpo concorrente",
      });
      assert.equal(preview.response.status, 201);

      const payload = {
        listId: list.id,
        previewToken: preview.body.previewToken,
        subject: "Assunto concorrente",
        body: "Corpo concorrente",
      };
      const [first, second] = await Promise.all([
        requestConfirmation(payload),
        requestConfirmation(payload),
      ]);

      assert.deepEqual(
        [first.response.status, second.response.status].sort(),
        [201, 409],
      );
      const winner = first.response.status === 201 ? first : second;
      const loser = first.response.status === 201 ? second : first;
      assert.equal(loser.body.code, "PREVIA_CONSUMIDA");

      const count = await prisma.campanha.count({
        where: { previaId: preview.body.previewToken },
      });
      assert.equal(count, 1);
      assert.ok(winner.body.campaign.id);
    });

    test("GET de campanha inexistente retorna 404 com correlation id", async () => {
      const correlationId = randomUUID();
      const detail = await requestCampaign(randomUUID(), sessionToken, {
        "x-correlation-id": correlationId,
      });
      assert.equal(detail.response.status, 404);
      assert.equal(
        detail.response.headers.get("x-correlation-id"),
        correlationId,
      );
      assert.equal(detail.body.correlationId, correlationId);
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
          "UPDATE campanhas SET bloqueados_por_motivo = '{}'::jsonb WHERE id = $1",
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
  },
);
