import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createViewState } from "../src/lib/view-state.js";
import { createCRMController } from "../src/lib/crm-controller.js";
import D from "./fixtures/seed.cjs";

// PB-022: comportamento da tela de listas frente às respostas da API.
describe("Issue #74 [PB-022]: tela de listas integrada ao servidor", () => {
  let originalLocalStorage: any;
  let originalFetch: any;
  const localListName = "Lista local de demonstração";

  beforeEach(() => {
    originalLocalStorage = globalThis.localStorage;
    originalFetch = globalThis.fetch;
    const state = D.createEmptyState();
    const storage: Record<string, string> = {
      "luz-crm-state": JSON.stringify(state),
    };
    globalThis.localStorage = {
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
    } as any;
  });

  afterEach(() => {
    globalThis.localStorage = originalLocalStorage;
    globalThis.fetch = originalFetch;
  });

  const wait = () => new Promise((r) => setTimeout(r, 50));

  function mockFetch(listsResponse: () => any, requests: any[] = []) {
    globalThis.fetch = (async (url: string, init?: any) => {
      if (url.includes("/api/auth/session")) {
        return {
          ok: true,
          json: async () => ({
            user: {
              id: "admin",
              name: "Marina Costa",
              email: "marina@exemplo.com",
              profile: "administrador",
            },
          }),
        };
      }
      if (url.includes("/api/users")) {
        return { ok: true, json: async () => ({ users: [] }) };
      }
      if (url.includes("/api/lists")) {
        requests.push({ url, method: init?.method || "GET", body: init?.body });
        if (init?.method === "POST") {
          return {
            ok: true,
            status: 201,
            json: async () => ({ list: JSON.parse(init.body) }),
          };
        }
        // PB-023: o detalhe da lista busca os membros em /contacts.
        if (url.includes("/contacts")) {
          const { lists } = await listsResponse().json();
          return {
            ok: true,
            status: 200,
            json: async () => ({
              list: lists[0],
              members: [],
              totalMembers: 0,
              lastImport: null,
            }),
          };
        }
        return listsResponse();
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }) as any;
  }

  const models: any[] = [];
  afterEach(() => {
    while (models.length) models.pop().dispose();
  });

  async function openLists() {
    const model = createViewState(() => {});
    models.push(model);
    createCRMController(model);
    await wait();
    model.dispatch(
      model.view.find('[data-action="nav"][data-id="lists"]'),
      "click",
    );
    await wait();
    return model;
  }

  test("503 DATABASE_NOT_CONFIGURED ativa o modo demonstração com listas locais", async () => {
    mockFetch(() => ({
      ok: false,
      status: 503,
      json: async () => ({ code: "DATABASE_NOT_CONFIGURED", error: "x" }),
    }));
    const model = await openLists();
    const main = model.view.find("#main")?.textContent || "";
    // Modo demonstração: usa o estado local (sem banner de erro).
    assert.doesNotMatch(main, /Não foi possível carregar as listas/);
    assert.equal(model.view.find('[data-action="retry-lists"]'), null);
    assert.equal(model.view.find('#main [name="listStatus"]'), null);
  });

  for (const status of [500, 400, 429, 502]) {
    test(`erro HTTP ${status} mostra o erro sem exibir listas locais`, async () => {
      mockFetch(() => ({
        ok: false,
        status,
        json: async () => ({ error: `Falha ${status} ao carregar.` }),
      }));
      const model = await openLists();
      const main = model.view.find("#main")?.textContent || "";
      assert.match(main, new RegExp(`Falha ${status} ao carregar.`));
      assert.doesNotMatch(main, new RegExp(localListName));
    });
  }

  test("abrir lista do servidor exibe o detalhe sem erro e categoria é opcional no cadastro", async () => {
    const id = randomUUID();
    const requests: any[] = [];
    mockFetch(
      () => ({
        ok: true,
        status: 200,
        json: async () => ({
          lists: [
            {
              id,
              name: "Bazar beneficente",
              category: "Eventos",
              description: "Inscritos do bazar",
              status: "ativa",
              archivedAt: null,
              createdAt: "2026-12-01T10:00:00.000Z",
              updatedAt: "2026-12-01T10:00:00.000Z",
              contactCount: 3,
            },
          ],
        }),
      }),
      requests,
    );
    const model = await openLists();
    const main = model.view.find("#main")?.textContent || "";
    assert.match(main, /Bazar beneficente/);
    assert.match(main, /3 contatos/);
    assert.doesNotMatch(main, new RegExp(localListName));

    model.dispatch(
      model.view.find(`[data-action="list-detail"][data-id="${id}"]`),
      "click",
    );
    await wait();
    const modal = model.view.find("#modal")?.textContent || "";
    assert.match(modal, /Bazar beneficente/);
    assert.match(modal, /3 contatos vinculados/);

    model.dispatch(model.view.find('[data-action="close"]'), "click");
    model.dispatch(model.view.find('[data-action="list"]'), "click");
    await wait();
    const form = model.view.find("#modal form");
    assert.ok(form, "formulário de nova lista aberto");
    const category = model.view.find('#modal [name="category"]');
    assert.equal(category.required, false);
    model.view.find('#modal [name="name"]').value = "Nova lista sem categoria";
    model.dispatch(form, "submit");
    await wait();
    const post = requests.find((r) => r.method === "POST");
    assert.ok(post, "POST enviado");
    assert.equal(JSON.parse(post.body).name, "Nova lista sem categoria");
    assert.equal(JSON.parse(post.body).category, "");
  });
});
