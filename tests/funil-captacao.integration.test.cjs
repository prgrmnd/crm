const assert = require('node:assert/strict');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { test, after } = require('node:test');

const SENHA_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0';

let depsPromise;
function load() {
  depsPromise ??= Promise.all([
    import('next/server'),
    import('../src/app/api/contacts/route.ts'),
    import('../src/app/api/contacts/[id]/etapa/route.ts'),
    import('../src/lib/auth-service.ts'),
    import('../src/lib/prisma.ts'),
  ]).then(([{ NextRequest }, { GET }, { PATCH }, { SESSION_COOKIE }, { getPrismaClient }]) => ({
    NextRequest,
    listContacts: GET,
    moveStage: PATCH,
    SESSION_COOKIE,
    prisma: getPrismaClient(),
  }));
  return depsPromise;
}

after(async () => {
  if (depsPromise) await (await depsPromise).prisma.$disconnect();
});

async function criarOperador(deps) {
  const userId = randomUUID();
  const token = randomBytes(32).toString('base64url');
  await deps.prisma.usuario.create({
    data: {
      id: userId,
      nome: `Operador funil ${userId.slice(0, 8)}`,
      email: `${userId}@luz.example`,
      senhaHash: SENHA_HASH,
      perfil: 'operador_captacao',
    },
  });
  await deps.prisma.sessao.create({
    data: {
      usuarioId: userId,
      tokenHash: createHash('sha256').update(token).digest('hex'),
      expiraEm: new Date(Date.now() + 30 * 60 * 1000),
    },
  });
  return { userId, token };
}

async function criarContato(deps, operador, marcador, overrides = {}) {
  const origem = await deps.prisma.origem.findFirstOrThrow({
    where: { codigo: overrides.origem ?? 'site' },
  });
  const etapa = await deps.prisma.etapaCaptacao.findFirstOrThrow({
    where: { ordem: overrides.ordem ?? 1 },
  });
  return deps.prisma.contato.create({
    data: {
      tipoPessoa: 'PF',
      nome: `${marcador} ${overrides.nome ?? randomUUID().slice(0, 6)}`,
      email: `${randomUUID()}@luz.example`,
      origemId: origem.id,
      classificacao: overrides.classificacao ?? 'inbound',
      etapaCaptacaoId: etapa.id,
      responsavelId: operador.userId,
      criadoPorId: operador.userId,
      dataCadastro: new Date(),
    },
  });
}

async function abrirPerda(deps, operador, contatoId) {
  const [motivo, etapaPerda, etapaSaida] = await Promise.all([
    deps.prisma.motivoPerda.findFirstOrThrow({ where: { codigo: 'sem_interesse' } }),
    deps.prisma.etapaPerda.findFirstOrThrow({ where: { codigo: 'perda_registrada' } }),
    deps.prisma.etapaCaptacao.findFirstOrThrow({ where: { ordem: 1 } }),
  ]);
  return deps.prisma.episodioPerda.create({
    data: {
      contatoId,
      motivoPerdaId: motivo.id,
      etapaPerdaId: etapaPerda.id,
      etapaCaptacaoSaidaId: etapaSaida.id,
      usuarioRegistroId: operador.userId,
      dataSaida: new Date('2026-02-01'),
    },
  });
}

function listar(deps, operador, params) {
  const query = new URLSearchParams({ tab: 'captacao', page: '1', pageSize: '100', ...params });
  return deps.listContacts(
    new deps.NextRequest(`http://localhost/api/contacts?${query}`, {
      headers: { cookie: `${deps.SESSION_COOKIE}=${operador.token}` },
    }),
  );
}

function mover(deps, operador, id, body) {
  const headers = { 'content-type': 'application/json' };
  if (operador) headers.cookie = `${deps.SESSION_COOKIE}=${operador.token}`;
  return deps.moveStage(
    new deps.NextRequest(`http://localhost/api/contacts/${id}/etapa`, {
      method: 'PATCH',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
}

async function etapaAtual(deps, id) {
  const contato = await deps.prisma.contato.findUniqueOrThrow({
    where: { id },
    include: { etapaCaptacao: true },
  });
  return { ordem: contato.etapaCaptacao.ordem, versao: contato.versao };
}

test('[PB-012] funil lista só potenciais doadores na cadência, com versão e filtros combinados', async () => {
  const deps = await load();
  const operador = await criarOperador(deps);
  const marcador = `Funil${randomUUID().slice(0, 8)}`;

  const descoberta = await criarContato(deps, operador, marcador, { nome: 'Ana' });
  const consideracao = await criarContato(deps, operador, marcador, {
    nome: 'Bruno',
    ordem: 3,
    origem: 'whatsapp',
    classificacao: 'outbound',
  });
  const doador = await criarContato(deps, operador, marcador, { nome: 'Carla' });
  await deps.prisma.planoAdesao.create({
    data: {
      contatoId: doador.id,
      modalidade: 'Pontual',
      valorPactuado: 50,
      dataAdesao: new Date('2026-01-01T12:00:00Z'),
    },
  });
  const perdido = await criarContato(deps, operador, marcador, { nome: 'Davi' });
  await abrirPerda(deps, operador, perdido.id);
  const retomado = await criarContato(deps, operador, marcador, { nome: 'Elisa' });
  const episodio = await abrirPerda(deps, operador, retomado.id);
  await deps.prisma.episodioPerda.update({
    where: { id: episodio.id },
    data: { encerradoEm: new Date() },
  });

  const resposta = await listar(deps, operador, { q: marcador });
  assert.equal(resposta.status, 200);
  const corpo = await resposta.json();
  const nomes = corpo.contacts.map((c) => c.name).sort();
  assert.deepEqual(nomes, [`${marcador} Ana`, `${marcador} Bruno`, `${marcador} Elisa`]);
  for (const contato of corpo.contacts) {
    assert.equal(contato.version, 1);
    assert.ok(Number.isInteger(contato.stage));
  }
  assert.equal(corpo.contacts.find((c) => c.id === consideracao.id).stage, 2);

  const combinada = await (
    await listar(deps, operador, { q: marcador, funnel: 'Outbound', stage: '2' })
  ).json();
  assert.deepEqual(
    combinada.contacts.map((c) => c.id),
    [consideracao.id],
  );
  const semResultado = await (
    await listar(deps, operador, { q: marcador, funnel: 'Outbound', stage: '0' })
  ).json();
  assert.equal(semResultado.total, 0);
  const statusDoador = await (await listar(deps, operador, { q: marcador, status: 'Ativo' })).json();
  assert.equal(statusDoador.total, 0, 'filtro de doador não pode trazer doadores ao funil');
  assert.ok(descoberta.id);
});

test('[PB-012] move a etapa, incrementa a versão e registra auditoria', async () => {
  const deps = await load();
  const operador = await criarOperador(deps);
  const contato = await criarContato(deps, operador, `Mover${randomUUID().slice(0, 8)}`);

  const resposta = await mover(deps, operador, contato.id, { stage: 2, version: 1 });
  assert.equal(resposta.status, 200);
  const corpo = await resposta.json();
  assert.equal(corpo.contact.stage, 2);
  assert.equal(corpo.contact.version, 2);
  assert.deepEqual(await etapaAtual(deps, contato.id), { ordem: 3, versao: 2 });

  const auditoria = await deps.prisma.eventoAuditoria.findFirstOrThrow({
    where: { contatoId: contato.id, acao: 'contato.etapa_alterada' },
  });
  assert.equal(auditoria.atorId, operador.userId);
  assert.equal(auditoria.antes.etapa, 'aprendizado_descoberta');
  assert.equal(auditoria.depois.etapa, 'consideracao_solucao');
  assert.equal(resposta.headers.get('x-correlation-id'), auditoria.correlacaoId);
});

test('[PB-012] dois operadores com a mesma versão: o segundo recebe conflito e nada é sobrescrito', async () => {
  const deps = await load();
  const operadorA = await criarOperador(deps);
  const operadorB = await criarOperador(deps);
  const contato = await criarContato(deps, operadorA, `Conflito${randomUUID().slice(0, 8)}`);

  const [respostaA, respostaB] = await Promise.all([
    mover(deps, operadorA, contato.id, { stage: 1, version: 1 }),
    mover(deps, operadorB, contato.id, { stage: 3, version: 1 }),
  ]);
  const status = [respostaA.status, respostaB.status].sort();
  assert.deepEqual(status, [200, 409]);
  const perdedor = respostaA.status === 409 ? respostaA : respostaB;
  const vencedorEtapa = respostaA.status === 200 ? 2 : 4;
  assert.equal((await perdedor.json()).code, 'VERSION_CONFLICT');
  assert.deepEqual(await etapaAtual(deps, contato.id), { ordem: vencedorEtapa, versao: 2 });

  const auditorias = await deps.prisma.eventoAuditoria.count({
    where: { contatoId: contato.id, acao: 'contato.etapa_alterada' },
  });
  assert.equal(auditorias, 1);

  // Versão antiga continua rejeitada mesmo depois da disputa.
  const atrasada = await mover(deps, operadorB, contato.id, { stage: 0, version: 1 });
  assert.equal(atrasada.status, 409);
  assert.equal((await atrasada.json()).code, 'VERSION_CONFLICT');
});

test('[PB-012] rejeita etapa inválida, versão ausente, mesma etapa, doador e perda aberta', async () => {
  const deps = await load();
  const operador = await criarOperador(deps);
  const marcador = `Regras${randomUUID().slice(0, 8)}`;
  const contato = await criarContato(deps, operador, marcador);

  for (const [body, status] of [
    [{ stage: 4, version: 1 }, 400],
    [{ stage: -1, version: 1 }, 400],
    [{ stage: 'decisao', version: 1 }, 400],
    [{ version: 1 }, 400],
    [{ stage: 1 }, 400],
    [{ stage: 1, version: 0 }, 400],
    [{ stage: 1, version: '1.5' }, 400],
    ['[1]', 400],
    ['{', 400],
  ]) {
    const resposta = await mover(deps, operador, contato.id, body);
    assert.equal(resposta.status, status, JSON.stringify(body));
  }

  const mesma = await mover(deps, operador, contato.id, { stage: 0, version: 1 });
  assert.equal(mesma.status, 409);
  assert.equal((await mesma.json()).code, 'SAME_STAGE');

  const doador = await criarContato(deps, operador, marcador);
  await deps.prisma.planoAdesao.create({
    data: {
      contatoId: doador.id,
      modalidade: 'Pontual',
      valorPactuado: 80,
      dataAdesao: new Date('2026-01-01T12:00:00Z'),
    },
  });
  const respostaDoador = await mover(deps, operador, doador.id, { stage: 1, version: 1 });
  assert.equal(respostaDoador.status, 409);
  assert.equal((await respostaDoador.json()).code, 'CONTACT_IS_DONOR');

  const perdido = await criarContato(deps, operador, marcador);
  await abrirPerda(deps, operador, perdido.id);
  const respostaPerdido = await mover(deps, operador, perdido.id, { stage: 1, version: 1 });
  assert.equal(respostaPerdido.status, 409);
  assert.equal((await respostaPerdido.json()).code, 'OUTSIDE_CADENCE');

  assert.deepEqual(await etapaAtual(deps, contato.id), { ordem: 1, versao: 1 });
  assert.equal((await mover(deps, operador, randomUUID(), { stage: 1, version: 1 })).status, 404);
  assert.equal((await mover(deps, operador, 'nao-e-uuid', { stage: 1, version: 1 })).status, 404);
  assert.equal((await mover(deps, null, contato.id, { stage: 1, version: 1 })).status, 401);
});
