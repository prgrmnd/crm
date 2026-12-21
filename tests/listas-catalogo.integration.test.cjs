const assert = require('node:assert/strict');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { test, after } = require('node:test');

const SENHA_HASH = '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0';
const skip = !process.env.DATABASE_URL_TEST;

let depsPromise;
function load() {
  depsPromise ??= Promise.all([
    import('next/server'),
    import('../src/app/api/lists/route.ts'),
    import('../src/app/api/lists/[id]/route.ts'),
    import('../src/lib/auth-service.ts'),
    import('../src/lib/prisma.ts'),
  ]).then(([{ NextRequest }, collection, item, { SESSION_COOKIE }, { getPrismaClient }]) => ({
    NextRequest,
    collection,
    item,
    SESSION_COOKIE,
    prisma: getPrismaClient(),
  }));
  return depsPromise;
}

after(async () => {
  if (depsPromise) await (await depsPromise).prisma.$disconnect();
});

// Listas e vínculos não são apagáveis (PB-062): a limpeza arquiva as listas
// criadas, encerra vínculos, exclui logicamente contatos e desativa o operador.
async function operador(t, deps) {
  const userId = randomUUID();
  const token = randomBytes(32).toString('base64url');
  await deps.prisma.usuario.create({
    data: {
      id: userId,
      nome: `Operador listas ${userId.slice(0, 8)}`,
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
  const contatos = [];
  t.after(async () => {
    await deps.prisma.listaContatoVinculo.updateMany({
      where: { lista: { criadoPorId: userId }, removidoEm: null },
      data: { removidoEm: new Date() },
    });
    await deps.prisma.listaContato.updateMany({
      where: { criadoPorId: userId, situacao: 'ativa' },
      data: { situacao: 'arquivada', arquivadaEm: new Date() },
    });
    await deps.prisma.contato.updateMany({
      where: { id: { in: contatos }, excluidoEm: null },
      data: { excluidoEm: new Date() },
    });
    await deps.prisma.requisicaoIdempotente.deleteMany({ where: { usuarioId: userId } });
    await deps.prisma.sessao.deleteMany({ where: { usuarioId: userId } });
    await deps.prisma.usuario.updateMany({ where: { id: userId }, data: { ativo: false } });
  });
  const criarContato = async () => {
    const [origem, etapa] = await Promise.all([
      deps.prisma.origem.findFirstOrThrow({ where: { codigo: 'site' } }),
      deps.prisma.etapaCaptacao.findFirstOrThrow({ where: { ordem: 1 } }),
    ]);
    const contato = await deps.prisma.contato.create({
      data: {
        tipoPessoa: 'PF',
        nome: `Contato lista ${randomUUID().slice(0, 6)}`,
        email: `${randomUUID()}@luz.example`,
        origemId: origem.id,
        classificacao: 'inbound',
        etapaCaptacaoId: etapa.id,
        responsavelId: userId,
        criadoPorId: userId,
        dataCadastro: new Date(),
      },
    });
    contatos.push(contato.id);
    return contato.id;
  };
  return { userId, token, criarContato };
}

function request(deps, op, url, { method = 'GET', body, key } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (op) headers.cookie = `${deps.SESSION_COOKIE}=${op.token}`;
  if (key) headers['idempotency-key'] = key;
  return new deps.NextRequest(`http://localhost${url}`, {
    method,
    headers,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const ctx = (id) => ({ params: Promise.resolve({ id }) });
const nomeUnico = (prefixo = 'Lista') => `${prefixo} ${randomUUID().slice(0, 8)}`;

async function criar(deps, op, body, key) {
  const resposta = await deps.collection.POST(request(deps, op, '/api/lists', { method: 'POST', body, key }));
  return { status: resposta.status, body: await resposta.json() };
}

async function catalogo(deps, op, params) {
  const resposta = await deps.collection.GET(request(deps, op, `/api/lists?${new URLSearchParams(params)}`));
  assert.equal(resposta.status, 200);
  return (await resposta.json()).lists;
}

test('[PB-022] cria lista categorizada com auditoria e exibe no catálogo', { skip }, async (t) => {
  const deps = await load();
  const op = await operador(t, deps);
  const nome = nomeUnico('Bazar');

  const criada = await criar(deps, op, { name: `  ${nome}  `, category: ' Eventos ', description: ' Inscritos ' });
  assert.equal(criada.status, 201);
  assert.equal(criada.body.list.name, nome);
  assert.equal(criada.body.list.category, 'Eventos');
  assert.equal(criada.body.list.description, 'Inscritos');
  assert.equal(criada.body.list.status, 'ativa');
  assert.equal(criada.body.list.contactCount, 0);

  const semCategoria = await criar(deps, op, { name: nomeUnico() });
  assert.equal(semCategoria.body.list.category, 'Sem categoria');

  const lista = (await catalogo(deps, op, { q: nome })).find((l) => l.id === criada.body.list.id);
  assert.ok(lista, 'lista aparece no catálogo');

  const auditoria = await deps.prisma.eventoAuditoria.findFirstOrThrow({
    where: { acao: 'lista.criada', entidadeId: criada.body.list.id },
  });
  assert.equal(auditoria.atorId, op.userId);

  // Reenvio com a mesma Idempotency-Key não cria outra lista.
  const chave = randomUUID();
  const body = { name: nomeUnico('Idem'), category: 'Teste' };
  const primeira = await criar(deps, op, body, chave);
  const segunda = await criar(deps, op, body, chave);
  assert.equal(segunda.status, 201);
  assert.equal(segunda.body.list.id, primeira.body.list.id);
});

test('[PB-022] valida campos obrigatórios e nome ativo único', { skip }, async (t) => {
  const deps = await load();
  const op = await operador(t, deps);

  for (const body of [
    {},
    { name: '   ' },
    { name: 42 },
    { name: 'a'.repeat(181) },
    { name: nomeUnico(), category: 'c'.repeat(101) },
    { name: nomeUnico(), category: ['x'] },
    { name: nomeUnico(), description: 'd'.repeat(2001) },
  ]) {
    const resposta = await criar(deps, op, body);
    assert.equal(resposta.status, 400, JSON.stringify(body).slice(0, 60));
    assert.equal(resposta.body.code, 'VALIDATION_ERROR');
  }
  for (const corpo of ['[1]', '{']) {
    const resposta = await deps.collection.POST(request(deps, op, '/api/lists', { method: 'POST', body: corpo }));
    assert.equal(resposta.status, 400);
  }

  const nome = nomeUnico('Única');
  assert.equal((await criar(deps, op, { name: nome })).status, 201);
  const repetida = await criar(deps, op, { name: ` ${nome.toUpperCase()} ` });
  assert.equal(repetida.status, 409);
  assert.equal(repetida.body.code, 'LIST_NAME_TAKEN');
});

test('[PB-022] contadores refletem vínculos vigentes de contatos não excluídos', { skip }, async (t) => {
  const deps = await load();
  const op = await operador(t, deps);
  const { body } = await criar(deps, op, { name: nomeUnico('Contadores') });
  const id = body.list.id;
  const [a, b, c, d] = await Promise.all([op.criarContato(), op.criarContato(), op.criarContato(), op.criarContato()]);
  await deps.prisma.listaContatoVinculo.createMany({
    data: [a, b, c, d].map((contatoId) => ({ listaId: id, contatoId, adicionadoPorId: op.userId })),
  });
  const contar = async () => (await catalogo(deps, op, { status: 'todas' })).find((l) => l.id === id).contactCount;
  assert.equal(await contar(), 4);

  await deps.prisma.listaContatoVinculo.updateMany({
    where: { listaId: id, contatoId: b },
    data: { removidoEm: new Date(), removidoPorId: op.userId },
  });
  await deps.prisma.contato.update({ where: { id: c }, data: { excluidoEm: new Date() } });
  assert.equal(await contar(), 2);

  const detalhe = await deps.item.GET(request(deps, op, `/api/lists/${id}`), ctx(id));
  assert.equal((await detalhe.json()).list.contactCount, 2);
});

test('[PB-022] edita, arquiva e reativa sem exclusão física', { skip }, async (t) => {
  const deps = await load();
  const op = await operador(t, deps);
  const { body } = await criar(deps, op, { name: nomeUnico('Editar'), category: 'Antiga' });
  const id = body.list.id;
  const contato = await op.criarContato();
  await deps.prisma.listaContatoVinculo.create({ data: { listaId: id, contatoId: contato } });
  const patch = async (payload) => {
    const resposta = await deps.item.PATCH(
      request(deps, op, `/api/lists/${id}`, { method: 'PATCH', body: payload }),
      ctx(id),
    );
    return { status: resposta.status, body: await resposta.json() };
  };

  const novoNome = nomeUnico('Editada');
  const editada = await patch({ name: novoNome, category: 'Nova', description: '' });
  assert.equal(editada.status, 200);
  assert.deepEqual(
    [editada.body.list.name, editada.body.list.category, editada.body.list.description],
    [novoNome, 'Nova', ''],
  );

  const arquivada = await patch({ status: 'arquivada' });
  assert.equal(arquivada.body.list.status, 'arquivada');
  assert.ok(arquivada.body.list.archivedAt);
  assert.equal(arquivada.body.list.contactCount, 1, 'vínculos preservados');
  assert.ok(!(await catalogo(deps, op, { q: novoNome })).some((l) => l.id === id));
  assert.ok((await catalogo(deps, op, { q: novoNome, status: 'arquivada' })).some((l) => l.id === id));

  const reativada = await patch({ status: 'ativa' });
  assert.equal(reativada.body.list.status, 'ativa');
  assert.equal(reativada.body.list.archivedAt, null);

  const acoes = await deps.prisma.eventoAuditoria.findMany({
    where: { entidadeId: id, acao: { startsWith: 'lista.' } },
    orderBy: { criadoEm: 'asc' },
    select: { acao: true },
  });
  assert.deepEqual(
    acoes.map((x) => x.acao),
    ['lista.criada', 'lista.atualizada', 'lista.arquivada', 'lista.reativada'],
  );

  for (const [payload, status] of [
    [{}, 400],
    [{ status: 'excluida' }, 400],
    [{ name: '' }, 400],
  ]) {
    assert.equal((await patch(payload)).status, status);
  }
  const ausente = randomUUID();
  const naoEncontrada = await deps.item.PATCH(
    request(deps, op, `/api/lists/${ausente}`, { method: 'PATCH', body: { name: 'x' } }),
    ctx(ausente),
  );
  assert.equal(naoEncontrada.status, 404);

  assert.equal(typeof deps.item.DELETE, 'undefined', 'não existe exclusão física de listas');
  assert.equal(await deps.prisma.listaContato.count({ where: { id } }), 1);
});

test('[PB-022] reativar com nome já usado por outra lista ativa retorna conflito', { skip }, async (t) => {
  const deps = await load();
  const op = await operador(t, deps);
  const nome = nomeUnico('Conflito');
  const antiga = (await criar(deps, op, { name: nome })).body.list.id;
  await deps.item.PATCH(
    request(deps, op, `/api/lists/${antiga}`, { method: 'PATCH', body: { status: 'arquivada' } }),
    ctx(antiga),
  );
  assert.equal((await criar(deps, op, { name: nome })).status, 201);
  const resposta = await deps.item.PATCH(
    request(deps, op, `/api/lists/${antiga}`, { method: 'PATCH', body: { status: 'ativa' } }),
    ctx(antiga),
  );
  assert.equal(resposta.status, 409);
  assert.equal((await resposta.json()).code, 'LIST_NAME_TAKEN');
});

test('[PB-022] nome duplicado com Idempotency-Key retorna 409 sem erro 500', { skip }, async (t) => {
  const deps = await load();
  const op = await operador(t, deps);
  const nome = nomeUnico('Dup');
  assert.equal((await criar(deps, op, { name: nome }, randomUUID())).status, 201);
  const chave = randomUUID();
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    const repetida = await criar(deps, op, { name: nome }, chave);
    assert.equal(repetida.status, 409, `tentativa ${tentativa + 1}`);
    assert.equal(repetida.body.code, 'LIST_NAME_TAKEN');
  }
  assert.equal(await deps.prisma.listaContato.count({ where: { nome, situacao: 'ativa' } }), 1);
});

test('[PB-022] filtros de categoria e situação do catálogo', { skip }, async (t) => {
  const deps = await load();
  const op = await operador(t, deps);
  const marcador = randomUUID().slice(0, 8);
  const categoria = `Cat ${marcador}`;
  const a = (await criar(deps, op, { name: `Filtro A ${marcador}`, category: categoria })).body.list.id;
  const b = (await criar(deps, op, { name: `Filtro B ${marcador}`, category: 'Outra' })).body.list.id;
  const c = (await criar(deps, op, { name: `Filtro C ${marcador}`, category: categoria })).body.list.id;
  await deps.item.PATCH(
    request(deps, op, `/api/lists/${c}`, { method: 'PATCH', body: { status: 'arquivada' } }),
    ctx(c),
  );

  const ids = async (params) => (await catalogo(deps, op, { q: marcador, ...params })).map((l) => l.id);
  assert.deepEqual(await ids({ category: categoria.toLowerCase() }), [a]);
  assert.deepEqual(await ids({ status: '' }), [a, b]);
  assert.deepEqual(await ids({ status: 'arquivada' }), [c]);
  // Ordem determinística: situação, nome e id ('arquivada' vem antes de 'ativa').
  assert.deepEqual(await ids({ status: 'todas' }), [c, a, b]);
  const invalido = await deps.collection.GET(request(deps, op, `/api/lists?status=invalido`));
  assert.equal(invalido.status, 400);
  assert.equal((await invalido.json()).code, 'VALIDATION_ERROR');
});

test('[PB-022] identificador inválido retorna 400 e rotas de item exigem sessão', { skip }, async (t) => {
  const deps = await load();
  const op = await operador(t, deps);
  const get = await deps.item.GET(request(deps, op, '/api/lists/nao-e-uuid'), ctx('nao-e-uuid'));
  assert.equal(get.status, 400);
  assert.equal((await get.json()).code, 'INVALID_LIST_ID');
  const patch = await deps.item.PATCH(
    request(deps, op, '/api/lists/nao-e-uuid', { method: 'PATCH', body: { name: 'x' } }),
    ctx('nao-e-uuid'),
  );
  assert.equal(patch.status, 400);
  assert.equal((await patch.json()).code, 'INVALID_LIST_ID');
  const ausente = randomUUID();
  const naoExiste = await deps.item.GET(request(deps, op, `/api/lists/${ausente}`), ctx(ausente));
  assert.equal(naoExiste.status, 404);
  assert.equal((await naoExiste.json()).code, 'LIST_NOT_FOUND');
  assert.equal((await deps.item.GET(request(deps, null, `/api/lists/${ausente}`), ctx(ausente))).status, 401);
  assert.equal(
    (
      await deps.item.PATCH(
        request(deps, null, `/api/lists/${ausente}`, { method: 'PATCH', body: { name: 'x' } }),
        ctx(ausente),
      )
    ).status,
    401,
  );
});

test('[PB-022] exige sessão', { skip }, async () => {
  const deps = await load();
  assert.equal((await deps.collection.GET(request(deps, null, '/api/lists'))).status, 401);
  assert.equal(
    (await deps.collection.POST(request(deps, null, '/api/lists', { method: 'POST', body: { name: 'x' } }))).status,
    401,
  );
});
