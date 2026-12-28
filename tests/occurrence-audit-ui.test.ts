import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createViewState } from "../src/lib/view-state.js";
import { createCRMController } from "../src/lib/crm-controller.js";
import D from "./fixtures/seed.cjs";

describe("Issue #85 [PB-033]: UI de Auditoria da Ocorrência por Destinatário", () => {
  let originalLocalStorage: any;
  let originalFetch: any;
  const models: any[] = [];

  beforeEach(() => {
    originalLocalStorage = globalThis.localStorage;
    originalFetch = globalThis.fetch;
    const state = D.createEmptyState();
    const storage: Record<string, string> = {
      "luz-crm-v1": JSON.stringify(state),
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
  const OCC_ID = "11111111-1111-4111-8111-111111111111";
  const MSG_ID = "22222222-2222-4222-8222-222222222222";

  function makeAuditPayload(overrides: Record<string, any> = {}) {
    return {
      occurrence: {
        id: OCC_ID,
        campaignId: "33333333-3333-4333-8333-333333333333",
        campaignSubject: "Campanha Solidária",
        campaignType: "unica",
        versionId: "44444444-4444-4444-8444-444444444444",
        versionNumber: 1,
        versionSubject: "Campanha Solidária",
        agendaId: "55555555-5555-4555-8555-555555555555",
        scheduleType: "unico",
        timeZone: "America/Sao_Paulo",
        competence: "2026-12-21",
        scheduledFor: "2026-12-21T12:00:00.000Z",
        executedAt: "2026-12-21T12:01:00.000Z",
        status: "executada",
        statusLabel: "Executada",
        ignoredReason: null,
        attempts: 1,
      },
      items: [
        {
          id: MSG_ID,
          contactId: null,
          campaignRecipientId: null,
          recipientName: "Ana Bloqueada",
          recipientEmail: "ana@exemplo.org",
          status: "bloqueado",
          statusLabel: "Bloqueado",
          justificationType: "bloqueio",
          justificationCode: "opt_out",
          formalJustification:
            "Opt-out vigente — contato descadastrado para recebimento de e-mails.",
          blockReason: "opt_out",
          failureReason: null,
          providerErrorCode: null,
          provider: null,
          providerMessageId: null,
          totalAttempts: 0,
          sentAt: "2026-12-21T12:01:00.000Z",
          acceptedAt: null,
          deliveredAt: null,
          blockedAt: "2026-12-21T12:01:00.000Z",
          failedAt: null,
          lastAttemptAt: null,
        },
        {
          id: "66666666-6666-4666-8666-666666666666",
          contactId: null,
          campaignRecipientId: null,
          recipientName: "Bruno Falha",
          recipientEmail: "bruno@exemplo.org",
          status: "falha",
          statusLabel: "Falha",
          justificationType: "falha",
          justificationCode: "SMTP_550",
          formalJustification:
            "550 5.1.1 Mailbox unavailable (código SMTP_550)",
          blockReason: null,
          failureReason: "550 5.1.1 Mailbox unavailable",
          providerErrorCode: "SMTP_550",
          provider: "resend",
          providerMessageId: null,
          totalAttempts: 2,
          sentAt: "2026-12-21T12:01:00.000Z",
          acceptedAt: null,
          deliveredAt: null,
          blockedAt: null,
          failedAt: "2026-12-21T12:02:00.000Z",
          lastAttemptAt: "2026-12-21T12:02:00.000Z",
        },
      ],
      pagination: { page: 1, pageSize: 20, total: 2, totalPages: 1 },
      totals: {
        total: 4,
        pendente: 0,
        aceito: 1,
        entregue: 1,
        bloqueado: 1,
        falha: 1,
      },
      ...overrides,
    };
  }

  function mockApis(
    auditHandler: (url: string, init?: any) => Promise<any>,
    detailHandler?: (url: string, init?: any) => Promise<any>,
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
      if (url.includes("/api/messages/occurrences/")) {
        return auditHandler(url, init);
      }
      if (url.includes(`/api/messages/history/${MSG_ID}`) && detailHandler) {
        return detailHandler(url, init);
      }
      if (url.includes("/api/messages/history")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            items: [
              {
                id: MSG_ID,
                sentAt: "2026-12-21T12:01:00.000Z",
                acceptedAt: null,
                deliveredAt: null,
                blockedAt: "2026-12-21T12:01:00.000Z",
                failedAt: null,
                lastAttemptAt: null,
                channel: "email",
                channelLabel: "E-mail",
                originType: "campanha",
                originLabel: "Campanha",
                originDetail: "Campanha Solidária · v1 · 2026-12-21",
                subject: "Campanha Solidária",
                recipientName: "Ana Bloqueada",
                recipientEmail: "ana@exemplo.org",
                senderName: "Luz da Esperança",
                senderEmail: "contato@luz.org",
                requestedByName: "Admin",
                status: "bloqueado",
                statusLabel: "Bloqueado",
                totalAttempts: 0,
                provider: null,
                blockReason: "opt_out",
                failureReason: null,
                providerErrorCode: null,
                campaignId: "33333333-3333-4333-8333-333333333333",
                occurrenceId: OCC_ID,
                occurrenceCompetence: "2026-12-21",
                receiptId: null,
                receiptCode: null,
                contactId: null,
              },
            ],
            pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
            totals: {
              total: 1,
              pendente: 0,
              aceito: 0,
              entregue: 0,
              bloqueado: 1,
              falha: 0,
            },
            sender: {
              name: "Luz da Esperança",
              email: "contato@luz.org",
              institutionName: "Luz da Esperança",
            },
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }) as any;
  }

  function mountController() {
    const model = createViewState(() => {});
    models.push(model);
    createCRMController(model);
    return model;
  }

  async function openHistoryTab(model: any) {
    model.dispatch(
      model.view.find('[data-action="nav"][data-id="emails"]'),
      "click",
    );
    await wait(30);
    model.dispatch(
      model.view.find('[data-action="email-tab"][data-id="history"]'),
      "click",
    );
    await wait(50);
  }

  test("abre auditoria da ocorrência, exibe justificativas formais e filtra por estado", async () => {
    const requestedUrls: string[] = [];
    mockApis(async (url) => {
      requestedUrls.push(url);
      if (url.includes("status=falha")) {
        const payload = makeAuditPayload();
        payload.items = payload.items.filter((i: any) => i.status === "falha");
        payload.pagination.total = 1;
        return { ok: true, status: 200, json: async () => payload };
      }
      return { ok: true, status: 200, json: async () => makeAuditPayload() };
    });

    const model = mountController();
    await wait(50);
    await openHistoryTab(model);

    model.dispatch(
      model.view.find(`[data-action="occurrence-audit"][data-id="${OCC_ID}"]`),
      "click",
    );
    await wait(60);

    const modal = model.view.find("#modal");
    assert.equal(modal.open, true);
    assert.match(
      modal.markup,
      /Auditoria da ocorr(?:&#xea;|ê)ncia por destinat(?:&#xe1;|á)rio/,
    );
    assert.match(modal.markup, /Opt-out vigente/);
    assert.match(modal.markup, /SMTP_550/);

    // Filtra por estado "falha"
    model.dispatch(
      modal.find('[data-action="occurrence-audit-status"][data-id="falha"]'),
      "click",
    );
    await wait(60);

    assert.ok(requestedUrls.some((u) => u.includes("status=falha")));
    assert.match(modal.markup, /Bruno Falha/);
    assert.doesNotMatch(modal.markup, /Ana Bloqueada/);
  });

  test("escapa XSS nos campos renderizados do modal de auditoria", async () => {
    mockApis(async () => ({
      ok: true,
      status: 200,
      json: async () =>
        makeAuditPayload({
          occurrence: {
            ...makeAuditPayload().occurrence,
            campaignSubject: '<img src=x onerror="alert(1)">',
          },
          items: [
            {
              ...makeAuditPayload().items[0],
              recipientName: "<script>evil()</script>",
              formalJustification: '<svg onload="xss()">Motivo malicioso',
            },
          ],
        }),
    }));

    const model = mountController();
    await wait(50);
    await openHistoryTab(model);

    model.dispatch(
      model.view.find(`[data-action="occurrence-audit"][data-id="${OCC_ID}"]`),
      "click",
    );
    await wait(60);

    const html = model.view.find("#modal").markup;
    assert.doesNotMatch(html, /<script>evil\(\)<\/script>/);
    assert.doesNotMatch(html, /<img src=x onerror=/);
    assert.doesNotMatch(html, /<svg onload=/);
    assert.match(html, /&lt;script&gt;evil\(\)&lt;\/script&gt;/);
  });

  test("invalida requisição em voo de auditoria em close, cancel, logout, email-tab e navigate", async () => {
    const flows = [
      "close",
      "cancel",
      "logout",
      "email-tab",
      "navigate",
    ] as const;

    for (const flow of flows) {
      let resolveAudit!: (v: any) => void;
      mockApis(
        () =>
          new Promise((resolve) => {
            resolveAudit = resolve;
          }),
      );

      const model = mountController();
      await wait(40);
      await openHistoryTab(model);

      const modal = model.view.find("#modal");
      model.dispatch(
        model.view.find(
          `[data-action="occurrence-audit"][data-id="${OCC_ID}"]`,
        ),
        "click",
      );
      await wait(20);

      if (flow === "close") {
        model.dispatch(modal.find('[data-action="close"]'), "click");
      } else if (flow === "cancel") {
        model.dispatch(modal, "cancel");
        modal.close();
      } else if (flow === "logout") {
        model.dispatch(model.view.find('[data-action="logout"]'), "click");
      } else if (flow === "email-tab") {
        model.dispatch(
          model.view.find('[data-action="email-tab"][data-id="messages"]'),
          "click",
        );
      } else if (flow === "navigate") {
        model.dispatch(
          model.view.find('[data-action="nav"][data-id="contacts"]'),
          "click",
        );
      }
      await wait(20);

      resolveAudit({
        ok: true,
        status: 200,
        json: async () =>
          makeAuditPayload({
            items: [
              {
                ...makeAuditPayload().items[0],
                recipientName: "Destinatario Tardio Invalido",
              },
            ],
          }),
      });
      await wait(40);

      assert.doesNotMatch(
        modal.markup,
        /Destinatario Tardio Invalido/,
        `Resposta tardia não deve sobrescrever o modal após ${flow}`,
      );
      if (flow === "close" || flow === "logout") {
        assert.equal(modal.open, false, `Modal não deve reabrir após ${flow}`);
      }
    }
  });

  test("executa busca textual (occurrenceAuditQuery), paginação (prev/next) e abre message-history-detail a partir do modal", async () => {
    const requestedAuditUrls: string[] = [];
    const requestedDetailUrls: string[] = [];

    mockApis(
      async (url) => {
        requestedAuditUrls.push(url);
        const parsed = new URL(url, "http://localhost");
        const page = Number(parsed.searchParams.get("page") || "1");
        const q = parsed.searchParams.get("q") || "";

        if (q === "bruno") {
          const payload = makeAuditPayload();
          payload.items = payload.items.filter((i: any) =>
            i.recipientEmail.includes("bruno"),
          );
          payload.pagination = { page: 1, pageSize: 20, total: 1, totalPages: 1 };
          return { ok: true, status: 200, json: async () => payload };
        }

        if (page === 2) {
          const payload = makeAuditPayload({
            items: [makeAuditPayload().items[1]],
            pagination: { page: 2, pageSize: 1, total: 2, totalPages: 2 },
          });
          return { ok: true, status: 200, json: async () => payload };
        }

        return {
          ok: true,
          status: 200,
          json: async () =>
            makeAuditPayload({
              items: [makeAuditPayload().items[0]],
              pagination: { page: 1, pageSize: 1, total: 2, totalPages: 2 },
            }),
        };
      },
      async (url) => {
        requestedDetailUrls.push(url);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            item: {
              id: MSG_ID,
              sentAt: "2026-12-21T12:01:00.000Z",
              acceptedAt: null,
              deliveredAt: null,
              blockedAt: "2026-12-21T12:01:00.000Z",
              failedAt: null,
              lastAttemptAt: null,
              channel: "email",
              channelLabel: "E-mail",
              originType: "campanha",
              originLabel: "Campanha",
              originDetail: "Campanha Solidária · v1 · 2026-12-21",
              subject: "Campanha Solidária",
              recipientName: "Ana Bloqueada",
              recipientEmail: "ana@exemplo.org",
              senderName: "Luz da Esperança",
              senderEmail: "contato@luz.org",
              requestedByName: "Admin",
              status: "bloqueado",
              statusLabel: "Bloqueado",
              totalAttempts: 0,
              provider: null,
              blockReason: "opt_out",
              failureReason: null,
              providerErrorCode: null,
              occurrenceId: OCC_ID,
              occurrenceCompetence: "2026-12-21",
              attempts: [],
              webhooks: [],
            },
          }),
        };
      },
    );

    const model = mountController();
    await wait(50);
    await openHistoryTab(model);

    model.dispatch(
      model.view.find(`[data-action="occurrence-audit"][data-id="${OCC_ID}"]`),
      "click",
    );
    await wait(60);

    const modal = model.view.find("#modal");
    assert.match(modal.markup, /Ana Bloqueada/);
    assert.match(modal.markup, /P(?:&#xe1;|á)gina 1 de 2/);

    // Paginação: Próxima página (page=2)
    model.dispatch(
      modal.find('[data-action="occurrence-audit-next"]'),
      "click",
    );
    await wait(60);
    assert.ok(requestedAuditUrls.some((u) => u.includes("page=2")));
    assert.match(modal.markup, /Bruno Falha/);
    assert.match(modal.markup, /P(?:&#xe1;|á)gina 2 de 2/);

    // Paginação: Página anterior (page=1)
    model.dispatch(
      modal.find('[data-action="occurrence-audit-prev"]'),
      "click",
    );
    await wait(60);
    assert.match(modal.markup, /Ana Bloqueada/);
    assert.match(modal.markup, /P(?:&#xe1;|á)gina 1 de 2/);

    // Busca textual (#occurrence-audit-filter-form / occurrenceAuditQuery)
    const filterForm = modal.find("#occurrence-audit-filter-form");
    const queryInput = filterForm.find('[name="occurrenceAuditQuery"]');
    queryInput.value = "bruno";
    model.dispatch(filterForm, "submit");
    await wait(60);

    assert.ok(requestedAuditUrls.some((u) => u.includes("q=bruno")));
    assert.match(modal.markup, /Bruno Falha/);
    assert.doesNotMatch(modal.markup, /Ana Bloqueada/);

    // Limpa filtros para voltar à página 1 com Ana Bloqueada (MSG_ID)
    model.dispatch(
      modal.find('[data-action="occurrence-audit-clear"]'),
      "click",
    );
    await wait(60);
    assert.match(modal.markup, /Ana Bloqueada/);

    // Navega para message-history-detail a partir do modal de auditoria
    model.dispatch(
      modal.find(`[data-action="message-history-detail"][data-id="${MSG_ID}"]`),
      "click",
    );
    await wait(60);

    assert.equal(requestedDetailUrls.length, 1);
    assert.ok(requestedDetailUrls[0].includes(`/api/messages/history/${MSG_ID}`));
    assert.match(modal.markup, /Detalhes do envio/);
    assert.match(modal.markup, /data-action="occurrence-audit"/);
  });

  test("exibe erro 500 e 503 sem fallback de demonstração indevido", async () => {
    for (const status of [500, 503] as const) {
      mockApis(async () => ({
        ok: false,
        status,
        json: async () => ({
          error:
            status === 503
              ? "Banco de dados não configurado."
              : "Falha interna ao carregar auditoria.",
          code: status === 503 ? "DATABASE_NOT_CONFIGURED" : "INTERNAL_ERROR",
        }),
      }));

      const model = mountController();
      await wait(50);
      await openHistoryTab(model);

      model.dispatch(
        model.view.find(`[data-action="occurrence-audit"][data-id="${OCC_ID}"]`),
        "click",
      );
      await wait(60);

      const modal = model.view.find("#modal");
      assert.equal(modal.open, true);
      assert.match(modal.markup, /role="alert"/);
      assert.match(modal.markup, /Erro ao carregar auditoria/i);
      assert.match(modal.markup, /data-action="occurrence-audit-retry"/);
      assert.doesNotMatch(modal.markup, /modo demonstra/i);
      assert.doesNotMatch(modal.markup, /Ana Bloqueada|Bruno Falha/);
    }
  });
});
