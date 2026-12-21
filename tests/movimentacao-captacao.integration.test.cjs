const assert = require('node:assert/strict');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { test, after } = require('node:test');

const SENHA_HASH = '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0';

let depsPromise;
function load() {
  depsPromise ??= Promise.all([
    import('next/server'),
    import('../src/app/api/contacts/[id]/etapa/route.ts'),
    import('../src/lib/auth-service.ts'),
    import('../src/lib/prisma.ts'),
  ]).then(([{ NextRequest }, { PATCH }, { SESSION_COOKIE }, { getPrismaClient }]) => ({
    NextRequest,
    moveStage: PATCH,
    SESSION_COOKIE,
    prisma: getPrismaClient(),
  }));
  return depsPromise;
}

after(async () => {
  if (depsPromise) await (await depsPromise).prisma.$disconnect();
});

// Remove ao fim do teste o que o banco permite apagar; contatos e usuários são
// referenciados por tabelas append-only (auditoria, histórico, eventos), então o
// contato é excluído logicamente e o usuário desativado.
async function fixture(deps, t) {
  const userId = randomUUID();
  const token = randomBytes(32).toString('base64url');
  await deps.prisma.usuario.create({
    data: {
      id: userId,
      nome: `Operador movimentação ${userId.slice(0, 8)}`,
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
  const origem = await deps.prisma.origem.findFirstOrThrow({ where: { codigo: 'site' } });
  const etapa = await deps.prisma.etapaCaptacao.findFirstOrThrow({ where: { ordem: 1 } });
  const contato = await deps.prisma.contato.create({
    data: {
      tipoPessoa: 'PF',
      nome: `Movimentação ${randomUUID().slice(0, 8)}`,
      email: `${randomUUID()}@luz.example`,
      origemId: origem.id,
      classificacao: 'inbound',
      etapaCaptacaoId: etapa.id,
      responsavelId: userId,
      criadoPorId: userId,
      dataCadastro: new Date(),
    },
  });
  t.after(async () => {
    await deps.prisma.contato.updateMany({
      where: { id: contato.id, excluidoEm: null },
      data: { excluidoEm: new Date() },
    });
    await deps.prisma.requisicaoIdempotente.deleteMany({ where: { usuarioId: userId } });
    await deps.prisma.sessao.deleteMany({ where: { usuarioId: userId } });
    await deps.prisma.usuario.updateMany({ where: { id: userId }, data: { ativo: false } });
  });
  return { userId, token, contactId: contato.id };
}

function mover(deps, f, body, idempotencyKey) {
  const headers = {
    cookie: `${deps.SESSION_COOKIE}=${f.token}`,
    'content-type': 'application/json',
  };
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  return deps.moveStage(
    new deps.NextRequest(`http://localhost/api/contacts/${f.contactId}/etapa`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: f.contactId }) },
  );
}

async function estado(deps, contactId) {
  const [contato, historico, eventos, mensagens] = await Promise.all([
    deps.prisma.contato.findUniqueOrThrow({ where: { id: contactId }, include: { etapaCaptacao: true } }),
    deps.prisma.contatoEtapa.findMany({
      where: { contatoId: contactId },
      include: { etapa: true, etapaAnterior: true },
    }),
    deps.prisma.eventoDominio.findMany({ where: { contatoId: contactId, tipo: 'captacao.etapa_alterada' } }),
    deps.prisma.caixaSaida.findMany({
      where: { evento: { contatoId: contactId, tipo: 'captacao.etapa_alterada' } },
    }),
  ]);
  return { contato, historico, eventos, mensagens };
}

test('[PB-013] movimentação grava histórico com anotação, auditoria e evento único no Outbox', async (t) => {
  const deps = await load();
  const f = await fixture(deps, t);

  const resposta = await mover(deps, f, {
    stage: 1,
    version: 1,
    note: '  Respondeu ao e-mail e pediu detalhes do projeto. ',
  });
  assert.equal(resposta.status, 200);
  const correlationId = resposta.headers.get('x-correlation-id');

  const { contato, historico, eventos, mensagens } = await estado(deps, f.contactId);
  assert.equal(contato.etapaCaptacao.codigo, 'reconhecimento_problema');
  assert.equal(contato.versao, 2);

  assert.equal(historico.length, 1);
  assert.equal(historico[0].etapaAnterior.codigo, 'aprendizado_descoberta');
  assert.equal(historico[0].etapa.codigo, 'reconhecimento_problema');
  assert.equal(historico[0].usuarioId, f.userId);
  assert.equal(historico[0].anotacoes, 'Respondeu ao e-mail e pediu detalhes do projeto.');

  assert.equal(eventos.length, 1);
  const [evento] = eventos;
  assert.equal(evento.agregadoTipo, 'Contato');
  assert.equal(evento.agregadoId, f.contactId);
  assert.equal(evento.atorId, f.userId);
  assert.equal(evento.correlacaoId, correlationId);
  assert.equal(evento.chaveDeduplicacao, `captacao.etapa_alterada:${f.contactId}:2`);
  assert.deepEqual(evento.payload, {
    contatoId: f.contactId,
    movimentacaoId: historico[0].id,
    etapaAnterior: 'aprendizado_descoberta',
    etapaNova: 'reconhecimento_problema',
    versao: 2,
  });

  assert.equal(mensagens.length, 1);
  assert.equal(mensagens[0].situacao, 'pendente');
  assert.equal(mensagens[0].topico, 'captacao.etapa_alterada');

  const auditoria = await deps.prisma.eventoAuditoria.findFirstOrThrow({
    where: { contatoId: f.contactId, acao: 'contato.etapa_alterada' },
  });
  assert.equal(auditoria.motivo, 'Respondeu ao e-mail e pediu detalhes do projeto.');
  assert.equal(auditoria.correlacaoId, correlationId);
});

test('[PB-013] anotação é obrigatória e rejeição não grava nada', async (t) => {
  const deps = await load();
  const f = await fixture(deps, t);

  for (const [note, code] of [
    [undefined, 'NOTE_REQUIRED'],
    [null, 'NOTE_REQUIRED'],
    ['', 'NOTE_REQUIRED'],
    [' \n\t ', 'NOTE_REQUIRED'],
    [42, 'INVALID_NOTE'],
    [['texto'], 'INVALID_NOTE'],
    ['a'.repeat(1501), 'NOTE_TOO_LONG'],
  ]) {
    const resposta = await mover(deps, f, { stage: 2, version: 1, note });
    assert.equal(resposta.status, 400, String(note).slice(0, 20));
    assert.equal((await resposta.json()).code, code);
  }

  const { contato, historico, eventos, mensagens } = await estado(deps, f.contactId);
  assert.equal(contato.versao, 1);
  assert.equal(contato.etapaCaptacao.ordem, 1);
  assert.deepEqual([historico.length, eventos.length, mensagens.length], [0, 0, 0]);

  const limite = await mover(deps, f, { stage: 2, version: 1, note: ` ${'a'.repeat(1500)} ` });
  assert.equal(limite.status, 200);
});

test('[PB-013] duplo clique com a mesma chave publica um único evento', async (t) => {
  const deps = await load();
  const f = await fixture(deps, t);
  const chave = randomUUID();
  const body = { stage: 3, version: 1, note: 'Confirmou interesse em doar.' };

  const respostas = await Promise.all([mover(deps, f, body, chave), mover(deps, f, body, chave)]);
  assert.ok(respostas.some((r) => r.status === 200));
  for (const resposta of respostas) assert.ok([200, 409].includes(resposta.status));

  // Reenvio posterior do mesmo clique devolve a resposta memorizada.
  const reenvio = await mover(deps, f, body, chave);
  assert.equal(reenvio.status, 200);
  assert.equal((await reenvio.json()).contact.version, 2);

  const { contato, historico, eventos, mensagens } = await estado(deps, f.contactId);
  assert.equal(contato.versao, 2);
  assert.deepEqual([historico.length, eventos.length, mensagens.length], [1, 1, 1]);
});

test('[PB-013] cliques concorrentes com chaves diferentes geram um único evento', async (t) => {
  const deps = await load();
  const f = await fixture(deps, t);

  const respostas = await Promise.all(
    [1, 2, 3].map((stage) => mover(deps, f, { stage, version: 1, note: `Clique ${stage}` }, randomUUID())),
  );
  const status = respostas.map((r) => r.status).sort();
  assert.deepEqual(status, [200, 409, 409]);

  const { contato, historico, eventos, mensagens } = await estado(deps, f.contactId);
  assert.equal(contato.versao, 2);
  assert.deepEqual([historico.length, eventos.length, mensagens.length], [1, 1, 1]);
  assert.equal(historico[0].etapaId, contato.etapaCaptacaoId);
});

test('[PB-013] falha ao publicar o evento desfaz a mudança de etapa e o histórico', async (t) => {
  const deps = await load();
  const f = await fixture(deps, t);

  // Ocupa a chave que a próxima movimentação usaria (versão 2).
  await deps.prisma.eventoDominio.create({
    data: {
      tipo: 'captacao.etapa_alterada',
      agregadoTipo: 'Contato',
      agregadoId: f.contactId,
      contatoId: f.contactId,
      atorTipo: 'sistema',
      payload: { origem: 'teste' },
      chaveDeduplicacao: `captacao.etapa_alterada:${f.contactId}:2`,
      correlacaoId: randomUUID(),
    },
  });

  const resposta = await mover(deps, f, { stage: 1, version: 1, note: 'Tentativa' });
  assert.equal(resposta.status, 409);
  assert.equal((await resposta.json()).code, 'VERSION_CONFLICT');

  const { contato, historico, eventos } = await estado(deps, f.contactId);
  assert.equal(contato.versao, 1);
  assert.equal(contato.etapaCaptacao.ordem, 1);
  assert.equal(historico.length, 0);
  assert.equal(eventos.length, 1, 'somente o evento pré-existente');
  const auditorias = await deps.prisma.eventoAuditoria.count({
    where: { contatoId: f.contactId, acao: 'contato.etapa_alterada' },
  });
  assert.equal(auditorias, 0);
});

test('[PB-013] colisão da chave do evento com Idempotency-Key retorna 409 e não deixa resíduo', async (t) => {
  const deps = await load();
  const f = await fixture(deps, t);
  await deps.prisma.eventoDominio.create({
    data: {
      tipo: 'captacao.etapa_alterada',
      agregadoTipo: 'Contato',
      agregadoId: f.contactId,
      contatoId: f.contactId,
      atorTipo: 'sistema',
      payload: { origem: 'teste' },
      chaveDeduplicacao: `captacao.etapa_alterada:${f.contactId}:2`,
      correlacaoId: randomUUID(),
    },
  });

  const chave = randomUUID();
  const body = { stage: 1, version: 1, note: 'Tentativa com chave' };
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    const resposta = await mover(deps, f, body, chave);
    assert.equal(resposta.status, 409, `tentativa ${tentativa + 1}`);
    assert.equal((await resposta.json()).code, 'VERSION_CONFLICT');
  }

  const { contato, historico, eventos } = await estado(deps, f.contactId);
  assert.equal(contato.versao, 1);
  assert.equal(contato.etapaCaptacao.ordem, 1);
  assert.equal(historico.length, 0);
  assert.equal(eventos.length, 1, 'somente o evento pré-existente');
  assert.equal(
    await deps.prisma.eventoAuditoria.count({ where: { contatoId: f.contactId, acao: 'contato.etapa_alterada' } }),
    0,
  );
  assert.equal(await deps.prisma.requisicaoIdempotente.count({ where: { usuarioId: f.userId } }), 0);

  // Com a chave livre, uma nova tentativa válida (versão seguinte) funciona.
  await deps.prisma.contato.update({ where: { id: f.contactId }, data: { versao: 2 } });
  const ok = await mover(deps, f, { stage: 1, version: 2, note: 'Nova tentativa' }, randomUUID());
  assert.equal(ok.status, 200);
});
