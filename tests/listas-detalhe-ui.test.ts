import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createViewState } from "../src/lib/view-state.js";
import { createCRMController } from "../src/lib/crm-controller.js";
import D from "./fixtures/seed.cjs";

// PB-023: detalhe da lista e desvinculação pela interface.
describe("Issue #75 [PB-023]: detalhe da lista integrado ao servidor", () => {
  let originalLocalStorage: any;
  let originalFetch: any;
  let originalConfirm: any;
  const models: any[] = [];

  beforeEach(() => {
    originalLocalStorage = globalThis.localStorage;
    originalFetch = globalThis.fetch;
    originalConfirm = (globalThis as any).confirm;
    (globalThis as any).confirm = () => true;
    const storage: Record<string, string> = {
      "luz-crm-state": JSON.stringify(D.createEmptyState()),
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
    while (models.length) models.pop().dispose();
    globalThis.localStorage = originalLocalStorage;
    globalThis.fetch = originalFetch;
    (globalThis as any).confirm = originalConfirm;
  });

  const wait = () => new Promise((r) => setTimeout(r, 50));

  test("abre o detalhe com membros e último lote e desvincula atualizando o contador", async () => {
    const listId = randomUUID();
    const ana = randomUUID();
    const bruno = randomUUID();
    let members = [
      {
        contactId: ana,
        name: "Ana Souza",
        email: "ana@luz.example",
        phone: "",
        origin: "Site",
        funnel: "Inbound",
        linkedAt: "2026-12-01T10:00:00.000Z",
      },
      {
        contactId: bruno,
        name: "Bruno Lima",
        email: "bruno@luz.example",
        phone: "",
        origin: "WhatsApp",
        funnel: "Outbound",
        linkedAt: "2026-12-02T10:00:00.000Z",
      },
    ];
    const list = () => ({
      id: listId,
      name: "Bazar beneficente",
      category: "Eventos",
      description: "",
      status: "ativa",
      archivedAt: null,
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-01T10:00:00.000Z",
      contactCount: members.length,
    });
    const requests: { url: string; method: string }[] = [];
    globalThis.fetch = (async (url: string, init?: any) => {
      const method = init?.method || "GET";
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
      if (url.includes("/api/users"))
        return { ok: true, json: async () => ({ users: [] }) };
      if (
        url.includes(`/api/lists/${listId}/contacts/`) &&
        method === "DELETE"
      ) {
        requests.push({ url, method });
        const id = url.split("/").pop();
        members = members.filter((m) => m.contactId !== id);
        return { ok: true, status: 200, json: async () => ({ list: list() }) };
      }
      if (url.includes(`/api/lists/${listId}/contacts`)) {
        requests.push({ url, method });
        const q = new URL(url, "http://localhost").searchParams.get("q") || "";
        const filtered = members.filter((m) =>
          m.name.toLowerCase().includes(q.toLowerCase()),
        );
        return {
          ok: true,
          status: 200,
          json: async () => ({
            list: list(),
            members: filtered,
            totalMembers: filtered.length,
            lastImport: {
              id: randomUUID(),
              status: "concluida",
              createdAt: "2026-12-03T10:00:00.000Z",
              finishedAt: "2026-12-03T10:01:00.000Z",
              totalLines: 3,
              imported: 1,
              duplicates: 1,
              invalid: 1,
              discarded: [
                { line: 4, status: "invalido", reason: "E-mail inválido" },
              ],
            },
          }),
        };
      }
      if (url.includes("/api/lists")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ lists: [list()] }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }) as any;

    const model = createViewState(() => {});
    models.push(model);
    createCRMController(model);
    await wait();
    model.dispatch(
      model.view.find('[data-action="nav"][data-id="lists"]'),
      "click",
    );
    await wait();
    model.dispatch(
      model.view.find(`[data-action="list-detail"][data-id="${listId}"]`),
      "click",
    );
    await wait();

    let modal = model.view.find("#modal")?.textContent || "";
    assert.match(modal, /Ana Souza/);
    assert.match(modal, /Bruno Lima/);
    assert.match(modal, /2 contatos vinculados/);
    assert.match(
      modal,
      /1 importados · 1 duplicados · 1 inválidos de 3 linhas/,
    );
    assert.match(modal, /Linha 4: E-mail inválido/);

    model.dispatch(
      model.view.find(
        `[data-action="remove-list-contact"][data-id="${listId}|${ana}"]`,
      ),
      "click",
    );
    await wait();
    assert.ok(
      requests.some(
        (r) =>
          r.method === "DELETE" &&
          r.url.endsWith(`/api/lists/${listId}/contacts/${ana}`),
      ),
    );
    modal = model.view.find("#modal")?.textContent || "";
    assert.doesNotMatch(modal, /Ana Souza/);
    assert.match(modal, /1 contato vinculado/);
    const main = model.view.find("#main")?.textContent || "";
    assert.match(main, /1 contato(?!s)/);
  });
});
