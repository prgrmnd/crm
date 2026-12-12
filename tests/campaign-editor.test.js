import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  buildCampaignConfirmationRequest,
  buildCampaignPreviewRequest,
  campaignListMetadata,
  campaignPreviewMaxPages,
  campaignPreviewPageSize,
  groupCampaignRecipients,
  mergeCampaignPreviewPages,
} from "../src/lib/campaign-editor.js";

describe("Issue #80: contrato do editor de campanhas", () => {
  test("metadados da lista preservam o identificador e sinalizam compatibilidade", () => {
    assert.deepEqual(
      campaignListMetadata({
        id: "lista-1",
        name: "  Doadores recorrentes  ",
        category: "  Relacionamento ",
        description: "  Contatos próximos  ",
      }),
      {
        id: "lista-1",
        name: "Doadores recorrentes",
        category: "Relacionamento",
        description: "Contatos próximos",
        compatibility: true,
      },
    );
    assert.equal(campaignListMetadata({ name: "   " }), null);
    assert.equal(campaignListMetadata(null), null);
  });

  test("prévia envia assunto, corpo, página e contatos sem duplicidades", () => {
    const request = buildCampaignPreviewRequest({
      list: { id: "lista-1", name: "Doadores" },
      contactIds: ["contato-1", "contato-1", "contato-2", null],
      subject: "  Assunto  ",
      body: "Corpo",
      page: 2,
      pageSize: 25,
    });

    assert.deepEqual(request, {
      subject: "  Assunto  ",
      body: "Corpo",
      page: 2,
      pageSize: 25,
      list: {
        id: "lista-1",
        name: "Doadores",
        category: "Sem categoria",
        description: "",
        compatibility: true,
      },
      contactIds: ["contato-1", "contato-2"],
    });
  });

  test("confirmação usa a prévia e a lista como referência do congelamento", () => {
    assert.deepEqual(
      buildCampaignConfirmationRequest({
        listId: "lista-1",
        previewToken: "previa-1",
        subject: "Assunto",
        body: "Corpo",
      }),
      {
        listId: "lista-1",
        previewToken: "previa-1",
        subject: "Assunto",
        body: "Corpo",
      },
    );
  });

  test("revisão separa elegíveis e bloqueados", () => {
    const grouped = groupCampaignRecipients([
      { contactId: "1", status: "elegivel" },
      { contactId: "2", status: "bloqueado", reason: "opt_out" },
      { contactId: "3", status: "elegivel" },
    ]);

    assert.deepEqual(
      grouped.eligible.map((recipient) => recipient.contactId),
      ["1", "3"],
    );
    assert.deepEqual(
      grouped.blocked.map((recipient) => recipient.contactId),
      ["2"],
    );
  });

  test("paginação consolida a relação nominal e mantém o token final", () => {
    const merged = mergeCampaignPreviewPages([
      {
        previewToken: "previa-1",
        listId: "lista-1",
        subject: "Assunto",
        total: 3,
        eligibleCount: 2,
        blockedCount: 1,
        totalPages: 2,
        recipients: [
          { contactId: "1", name: "A", status: "elegivel" },
          { contactId: "2", name: "B", status: "bloqueado" },
        ],
      },
      {
        previewToken: "previa-2",
        listId: "lista-1",
        subject: "Assunto",
        total: 3,
        eligibleCount: 2,
        blockedCount: 1,
        totalPages: 2,
        recipients: [
          { contactId: "2", name: "B", status: "bloqueado" },
          { contactId: "3", name: "C", status: "elegivel" },
        ],
      },
    ]);

    assert.equal(merged.previewToken, "previa-2");
    assert.equal(merged.total, 3);
    assert.equal(merged.eligibleCount, 2);
    assert.equal(merged.blockedCount, 1);
    assert.equal(merged.totalPages, 2);
    assert.deepEqual(
      merged.recipients.map((recipient) => recipient.contactId),
      ["1", "2", "3"],
    );
  });

  test("paginação e agrupamento lidam com entradas vazias e limites definidos", () => {
    assert.equal(mergeCampaignPreviewPages([]), null);
    assert.equal(mergeCampaignPreviewPages(null), null);
    assert.deepEqual(groupCampaignRecipients(null), {
      eligible: [],
      blocked: [],
    });
    assert.ok(campaignPreviewPageSize() > 0);
    assert.ok(campaignPreviewMaxPages() > 0);
  });
});
