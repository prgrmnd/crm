import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createViewState } from "../src/lib/view-state.js";
import { createCRMController } from "../src/lib/crm-controller.js";
import D from "./fixtures/seed.cjs";

// PB-027: painel "Envios e recorrências" integrado ao servidor.
describe("Issue #79 [PB-027]: painel de envios e recorrências", () => {
  let originalLocalStorage: any;
  let originalFetch: any;
  const models: any[] = [];

  beforeEach(() => {
    originalLocalStorage = globalThis.localStorage;
    originalFetch = globalThis.fetch;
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
  });

  const wait = (ms = 50) => new Promise((r) => setTimeout(r, ms));

  function item(overrides: any = {}) {
    const { schedule, ...rest } = overrides;
    return {
      id: randomUUID(),
      subject: "Boletim mensal",
      type: "recorrente",
      campaignStatus: "ativa",
      listId: randomUUID(),
      listName: "Doadores ativos",
      createdByName: "Marina Costa",
      createdAt: "2026-12-01T10:00:00.000Z",
      recipients: 12,
      actions: ["pause", "cancel"],
      ...rest,
      schedule: {
        agendaId: randomUUID(),
        versionNumber: 1,
        status: "ativa",
        kind: "recorrente",
        frequency: "mensal",
        weekday: 1,
        ordinal: "ultima",
        localTime: "09:00",
        timeZone: "America/Sao_Paulo",
        scheduledAt: null,
        startAt: null,
        endAt: null,
        nextRunAt: "2026-12-28T12:00:00.000Z",
        lastRunAt: null,
        pausedAt: null,
        cancelledAt: null,
        cancelReason: null,
        lastOccurrence: null,
        ...schedule,
      },
    };
  }

  function server(
    initial: any[],
    opts: { listStatus?: number; actionStatus?: number } = {},
  ) {
    const srv = {
      items: initial,
      lists: [] as URL[],
      posts: [] as { url: string; headers: any; body: any }[],
    };
    globalThis.fetch = (async (url: string, init?: any) => {
      const method = init?.method || "GET";
      if (url.includes("/api/auth/session"))
        return {
          ok: true,
          status: 200,
          json: async () => ({
            user: {
              id: "admin",
              name: "Marina Costa",
              email: "marina@exemplo.com",
              profile: "administrador",
            },
          }),
        };
      if (url.includes("/api/auth/logout"))
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      if (url.includes("/api/users"))
        return { ok: true, status: 200, json: async () => ({ users: [] }) };
      if (url.startsWith("/api/campaigns/schedules/") && method === "POST") {
        const body = JSON.parse(init.body);
        srv.posts.push({ url, headers: init.headers, body });
        const status = opts.actionStatus ?? 200;
        if (status !== 200)
          return {
            ok: false,
            status,
            json: async () => ({
              error: "A agenda foi alterada. Atualize o painel.",
              code: "STALE_SCHEDULE",
            }),
          };
        const id = url.split("/").pop();
        const target = srv.items.find((i) => i.id === id);
        const next =
          body.action === "pause"
            ? {
                status: "pausada",
                campaignStatus: "pausada",
                nextRunAt: null,
                pausedAt: "2026-12-21T12:00:00.000Z",
                actions: ["resume", "cancel"],
              }
            : body.action === "resume"
              ? {
                  status: "ativa",
                  campaignStatus: "ativa",
                  nextRunAt: "2027-01-25T12:00:00.000Z",
                  pausedAt: null,
                  actions: ["pause", "cancel"],
                }
              : {
                  status: "cancelada",
                  campaignStatus: "cancelada",
                  nextRunAt: null,
                  cancelledAt: "2026-12-21T12:00:00.000Z",
                  actions: [],
                };
        target.campaignStatus = next.campaignStatus;
        target.actions = next.actions;
        Object.assign(target.schedule, {
          status: next.status,
          nextRunAt: next.nextRunAt,
          pausedAt: next.pausedAt ?? null,
          cancelledAt: next.cancelledAt ?? null,
        });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            schedule: {
              campaignId: id,
              agendaId: target.schedule.agendaId,
              ...next,
            },
          }),
        };
      }
      if (url.startsWith("/api/campaigns/schedules")) {
        srv.lists.push(new URL(url, "http://localhost"));
        if (opts.listStatus === 503)
          return {
            ok: false,
            status: 503,
            json: async () => ({
              error: "Banco de dados não configurado.",
              code: "DATABASE_NOT_CONFIGURED",
            }),
          };
        return {
          ok: true,
          status: 200,
          json: async () => ({ items: srv.items }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }) as any;
    return srv;
  }

  async function openPanel() {
    const model = createViewState(() => {});
    models.push(model);
    createCRMController(model);
    await wait();
    model.dispatch(
      model.view.find('[data-action="nav"][data-id="emails"]'),
      "click",
    );
    await wait();
    return model;
  }
  const main = (model: any) => model.view.find("#main")?.textContent || "";

  test("lista envios únicos e recorrentes com estado, próxima execução e ações", async () => {
    const recurring = item();
    const once = item({
      subject: "Convite do bazar",
      type: "unica",
      listName: "Voluntários",
      recipients: 1,
      schedule: {
        kind: "unico",
        frequency: null,
        weekday: null,
        ordinal: null,
        localTime: null,
        scheduledAt: "2027-01-10T13:00:00.000Z",
        nextRunAt: "2027-01-10T13:00:00.000Z",
      },
    });
    const paused = item({
      subject: "Agradecimento semanal",
      campaignStatus: "pausada",
      actions: ["resume", "cancel"],
      schedule: {
        status: "pausada",
        frequency: "semanal",
        ordinal: null,
        weekday: 5,
        nextRunAt: null,
        pausedAt: "2026-12-20T12:00:00.000Z",
      },
    });
    server([recurring, once, paused]);
    const model = await openPanel();
    const text = main(model);
    assert.match(text, /Boletim mensal/);
    assert.match(text, /Recorrente · Mensal · Última segunda-feira às 09:00/);
    assert.match(text, /Lista Doadores ativos/);
    assert.match(text, /12 destinatários/);
    assert.match(text, /Convite do bazar/);
    assert.match(text, /Envio único/);
    assert.match(text, /1 destinatário(?!s)/);
    assert.match(text, /Recorrente · Semanal · Sexta-feira às 09:00/);
    assert.match(text, /Pausado em/);
    assert.doesNotMatch(text, /Os envios são simulados/);
    assert.ok(
      model.view.find(
        `[data-action="schedule-pause"][data-id="${recurring.id}"]`,
      ),
    );
    assert.ok(
      model.view.find(
        `[data-action="schedule-resume"][data-id="${paused.id}"]`,
      ),
    );
    assert.equal(
      model.view.find(
        `[data-action="schedule-resume"][data-id="${recurring.id}"]`,
      ),
      null,
    );
    assert.ok(
      model.view.find(`[data-action="schedule-cancel"][data-id="${once.id}"]`),
    );
  });

  test("pausar e retomar enviam a agenda vigente com chave de idempotência", async () => {
    const recurring = item();
    const srv = server([recurring]);
    const model = await openPanel();
    model.dispatch(
      model.view.find(
        `[data-action="schedule-pause"][data-id="${recurring.id}"]`,
      ),
      "click",
    );
    await wait();
    assert.equal(srv.posts.length, 1);
    assert.equal(srv.posts[0].url, `/api/campaigns/schedules/${recurring.id}`);
    assert.deepEqual(srv.posts[0].body, {
      action: "pause",
      agendaId: recurring.schedule.agendaId,
    });
    assert.ok(srv.posts[0].headers["Idempotency-Key"]);
    assert.match(main(model), /Pausado/);
    assert.match(model.view.find("#toasts")?.textContent || "", /pausados/);

    model.dispatch(
      model.view.find(
        `[data-action="schedule-resume"][data-id="${recurring.id}"]`,
      ),
      "click",
    );
    await wait();
    assert.equal(srv.posts[1].body.action, "resume");
    assert.notEqual(
      srv.posts[1].headers["Idempotency-Key"],
      srv.posts[0].headers["Idempotency-Key"],
    );
    assert.match(
      model.view.find("#toasts")?.textContent || "",
      /Próxima execução/,
    );
    assert.ok(
      model.view.find(
        `[data-action="schedule-pause"][data-id="${recurring.id}"]`,
      ),
    );
  });

  test("cancelar pede confirmação e envia o motivo informado", async () => {
    const recurring = item();
    const srv = server([recurring]);
    const model = await openPanel();
    model.dispatch(
      model.view.find(
        `[data-action="schedule-cancel"][data-id="${recurring.id}"]`,
      ),
      "click",
    );
    await wait();
    assert.equal(srv.posts.length, 0);
    assert.match(
      model.view.find("#modal")?.textContent || "",
      /Cancelar os próximos envios/,
    );
    model.view.find('#modal [name="scheduleCancelReason"]').value =
      "Campanha encerrada";
    model.dispatch(
      model.view.find(
        `#modal [data-action="schedule-cancel-confirm"][data-id="${recurring.id}"]`,
      ),
      "click",
    );
    await wait();
    assert.deepEqual(srv.posts[0].body, {
      action: "cancel",
      agendaId: recurring.schedule.agendaId,
      reason: "Campanha encerrada",
    });
    assert.equal(model.view.find("#modal").open, false);
    assert.match(main(model), /Cancelado/);
    assert.equal(
      model.view.find(`[data-action^="schedule-"][data-id="${recurring.id}"]`),
      null,
    );
  });

  test("filtros de situação, tipo e busca vão para o servidor", async () => {
    const srv = server([item()]);
    const model = await openPanel();
    const status = model.view.find('select[name="scheduleStatus"]');
    status.value = "pausada";
    model.dispatch(status, "change");
    await wait();
    const type = model.view.find('select[name="scheduleType"]');
    type.value = "unica";
    model.dispatch(type, "change");
    await wait();
    const last = srv.lists.at(-1)!;
    assert.equal(last.searchParams.get("status"), "pausada");
    assert.equal(last.searchParams.get("type"), "unica");
    const search = model.view.find("#search");
    search.value = "bazar";
    model.dispatch(search, "input");
    await wait();
    assert.equal(srv.lists.at(-1)!.searchParams.get("q"), "bazar");
    assert.equal(srv.lists.at(-1)!.searchParams.get("status"), "pausada");
  });

  test("conflito no servidor exibe o erro e recarrega o painel", async () => {
    const recurring = item();
    const srv = server([recurring], { actionStatus: 409 });
    const model = await openPanel();
    const before = srv.lists.length;
    model.dispatch(
      model.view.find(
        `[data-action="schedule-pause"][data-id="${recurring.id}"]`,
      ),
      "click",
    );
    await wait();
    assert.match(
      model.view.find("#toasts")?.textContent || "",
      /agenda foi alterada/,
    );
    assert.ok(srv.lists.length > before);
  });

  test("sem banco configurado mantém os envios locais de demonstração", async () => {
    server([], { listStatus: 503 });
    const model = await openPanel();
    const text = main(model);
    assert.match(text, /Os envios são simulados/);
    assert.match(text, /Crie um e-mail, escolha os destinatários/);
    assert.equal(model.view.find('select[name="scheduleStatus"]'), null);
  });
});
