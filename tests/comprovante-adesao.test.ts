import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ADHESION_LEGAL_DISCLAIMER,
  generateAdhesionReceiptPdf,
} from "../src/lib/adhesion-pdf.ts";
import {
  assertSafeRelativeStoragePath,
  computeSha256Hex,
  createLocalFileStorage,
  FileStorageError,
} from "../src/lib/file-storage.ts";
import {
  __testHooks,
  AdhesionReceiptError,
  ensureAdhesionReceiptPdf,
  loadAdhesionReceiptPdf,
} from "../src/lib/adhesion-receipt-service.ts";
import { createViewState } from "../src/lib/view-state.js";
import { createCRMController } from "../src/lib/crm-controller.js";
import type { Contact } from "../src/types/crm.ts";
import D from "./fixtures/seed.cjs";

function extractPdfAsciiStream(pdf: Buffer): string {
  return pdf.toString("latin1");
}

function assertValidPdfStructure(pdf: Buffer) {
  const latin1 = pdf.toString("latin1");
  assert.ok(latin1.startsWith("%PDF-1.4\n"), "PDF deve iniciar com cabeçalho %PDF-1.4");
  assert.ok(latin1.trimEnd().endsWith("%%EOF"), "PDF deve terminar com %%EOF");

  const xrefMatch = latin1.match(/xref\n0 (\d+)\n([\s\S]+?)\ntrailer\n/);
  assert.ok(xrefMatch, "PDF deve conter tabela xref válida");
  const count = Number(xrefMatch[1]);
  const entries = xrefMatch[2].split("\n");
  assert.equal(entries.length, count);

  for (let i = 1; i < count; i++) {
    const offset = Number(entries[i].slice(0, 10));
    assert.ok(Number.isInteger(offset) && offset > 0);
    const slice = pdf.subarray(offset, offset + 16).toString("latin1");
    assert.ok(
      slice.startsWith(`${i} 0 obj\n`),
      `Offset xref ${offset} deve apontar exatamente para "${i} 0 obj"`,
    );
  }
}

describe("Issue #46 [PB-020]: Geração de PDF institucional e storage seguro", () => {
  test("generateAdhesionReceiptPdf gera PDF 1.4 válido com dados cadastrais, plano e aviso legal obrigatório", () => {
    const pdf = generateAdhesionReceiptPdf({
      protocolo: "ADESAO-12345678",
      emitidoEm: new Date("2026-12-10T15:30:00.000Z"),
      instituicao: {
        nome: "Centro Espírita e Obras Sociais Luz da Esperança",
        documento: "11222333000181",
        cidade: "Parnaíba",
        uf: "PI",
      },
      contato: {
        nome: "João da Conceição (Filho) \\ Teste".normalize("NFD"),
        tipoPessoa: "PF",
        documento: "52998224725",
        email: "joao.conceicao@luz.example",
        telefone: "86999887766",
      },
      plano: {
        id: "12345678-1111-4111-8111-1234567890ab",
        modalidade: "Recorrente",
        valorPactuado: 175.5,
        diaVencimento: 15,
        dataAdesao: new Date("2026-12-09T14:00:00.000Z"),
        status: "Ativo",
      },
    });

    assertValidPdfStructure(pdf);
    const text = extractPdfAsciiStream(pdf);

    // Dados cadastrais e escape seguro de parênteses e contrabarra
    assert.ok(text.includes("Jo\xe3o da Concei\xe7\xe3o \\(Filho\\) \\\\ Teste"));
    assert.ok(text.includes("529.982.247-25"));
    assert.ok(text.includes("joao.conceicao@luz.example"));
    assert.ok(text.includes("\\(86\\) 99988-7766"));
    assert.ok(text.includes("Pessoa F\xedsica \\(PF\\)"));

    // Dados do plano e instituição
    assert.ok(text.includes("Recorrente"));
    assert.ok(text.includes("R$ 175,50"));
    assert.ok(text.includes("Todo dia 15"));
    assert.ok(text.includes("11.222.333/0001-81"));
    assert.ok(text.includes("ADESAO-12345678"));

    // Aviso legal explícito (em texto WinAnsi/Latin-1, pode quebrar entre linhas)
    const flattened = text
      .replace(/Tj ET\nBT \/F[12] [0-9.]+ Tf [0-9. ]+ rg 1 0 0 1 [0-9. ]+ Tm \(/g, " ")
      .replace(/\\\(/g, "(")
      .replace(/\\\)/g, ")");
    assert.match(flattened, /n\xe3o comprova liquida\xe7\xe3o financeira de doa\xe7\xe3o/i);
    assert.match(ADHESION_LEGAL_DISCLAIMER, /não comprova liquidação financeira de doação/i);
  });

  test("generateAdhesionReceiptPdf representa corretamente plano Pontual de PJ", () => {
    const pdf = generateAdhesionReceiptPdf({
      protocolo: "ADESAO-AABBCCDD",
      emitidoEm: new Date("2026-12-10T15:30:00.000Z"),
      instituicao: {
        nome: "Luz da Esperança",
        cidade: "Parnaíba",
        uf: "PI",
      },
      contato: {
        nome: "Empresa Solidária Ltda",
        tipoPessoa: "PJ",
        documento: "11222333000181",
        email: null,
        telefone: "8633221100",
      },
      plano: {
        id: "aabbccdd-1111-4111-8111-1234567890ab",
        modalidade: "Pontual",
        valorPactuado: 1200,
        diaVencimento: null,
        dataAdesao: new Date("2026-12-09T14:00:00.000Z"),
        status: "Ativo",
      },
    });

    assertValidPdfStructure(pdf);
    const text = extractPdfAsciiStream(pdf);
    assert.ok(text.includes("Empresa Solid\xe1ria Ltda"));
    assert.ok(text.includes("Pessoa Jur\xeddica \\(PJ\\)"));
    assert.ok(text.includes("Pontual"));
    assert.ok(text.includes("R$ 1.200,00"));
    assert.ok(text.includes("Contribui\xe7\xe3o \xfanica"));
  });

  test("storage local bloqueia path traversal e garante integridade SHA-256", async (t) => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "luz-crm-pb020-"));
    t.after(async () => {
      await fs.rm(tempRoot, { recursive: true, force: true });
    });

    for (const unsafe of [
      "",
      " ",
      "../segredo.pdf",
      "comprovantes/../outro.pdf",
      "/absoluto.pdf",
      "comprovantes\\arquivo.pdf",
      "comprovantes//duplo.pdf",
      "pasta/",
      "a".repeat(501),
    ]) {
      assert.throws(() => assertSafeRelativeStoragePath(unsafe), FileStorageError);
    }

    const storage = createLocalFileStorage(tempRoot);
    const content = Buffer.from("%PDF-1.4\nconteudo-teste\n%%EOF\n", "latin1");
    const relPath = `comprovantes-adesao/${randomUUID()}/${randomUUID()}.pdf`;

    const stored = await storage.writeFile(relPath, content);
    assert.equal(stored.relativePath, relPath);
    assert.equal(stored.sizeBytes, content.length);
    assert.equal(stored.sha256, computeSha256Hex(content));
    assert.match(stored.sha256, /^[0-9a-f]{64}$/);
    assert.equal(await storage.exists(relPath), true);

    const readBack = await storage.readFile(relPath);
    assert.deepEqual(readBack, content);

    await storage.deleteFile(relPath);
    assert.equal(await storage.exists(relPath), false);
    await assert.rejects(
      () => storage.readFile(relPath),
      (err: any) => err instanceof FileStorageError && err.code === "FILE_NOT_FOUND",
    );
  });
});

describe("Issue #46 [PB-020]: Serviço de persistência, auditoria sanitizada e verificação SHA-256", () => {
  test("persiste arquivo físico + arquivos_anexos, reutiliza em rechamada, valida integridade e limpa órfão em rollback", async (t) => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "luz-crm-pb020-svc-"));
    t.after(async () => {
      delete __testHooks.afterFilePersisted;
      await fs.rm(tempRoot, { recursive: true, force: true });
    });

    const storage = createLocalFileStorage(tempRoot);
    const contactId = randomUUID();
    const planId = randomUUID();
    const actor = {
      id: randomUUID(),
      name: "Marina Costa",
      email: "marina@luz.example",
      role: "Administrador" as const,
      profile: "administrador" as const,
      sessionId: randomUUID(),
    };

    let storedArquivo: any = null;
    const auditCalls: any[] = [];

    const mockClient = {
      usuario: {
        findFirst: async () => ({ id: actor.id }),
      },
      instituicao: {
        findFirst: async () => ({
          nome: "Luz da Esperança",
          documento: "11222333000181",
          cidade: "Parnaíba",
          uf: "PI",
        }),
      },
      contato: {
        findFirst: async () => ({
          id: contactId,
          nome: "Helena Doadora",
          tipoPessoa: "PF",
          documento: "52998224725",
          email: "helena@luz.example",
          telefone: "86999887766",
          planosAdesao: [
            {
              id: planId,
              modalidade: "Recorrente",
              valorPactuado: { toNumber: () => 150 },
              diaVencimento: 10,
              dataAdesao: new Date("2026-12-09T12:00:00.000Z"),
              comprovanteArquivoId: storedArquivo?.id ?? null,
              comprovanteArquivo: storedArquivo,
              suspensoes: [],
            },
          ],
        }),
      },
      arquivoAnexo: {
        create: async ({ data }: any) => {
          const row = { ...data, criadoEm: new Date("2026-12-10T12:00:00.000Z") };
          storedArquivo = row;
          return row;
        },
      },
      planoAdesao: {
        updateMany: async () => ({ count: 1 }),
      },
      eventoAuditoria: {
        create: async ({ data }: any) => {
          auditCalls.push(data);
          return data;
        },
      },
    };

    // 1. Falha pós-escrita remove o arquivo físico órfão do disco
    __testHooks.afterFilePersisted = async () => {
      __testHooks.afterFilePersisted = undefined;
      throw new Error("Falha simulada após gravar arquivo");
    };
    let orphanPath = "";
    const origCreate = mockClient.arquivoAnexo.create;
    mockClient.arquivoAnexo.create = async (args: any) => {
      orphanPath = args.data.caminho;
      return origCreate(args);
    };

    await assert.rejects(
      () => ensureAdhesionReceiptPdf(mockClient, actor, contactId, randomUUID(), storage),
      /Falha simulada/,
    );
    assert.ok(orphanPath);
    assert.equal(await storage.exists(orphanPath), false, "Arquivo físico órfão deve ser removido");
    storedArquivo = null;
    mockClient.arquivoAnexo.create = origCreate;

    // 2. Geração bem-sucedida grava arquivo + metadados + auditoria sanitizada (sem chave 'hash')
    const first = await ensureAdhesionReceiptPdf(
      mockClient,
      actor,
      contactId,
      randomUUID(),
      storage,
    );
    assert.equal(first.alreadyGenerated, false);
    assert.equal(first.arquivo.mimeType, "application/pdf");
    assert.equal(first.arquivo.categoria, "comprovante_adesao");
    assert.match(first.arquivo.hashSha256, /^[0-9a-f]{64}$/);
    assert.equal(await storage.exists(first.arquivo.caminho), true);

    assert.equal(auditCalls.length, 1);
    const auditKeys = Object.keys(auditCalls[0].depois || {});
    assert.ok(
      auditKeys.every((k) => !/hash|senha|password|token|secret/i.test(k)),
      "Auditoria deve respeitar sanitização PB-070",
    );

    // 3. Rechamada reutiliza o arquivo existente sem duplicar
    const second = await ensureAdhesionReceiptPdf(
      mockClient,
      actor,
      contactId,
      randomUUID(),
      storage,
    );
    assert.equal(second.alreadyGenerated, true);
    assert.equal(second.arquivo.id, first.arquivo.id);

    // 4. Download valida SHA-256 e devolve bytes do PDF
    const loaded = await loadAdhesionReceiptPdf(
      mockClient,
      actor,
      contactId,
      randomUUID(),
      storage,
    );
    assert.equal(computeSha256Hex(loaded.bytes), first.arquivo.hashSha256);
    assertValidPdfStructure(loaded.bytes);

    // 5. Adulteração física no disco dispara erro INTEGRITY_MISMATCH
    const absFile = path.join(tempRoot, ...first.arquivo.caminho.split("/"));
    await fs.appendFile(absFile, "TAMPERED");
    await assert.rejects(
      () => loadAdhesionReceiptPdf(mockClient, actor, contactId, randomUUID(), storage),
      (err: any) =>
        err instanceof AdhesionReceiptError &&
        err.status === 500 &&
        err.code === "INTEGRITY_MISMATCH",
    );
  });
});

describe("Issue #46 [PB-020]: Interface de emissão e download do Comprovante de Adesão", () => {
  let originalLocalStorage: any;
  let originalFetch: any;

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
    globalThis.localStorage = originalLocalStorage;
    globalThis.fetch = originalFetch;
  });

  test("modal exibe aviso legal, aciona POST + GET de PDF e invalida requisição em voo no logout", async () => {
    const donorId = randomUUID();
    const fileId = randomUUID();
    const pdfBytes = generateAdhesionReceiptPdf({
      protocolo: "ADESAO-11223344",
      emitidoEm: new Date("2026-12-10T12:00:00.000Z"),
      instituicao: {
        nome: "Luz da Esperança",
        cidade: "Parnaíba",
        uf: "PI",
      },
      contato: {
        nome: "Beatriz Adesão",
        tipoPessoa: "PF",
        documento: "52998224725",
        email: "beatriz@luz.example",
        telefone: "86999887766",
      },
      plano: {
        id: randomUUID(),
        modalidade: "Recorrente",
        valorPactuado: 120,
        diaVencimento: 10,
        dataAdesao: new Date("2026-12-09T12:00:00.000Z"),
        status: "Ativo",
      },
    });
    const pdfHash = computeSha256Hex(pdfBytes);

    const donor: Contact = {
      id: donorId,
      name: "Beatriz Adesão",
      email: "beatriz@luz.example",
      phone: "86999887766",
      document: "52998224725",
      type: "PF",
      origin: "Site",
      funnel: "Inbound",
      stage: 3,
      owner: "admin",
      ownerName: "Marina Costa",
      version: 2,
      created: "2026-12-09T12:00:00.000Z",
      optOut: false,
      socioInscrito: true,
      receivedCount: 0,
      totalReceived: 0,
      plan: {
        mode: "Recorrente",
        amount: 120,
        due: 10,
        since: "2026-12-09",
        adheredAt: "2026-12-09T12:00:00.000Z",
        status: "Ativo",
        receiptFile: null,
      },
      payments: [],
      history: [],
    };

    const calls: Array<{ url: string; method: string; idempotencyKey?: string | null }> = [];
    let deferNextPost = false;
    const deferredPosts: Array<(res: any) => void> = [];

    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const method = (init?.method || "GET").toUpperCase();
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
      if (url.includes("/api/auth/logout")) {
        return { ok: true, json: async () => ({ ok: true }) };
      }
      if (url.includes("/api/users")) {
        return { ok: true, json: async () => ({ users: [] }) };
      }
      if (url.includes(`/api/contacts/${donorId}/comprovante-adesao`)) {
        const headers = init?.headers as Record<string, string> | undefined;
        calls.push({
          url,
          method,
          idempotencyKey: headers?.["Idempotency-Key"] ?? null,
        });
        if (method === "POST") {
          const payload = {
            arquivo: {
              id: fileId,
              nomeOriginal: "comprovante-adesao-beatriz.pdf",
              mimeType: "application/pdf",
              tamanhoBytes: pdfBytes.length,
              caminho: `comprovantes-adesao/plan/${fileId}.pdf`,
              hashSha256: pdfHash,
              categoria: "comprovante_adesao",
              criadoEm: "2026-12-10T12:00:00.000Z",
            },
            alreadyGenerated: false,
          };
          if (deferNextPost) {
            return new Promise((resolve) => {
              deferredPosts.push(resolve);
            });
          }
          return { ok: true, status: 201, json: async () => payload };
        }
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () =>
            pdfBytes.buffer.slice(
              pdfBytes.byteOffset,
              pdfBytes.byteOffset + pdfBytes.byteLength,
            ),
        };
      }
      if (url.includes(`/api/contacts/${donorId}`)) {
        return { ok: true, json: async () => ({ contact: donor }) };
      }
      if (url.includes("/api/contacts")) {
        return {
          ok: true,
          json: async () => ({
            contacts: [donor],
            total: 1,
            page: 1,
            pageSize: 10,
            totalPages: 1,
          }),
        };
      }
      return { ok: false, status: 404 };
    }) as any;

    let downloadCount = 0;
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = (() => {
      downloadCount++;
      return "blob:adhesion-pdf";
    }) as any;
    URL.revokeObjectURL = (() => {}) as any;

    const model = createViewState(() => {});
    createCRMController(model);
    await new Promise((r) => setTimeout(r, 50));

    // Navega para Doadores e abre a ficha -> clica em "Comprovante de adesão"
    model.dispatch(model.view.find('[data-action="nav"][data-id="donors"]'), "click");
    await new Promise((r) => setTimeout(r, 50));
    model.dispatch(
      model.view.find(`[data-action="profile"][data-id="${donorId}"]`),
      "click",
    );
    await new Promise((r) => setTimeout(r, 50));
    model.dispatch(
      model.view.find(`[data-action="adherence"][data-id="${donorId}"]`),
      "click",
    );
    await new Promise((r) => setTimeout(r, 30));

    const modalText = model.view.find("#modal")?.textContent || "";
    assert.match(modalText, /Beatriz Adesão/);
    assert.match(modalText, /não comprova liquidação financeira de doação/i);

    const downloadBtn = model.view.find(
      `[data-action="download-adherence-pdf"][data-id="${donorId}"]`,
    );
    assert.ok(downloadBtn, "Botão de download do PDF no servidor deve existir");

    model.dispatch(downloadBtn, "click");
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(calls.length, 2);
    assert.equal(calls[0].method, "POST");
    assert.ok(calls[0].idempotencyKey, "POST deve enviar Idempotency-Key");
    assert.equal(calls[1].method, "GET");
    assert.equal(downloadCount, 1);
    assert.match(
      model.view.find("#modal")?.textContent || "",
      new RegExp(pdfHash.slice(0, 16)),
    );

    // Testa invalidação de requisição em voo ao executar logout
    deferNextPost = true;
    const downloadBtn2 = model.view.find(
      `[data-action="download-adherence-pdf"][data-id="${donorId}"]`,
    );
    assert.ok(downloadBtn2);
    model.dispatch(downloadBtn2, "click");
    await new Promise((r) => setTimeout(r, 20));
    const resolveInFlight = deferredPosts.shift();
    assert.ok(resolveInFlight);

    model.dispatch(model.view.find('[data-action="logout"]'), "click");
    await new Promise((r) => setTimeout(r, 20));
    resolveInFlight({
      ok: true,
      status: 200,
      json: async () => ({
        arquivo: {
          id: fileId,
          nomeOriginal: "comprovante-adesao-beatriz.pdf",
          mimeType: "application/pdf",
          tamanhoBytes: pdfBytes.length,
          caminho: `comprovantes-adesao/plan/${fileId}.pdf`,
          hashSha256: pdfHash,
          categoria: "comprovante_adesao",
          criadoEm: "2026-12-10T12:00:00.000Z",
        },
        alreadyGenerated: true,
      }),
    });
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(downloadCount, 1, "Download não deve ocorrer após logout");
    assert.ok(model.view.find("#auth-form"), "Tela de login deve permanecer ativa");

    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    model.dispose();
  });

  test("fechamento nativo do dialog via ESC (cancel/close) invalida download de PDF em voo", async () => {
    const donorId = randomUUID();
    const fileId = randomUUID();
    const deferredPosts: Array<(res: any) => void> = [];

    const donor: Contact = {
      id: donorId,
      name: "Doador ESC",
      email: "esc@luz.example",
      phone: "86999887766",
      document: "",
      type: "PF",
      origin: "Site",
      funnel: "Inbound",
      stage: 3,
      owner: "admin",
      ownerName: "Marina Costa",
      version: 1,
      created: "2026-12-09T12:00:00.000Z",
      optOut: false,
      socioInscrito: true,
      receivedCount: 0,
      totalReceived: 0,
      plan: {
        mode: "Pontual",
        amount: 50,
        due: null,
        since: "2026-12-09",
        status: "Ativo",
        receiptFile: null,
      },
      payments: [],
      history: [],
    };

    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const method = (init?.method || "GET").toUpperCase();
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
      if (url.includes(`/api/contacts/${donorId}/comprovante-adesao`) && method === "POST") {
        return new Promise((resolve) => {
          deferredPosts.push(resolve);
        });
      }
      if (url.includes(`/api/contacts/${donorId}`)) {
        return { ok: true, json: async () => ({ contact: donor }) };
      }
      if (url.includes("/api/contacts")) {
        return {
          ok: true,
          json: async () => ({
            contacts: [donor],
            total: 1,
            page: 1,
            pageSize: 10,
            totalPages: 1,
          }),
        };
      }
      return { ok: false, status: 404 };
    }) as any;

    let downloadCount = 0;
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = (() => {
      downloadCount++;
      return "blob:esc-pdf";
    }) as any;
    URL.revokeObjectURL = (() => {}) as any;

    const model = createViewState(() => {});
    createCRMController(model);
    await new Promise((r) => setTimeout(r, 50));

    model.dispatch(model.view.find('[data-action="nav"][data-id="donors"]'), "click");
    await new Promise((r) => setTimeout(r, 50));
    model.dispatch(
      model.view.find(`[data-action="profile"][data-id="${donorId}"]`),
      "click",
    );
    await new Promise((r) => setTimeout(r, 50));
    model.dispatch(
      model.view.find(`[data-action="adherence"][data-id="${donorId}"]`),
      "click",
    );
    await new Promise((r) => setTimeout(r, 30));

    model.dispatch(
      model.view.find(`[data-action="download-adherence-pdf"][data-id="${donorId}"]`),
      "click",
    );
    await new Promise((r) => setTimeout(r, 20));
    const resolveInFlight = deferredPosts.shift();
    assert.ok(resolveInFlight);

    // Simula fechamento nativo via ESC (eventos cancel/close no <dialog id="modal">)
    const modalEl = model.view.find("#modal");
    assert.ok(modalEl);
    model.dispatch(modalEl, "cancel");
    model.dispatch(modalEl, "close");

    resolveInFlight({
      ok: true,
      status: 201,
      json: async () => ({
        arquivo: {
          id: fileId,
          nomeOriginal: "comprovante-adesao-esc.pdf",
          mimeType: "application/pdf",
          tamanhoBytes: 100,
          caminho: `comprovantes-adesao/plan/${fileId}.pdf`,
          hashSha256: "a".repeat(64),
          categoria: "comprovante_adesao",
          criadoEm: "2026-12-10T12:00:00.000Z",
        },
        alreadyGenerated: false,
      }),
    });
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(downloadCount, 0, "Download não deve disparar após fechamento via ESC");

    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    model.dispose();
  });
});
