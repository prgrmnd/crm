import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createViewState } from "../src/lib/view-state.js";
import { createCRMController } from "../src/lib/crm-controller.js";
import D from "./fixtures/seed.cjs";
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

describe("Issue #80: fluxo do controller e invalidação em voo", () => {
  let originalLocalStorage;
  let originalFetch;
  const models = [];
  const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));

  beforeEach(() => {
    originalLocalStorage = globalThis.localStorage;
    originalFetch = globalThis.fetch;
    const state = D.createEmptyState();
    const storage = { "luz-crm-state": JSON.stringify(state) };
    globalThis.localStorage = {
      getItem: (k) => storage[k] ?? null,
      setItem: (k, v) => {
        storage[k] = String(v);
      },
      removeItem: (k) => {
        delete storage[k];
      },
      clear: () => {
        for (const k of Object.keys(storage)) delete storage[k];
      },
    };
  });

  afterEach(() => {
    while (models.length) models.pop().dispose();
    globalThis.localStorage = originalLocalStorage;
    globalThis.fetch = originalFetch;
  });

  async function bootController() {
    const model = createViewState(() => {});
    models.push(model);
    createCRMController(model);
    await wait();
    return model;
  }

  test("executa lifecycle save -> preview -> review ao revisar e activate exclusivo ao aprovar", async () => {
    const calls = [];
    globalThis.fetch = async (url, init = {}) => {
      if (url.includes("/api/auth/session")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            user: { id: "admin", name: "Marina", email: "m@ex.com", profile: "administrador" },
          }),
        };
      }
      if (url.includes("/api/users")) {
        return { ok: true, status: 200, json: async () => ({ users: [] }) };
      }
      if (url.startsWith("/api/lists?status=ativa")) {
        calls.push({ url, step: "lists", method: init.method || "GET" });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            lists: [{ id: "11111111-1111-4111-8111-111111111111", name: "Doadores Ativos", contactCount: 2 }],
          }),
        };
      }
      if (url === "/api/campaigns/lifecycle") {
        const body = JSON.parse(init.body);
        calls.push({ url, step: body.action, body, idempotencyKey: init.headers?.["Idempotency-Key"] });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            campaignId: body.campaignId || "22222222-2222-4222-8222-222222222222",
            versionId: body.action === "save" ? "33333333-3333-4333-8333-333333333333" : body.versionId,
            status: body.action === "save" ? "rascunho" : body.action === "review" ? "em_revisao" : "ativa",
          }),
        };
      }
      if (url.includes("/campaigns/preview")) {
        const body = JSON.parse(init.body);
        calls.push({ url, step: "preview", body });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            previewToken: "prev-1",
            listId: "11111111-1111-4111-8111-111111111111",
            subject: body.subject,
            total: 1,
            eligibleCount: 1,
            blockedCount: 0,
            totalPages: 1,
            recipients: [{ contactId: "c1", name: "Ana", email: "ana@ex.com", status: "elegivel" }],
          }),
        };
      }
      if (url.startsWith("/api/campaigns/22222222-2222-4222-8222-222222222222")) {
        calls.push({ url, step: "detail", method: init.method || "GET" });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            campaign: {
              id: "22222222-2222-4222-8222-222222222222",
              versionId: "33333333-3333-4333-8333-333333333333",
              listId: "11111111-1111-4111-8111-111111111111",
              listName: "Doadores Ativos",
              subject: "Campanha Teste",
              body: "Corpo Teste",
              status: "ativa",
              eligibleCount: 1,
              blockedCount: 0,
              recipients: [{ name: "Ana", email: "ana@ex.com", status: "elegivel" }],
            },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    const model = await bootController();
    model.dispatch(model.view.find('[data-action="nav"][data-id="lists"]'), "click");
    await wait();

    const newBtn = model.view.find('[data-action="campaign"]');
    assert.ok(newBtn, "botão de nova campanha deve existir");
    model.dispatch(newBtn, "click");
    await wait();

    const modal = model.view.find("#modal");
    assert.equal(modal.open, true);
    model.view.find("#f-subject").value = "Campanha Teste";
    model.view.find("#f-body").value = "Corpo Teste";
    const callsBeforeSubmit = calls.length;
    const form = model.view.find("#modal form");
    model.dispatch(form, "submit");
    await wait();

    // Antes do clique final, save -> preview -> review já devem ter sido executados.
    assert.deepEqual(
      calls.slice(callsBeforeSubmit).map((c) => c.step),
      ["save", "preview", "review"],
    );

    const freezeBtn = model.view.find('[data-action="campaign-freeze"]');
    assert.ok(freezeBtn, "modal de revisão deve exibir botão de aprovar e congelar");
    const callsBeforeFreeze = calls.length;
    model.dispatch(freezeBtn, "click");
    await wait();

    // O clique em "Aprovar e congelar público" dispara exclusivamente activate + detail.
    assert.deepEqual(
      calls.slice(callsBeforeFreeze).map((c) => c.step),
      ["activate", "detail"],
    );

    const newVersionBtn = model.view.find('[data-action="campaign-new-version"]');
    assert.ok(newVersionBtn, "detalhe da campanha deve abrir após aprovação");
    model.dispatch(newVersionBtn, "click");
    await wait();

    model.view.find("#f-subject").value = "Campanha v2";
    model.view.find("#f-body").value = "Corpo v2";
    model.dispatch(model.view.find("#modal form"), "submit");
    await wait();

    const lifecycleCalls = calls.filter((c) => c.url === "/api/campaigns/lifecycle");
    assert.deepEqual(
      lifecycleCalls.map((c) => c.body.action),
      ["save", "review", "activate", "save", "review"],
    );
    assert.ok(lifecycleCalls.every((c) => typeof c.idempotencyKey === "string" && c.idempotencyKey.length > 0));
    assert.equal(lifecycleCalls[0].body.compatibility, undefined);
    assert.equal(lifecycleCalls[0].body.contactIds, undefined);
    assert.equal(lifecycleCalls[3].body.campaignId, "22222222-2222-4222-8222-222222222222");
    assert.equal(lifecycleCalls[3].body.versionId, "33333333-3333-4333-8333-333333333333");
  });

  test("retentativa após erro transitório em activate não repete review", async () => {
    const actions = [];
    let activateAttempts = 0;
    globalThis.fetch = async (url, init = {}) => {
      if (url.includes("/api/auth/session")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            user: { id: "admin", name: "Marina", email: "m@ex.com", profile: "administrador" },
          }),
        };
      }
      if (url.includes("/api/users")) {
        return { ok: true, status: 200, json: async () => ({ users: [] }) };
      }
      if (url.startsWith("/api/lists?status=ativa")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            lists: [{ id: "11111111-1111-4111-8111-111111111111", name: "Lista Ativa", contactCount: 1 }],
          }),
        };
      }
      if (url === "/api/campaigns/lifecycle") {
        const body = JSON.parse(init.body);
        actions.push(body.action);
        if (body.action === "activate" && ++activateAttempts === 1) {
          return {
            ok: false,
            status: 500,
            json: async () => ({ error: "Falha transitória ao ativar." }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            campaignId: body.campaignId || "22222222-2222-4222-8222-222222222222",
            versionId: body.action === "save" ? "33333333-3333-4333-8333-333333333333" : body.versionId,
            status: body.action === "save" ? "rascunho" : body.action === "review" ? "em_revisao" : "ativa",
          }),
        };
      }
      if (url.includes("/campaigns/preview")) {
        const body = JSON.parse(init.body);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            previewToken: "prev-1",
            listId: "11111111-1111-4111-8111-111111111111",
            subject: body.subject,
            total: 1,
            eligibleCount: 1,
            blockedCount: 0,
            totalPages: 1,
            recipients: [{ contactId: "c1", name: "Ana", email: "ana@ex.com", status: "elegivel" }],
          }),
        };
      }
      if (url.startsWith("/api/campaigns/22222222-2222-4222-8222-222222222222")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            campaign: {
              id: "22222222-2222-4222-8222-222222222222",
              versionId: "33333333-3333-4333-8333-333333333333",
              listId: "11111111-1111-4111-8111-111111111111",
              listName: "Lista Ativa",
              subject: "Campanha",
              body: "Corpo",
              status: "ativa",
              eligibleCount: 1,
              blockedCount: 0,
              recipients: [{ name: "Ana", email: "ana@ex.com", status: "elegivel" }],
            },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    const model = await bootController();
    model.dispatch(model.view.find('[data-action="nav"][data-id="lists"]'), "click");
    await wait();
    model.dispatch(model.view.find('[data-action="campaign"]'), "click");
    await wait();

    model.view.find("#f-subject").value = "Campanha";
    model.view.find("#f-body").value = "Corpo";
    model.dispatch(model.view.find("#modal form"), "submit");
    await wait();

    const freezeBtn = model.view.find('[data-action="campaign-freeze"]');
    model.dispatch(freezeBtn, "click");
    await wait();
    assert.equal(freezeBtn.disabled, false, "botão deve reabilitar após falha transitória");

    model.dispatch(freezeBtn, "click");
    await wait();

    assert.deepEqual(actions, ["save", "review", "activate", "activate"]);
    assert.ok(model.view.find('[data-action="campaign-new-version"]'));
  });

  test("duplo clique em Nova campanha aborta chamada anterior antes de iniciar a nova", async () => {
    const signals = [];
    const resolvers = [];
    globalThis.fetch = (url, init = {}) => {
      if (url.includes("/api/auth/session")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            user: { id: "admin", name: "Marina", email: "m@ex.com", profile: "administrador" },
          }),
        });
      }
      if (url.includes("/api/users")) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ users: [] }) });
      }
      if (url.startsWith("/api/lists?status=ativa")) {
        if (!init.signal) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              lists: [{ id: "11111111-1111-4111-8111-111111111111", name: "Lista Inicial", contactCount: 1 }],
            }),
          });
        }
        signals.push(init.signal);
        return new Promise((resolve) => {
          resolvers.push((name) =>
            resolve({
              ok: true,
              status: 200,
              json: async () => ({
                lists: [{ id: "11111111-1111-4111-8111-111111111111", name, contactCount: 1 }],
              }),
            }),
          );
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
    };

    const model = await bootController();
    model.dispatch(model.view.find('[data-action="nav"][data-id="lists"]'), "click");
    await wait();

    const btn = model.view.find('[data-action="campaign"]');
    model.dispatch(btn, "click");
    await wait(5);
    model.dispatch(btn, "click");
    await wait(5);

    assert.equal(signals.length, 2);
    assert.equal(signals[0].aborted, true, "primeira requisição deve ser abortada no duplo clique");
    assert.equal(signals[1].aborted, false, "segunda requisição deve permanecer ativa");

    resolvers[0]("Lista Antiga");
    resolvers[1]("Lista Atual");
    await wait();

    assert.equal(model.view.find("#modal").open, true);
    assert.match(model.view.find("#modal").markup, /Lista Atual/);
    assert.doesNotMatch(model.view.find("#modal").markup, /Lista Antiga/);
  });

  function setupPendingListsFetch() {
    let resolveLists;
    let aborted = false;
    globalThis.fetch = (url, init = {}) => {
      if (url.includes("/api/auth/session")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            user: { id: "admin", name: "Marina", email: "m@ex.com", profile: "administrador" },
          }),
        });
      }
      if (url.includes("/api/users")) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ users: [] }) });
      }
      if (url.startsWith("/api/lists?status=ativa")) {
        init.signal?.addEventListener("abort", () => {
          aborted = true;
        });
        return new Promise((resolve) => {
          resolveLists = () =>
            resolve({
              ok: true,
              status: 200,
              json: async () => ({
                lists: [{ id: "11111111-1111-4111-8111-111111111111", name: "Lista", contactCount: 1 }],
              }),
            });
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
    };
    return {
      isAborted: () => aborted,
      resolve: () => resolveLists?.(),
    };
  }

  function setupPendingReviewFetch() {
    let resolveReview;
    let aborted = false;
    globalThis.fetch = (url, init = {}) => {
      if (url.includes("/api/auth/session")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            user: { id: "admin", name: "Marina", email: "m@ex.com", profile: "administrador" },
          }),
        });
      }
      if (url.includes("/api/users")) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ users: [] }) });
      }
      if (url.startsWith("/api/lists?status=ativa")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            lists: [{ id: "11111111-1111-4111-8111-111111111111", name: "Lista", contactCount: 1 }],
          }),
        });
      }
      if (url.includes("/campaigns/preview")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            previewToken: "prev-1",
            listId: "11111111-1111-4111-8111-111111111111",
            subject: "Assunto",
            total: 1,
            eligibleCount: 1,
            blockedCount: 0,
            totalPages: 1,
            recipients: [{ contactId: "c1", name: "Ana", email: "ana@ex.com", status: "elegivel" }],
          }),
        });
      }
      if (url === "/api/campaigns/lifecycle") {
        const body = JSON.parse(init.body);
        if (body.action === "save") {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              campaignId: "22222222-2222-4222-8222-222222222222",
              versionId: "33333333-3333-4333-8333-333333333333",
              status: "rascunho",
            }),
          });
        }
        if (body.action === "review") {
          init.signal?.addEventListener("abort", () => {
            aborted = true;
          });
          return new Promise((resolve) => {
            resolveReview = () =>
              resolve({
                ok: true,
                status: 200,
                json: async () => ({
                  campaignId: "22222222-2222-4222-8222-222222222222",
                  versionId: "33333333-3333-4333-8333-333333333333",
                  status: "em_revisao",
                }),
              });
          });
        }
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
    };
    return {
      isAborted: () => aborted,
      resolve: () => resolveReview?.(),
    };
  }

  test("invalida requisição em voo ao navegar durante carregamento de listas da campanha", async () => {
    const pending = setupPendingListsFetch();
    const model = await bootController();
    model.dispatch(model.view.find('[data-action="nav"][data-id="lists"]'), "click");
    await wait();

    model.dispatch(model.view.find('[data-action="campaign"]'), "click");
    await wait(10);

    model.dispatch(model.view.find('[data-action="nav"][data-id="contacts"]'), "click");
    pending.resolve();
    await wait();

    assert.equal(pending.isAborted(), true);
    assert.equal(model.view.find("#modal").open, false);
  });

  test("invalida requisição em voo ao chamar closeModal() durante revisão", async () => {
    const pending = setupPendingReviewFetch();
    const model = await bootController();
    model.dispatch(model.view.find('[data-action="nav"][data-id="lists"]'), "click");
    await wait();

    model.dispatch(model.view.find('[data-action="campaign"]'), "click");
    await wait();
    model.view.find("#f-subject").value = "Assunto";
    model.view.find("#f-body").value = "Corpo";
    model.dispatch(model.view.find("#modal form"), "submit");
    await wait(15);

    model.dispatch(model.view.find('#modal [data-action="close"]'), "click");
    pending.resolve();
    await wait();

    assert.equal(pending.isAborted(), true);
    assert.equal(model.view.find("#modal").open, false);
    assert.equal(model.view.find('[data-action="campaign-freeze"]'), null);
  });

  test("invalida requisição em voo ao chamar logout() durante carregamento da campanha", async () => {
    const pending = setupPendingListsFetch();
    const model = await bootController();
    model.dispatch(model.view.find('[data-action="nav"][data-id="lists"]'), "click");
    await wait();

    model.dispatch(model.view.find('[data-action="campaign"]'), "click");
    await wait(10);

    model.dispatch(model.view.find('[data-action="logout"]'), "click");
    pending.resolve();
    await wait();

    assert.equal(pending.isAborted(), true);
    assert.equal(model.view.find("#modal").open, false);
  });

  for (const modalEvent of ["cancel", "close"]) {
    test(`invalida requisição em voo ao disparar evento ${modalEvent} no #modal durante revisão`, async () => {
      const pending = setupPendingReviewFetch();
      const model = await bootController();
      model.dispatch(model.view.find('[data-action="nav"][data-id="lists"]'), "click");
      await wait();

      model.dispatch(model.view.find('[data-action="campaign"]'), "click");
      await wait();
      model.view.find("#f-subject").value = "Assunto";
      model.view.find("#f-body").value = "Corpo";
      model.dispatch(model.view.find("#modal form"), "submit");
      await wait(15);

      const modal = model.view.find("#modal");
      modal.state.open = false;
      model.dispatch(modal, modalEvent);
      pending.resolve();
      await wait();

      assert.equal(pending.isAborted(), true);
      assert.equal(model.view.find("#modal").open, false);
      assert.equal(model.view.find('[data-action="campaign-freeze"]'), null);
    });
  }

  for (const { label, navId, tabSelector } of [
    { label: "email-tab", navId: "emails", tabSelector: '[data-action="email-tab"][data-id="history"]' },
    { label: "contact-tab", navId: "contacts", tabSelector: '[data-action="contact-tab"][data-id="donors"]' },
    { label: "finance-tab", navId: "finance", tabSelector: '[data-action="finance-tab"][data-id="pending"]' },
  ]) {
    test(`invalida requisição em voo ao trocar aba (${label})`, async () => {
      const pending = setupPendingListsFetch();
      const model = await bootController();
      model.dispatch(model.view.find(`[data-action="nav"][data-id="${navId}"]`), "click");
      await wait();

      const tabButton = model.view.find(tabSelector);
      assert.ok(tabButton, `botão ${label} deve existir na seção ${navId}`);

      const campaignTrigger = model.view.createElement("button");
      campaignTrigger.dataset.action = "campaign";
      model.dispatch(campaignTrigger, "click");
      await wait(10);

      model.dispatch(tabButton, "click");
      pending.resolve();
      await wait();

      assert.equal(pending.isAborted(), true);
      assert.equal(model.view.find("#modal").open, false);
    });
  }
});
