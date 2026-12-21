import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createViewState } from "../src/lib/view-state.js";
import { createCRMController } from "../src/lib/crm-controller.js";
import D from "./fixtures/seed.cjs";

describe("Issue #77 [PB-025]: UI de importação assíncrona CSV/XLSX", () => {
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

  test("envia upload multipart com Idempotency-Key e exibe relatório linha a linha filtrável", async () => {
    const listId = randomUUID();
    const importId = randomUUID();
    let uploadedIdempotencyKey: string | null = null;
    const requestedUrls: string[] = [];

    const listObj = {
      id: listId,
      name: "Doadores Natal",
      category: "Campanhas",
      description: "Lista principal",
      status: "ativa",
      archivedAt: null,
      createdAt: "2026-12-20T10:00:00.000Z",
      updatedAt: "2026-12-20T10:00:00.000Z",
      contactCount: 2,
    };

    const batchObj = {
      id: importId,
      listId,
      listName: listObj.name,
      fileId: randomUUID(),
      fileName: "lote.csv",
      fileSizeBytes: 120,
      status: "concluida",
      totalLines: 3,
      processed: 3,
      imported: 1,
      duplicates: 1,
      invalid: 1,
      attempts: 1,
      createdAt: "2026-12-21T10:00:00.000Z",
      startedAt: "2026-12-21T10:00:01.000Z",
      finishedAt: "2026-12-21T10:00:02.000Z",
      lastError: null,
    };

    const allLines = [
      {
        id: randomUUID(),
        lineNumber: 2,
        status: "importado",
        contactId: randomUUID(),
        reason: null,
        rawData: { nome: "Ana Clara", email: "ana@exemplo.org" },
        createdAt: "2026-12-21T10:00:01.000Z",
      },
      {
        id: randomUUID(),
        lineNumber: 3,
        status: "duplicado",
        contactId: null,
        reason: "Contato já cadastrado com este e-mail.",
        rawData: { nome: "Ana Repetida", email: "ana@exemplo.org" },
        createdAt: "2026-12-21T10:00:01.000Z",
      },
      {
        id: randomUUID(),
        lineNumber: 4,
        status: "invalido",
        contactId: null,
        reason: "E-mail inválido.",
        rawData: { nome: "Sem Email", email: "invalido" },
        createdAt: "2026-12-21T10:00:01.000Z",
      },
    ];

    (globalThis as any).fetch = async (input: string, init?: any) => {
      const url = String(input);
      const method = init?.method || "GET";
      requestedUrls.push(`${method} ${url}`);

      if (url.includes("/api/auth/session")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            user: {
              id: randomUUID(),
              name: "Marina Costa",
              email: "marina@exemplo.org",
              profile: "administrador",
            },
          }),
        };
      }
      if (url.includes("/api/users")) {
        return { ok: true, status: 200, json: async () => ({ users: [] }) };
      }
      if (url.includes(`/api/lists/${listId}/imports`) && method === "POST") {
        uploadedIdempotencyKey = init?.headers?.["Idempotency-Key"] ?? null;
        return {
          ok: true,
          status: 202,
          json: async () => ({ import: batchObj }),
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
        return {
          ok: true,
          status: 200,
          json: async () => ({ lists: [listObj] }),
        };
      }
      if (url.includes(`/api/importacoes/${importId}/linhas`)) {
        const parsedUrl = new URL(url, "http://localhost");
        const st = parsedUrl.searchParams.get("status") || "";
        const filtered = st
          ? allLines.filter((l) => l.status === st)
          : allLines;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            importId,
            status: "concluida",
            totals: {
              totalLines: 3,
              processed: 3,
              imported: 1,
              duplicates: 1,
              invalid: 1,
            },
            lines: filtered,
            total: filtered.length,
            page: 1,
            pageSize: 25,
            totalPages: 1,
          }),
        };
      }
      if (url.includes(`/api/importacoes/${importId}`)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ import: batchObj }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const model = createViewState(() => {});
    models.push(model);
    createCRMController(model);
    await wait();

    // Abre Listas e depois o detalhe da lista persistida
    const listsNav = model.view.find('[data-action="nav"][data-id="lists"]')!;
    model.dispatch(listsNav, "click");
    await wait();

    const detailBtn = model.view.find(`[data-action="list-detail"][data-id="${listId}"]`)!;
    assert.ok(detailBtn, "Botão de detalhe da lista deve existir");
    model.dispatch(detailBtn, "click");
    await wait();

    // Botão de importar CSV / Excel visível no detalhe da lista persistida
    const importBtn = model.view.find(`[data-action="import"][data-id="${listId}"]`)!;
    assert.ok(importBtn, "Botão Importar CSV / Excel deve estar visível");
    model.dispatch(importBtn, "click");
    await wait();

    const form = model.view.find("#modal-form")!;
    const fileInput = form.find('[name="file"]') as any;
    const csvBlob = new Blob(["nome,email\nAna Clara,ana@exemplo.org\n"], {
      type: "text/csv",
    });
    Object.defineProperty(csvBlob, "name", { value: "lote.csv" });
    fileInput.state.files = [csvBlob];

    model.dispatch(form, "submit");
    await wait();

    assert.ok(uploadedIdempotencyKey, "Idempotency-Key deve ser enviada no POST");
    const modalText = model.view.find("#modal")?.textContent || "";
    assert.match(modalText, /Relatório da importação/i);
    assert.match(modalText, /1 importados · 1 duplicados · 1 inválidos/i);
    assert.match(modalText, /E-mail inválido\./i);

    // Filtra apenas linhas inválidas
    const invalidTab = model.view.find(
      '[data-action="import-report-filter"][data-id="invalido"]',
    )!;
    assert.ok(invalidTab, "Aba de filtro Inválidos deve existir");
    model.dispatch(invalidTab, "click");
    await wait();

    assert.ok(
      requestedUrls.some((u) => u.includes("status=invalido")),
      "Filtro de status deve consultar o endpoint paginado com status=invalido",
    );
  });

  const invalidationScenarios: Array<{
    name: string;
    trigger: (model: ReturnType<typeof createViewState>) => void;
    expectModalClosed: boolean;
  }> = [
    {
      name: "closeModal() (botão fechar)",
      trigger: (model) => {
        const closeBtn = model.view.find('[data-action="close"]')!;
        model.dispatch(closeBtn, "click");
      },
      expectModalClosed: true,
    },
    {
      name: "ESC nativo do dialog (cancel/close)",
      trigger: (model) => {
        const dialog = model.view.find("#modal")!;
        model.dispatch(dialog, "cancel");
        dialog.close();
      },
      expectModalClosed: true,
    },
    {
      name: "navigate() (troca de página)",
      trigger: (model) => {
        const dialog = model.view.find("#modal")!;
        dialog.close();
        const navBtn = model.view.find('[data-action="nav"][data-id="dashboard"]')!;
        model.dispatch(navBtn, "click");
      },
      expectModalClosed: true,
    },
    {
      name: "logout()",
      trigger: (model) => {
        const logoutBtn = model.view.find('[data-action="logout"]')!;
        model.dispatch(logoutBtn, "click");
      },
      expectModalClosed: true,
    },
  ];

  for (const scenario of invalidationScenarios) {
    test(`resposta tardia de serverImportReport é descartada após ${scenario.name}`, async () => {
      const listId = randomUUID();
      const importId = randomUUID();
      let resolveReport!: () => void;
      const reportGate = new Promise<void>((resolve) => {
        resolveReport = resolve;
      });

      const listObj = {
        id: listId,
        name: "Lista Controle",
        category: "Campanhas",
        description: "",
        status: "ativa",
        archivedAt: null,
        createdAt: "2026-12-20T10:00:00.000Z",
        updatedAt: "2026-12-20T10:00:00.000Z",
        contactCount: 1,
      };

      const batchObj = {
        id: importId,
        listId,
        listName: listObj.name,
        fileId: randomUUID(),
        fileName: "lote.csv",
        fileSizeBytes: 80,
        status: "concluida",
        totalLines: 1,
        processed: 1,
        imported: 1,
        duplicates: 0,
        invalid: 0,
        attempts: 1,
        createdAt: "2026-12-21T10:00:00.000Z",
        startedAt: "2026-12-21T10:00:01.000Z",
        finishedAt: "2026-12-21T10:00:02.000Z",
        lastError: null,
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
                email: "marina@exemplo.org",
                profile: "administrador",
              },
            }),
          };
        }
        if (url.includes("/api/auth/logout")) {
          return { ok: true, status: 200, json: async () => ({}) };
        }
        if (url.includes("/api/users")) {
          return { ok: true, status: 200, json: async () => ({ users: [] }) };
        }
        if (url.includes(`/api/lists/${listId}/contacts`)) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              list: listObj,
              members: [],
              totalMembers: 0,
              lastImport: {
                id: importId,
                status: "concluida",
                createdAt: "2026-12-21T10:00:00.000Z",
                finishedAt: "2026-12-21T10:00:02.000Z",
                totalLines: 1,
                imported: 1,
                duplicates: 0,
                invalid: 0,
                discarded: [],
              },
            }),
          };
        }
        if (url.includes("/api/lists") && method === "GET") {
          return {
            ok: true,
            status: 200,
            json: async () => ({ lists: [listObj] }),
          };
        }
        if (url.includes(`/api/importacoes/${importId}/linhas`)) {
          await reportGate;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              importId,
              status: "concluida",
              totals: {
                totalLines: 1,
                processed: 1,
                imported: 1,
                duplicates: 0,
                invalid: 0,
              },
              lines: [],
              total: 0,
              page: 1,
              pageSize: 25,
              totalPages: 1,
            }),
          };
        }
        if (url.includes(`/api/importacoes/${importId}`)) {
          await reportGate;
          return {
            ok: true,
            status: 200,
            json: async () => ({ import: batchObj }),
          };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      };

      const model = createViewState(() => {});
      models.push(model);
      createCRMController(model);
      await wait();

      model.dispatch(
        model.view.find('[data-action="nav"][data-id="lists"]')!,
        "click",
      );
      await wait();
      model.dispatch(
        model.view.find(`[data-action="list-detail"][data-id="${listId}"]`)!,
        "click",
      );
      await wait();

      // Dispara abertura do relatório (fica em voo aguardando reportGate)
      const reportBtn = model.view.find(
        `[data-action="import-report"][data-id="${importId}|${listId}"]`,
      )!;
      assert.ok(reportBtn, "Botão de relatório linha a linha deve existir");
      model.dispatch(reportBtn, "click");
      await new Promise((r) => setTimeout(r, 15));

      // Fecha / cancela / navega / desloga enquanto a requisição está em voo
      scenario.trigger(model);
      await new Promise((r) => setTimeout(r, 20));

      // Libera a resposta tardia
      resolveReport();
      await wait();

      if (scenario.expectModalClosed) {
        assert.equal(
          model.view.find("#modal")?.open,
          false,
          `Modal não deve reabrir após ${scenario.name}`,
        );
      }
      assert.doesNotMatch(
        model.view.find("#modal")?.textContent || "",
        /Relatório da importação/i,
      );
    });
  }
});
