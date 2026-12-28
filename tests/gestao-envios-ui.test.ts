import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { GET as listSchedulesRoute } from "../src/app/api/campaigns/schedules/route.ts";
import { POST as changeScheduleRoute } from "../src/app/api/campaigns/schedules/[id]/route.ts";
import {
  availableActions,
  nextRunAfterResume,
  ScheduleServiceError,
} from "../src/lib/campaign-schedule-service.ts";
import { SESSION_COOKIE } from "../src/lib/auth-service.ts";
import { STRICT_UUID_REGEX } from "../src/lib/contact-service.ts";
import { createViewState } from "../src/lib/view-state.js";
import { createCRMController } from "../src/lib/crm-controller.js";
import D from "./fixtures/seed.cjs";

describe("Issue #79 [PB-027]: rotas (401 -> 503 DATABASE_NOT_CONFIGURED, x-correlation-id) e domínio", () => {
  test("GET e POST aplicam ordem estrita 401 -> 503 DATABASE_NOT_CONFIGURED e anexam x-correlation-id", async () => {
    const previousDatabaseUrl = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const corrGet401 = randomUUID();
      const getUnauth = await listSchedulesRoute(
        new NextRequest("http://localhost/api/campaigns/schedules", {
          method: "GET",
          headers: { "x-correlation-id": corrGet401 },
        }),
      );
      assert.equal(getUnauth.status, 401);
      assert.equal(getUnauth.headers.get("x-correlation-id"), corrGet401);

      const getAutoCorr = await listSchedulesRoute(
        new NextRequest("http://localhost/api/campaigns/schedules", {
          method: "GET",
        }),
      );
      assert.equal(getAutoCorr.status, 401);
      assert.match(
        getAutoCorr.headers.get("x-correlation-id") ?? "",
        STRICT_UUID_REGEX,
      );

      const fakeToken = randomBytes(32).toString("base64url");
      const corrGet503 = randomUUID();
      const getNoDb = await listSchedulesRoute(
        new NextRequest("http://localhost/api/campaigns/schedules", {
          method: "GET",
          headers: {
            cookie: `${SESSION_COOKIE}=${fakeToken}`,
            "x-correlation-id": corrGet503,
          },
        }),
      );
      assert.equal(getNoDb.status, 503);
      assert.equal(getNoDb.headers.get("x-correlation-id"), corrGet503);
      assert.equal((await getNoDb.json()).code, "DATABASE_NOT_CONFIGURED");

      const campaignId = randomUUID();
      const corrPost401 = randomUUID();
      const postUnauth = await changeScheduleRoute(
        new NextRequest(
          `http://localhost/api/campaigns/schedules/${campaignId}`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-correlation-id": corrPost401,
            },
            body: JSON.stringify({ action: "pause", agendaId: randomUUID() }),
          },
        ),
        { params: Promise.resolve({ id: campaignId }) },
      );
      assert.equal(postUnauth.status, 401);
      assert.equal(postUnauth.headers.get("x-correlation-id"), corrPost401);

      const corrPost503 = randomUUID();
      const postNoDb = await changeScheduleRoute(
        new NextRequest(
          `http://localhost/api/campaigns/schedules/${campaignId}`,
          {
            method: "POST",
            headers: {
              cookie: `${SESSION_COOKIE}=${fakeToken}`,
              "content-type": "application/json",
              "x-correlation-id": corrPost503,
            },
            body: JSON.stringify({ action: "pause", agendaId: randomUUID() }),
          },
        ),
        { params: Promise.resolve({ id: campaignId }) },
      );
      assert.equal(postNoDb.status, 503);
      assert.equal(postNoDb.headers.get("x-correlation-id"), corrPost503);
      assert.equal((await postNoDb.json()).code, "DATABASE_NOT_CONFIGURED");
    } finally {
      if (previousDatabaseUrl !== undefined) {
        process.env.DATABASE_URL = previousDatabaseUrl;
      } else {
        delete process.env.DATABASE_URL;
      }
    }
  });

  test("availableActions bloqueia cancelamento em campanha já terminal e respeita estados", () => {
    assert.deepEqual(availableActions("ativa", "ativa"), ["pause", "cancel"]);
    assert.deepEqual(availableActions("pausada", "pausada"), [
      "resume",
      "cancel",
    ]);
    assert.deepEqual(availableActions("rascunho", "inativa"), ["cancel"]);
    assert.deepEqual(availableActions("cancelada", "inativa"), []);
    assert.deepEqual(availableActions("concluida", "inativa"), []);
    assert.deepEqual(availableActions("cancelada", "cancelada"), []);
  });

  test("nextRunAfterResume rejeita envio único vencido e vigência encerrada", () => {
    const now = new Date("2027-02-01T12:00:00.000Z");
    assert.throws(
      () =>
        nextRunAfterResume(
          {
            tipoAgenda: "unico",
            agendadoPara: new Date("2027-01-15T12:00:00.000Z"),
            fimVigencia: null,
          } as any,
          now,
        ),
      (err: unknown) =>
        err instanceof ScheduleServiceError &&
        err.status === 422 &&
        err.code === "SCHEDULE_EXPIRED",
    );

    assert.throws(
      () =>
        nextRunAfterResume(
          {
            tipoAgenda: "recorrente",
            frequencia: "semanal",
            diaSemana: 1,
            horarioLocal: "09:00",
            fusoHorario: "America/Sao_Paulo",
            ordinalMensal: null,
            inicioVigencia: new Date("2026-01-01T00:00:00.000Z"),
            fimVigencia: new Date("2027-01-01T00:00:00.000Z"),
          } as any,
          now,
        ),
      (err: unknown) =>
        err instanceof ScheduleServiceError &&
        err.status === 422 &&
        err.code === "NO_NEXT_RUN",
    );
  });
});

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

  test("erro 500 no servidor exibe alerta de erro com retentativa sem cair em modo demonstração", async () => {
    const original = globalThis.fetch;
    server([]);
    const baseFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: any) => {
      if (url.startsWith("/api/campaigns/schedules")) {
        return {
          ok: false,
          status: 500,
          json: async () => ({ error: "Falha temporária no servidor." }),
        };
      }
      return baseFetch(url, init);
    }) as any;
    try {
      const model = await openPanel();
      const text = main(model);
      assert.match(text, /Falha temporária no servidor/);
      assert.doesNotMatch(text, /Os envios são simulados/);
      assert.ok(model.view.find('[data-action="retry-schedules"]'));
    } finally {
      globalThis.fetch = original;
    }
  });

  test("escapa HTML (XSS) em assunto, lista e modal de cancelamento e ignora ações inválidas", async () => {
    const xssItem = item({
      subject: '<img src=x onerror="window.__xss=1">Boletim',
      listName: "<script>alert(1)</script>Doadores",
      actions: ["pause", "cancel", 'evil" onclick="alert(1)'],
    });
    server([xssItem]);
    const model = await openPanel();
    const html = model.view.find("#main")?.markup || "";
    assert.doesNotMatch(html, /<img\s+src=x/i);
    assert.doesNotMatch(html, /<script>/i);
    assert.doesNotMatch(html, /onclick=/i);
    assert.match(html, /&lt;img src=x/);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);

    model.dispatch(
      model.view.find(
        `[data-action="schedule-cancel"][data-id="${xssItem.id}"]`,
      ),
      "click",
    );
    await wait();
    const modalHtml = model.view.find("#modal")?.markup || "";
    assert.doesNotMatch(modalHtml, /<img\s+src=x/i);
    assert.match(modalHtml, /&lt;img src=x/);
  });

  test("invalida respostas em voo de listagem e de ação ao mudar filtro ou sair da aba", async () => {
    const firstItem = item({ subject: "Resultado Antigo" });
    const secondItem = item({ subject: "Resultado Novo" });
    let resolveSlowList!: (v: any) => void;
    let resolveSlowAction!: (v: any) => void;
    let listCalls = 0;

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
      if (url.includes("/api/users"))
        return { ok: true, status: 200, json: async () => ({ users: [] }) };
      if (url.includes("/api/messages/history"))
        return {
          ok: true,
          status: 200,
          json: async () => ({ items: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 1 } }),
        };
      if (url.startsWith("/api/campaigns/schedules/") && method === "POST") {
        return new Promise((resolve) => {
          resolveSlowAction = resolve;
        });
      }
      if (url.startsWith("/api/campaigns/schedules")) {
        listCalls++;
        if (listCalls === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ items: [firstItem] }),
          };
        }
        if (listCalls === 2) {
          return new Promise((resolve) => {
            resolveSlowList = resolve;
          });
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ items: [secondItem] }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }) as any;

    const model = await openPanel();
    assert.match(main(model), /Resultado Antigo/);

    // Dispara filtro 1 (lento) e logo depois filtro 2 (rápido)
    const status = model.view.find('select[name="scheduleStatus"]');
    status.value = "pausada";
    model.dispatch(status, "change");
    status.value = "ativa";
    model.dispatch(status, "change");
    await wait();
    assert.match(main(model), /Resultado Novo/);

    // Resposta atrasada do filtro 1 chega depois e deve ser ignorada
    resolveSlowList({
      ok: true,
      status: 200,
      json: async () => ({ items: [firstItem] }),
    });
    await wait();
    assert.match(main(model), /Resultado Novo/);
    assert.doesNotMatch(main(model), /Resultado Antigo/);

    // Dispara ação de pausa e troca de aba antes da resposta voltar
    const listsBeforeAction = listCalls;
    model.dispatch(
      model.view.find(
        `[data-action="schedule-pause"][data-id="${secondItem.id}"]`,
      ),
      "click",
    );
    model.dispatch(
      model.view.find('[data-action="email-tab"][data-id="history"]'),
      "click",
    );
    resolveSlowAction({
      ok: true,
      status: 200,
      json: async () => ({
        schedule: {
          campaignId: secondItem.id,
          agendaId: secondItem.schedule.agendaId,
          status: "pausada",
          campaignStatus: "pausada",
          actions: ["resume", "cancel"],
        },
      }),
    });
    await wait();
    assert.equal(listCalls, listsBeforeAction);
    assert.doesNotMatch(
      model.view.find("#toasts")?.textContent || "",
      /pausados/,
    );
  });
});
