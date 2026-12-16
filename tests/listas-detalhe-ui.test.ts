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
  // Servidor simulado reutilizado pelos cenários de ajuste da revisão.
  function fakeServer(initial: any[], opts: { deleteStatus?: number } = {}) {
    const listId = randomUUID();
    const srv = {
      listId,
      members: [...initial],
      requests: [] as { url: string; method: string }[],
      hold: null as null | Promise<void>,
      list: () => ({
        id: listId,
        name: "Bazar <b>beneficente</b>",
        category: "Eventos",
        description: "",
        status: "ativa",
        archivedAt: null,
        createdAt: "2026-12-01T10:00:00.000Z",
        updatedAt: "2026-12-01T10:00:00.000Z",
        contactCount: srv.members.length,
      }),
    };
    globalThis.fetch = (async (url: string, init?: any) => {
      const method = init?.method || "GET";
      if (url.includes("/api/auth/session"))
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
      if (url.includes("/api/users"))
        return { ok: true, json: async () => ({ users: [] }) };
      if (
        url.includes(`/api/lists/${listId}/contacts/`) &&
        method === "DELETE"
      ) {
        srv.requests.push({ url, method });
        const status = opts.deleteStatus ?? 200;
        if (status === 404)
          return {
            ok: false,
            status: 404,
            json: async () => ({
              error: "Contato não está vinculado a esta lista.",
              code: "LINK_NOT_FOUND",
            }),
          };
        const id = url.split("/").pop();
        srv.members = srv.members.filter((m) => m.contactId !== id);
        return {
          ok: true,
          status: 200,
          json: async () => ({ list: srv.list() }),
        };
      }
      if (url.includes(`/api/lists/${listId}/contacts`)) {
        srv.requests.push({ url, method });
        if (srv.hold) await srv.hold;
        const params = new URL(url, "http://localhost").searchParams;
        const q = (params.get("q") || "").toLowerCase();
        const funnel = params.get("funnel") || "";
        const filtered = srv.members.filter(
          (m) =>
            m.name.toLowerCase().includes(q) &&
            (!funnel || m.funnel === funnel),
        );
        return {
          ok: true,
          status: 200,
          json: async () => ({
            list: srv.list(),
            members: filtered,
            totalMembers: filtered.length,
            lastImport: null,
          }),
        };
      }
      if (url.includes("/api/lists"))
        return {
          ok: true,
          status: 200,
          json: async () => ({ lists: [srv.list()] }),
        };
      return { ok: false, status: 404, json: async () => ({}) };
    }) as any;
    return srv;
  }
  const member = (name: string, funnel = "Inbound") => ({
    contactId: randomUUID(),
    name,
    email: "",
    phone: "",
    origin: "Site",
    funnel,
    linkedAt: "2026-12-01T10:00:00.000Z",
  });
  async function openCatalog() {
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
  function deferred() {
    let release!: () => void;
    const promise = new Promise<void>((r) => (release = r));
    return { promise, release };
  }

  test("filtros q e funil são enviados ao servidor e preservados no modal", async () => {
    const srv = fakeServer([
      member("Ana Souza"),
      member("Bruno Lima", "Outbound"),
      member("Bruna Reis"),
    ]);
    const model = await openCatalog();
    model.dispatch(
      model.view.find(`[data-action="list-detail"][data-id="${srv.listId}"]`),
      "click",
    );
    await wait();
    const form = model.view.find("#list-detail-filters");
    form.find('[name="q"]').value = "brun";
    form.find('[name="funnel"]').value = "Outbound";
    model.dispatch(form, "submit");
    await wait();
    const last = new URL(srv.requests.at(-1)!.url, "http://localhost");
    assert.equal(last.searchParams.get("q"), "brun");
    assert.equal(last.searchParams.get("funnel"), "Outbound");
    const modal = model.view.find("#modal")?.textContent || "";
    assert.match(modal, /Bruno Lima/);
    assert.doesNotMatch(modal, /Bruna Reis|Ana Souza/);
    assert.equal(
      model.view.find('#list-detail-filters [name="q"]').value,
      "brun",
    );
    assert.ok(
      model.view
        .find('#list-detail-filters button[type="submit"]')
        .className.split(" ")
        .includes("btn"),
    );
  });

  test("escapa nome da lista e dos membros contra XSS", async () => {
    const srv = fakeServer([member('<img src=x onerror="alert(1)">')]);
    const model = await openCatalog();
    model.dispatch(
      model.view.find(`[data-action="list-detail"][data-id="${srv.listId}"]`),
      "click",
    );
    await wait();
    const modal = model.view.find("#modal");
    assert.equal(model.view.find("#modal img"), null);
    assert.equal(model.view.find("#modal b"), null);
    assert.match(modal.textContent, /<img src=x onerror="alert\(1\)">/);
    assert.match(modal.textContent, /Bazar <b>beneficente<\/b>/);
  });

  test("resposta tardia não reabre o modal após closeModal()", async () => {
    const srv = fakeServer([member("Ana Souza"), member("Bruno Lima")]);
    const model = await openCatalog();
    model.dispatch(
      model.view.find(`[data-action="list-detail"][data-id="${srv.listId}"]`),
      "click",
    );
    await wait();
    const gate = deferred();
    srv.hold = gate.promise;
    model.dispatch(model.view.find("#list-detail-filters"), "submit");
    await wait();
    model.dispatch(model.view.find('#modal [data-action="close"]'), "click");
    await wait();
    assert.equal(model.view.find("#modal").open, false);
    gate.release();
    await wait();
    assert.equal(model.view.find("#modal").open, false);
  });

  test("resposta tardia não abre o modal após logout()", async () => {
    const srv = fakeServer([member("Ana Souza")]);
    const model = await openCatalog();
    const gate = deferred();
    srv.hold = gate.promise;
    model.dispatch(
      model.view.find(`[data-action="list-detail"][data-id="${srv.listId}"]`),
      "click",
    );
    await wait();
    model.dispatch(model.view.find('[data-action="logout"]'), "click");
    await wait();
    gate.release();
    await wait();
    assert.equal(model.view.find("#modal").open, false);
    assert.doesNotMatch(
      model.view.find("#modal")?.textContent || "",
      /Ana Souza/,
    );
  });

  test("404 LINK_NOT_FOUND sincroniza o contador do card do catálogo", async () => {
    const ana = member("Ana Souza");
    const srv = fakeServer([ana, member("Bruno Lima")], { deleteStatus: 404 });
    const model = await openCatalog();
    assert.match(model.view.find("#main")?.textContent || "", /2 contatos/);
    model.dispatch(
      model.view.find(`[data-action="list-detail"][data-id="${srv.listId}"]`),
      "click",
    );
    await wait();
    // Outro operador desvinculou a Ana antes do clique.
    srv.members = srv.members.filter((m) => m.contactId !== ana.contactId);
    model.dispatch(
      model.view.find(
        `[data-action="remove-list-contact"][data-id="${srv.listId}|${ana.contactId}"]`,
      ),
      "click",
    );
    await wait();
    const modal = model.view.find("#modal")?.textContent || "";
    assert.doesNotMatch(modal, /Ana Souza/);
    assert.match(modal, /1 contato vinculado/);
    assert.match(model.view.find("#main")?.textContent || "", /1 contato(?!s)/);
  });
});
