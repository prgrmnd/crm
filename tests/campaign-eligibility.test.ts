import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  CAMPAIGN_BLOCK_REASONS,
  classifyCampaignRecipient,
  hashCampaignContent,
  hashCampaignRecipients,
} from "../src/lib/campaign-service.ts";

const NOW = new Date("2026-12-12T12:00:00.000Z");

function preference(
  situacao: "permitido" | "descadastrado",
  overrides: {
    vigenteDesde?: string;
    vigenteAte?: string | null;
  } = {},
) {
  return {
    situacao,
    vigenteDesde: overrides.vigenteDesde ?? "2026-01-01T00:00:00.000Z",
    vigenteAte: overrides.vigenteAte ?? null,
  };
}

function classify(
  email: string | null | undefined,
  currentPreference: ReturnType<typeof preference> | null,
  contactAvailable = true,
) {
  return classifyCampaignRecipient(
    { contactAvailable, email, preference: currentPreference },
    NOW,
  );
}

describe("Issue #78: regra única de elegibilidade de campanha", () => {
  test("e-mail válido com preferência vigente permitida é elegível", () => {
    assert.deepEqual(classify("maria@example.org", preference("permitido")), {
      eligible: true,
      reason: null,
    });
  });

  test("opt-out vigente bloqueia mesmo com e-mail válido", () => {
    assert.deepEqual(
      classify("maria@example.org", preference("descadastrado")),
      { eligible: false, reason: CAMPAIGN_BLOCK_REASONS.OPT_OUT },
    );
  });

  test("opt-out tem precedência sobre e-mail ausente", () => {
    assert.deepEqual(classify(null, preference("descadastrado")), {
      eligible: false,
      reason: CAMPAIGN_BLOCK_REASONS.OPT_OUT,
    });
  });

  test("contato sem e-mail é bloqueado", () => {
    assert.deepEqual(classify(null, preference("permitido")), {
      eligible: false,
      reason: CAMPAIGN_BLOCK_REASONS.EMAIL_AUSENTE,
    });
    assert.deepEqual(classify("   ", preference("permitido")), {
      eligible: false,
      reason: CAMPAIGN_BLOCK_REASONS.EMAIL_AUSENTE,
    });
  });

  test("e-mail inválido é bloqueado", () => {
    assert.deepEqual(classify("maria-sem-arroba", preference("permitido")), {
      eligible: false,
      reason: CAMPAIGN_BLOCK_REASONS.EMAIL_INVALIDO,
    });
  });

  test("ausência de preferência vigente não presume consentimento", () => {
    assert.deepEqual(classify("maria@example.org", null), {
      eligible: false,
      reason: CAMPAIGN_BLOCK_REASONS.PREFERENCIA_AUSENTE,
    });
  });

  test("preferência descadastrada encerrada + nova permitida vigente é elegível", () => {
    const ended = preference("descadastrado", {
      vigenteAte: "2026-06-01T00:00:00.000Z",
    });
    assert.deepEqual(classify("maria@example.org", ended), {
      eligible: false,
      reason: CAMPAIGN_BLOCK_REASONS.PREFERENCIA_AUSENTE,
    });

    const renewed = preference("permitido", {
      vigenteDesde: "2026-06-01T00:00:00.000Z",
    });
    assert.deepEqual(classify("maria@example.org", renewed), {
      eligible: true,
      reason: null,
    });
  });

  test("preferência futura ainda não autoriza envio", () => {
    const future = preference("permitido", {
      vigenteDesde: "2027-01-01T00:00:00.000Z",
    });
    assert.deepEqual(classify("maria@example.org", future), {
      eligible: false,
      reason: CAMPAIGN_BLOCK_REASONS.PREFERENCIA_AUSENTE,
    });
  });

  test("situação de preferência desconhecida é tratada como ausente", () => {
    assert.deepEqual(
      classifyCampaignRecipient(
        {
          contactAvailable: true,
          email: "maria@example.org",
          preference: {
            situacao: "invalida",
            vigenteDesde: "2026-01-01T00:00:00.000Z",
            vigenteAte: null,
          },
        },
        NOW,
      ),
      {
        eligible: false,
        reason: CAMPAIGN_BLOCK_REASONS.PREFERENCIA_AUSENTE,
      },
    );
  });

  test("contato excluído/indisponível é bloqueado", () => {
    assert.deepEqual(
      classify("maria@example.org", preference("permitido"), false),
      {
        eligible: false,
        reason: CAMPAIGN_BLOCK_REASONS.CONTATO_INDISPONIVEL,
      },
    );
  });

  test("hash de conteúdo é estável e ignora espaços externos", () => {
    const first = hashCampaignContent("  Assunto  ", "\nCorpo da campanha\n");
    const second = hashCampaignContent("Assunto", "Corpo da campanha");
    assert.equal(first, second);
    assert.notEqual(
      first,
      hashCampaignContent("Outro assunto", "Corpo da campanha"),
    );
  });

  test("hash de destinatários detecta mudança de e-mail, composição e opt-out", () => {
    const base = [
      {
        contactId: "11111111-1111-4111-8111-111111111111",
        nome: "Maria",
        email: "maria@example.org",
        classification: { eligible: true, reason: null },
      },
      {
        contactId: "22222222-2222-4222-8222-222222222222",
        nome: "João",
        email: "joao@example.org",
        classification: {
          eligible: false,
          reason: CAMPAIGN_BLOCK_REASONS.OPT_OUT,
        },
      },
    ];

    const original = hashCampaignRecipients(base);
    assert.equal(hashCampaignRecipients([...base].reverse()), original);

    const changedEmail = hashCampaignRecipients([
      { ...base[0], email: "maria.nova@example.org" },
      base[1],
    ]);
    assert.notEqual(changedEmail, original);

    const changedComposition = hashCampaignRecipients([base[0]]);
    assert.notEqual(changedComposition, original);

    const changedOptOut = hashCampaignRecipients([
      base[0],
      { ...base[1], classification: { eligible: true, reason: null } },
    ]);
    assert.notEqual(changedOptOut, original);
  });
});
