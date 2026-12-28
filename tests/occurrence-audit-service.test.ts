import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server.js";
import { GET as getOccurrenceRecipients } from "../src/app/api/messages/occurrences/[id]/recipients/route.ts";
import {
  OccurrenceAuditError,
  getOccurrenceRecipientsAudit,
  normalizeOccurrenceAuditQuery,
  resolveFormalRecipientJustification,
} from "../src/lib/occurrence-audit-service.ts";

const OCC_ID = "11111111-1111-4111-8111-111111111111";

describe("Issue #85 [PB-033]: Serviço de auditoria da ocorrência por destinatário", () => {
  it("normaliza filtros e rejeita paginação ou estados inválidos", () => {
    const defaults = normalizeOccurrenceAuditQuery({});
    assert.deepEqual(defaults, {
      page: 1,
      pageSize: 20,
      status: null,
      q: "",
    });

    const normalized = normalizeOccurrenceAuditQuery({
      page: "2",
      pageSize: "500",
      status: "BLOQUEADO",
      q: "  maria@exemplo.org  ",
    });
    assert.deepEqual(normalized, {
      page: 2,
      pageSize: 100,
      status: "bloqueado",
      q: "maria@exemplo.org",
    });

    assert.equal(
      normalizeOccurrenceAuditQuery({ status: "todos" }).status,
      null,
    );

    for (const invalidPage of ["0", "-1", "1abc", "1.5"]) {
      assert.throws(
        () => normalizeOccurrenceAuditQuery({ page: invalidPage }),
        (err: unknown) =>
          err instanceof OccurrenceAuditError &&
          err.status === 400 &&
          err.code === "INVALID_PAGINATION",
      );
    }

    assert.throws(
      () => normalizeOccurrenceAuditQuery({ status: "invalido" }),
      (err: unknown) =>
        err instanceof OccurrenceAuditError &&
        err.status === 400 &&
        err.code === "INVALID_STATUS_FILTER",
    );
  });

  it("gera justificativa formal para bloqueios e falhas e sanitiza segredos", () => {
    const optOut = resolveFormalRecipientJustification({
      status: "bloqueado",
      motivoBloqueio: "opt_out",
      motivoFalha: null,
      codigoErroProvedor: null,
    });
    assert.equal(optOut.justificationType, "bloqueio");
    assert.equal(optOut.justificationCode, "opt_out");
    assert.match(optOut.formalJustification ?? "", /Opt-out vigente/i);

    const invalidEmail = resolveFormalRecipientJustification({
      status: "bloqueado",
      motivoBloqueio: "email_invalido",
      motivoFalha: null,
      codigoErroProvedor: null,
    });
    assert.match(invalidEmail.formalJustification ?? "", /E-mail inválido/i);

    const failure = resolveFormalRecipientJustification({
      status: "falha",
      motivoBloqueio: null,
      motivoFalha: "550 5.1.1 Mailbox unavailable",
      codigoErroProvedor: "SMTP_550",
    });
    assert.equal(failure.justificationType, "falha");
    assert.equal(failure.justificationCode, "SMTP_550");
    assert.equal(
      failure.formalJustification,
      "550 5.1.1 Mailbox unavailable (código SMTP_550)",
    );

    const secretSamples = [
      {
        label: "Authorization Bearer",
        value: "Falha Authorization: Bearer secret_token_123",
        leaked: /secret_token_123/i,
      },
      {
        label: "Bearer sem Authorization",
        value: "HTTP 401: Bearer xyz987654321",
        leaked: /xyz987654321/i,
      },
      {
        label: "api_key",
        value: "Rejeitado: api_key=chave_secreta_abc",
        leaked: /chave_secreta_abc/i,
      },
      {
        label: "x-api-key",
        value: "Header x-api-key inválido: k998877",
        leaked: /k998877/i,
      },
      {
        label: "private_key",
        value: "Erro TLS private_key=MIIEvQIBADAN",
        leaked: /MIIEvQIBADAN/i,
      },
      {
        label: "jwt",
        value:
          "Falha ao validar jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.assinatura123",
        leaked: /assinatura123|eyJhbGci/i,
      },
      {
        label: "prefixo re_",
        value: "Provedor rejeitou credencial re_live_987654321",
        leaked: /re_live_987654321/i,
      },
      {
        label: "prefixo SG.",
        value: "SendGrid erro na chave SG.abc12345.xyz98765",
        leaked: /SG\.abc12345/i,
      },
      {
        label: "prefixo sk_",
        value: "Chave inválida sk_live_segredo456",
        leaked: /sk_live_segredo456/i,
      },
      {
        label: "URL com credenciais",
        value: "Falha ao conectar em smtps://mailer:superpass99@smtp.luz.org:465",
        leaked: /superpass99|mailer:superpass99/i,
      },
    ];

    for (const sample of secretSamples) {
      const result = resolveFormalRecipientJustification({
        status: "falha",
        motivoBloqueio: null,
        motivoFalha: sample.value,
        codigoErroProvedor: "PROVIDER_ERR",
      });
      assert.match(
        result.formalJustification ?? "",
        /Detalhe omitido por segurança\./,
        `Deveria redigir padrão sensível: ${sample.label}`,
      );
      assert.doesNotMatch(
        result.formalJustification ?? "",
        sample.leaked,
        `Não deveria vazar segredo (${sample.label})`,
      );
      assert.equal(
        result.failureReason,
        "Detalhe omitido por segurança.",
        `failureReason deveria estar redigido (${sample.label})`,
      );
    }

    const delivered = resolveFormalRecipientJustification({
      status: "entregue",
      motivoBloqueio: null,
      motivoFalha: null,
      codigoErroProvedor: null,
    });
    assert.equal(delivered.justificationType, null);
    assert.equal(delivered.formalJustification, null);
  });

  it("impede oráculo de busca via q sobre campos sensíveis redigidos", async () => {
    const now = new Date("2026-12-21T15:00:00.000Z");
    const dbRows = [
      {
        id: "77777777-7777-4777-8777-777777777777",
        criadoEm: now,
        origemTipo: "campanha",
        assunto: "Campanha de Natal",
        chaveIdempotencia: "camp-natal-sec-1",
        contatoId: null,
        campanhaDestinatarioId: null,
        emailDestino: "fabio@exemplo.org",
        nomeDestino: "Fabio Provedor",
        estado: "falha",
        provedor: "resend",
        mensagemProvedorId: null,
        motivoBloqueio: null,
        motivoFalha:
          "Falha no provedor com chave re_live_segredo999 em smtps://user:superpass@smtp.luz.org:465",
        codigoErroProvedor: "PROVIDER_500",
        totalTentativas: 1,
        aceitoEm: null,
        entregueEm: null,
        bloqueadoEm: null,
        falhouEm: now,
        ultimaTentativaEm: now,
        contato: null,
        eventoDominio: null,
      },
      {
        id: "88888888-8888-4888-8888-888888888888",
        criadoEm: now,
        origemTipo: "campanha",
        assunto: "Campanha de Natal",
        chaveIdempotencia: "camp-natal-ok-2",
        contatoId: null,
        campanhaDestinatarioId: null,
        emailDestino: "clara@exemplo.org",
        nomeDestino: "Clara Caixa Cheia",
        estado: "falha",
        provedor: "resend",
        mensagemProvedorId: null,
        motivoBloqueio: null,
        motivoFalha: "550 5.1.1 Mailbox unavailable",
        codigoErroProvedor: "SMTP_550",
        totalTentativas: 2,
        aceitoEm: null,
        entregueEm: null,
        bloqueadoEm: null,
        falhouEm: now,
        ultimaTentativaEm: now,
        contato: null,
        eventoDominio: null,
      },
    ];

    const fakeDb: any = {
      campanhaOcorrencia: {
        findUnique: async () => ({
          id: OCC_ID,
          campanhaId: "22222222-2222-4222-8222-222222222222",
          versaoId: "33333333-3333-4333-8333-333333333333",
          agendaId: "44444444-4444-4444-8444-444444444444",
          competenciaLocal: "2026-12-21 12:00",
          agendadaPara: now,
          executadaEm: now,
          status: "executada",
          ignoradaMotivo: null,
          tentativas: 1,
          campanha: {
            id: "22222222-2222-4222-8222-222222222222",
            assunto: "Campanha de Natal",
            tipo: "unica",
          },
          versao: {
            id: "33333333-3333-4333-8333-333333333333",
            numeroVersao: 1,
            assunto: "Campanha de Natal",
          },
          agenda: {
            id: "44444444-4444-4444-8444-444444444444",
            tipoAgenda: "unico",
            fusoHorario: "America/Sao_Paulo",
          },
        }),
      },
      envio: {
        groupBy: async () => {
          throw new Error("groupBy não deve ser usado como oráculo quando q está presente");
        },
        findMany: async () => dbRows,
      },
    };

    // Buscas por segredos redigidos NÃO devem retornar registros nem contabilizar totais
    for (const secretProbe of ["re_live_segredo999", "superpass", "smtps://"]) {
      const probed = await getOccurrenceRecipientsAudit(fakeDb, OCC_ID, {
        q: secretProbe,
      });
      assert.equal(probed.items.length, 0, `Oráculo bloqueado para q=${secretProbe}`);
      assert.equal(probed.totals.total, 0);
      assert.equal(probed.totals.falha, 0);
      assert.equal(probed.pagination.total, 0);
    }

    // Busca pelo e-mail/código não sensível encontra o registro, mantendo a falha redigida
    const byEmail = await getOccurrenceRecipientsAudit(fakeDb, OCC_ID, {
      q: "fabio@exemplo.org",
    });
    assert.equal(byEmail.items.length, 1);
    assert.equal(byEmail.totals.total, 1);
    assert.equal(byEmail.items[0].failureReason, "Detalhe omitido por segurança.");
    assert.doesNotMatch(
      byEmail.items[0].formalJustification ?? "",
      /re_live_segredo999|superpass/,
    );

    // Busca em motivo de falha não sensível continua funcionando
    const byPublicError = await getOccurrenceRecipientsAudit(fakeDb, OCC_ID, {
      q: "Mailbox unavailable",
    });
    assert.equal(byPublicError.items.length, 1);
    assert.equal(byPublicError.items[0].recipientEmail, "clara@exemplo.org");
  });

  it("retorna 400 para UUID inválido e 404 para ocorrência inexistente", async () => {
    const fakeDb: any = {
      campanhaOcorrencia: {
        findUnique: async () => null,
      },
    };

    await assert.rejects(
      () => getOccurrenceRecipientsAudit(fakeDb, "nao-eh-uuid"),
      (err: unknown) =>
        err instanceof OccurrenceAuditError &&
        err.status === 400 &&
        err.code === "INVALID_OCCURRENCE_ID",
    );

    await assert.rejects(
      () => getOccurrenceRecipientsAudit(fakeDb, OCC_ID),
      (err: unknown) =>
        err instanceof OccurrenceAuditError &&
        err.status === 404 &&
        err.code === "OCCURRENCE_NOT_FOUND",
    );
  });

  it("consolida totalizadores por estado, filtra destinatários e omite mensagens PB-002", async () => {
    let capturedFindManyWhere: any = null;
    const now = new Date("2026-12-21T15:00:00.000Z");

    const fakeDb: any = {
      campanhaOcorrencia: {
        findUnique: async () => ({
          id: OCC_ID,
          campanhaId: "22222222-2222-4222-8222-222222222222",
          versaoId: "33333333-3333-4333-8333-333333333333",
          agendaId: "44444444-4444-4444-8444-444444444444",
          competenciaLocal: "2026-12-21",
          agendadaPara: now,
          executadaEm: now,
          status: "executada",
          ignoradaMotivo: null,
          tentativas: 1,
          campanha: {
            id: "22222222-2222-4222-8222-222222222222",
            assunto: "Campanha de Natal",
            tipo: "unica",
          },
          versao: {
            id: "33333333-3333-4333-8333-333333333333",
            numeroVersao: 1,
            assunto: "Campanha de Natal",
          },
          agenda: {
            id: "44444444-4444-4444-8444-444444444444",
            tipoAgenda: "unico",
            fusoHorario: "America/Sao_Paulo",
          },
        }),
      },
      envio: {
        groupBy: async () => [
          { estado: "entregue", _count: { _all: 2 } },
          { estado: "bloqueado", _count: { _all: 1 } },
          { estado: "falha", _count: { _all: 1 } },
        ],
        findMany: async (args: any) => {
          capturedFindManyWhere = args.where;
          return [
            {
              id: "55555555-5555-4555-8555-555555555555",
              criadoEm: now,
              origemTipo: "campanha",
              assunto: "Campanha de Natal",
              chaveIdempotencia: "camp-natal-1",
              contatoId: null,
              campanhaDestinatarioId: null,
              emailDestino: "maria@exemplo.org",
              nomeDestino: "Maria Luz",
              estado: "bloqueado",
              provedor: null,
              mensagemProvedorId: null,
              motivoBloqueio: "opt_out",
              motivoFalha: null,
              codigoErroProvedor: null,
              totalTentativas: 0,
              aceitoEm: null,
              entregueEm: null,
              bloqueadoEm: now,
              falhouEm: null,
              ultimaTentativaEm: null,
              contato: null,
              eventoDominio: null,
            },
            {
              id: "66666666-6666-4666-8666-666666666666",
              criadoEm: now,
              origemTipo: "transacional",
              assunto: "Recuperação de senha",
              chaveIdempotencia: "pb-002-reset",
              contatoId: null,
              campanhaDestinatarioId: null,
              emailDestino: "admin@exemplo.org",
              nomeDestino: "Admin",
              estado: "bloqueado",
              provedor: null,
              mensagemProvedorId: null,
              motivoBloqueio: "opt_out",
              motivoFalha: null,
              codigoErroProvedor: null,
              totalTentativas: 0,
              aceitoEm: null,
              entregueEm: null,
              bloqueadoEm: now,
              falhouEm: null,
              ultimaTentativaEm: null,
              contato: null,
              eventoDominio: null,
            },
          ];
        },
      },
    };

    const result = await getOccurrenceRecipientsAudit(fakeDb, OCC_ID, {
      status: "bloqueado",
      page: 3,
      pageSize: 10,
    });

    assert.equal(result.occurrence.competence, "2026-12-21");
    assert.equal(result.totals.total, 4);
    assert.equal(result.totals.entregue, 2);
    assert.equal(result.totals.bloqueado, 1);
    assert.equal(result.totals.falha, 1);
    assert.equal(result.pagination.total, 1);
    assert.equal(result.pagination.page, 1);
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].recipientEmail, "maria@exemplo.org");
    assert.match(result.items[0].formalJustification ?? "", /Opt-out vigente/i);
    assert.ok(
      capturedFindManyWhere.AND.some((c: any) => c.estado === "bloqueado"),
    );
  });

  it("impõe ordem 401 -> 503 com x-correlation-id e cache-control: no-store na rota", async () => {
    const originalDatabaseUrl = process.env.DATABASE_URL;
    try {
      delete process.env.DATABASE_URL;

      // Sem cookie + sem DATABASE_URL -> 401
      const cid401 = randomUUID();
      const res401 = await getOccurrenceRecipients(
        new NextRequest(
          `http://localhost/api/messages/occurrences/${OCC_ID}/recipients`,
          { headers: { "x-correlation-id": cid401 } },
        ),
        { params: Promise.resolve({ id: OCC_ID }) },
      );
      assert.equal(res401.status, 401);
      assert.equal(res401.headers.get("x-correlation-id"), cid401);
      assert.equal(res401.headers.get("cache-control"), "no-store");

      // Com cookie + sem DATABASE_URL -> 503 DATABASE_NOT_CONFIGURED
      const cid503 = randomUUID();
      const res503 = await getOccurrenceRecipients(
        new NextRequest(
          `http://localhost/api/messages/occurrences/${OCC_ID}/recipients`,
          {
            headers: {
              cookie: "luz_crm_session=cookie-de-teste",
              "x-correlation-id": cid503,
            },
          },
        ),
        { params: Promise.resolve({ id: OCC_ID }) },
      );
      assert.equal(res503.status, 503);
      assert.equal(res503.headers.get("x-correlation-id"), cid503);
      assert.equal(res503.headers.get("cache-control"), "no-store");
      const body503 = await res503.json();
      assert.equal(body503.code, "DATABASE_NOT_CONFIGURED");
    } finally {
      if (originalDatabaseUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = originalDatabaseUrl;
      }
    }
  });
});