import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createViewState } from "../src/lib/view-state.js";
import { createCRMController } from "../src/lib/crm-controller.js";
import D from "./fixtures/seed.cjs";

// PB-034: aba E-mails › Automações integrada ao catálogo persistido.
describe("Issue #93 [PB-034]: catálogo de regras por evento", () => {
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
  const site = {
    id: randomUUID(),
    name: "Site",
    fixedClassification: "inbound",
  };
  const indicacao = {
    id: randomUUID(),
    name: "Indicação",
    fixedClassification: null,
  };
  const stage = { id: randomUUID(), name: "Primeiro contato", order: 2 };

  function rule(overrides: any = {}) {
    return {
      id: randomUUID(),
      name: "Boas-vindas",
      event: "cadastro",
      eventLabel: "Cadastro",
      originId: site.id,
      originName: "Site",
      originFixedClassification: "inbound",
      classification: "inbound",
      stageId: null,
      stageName: null,
      delayMinutes: 0,
      subject: "Olá, {{nome}}",
      body: "Obrigado por conhecer a Luz da Esperança.",
      status: "rascunho",
      version: 1,
      activatedAt: null,
      pausedAt: null,
      createdAt: "2026-12-29T10:00:00.000Z",
      updatedAt: "2026-12-29T10:00:00.000Z",
      createdByName: "Marina Costa",
      updatedByName: "Marina Costa",
      executions: {
        total: 0,
        byStatus: {},
        lastExecutionAt: null,
      },
      ...overrides,
    };
  }

  function server(
    initial: any[],
    opts: {
      listStatus?: number;
      saveError?: any;
      hold?: Promise<void> | null;
    } = {},
  ) {
    const srv = {
      rules: initial,
      lists: [] as URL[],
      writes: [] as { url: string; method: string; headers: any; body: any }[],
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
      if (url.includes("/api/users"))
        return { ok: true, status: 200, json: async () => ({ users: [] }) };
      if (
        opts.hold &&
        url.startsWith("/api/automation-rules") &&
        (method !== "GET" ||
          (url !== "/api/automation-rules" &&
            !url.startsWith("/api/automation-rules?")))
      )
        await opts.hold;
      if (url.startsWith("/api/automation-rules/options"))
        return {
          ok: true,
          status: 200,
          json: async () => ({
            events: [
              { id: "cadastro", label: "Cadastro" },
              { id: "entrada_etapa", label: "Entrada em Etapa" },
              { id: "contribuicao", label: "Contribuição" },
            ],
            origins: [site, indicacao],
            stages: [stage],
          }),
        };
      if (url.startsWith("/api/automation-rules") && method !== "GET") {
        const body = init.body ? JSON.parse(init.body) : null;
        srv.writes.push({ url, method, headers: init.headers, body });
        if (opts.saveError)
          return {
            ok: false,
            status: opts.saveError.status,
            json: async () => opts.saveError.body,
          };
        if (method === "PATCH" && url.endsWith("/status")) {
          const parts = url.split("/");
          const id = parts[parts.length - 2];
          const target = srv.rules.find((r) => r.id === id);
          const nowIso = "2027-01-02T12:00:00.000Z";
          target.status = body.status;
          target.version += 1;
          if (body.status === "ativa") {
            target.activatedAt = nowIso;
            target.pausedAt = null;
          } else {
            target.pausedAt = nowIso;
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              rule: target,
              cancelledExecutions: body.status === "pausada" ? 2 : 0,
              ...(body.status === "ativa"
                ? { activatedAt: nowIso }
                : { pausedAt: nowIso }),
            }),
          };
        }
        if (method === "DELETE") {
          const id = url.split("/").pop();
          srv.rules = srv.rules.filter((r) => r.id !== id);
          return { ok: true, status: 200, json: async () => ({ id }) };
        }
        if (method === "POST") {
          const created = rule({
            ...body,
            id: randomUUID(),
            eventLabel: body.event,
          });
          srv.rules.push(created);
          return {
            ok: true,
            status: 201,
            json: async () => ({ rule: created }),
          };
        }
        const id = url.split("/").pop();
        const target = srv.rules.find((r) => r.id === id);
        const wasActive = target.status === "ativa";
        Object.assign(target, body, {
          version: target.version + 1,
          status: wasActive ? "rascunho" : target.status,
        });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            rule: target,
            cancelledExecutions: 1,
            returnedToDraft: wasActive,
          }),
        };
      }
      if (url.startsWith("/api/automation-rules/")) {
        const id = url.split("/").pop();
        const target = srv.rules.find((r) => r.id === id);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            rule: target,
            recentExecutions: [
              {
                id: randomUUID(),
                contactId: randomUUID(),
                contactName: "Ana Souza",
                ruleVersion: 1,
                status: "bloqueada",
                reason: "opt_out",
                scheduledFor: "2026-12-29T12:00:00.000Z",
                executedAt: null,
                createdAt: "2026-12-29T11:00:00.000Z",
              },
            ],
          }),
        };
      }
      if (url.startsWith("/api/automation-rules")) {
        srv.lists.push(new URL(url, "http://localhost"));
        if (opts.listStatus === 503)
          return {
            ok: false,
            status: 503,
            json: async () => ({
              error: "Banco não configurado.",
              code: "DATABASE_NOT_CONFIGURED",
            }),
          };
        return {
          ok: true,
          status: 200,
          json: async () => ({ rules: srv.rules }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }) as any;
    return srv;
  }

  async function openTab() {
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
      model.view.find('[data-action="email-tab"][data-id="automations"]'),
      "click",
    );
    await wait();
    return model;
  }
  const main = (model: any) => model.view.find("#main")?.textContent || "";

  test("exibe regras por evento com status, condições, atraso e histórico resumido", async () => {
    const draft = rule();
    const active = rule({
      name: "Acompanhamento",
      event: "entrada_etapa",
      eventLabel: "Entrada em Etapa",
      originId: null,
      originName: null,
      classification: null,
      stageId: stage.id,
      stageName: stage.name,
      delayMinutes: 2880,
      status: "ativa",
      version: 3,
      executions: {
        total: 5,
        byStatus: { enviada: 3, agendada: 1, bloqueada: 1 },
        lastExecutionAt: "2026-12-29T15:00:00.000Z",
      },
    });
    const paused = rule({
      name: "Agradecimento",
      event: "contribuicao",
      eventLabel: "Contribuição",
      status: "pausada",
      delayMinutes: 90,
    });
    server([draft, active, paused]);
    const model = await openTab();
    const text = main(model);
    assert.match(text, /Boas-vindas/);
    assert.match(text, /Rascunho/);
    assert.match(text, /Site · Inbound/);
    assert.match(text, /Envio imediato/);
    assert.match(text, /Entrada em Etapa/);
    assert.match(
      text,
      /Todas as origens · Inbound e Outbound · Primeiro contato/,
    );
    assert.match(text, /Após 2 dias/);
    assert.match(text, /Versão 3/);
    assert.match(text, /5 execuções: 1 agendada · 3 enviadas · 1 bloqueada/);
    assert.match(text, /Pausada/);
    assert.match(text, /Após 90 minutos/);
    assert.match(text, /Nenhuma execução registrada/);
    assert.doesNotMatch(text, /Os envios são simulados/);
    assert.ok(
      model.view.find(
        `[data-action="automation-rule-delete"][data-id="${draft.id}"]`,
      ),
    );
    assert.equal(
      model.view.find(
        `[data-action="automation-rule-delete"][data-id="${active.id}"]`,
      ),
      null,
    );
  });

  test("filtros por evento, situação e busca vão para o servidor", async () => {
    const srv = server([rule()]);
    const model = await openTab();
    const event = model.view.find('select[name="automationEvent"]');
    event.value = "contribuicao";
    model.dispatch(event, "change");
    await wait();
    const status = model.view.find('select[name="automationStatus"]');
    status.value = "ativa";
    model.dispatch(status, "change");
    await wait();
    const search = model.view.find("#search");
    search.value = "agradec";
    model.dispatch(search, "input");
    await wait();
    const last = srv.lists.at(-1)!;
    assert.equal(last.searchParams.get("event"), "contribuicao");
    assert.equal(last.searchParams.get("status"), "ativa");
    assert.equal(last.searchParams.get("q"), "agradec");
  });

  test("cria regra de entrada em etapa com filtros e atraso convertidos para minutos", async () => {
    const srv = server([]);
    const model = await openTab();
    model.dispatch(
      model.view.find('[data-action="automation-rule-new"]'),
      "click",
    );
    await wait();
    const form = model.view.find("#modal-form");
    form.find('[name="name"]').value = "Acompanhamento";
    form.find('[name="event"]').value = "entrada_etapa";
    model.dispatch(form.find('[name="event"]'), "change");
    form.find('[name="originId"]').value = indicacao.id;
    model.dispatch(form.find('[name="originId"]'), "change");
    form.find('[name="classification"]').value = "outbound";
    form.find('[name="stageId"]').value = stage.id;
    form.find('[name="delay"]').value = "2";
    form.find('[name="unit"]').value = "60";
    form.find('[name="subject"]').value = "Vamos conversar, {{nome}}?";
    form.find('[name="body"]').value = "Olá!";
    model.dispatch(form, "submit");
    await wait();
    const [write] = srv.writes;
    assert.equal(write.method, "POST");
    assert.ok(write.headers["Idempotency-Key"]);
    assert.deepEqual(write.body, {
      name: "Acompanhamento",
      event: "entrada_etapa",
      originId: indicacao.id,
      classification: "outbound",
      stageId: stage.id,
      delayMinutes: 120,
      subject: "Vamos conversar, {{nome}}?",
      body: "Olá!",
    });
    assert.equal(model.view.find("#modal").open, false);
    assert.match(model.view.find("#toasts")?.textContent || "", /rascunho/);
    assert.match(main(model), /Acompanhamento/);
  });

  test("origem com classificação fixa trava a classificação e etapa só aparece em Entrada em Etapa", async () => {
    server([]);
    const model = await openTab();
    model.dispatch(
      model.view.find('[data-action="automation-rule-new"]'),
      "click",
    );
    await wait();
    const form = model.view.find("#modal-form");
    assert.equal(form.find('[name="stageId"]').disabled, true);
    form.find('[name="originId"]').value = site.id;
    model.dispatch(form.find('[name="originId"]'), "change");
    assert.equal(form.find('[name="classification"]').disabled, true);
    assert.equal(form.find('[name="classification"]').value, "inbound");
    form.find('[name="event"]').value = "entrada_etapa";
    model.dispatch(form.find('[name="event"]'), "change");
    assert.equal(form.find('[name="stageId"]').disabled, false);
  });

  test("edição envia expectedVersion e informa retorno a rascunho de regra ativa", async () => {
    const active = rule({ status: "ativa", version: 4 });
    const srv = server([active]);
    const model = await openTab();
    model.dispatch(
      model.view.find(
        `[data-action="automation-rule-edit"][data-id="${active.id}"]`,
      ),
      "click",
    );
    await wait();
    const form = model.view.find("#modal-form");
    assert.equal(form.find('[name="name"]').value, "Boas-vindas");
    form.find('[name="name"]').value = "Boas-vindas v2";
    model.dispatch(form, "submit");
    await wait();
    const [write] = srv.writes;
    assert.equal(write.method, "PATCH");
    assert.equal(write.url, `/api/automation-rules/${active.id}`);
    assert.equal(write.body.expectedVersion, 4);
    assert.equal(write.body.name, "Boas-vindas v2");
    assert.match(
      model.view.find("#toasts")?.textContent || "",
      /devolvida a rascunho/,
    );
  });

  test("erro do servidor aparece no campo correspondente sem fechar o formulário", async () => {
    server([], {
      saveError: {
        status: 400,
        body: {
          error: "Defina o atraso em minutos inteiros.",
          code: "INVALID_DELAY",
        },
      },
    });
    const model = await openTab();
    model.dispatch(
      model.view.find('[data-action="automation-rule-new"]'),
      "click",
    );
    await wait();
    const form = model.view.find("#modal-form");
    form.find('[name="name"]').value = "Teste";
    form.find('[name="subject"]').value = "Olá";
    form.find('[name="body"]').value = "Corpo";
    model.dispatch(form, "submit");
    await wait();
    assert.equal(model.view.find("#modal").open, true);
    assert.match(model.view.find("#err-delay")?.textContent || "", /atraso/);
  });

  test("histórico da regra mostra execuções recentes; exclusão pede confirmação", async () => {
    const draft = rule();
    const srv = server([draft]);
    const model = await openTab();
    model.dispatch(
      model.view.find(
        `[data-action="automation-rule-detail"][data-id="${draft.id}"]`,
      ),
      "click",
    );
    await wait();
    const modalText = model.view.find("#modal")?.textContent || "";
    assert.match(modalText, /Histórico de execuções/);
    assert.match(modalText, /Ana Souza/);
    assert.match(modalText, /Bloqueada/);
    assert.match(modalText, /opt_out/);
    model.dispatch(model.view.find('#modal [data-action="close"]'), "click");
    await wait();
    model.dispatch(
      model.view.find(
        `[data-action="automation-rule-delete"][data-id="${draft.id}"]`,
      ),
      "click",
    );
    await wait();
    assert.equal(srv.writes.length, 0);
    model.dispatch(
      model.view.find('#modal [data-action="automation-rule-delete-confirm"]'),
      "click",
    );
    await wait();
    assert.equal(srv.writes[0].method, "DELETE");
    assert.doesNotMatch(main(model), /Boas-vindas/);
  });

  test("sem banco configurado mantém as automações de demonstração", async () => {
    server([], { listStatus: 503 });
    const model = await openTab();
    const text = main(model);
    assert.match(text, /Os envios são simulados/);
    assert.equal(model.view.find('select[name="automationEvent"]'), null);
    assert.ok(model.view.find('[data-action="automation-new"]'));
  });
  function deferred() {
    let release!: () => void;
    const promise = new Promise<void>((r) => (release = r));
    return { promise, release };
  }

  test("origem com classificação fixa envia a classificação mesmo com o select desabilitado", async () => {
    const srv = server([]);
    const model = await openTab();
    model.dispatch(
      model.view.find('[data-action="automation-rule-new"]'),
      "click",
    );
    await wait();
    const form = model.view.find("#modal-form");
    form.find('[name="name"]').value = "Boas-vindas do site";
    form.find('[name="originId"]').value = site.id;
    model.dispatch(form.find('[name="originId"]'), "change");
    form.find('[name="subject"]').value = "Olá, {{nome}}";
    form.find('[name="body"]').value = "Obrigado!";
    model.dispatch(form, "submit");
    await wait();
    assert.equal(srv.writes[0].body.originId, site.id);
    assert.equal(srv.writes[0].body.classification, "inbound");
  });

  test("respostas tardias não abrem modal nem toast após navegar, fechar ou sair", async () => {
    const active = rule();
    const gate = deferred();
    const opts: any = { hold: gate.promise };
    const srv = server([active], opts);
    const model = await openTab();
    const modalOpen = () => model.view.find("#modal").open;

    // Histórico pendente + navegação para outra página.
    model.dispatch(
      model.view.find(
        `[data-action="automation-rule-detail"][data-id="${active.id}"]`,
      ),
      "click",
    );
    await wait();
    model.dispatch(
      model.view.find('[data-action="nav"][data-id="dashboard"]'),
      "click",
    );
    gate.release();
    await wait();
    assert.equal(modalOpen(), false);

    // Opções do formulário pendentes + troca de aba.
    const gate2 = deferred();
    opts.hold = gate2.promise;
    model.dispatch(
      model.view.find('[data-action="nav"][data-id="emails"]'),
      "click",
    );
    await wait();
    model.dispatch(
      model.view.find('[data-action="email-tab"][data-id="automations"]'),
      "click",
    );
    await wait();
    model.dispatch(
      model.view.find('[data-action="automation-rule-new"]'),
      "click",
    );
    await wait();
    model.dispatch(
      model.view.find('[data-action="email-tab"][data-id="messages"]'),
      "click",
    );
    gate2.release();
    await wait();
    assert.equal(modalOpen(), false);

    // Exclusão pendente + logout: sem toast nem nova sessão afetada.
    const gate3 = deferred();
    opts.hold = gate3.promise;
    model.dispatch(
      model.view.find('[data-action="email-tab"][data-id="automations"]'),
      "click",
    );
    await wait();
    model.dispatch(
      model.view.find(
        `[data-action="automation-rule-delete"][data-id="${active.id}"]`,
      ),
      "click",
    );
    await wait();
    opts.hold = gate3.promise;
    model.dispatch(
      model.view.find('#modal [data-action="automation-rule-delete-confirm"]'),
      "click",
    );
    await wait();
    const toastsBefore = model.view.find("#toasts")?.textContent || "";
    model.dispatch(model.view.find('[data-action="logout"]'), "click");
    gate3.release();
    await wait();
    assert.equal(modalOpen(), false);
    assert.doesNotMatch(
      (model.view.find("#toasts")?.textContent || "").replace(toastsBefore, ""),
      /Regra excluída/,
    );
    assert.equal(srv.writes.at(-1)!.method, "DELETE");
  });

  test("histórico pendente é descartado quando o modal é fechado", async () => {
    const draft = rule();
    const gate = deferred();
    server([draft], { hold: gate.promise });
    const model = await openTab();
    // Abre e fecha um modal qualquer antes da resposta chegar.
    model.dispatch(
      model.view.find(
        `[data-action="automation-rule-detail"][data-id="${draft.id}"]`,
      ),
      "click",
    );
    await wait();
    model.dispatch(
      model.view.find(
        `[data-action="automation-rule-delete"][data-id="${draft.id}"]`,
      ),
      "click",
    );
    await wait();
    model.dispatch(model.view.find('#modal [data-action="close"]'), "click");
    gate.release();
    await wait();
    assert.equal(model.view.find("#modal").open, false);
  });

  test("convive com o painel pós-cadastro e o editor das regras (#97/#98)", async () => {
    server([rule()]);
    const model = await openTab();
    const text = main(model);
    assert.match(text, /Tratamento pós-cadastro/);
    assert.match(text, /Boas-vindas/);
    const source = readFileSync(
      new URL("../src/lib/crm-controller.js", import.meta.url),
      "utf8",
    );
    assert.match(
      source,
      /import \{ createRuleEditor \} from "\.\/post-registration-editor\.js"/,
    );
    for (const action of [
      "rule-new",
      "rule-edit",
      "rule-save",
      "rule-save-replay",
      "rule-replace",
    ])
      assert.ok(source.includes(`case "${action}":`), action);
  });

  test("ativação explícita exibe aviso não retroativo e pausa informa envios cancelados (PB-036)", async () => {
    const draft = rule({ status: "rascunho", version: 2 });
    const srv = server([draft]);
    const model = await openTab();

    // 1. Revisar e ativar
    model.dispatch(
      model.view.find(
        `[data-action="automation-rule-review"][data-id="${draft.id}"]`,
      ),
      "click",
    );
    await wait();
    const reviewText = model.view.find("#modal")?.textContent || "";
    assert.match(reviewText, /Revisar e ativar automação/);
    assert.match(reviewText, /nunca recebem disparo retroativo/);
    assert.equal(srv.writes.length, 0);

    model.dispatch(
      model.view.find('#modal [data-action="automation-rule-activate-confirm"]'),
      "click",
    );
    await wait();
    assert.equal(srv.writes.length, 1);
    assert.equal(srv.writes[0].method, "PATCH");
    assert.equal(srv.writes[0].url, `/api/automation-rules/${draft.id}/status`);
    assert.ok(srv.writes[0].headers["Idempotency-Key"]);
    assert.deepEqual(srv.writes[0].body, {
      status: "ativa",
      expectedVersion: 2,
    });
    assert.match(
      model.view.find("#toasts")?.textContent || "",
      /somente para novos eventos/,
    );
    assert.ok(
      model.view.find(
        `[data-action="automation-rule-pause"][data-id="${draft.id}"]`,
      ),
    );

    // 2. Pausar regra ativa
    model.dispatch(
      model.view.find(
        `[data-action="automation-rule-pause"][data-id="${draft.id}"]`,
      ),
      "click",
    );
    await wait();
    assert.match(
      model.view.find("#modal")?.textContent || "",
      /cancela automaticamente todos os envios ainda agendados/,
    );
    model.dispatch(
      model.view.find('#modal [data-action="automation-rule-pause-confirm"]'),
      "click",
    );
    await wait();
    assert.equal(srv.writes.length, 2);
    assert.deepEqual(srv.writes[1].body, {
      status: "pausada",
      expectedVersion: 3,
    });
    assert.match(
      model.view.find("#toasts")?.textContent || "",
      /2 envios agendados cancelados/,
    );
    assert.ok(
      model.view.find(
        `[data-action="automation-rule-review"][data-id="${draft.id}"]`,
      ),
    );
  });

  test("alteração de status em voo é descartada após logout sem vazar toast (PB-036)", async () => {
    const draft = rule({ status: "rascunho", version: 1 });
    const gate = deferred();
    server([draft], { hold: gate.promise });
    const model = await openTab();

    model.dispatch(
      model.view.find(
        `[data-action="automation-rule-review"][data-id="${draft.id}"]`,
      ),
      "click",
    );
    await wait();
    model.dispatch(
      model.view.find('#modal [data-action="automation-rule-activate-confirm"]'),
      "click",
    );
    await wait();
    const toastsBefore = model.view.find("#toasts")?.textContent || "";
    model.dispatch(model.view.find('[data-action="logout"]'), "click");
    gate.release();
    await wait();
    assert.doesNotMatch(
      (model.view.find("#toasts")?.textContent || "").replace(toastsBefore, ""),
      /Regra ativada/,
    );
  });
});
