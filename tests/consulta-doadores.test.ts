import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  exportContactsToCSV,
  filterContactsList,
  getContact360FromDatabase,
  isContactSocioInscrito,
  queryContactsFromDatabase,
} from "../src/lib/contact-service.ts";
import { createViewState } from "../src/lib/view-state.js";
import { createCRMController } from "../src/lib/crm-controller.js";
import type { Contact } from "../src/types/crm.ts";
import D from "./fixtures/seed.cjs";

describe("Issue #44 [PB-018]: Regras unitárias de consulta de doadores e Sócio Inscrito", () => {
  test("isContactSocioInscrito prioriza o cálculo dinâmico do servidor e mantém fallback local", () => {
    const baseContact: Contact = {
      id: "c-1",
      name: "Doador Teste",
      email: "doador@luz.example",
      phone: "86999990000",
      document: "",
      type: "PF",
      origin: "Site",
      funnel: "Inbound",
      stage: 3,
      owner: "u-1",
      created: "2026-01-10T10:00:00.000Z",
      optOut: false,
      history: [],
      plan: {
        mode: "Recorrente",
        amount: 100,
        due: 10,
        since: "2026-01-10",
        status: "Ativo",
      },
    };

    assert.equal(isContactSocioInscrito(baseContact, []), true);
    assert.equal(
      isContactSocioInscrito(
        { ...baseContact, socioInscrito: false, receivedCount: 1 },
        [],
      ),
      false,
    );
    assert.equal(
      isContactSocioInscrito(
        { ...baseContact, plan: undefined, socioInscrito: true },
        [],
      ),
      false,
    );
  });

  test("filterContactsList e exportContactsToCSV respeitam donorsOnly, enrolled, mode e socioInscrito dinâmico", () => {
    const contacts: Contact[] = [
      {
        id: "lead-1",
        name: "Lead Puro",
        email: "lead@luz.example",
        phone: "",
        document: "",
        type: "PF",
        origin: "Site",
        funnel: "Inbound",
        stage: 1,
        owner: "u-1",
        created: "2026-01-01T10:00:00.000Z",
        optOut: false,
        socioInscrito: false,
        receivedCount: 0,
        totalReceived: 0,
        history: [],
      },
      {
        id: "donor-enrolled",
        name: "Doador Sem Pagamento",
        email: "inscrito@luz.example",
        phone: "",
        document: "",
        type: "PF",
        origin: "Site",
        funnel: "Inbound",
        stage: 3,
        owner: "u-1",
        created: "2026-01-02T10:00:00.000Z",
        optOut: false,
        socioInscrito: true,
        receivedCount: 0,
        totalReceived: 0,
        plan: {
          mode: "Recorrente",
          amount: 100,
          due: 10,
          since: "2026-01-02",
          status: "Ativo",
        },
        history: [],
      },
      {
        id: "donor-paid",
        name: "Doador Com Pagamento",
        email: "pago@luz.example",
        phone: "",
        document: "",
        type: "PF",
        origin: "WhatsApp",
        funnel: "Outbound",
        stage: 3,
        owner: "u-1",
        created: "2026-01-03T10:00:00.000Z",
        optOut: false,
        socioInscrito: false,
        receivedCount: 1,
        totalReceived: 150,
        plan: {
          mode: "Pontual",
          amount: 150,
          due: null,
          since: "2026-01-03",
          status: "Ativo",
        },
        history: [],
      },
    ];

    assert.deepEqual(
      filterContactsList(contacts, { donorsOnly: true }).map((c) => c.id),
      ["donor-enrolled", "donor-paid"],
    );
    assert.deepEqual(
      filterContactsList(contacts, { donorsOnly: true, enrolled: true }).map(
        (c) => c.id,
      ),
      ["donor-enrolled"],
    );
    assert.deepEqual(
      filterContactsList(contacts, { donorsOnly: true, enrolled: false }).map(
        (c) => c.id,
      ),
      ["donor-paid"],
    );
    assert.deepEqual(
      filterContactsList(contacts, { donorsOnly: true, mode: "Pontual" }).map(
        (c) => c.id,
      ),
      ["donor-paid"],
    );
    assert.deepEqual(
      filterContactsList(contacts, {
        tab: "donors",
        status: "Sócio Inscrito",
      }).map((c) => c.id),
      ["donor-enrolled"],
    );

    const csv = exportContactsToCSV(contacts.slice(1));
    const lines = csv.trim().split("\r\n");
    assert.equal(lines.length, 3);
    assert.match(lines[1], /"Sócio Inscrito"$/);
    assert.match(lines[2], /""$/);
  });

  test("queryContactsFromDatabase monta filtros corretos de doadores, Sócio Inscrito, suspensão e agrega recebimentos", async () => {
    const capturedWheres: any[] = [];
    const donorUnpaidId = randomUUID();
    const donorPaidId = randomUUID();
    const donorSuspendedId = randomUUID();

    const makeRow = (id: string, nome: string, suspended = false) => ({
      id,
      nome,
      email: `${id}@luz.example`,
      telefone: "86999990000",
      documento: null,
      tipoPessoa: "PF",
      origem: { nome: "Site" },
      classificacao: "inbound",
      etapaCaptacao: { ordem: 4 },
      responsavelId: "u-1",
      responsavel: { id: "u-1", nome: "Marina", email: "m@luz.example" },
      versao: 2,
      dataCadastro: new Date("2026-01-10T10:00:00.000Z"),
      preferenciasComunicacao: [],
      planosAdesao: [
        {
          modalidade: "Recorrente",
          valorPactuado: { toNumber: () => 120 },
          diaVencimento: 10,
          dataAdesao: new Date("2026-01-10T10:00:00.000Z"),
          suspensoes: suspended ? [{ id: "susp-1" }] : [],
        },
      ],
    });

    const mockPrisma = {
      contato: {
        count: async ({ where }: any) => {
          capturedWheres.push(where);
          return 3;
        },
        findMany: async () => [
          makeRow(donorUnpaidId, "Sem Pagamento"),
          makeRow(donorPaidId, "Com Pagamento"),
          makeRow(donorSuspendedId, "Suspenso Sem Pagamento", true),
        ],
      },
      recebimento: {
        groupBy: async () => [
          {
            contatoId: donorPaidId,
            _count: { _all: 2 },
            _sum: { valorRecebido: { toNumber: () => 240.5 } },
          },
        ],
      },
    };

    const result = await queryContactsFromDatabase(mockPrisma, {
      tab: "donors",
      status: "Sócio Inscrito",
      mode: "Recorrente",
    });

    assert.equal(capturedWheres.length, 1);
    assert.deepEqual(capturedWheres[0].planosAdesao, {
      some: { modalidade: "Recorrente" },
    });
    assert.deepEqual(capturedWheres[0].recebimentos, {
      none: { valorRecebido: { gt: 0 } },
    });

    const unpaid = result.contacts.find((c) => c.id === donorUnpaidId)!;
    const paid = result.contacts.find((c) => c.id === donorPaidId)!;
    const suspended = result.contacts.find((c) => c.id === donorSuspendedId)!;

    assert.equal(unpaid.socioInscrito, true);
    assert.equal(unpaid.receivedCount, 0);
    assert.equal(unpaid.totalReceived, 0);
    assert.equal(unpaid.plan?.status, "Ativo");

    assert.equal(paid.socioInscrito, false);
    assert.equal(paid.receivedCount, 2);
    assert.equal(paid.totalReceived, 240.5);

    assert.equal(suspended.socioInscrito, true);
    assert.equal(suspended.plan?.status, "Suspenso");

    // Filtros contraditórios retornam vazio sem nem consultar o banco
    for (const contradictory of [
      { tab: "donors", status: "Potencial doador" },
      { donorsOnly: true, tab: "leads" },
      { tab: "leads", status: "Sócio Inscrito" },
      { tab: "donors", status: "Sócio Inscrito", enrolled: false },
      { tab: "donors", mode: "Invalida" },
    ]) {
      const empty = await queryContactsFromDatabase(mockPrisma, contradictory);
      assert.equal(empty.total, 0);
      assert.deepEqual(empty.contacts, []);
    }
    assert.equal(capturedWheres.length, 1);
  });

  test("getContact360FromDatabase recalcula socioInscrito e payments dinamicamente conforme recebimentos", async () => {
    const contactId = randomUUID();
    let hasPayment = false;

    const mockPrisma = {
      contato: {
        findFirst: async () => ({
          id: contactId,
          nome: "Doador 360",
          email: "d360@luz.example",
          telefone: "86999990000",
          documento: null,
          tipoPessoa: "PF",
          origem: { nome: "Site" },
          classificacao: "inbound",
          etapaCaptacao: { ordem: 4 },
          responsavelId: "u-1",
          responsavel: { id: "u-1", nome: "Marina", email: "m@luz.example" },
          versao: 2,
          dataCadastro: new Date("2026-01-10T10:00:00.000Z"),
          preferenciasComunicacao: [],
          interacoes: [],
          respostasContato: [],
          planosAdesao: [
            {
              modalidade: "Pontual",
              valorPactuado: { toNumber: () => 200 },
              diaVencimento: null,
              dataAdesao: new Date("2026-01-10T10:00:00.000Z"),
              suspensoes: [],
            },
          ],
          recebimentos: hasPayment
            ? [
                {
                  id: randomUUID(),
                  contatoId: contactId,
                  valorRecebido: { toNumber: () => 200 },
                  dataPagamento: new Date("2026-01-12T00:00:00.000Z"),
                  criadoEm: new Date("2026-01-12T12:00:00.000Z"),
                  referenciaPix: "PIX-360",
                  comprovanteArquivoId: null,
                  registradoPorId: "u-1",
                  registradoPor: { id: "u-1", nome: "Marina" },
                  planoAdesao: { modalidade: "Pontual" },
                  competencia: null,
                  recibo: { codigo: "LUZ-00001" },
                },
              ]
            : [],
        }),
      },
      eventoAuditoria: { findMany: async () => [] },
      usuario: { findMany: async () => [] },
    };

    const before = await getContact360FromDatabase(mockPrisma, contactId);
    assert.ok(before);
    assert.equal(before.socioInscrito, true);
    assert.equal(before.receivedCount, 0);
    assert.equal(before.totalReceived, 0);
    assert.equal(before.payments?.length, 0);

    hasPayment = true;
    const after = await getContact360FromDatabase(mockPrisma, contactId);
    assert.ok(after);
    assert.equal(after.socioInscrito, false);
    assert.equal(after.receivedCount, 1);
    assert.equal(after.totalReceived, 200);
    assert.equal(after.payments?.length, 1);
    assert.equal(after.payments?.[0].receipt, "LUZ-00001");
  });
});

describe("Issue #44 [PB-018]: Interface da tela Doadores integrada ao servidor", () => {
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

  test("tela Doadores consulta API, exibe tag Sócio Inscrito dinamicamente e a remove após confirmação de pagamento", async () => {
    const requests: string[] = [];
    let paymentConfirmed = false;
    const donorId = randomUUID();

    const buildDonor = (): Contact => ({
      id: donorId,
      name: "Beatriz Doadora",
      email: "beatriz@luz.example",
      phone: "86999887766",
      document: "",
      type: "PF",
      origin: "Site",
      funnel: "Inbound",
      stage: 3,
      owner: "admin",
      ownerName: "Marina Costa",
      version: 2,
      created: "2026-01-10T10:00:00.000Z",
      optOut: false,
      socioInscrito: !paymentConfirmed,
      receivedCount: paymentConfirmed ? 1 : 0,
      totalReceived: paymentConfirmed ? 150 : 0,
      plan: {
        mode: "Recorrente",
        amount: 150,
        due: 10,
        since: "2026-01-10",
        adheredAt: "2026-01-10T10:00:00.000Z",
        status: "Ativo",
      },
      payments: paymentConfirmed
        ? [
            {
              id: randomUUID(),
              contactId: donorId,
              amount: 150,
              date: "2026-01-12",
              period: "2026-01",
              mode: "Recorrente",
              pix: "PIX-UI-1",
              destination: "",
              attachment: null,
              at: "2026-01-12T12:00:00.000Z",
              actor: "admin",
              actorName: "Marina Costa",
              receipt: "LUZ-00001",
            },
          ]
        : [],
      history: [],
    });

    globalThis.fetch = (async (url: string) => {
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
        return {
          ok: true,
          json: async () => ({
            users: [
              {
                id: "admin",
                name: "Marina Costa",
                role: "Administrador",
                active: true,
              },
            ],
          }),
        };
      }
      if (url.includes(`/api/contacts/${donorId}`)) {
        requests.push(url);
        return {
          ok: true,
          json: async () => ({ contact: buildDonor() }),
        };
      }
      if (url.includes("/api/contacts")) {
        requests.push(url);
        const u = new URL(url, "http://localhost");
        if (u.searchParams.get("export") === "csv") {
          return {
            ok: true,
            text: async () =>
              '\uFEFFNome;Email;Identificação\r\n"Beatriz Doadora";"beatriz@luz.example";"Sócio Inscrito"',
          };
        }
        const status = u.searchParams.get("status") || "";
        const donor = buildDonor();
        const matches =
          status === "Sócio Inscrito" ? Boolean(donor.socioInscrito) : true;
        return {
          ok: true,
          json: async () => ({
            contacts: matches ? [donor] : [],
            total: matches ? 1 : 0,
            page: 1,
            pageSize: 10,
            totalPages: 1,
          }),
        };
      }
      return { ok: false, status: 404 };
    }) as any;

    const model = createViewState(() => {});
    createCRMController(model);
    await new Promise((r) => setTimeout(r, 50));

    // 1. Navega para a página dedicada "Doadores"
    const donorsNav = model.view.find('[data-action="nav"][data-id="donors"]');
    assert.ok(donorsNav);
    model.dispatch(donorsNav, "click");
    await new Promise((r) => setTimeout(r, 50));

    const firstReq = new URL(requests[requests.length - 1], "http://localhost");
    assert.equal(firstReq.searchParams.get("tab"), "donors");

    // Antes do pagamento: exibe tag "Sócio Inscrito" e alerta na tabela
    const mainBefore = model.view.find("#main")?.textContent || "";
    assert.match(mainBefore, /Beatriz Doadora/);
    assert.match(mainBefore, /Sócio Inscrito/);
    assert.match(mainBefore, /Nenhuma doação financeira registrada/);

    // Abre Ficha 360° -> exibe aviso de Sócio Inscrito
    model.dispatch(
      model.view.find(`[data-action="profile"][data-id="${donorId}"]`),
      "click",
    );
    await new Promise((r) => setTimeout(r, 50));
    const modalBefore = model.view.find("#modal")?.textContent || "";
    assert.match(modalBefore, /Sócio Inscrito · Doador/);

    // Fecha modal e aplica filtro status = "Sócio Inscrito"
    model.dispatch(model.view.find('[data-action="close"]'), "click");
    const statusSelect = model.view.find('.filters select[name="status"]');
    assert.ok(statusSelect);
    statusSelect.value = "Sócio Inscrito";
    model.dispatch(statusSelect, "change");
    await new Promise((r) => setTimeout(r, 50));

    const filterReq = new URL(requests[requests.length - 1], "http://localhost");
    assert.equal(filterReq.searchParams.get("tab"), "donors");
    assert.equal(filterReq.searchParams.get("status"), "Sócio Inscrito");
    assert.match(
      model.view.find("#main")?.textContent || "",
      /Beatriz Doadora/,
    );

    // Exportação CSV na página Doadores consulta a API com tab=donors
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = (() => "blob:donors-csv") as any;
    URL.revokeObjectURL = (() => {}) as any;
    model.dispatch(
      model.view.find('[data-action="export-contacts"]'),
      "click",
    );
    await new Promise((r) => setTimeout(r, 50));
    const exportReq = new URL(
      requests.filter((u) => u.includes("export=csv")).at(-1)!,
      "http://localhost",
    );
    assert.equal(exportReq.searchParams.get("tab"), "donors");
    assert.equal(exportReq.searchParams.get("status"), "Sócio Inscrito");
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;

    // 2. Simula confirmação do primeiro pagamento no servidor e reconsulta
    paymentConfirmed = true;
    model.dispatch(model.view.find('[data-action="clear"]'), "click");
    await new Promise((r) => setTimeout(r, 50));

    const mainAfter = model.view.find("#main")?.textContent || "";
    assert.match(mainAfter, /Beatriz Doadora/);
    assert.doesNotMatch(mainAfter, /Nenhuma doação financeira registrada/);
    assert.match(mainAfter, /150,00/);

    // Abre Ficha 360° após pagamento -> não exibe mais aviso de Sócio Inscrito e mostra contribuição
    model.dispatch(
      model.view.find(`[data-action="profile"][data-id="${donorId}"]`),
      "click",
    );
    await new Promise((r) => setTimeout(r, 50));
    const modalAfter = model.view.find("#modal")?.textContent || "";
    assert.doesNotMatch(modalAfter, /Sócio Inscrito · Doador/);
    assert.match(modalAfter, /Contribuições/);

    model.dispose();
  });

  test("tela Doadores suporta paginação no servidor e seleção em lote preservada entre páginas", async () => {
    const requests: string[] = [];
    const donors: Contact[] = Array.from({ length: 12 }, (_, idx) => ({
      id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
      name: `Doador Pagina ${idx + 1}`,
      email: `doador${idx + 1}@luz.example`,
      phone: "86999887766",
      document: "",
      type: "PF",
      origin: "Site",
      funnel: "Inbound",
      stage: 3,
      owner: "admin",
      ownerName: "Marina Costa",
      version: 2,
      created: "2026-01-10T10:00:00.000Z",
      optOut: false,
      socioInscrito: idx % 2 === 0,
      receivedCount: idx % 2 === 0 ? 0 : 1,
      totalReceived: idx % 2 === 0 ? 0 : 100,
      plan: {
        mode: "Recorrente",
        amount: 100,
        due: 10,
        since: "2026-01-10",
        status: "Ativo",
      },
      history: [],
    }));

    globalThis.fetch = (async (url: string) => {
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
        return {
          ok: true,
          json: async () => ({
            users: [
              {
                id: "admin",
                name: "Marina Costa",
                role: "Administrador",
                active: true,
              },
            ],
          }),
        };
      }
      if (url.includes("/api/contacts")) {
        requests.push(url);
        const u = new URL(url, "http://localhost");
        const page = Number(u.searchParams.get("page") || "1");
        const pageSize = Number(u.searchParams.get("pageSize") || "10");
        return {
          ok: true,
          json: async () => ({
            contacts: donors.slice((page - 1) * pageSize, page * pageSize),
            total: donors.length,
            page,
            pageSize,
            totalPages: Math.ceil(donors.length / pageSize),
          }),
        };
      }
      return { ok: false, status: 404 };
    }) as any;

    const model = createViewState(() => {});
    createCRMController(model);
    await new Promise((r) => setTimeout(r, 50));

    model.dispatch(
      model.view.find('[data-action="nav"][data-id="donors"]'),
      "click",
    );
    await new Promise((r) => setTimeout(r, 50));

    // Seleciona primeiro doador da página 1
    const firstCheckbox = model.view.find(
      `[data-action="select-contact"][data-id="${donors[0].id}"]`,
    );
    assert.ok(firstCheckbox);
    firstCheckbox.checked = true;
    model.dispatch(firstCheckbox, "change");
    await new Promise((r) => setTimeout(r, 20));
    assert.match(
      model.view.find(".selection-count")?.textContent || "",
      /1 selecionado/,
    );

    // Avança para página 2 e seleciona um doador da página 2
    model.dispatch(model.view.find('[data-action="next"]'), "click");
    await new Promise((r) => setTimeout(r, 50));
    const page2Req = new URL(requests.at(-1)!, "http://localhost");
    assert.equal(page2Req.searchParams.get("tab"), "donors");
    assert.equal(page2Req.searchParams.get("page"), "2");

    const page2Checkbox = model.view.find(
      `[data-action="select-contact"][data-id="${donors[10].id}"]`,
    );
    assert.ok(page2Checkbox);
    page2Checkbox.checked = true;
    model.dispatch(page2Checkbox, "change");
    await new Promise((r) => setTimeout(r, 20));
    assert.match(
      model.view.find(".selection-count")?.textContent || "",
      /2 selecionados/,
    );

    // Selecionar todos do filtro consulta a API com tab=donors&pageSize=1000
    const selectFiltered = model.view.find('[data-action="select-filtered"]');
    assert.ok(selectFiltered);
    selectFiltered.checked = true;
    model.dispatch(selectFiltered, "change");
    await new Promise((r) => setTimeout(r, 50));

    const filteredReq = new URL(requests.at(-1)!, "http://localhost");
    assert.equal(filteredReq.searchParams.get("tab"), "donors");
    assert.equal(filteredReq.searchParams.get("pageSize"), "1000");
    assert.match(
      model.view.find(".selection-count")?.textContent || "",
      /12 selecionados/,
    );

    model.dispose();
  });

  test("logout e navigate invalidam requisições em voo da tela Doadores sem repovoar dados autenticados", async () => {
    const pendingResolvers: Array<(value: any) => void> = [];
    const secretDonorName = "Doador Confidencial Pós-Logout";
    const secretDonor: Contact = {
      id: randomUUID(),
      name: secretDonorName,
      email: "sigilo@luz.example",
      phone: "86999887766",
      document: "",
      type: "PF",
      origin: "Site",
      funnel: "Inbound",
      stage: 3,
      owner: "admin",
      ownerName: "Marina Costa",
      version: 1,
      created: "2026-01-10T10:00:00.000Z",
      optOut: false,
      socioInscrito: true,
      receivedCount: 0,
      totalReceived: 0,
      plan: {
        mode: "Pontual",
        amount: 300,
        due: null,
        since: "2026-01-10",
        status: "Ativo",
      },
      history: [],
    };

    globalThis.fetch = (async (url: string) => {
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
      if (url.includes("/api/contacts")) {
        return new Promise((resolve) => {
          pendingResolvers.push(resolve);
        });
      }
      return { ok: false, status: 404 };
    }) as any;

    const model = createViewState(() => {});
    createCRMController(model);
    await new Promise((r) => setTimeout(r, 50));

    // 1. Dispara navegação para Doadores (deixando a requisição em voo) e muda para Dashboard
    model.dispatch(
      model.view.find('[data-action="nav"][data-id="donors"]'),
      "click",
    );
    await new Promise((r) => setTimeout(r, 20));
    const resolveNavRace = pendingResolvers.shift();
    assert.ok(resolveNavRace, "Requisição de doadores deve estar em voo");

    model.dispatch(
      model.view.find('[data-action="nav"][data-id="dashboard"]'),
      "click",
    );
    resolveNavRace({
      ok: true,
      json: async () => ({
        contacts: [secretDonor],
        total: 1,
        page: 1,
        pageSize: 10,
        totalPages: 1,
      }),
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.doesNotMatch(
      model.view.find("#app")?.textContent || "",
      new RegExp(secretDonorName),
    );

    // 2. Dispara navegação para Doadores novamente e realiza logout com a requisição ainda pendente
    model.dispatch(
      model.view.find('[data-action="nav"][data-id="donors"]'),
      "click",
    );
    await new Promise((r) => setTimeout(r, 20));
    const resolveLogoutRace = pendingResolvers.shift();
    assert.ok(resolveLogoutRace, "Requisição de doadores deve estar em voo");

    model.dispatch(model.view.find('[data-action="logout"]'), "click");
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(model.view.find("#auth-form"), "Tela de login deve estar visível após logout");

    // Resolve a requisição antiga após o logout -> não deve renderizar nem repovoar estado
    resolveLogoutRace({
      ok: true,
      json: async () => ({
        contacts: [secretDonor],
        total: 1,
        page: 1,
        pageSize: 10,
        totalPages: 1,
      }),
    });
    await new Promise((r) => setTimeout(r, 40));

    assert.ok(
      model.view.find("#auth-form"),
      "Tela de login deve permanecer intacta após resolução tardia",
    );
    assert.doesNotMatch(
      model.view.find("#app")?.textContent || "",
      new RegExp(secretDonorName),
    );

    model.dispose();
  });
});
