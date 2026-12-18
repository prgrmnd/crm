import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createViewState } from "../src/lib/view-state.js";
import { createCRMController } from "../src/lib/crm-controller.js";
import D from "./fixtures/seed.cjs";

describe("Issue #84 [PB-032]: UI da aba Histórico de Mensagens", () => {
  let originalLocalStorage: any;
  let originalFetch: any;
  const models: any[] = [];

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
    while (models.length) models.pop().dispose();
    globalThis.localStorage = originalLocalStorage;
    globalThis.fetch = originalFetch;
  });

  const wait = (ms = 50) => new Promise((r) => setTimeout(r, ms));

  function mockAuthAndHistory(
    historyHandler: (url: string, init?: any) => Promise<any>,
  ) {
    globalThis.fetch = (async (url: string, init?: any) => {
      if (url.includes("/api/auth/session")) {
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
      }
      if (url.includes("/api/auth/logout")) {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (url.includes("/api/users")) {
        return { ok: true, status: 200, json: async () => ({ users: [] }) };
      }
      if (url.includes("/api/messages/history")) {
        return historyHandler(url, init);
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }) as any;
  }

  async function openHistory() {
    const model = createViewState(() => {});
    models.push(model);
    createCRMController(model);
    await wait();
    model.dispatch(
      model.view.find('[data-action="nav"][data-id="emails"]'),
      "click",
    );
    await wait();
    model.dispatch(
      model.view.find('[data-action="email-tab"][data-id="history"]'),
      "click",
    );
    await wait();
    return model;
  }

  function getPageMarkup(model: any): string {
    return String(
      model.view.find("#content")?.markup ??
        model.view.find("main")?.markup ??
        model.view.find("#app")?.markup ??
        "",
    );
  }

  function makeListPayload(itemId: string) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        items: [
          {
            id: itemId,
            sentAt: "2026-12-17T12:00:00.000Z",
            channel: "email",
            channelLabel: "E-mail",
            originType: "campanha",
            originLabel: "Campanha",
            subject: "Assunto Teste",
            recipientName: "Doador",
            recipientEmail: "doador@exemplo.com",
            status: "falha",
            statusLabel: "Falha",
            totalAttempts: 1,
            failureReason: "Erro SMTP",
            blockReason: null,
          },
        ],
        pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        totals: {
          total: 1,
          pendente: 0,
          aceito: 0,
          entregue: 0,
          bloqueado: 0,
          falha: 1,
        },
        sender: { name: "Luz", email: null, institutionName: null },
      }),
    };
  }

  test("ativa modo demonstração apenas em 503 DATABASE_NOT_CONFIGURED", async () => {
    mockAuthAndHistory(async () => ({
      ok: false,
      status: 503,
      json: async () => ({
        error: "Banco de dados não configurado.",
        code: "DATABASE_NOT_CONFIGURED",
      }),
    }));

    const model = await openHistory();
    const html = getPageMarkup(model);
    assert.match(html, /simulados|demonstração/i);
  });

  test("não ativa modo demonstração em erro 500", async () => {
    mockAuthAndHistory(async () => ({
      ok: false,
      status: 500,
      json: async () => ({
        error:
          "Não foi possível carregar o histórico consolidado de mensagens.",
      }),
    }));

    const model = await openHistory();
    const html = getPageMarkup(model);
    assert.match(html, /data-action="retry-message-history"/i);
    assert.match(html, /Erro ao carregar/i);
    assert.doesNotMatch(html, /modo demonstração/i);
  });

  test("escapa XSS nos campos renderizados do histórico e no modal de detalhes", async () => {
    const xss = `<img src=x onerror="alert(1)">`;
    const itemId = "11111111-1111-4111-8111-111111111111";
    mockAuthAndHistory(async (url) => {
      if (url.includes(`/api/messages/history/${itemId}`)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            item: {
              id: itemId,
              sentAt: "2026-12-17T12:00:00.000Z",
              channel: "email",
              channelLabel: "E-mail",
              originType: "campanha",
              originLabel: "Campanha",
              subject: xss,
              recipientName: xss,
              recipientEmail: "doador@exemplo.com",
              status: "falha",
              statusLabel: "Falha",
              totalAttempts: 1,
              failureReason: xss,
              blockReason: xss,
              attempts: [],
              webhooks: [],
            },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [
            {
              id: itemId,
              sentAt: "2026-12-17T12:00:00.000Z",
              channel: "email",
              channelLabel: "E-mail",
              originType: "campanha",
              originLabel: "Campanha",
              subject: xss,
              recipientName: xss,
              recipientEmail: "doador@exemplo.com",
              status: "falha",
              statusLabel: "Falha",
              totalAttempts: 1,
              failureReason: xss,
              blockReason: null,
            },
          ],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
          totals: {
            total: 1,
            pendente: 0,
            aceito: 0,
            entregue: 0,
            bloqueado: 0,
            falha: 1,
          },
          sender: {
            name: "Luz da Esperança",
            email: null,
            institutionName: null,
          },
        }),
      };
    });

    const model = await openHistory();
    const html = getPageMarkup(model);
    assert.doesNotMatch(html, /<img src=x onerror=/i);
    assert.match(html, /&lt;img/i);

    const detailBtn = model.view.find(`[data-id="${itemId}"]`);
    assert.ok(detailBtn, "botão de detalhes deve existir na listagem");
    model.dispatch(detailBtn, "click");
    await wait();

    const modal = model.view.find("#modal");
    const modalHtml = String(modal?.markup ?? "");
    assert.equal(Boolean(modal?.open), true);
    assert.doesNotMatch(modalHtml, /<img src=x onerror=/i);
    assert.match(modalHtml, /&lt;img/i);
  });

  test("invalida requisição em voo de detalhes em close, cancel, logout, email-tab e navigate", async () => {
    const itemId = "22222222-2222-4222-8222-222222222222";
    const scenarios = [
      {
        name: "closeModal",
        invalidate: (model: any) => {
          const closeBtn = model.view.find('[data-action="close"]');
          if (closeBtn) model.dispatch(closeBtn, "click");
          else model.dispatch(model.view.find("#modal"), "close");
        },
      },
      {
        name: "cancel no dialog",
        invalidate: (model: any) => {
          model.dispatch(model.view.find("#modal"), "cancel");
        },
      },
      {
        name: "logout",
        invalidate: (model: any) => {
          const logoutBtn = model.view.find('[data-action="logout"]');
          assert.ok(logoutBtn, "botão de logout deve existir");
          model.dispatch(logoutBtn, "click");
        },
      },
      {
        name: "troca de aba email-tab",
        invalidate: (model: any) => {
          const tabBtn = model.view.find(
            '[data-action="email-tab"][data-id="automations"]',
          );
          assert.ok(tabBtn, "aba de automações deve existir");
          model.dispatch(tabBtn, "click");
        },
      },
      {
        name: "navigate para outra página",
        invalidate: (model: any) => {
          const navBtn = model.view.find(
            '[data-action="nav"][data-id="contacts"]',
          );
          assert.ok(navBtn, "botão de navegação contacts deve existir");
          model.dispatch(navBtn, "click");
        },
      },
    ];

    for (const scenario of scenarios) {
      let resolveDetail!: (v: any) => void;
      mockAuthAndHistory(async (url) => {
        if (url.includes(`/api/messages/history/${itemId}`)) {
          return new Promise((resolve) => {
            resolveDetail = resolve;
          });
        }
        return makeListPayload(itemId);
      });

      const model = await openHistory();
      const detailBtn = model.view.find(`[data-id="${itemId}"]`);
      assert.ok(detailBtn, `[${scenario.name}] detailBtn deve existir`);
      model.dispatch(detailBtn, "click");
      await wait();
      assert.ok(
        resolveDetail,
        `[${scenario.name}] requisição de detalhe deve estar em voo`,
      );

      scenario.invalidate(model);
      await wait();

      resolveDetail({
        ok: true,
        status: 200,
        json: async () => ({
          item: {
            id: itemId,
            subject: "Tardio",
            failureReason: "Tardio",
            blockReason: null,
            attempts: [],
            webhooks: [],
          },
        }),
      });
      await wait();

      const modal = model.view.find("#modal");
      assert.equal(
        Boolean(modal?.open),
        false,
        `[${scenario.name}] modal não deve abrir após resposta tardia`,
      );
      assert.doesNotMatch(
        String(modal?.markup ?? ""),
        /Tardio/,
        `[${scenario.name}] resposta tardia não deve vazar no modal`,
      );
    }
  });
});
