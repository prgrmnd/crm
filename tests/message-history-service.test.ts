import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ALLOWED_OPERATIONAL_ORIGINS,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  MessageHistoryError,
  buildOperationalHistoryBaseWhere,
  getMessageHistoryDetail,
  isExcludedPasswordRecoveryMessage,
  listMessageHistory,
  normalizeMessageHistoryQuery,
} from "../src/lib/message-history-service.ts";

describe("Issue #84 [PB-032]: Serviço de Histórico Consolidado de Mensagens", () => {
  it("normalizeMessageHistoryQuery aplica padrões e limita pageSize", () => {
    const query = normalizeMessageHistoryQuery({
      page: "2",
      pageSize: "500",
      q: "  recibo  ",
      origin: "campanha",
      channel: "email",
      status: "entregue",
      period: "2026-12",
    });

    assert.equal(query.page, 2);
    assert.equal(query.pageSize, MAX_PAGE_SIZE);
    assert.equal(query.q, "recibo");
    assert.equal(query.origin, "campanha");
    assert.equal(query.channel, "email");
    assert.equal(query.status, "entregue");
    assert.equal(query.startAt?.toISOString(), "2026-12-01T00:00:00.000Z");
    assert.equal(query.endAt?.toISOString(), "2026-12-31T23:59:59.999Z");

    const defaults = normalizeMessageHistoryQuery({});
    assert.equal(defaults.page, 1);
    assert.equal(defaults.pageSize, DEFAULT_PAGE_SIZE);
    assert.equal(defaults.origin, null);
  });

  it("normalizeMessageHistoryQuery rejeita origin=transacional e filtros inválidos", () => {
    assert.throws(
      () => normalizeMessageHistoryQuery({ origin: "transacional" }),
      (err: unknown) =>
        err instanceof MessageHistoryError &&
        err.status === 400 &&
        err.code === "INVALID_ORIGIN_FILTER",
    );

    assert.throws(
      () => normalizeMessageHistoryQuery({ origin: "desconhecida" }),
      (err: unknown) =>
        err instanceof MessageHistoryError &&
        err.status === 400 &&
        err.code === "INVALID_ORIGIN_FILTER",
    );

    assert.throws(
      () => normalizeMessageHistoryQuery({ channel: "sms" }),
      (err: unknown) =>
        err instanceof MessageHistoryError &&
        err.code === "INVALID_CHANNEL_FILTER",
    );

    assert.throws(
      () => normalizeMessageHistoryQuery({ status: "cancelado" }),
      (err: unknown) =>
        err instanceof MessageHistoryError &&
        err.code === "INVALID_STATUS_FILTER",
    );

    assert.throws(
      () =>
        normalizeMessageHistoryQuery({
          dateFrom: "2026-12-10",
          dateTo: "2026-12-01",
        }),
      (err: unknown) =>
        err instanceof MessageHistoryError && err.code === "INVALID_DATE_RANGE",
    );

    assert.throws(
      () => normalizeMessageHistoryQuery({ page: "0" }),
      (err: unknown) =>
        err instanceof MessageHistoryError && err.code === "INVALID_PAGINATION",
    );
  });

  it("buildOperationalHistoryBaseWhere impõe allowlist e exclui transacional", () => {
    const where = buildOperationalHistoryBaseWhere();
    const andClauses = where.AND as Array<Record<string, unknown>>;

    assert.ok(Array.isArray(andClauses));
    assert.deepEqual(andClauses[0], {
      origemTipo: { in: [...ALLOWED_OPERATIONAL_ORIGINS] },
    });
    assert.deepEqual(andClauses[1], { NOT: { origemTipo: "transacional" } });
  });

  it("isExcludedPasswordRecoveryMessage bloqueia PB-002 por defesa em profundidade", () => {
    assert.equal(
      isExcludedPasswordRecoveryMessage({ origemTipo: "transacional" }),
      true,
    );
    assert.equal(
      isExcludedPasswordRecoveryMessage({
        origemTipo: "manual",
        chaveIdempotencia: "pb-002:usuario-123",
      }),
      true,
    );
    assert.equal(
      isExcludedPasswordRecoveryMessage({
        origemTipo: "automacao",
        eventoDominio: { tipo: "auth.recuperacao_solicitada" },
      }),
      true,
    );
    assert.equal(
      isExcludedPasswordRecoveryMessage({
        origemTipo: "manual",
        assunto: "Recuperação de senha da sua conta",
      }),
      true,
    );

    assert.equal(
      isExcludedPasswordRecoveryMessage({
        origemTipo: "campanha",
        assunto: "Campanha de Natal",
        chaveIdempotencia: "campanha-1:contato-1",
      }),
      false,
    );
    assert.equal(
      isExcludedPasswordRecoveryMessage({
        origemTipo: "recibo",
        assunto: "Seu recibo LUZ-00001",
      }),
      false,
    );
  });

  it("listMessageHistory consolida totalizadores, paginação e filtra registros sensíveis", async () => {
    const now = new Date("2026-12-17T12:00:00.000Z");
    const mockDb = {
      instituicao: {
        findFirst: async () => ({
          nome: "Luz da Esperança",
          nomeRemetente: "Equipe Luz",
          emailRemetente: "contato@luz.org.br",
        }),
      },
      envio: {
        groupBy: async () => [
          { estado: "entregue", _count: { _all: 1 } },
          { estado: "falha", _count: { _all: 1 } },
        ],
        findMany: async () => [
          {
            id: "11111111-1111-4111-8111-111111111111",
            criadoEm: now,
            origemTipo: "recibo",
            canal: "email",
            contatoId: "c1",
            campanhaId: null,
            reciboId: "r1",
            assunto: "Recibo de doação",
            emailDestino: "maria@exemplo.com",
            nomeDestino: "Maria",
            estado: "entregue",
            provedor: "smtp",
            mensagemProvedorId: "msg-1",
            chaveIdempotencia: "recibo-r1",
            motivoBloqueio: null,
            motivoFalha: null,
            codigoErroProvedor: null,
            totalTentativas: 1,
            aceitoEm: now,
            entregueEm: now,
            bloqueadoEm: null,
            falhouEm: null,
            ultimaTentativaEm: now,
            contato: { id: "c1", nome: "Maria" },
            campanha: null,
            versao: null,
            ocorrencia: null,
            recibo: {
              id: "r1",
              codigo: "LUZ-00001",
              instituicao: {
                nome: "Luz da Esperança",
                nomeRemetente: "Financeiro Luz",
                emailRemetente: "recibos@luz.org.br",
              },
            },
            eventoDominio: null,
            solicitadoPor: { id: "u1", nome: "Ana" },
          },
          {
            id: "22222222-2222-4222-8222-222222222222",
            criadoEm: now,
            origemTipo: "transacional",
            canal: "email",
            contatoId: null,
            campanhaId: null,
            reciboId: null,
            assunto: "Redefinição de senha",
            emailDestino: "admin@luz.org.br",
            nomeDestino: "Admin",
            estado: "falha",
            provedor: "smtp",
            mensagemProvedorId: null,
            chaveIdempotencia: "password-reset:1",
            motivoBloqueio: null,
            motivoFalha: "timeout",
            codigoErroProvedor: null,
            totalTentativas: 1,
            aceitoEm: null,
            entregueEm: null,
            bloqueadoEm: null,
            falhouEm: now,
            ultimaTentativaEm: now,
            contato: null,
            campanha: null,
            versao: null,
            ocorrencia: null,
            recibo: null,
            eventoDominio: null,
            solicitadoPor: null,
          },
        ],
      },
    };

    const result = await listMessageHistory(mockDb as never, {
      page: 5,
      pageSize: 10,
    });

    assert.equal(result.totals.total, 2);
    assert.equal(result.totals.entregue, 1);
    assert.equal(result.totals.falha, 1);
    assert.equal(result.pagination.page, 1);
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].originLabel, "Recibo");
    assert.equal(result.items[0].originDetail, "Recibo LUZ-00001");
    assert.equal(result.items[0].senderEmail, "recibos@luz.org.br");
  });

  it("getMessageHistoryDetail valida UUID, oculta PB-002 e sanitiza erros", async () => {
    await assert.rejects(
      () => getMessageHistoryDetail({} as never, "nao-e-uuid"),
      (err: unknown) =>
        err instanceof MessageHistoryError &&
        err.status === 400 &&
        err.code === "INVALID_MESSAGE_ID",
    );

    const now = new Date("2026-12-17T12:00:00.000Z");
    const mockDb = {
      instituicao: { findFirst: async () => null },
      envio: {
        findFirst: async () => ({
          id: "33333333-3333-4333-8333-333333333333",
          criadoEm: now,
          origemTipo: "campanha",
          canal: "email",
          contatoId: null,
          campanhaId: "camp-1",
          reciboId: null,
          assunto: "Boas-vindas",
          emailDestino: "joao@exemplo.com",
          nomeDestino: "João",
          estado: "falha",
          provedor: "smtp",
          mensagemProvedorId: "msg-9",
          chaveIdempotencia: "camp-1:joao",
          motivoBloqueio: null,
          motivoFalha: "Falha SMTP",
          codigoErroProvedor: "550",
          totalTentativas: 1,
          aceitoEm: null,
          entregueEm: null,
          bloqueadoEm: null,
          falhouEm: now,
          ultimaTentativaEm: now,
          contato: null,
          campanha: { id: "camp-1", tipo: "pontual", assunto: "Boas-vindas" },
          versao: { numeroVersao: 1 },
          ocorrencia: { competenciaLocal: "2026-12" },
          recibo: null,
          eventoDominio: null,
          solicitadoPor: null,
          tentativas: [
            {
              id: "t1",
              numeroTentativa: 1,
              criadoEm: now,
              resultado: "falha",
              provedor: "smtp",
              mensagemProvedorId: null,
              codigoErro: "AUTH",
              detalhe: "Authorization token rejected",
              duracaoMs: 120,
              proximaTentativaEm: null,
            },
          ],
          webhooks: [
            {
              id: "w1",
              criadoEm: now,
              ocorridoEm: now,
              processadoEm: now,
              provedor: "smtp",
              tipoEvento: "bounce",
              estadoMapeado: "falha",
              situacaoProcessamento: "aplicado",
              erroProcessamento: "cookie inválido",
            },
          ],
        }),
      },
    };

    const detail = await getMessageHistoryDetail(
      mockDb as never,
      "33333333-3333-4333-8333-333333333333",
    );
    assert.equal(detail.originDetail, "Boas-vindas · v1 · 2026-12");
    assert.equal(detail.attempts[0].detail, "Detalhe omitido por segurança.");
    assert.equal(
      detail.webhooks[0].processingError,
      "Detalhe omitido por segurança.",
    );

    const excludedDb = {
      instituicao: { findFirst: async () => null },
      envio: { findFirst: async () => null },
    };
    await assert.rejects(
      () =>
        getMessageHistoryDetail(
          excludedDb as never,
          "44444444-4444-4444-8444-444444444444",
        ),
      (err: unknown) =>
        err instanceof MessageHistoryError &&
        err.status === 404 &&
        err.code === "MESSAGE_NOT_FOUND",
    );
  });
  it("parsePositiveInt rejeita strings parcialmente numéricas ou decimais", () => {
    for (const invalid of ["1abc", "10.5", "0", "-2", "abc", "1e2"]) {
      assert.throws(
        () => normalizeMessageHistoryQuery({ page: invalid }),
        (err: unknown) =>
          err instanceof MessageHistoryError &&
          err.status === 400 &&
          err.code === "INVALID_PAGINATION",
      );
      assert.throws(
        () => normalizeMessageHistoryQuery({ pageSize: invalid }),
        (err: unknown) =>
          err instanceof MessageHistoryError &&
          err.status === 400 &&
          err.code === "INVALID_PAGINATION",
      );
    }
  });

  it("sanitiza failureReason e blockReason em listMessageHistory e getMessageHistoryDetail", async () => {
    const now = new Date("2026-12-17T12:00:00.000Z");
    const sampleRow = {
      id: "11111111-1111-4111-8111-111111111111",
      origemTipo: "campanha",
      canal: "email",
      estado: "falha",
      assunto: "Campanha de Teste",
      nomeDestino: "Doador Teste",
      emailDestino: "doador@exemplo.com",
      totalTentativas: 1,
      provedor: "smtp",
      motivoBloqueio: "Opt-out token=segredo123",
      motivoFalha:
        "SMTP error Authorization: Bearer abc.def.ghi password=minhasenha",
      codigoErroProvedor: "535",
      campanhaId: null,
      reciboId: null,
      recibo: null,
      contato: null,
      criadoEm: now,
      aceitoEm: null,
      entregueEm: null,
      bloqueadoEm: null,
      falhouEm: now,
      ultimaTentativaEm: now,
      chaveIdempotencia: null,
      eventoDominioId: null,
      tentativas: [],
      webhooks: [],
    };

    const mockPrisma = {
      envio: {
        findMany: async () => [sampleRow],
        count: async () => 1,
        groupBy: async () => [{ estado: "falha", _count: { _all: 1 } }],
        findFirst: async () => sampleRow,
      },
      instituicao: {
        findFirst: async () => null,
      },
    } as any;

    const listResult = await listMessageHistory(mockPrisma, {});
    assert.equal(listResult.items.length, 1);
    assert.doesNotMatch(
      listResult.items[0].failureReason ?? "",
      /abc\.def\.ghi|minhasenha/i,
    );
    assert.doesNotMatch(listResult.items[0].blockReason ?? "", /segredo123/i);

    const detailResult = await getMessageHistoryDetail(
      mockPrisma,
      sampleRow.id,
    );
    assert.ok(detailResult);
    assert.doesNotMatch(
      detailResult.failureReason ?? "",
      /abc\.def\.ghi|minhasenha/i,
    );
    assert.doesNotMatch(detailResult.blockReason ?? "", /segredo123/i);
  });
});
