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
    { createPlanSuspension },
  ] = await Promise.all([
    import('next/server'),
    import('../src/app/api/plans/[id]/suspensions/route.ts'),
    import('../src/lib/auth-service.ts'),
    import('../src/lib/prisma.ts'),
    import('../src/lib/suspension-service.ts'),
  ]);
  return { NextRequest, POST, GET, SESSION_COOKIE, prisma: getPrismaClient(), createPlanSuspension };
}

async function criarFixture(prisma, options = {}) {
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

async function criarCompetencia(prisma, data) {
  return prisma.competenciaRecorrente.create({ data });
}

test('[Issue #48] POST cria suspensão e bloqueia sobreposição via constraint GIST', async () => {
  const deps = await load();
  const fixture = await criarFixture(deps.prisma);
  const context = { params: Promise.resolve({ id: fixture.planId }) };

  const first = await deps.POST(
    postRequest(deps, fixture, fixture.planId, { inicioEm: '2026-02-01', fimEm: '2026-04-01', motivo: 'Pausa solicitada' }),
    context,
  );
  assert.equal(first.status, 201);
  const body = await first.json();
  assert.equal(body.suspension.planoAdesaoId, fixture.planId);
  assert.equal(body.inativadas, 0);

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

test('[Issue #48] inativa apenas competências agendadas contidas no período e preserva anteriores/pagas', async () => {
  const deps = await load();
  const fixture = await criarFixture(deps.prisma);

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

test('[Issue #48] preserva cobrança/pendência anterior paga/parcial e não toca histórico', async () => {
  const deps = await load();
  const fixture = await criarFixture(deps.prisma);

  const anteriorPaga = await criarCompetencia(deps.prisma, {
    planoAdesaoId: fixture.planId,
    competencia: new Date('2026-01-01'),
    vencimentoEm: new Date('2026-01-10'),
    valor: 100,
    situacao: 'paga',
  });
  const anteriorParcial = await criarCompetencia(deps.prisma, {
    planoAdesaoId: fixture.planId,
    competencia: new Date('2025-12-01'),
    vencimentoEm: new Date('2025-12-10'),
    valor: 100,
    situacao: 'parcialmente_paga',
  });
  const futuraAgendada = await criarCompetencia(deps.prisma, {
    planoAdesaoId: fixture.planId,
    competencia: new Date('2026-03-01'),
    vencimentoEm: new Date('2026-03-10'),
    valor: 100,
    situacao: 'agendada',
  });

  const response = await deps.POST(
    postRequest(deps, fixture, fixture.planId, { inicioEm: '2026-02-01', fimEm: null }),
    { params: Promise.resolve({ id: fixture.planId }) },
  );
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.inativadas, 1);

  const depois = await deps.prisma.competenciaRecorrente.findMany({ where: { planoAdesaoId: fixture.planId } });
  const byId = new Map(depois.map((c) => [c.id, c]));
  assert.equal(byId.get(anteriorPaga.id).situacao, 'paga');
  assert.equal(byId.get(anteriorPaga.id).suspensaoPlanoId, null);
  assert.equal(byId.get(anteriorParcial.id).situacao, 'parcialmente_paga');
  assert.equal(byId.get(anteriorParcial.id).suspensaoPlanoId, null);
  assert.equal(byId.get(futuraAgendada.id).situacao, 'inativada_suspensao');
});

test('[Issue #48] rejeita suspensão para plano pontual e registra auditoria/evento', async () => {
  const deps = await load();
  const fixture = await criarFixture(deps.prisma, { modalidade: 'Pontual' });

  const response = await deps.POST(
    postRequest(deps, fixture, fixture.planId, { inicioEm: '2026-02-01', fimEm: '2026-03-01' }),
    { params: Promise.resolve({ id: fixture.planId }) },
  );
  assert.equal(response.status, 422);
  const body = await response.json();
  assert.equal(body.code, 'SUSPENSION_ONLY_RECURRING');
  assert.equal(await deps.prisma.suspensaoPlano.count({ where: { planoAdesaoId: fixture.planId } }), 0);
});

test('[Issue #48] mesma Idempotency-Key não duplica suspensão nem inativação', async () => {
  const deps = await load();
  const fixture = await criarFixture(deps.prisma);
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
