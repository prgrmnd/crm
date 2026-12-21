import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { createViewState } from "../src/lib/view-state.js";
import { createCRMController } from "../src/lib/crm-controller.js";

function setupBrowserGlobals() {
  const storage = new Map<string, string>();
  const origLocalStorage = globalThis.localStorage;
  const origFetch = globalThis.fetch;

  (globalThis as any).localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, String(v)),
    removeItem: (k: string) => storage.delete(k),
    clear: () => storage.clear(),
  };

  return () => {
    (globalThis as any).localStorage = origLocalStorage;
    (globalThis as any).fetch = origFetch;
  };
}

describe("PB-021 [CT-05.03]: Interface de suspensões temporais de plano recorrente", () => {
  let teardown: (() => void) | undefined;

  beforeEach(() => {
    teardown = setupBrowserGlobals();
  });

  afterEach(() => {
    teardown?.();
  });

  test("lista suspensões existentes, exibe erro 409 de sobreposição GiST e persiste nova suspensão via API", async () => {
    const donorId = "11111111-1111-4111-8111-111111111111";
    const planId = "22222222-2222-4222-8222-222222222222";
    const adminId = "33333333-3333-4333-8333-333333333333";

    let statusAtual: "Ativo" | "Suspenso" = "Ativo";
    const suspensoes: Array<{
      id: string;
      planoAdesaoId: string;
      inicioEm: string;
      fimEm: string | null;
      criadoEm: string;
    }> = [
      {
        id: "44444444-4444-4444-8444-444444444444",
        planoAdesaoId: planId,
        inicioEm: "2026-02-01T00:00:00.000Z",
        fimEm: "2026-03-01T00:00:00.000Z",
        criadoEm: "2026-01-15T10:00:00.000Z",
      },
    ];
    const postCalls: Array<{
      url: string;
      body: any;
      idempotencyKey: string | null;
    }> = [];

    const buildDonor = () => ({
      id: donorId,
      name: "Carlos Recorrente",
      email: "carlos@luz.example",
      phone: "86999887766",
      document: "",
      type: "PF",
      origin: "Site",
      funnel: "Inbound",
      stage: 3,
      owner: adminId,
      ownerName: "Marina Costa",
      version: 2,
      created: "2026-01-05T10:00:00.000Z",
      optOut: false,
      socioInscrito: true,
      receivedCount: 0,
      totalReceived: 0,
      plan: {
        id: planId,
        mode: "Recorrente",
        amount: 120,
        due: 10,
        since: "2026-01-05",
        adheredAt: "2026-01-05T10:00:00.000Z",
        status: statusAtual,
      },
      payments: [],
      history:
        statusAtual === "Suspenso"
          ? [
              {
                id: "55555555-5555-4555-8555-555555555555",
                at: "2026-04-01T12:00:00.000Z",
                actor: adminId,
                actorName: "Marina Costa",
                action: "Suspensão de plano registrada",
                contactId: donorId,
                details: "Viagem temporária",
              },
            ]
          : [],
    });

    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const method = (init?.method || "GET").toUpperCase();
      if (url.includes("/api/auth/session")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            user: {
              id: adminId,
              name: "Marina Costa",
              email: "marina@exemplo.com",
              profile: "administrador",
            },
          }),
        };
      }
      if (url.includes("/api/users")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            users: [
              {
                id: adminId,
                name: "Marina Costa",
                role: "Administrador",
                active: true,
              },
            ],
          }),
        };
      }
      if (url.includes(`/api/plans/${planId}/suspensions`) && method === "GET") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ suspensions: suspensoes }),
        };
      }
      if (url.includes(`/api/plans/${planId}/suspensions`) && method === "POST") {
        const body = JSON.parse(String(init?.body || "{}"));
        const headers = (init?.headers || {}) as Record<string, string>;
        postCalls.push({
          url,
          body,
          idempotencyKey: headers["Idempotency-Key"] || null,
        });
        if (body.inicioEm === "2026-02-15") {
          return {
            ok: false,
            status: 409,
            json: async () => ({
              error: "Já existe uma suspensão sobreposta para este plano.",
              code: "PLAN_SUSPENSION_OVERLAP",
            }),
          };
        }
        statusAtual = "Suspenso";
        const created = {
          id: "66666666-6666-4666-8666-666666666666",
          planoAdesaoId: planId,
          inicioEm: `${body.inicioEm}T00:00:00.000Z`,
          fimEm: body.fimEm ? `${body.fimEm}T00:00:00.000Z` : null,
          criadoEm: "2026-04-01T12:00:00.000Z",
        };
        suspensoes.unshift(created);
        return {
          ok: true,
          status: 201,
          json: async () => ({
            suspension: created,
            inativadas: 2,
            correlationId: "77777777-7777-4777-8777-777777777777",
          }),
        };
      }
      if (url.includes(`/api/contacts/${donorId}`)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ contact: buildDonor() }),
        };
      }
      if (url.includes("/api/contacts")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            contacts: [buildDonor()],
            total: 1,
            page: 1,
            pageSize: 10,
            totalPages: 1,
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }) as any;

    const model = createViewState(() => {});
    createCRMController(model);
    await new Promise((r) => setTimeout(r, 50));

    // Abre Doadores e entra na Ficha 360° do doador persistido
    model.dispatch(model.view.find('[data-action="nav"][data-id="donors"]'), "click");
    await new Promise((r) => setTimeout(r, 50));

    model.dispatch(
      model.view.find(`[data-action="profile"][data-id="${donorId}"]`),
      "click",
    );
    await new Promise((r) => setTimeout(r, 50));

    // Clica em "Alterar status" -> abre modal de suspensões e lista intervalo anterior sem erro de fuso
    const statusBtn = model.view.find(`[data-action="donor-status"][data-id="${donorId}"]`);
    assert.ok(statusBtn);
    model.dispatch(statusBtn, "click");
    await new Promise((r) => setTimeout(r, 50));

    const modalText = model.view.find("#modal")?.textContent || "";
    assert.match(modalText, /Suspensões registradas \(1\)/);
    assert.match(modalText, /01\/02\/2026/);
    assert.match(modalText, /01\/03\/2026/);

    // 1) Tenta cadastrar período sobreposto -> deve exibir 409 da constraint GiST no modal
    const form = model.view.find("#modal-form");
    assert.ok(form);
    form.find('[name="inicioEm"]').value = "2026-02-15";
    form.find('[name="fimEm"]').value = "2026-03-15";
    form.find('[name="motivo"]').value = "Tentativa sobreposta";
    model.dispatch(form, "submit");
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(postCalls.length, 1);
    assert.ok(postCalls[0].idempotencyKey);
    assert.match(
      model.view.find("#modal-form .error")?.textContent || "",
      /Já existe uma suspensão sobreposta para este plano\./,
    );

    // 2) Altera para período válido sem sobreposição -> gera nova Idempotency-Key e atualiza ficha
    form.find('[name="inicioEm"]').value = "2026-04-01";
    form.find('[name="fimEm"]').value = "2026-06-01";
    form.find('[name="motivo"]').value = "Viagem temporária";
    model.dispatch(form, "submit");
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(postCalls.length, 2);
    assert.notEqual(postCalls[1].idempotencyKey, postCalls[0].idempotencyKey);
    assert.deepEqual(postCalls[1].body, {
      inicioEm: "2026-04-01",
      fimEm: "2026-06-01",
      motivo: "Viagem temporária",
    });

    // Ficha recarregada exibe status Suspenso, preserva Sócio Inscrito e histórico de auditoria
    const refreshedModal = model.view.find("#modal")?.textContent || "";
    assert.match(refreshedModal, /Suspenso/);
    assert.match(refreshedModal, /Sócio Inscrito/);
    assert.match(refreshedModal, /Suspensão de plano registrada/);

    model.dispose();
  });

  test("informa claramente que planos pontuais não podem ser suspensos sem quebrar a tela", async () => {
    const donorId = "88888888-8888-4888-8888-888888888888";
    const planId = "99999999-9999-4999-8999-999999999999";
    const adminId = "33333333-3333-4333-8333-333333333333";

    const pontualDonor = {
      id: donorId,
      name: "Ana Pontual",
      email: "ana@luz.example",
      phone: "86999880000",
      document: "",
      type: "PF",
      origin: "Site",
      funnel: "Inbound",
      stage: 3,
      owner: adminId,
      ownerName: "Marina Costa",
      version: 1,
      created: "2026-01-05T10:00:00.000Z",
      optOut: false,
      socioInscrito: true,
      receivedCount: 0,
      totalReceived: 0,
      plan: {
        id: planId,
        mode: "Pontual",
        amount: 200,
        due: null,
        since: "2026-01-05",
        adheredAt: "2026-01-05T10:00:00.000Z",
        status: "Ativo",
      },
      payments: [],
      history: [],
    };

    let suspensionEndpointCalled = false;
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/api/auth/session")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            user: {
              id: adminId,
              name: "Marina Costa",
              email: "marina@exemplo.com",
              profile: "administrador",
            },
          }),
        };
      }
      if (url.includes("/api/users")) {
        return { ok: true, status: 200, json: async () => ({ users: [] }) };
      }
      if (url.includes("/suspensions")) {
        suspensionEndpointCalled = true;
        return { ok: false, status: 500, json: async () => ({}) };
      }
      if (url.includes(`/api/contacts/${donorId}`)) {
        return { ok: true, status: 200, json: async () => ({ contact: pontualDonor }) };
      }
      if (url.includes("/api/contacts")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            contacts: [pontualDonor],
            total: 1,
            page: 1,
            pageSize: 10,
            totalPages: 1,
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }) as any;

    const model = createViewState(() => {});
    createCRMController(model);
    await new Promise((r) => setTimeout(r, 50));

    model.dispatch(model.view.find('[data-action="nav"][data-id="donors"]'), "click");
    await new Promise((r) => setTimeout(r, 50));
    model.dispatch(
      model.view.find(`[data-action="profile"][data-id="${donorId}"]`),
      "click",
    );
    await new Promise((r) => setTimeout(r, 50));
    model.dispatch(
      model.view.find(`[data-action="donor-status"][data-id="${donorId}"]`),
      "click",
    );
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(suspensionEndpointCalled, false);
    assert.match(
      model.view.find("#modal")?.textContent || "",
      /Somente planos recorrentes podem receber suspensões temporais/,
    );

    model.dispose();
  });
});
