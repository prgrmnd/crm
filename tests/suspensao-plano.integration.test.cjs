const assert = require('node:assert/strict');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { test } = require('node:test');

const SENHA_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0';

async function load() {
  const [
    { NextRequest },
    { POST, GET },
    { SESSION_COOKIE },
    { getPrismaClient },
    { createPlanSuspension, __testHooks },
  ] = await Promise.all([
    import('next/server'),
    import('../src/app/api/plans/[id]/suspensions/route.ts'),
    import('../src/lib/auth-service.ts'),
    import('../src/lib/prisma.ts'),
    import('../src/lib/suspension-service.ts'),
  ]);
  return {
    NextRequest,
    POST,
    GET,
    SESSION_COOKIE,
    prisma: getPrismaClient(),
    createPlanSuspension,
    testHooks: __testHooks,
  };
}

async function criarFixture(t, prisma, options = {}) {
  const userId = randomUUID();
  const token = randomBytes(32).toString('base64url');
  await prisma.usuario.create({
    data: {
      id: userId,
      nome: 'Operador suspensao',
      email: `${userId}@luz.example`,
      senhaHash: SENHA_HASH,
      perfil: 'administrador',
    },
  });
  await prisma.sessao.create({
    data: {
      usuarioId: userId,
      tokenHash: createHash('sha256').update(token).digest('hex'),
      expiraEm: new Date(Date.now() + 30 * 60 * 1000),
    },
  });

  const origem = await prisma.origem.findFirstOrThrow({ where: { codigo: 'site' } });
  const etapa = await prisma.etapaCaptacao.findFirstOrThrow({ where: { ordem: 1 } });
  const contactId = randomUUID();
  await prisma.contato.create({
    data: {
      id: contactId,
      tipoPessoa: 'PF',
      nome: `Contato suspensao ${randomUUID().slice(0, 8)}`,
      email: `${randomUUID()}@luz.example`,
      origemId: origem.id,
      classificacao: 'inbound',
      etapaCaptacaoId: etapa.id,
      responsavelId: userId,
      criadoPorId: userId,
      dataCadastro: new Date(),
    },
  });

  const plan = await prisma.planoAdesao.create({
    data: {
      contatoId: contactId,
      modalidade: options.modalidade ?? 'Recorrente',
      valorPactuado: options.valor ?? 100,
      diaVencimento: options.modalidade === 'Pontual' ? null : (options.diaVencimento ?? 10),
      dataAdesao: new Date('2026-01-01T12:00:00Z'),
    },
  });

  // Isola o banco compartilhado: sem isso, a contagem global de suspensões de
  // tests/planos-suspensoes.integration.test.cjs enxerga registros desta suíte.
  t.after(async () => {
    await prisma.competenciaRecorrente.deleteMany({ where: { planoAdesaoId: plan.id } });
    await prisma.suspensaoPlano.deleteMany({ where: { planoAdesaoId: plan.id } });
    await prisma.planoAdesao.deleteMany({ where: { id: plan.id } });
    await prisma.requisicaoIdempotente.deleteMany({ where: { usuarioId: userId } });
    await prisma.sessao.deleteMany({ where: { usuarioId: userId } });
  });

  return { userId, token, contactId, planId: plan.id };
}

function postRequest(deps, fixture, planId, payload, idempotencyKey) {
  const headers = {
    cookie: `${deps.SESSION_COOKIE}=${fixture.token}`,
    'content-type': 'application/json',
  };
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  return new deps.NextRequest(`http://localhost/api/plans/${planId}/suspensions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
}

function getRequest(deps, fixture, planId) {
  return new deps.NextRequest(`http://localhost/api/plans/${planId}/suspensions`, {
    method: 'GET',
    headers: { cookie: `${deps.SESSION_COOKIE}=${fixture.token}` },
  });
}

async function criarCompetencia(prisma, data) {
  return prisma.competenciaRecorrente.create({ data });
}

function rejeitaNoBanco(operacao, codigo, ...trechos) {
  return assert.rejects(operacao, (error) => {
    const texto = [
      error?.code,
      error?.message,
      JSON.stringify(error?.meta ?? {}),
    ].join(' ');
    assert.ok(
      texto.includes(codigo) && trechos.some((trecho) => texto.includes(trecho)),
      `Esperava ${codigo}/${trechos.join('|')}, recebeu: ${texto}`,
    );
    return true;
  });
}

test('[Issue #48] POST cria suspensão, registra auditoria/evento/outbox e bloqueia sobreposição GIST', async (t) => {
  const deps = await load();
  const fixture = await criarFixture(t, deps.prisma);
  const context = { params: Promise.resolve({ id: fixture.planId }) };

  const first = await deps.POST(
    postRequest(deps, fixture, fixture.planId, { inicioEm: '2026-02-01', fimEm: '2026-04-01', motivo: 'Pausa solicitada' }),
    context,
  );
  assert.equal(first.status, 201);
  const body = await first.json();
  assert.equal(body.suspension.planoAdesaoId, fixture.planId);
  assert.equal(body.inativadas, 0);

  const auditoria = await deps.prisma.eventoAuditoria.findMany({
    where: { entidadeId: body.suspension.id },
  });
  assert.equal(auditoria.length, 1);
  assert.equal(auditoria[0].acao, 'Suspensão de plano registrada');
  assert.equal(auditoria[0].motivo, 'Pausa solicitada');
  assert.equal(auditoria[0].correlacaoId, body.correlationId);

  const eventos = await deps.prisma.eventoDominio.findMany({
    where: { agregadoId: body.suspension.id },
  });
  assert.equal(eventos.length, 1);
  assert.equal(eventos[0].tipo, 'plano.suspensao_registrada');
  assert.equal(eventos[0].agregadoTipo, 'SuspensaoPlano');
  assert.equal(eventos[0].correlacaoId, body.correlationId);
  assert.equal(eventos[0].payload.suspensaoId, body.suspension.id);

  const mensagens = await deps.prisma.caixaSaida.findMany({
    where: { eventoId: eventos[0].id },
  });
  assert.equal(mensagens.length, 1);
  assert.equal(mensagens[0].topico, 'plano.suspensao_registrada');
  assert.equal(mensagens[0].situacao, 'pendente');

  const overlap = await deps.POST(
    postRequest(deps, fixture, fixture.planId, { inicioEm: '2026-03-01', fimEm: '2026-05-01' }),
    { params: Promise.resolve({ id: fixture.planId }) },
  );
  assert.equal(overlap.status, 409);
  const overlapBody = await overlap.json();
  assert.equal(overlapBody.code, 'PLAN_SUSPENSION_OVERLAP');

  // adjacente é permitido (intervalo semiaberto [))
  const adjacent = await deps.POST(
    postRequest(deps, fixture, fixture.planId, { inicioEm: '2026-04-01', fimEm: '2026-05-01' }),
    { params: Promise.resolve({ id: fixture.planId }) },
  );
  assert.equal(adjacent.status, 201);

  const suspensoes = await deps.prisma.suspensaoPlano.findMany({ where: { planoAdesaoId: fixture.planId } });
  assert.equal(suspensoes.length, 2);
});

test('[Issue #48] inativa apenas competências agendadas contidas no período e preserva anteriores', async (t) => {
  const deps = await load();
  const fixture = await criarFixture(t, deps.prisma);

  const mk = (competencia, vencimentoEm, situacao, extra = {}) => ({
    planoAdesaoId: fixture.planId,
    competencia: new Date(competencia),
    vencimentoEm: new Date(vencimentoEm),
    valor: 100,
    situacao,
    ...extra,
  });

  const janAgendada = await criarCompetencia(deps.prisma, mk('2026-01-01', '2026-01-10', 'agendada'));
  const janPaga = await criarCompetencia(deps.prisma, mk('2025-12-01', '2025-12-10', 'paga'));
  const fevAgendada = await criarCompetencia(deps.prisma, mk('2026-02-01', '2026-02-10', 'agendada'));
  const marAgendada = await criarCompetencia(deps.prisma, mk('2026-03-01', '2026-03-10', 'agendada'));
  const abrAgendada = await criarCompetencia(deps.prisma, mk('2026-04-01', '2026-04-10', 'agendada'));
  const fevPaga = await criarCompetencia(deps.prisma, mk('2025-11-01', '2025-11-10', 'paga'));

  const response = await deps.POST(
    postRequest(deps, fixture, fixture.planId, { inicioEm: '2026-02-01', fimEm: '2026-04-01' }),
    { params: Promise.resolve({ id: fixture.planId }) },
  );
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.inativadas, 2);

  const recarregadas = await deps.prisma.competenciaRecorrente.findMany({
    where: { planoAdesaoId: fixture.planId },
    orderBy: { vencimentoEm: 'asc' },
  });
  const byId = new Map(recarregadas.map((c) => [c.id, c]));

  assert.equal(byId.get(janAgendada.id).situacao, 'agendada'); // anterior ao início: preservada
  assert.equal(byId.get(janPaga.id).situacao, 'paga');
  assert.equal(byId.get(fevAgendada.id).situacao, 'inativada_suspensao');
  assert.equal(byId.get(fevAgendada.id).suspensaoPlanoId, body.suspension.id);
  assert.ok(byId.get(fevAgendada.id).inativadaEm instanceof Date);
  assert.equal(byId.get(marAgendada.id).situacao, 'inativada_suspensao');
  assert.equal(byId.get(abrAgendada.id).situacao, 'agendada'); // limite superior semiaberto: preservada
  assert.equal(byId.get(fevPaga.id).situacao, 'paga'); // paga nunca alterada
});

test('[Issue #48] preserva cobrança paga/parcial com vencimento dentro do período suspenso', async (t) => {
  const deps = await load();
  const fixture = await criarFixture(t, deps.prisma);

  const pagaNoPeriodo = await criarCompetencia(deps.prisma, {
    planoAdesaoId: fixture.planId,
    competencia: new Date('2026-01-01'),
    vencimentoEm: new Date('2026-01-10'),
    valor: 100,
    situacao: 'paga',
  });
  const parcialNoPeriodo = await criarCompetencia(deps.prisma, {
    planoAdesaoId: fixture.planId,
    competencia: new Date('2026-02-01'),
    vencimentoEm: new Date('2026-02-10'),
    valor: 100,
    situacao: 'parcialmente_paga',
  });
  const agendadaNoPeriodo = await criarCompetencia(deps.prisma, {
    planoAdesaoId: fixture.planId,
    competencia: new Date('2026-03-01'),
    vencimentoEm: new Date('2026-03-10'),
    valor: 100,
    situacao: 'agendada',
  });

  const response = await deps.POST(
    postRequest(deps, fixture, fixture.planId, { inicioEm: '2026-01-01', fimEm: '2026-04-01' }),
    { params: Promise.resolve({ id: fixture.planId }) },
  );
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.inativadas, 1);

  const depois = await deps.prisma.competenciaRecorrente.findMany({ where: { planoAdesaoId: fixture.planId } });
  const byId = new Map(depois.map((c) => [c.id, c]));
  assert.equal(byId.get(pagaNoPeriodo.id).situacao, 'paga');
  assert.equal(byId.get(pagaNoPeriodo.id).suspensaoPlanoId, null);
  assert.equal(byId.get(parcialNoPeriodo.id).situacao, 'parcialmente_paga');
  assert.equal(byId.get(parcialNoPeriodo.id).suspensaoPlanoId, null);
  assert.equal(byId.get(agendadaNoPeriodo.id).situacao, 'inativada_suspensao');
});

test('[Issue #48] limite [início, fim) é determinístico em UTC mesmo com sessão America/Sao_Paulo', async (t) => {
  const deps = await load();
  const fixture = await criarFixture(t, deps.prisma);

  const ontemDoInicio = await criarCompetencia(deps.prisma, {
    planoAdesaoId: fixture.planId,
    competencia: new Date('2026-01-01'),
    vencimentoEm: new Date('2026-01-31'),
    valor: 100,
    situacao: 'agendada',
  });
  const inicioIncluido = await criarCompetencia(deps.prisma, {
    planoAdesaoId: fixture.planId,
    competencia: new Date('2026-02-01'),
    vencimentoEm: new Date('2026-02-01'),
    valor: 100,
    situacao: 'agendada',
  });
  const ultimoDiaIncluido = await criarCompetencia(deps.prisma, {
    planoAdesaoId: fixture.planId,
    competencia: new Date('2026-03-01'),
    vencimentoEm: new Date('2026-03-31'),
    valor: 100,
    situacao: 'agendada',
  });
  const fimExcluido = await criarCompetencia(deps.prisma, {
    planoAdesaoId: fixture.planId,
    competencia: new Date('2026-04-01'),
    vencimentoEm: new Date('2026-04-01'),
    valor: 100,
    situacao: 'agendada',
  });

  let timeZoneNaSessao;
  const result = await deps.prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe("SET LOCAL TIME ZONE 'America/Sao_Paulo'");
    const [timeZone] = await tx.$queryRawUnsafe(`SELECT current_setting('TimeZone') AS "timeZone"`);
    timeZoneNaSessao = timeZone.timeZone;
    return deps.createPlanSuspension(
      tx,
      { id: fixture.userId },
      fixture.planId,
      { inicioEm: '2026-02-01', fimEm: '2026-04-01' },
      randomUUID(),
    );
  });
  assert.equal(timeZoneNaSessao, 'America/Sao_Paulo');
  assert.equal(result.inativadas, 2);

  const depois = await deps.prisma.competenciaRecorrente.findMany({ where: { planoAdesaoId: fixture.planId } });
  const byId = new Map(depois.map((c) => [c.id, c]));
  assert.equal(byId.get(ontemDoInicio.id).situacao, 'agendada');
  assert.equal(byId.get(inicioIncluido.id).situacao, 'inativada_suspensao');
  assert.equal(byId.get(ultimoDiaIncluido.id).situacao, 'inativada_suspensao');
  assert.equal(byId.get(fimExcluido.id).situacao, 'agendada');
});

test('[Issue #48] trigger permite parcialmente_paga -> paga e bloqueia inativação/cancelamento', async (t) => {
  const deps = await load();
  const fixture = await criarFixture(t, deps.prisma);

  const suspensao = await deps.prisma.suspensaoPlano.create({
    data: {
      planoAdesaoId: fixture.planId,
      inicioEm: new Date('2026-02-01T00:00:00Z'),
      fimEm: new Date('2026-04-01T00:00:00Z'),
    },
  });

  const paga = await criarCompetencia(deps.prisma, {
    planoAdesaoId: fixture.planId,
    competencia: new Date('2026-01-01'),
    vencimentoEm: new Date('2026-01-10'),
    valor: 100,
    situacao: 'paga',
  });
  const parcial = await criarCompetencia(deps.prisma, {
    planoAdesaoId: fixture.planId,
    competencia: new Date('2026-02-01'),
    vencimentoEm: new Date('2026-02-10'),
    valor: 100,
    situacao: 'parcialmente_paga',
  });
  const parcialBloqueada = await criarCompetencia(deps.prisma, {
    planoAdesaoId: fixture.planId,
    competencia: new Date('2026-03-01'),
    vencimentoEm: new Date('2026-03-10'),
    valor: 100,
    situacao: 'parcialmente_paga',
  });

  await rejeitaNoBanco(
    deps.prisma.$executeRawUnsafe(
      `UPDATE competencias_recorrentes
          SET situacao = 'inativada_suspensao', suspensao_plano_id = $1::uuid,
              inativada_em = CURRENT_TIMESTAMP
        WHERE id = $2::uuid`,
      suspensao.id,
      parcialBloqueada.id,
    ),
    '23514',
    'competencias_recorrentes_historico_preservado',
    'parcial só pode ser alterada para paga',
  );
  await rejeitaNoBanco(
    deps.prisma.competenciaRecorrente.update({
      where: { id: parcialBloqueada.id },
      data: { situacao: 'agendada' },
    }),
    '23514',
    'competencias_recorrentes_historico_preservado',
    'parcial só pode ser alterada para paga',
  );

  const quitada = await deps.prisma.competenciaRecorrente.update({
    where: { id: parcial.id },
    data: { situacao: 'paga' },
  });
  assert.equal(quitada.situacao, 'paga');

  await rejeitaNoBanco(
    deps.prisma.competenciaRecorrente.update({
      where: { id: paga.id },
      data: { situacao: 'cancelada' },
    }),
    '23514',
    'competencias_recorrentes_historico_preservado',
    'paga não pode ter a situação alterada',
  );
  await rejeitaNoBanco(
    deps.prisma.competenciaRecorrente.update({
      where: { id: paga.id },
      data: { valor: 99 },
    }),
    '23514',
    'competencias_recorrentes_historico_preservado',
    'dados financeiros alterados',
  );

  const depois = await deps.prisma.competenciaRecorrente.findMany({ where: { planoAdesaoId: fixture.planId } });
  const byId = new Map(depois.map((c) => [c.id, c]));
  assert.equal(byId.get(paga.id).situacao, 'paga');
  assert.equal(byId.get(paga.id).valor.toNumber(), 100);
  assert.equal(byId.get(parcial.id).situacao, 'paga');
  assert.equal(byId.get(parcialBloqueada.id).situacao, 'parcialmente_paga');
});

test('[Issue #48] sobreposição com Idempotency-Key responde 409 sem commit parcial', async (t) => {
  const deps = await load();
  const fixture = await criarFixture(t, deps.prisma);
  const context = { params: Promise.resolve({ id: fixture.planId }) };

  const firstKey = randomUUID();
  const first = await deps.POST(
    postRequest(deps, fixture, fixture.planId, { inicioEm: '2026-02-01', fimEm: '2026-04-01' }, firstKey),
    context,
  );
  assert.equal(first.status, 201);

  const overlapKey = randomUUID();
  const overlap = await deps.POST(
    postRequest(deps, fixture, fixture.planId, { inicioEm: '2026-03-01', fimEm: '2026-05-01' }, overlapKey),
    context,
  );
  assert.equal(overlap.status, 409);
  assert.equal((await overlap.json()).code, 'PLAN_SUSPENSION_OVERLAP');

  assert.equal(
    await deps.prisma.suspensaoPlano.count({ where: { planoAdesaoId: fixture.planId } }),
    1,
  );
  assert.equal(
    await deps.prisma.requisicaoIdempotente.count({
      where: {
        usuarioId: fixture.userId,
        operacao: `POST:/api/plans/${fixture.planId}/suspensions`,
        chave: overlapKey,
      },
    }),
    0,
  );
  assert.equal(
    await deps.prisma.eventoAuditoria.count({ where: { contatoId: fixture.contactId } }),
    1,
  );
  assert.equal(
    await deps.prisma.eventoDominio.count({ where: { contatoId: fixture.contactId } }),
    1,
  );

  // A transação abortada não deixa a chave presa: o retry com o mesmo key e
  // conteúdo diferente (não sobreposto) pode ser concluído normalmente.
  const retry = await deps.POST(
    postRequest(deps, fixture, fixture.planId, { inicioEm: '2026-05-01', fimEm: '2026-06-01' }, overlapKey),
    context,
  );
  assert.equal(retry.status, 201);
  assert.equal(
    await deps.prisma.suspensaoPlano.count({ where: { planoAdesaoId: fixture.planId } }),
    2,
  );
});

test('[Issue #48] falha pós-escrita desfaz suspensão, eventos e Idempotency-Key', async (t) => {
  const deps = await load();
  const fixture = await criarFixture(t, deps.prisma);
  const key = randomUUID();
  const context = { params: Promise.resolve({ id: fixture.planId }) };
  const payload = { inicioEm: '2026-02-01', fimEm: '2026-04-01' };

  deps.testHooks.afterSuspensionCreated = async () => {
    deps.testHooks.afterSuspensionCreated = undefined;
    throw new Error('Falha simulada após criar a suspensão.');
  };

  const failed = await deps.POST(
    postRequest(deps, fixture, fixture.planId, payload, key),
    context,
  );
  assert.equal(failed.status, 500);

  assert.equal(
    await deps.prisma.suspensaoPlano.count({ where: { planoAdesaoId: fixture.planId } }),
    0,
  );
  assert.equal(
    await deps.prisma.eventoAuditoria.count({ where: { contatoId: fixture.contactId } }),
    0,
  );
  assert.equal(
    await deps.prisma.eventoDominio.count({ where: { contatoId: fixture.contactId } }),
    0,
  );
  assert.equal(
    await deps.prisma.requisicaoIdempotente.count({
      where: {
        usuarioId: fixture.userId,
        operacao: `POST:/api/plans/${fixture.planId}/suspensions`,
        chave: key,
      },
    }),
    0,
  );

  const retry = await deps.POST(
    postRequest(deps, fixture, fixture.planId, payload, key),
    context,
  );
  assert.equal(retry.status, 201);
  assert.equal(
    await deps.prisma.suspensaoPlano.count({ where: { planoAdesaoId: fixture.planId } }),
    1,
  );
});

test('[Issue #48] GET lista suspensões, exige sessão e POST rejeita período inválido', async (t) => {
  const deps = await load();
  const fixture = await criarFixture(t, deps.prisma);
  const context = { params: Promise.resolve({ id: fixture.planId }) };

  const primeira = await deps.POST(
    postRequest(deps, fixture, fixture.planId, { inicioEm: '2026-02-01', fimEm: '2026-03-01' }),
    context,
  );
  const segunda = await deps.POST(
    postRequest(deps, fixture, fixture.planId, { inicioEm: '2026-03-01', fimEm: '2026-04-01' }),
    context,
  );
  assert.equal(primeira.status, 201);
  assert.equal(segunda.status, 201);
  const primeiraBody = await primeira.json();
  const segundaBody = await segunda.json();

  const listagem = await deps.GET(getRequest(deps, fixture, fixture.planId), context);
  assert.equal(listagem.status, 200);
  const { suspensions } = await listagem.json();
  assert.equal(suspensions.length, 2);
  assert.deepEqual(
    new Set(suspensions.map((item) => item.id)),
    new Set([primeiraBody.suspension.id, segundaBody.suspension.id]),
  );

  const semSessao = new deps.NextRequest(
    `http://localhost/api/plans/${fixture.planId}/suspensions`,
    { method: 'GET' },
  );
  assert.equal((await deps.GET(semSessao, context)).status, 401);

  for (const [payload, codigo, campo] of [
    [
      { inicioEm: '2026-02-01T00:00:00Z', fimEm: '2026-02-01T00:00:00Z' },
      'INVALID_SUSPENSION_PERIOD',
      'fimEm',
    ],
    [{ inicioEm: '2026-02-31T00:00:00Z' }, 'INVALID_SUSPENSION_START', 'inicioEm'],
    [{ inicioEm: '2026-02-01T00:00:00' }, 'INVALID_SUSPENSION_START', 'inicioEm'],
    [{ inicioEm: '2026-02-01', motivo: 123 }, 'INVALID_SUSPENSION_REASON', 'motivo'],
  ]) {
    const response = await deps.POST(
      postRequest(deps, fixture, fixture.planId, payload),
      context,
    );
    assert.equal(response.status, 422);
    const body = await response.json();
    assert.equal(body.code, codigo);
    assert.equal(body.field, campo);
  }

  assert.equal(
    await deps.prisma.suspensaoPlano.count({ where: { planoAdesaoId: fixture.planId } }),
    2,
  );
});

test('[Issue #48] aceita ISO-8601 completo com timezone e normaliza para UTC', async (t) => {
  const deps = await load();
  const fixture = await criarFixture(t, deps.prisma);

  const response = await deps.POST(
    postRequest(deps, fixture, fixture.planId, {
      inicioEm: '2026-02-01T00:00:00.000Z',
      fimEm: '2026-03-01T03:00:00-03:00',
    }),
    { params: Promise.resolve({ id: fixture.planId }) },
  );
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.suspension.inicioEm, '2026-02-01T00:00:00.000Z');
  assert.equal(body.suspension.fimEm, '2026-03-01T06:00:00.000Z');
});

test('[Issue #48] rejeita suspensão para plano pontual sem gravar registros', async (t) => {
  const deps = await load();
  const fixture = await criarFixture(t, deps.prisma, { modalidade: 'Pontual' });

  const response = await deps.POST(
    postRequest(deps, fixture, fixture.planId, { inicioEm: '2026-02-01', fimEm: '2026-03-01' }),
    { params: Promise.resolve({ id: fixture.planId }) },
  );
  assert.equal(response.status, 422);
  const body = await response.json();
  assert.equal(body.code, 'SUSPENSION_ONLY_RECURRING');
  assert.equal(await deps.prisma.suspensaoPlano.count({ where: { planoAdesaoId: fixture.planId } }), 0);
});

test('[Issue #48] mesma Idempotency-Key não duplica suspensão nem inativação', async (t) => {
  const deps = await load();
  const fixture = await criarFixture(t, deps.prisma);
  await criarCompetencia(deps.prisma, {
    planoAdesaoId: fixture.planId,
    competencia: new Date('2026-02-01'),
    vencimentoEm: new Date('2026-02-10'),
    valor: 100,
    situacao: 'agendada',
  });

  const key = randomUUID();
  const context = { params: Promise.resolve({ id: fixture.planId }) };
  const payload = { inicioEm: '2026-02-01', fimEm: '2026-03-01' };
  const first = await deps.POST(postRequest(deps, fixture, fixture.planId, payload, key), context);
  const second = await deps.POST(postRequest(deps, fixture, fixture.planId, payload, key), {
    params: Promise.resolve({ id: fixture.planId }),
  });

  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.deepEqual(await second.json(), await first.json());
  assert.equal(await deps.prisma.suspensaoPlano.count({ where: { planoAdesaoId: fixture.planId } }), 1);

  const competencias = await deps.prisma.competenciaRecorrente.findMany({ where: { planoAdesaoId: fixture.planId } });
  assert.equal(competencias.length, 1);
  assert.equal(competencias[0].situacao, 'inativada_suspensao');
});
