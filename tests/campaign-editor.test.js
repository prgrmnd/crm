import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  CAMPAIGN_PREVIEW_MAX_PAGES,
  CAMPAIGN_PREVIEW_PAGE_SIZE,
  buildCampaignPreviewRequest,
  buildLifecycleSaveRequest,
  buildLifecycleTransitionRequest,
  defaultCampaignSchedule,
  groupCampaignRecipients,
  isCampaignRequestCurrent,
  mergeCampaignPreviewPages,
} from "../src/lib/campaign-editor.js";

describe("Issue #80: contrato do editor de campanhas (lifecycle)", () => {
  test("save monta payload do lifecycle com versão opcional (nova versão)", () => {
    const schedule = { frequency: "once", atMs: Date.UTC(2026, 11, 20, 12, 0, 0) };
    assert.deepEqual(
      buildLifecycleSaveRequest({
        campaignId: "camp-1",
        versionId: "ver-1",
        listId: "lista-1",
        subject: "  Assunto  ",
        body: "Corpo",
        schedule,
      }),
      {
        action: "save",
        campaignId: "camp-1",
        versionId: "ver-1",
        listId: "lista-1",
        subject: "  Assunto  ",
        body: "Corpo",
        schedule,
      },
    );

    const fresh = buildLifecycleSaveRequest({
      listId: "lista-2",
      subject: "A",
      body: "B",
      schedule,
    });
    assert.equal(fresh.action, "save");
    assert.equal(fresh.campaignId, undefined);
    assert.equal(fresh.versionId, undefined);
  });

  test("review/activate usam contrato explícito de transição", () => {
    assert.deepEqual(
      buildLifecycleTransitionRequest("review", { campaignId: "c1", versionId: "v1" }),
      { action: "review", campaignId: "c1", versionId: "v1" },
    );
    assert.deepEqual(
      buildLifecycleTransitionRequest("activate", { campaignId: "c1", versionId: "v1" }),
      { action: "activate", campaignId: "c1", versionId: "v1" },
    );
  });

  test("prévia envia apenas conteúdo e paginação (lista real via rota)", () => {
    const request = buildCampaignPreviewRequest({
      subject: "  Assunto  ",
      body: "Corpo",
      page: 2,
      pageSize: 25,
    });
    assert.deepEqual(request, { subject: "  Assunto  ", body: "Corpo", page: 2, pageSize: 25 });
    assert.equal("contactIds" in request, false);
    assert.equal("list" in request, false);
  });

  test("revisão separa elegíveis e bloqueados", () => {
    const grouped = groupCampaignRecipients([
      { contactId: "1", status: "elegivel" },
      { contactId: "2", status: "bloqueado", reason: "opt_out" },
      { contactId: "3", status: "elegivel" },
    ]);
    assert.deepEqual(grouped.eligible.map((r) => r.contactId), ["1", "3"]);
    assert.deepEqual(grouped.blocked.map((r) => r.contactId), ["2"]);
  });

  test("paginação consolida relação nominal e mantém token final", () => {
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
    assert.deepEqual(merged.recipients.map((r) => r.contactId), ["1", "2", "3"]);
  });

  test("paginação/agrupamento lidam com entradas vazias e limites definidos", () => {
    assert.equal(mergeCampaignPreviewPages([]), null);
    assert.equal(mergeCampaignPreviewPages(null), null);
    assert.deepEqual(groupCampaignRecipients(null), { eligible: [], blocked: [] });
    assert.ok(CAMPAIGN_PREVIEW_PAGE_SIZE > 0);
    assert.ok(CAMPAIGN_PREVIEW_MAX_PAGES > 0);
  });

  test("agendamento padrão respeita janela mínima de 30 min", () => {
    const now = new Date("2026-12-19T12:00:00Z");
    const schedule = defaultCampaignSchedule(now);
    assert.equal(schedule.frequency, "once");
    assert.ok(schedule.atMs - now.getTime() >= 30 * 60 * 1000);
  });

  test("invalidação de requisição em voo por requestId", () => {
    assert.equal(isCampaignRequestCurrent(3, 3), true);
    assert.equal(isCampaignRequestCurrent(2, 3), false);
  });
});
