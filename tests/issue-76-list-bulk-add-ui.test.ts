import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { POST as bulkAddPost } from "../src/app/api/lists/[id]/contacts/bulk/route.ts";
import { SESSION_COOKIE } from "../src/lib/auth-service.ts";
import { createViewState } from "../src/lib/view-state.js";
import { createCRMController } from "../src/lib/crm-controller.js";
import D from "./fixtures/seed.cjs";

describe("Issue #76 [PB-024]: UI de inclusão em lote integrada às listas persistidas", () => {
  let originalLocalStorage: unknown;
  let originalFetch: unknown;
  const models: Array<ReturnType<typeof createViewState>> = [];

  beforeEach(() => {
    originalLocalStorage = globalThis.localStorage;
    originalFetch = globalThis.fetch;
    const storage: Record<string, string> = {
      "luz-crm-state": JSON.stringify(D.createEmptyState()),
    };
    (globalThis as any).localStorage = {
      getItem: (k: string) => storage[k] ?? null,
      setItem: (k: string, v: string) => {
        storage[k] = String(v);
      },
      removeItem: (k: string) => {
        delete storage[k];
      },
      clear: () => {
        for (const k of Object.keys(storage)) delete storage[k];
      },
    };
  });

  afterEach(() => {
    while (models.length) models.pop()?.dispose();
    (globalThis as any).localStorage = originalLocalStorage;
    (globalThis as any).fetch = originalFetch;
  });

  const wait = () => new Promise((r) => setTimeout(r, 60));

  test("exibe botão Adicionar contatos no detalhe persistido, envia seleção all_matching com filtros e atualiza contador", async () => {
    const listId = randomUUID();
    const c1 = randomUUID();
    const c2 = randomUUID();
    const c3 = randomUUID();
    let contactCount = 0;
    const members: any[] = [];
    const contactsRequests: string[] = [];
    let bulkPayload: any = null;
    let bulkIdempotencyKey: string | null = null;

    const listObj = () => ({
      id: listId,
      name: "Doadores Ativos",
      category: "Campanhas",
      description: "Lista persistida",
      status: "ativa",
      archivedAt: null,
      createdAt: "2026-12-20T10:00:00.000Z",
      updatedAt: "2026-12-20T10:00:00.000Z",
      contactCount,
    });

    (globalThis as any).fetch = async (input: string, init?: any) => {
      const url = String(input);
      const method = init?.method || "GET";

      if (url.includes("/api/auth/session")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            user: {
              id: randomUUID(),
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
      if (url.startsWith("/api/contacts?")) {
        contactsRequests.push(url);
        const parsed = new URL(url, "http://localhost");
        const origin = parsed.searchParams.get("origin") || "";
        const contacts =
          origin === "Site"
            ? [
                { id: c1, name: "Ana Site", email: "ana@luz.org", phone: "" },
                { id: c2, name: "Bruno Site", email: "bruno@luz.org", phone: "" },
              ]
            : [
                { id: c1, name: "Ana Site", email: "ana@luz.org", phone: "" },
                { id: c2, name: "Bruno Site", email: "bruno@luz.org", phone: "" },
                { id: c3, name: "Carla Whats", email: "carla@luz.org", phone: "" },
              ];
        return {
          ok: true,
          status: 200,
          json: async () => ({
            contacts,
            total: contacts.length,
            page: 1,
            pageSize: 50,
            totalPages: 1,
          }),
        };
      }
      if (url.endsWith(`/api/lists/${listId}/contacts/bulk`) && method === "POST") {
        bulkIdempotencyKey = init?.headers?.["Idempotency-Key"] || null;
        bulkPayload = JSON.parse(String(init?.body || "{}"));
        contactCount = 1;
        members.splice(0, members.length, {
          contactId: c1,
          name: "Ana Site",
          email: "ana@luz.org",
          phone: "",
          origin: "Site",
          funnel: "Inbound",
          linkedAt: "2026-12-21T10:00:00.000Z",
        });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            listId,
            requested: 1,
            matched: 2,
            added: 1,
            alreadyLinked: 0,
            correlationId: randomUUID(),
          }),
        };
      }
      if (url.includes(`/api/lists/${listId}/contacts`)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            list: listObj(),
            members,
            totalMembers: members.length,
            lastImport: null,
          }),
        };
      }
      if (url.includes("/api/lists")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ lists: [listObj()] }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const model = createViewState(() => {});
    models.push(model);
    createCRMController(model);
    await wait();

    model.dispatch(model.view.find('[data-action="nav"][data-id="lists"]'), "click");
    await wait();
    model.dispatch(
      model.view.find(`[data-action="list-detail"][data-id="${listId}"]`),
      "click",
    );
    await wait();

    const addBtn = model.view.find(`[data-action="list-contacts"][data-id="${listId}"]`);
    assert.ok(addBtn, "Botão Adicionar contatos deve aparecer no detalhe da lista ativa");

    model.dispatch(addBtn, "click");
    await wait();

    assert.match(model.view.find("#modal")?.textContent || "", /Doadores Ativos/);
    assert.match(model.view.find("#list-results")?.textContent || "", /Carla Whats/);

    // Aplica filtro de origem via select onchange
    const originSelect = model.view.find('#modal-form [name="origin"]');
    originSelect.value = "Site";
    model.dispatch(originSelect, "change");
    await wait();

    assert.ok(
      contactsRequests.some((u) => u.includes("origin=Site")),
      "Filtro de origem deve disparar consulta em /api/contacts",
    );

    // Seleciona todos e remove c2 explicitamente
    const selectAll = model.view.find("#list-all");
    selectAll.checked = true;
    model.dispatch(selectAll, "change");
    await wait();

    const c2Checkbox = model.view.find(`#list-results input[value="${c2}"]`);
    c2Checkbox.checked = false;
    model.dispatch(c2Checkbox, "change");
    await wait();

    model.dispatch(model.view.find("#modal-form"), "submit");
    await wait();

    assert.ok(bulkIdempotencyKey, "Deve enviar Idempotency-Key");
    assert.deepEqual(bulkPayload, {
      selection: {
        mode: "all_matching",
        filters: { origin: "Site" },
        excludedContactIds: [c2],
      },
    });

    const detailModal = model.view.find("#modal")?.textContent || "";
    assert.match(detailModal, /1 contato vinculado/);
    assert.match(detailModal, /Ana Site/);
  });

  test("oculta botão Adicionar contatos no detalhe de lista arquivada", async () => {
    const listId = randomUUID();
    const archivedList = {
      id: listId,
      name: "Lista Arquivada",
      category: "Histórico",
      description: "",
      status: "arquivada",
      archivedAt: "2026-12-20T10:00:00.000Z",
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-20T10:00:00.000Z",
      contactCount: 0,
    };

    (globalThis as any).fetch = async (input: string) => {
      const url = String(input);
      if (url.includes("/api/auth/session")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            user: {
              id: randomUUID(),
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
      if (url.includes(`/api/lists/${listId}/contacts`)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            list: archivedList,
            members: [],
            totalMembers: 0,
            lastImport: null,
          }),
        };
      }
      if (url.includes("/api/lists")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ lists: [archivedList] }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const model = createViewState(() => {});
    models.push(model);
    createCRMController(model);
    await wait();

    model.dispatch(model.view.find('[data-action="nav"][data-id="lists"]'), "click");
    await wait();
    model.dispatch(
      model.view.find(`[data-action="list-detail"][data-id="${listId}"]`),
      "click",
    );
    await wait();

    assert.equal(
      model.view.find(`[data-action="list-contacts"][data-id="${listId}"]`),
      null,
      "Lista arquivada não deve exibir botão Adicionar contatos",
    );
  });

  test("descarta resposta tardia de /api/contacts após closeModal() na modal de inclusão em lote", async () => {
    const listId = randomUUID();
    let releaseContacts!: () => void;
    const contactsGate = new Promise<void>((resolve) => {
      releaseContacts = resolve;
    });
    const listObj = {
      id: listId,
      name: "Lista Assíncrona",
      category: "Campanhas",
      description: "",
      status: "ativa",
      archivedAt: null,
      createdAt: "2026-12-20T10:00:00.000Z",
      updatedAt: "2026-12-20T10:00:00.000Z",
      contactCount: 0,
    };

    (globalThis as any).fetch = async (input: string) => {
      const url = String(input);
      if (url.includes("/api/auth/session")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            user: {
              id: randomUUID(),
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
      if (url.startsWith("/api/contacts?")) {
        await contactsGate;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            contacts: [{ id: randomUUID(), name: "Contato Tardio", email: "tardio@luz.org", phone: "" }],
            total: 1,
            page: 1,
            pageSize: 50,
            totalPages: 1,
          }),
        };
      }
      if (url.includes(`/api/lists/${listId}/contacts`)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            list: listObj,
            members: [],
            totalMembers: 0,
            lastImport: null,
          }),
        };
      }
      if (url.includes("/api/lists")) {
        return { ok: true, status: 200, json: async () => ({ lists: [listObj] }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const model = createViewState(() => {});
    models.push(model);
    createCRMController(model);
    await wait();

    model.dispatch(model.view.find('[data-action="nav"][data-id="lists"]'), "click");
    await wait();
    model.dispatch(model.view.find(`[data-action="list-detail"][data-id="${listId}"]`), "click");
    await wait();
    model.dispatch(model.view.find(`[data-action="list-contacts"][data-id="${listId}"]`), "click");
    await wait();

    model.dispatch(model.view.find('#modal [data-action="close"]'), "click");
    await wait();
    assert.equal(model.view.find("#modal").open, false);

    releaseContacts();
    await wait();
    assert.equal(model.view.find("#modal").open, false);
    assert.doesNotMatch(model.view.find("#modal")?.textContent || "", /Contato Tardio/);
  });

  for (const scenario of [
    {
      label: "navigate()",
      trigger: (model: ReturnType<typeof createViewState>) => {
        model.dispatch(model.view.find('[data-action="nav"][data-id="dashboard"]'), "click");
      },
    },
    {
      label: "logout()",
      trigger: (model: ReturnType<typeof createViewState>) => {
        model.dispatch(model.view.find('[data-action="logout"]'), "click");
      },
    },
    {
      label: "#modal cancel (ESC)",
      trigger: (model: ReturnType<typeof createViewState>) => {
        model.dispatch(model.view.find("#modal"), "cancel");
      },
    },
    {
      label: "#modal close",
      trigger: (model: ReturnType<typeof createViewState>) => {
        model.dispatch(model.view.find("#modal"), "close");
      },
    },
  ]) {
    test(`descarta resposta tardia de /api/contacts após ${scenario.label} na modal de inclusão em lote`, async () => {
      const listId = randomUUID();
      let releaseContacts!: () => void;
      const contactsGate = new Promise<void>((resolve) => {
        releaseContacts = resolve;
      });
      const listObj = {
        id: listId,
        name: "Lista In-Flight",
        category: "Campanhas",
        description: "",
        status: "ativa",
        archivedAt: null,
        createdAt: "2026-12-20T10:00:00.000Z",
        updatedAt: "2026-12-20T10:00:00.000Z",
        contactCount: 0,
      };

      (globalThis as any).fetch = async (input: string) => {
        const url = String(input);
        if (url.includes("/api/auth/session")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              user: {
                id: randomUUID(),
                name: "Marina Costa",
                email: "marina@exemplo.com",
                profile: "administrador",
              },
            }),
          };
        }
        if (url.includes("/api/auth/logout")) {
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        if (url.includes("/api/users")) {
          return { ok: true, status: 200, json: async () => ({ users: [] }) };
        }
        if (url.startsWith("/api/contacts?")) {
          await contactsGate;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              contacts: [{ id: randomUUID(), name: "Contato Tardio", email: "tardio@luz.org", phone: "" }],
              total: 1,
              page: 1,
              pageSize: 50,
              totalPages: 1,
            }),
          };
        }
        if (url.includes(`/api/lists/${listId}/contacts`)) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              list: listObj,
              members: [],
              totalMembers: 0,
              lastImport: null,
            }),
          };
        }
        if (url.includes("/api/lists")) {
          return { ok: true, status: 200, json: async () => ({ lists: [listObj] }) };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      };

      const model = createViewState(() => {});
      models.push(model);
      createCRMController(model);
      await wait();

      model.dispatch(model.view.find('[data-action="nav"][data-id="lists"]'), "click");
      await wait();
      model.dispatch(model.view.find(`[data-action="list-detail"][data-id="${listId}"]`), "click");
      await wait();
      model.dispatch(model.view.find(`[data-action="list-contacts"][data-id="${listId}"]`), "click");
      await wait();

      scenario.trigger(model);
      await wait();

      releaseContacts();
      await wait();
      assert.doesNotMatch(model.view.find("#modal")?.textContent || "", /Contato Tardio/);
    });
  }

  test("descarta retorno tardio do submit em voo após fechar modal", async () => {
    const listId = randomUUID();
    const c1 = randomUUID();
    let releaseBulk!: () => void;
    const bulkGate = new Promise<void>((resolve) => {
      releaseBulk = resolve;
    });
    let detailFetchesAfterOpen = 0;
    let inSubmit = false;
    const listObj = {
      id: listId,
      name: "Lista Submit In-Flight",
      category: "Campanhas",
      description: "",
      status: "ativa",
      archivedAt: null,
      createdAt: "2026-12-20T10:00:00.000Z",
      updatedAt: "2026-12-20T10:00:00.000Z",
      contactCount: 0,
    };

    (globalThis as any).fetch = async (input: string, init?: any) => {
      const url = String(input);
      const method = init?.method || "GET";
      if (url.includes("/api/auth/session")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            user: {
              id: randomUUID(),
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
      if (url.startsWith("/api/contacts?")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            contacts: [{ id: c1, name: "Ana Submit", email: "ana@luz.org", phone: "" }],
            total: 1,
            page: 1,
            pageSize: 50,
            totalPages: 1,
          }),
        };
      }
      if (url.endsWith(`/api/lists/${listId}/contacts/bulk`) && method === "POST") {
        await bulkGate;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            listId,
            requested: 1,
            matched: 1,
            added: 1,
            alreadyLinked: 0,
            correlationId: randomUUID(),
          }),
        };
      }
      if (url.includes(`/api/lists/${listId}/contacts`)) {
        if (inSubmit) detailFetchesAfterOpen++;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            list: listObj,
            members: [],
            totalMembers: 0,
            lastImport: null,
          }),
        };
      }
      if (url.includes("/api/lists")) {
        return { ok: true, status: 200, json: async () => ({ lists: [listObj] }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const model = createViewState(() => {});
    models.push(model);
    createCRMController(model);
    await wait();

    model.dispatch(model.view.find('[data-action="nav"][data-id="lists"]'), "click");
    await wait();
    model.dispatch(model.view.find(`[data-action="list-detail"][data-id="${listId}"]`), "click");
    await wait();
    model.dispatch(model.view.find(`[data-action="list-contacts"][data-id="${listId}"]`), "click");
    await wait();

    const checkbox = model.view.find(`#list-results input[value="${c1}"]`);
    checkbox.checked = true;
    model.dispatch(checkbox, "change");
    await wait();

    inSubmit = true;
    model.dispatch(model.view.find("#modal-form"), "submit");
    await wait();

    model.dispatch(model.view.find('#modal [data-action="close"]'), "click");
    await wait();
    assert.equal(model.view.find("#modal").open, false);

    releaseBulk();
    await wait();
    assert.equal(model.view.find("#modal").open, false);
    assert.equal(detailFetchesAfterOpen, 0);
  });

  test("rota POST /api/lists/:id/contacts/bulk retorna 401 sem cookie e 503 sem DATABASE_URL", async () => {
    const listId = randomUUID();
    const prevUrl = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const reqNoCookie = new NextRequest(`http://localhost/api/lists/${listId}/contacts/bulk`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ selection: { mode: "explicit", contactIds: [randomUUID()] } }),
      });
      const res401 = await bulkAddPost(reqNoCookie, { params: Promise.resolve({ id: listId }) });
      assert.equal(res401.status, 401);
      assert.ok(res401.headers.get("x-correlation-id"));

      const reqWithCookie = new NextRequest(`http://localhost/api/lists/${listId}/contacts/bulk`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `${SESSION_COOKIE}=sessao-teste`,
        },
        body: JSON.stringify({ selection: { mode: "explicit", contactIds: [randomUUID()] } }),
      });
      const res503 = await bulkAddPost(reqWithCookie, { params: Promise.resolve({ id: listId }) });
      assert.equal(res503.status, 503);
      const payload = await res503.json();
      assert.equal(payload.code, "DATABASE_NOT_CONFIGURED");
      assert.ok(res503.headers.get("x-correlation-id"));
    } finally {
      if (prevUrl !== undefined) process.env.DATABASE_URL = prevUrl;
    }
  });
});
