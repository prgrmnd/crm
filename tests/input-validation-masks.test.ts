import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import D from "../src/lib/domain.cjs";
import { createContactInDatabase } from "../src/lib/contact-service.ts";
import { validatePlanAdhesion } from "../src/lib/plan-validation.ts";

const KEY = "luz-crm-v1";
const tick = () => new Promise((resolve) => setTimeout(resolve, 25));

describe("Formatadores e validadores compartilhados de inputs (domain.cjs)", () => {
  test("telefone formata progressivamente, remove DDI +55 e bloqueia DDD/sequência inválida", () => {
    assert.equal(D.normalizePhoneDigits("+55 (86) 99988-7766"), "86999887766");
    assert.equal(D.normalizePhoneDigits("558633221100"), "8633221100");
    assert.equal(D.formatPhone("(55) 99988-77665"), "(55) 99988-7766");
    assert.equal(D.formatPhone("+55 (86) 99988-7766"), "(86) 99988-7766");
    assert.equal(D.formatPhone("8633221100"), "(86) 3322-1100");
    assert.equal(D.formatPhone("869998"), "(86) 9998");
    assert.equal(D.formatPhone("86"), "86");

    assert.equal(D.phoneValid("(86) 99988-7766"), true);
    assert.equal(D.phoneValid("+55 (86) 99988-7766"), true);
    assert.equal(D.phoneValid("8633221100"), true);
    assert.equal(D.phoneValid(""), true);

    for (const invalid of [
      "00999887766",
      "01999887766",
      "20999887766",
      "11111111111",
      "0000000000",
      "99999999999",
      "86888887777",
      "8601234567",
      "86999",
    ]) {
      assert.equal(D.phoneValid(invalid), false, `deveria rejeitar ${invalid}`);
    }
  });

  test("CPF e CNPJ formatam corretamente em comprimentos intermediários e validam dígitos", () => {
    assert.equal(D.formatDocument("5299822472", "PF"), "529.982.247-2");
    assert.equal(D.formatDocument("52998224725", "PF"), "529.982.247-25");
    assert.equal(D.formatDocument("1122233300", "PJ"), "11.222.333/00");
    assert.equal(D.formatDocument("112223330001", "PJ"), "11.222.333/0001");
    assert.equal(D.formatDocument("11222333000181", "PJ"), "11.222.333/0001-81");

    assert.equal(D.documentValid("529.982.247-25", "PF"), true);
    assert.equal(D.documentValid("11.222.333/0001-81", "PJ"), true);
    assert.equal(D.documentValid("529.982.247-25", "PJ"), false);
    assert.equal(D.documentValid("11.222.333/0001-81", "PF"), false);
    assert.equal(D.documentValid("111.111.111-11", "PF"), false);
  });

  test("nome e e-mail rejeitam entradas degeneradas e preservam formatos legítimos", () => {
    assert.equal(D.normalizeName("  Maria   da   Silva  "), "Maria da Silva");
    assert.equal(D.nameValid("Maria da Silva"), true);
    assert.equal(D.nameValid("2M Serviços Ltda"), true);
    assert.equal(D.nameValid("J. O'Connor"), true);
    for (const invalidName of ["", "A", "12345", "---", "@@@"]) {
      assert.equal(D.nameValid(invalidName), false, `deveria rejeitar ${invalidName}`);
    }

    assert.equal(D.emailValid("maria.silva+crm@ong.org.br"), true);
    assert.equal(D.emailValid("pessoa@exemplo.com"), true);
    for (const invalidEmail of [
      "a@b.c",
      "teste@dominio..com",
      "teste@-dominio.com",
      ".inicio@exemplo.com",
      "fim.@exemplo.com",
      "sem-arroba.com",
    ]) {
      assert.equal(D.emailValid(invalidEmail), false, `deveria rejeitar ${invalidEmail}`);
    }
  });

  test("parseCurrencyBRL e validatePlanAdhesion aceitam formato PT-BR e bloqueiam entradas inválidas", () => {
    assert.equal(D.parseCurrencyBRL("175"), 175);
    assert.equal(D.parseCurrencyBRL("175,50"), 175.5);
    assert.equal(D.parseCurrencyBRL("1.250,50"), 1250.5);
    assert.equal(D.parseCurrencyBRL("R$ 1.250,50"), 1250.5);
    assert.equal(D.parseCurrencyBRL("12.50"), 12.5);
    assert.equal(D.parseCurrencyBRL("1.250"), 1250);
    assert.equal(D.formatCurrencyInput(1250.5), "1.250,50");
    assert.equal(D.sanitizeCurrencyInput("R$ 12e3,456-abc"), "123,45");
    assert.equal(D.sanitizeCurrencyInput("1250"), "1.250");
    assert.equal(D.sanitizeCurrencyInput("1250,5"), "1.250,5");

    for (const bad of ["", "abc", "-10", "1e5", "10,123", "1..2", "1.2.3"]) {
      assert.ok(Number.isNaN(D.parseCurrencyBRL(bad)), `deveria rejeitar ${bad}`);
    }

    assert.deepEqual(
      validatePlanAdhesion({ modalidade: "Recorrente", valor: "1.250,50", diaVencimento: 10 }),
      {
        ok: true,
        value: { modalidade: "Recorrente", valor: 1250.5, diaVencimento: 10 },
      },
    );
  });
});

describe("Validação de backend em createContactInDatabase", () => {
  const actor = {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Admin",
    nome: "Admin",
    email: "admin@exemplo.com",
    profile: "administrador" as const,
    perfil: "administrador" as const,
  };

  function makeTx() {
    let createdData: any = null;
    const originRow = {
      id: "orig-1",
      codigo: "indicacao",
      nome: "Indicação",
      classificacaoFixa: null,
    };
    const baseContactRow = {
      id: "22222222-2222-4222-8222-222222222222",
      origemId: originRow.id,
      classificacao: "inbound",
      etapaCaptacaoId: "stage-1",
      responsavelId: actor.id,
      dataCadastro: new Date("2026-12-20T12:00:00.000Z"),
      excluidoEm: null,
      versao: 1,
      origem: { nome: "Indicação" },
      etapaCaptacao: { ordem: 1, nome: "Aprendizado e descoberta", codigo: "aprendizado_descoberta" },
      responsavel: { id: actor.id, nome: actor.nome, email: actor.email, ativo: true },
      preferenciasComunicacao: [],
    };
    const currentContactRow = () => ({
      ...baseContactRow,
      ...(createdData ?? {}),
      id: baseContactRow.id,
    });
    const tx: any = {
      origem: {
        findFirst: async () => originRow,
        findMany: async () => [originRow],
      },
      etapaCaptacao: {
        findUnique: async () => ({ id: "stage-1", ordem: 1, nome: "Aprendizado e descoberta", codigo: "aprendizado_descoberta" }),
      },
      usuario: {
        findFirst: async () => ({ id: actor.id, nome: actor.nome, email: actor.email, ativo: true }),
      },
      contato: {
        findFirst: async (args: any) => (args?.where?.id ? currentContactRow() : null),
        findUnique: async () => currentContactRow(),
        findUniqueOrThrow: async () => currentContactRow(),
        create: async ({ data }: any) => {
          createdData = data;
          return currentContactRow();
        },
      },
      postCadastroRegra: {
        findFirst: async () => null,
      },
      postCadastroExecucao: {
        findUnique: async () => null,
        update: async () => ({ id: "exec-1" }),
      },
      $queryRaw: async () => [{ id: "exec-1" }],
      eventoAuditoria: {
        create: async () => ({ id: "audit-1" }),
      },
      eventoDominio: {
        create: async () => ({ id: "event-1" }),
      },
    };
    return { tx, getCreated: () => createdData };
  }

  test("rejeita nome degenerado, DDD inválido e e-mail malformado e normaliza +55 no telefone", async () => {
    const { tx } = makeTx();
    await assert.rejects(
      () =>
        createContactInDatabase(
          tx,
          actor,
          { name: "12345", email: "ok@exemplo.com", origin: "Indicação", funnel: "Inbound" },
          "corr-1",
        ),
      /mínimo 2 caracteres com letras/i,
    );
    await assert.rejects(
      () =>
        createContactInDatabase(
          tx,
          actor,
          { name: "Maria Luz", phone: "00999887766", origin: "Indicação", funnel: "Inbound" },
          "corr-2",
        ),
      /telefone válido com DDD/i,
    );
    await assert.rejects(
      () =>
        createContactInDatabase(
          tx,
          actor,
          { name: "Maria Luz", email: "a@b.c", origin: "Indicação", funnel: "Inbound" },
          "corr-3",
        ),
      /e-mail válido/i,
    );

    const ok = makeTx();
    const saved = await createContactInDatabase(
      ok.tx,
      actor,
      {
        name: "  Maria   Luz  ",
        type: "PF",
        phone: "+55 (86) 99988-7766",
        document: "529.982.247-25",
        origin: "Indicação",
        funnel: "Inbound",
      },
      "corr-4",
    );
    assert.equal(saved.name, "Maria Luz");
    assert.equal(saved.phone, "86999887766");
    assert.equal(saved.document, "52998224725");
    assert.equal(ok.getCreated().telefone, "86999887766");
  });
});

describe("UI de formulários de contatos e doadores (máscaras, exibição e erros inline)", () => {
  let prevWindow: any;
  let prevStorage: any;
  let prevFetch: any;
  const models: any[] = [];

  beforeEach(() => {
    prevWindow = (globalThis as any).window;
    prevStorage = (globalThis as any).localStorage;
    prevFetch = (globalThis as any).fetch;
  });

  afterEach(() => {
    while (models.length) models.pop().dispose();
    (globalThis as any).window = prevWindow;
    (globalThis as any).localStorage = prevStorage;
    (globalThis as any).fetch = prevFetch;
  });

  async function bootUi(convertBodies: any[] = []) {
    const admin = {
      id: "11111111-1111-4111-8111-111111111111",
      name: "Admin",
      email: "admin@exemplo.com",
      role: "Administrador",
      active: true,
    };
    const contact = {
      id: "22222222-2222-4222-8222-222222222222",
      name: "Ana Clara",
      email: "ana@exemplo.com",
      phone: "86999887766",
      document: "52998224725",
      type: "PF",
      origin: "Indicação",
      funnel: "Inbound",
      stage: 0,
      owner: admin.id,
      ownerName: admin.name,
      version: 1,
      created: "2026-01-10T12:00:00.000Z",
      history: [],
      optOut: false,
      plan: null,
    };

    const storage: Record<string, string> = {};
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
    (globalThis as any).window = {
      location: { hash: "" },
      addEventListener() {},
      removeEventListener() {},
      scrollTo() {},
    };
    (globalThis as any).fetch = async (input: any, init: any = {}) => {
      const url = String(input);
      const method = (init.method || "GET").toUpperCase();
      if (url.includes("/api/auth/session")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            user: {
              id: admin.id,
              name: admin.name,
              email: admin.email,
              profile: "administrador",
            },
          }),
        };
      }
      if (url.includes("/api/users")) {
        return { ok: true, status: 200, json: async () => ({ users: [admin] }) };
      }
      if (url.includes("/converter") && method === "POST") {
        const body = JSON.parse(init.body || "{}");
        convertBodies.push(body);
        const updated = {
          ...contact,
          stage: 3,
          version: 2,
          plan: {
            id: "33333333-3333-4333-8333-333333333333",
            mode: body.modalidade,
            amount: body.valor,
            due: body.diaVencimento,
            since: "2026-12-16",
            status: "Ativo",
          },
        };
        return { ok: true, status: 201, json: async () => ({ contact: updated }) };
      }
      if (url.includes(`/api/contacts/${contact.id}`)) {
        return { ok: true, status: 200, json: async () => ({ contact }) };
      }
      if (url.includes("/api/contacts")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            contacts: [contact],
            total: 1,
            page: 1,
            pageSize: 20,
            totalPages: 1,
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    const { createViewState } = await import("../src/lib/view-state.js");
    const { createCRMController } = await import("../src/lib/crm-controller.js");
    const model = createViewState(() => {});
    models.push(model);
    createCRMController(model);
    await tick();
    await tick();
    return { model, contact };
  }

  test("Ficha 360° e modal de edição exibem telefone e CPF formatados, alternam rótulo PF/PJ e validam inline no blur", async () => {
    const { model, contact } = await bootUi();
    model.dispatch(model.app.find('[data-action="nav"][data-id="contacts"]'), "click");
    await tick();
    await tick();

    model.dispatch(model.app.find(`[data-action="profile"][data-id="${contact.id}"]`), "click");
    await tick();
    await tick();

    const profileMarkup = model.modal.markup;
    assert.match(profileMarkup, /\(86\) 99988-7766/);
    assert.match(profileMarkup, /529\.982\.247-25/);

    model.dispatch(model.modal.find(`[data-action="contact"][data-id="${contact.id}"]`), "click");
    await tick();

    const form = model.view.find("#modal-form");
    assert.equal(form.find('[name="phone"]').value, "(86) 99988-7766");
    assert.equal(form.find('[name="document"]').value, "529.982.247-25");
    assert.equal(form.find('label[for="f-document"]').textContent, "CPF (opcional)");
    assert.equal(form.find('[name="document"]').getAttribute("maxlength"), "14");

    // Trocar para PJ deve atualizar rótulo, placeholder, maxlength e sinalizar CPF como CNPJ inválido
    const typeSelect = form.find('[name="type"]');
    typeSelect.value = "PJ";
    model.dispatch(typeSelect, "change");
    await tick();
    assert.equal(form.find('label[for="f-document"]').textContent, "CNPJ (opcional)");
    assert.equal(form.find('[name="document"]').getAttribute("maxlength"), "18");
    assert.equal(form.find('[name="document"]').getAttribute("aria-invalid"), "true");
    assert.match(form.find("#err-document").textContent, /CNPJ inválido/i);

    // Voltar para PF limpa erro do documento
    typeSelect.value = "PF";
    model.dispatch(typeSelect, "change");
    await tick();
    assert.equal(form.find('[name="document"]').getAttribute("aria-invalid"), null);

    // Testar blur com telefone inválido e depois colagem com +55
    const phoneInput = form.find('[name="phone"]');
    phoneInput.value = "00999887766";
    model.dispatch(phoneInput, "blur");
    await tick();
    assert.equal(phoneInput.getAttribute("aria-invalid"), "true");
    assert.match(form.find("#err-phone").textContent, /DDD/i);

    phoneInput.value = "+55 (86) 99988-7766";
    model.dispatch(phoneInput, "input");
    await tick();
    assert.equal(phoneInput.value, "(86) 99988-7766");
    assert.equal(phoneInput.getAttribute("aria-invalid"), null);
  });

  test("formulário de conversão em doador trata valor monetário PT-BR, valida inline e envia número correto à API", async () => {
    const convertBodies: any[] = [];
    const { model, contact } = await bootUi(convertBodies);
    model.dispatch(model.app.find('[data-action="nav"][data-id="contacts"]'), "click");
    await tick();
    await tick();

    model.dispatch(model.app.find(`[data-action="profile"][data-id="${contact.id}"]`), "click");
    await tick();
    await tick();

    model.dispatch(model.modal.find(`[data-action="convert"][data-id="${contact.id}"]`), "click");
    await tick();

    const form = model.view.find("#modal-form");
    const amount = form.find('[name="amount"]');
    amount.value = "R$ 1.250,50";
    model.dispatch(amount, "input");
    assert.equal(amount.value, "1.250,50");
    model.dispatch(amount, "blur");
    assert.equal(amount.value, "1.250,50");
    assert.equal(amount.getAttribute("aria-invalid"), null);

    model.dispatch(form, "submit");
    await tick();
    await tick();

    assert.equal(convertBodies.length, 1);
    assert.deepEqual(convertBodies[0], {
      modalidade: "Recorrente",
      valor: 1250.5,
      diaVencimento: 10,
    });
  });

  test("formata em tempo real durante a digitação mesmo quando React dispara onChange logo após onInput com DOM montado", async () => {
    const { model } = await bootUi();
    model.dispatch(model.app.find('[data-action="nav"][data-id="contacts"]'), "click");
    await tick();
    await tick();

    model.dispatch(model.app.find('[data-action="contact"]'), "click");
    await tick();

    const form = model.view.find("#modal-form");
    const phoneNode = form.find('[name="phone"]');
    const docNode = form.find('[name="document"]');

    // Simula refs reais do DOM montados pelo React (onde onInput e onChange disparam no mesmo tick)
    const createMockRef = (initial = "") => ({
      tagName: "INPUT",
      type: "text",
      value: initial,
      checked: false,
      files: [],
      selectionStart: initial.length,
      setSelectionRange(start: number) {
        this.selectionStart = start;
      },
    });
    const phoneRef = createMockRef("");
    const docRef = createMockRef("");
    model.mount(phoneNode, phoneRef);
    model.mount(docNode, docRef);

    const typeKey = (node: any, ref: any, ch: string) => {
      ref.value += ch;
      ref.selectionStart = ref.value.length;
      model.dispatch(node, "input", { target: ref });
      model.dispatch(node, "change", { target: ref });
    };

    // Digitar celular tecla por tecla + 2 dígitos extras que devem ser bloqueados imediatamente
    for (const ch of "8699988776699") {
      typeKey(phoneNode, phoneRef, ch);
    }
    assert.equal(phoneRef.value, "(86) 99988-7766");
    assert.equal(phoneNode.value, "(86) 99988-7766");

    // Digitar CPF tecla por tecla + letras e dígitos extras
    for (const ch of "529a982b2472599") {
      typeKey(docNode, docRef, ch);
    }
    assert.equal(docRef.value, "529.982.247-25");
    assert.equal(docNode.value, "529.982.247-25");
  });
});
