import { describe, it } from "node:test";
import assert from "node:assert/strict";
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

    const secretFailure = resolveFormalRecipientJustification({
      status: "falha",
      motivoBloqueio: null,
      motivoFalha: "Falha Authorization: Bearer secret_token_123",
      codigoErroProvedor: "AUTH_ERR",
    });
    assert.match(
      secretFailure.formalJustification ?? "",
      /Detalhe omitido por segurança\./,
    );
    assert.doesNotMatch(
      secretFailure.formalJustification ?? "",
      /secret_token_123/,
    );

    const delivered = resolveFormalRecipientJustification({
      status: "entregue",
      motivoBloqueio: null,
      motivoFalha: null,
      codigoErroProvedor: null,
    });
    assert.equal(delivered.justificationType, null);
    assert.equal(delivered.formalJustification, null);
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
});