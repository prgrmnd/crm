import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  ContactEmailError,
  buildIndividualContactEmail,
  normalizeIndividualEmailInput,
  sendIndividualContactEmail,
  type ContactEmailDb,
} from "../src/lib/contact-email-service.ts";
import { EmailProviderError, type EmailProvider } from "../src/lib/email-provider.ts";
import { createViewState } from "../src/lib/view-state.js";
import { createCRMController } from "../src/lib/crm-controller.js";
import D from "./fixtures/seed.cjs";

function createMockDb(options: {
  contact?: { id: string; nome: string; email: string | null } | null;
  preference?: { id: string; situacao: string } | null;
}) {
  const createdEnvios: any[] = [];
  const updatedEnvios: any[] = [];
  const createdAttempts: any[] = [];
  const createdAudits: any[] = [];

  const db: ContactEmailDb = {
    contato: {
      findFirst: async () => options.contact ?? null,
    },
    preferenciaComunicacao: {
      findFirst: async () => options.preference ?? null,
    },
    envio: {
      create: async ({ data }) => {
        const id = randomUUID();
        createdEnvios.push({ id, ...data });
        return { id };
      },
      updateMany: async ({ where, data }) => {
        updatedEnvios.push({ where, data });
        return { count: 1 };
      },
    },
    envioTentativa: {
      create: async ({ data }) => {
        createdAttempts.push(data);
        return data;
      },
    },
    eventoAuditoria: {
      create: async ({ data }) => {
        createdAudits.push(data);
        return data;
      },
    },
    $transaction: async (fn) => fn(db),
  };

  return {
    db,
    createdEnvios,
    updatedEnvios,
    createdAttempts,
    createdAudits,
  };
}

describe("Issue #96 [WBS 8.5]: Serviço de envio individual na Ficha 360°", () => {
  const actor = {
    id: randomUUID(),
    name: "Marina Costa",
    email: "marina@luz.example",
    profile: "administrador" as const,
  };

  test("normaliza assunto/mensagem e rejeita CRLF ou campos vazios", () => {
    assert.deepEqual(
      normalizeIndividualEmailInput({
        assunto: "  Obrigado pela doação  ",
        mensagem: "  Olá, agradecemos seu apoio!  ",
      }),
      {
        assunto: "Obrigado pela doação",
        mensagem: "Olá, agradecemos seu apoio!",
      },
    );

    assert.throws(
      () => normalizeIndividualEmailInput({ assunto: "", mensagem: "Olá" }),
      (err: any) => err instanceof ContactEmailError && err.status === 400,
    );
    assert.throws(
      () =>
        normalizeIndividualEmailInput({
          assunto: "Assunto\r\nBcc: evil@example.com",
          mensagem: "Olá",
        }),
      (err: any) =>
        err instanceof ContactEmailError && err.code === "INVALID_SUBJECT",
    );
    assert.throws(
      () => normalizeIndividualEmailInput({ assunto: "Oi", mensagem: "   " }),
      (err: any) =>
        err instanceof ContactEmailError && err.code === "MISSING_BODY",
    );
  });

  test("buildIndividualContactEmail escapa HTML e define tags manuais", () => {
    const contactId = randomUUID();
    const correlationId = randomUUID();
    const msg = buildIndividualContactEmail({
      recipientEmail: "ana@example.com",
      recipientName: "Ana <Script>",
      subject: "Convite & Boas-vindas",
      body: "Linha 1\n\nLinha 2 <tag>",
      contactId,
      correlationId,
    });

    assert.equal(msg.to, "ana@example.com");
    assert.equal(msg.subject, "Convite & Boas-vindas");
    assert.match(msg.html ?? "", /Ana &lt;Script&gt;/);
    assert.match(msg.html ?? "", /Linha 2 &lt;tag&gt;/);
    assert.deepEqual(msg.tags, {
      flow: "manual_contact_email",
      contactId,
    });
  });

  test("recusa envio quando o contato tem opt-out ativo (descadastrado)", async () => {
    const contactId = randomUUID();
    const mock = createMockDb({
      contact: { id: contactId, nome: "João Silva", email: "joao@example.com" },
      preference: { id: randomUUID(), situacao: "descadastrado" },
    });

    let sendCalled = false;
    const provider: EmailProvider = {
      driver: "dev",
      send: async () => {
        sendCalled = true;
        throw new Error("não deveria chamar provider");
      },
    };

    await assert.rejects(
      () =>
        sendIndividualContactEmail({
          db: mock.db,
          actor,
          contactId,
          payload: { assunto: "Teste", mensagem: "Corpo" },
          correlationId: randomUUID(),
          provider,
        }),
      (err: any) =>
        err instanceof ContactEmailError &&
        err.status === 409 &&
        err.code === "CONTACT_OPT_OUT",
    );

    assert.equal(sendCalled, false);
    assert.equal(mock.createdEnvios.length, 0);
    assert.equal(mock.createdAudits.length, 0);
  });

  test("recusa envio quando o contato não possui e-mail cadastrado", async () => {
    const contactId = randomUUID();
    const mock = createMockDb({
      contact: { id: contactId, nome: "Sem E-mail", email: null },
      preference: { id: randomUUID(), situacao: "permitido" },
    });

    await assert.rejects(
      () =>
        sendIndividualContactEmail({
          db: mock.db,
          actor,
          contactId,
          payload: { assunto: "Teste", mensagem: "Corpo" },
          correlationId: randomUUID(),
        }),
      (err: any) =>
        err instanceof ContactEmailError &&
        err.status === 422 &&
        err.code === "CONTACT_EMAIL_MISSING",
    );
  });

  test("persiste envio manual no Hub (PB-065), tentativa e auditoria na linha do tempo", async () => {
    const contactId = randomUUID();
    const correlationId = randomUUID();
    const mock = createMockDb({
      contact: { id: contactId, nome: "Maria Clara", email: "Maria@Example.com" },
      preference: { id: randomUUID(), situacao: "permitido" },
    });

    const provider: EmailProvider = {
      driver: "dev",
      send: async (msg) => ({
        driver: "dev",
        providerMessageId: "dev-msg-123",
        acceptedAt: "2026-12-21T12:00:00.000Z",
        simulated: true,
      }),
    };

    const result = await sendIndividualContactEmail({
      db: mock.db,
      actor,
      contactId,
      payload: {
        assunto: "Boas-vindas",
        mensagem: "Obrigado por fazer parte da nossa rede!",
      },
      correlationId,
      provider,
    });

    assert.equal(result.dispatched, true);
    assert.equal(result.estado, "aceito");
    assert.equal(result.emailDestino, "maria@example.com");
    assert.equal(result.providerMessageId, "dev-msg-123");

    assert.equal(mock.createdEnvios.length, 1);
    assert.equal(mock.createdEnvios[0].origemTipo, "manual");
    assert.equal(mock.createdEnvios[0].contatoId, contactId);
    assert.equal(mock.createdEnvios[0].solicitadoPorId, actor.id);

    assert.equal(mock.createdAttempts.length, 1);
    assert.equal(mock.createdAttempts[0].resultado, "aceito");

    assert.equal(mock.updatedEnvios.length, 1);
    assert.equal(mock.updatedEnvios[0].data.estado, "aceito");

    assert.equal(mock.createdAudits.length, 1);
    assert.equal(mock.createdAudits[0].acao, "E-mail individual enviado");
    assert.equal(mock.createdAudits[0].contatoId, contactId);
    assert.equal(mock.createdAudits[0].entidadeTipo, "envios");
  });

  test("registra falha no Hub Central de Envios quando provedor falha", async () => {
    const contactId = randomUUID();
    const mock = createMockDb({
      contact: { id: contactId, nome: "Carlos", email: "carlos@example.com" },
      preference: { id: randomUUID(), situacao: "permitido" },
    });

    const provider: EmailProvider = {
      driver: "api",
      send: async () => {
        throw new EmailProviderError("EMAIL_TRANSIENT_FAILURE", "Timeout 503", {
          transient: true,
          status: 503,
        });
      },
    };

    const result = await sendIndividualContactEmail({
      db: mock.db,
      actor,
      contactId,
      payload: { assunto: "Assunto", mensagem: "Corpo" },
      correlationId: randomUUID(),
      provider,
    });

    assert.equal(result.dispatched, false);
    assert.equal(result.estado, "falha");
    assert.equal(result.errorCode, "EMAIL_TRANSIENT_FAILURE");
    assert.equal(mock.createdAttempts[0].resultado, "falha_transitoria");
    assert.equal(mock.updatedEnvios[0].data.estado, "falha");
    assert.equal(mock.createdAudits.length, 0);
  });

  test("alinha emailMessage.idempotencyKey com hubIdempotencyKey e sanitiza EMAIL_CONFIG_INVALID (502)", async () => {
    const contactId = randomUUID();
    const idempotencyKey = randomUUID();
    const mock = createMockDb({
      contact: { id: contactId, nome: "Clara", email: "clara@example.com" },
      preference: { id: randomUUID(), situacao: "permitido" },
    });

    let capturedKey: string | undefined;
    const provider: EmailProvider = {
      driver: "dev",
      send: async (msg) => {
        capturedKey = msg.idempotencyKey;
        return {
          driver: "dev",
          providerMessageId: "dev-aligned",
          acceptedAt: "2026-12-21T12:00:00.000Z",
          simulated: true,
        };
      },
    };

    await sendIndividualContactEmail({
      db: mock.db,
      actor,
      contactId,
      payload: { assunto: "Alinhamento", mensagem: "Corpo" },
      correlationId: randomUUID(),
      idempotencyKey,
      provider,
    });

    assert.equal(capturedKey, `manual:${contactId}:${idempotencyKey}`);
    assert.equal(mock.createdEnvios[0].chaveIdempotencia, capturedKey);

    const prevDriver = process.env.CRM_EMAIL_DRIVER;
    const prevUrl = process.env.CRM_EMAIL_API_URL;
    const prevKey = process.env.CRM_EMAIL_API_KEY;
    try {
      process.env.CRM_EMAIL_DRIVER = "api";
      delete process.env.CRM_EMAIL_API_URL;
      delete process.env.CRM_EMAIL_API_KEY;

      await assert.rejects(
        () =>
          sendIndividualContactEmail({
            db: mock.db,
            actor,
            contactId,
            payload: { assunto: "Config inválida", mensagem: "Corpo" },
            correlationId: randomUUID(),
          }),
        (err: any) =>
          err instanceof ContactEmailError &&
          err.status === 502 &&
          err.code === "EMAIL_CONFIG_INVALID" &&
          !/CRM_EMAIL_API_KEY/.test(err.message),
      );
    } finally {
      if (prevDriver === undefined) delete process.env.CRM_EMAIL_DRIVER;
      else process.env.CRM_EMAIL_DRIVER = prevDriver;
      if (prevUrl === undefined) delete process.env.CRM_EMAIL_API_URL;
      else process.env.CRM_EMAIL_API_URL = prevUrl;
      if (prevKey === undefined) delete process.env.CRM_EMAIL_API_KEY;
      else process.env.CRM_EMAIL_API_KEY = prevKey;
    }
  });
});

describe("Issue #96 [WBS 8.5]: UI Ficha 360° — envio individual e trava de opt-out", () => {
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

  const wait = (ms = 40) => new Promise((r) => setTimeout(r, ms));

  function createControllerWithFetch(
    handler: (url: string, init?: any) => Promise<any>,
  ) {
    globalThis.fetch = (async (url: string, init?: any) => {
      if (url.includes("/api/auth/session")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            user: {
              id: randomUUID(),
              name: "Marina Costa",
              email: "marina@exemplo.com",
              profile: "administrador",
            },
          }),
        };
      }
      if (url.includes("/api/users")) {
        return { ok: true, status: 200, json: async () => ({ users: [] }) };
      }
      return handler(String(url), init);
    }) as any;

    const model = createViewState(() => {});
    createCRMController(model);
    models.push(model);
    return model;
  }

  async function goToContacts(model: any) {
    await wait(60);
    const navBtn = model.view.find('[data-action="nav"][data-id="contacts"]');
    assert.ok(navBtn, "Botão de navegação para contatos deve existir");
    model.dispatch(navBtn, "click");
    await wait(60);
  }

  test("oculta ação 'Enviar mensagem' na Ficha 360° quando contato está descadastrado", async () => {
    const contactId = randomUUID();
    const model = createControllerWithFetch(async (url) => {
      if (url.includes(`/api/contacts/${contactId}`)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            contact: {
              id: contactId,
              name: "Contato Opt-out",
              type: "PF",
              email: "optout@example.com",
              phone: "86999990000",
              document: "12345678909",
              origin: "Site",
              funnel: "Inbound",
              stage: 0,
              owner: "user-1",
              ownerName: "Marina Costa",
              created: "2026-12-01T10:00:00.000Z",
              optOut: true,
              optOutDetails: {
                at: "2026-12-10T10:00:00.000Z",
                actorName: "Marina Costa",
                reason: "Pediu descadastro",
              },
              history: [],
              payments: [],
            },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          contacts: [
            {
              id: contactId,
              name: "Contato Opt-out",
              type: "PF",
              email: "optout@example.com",
              origin: "Site",
              funnel: "Inbound",
              stage: 0,
              owner: "user-1",
              ownerName: "Marina Costa",
              created: "2026-12-01T10:00:00.000Z",
              optOut: true,
            },
          ],
          total: 1,
        }),
      };
    });

    await goToContacts(model);
    const profileBtn = model.view.find(`[data-action="profile"][data-id="${contactId}"]`);
    assert.ok(profileBtn);
    model.dispatch(profileBtn, "click");
    await wait(60);

    const modalHtml = String(model.modal?.markup ?? "");
    assert.match(modalHtml, /Contato com opt-out ativo/);
    assert.doesNotMatch(modalHtml, /data-action="contact-mail"/);

    // Mesmo se a ação for disparada diretamente, a UI recusa abrir o compositor
    const anyModalBtn = model.view.find("#modal [data-action]");
    assert.ok(anyModalBtn);
    anyModalBtn.dataset.action = "contact-mail";
    anyModalBtn.dataset.id = contactId;
    model.dispatch(anyModalBtn, "click");
    await wait(40);
    assert.match(String(model.toasts?.markup ?? ""), /opt-out ativo/i);
  });

  test("compõe e envia e-mail individual pela Ficha 360°, atualizando a linha do tempo", async () => {
    const contactId = randomUUID();
    const sentRequests: any[] = [];
    let profileLoads = 0;

    const model = createControllerWithFetch(async (url, init) => {
      if (url === `/api/contacts/${contactId}/email` && init?.method === "POST") {
        sentRequests.push({
          body: JSON.parse(init.body),
          idempotencyKey: init.headers["Idempotency-Key"],
        });
        return {
          ok: true,
          status: 201,
          json: async () => ({
            delivery: {
              dispatched: true,
              envioId: randomUUID(),
              estado: "aceito",
            },
          }),
        };
      }
      if (url.includes(`/api/contacts/${contactId}`)) {
        profileLoads++;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            contact: {
              id: contactId,
              name: "Ana Paula",
              type: "PF",
              email: "ana@example.com",
              phone: "86999990001",
              document: "12345678909",
              origin: "Site",
              funnel: "Inbound",
              stage: 0,
              owner: "user-1",
              ownerName: "Marina Costa",
              created: "2026-12-01T10:00:00.000Z",
              optOut: false,
              history:
                profileLoads > 1
                  ? [
                      {
                        id: randomUUID(),
                        at: "2026-12-21T12:05:00.000Z",
                        actorName: "Marina Costa",
                        action: "E-mail individual enviado",
                        details: "Assunto: Boas-vindas · Para ana@example.com",
                      },
                    ]
                  : [],
              payments: [],
            },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          contacts: [
            {
              id: contactId,
              name: "Ana Paula",
              type: "PF",
              email: "ana@example.com",
              origin: "Site",
              funnel: "Inbound",
              stage: 0,
              owner: "user-1",
              ownerName: "Marina Costa",
              created: "2026-12-01T10:00:00.000Z",
              optOut: false,
            },
          ],
          total: 1,
        }),
      };
    });

    await goToContacts(model);
    const profileBtn = model.view.find(`[data-action="profile"][data-id="${contactId}"]`);
    assert.ok(profileBtn);
    model.dispatch(profileBtn, "click");
    await wait(60);

    assert.match(String(model.modal?.markup ?? ""), /data-action="contact-mail"/);

    const mailBtn = model.view.find(`[data-action="contact-mail"][data-id="${contactId}"]`);
    assert.ok(mailBtn);
    model.dispatch(mailBtn, "click");
    await wait(40);

    const modalHtml = String(model.modal?.markup ?? "");
    assert.match(modalHtml, /Enviar mensagem individual/);
    assert.match(modalHtml, /ana@example\.com/);

    const form = model.view.find("#modal form");
    assert.ok(form);
    const subjectInput = model.view.find('#modal [name="subject"]');
    const bodyInput = model.view.find('#modal [name="body"]');
    subjectInput.value = "Boas-vindas";
    bodyInput.value = "Olá Ana, obrigado pelo contato!";
    model.dispatch(form, "submit");
    await wait(80);

    assert.equal(sentRequests.length, 1);
    assert.deepEqual(sentRequests[0].body, {
      assunto: "Boas-vindas",
      mensagem: "Olá Ana, obrigado pelo contato!",
    });
    assert.ok(sentRequests[0].idempotencyKey);

    const updatedModalHtml = String(model.modal?.markup ?? "");
    assert.match(updatedModalHtml, /E-mail individual enviado/);
    assert.match(updatedModalHtml, /Boas-vindas/);
  });

  test("409 CONTACT_OPT_OUT recarrega ficha, exibe toast de erro e não lança em formulário desmontado", async () => {
    const contactId = randomUUID();
    let profileCalls = 0;

    const model = createControllerWithFetch(async (url, init) => {
      if (url === `/api/contacts/${contactId}/email` && init?.method === "POST") {
        return {
          ok: false,
          status: 409,
          json: async () => ({
            error: "Contato descadastrado recentemente.",
            code: "CONTACT_OPT_OUT",
          }),
        };
      }
      if (url.includes(`/api/contacts/${contactId}`)) {
        profileCalls++;
        const nowOptOut = profileCalls > 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            contact: {
              id: contactId,
              name: "Beatriz",
              type: "PF",
              email: "beatriz@example.com",
              origin: "Site",
              funnel: "Inbound",
              stage: 0,
              owner: "user-1",
              ownerName: "Marina Costa",
              created: "2026-12-01T10:00:00.000Z",
              optOut: nowOptOut,
              optOutDetails: nowOptOut
                ? {
                    at: "2026-12-21T12:00:00.000Z",
                    actorName: "Marina Costa",
                    reason: "Descadastrado",
                  }
                : null,
              history: [],
              payments: [],
            },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          contacts: [
            {
              id: contactId,
              name: "Beatriz",
              type: "PF",
              email: "beatriz@example.com",
              origin: "Site",
              funnel: "Inbound",
              stage: 0,
              owner: "user-1",
              ownerName: "Marina Costa",
              created: "2026-12-01T10:00:00.000Z",
              optOut: false,
            },
          ],
          total: 1,
        }),
      };
    });

    await goToContacts(model);
    model.dispatch(model.view.find(`[data-action="profile"][data-id="${contactId}"]`), "click");
    await wait(60);
    model.dispatch(model.view.find(`[data-action="contact-mail"][data-id="${contactId}"]`), "click");
    await wait(40);

    model.view.find('#modal [name="subject"]').value = "Assunto";
    model.view.find('#modal [name="body"]').value = "Mensagem";
    model.dispatch(model.view.find("#modal form"), "submit");
    await wait(80);

    assert.equal(profileCalls, 2);
    assert.match(String(model.modal?.markup ?? ""), /Contato com opt-out ativo/);
    assert.match(String(model.toasts?.markup ?? ""), /Contato descadastrado recentemente\./);
  });

  test("oculta botão sem e-mail e aplica escape XSS na Ficha 360° e compositor", async () => {
    const contactId = randomUUID();
    const model = createControllerWithFetch(async (url) => {
      if (url.includes(`/api/contacts/${contactId}`)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            contact: {
              id: contactId,
              name: 'Nome <script>alert("xss")</script>',
              type: "PF",
              email: null,
              origin: "Site",
              funnel: "Inbound",
              stage: 0,
              owner: "user-1",
              ownerName: "Marina Costa",
              created: "2026-12-01T10:00:00.000Z",
              optOut: false,
              history: [
                {
                  id: randomUUID(),
                  at: "2026-12-21T12:00:00.000Z",
                  actorName: '<img src=x onerror="x()">',
                  action: "Nota <b>XSS</b>",
                  details: "<script>bad()</script>",
                },
              ],
              payments: [],
            },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          contacts: [
            {
              id: contactId,
              name: 'Nome <script>alert("xss")</script>',
              type: "PF",
              email: null,
              origin: "Site",
              funnel: "Inbound",
              stage: 0,
              owner: "user-1",
              ownerName: "Marina Costa",
              created: "2026-12-01T10:00:00.000Z",
              optOut: false,
            },
          ],
          total: 1,
        }),
      };
    });

    await goToContacts(model);
    model.dispatch(model.view.find(`[data-action="profile"][data-id="${contactId}"]`), "click");
    await wait(60);

    const modalHtml = String(model.modal?.markup ?? "");
    assert.doesNotMatch(modalHtml, /data-action="contact-mail"/);
    assert.doesNotMatch(modalHtml, /<script>/);
    assert.match(modalHtml, /&lt;script&gt;alert/);
  });

  test("invalida requisições em voo em logout, closeModal, cancel/close via ESC e navigate", async () => {
    const contactId = randomUUID();
    let resolveEmail!: (value: any) => void;
    let resolveProfile!: (value: any) => void;

    const model = createControllerWithFetch(async (url, init) => {
      if (url === `/api/contacts/${contactId}/email` && init?.method === "POST") {
        return new Promise((r) => {
          resolveEmail = r;
        });
      }
      if (url.includes(`/api/contacts/${contactId}`)) {
        return new Promise((r) => {
          resolveProfile = r;
        });
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          contacts: [
            {
              id: contactId,
              name: "Lucas",
              type: "PF",
              email: "lucas@example.com",
              origin: "Site",
              funnel: "Inbound",
              stage: 0,
              owner: "user-1",
              ownerName: "Marina Costa",
              created: "2026-12-01T10:00:00.000Z",
              optOut: false,
            },
          ],
          total: 1,
        }),
      };
    });

    await goToContacts(model);

    // 1) cancel/close via ESC durante profile(id) em voo
    model.dispatch(model.view.find(`[data-action="profile"][data-id="${contactId}"]`), "click");
    await wait(20);
    model.dispatch(model.view.find("#modal"), "cancel");
    model.dispatch(model.view.find("#modal"), "close");
    resolveProfile({
      ok: true,
      status: 200,
      json: async () => ({
        contact: {
          id: contactId,
          name: "Lucas",
          type: "PF",
          email: "lucas@example.com",
          origin: "Site",
          funnel: "Inbound",
          stage: 0,
          owner: "user-1",
          ownerName: "Marina Costa",
          created: "2026-12-01T10:00:00.000Z",
          optOut: false,
          history: [],
          payments: [],
        },
      }),
    });
    await wait(40);
    assert.equal(String(model.modal?.markup ?? ""), "");

    // 2) closeModal durante envio de e-mail em voo
    model.dispatch(model.view.find(`[data-action="profile"][data-id="${contactId}"]`), "click");
    await wait(20);
    resolveProfile({
      ok: true,
      status: 200,
      json: async () => ({
        contact: {
          id: contactId,
          name: "Lucas",
          type: "PF",
          email: "lucas@example.com",
          origin: "Site",
          funnel: "Inbound",
          stage: 0,
          owner: "user-1",
          ownerName: "Marina Costa",
          created: "2026-12-01T10:00:00.000Z",
          optOut: false,
          history: [],
          payments: [],
        },
      }),
    });
    await wait(40);

    model.dispatch(model.view.find(`[data-action="contact-mail"][data-id="${contactId}"]`), "click");
    await wait(30);
    model.view.find('#modal [name="subject"]').value = "Assunto";
    model.view.find('#modal [name="body"]').value = "Corpo";
    model.dispatch(model.view.find("#modal form"), "submit");
    await wait(20);

    model.dispatch(model.view.find('#modal [data-action="close"]'), "click");
    resolveEmail({
      ok: true,
      status: 201,
      json: async () => ({ delivery: { dispatched: true } }),
    });
    await wait(40);
    assert.doesNotMatch(String(model.toasts?.markup ?? ""), /E-mail individual enviado/);

    // 3) navigate e logout durante profile(id) em voo
    model.dispatch(model.view.find(`[data-action="profile"][data-id="${contactId}"]`), "click");
    await wait(20);
    model.dispatch(model.view.find('[data-action="nav"][data-id="donors"]'), "click");
    resolveProfile({
      ok: true,
      status: 200,
      json: async () => ({
        contact: {
          id: contactId,
          name: "Lucas",
          type: "PF",
          email: "lucas@example.com",
          origin: "Site",
          funnel: "Inbound",
          stage: 0,
          owner: "user-1",
          ownerName: "Marina Costa",
          created: "2026-12-01T10:00:00.000Z",
          optOut: false,
          history: [],
          payments: [],
        },
      }),
    });
    await wait(40);
    assert.equal(String(model.modal?.markup ?? ""), "");

    model.dispatch(model.view.find('[data-action="nav"][data-id="contacts"]'), "click");
    await wait(40);
    model.dispatch(model.view.find(`[data-action="profile"][data-id="${contactId}"]`), "click");
    await wait(20);
    const logoutBtn = model.view.find('[data-action="logout"]');
    if (logoutBtn) model.dispatch(logoutBtn, "click");
    resolveProfile({
      ok: true,
      status: 200,
      json: async () => ({ contact: { id: contactId, name: "Lucas" } }),
    });
    await wait(40);
    assert.equal(String(model.modal?.markup ?? ""), "");
  });

  test("restringe fallback de demonstração exclusivamente a 503 DATABASE_NOT_CONFIGURED", async () => {
    const contactId = randomUUID();
    const state = JSON.parse(globalThis.localStorage.getItem("luz-crm-state") || "{}");
    state.contacts = [
      {
        id: contactId,
        name: "Clara Demo",
        type: "PF",
        email: "clara@example.com",
        phone: "86999990002",
        document: "12345678909",
        origin: "Site",
        funnel: "Inbound",
        stage: 0,
        owner: "u1",
        created: "2026-12-01",
        history: [],
        payments: [],
      },
    ];
    globalThis.localStorage.setItem("luz-crm-state", JSON.stringify(state));

    let mode: "500" | "503" = "500";

    const model = createControllerWithFetch(async (url, init) => {
      if (url === `/api/contacts/${contactId}/email` && init?.method === "POST") {
        if (mode === "500") {
          return {
            ok: false,
            status: 500,
            json: async () => ({ error: "Falha interna no servidor." }),
          };
        }
        return {
          ok: false,
          status: 503,
          json: async () => ({
            error: "Banco de dados não configurado.",
            code: "DATABASE_NOT_CONFIGURED",
          }),
        };
      }
      if (url.includes(`/api/contacts/${contactId}`)) {
        if (mode === "500") {
          return {
            ok: false,
            status: 500,
            json: async () => ({ error: "Erro interno 500." }),
          };
        }
        return {
          ok: false,
          status: 503,
          json: async () => ({
            error: "Banco de dados não configurado.",
            code: "DATABASE_NOT_CONFIGURED",
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          contacts: [
            {
              id: contactId,
              name: "Clara Demo",
              type: "PF",
              email: "clara@example.com",
              origin: "Site",
              funnel: "Inbound",
              stage: 0,
              owner: "user-1",
              ownerName: "Marina Costa",
              created: "2026-12-01T10:00:00.000Z",
              optOut: false,
            },
          ],
          total: 1,
        }),
      };
    });

    await goToContacts(model);

    // 500 em profile() não ativa fallback demo
    model.dispatch(model.view.find(`[data-action="profile"][data-id="${contactId}"]`), "click");
    await wait(60);
    assert.equal(String(model.modal?.markup ?? ""), "");
    assert.match(String(model.toasts?.markup ?? ""), /Erro interno 500\./);

    // 503 DATABASE_NOT_CONFIGURED em profile() ativa fallback demo
    mode = "503";
    model.dispatch(model.view.find(`[data-action="profile"][data-id="${contactId}"]`), "click");
    await wait(60);
    assert.match(String(model.modal?.markup ?? ""), /Clara Demo/);

    // 500 em contactMailForm() não ativa fallback demo
    mode = "500";
    model.dispatch(model.view.find(`[data-action="contact-mail"][data-id="${contactId}"]`), "click");
    await wait(40);
    model.view.find('#modal [name="subject"]').value = "Assunto";
    model.view.find('#modal [name="body"]').value = "Corpo";
    model.dispatch(model.view.find("#modal form"), "submit");
    await wait(60);
    assert.match(String(model.modal?.markup ?? ""), /Falha interna no servidor\./);

    // 503 DATABASE_NOT_CONFIGURED em contactMailForm() ativa fallback demo
    mode = "503";
    model.dispatch(model.view.find("#modal form"), "submit");
    await wait(80);
    assert.match(String(model.toasts?.markup ?? ""), /E-mail individual registrado na linha do tempo\./);
  });
});
