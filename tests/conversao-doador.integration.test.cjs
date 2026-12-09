const assert = require("node:assert/strict");
const { createHash, randomBytes, randomUUID } = require("node:crypto");
const { test } = require("node:test");

const SENHA_HASH =
  "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0";

async function load() {
  const [
    { NextRequest },
    { POST },
    { SESSION_COOKIE },
    { getPrismaClient },
    { __testHooks },
  ] = await Promise.all([
    import("next/server"),
    import("../src/app/api/contacts/[id]/converter/route.ts"),
    import("../src/lib/auth-service.ts"),
    import("../src/lib/prisma.ts"),
    import("../src/lib/plan-service.ts"),
  ]);
  return {
    NextRequest,
    POST,
    SESSION_COOKIE,
    prisma: getPrismaClient(),
    testHooks: __testHooks,
  };
}

async function criarFixture(prisma) {
  const userId = randomUUID();
  const token = randomBytes(32).toString("base64url");
  await prisma.usuario.create({
    data: {
      id: userId,
      nome: "Operador da issue 45",
      email: `${userId}@luz.example`,
      senhaHash: SENHA_HASH,
      perfil: "administrador",
    },
  });
  await prisma.sessao.create({
    data: {
      usuarioId: userId,
      tokenHash: createHash("sha256").update(token).digest("hex"),
      expiraEm: new Date(Date.now() + 30 * 60 * 1000),
    },
  });

  const origem = await prisma.origem.findFirstOrThrow({
    where: { codigo: "site" },
  });
  const etapa = await prisma.etapaCaptacao.findFirstOrThrow({
    where: { ordem: 1 },
  });
  const contactId = randomUUID();
  await prisma.contato.create({
    data: {
      id: contactId,
      tipoPessoa: "PF",
      nome: `Contato issue 45 ${randomUUID().slice(0, 8)}`,
      email: `${randomUUID()}@luz.example`,
      origemId: origem.id,
      classificacao: "inbound",
      etapaCaptacaoId: etapa.id,
      responsavelId: userId,
      criadoPorId: userId,
      dataCadastro: new Date(),
    },
  });
  return { userId, token, contactId };
}

function request(deps, fixture, payload, idempotencyKey) {
  const headers = {
    cookie: `${deps.SESSION_COOKIE}=${fixture.token}`,
    "content-type": "application/json",
  };
  if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
  return new deps.NextRequest(
    `http://localhost/api/contacts/${fixture.contactId}/converter`,
    {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    },
  );
}

async function assertSemLancamentosFinanceiros(prisma) {
  const tabelas = await prisma.$queryRaw`
    SELECT table_name AS "tableName"
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_name ~ '(pagamento|financeir|lancamento|parcela|receita|caixa_entrada|contribuicao|doacao)'
  `;
  assert.equal(
    tabelas.length,
    0,
    `Tabelas financeiras inesperadas: ${tabelas.map((t) => t.tableName).join(", ")}`,
  );
  for (const { tableName } of tabelas) {
    const [row] = await prisma.$queryRawUnsafe(
      `SELECT COUNT(*)::int AS total FROM "${tableName.replace(/"/g, '""')}"`,
    );
    assert.equal(row.total, 0);
  }
}

async function assertEventoAdministrativo(prisma, contactId, planoId) {
  const eventos = await prisma.eventoDominio.findMany({
    where: { contatoId: contactId },
  });

  assert.equal(eventos.length, 1);
  assert.equal(eventos[0].tipo, "adesao.plano_formalizado");
  assert.equal(eventos[0].agregadoTipo, "PlanoAdesao");
  assert.equal(eventos[0].agregadoId, planoId);
  assert.equal(eventos[0].payload.semLancamentoFinanceiro, true);

  const mensagens = await prisma.caixaSaida.findMany({
    where: { eventoId: eventos[0].id },
  });
  assert.equal(mensagens.length, 1);
  assert.equal(mensagens[0].topico, "adesao.plano_formalizado");
  assert.equal(mensagens[0].situacao, "pendente");

  const auditoria = await prisma.eventoAuditoria.findMany({
    where: { contatoId: contactId },
  });
  assert.ok(auditoria.some((evento) => evento.acao === "Conversão em doador"));
}

test("[Issue #45] conversão Pontual cria plano, etapa e evento sem lançamento financeiro", async () => {
  const deps = await load();
  const fixture = await criarFixture(deps.prisma);
  const response = await deps.POST(
    request(deps, fixture, {
      modalidade: "Pontual",
      valor: 75.5,
      diaVencimento: null,
    }),
    { params: Promise.resolve({ id: fixture.contactId }) },
  );

  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.plan.mode, "Pontual");
  assert.equal(body.plan.amount, 75.5);
  assert.equal(body.plan.due, null);
  assert.equal(body.contact.plan.mode, "Pontual");
  assert.equal(body.contact.stage, 3);

  const planos = await deps.prisma.planoAdesao.findMany({
    where: { contatoId: fixture.contactId },
  });
  assert.equal(planos.length, 1);
  assert.equal(planos[0].modalidade, "Pontual");
  assert.equal(planos[0].diaVencimento, null);
  assert.equal(planos[0].valorPactuado.toNumber(), 75.5);

  const contato = await deps.prisma.contato.findUniqueOrThrow({
    where: { id: fixture.contactId },
    include: { etapaCaptacao: true },
  });
  assert.equal(contato.etapaCaptacao.ordem, 4);
  const movimentacoes = await deps.prisma.contatoEtapa.findMany({
    where: { contatoId: fixture.contactId },
  });
  assert.equal(movimentacoes.length, 1);
  assert.equal(movimentacoes[0].etapaId, contato.etapaCaptacaoId);

  await assertEventoAdministrativo(deps.prisma, fixture.contactId, planos[0].id);
  await assertSemLancamentosFinanceiros(deps.prisma);
});

test("[Issue #45] conversão Recorrente aceita vencimento 28 e rejeita 29/30", async () => {
  const deps = await load();
  const fixture = await criarFixture(deps.prisma);
  for (const diaVencimento of [29, 30]) {
    const invalid = await deps.POST(
      request(deps, fixture, {
        modalidade: "Recorrente",
        valor: 100,
        diaVencimento,
      }),
      { params: Promise.resolve({ id: fixture.contactId }) },
    );
    assert.equal(invalid.status, 422);
    const invalidBody = await invalid.json();
    assert.equal(invalidBody.field, "diaVencimento");
    assert.equal(
      await deps.prisma.planoAdesao.count({
        where: { contatoId: fixture.contactId },
      }),
      0,
    );
  }

  const response = await deps.POST(
    request(deps, fixture, {
      modalidade: "Recorrente",
      valor: 100,
      diaVencimento: 28,
    }),
    { params: Promise.resolve({ id: fixture.contactId }) },
  );
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.plan.mode, "Recorrente");
  assert.equal(body.plan.due, 28);
  assert.equal(body.contact.plan.due, 28);

  const planos = await deps.prisma.planoAdesao.findMany({
    where: { contatoId: fixture.contactId },
  });
  assert.equal(planos.length, 1);
  assert.equal(planos[0].diaVencimento, 28);
  await assertEventoAdministrativo(deps.prisma, fixture.contactId, planos[0].id);
  await assertSemLancamentosFinanceiros(deps.prisma);
});

test("[Issue #45] mesma chave de idempotência não cria dois planos", async () => {
  const deps = await load();
  const fixture = await criarFixture(deps.prisma);
  const key = randomUUID();
  const payload = { modalidade: "Pontual", valor: 42 };
  const context = { params: Promise.resolve({ id: fixture.contactId }) };

  const [first, second] = await Promise.all([
    deps.POST(request(deps, fixture, payload, key), context),
    deps.POST(request(deps, fixture, payload, key), {
      params: Promise.resolve({ id: fixture.contactId }),
    }),
  ]);
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.deepEqual(await second.json(), await first.json());

  const planos = await deps.prisma.planoAdesao.findMany({
    where: { contatoId: fixture.contactId },
  });
  assert.equal(planos.length, 1);
  await assertEventoAdministrativo(deps.prisma, fixture.contactId, planos[0].id);
  await assertSemLancamentosFinanceiros(deps.prisma);
});

test("[Issue #45] contato sem sessão não converte e plano duplicado é conflito", async () => {
  const deps = await load();
  const fixture = await criarFixture(deps.prisma);
  const unauthenticated = new deps.NextRequest(
    `http://localhost/api/contacts/${fixture.contactId}/converter`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ modalidade: "Pontual", valor: 10 }),
    },
  );
  assert.equal(
    (
      await deps.POST(unauthenticated, {
        params: Promise.resolve({ id: fixture.contactId }),
      })
    ).status,
    401,
  );

  const payload = { modalidade: "Pontual", valor: 10 };
  const first = await deps.POST(request(deps, fixture, payload), {
    params: Promise.resolve({ id: fixture.contactId }),
  });
  assert.equal(first.status, 201);
  const duplicate = await deps.POST(request(deps, fixture, payload), {
    params: Promise.resolve({ id: fixture.contactId }),
  });
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).code, "PLAN_ALREADY_EXISTS");
  assert.equal(
    await deps.prisma.planoAdesao.count({
      where: { contatoId: fixture.contactId },
    }),
    1,
  );
});

test("[Issue #45] contato já na etapa de doador converte e incrementa a versão", async () => {
  const deps = await load();
  const fixture = await criarFixture(deps.prisma);
  const etapaDoador = await deps.prisma.etapaCaptacao.findUniqueOrThrow({
    where: { ordem: 4 },
  });
  await deps.prisma.contato.update({
    where: { id: fixture.contactId },
    data: { etapaCaptacaoId: etapaDoador.id },
  });
  const before = await deps.prisma.contato.findUniqueOrThrow({
    where: { id: fixture.contactId },
  });

  const response = await deps.POST(
    request(deps, fixture, { modalidade: "Pontual", valor: 35 }),
    { params: Promise.resolve({ id: fixture.contactId }) },
  );
  assert.equal(response.status, 201);

  const after = await deps.prisma.contato.findUniqueOrThrow({
    where: { id: fixture.contactId },
  });
  assert.equal(after.etapaCaptacaoId, etapaDoador.id);
  assert.equal(after.versao, before.versao + 1);
  assert.equal(
    await deps.prisma.contatoEtapa.count({
      where: { contatoId: fixture.contactId },
    }),
    0,
  );
  await assertSemLancamentosFinanceiros(deps.prisma);
});

test("[Issue #45] falha pós-escrita com Idempotency-Key desfaz tudo e permite nova tentativa", async () => {
  const deps = await load();
  const fixture = await criarFixture(deps.prisma);
  const key = randomUUID();
  const payload = { modalidade: "Recorrente", valor: 100, diaVencimento: 10 };
  const context = { params: Promise.resolve({ id: fixture.contactId }) };

  deps.testHooks.afterPlanCreated = async () => {
    deps.testHooks.afterPlanCreated = undefined;
    throw new Error("Falha simulada após a criação do plano.");
  };

  const failed = await deps.POST(request(deps, fixture, payload, key), context);
  assert.equal(failed.status, 500);

  assert.equal(
    await deps.prisma.planoAdesao.count({
      where: { contatoId: fixture.contactId },
    }),
    0,
  );
  assert.equal(
    await deps.prisma.contatoEtapa.count({
      where: { contatoId: fixture.contactId },
    }),
    0,
  );
  assert.equal(
    await deps.prisma.eventoAuditoria.count({
      where: { contatoId: fixture.contactId },
    }),
    0,
  );
  assert.equal(
    await deps.prisma.eventoDominio.count({
      where: { contatoId: fixture.contactId },
    }),
    0,
  );
  assert.equal(
    await deps.prisma.requisicaoIdempotente.count({
      where: {
        usuarioId: fixture.userId,
        operacao: `POST:/api/contacts/${fixture.contactId}/converter`,
        chave: key,
      },
    }),
    0,
  );

  const retry = await deps.POST(
    request(deps, fixture, payload, key),
    context,
  );
  assert.equal(retry.status, 201);
  const body = await retry.json();
  assert.equal(body.plan.mode, "Recorrente");

  const planos = await deps.prisma.planoAdesao.findMany({
    where: { contatoId: fixture.contactId },
  });
  assert.equal(planos.length, 1);
  await assertEventoAdministrativo(deps.prisma, fixture.contactId, planos[0].id);
  await assertSemLancamentosFinanceiros(deps.prisma);
  delete deps.testHooks.afterPlanCreated;
});
