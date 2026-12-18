const assert = require('node:assert/strict');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { test, after } = require('node:test');

const SENHA_HASH = '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0';
const skip = !process.env.DATABASE_URL_TEST;

let depsPromise;
function load() {
  depsPromise ??= Promise.all([
    import('next/server'),
    import('../src/app/api/lists/[id]/contacts/route.ts'),
    import('../src/app/api/lists/[id]/contacts/[contactId]/route.ts'),
    import('../src/app/api/lists/route.ts'),
    import('../src/lib/auth-service.ts'),
    import('../src/lib/prisma.ts'),
  ]).then(([{ NextRequest }, members, member, collection, { SESSION_COOKIE }, { getPrismaClient }]) => ({
    NextRequest,
    members,
    member,
    collection,
    SESSION_COOKIE,
    prisma: getPrismaClient(),
  }));
  return depsPromise;
}

after(async () => {
  if (depsPromise) await (await depsPromise).prisma.$disconnect();
});

async function fixture(t, deps) {
  const userId = randomUUID();
  const token = randomBytes(32).toString('base64url');
  await deps.prisma.usuario.create({
    data: {
      id: userId,
      nome: `Operador detalhe ${userId.slice(0, 8)}`,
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
  const lista = await deps.prisma.listaContato.create({
    data: { nome: `Detalhe ${randomUUID().slice(0, 8)}`, categoria: 'Eventos', criadoPorId: userId },
  });
  const contatos = [];
  t.after(async () => {
    await deps.prisma.listaContatoVinculo.updateMany({
      where: { listaId: lista.id, removidoEm: null },
      data: { removidoEm: new Date() },
    });
    await deps.prisma.listaContato.updateMany({
      where: { id: lista.id, situacao: 'ativa' },
      data: { situacao: 'arquivada', arquivadaEm: new Date() },
    });
    await deps.prisma.contato.updateMany({
      where: { id: { in: contatos }, excluidoEm: null },
      data: { excluidoEm: new Date() },
    });
    await deps.prisma.sessao.deleteMany({ where: { usuarioId: userId } });
    await deps.prisma.usuario.updateMany({ where: { id: userId }, data: { ativo: false } });
  });
  const criarContato = async (nome, { origem = 'site', classificacao = 'inbound', vincular = true } = {}) => {
    const [o, etapa] = await Promise.all([
      deps.prisma.origem.findFirstOrThrow({ where: { codigo: origem } }),
      deps.prisma.etapaCaptacao.findFirstOrThrow({ where: { ordem: 1 } }),
    ]);
    const contato = await deps.prisma.contato.create({
      data: {
        tipoPessoa: 'PF',
        nome,
        email: `${randomUUID()}@luz.example`,
        origemId: o.id,
        classificacao,
        etapaCaptacaoId: etapa.id,
        responsavelId: userId,
        criadoPorId: userId,
        dataCadastro: new Date(),
      },
    });
    contatos.push(contato.id);
    if (vincular) {
      await deps.prisma.listaContatoVinculo.create({
        data: { listaId: lista.id, contatoId: contato.id, adicionadoPorId: userId },
      });
    }
    return contato;
  };
  return { userId, token, lista, criarContato };
}

function req(deps, f, url, method = 'GET') {
  const headers = {};
  if (f) headers.cookie = `${deps.SESSION_COOKIE}=${f.token}`;
  return new deps.NextRequest(`http://localhost${url}`, { method, headers });
}

async function detalhe(deps, f, params = {}) {
  const query = new URLSearchParams(params).toString();
  const resposta = await deps.members.GET(req(deps, f, `/api/lists/${f.lista.id}/contacts?${query}`), {
    params: Promise.resolve({ id: f.lista.id }),
  });
  return { status: resposta.status, body: await resposta.json() };
}

function desvincular(deps, f, contactId, listId = f.lista.id) {
  return deps.member.DELETE(req(deps, f, `/api/lists/${listId}/contacts/${contactId}`, 'DELETE'), {
    params: Promise.resolve({ id: listId, contactId }),
  });
}

test('[PB-023] detalhe exibe membros ativos com filtros internos', { skip }, async (t) => {
  const deps = await load();
  const f = await fixture(t, deps);
  const ana = await f.criarContato('Ana Souza');
  const bruno = await f.criarContato('Bruno Lima', { origem: 'whatsapp', classificacao: 'outbound' });
  const removido = await f.criarContato('Carla Removida');
  await f.criarContato('Fora da lista', { vincular: false });
  const excluido = await f.criarContato('Davi Excluído');
  await deps.prisma.listaContatoVinculo.updateMany({
    where: { listaId: f.lista.id, contatoId: removido.id },
    data: { removidoEm: new Date(), removidoPorId: f.userId },
  });
  await deps.prisma.contato.update({ where: { id: excluido.id }, data: { excluidoEm: new Date() } });

  const { status, body } = await detalhe(deps, f);
  assert.equal(status, 200);
  assert.equal(body.list.id, f.lista.id);
  assert.equal(body.list.contactCount, 2);
  assert.equal(body.totalMembers, 2);
  assert.deepEqual(
    body.members.map((m) => m.name),
    ['Ana Souza', 'Bruno Lima'],
  );
  const membroAna = body.members.find((m) => m.contactId === ana.id);
  assert.equal(membroAna.email, ana.email);
  assert.equal(membroAna.funnel, 'Inbound');
  assert.equal(body.lastImport, null);

  assert.deepEqual(
    (await detalhe(deps, f, { q: 'brun' })).body.members.map((m) => m.contactId),
    [bruno.id],
  );
  assert.deepEqual(
    (await detalhe(deps, f, { q: ana.email.toUpperCase() })).body.members.map((m) => m.contactId),
    [ana.id],
  );
  assert.deepEqual(
    (await detalhe(deps, f, { funnel: 'Outbound' })).body.members.map((m) => m.contactId),
    [bruno.id],
  );
  assert.deepEqual(
    (await detalhe(deps, f, { origin: 'WhatsApp' })).body.members.map((m) => m.contactId),
    [bruno.id],
  );
  assert.equal((await detalhe(deps, f, { funnel: 'Outro' })).body.totalMembers, 0);
});

test('[PB-023] detalhe resume o último lote importado com linhas descartadas', { skip }, async (t) => {
  const deps = await load();
  const f = await fixture(t, deps);
  const contato = await f.criarContato('Importada');
  const arquivo = await deps.prisma.arquivoAnexo.create({
    data: {
      nomeOriginal: 'contatos.csv',
      mimeType: 'text/csv',
      tamanhoBytes: 100,
      caminho: `importacoes/${randomUUID()}.csv`,
      hashSha256: createHash('sha256').update(randomUUID()).digest('hex'),
      categoria: 'importacao_contatos',
      criadoPorId: f.userId,
    },
  });
  const lote = (extra) =>
    deps.prisma.importacaoContato.create({
      data: { listaId: f.lista.id, arquivoId: arquivo.id, criadoPorId: f.userId, ...extra },
    });
  await lote({ criadoEm: new Date('2026-01-01T12:00:00Z') });
  const ultimo = await lote({
    status: 'concluida',
    totalLinhas: 3,
    processados: 3,
    importados: 1,
    duplicados: 1,
    invalidos: 1,
    concluidoEm: new Date(),
  });
  await deps.prisma.importacaoLinha.createMany({
    data: [
      { importacaoId: ultimo.id, numeroLinha: 2, status: 'importado', contatoId: contato.id },
      {
        importacaoId: ultimo.id,
        numeroLinha: 3,
        status: 'duplicado',
        contatoId: contato.id,
        motivo: 'E-mail duplicado',
      },
      { importacaoId: ultimo.id, numeroLinha: 4, status: 'invalido', motivo: 'E-mail inválido' },
    ],
  });

  const { body } = await detalhe(deps, f);
  assert.equal(body.lastImport.id, ultimo.id);
  assert.equal(body.lastImport.status, 'concluida');
  assert.deepEqual(
    [body.lastImport.imported, body.lastImport.duplicates, body.lastImport.invalid, body.lastImport.totalLines],
    [1, 1, 1, 3],
  );
  assert.deepEqual(body.lastImport.discarded, [
    { line: 3, status: 'duplicado', reason: 'E-mail duplicado' },
    { line: 4, status: 'invalido', reason: 'E-mail inválido' },
  ]);
});

test('[PB-023] desvincular remove só o vínculo, audita e atualiza o contador', { skip }, async (t) => {
  const deps = await load();
  const f = await fixture(t, deps);
  const ana = await f.criarContato('Ana Desvincular');
  await f.criarContato('Bruno Fica');
  const historicoAntes = await deps.prisma.contatoEtapa.count({ where: { contatoId: ana.id } });

  const resposta = await desvincular(deps, f, ana.id);
  assert.equal(resposta.status, 200);
  const correlationId = resposta.headers.get('x-correlation-id');
  assert.equal((await resposta.json()).list.contactCount, 1);

  // O vínculo é encerrado, não apagado; o contato permanece intacto.
  const vinculo = await deps.prisma.listaContatoVinculo.findFirstOrThrow({
    where: { listaId: f.lista.id, contatoId: ana.id },
  });
  assert.ok(vinculo.removidoEm);
  assert.equal(vinculo.removidoPorId, f.userId);
  const contato = await deps.prisma.contato.findUniqueOrThrow({ where: { id: ana.id } });
  assert.equal(contato.excluidoEm, null);
  assert.equal(contato.nome, 'Ana Desvincular');
  assert.equal(await deps.prisma.contatoEtapa.count({ where: { contatoId: ana.id } }), historicoAntes);

  const auditoria = await deps.prisma.eventoAuditoria.findFirstOrThrow({
    where: { acao: 'lista.contato_desvinculado', contatoId: ana.id },
  });
  assert.equal(auditoria.atorId, f.userId);
  assert.equal(auditoria.entidadeId, f.lista.id);
  assert.equal(auditoria.correlacaoId, correlationId);

  const { body } = await detalhe(deps, f);
  assert.deepEqual(
    body.members.map((m) => m.name),
    ['Bruno Fica'],
  );

  const lista = (await (await deps.collection.GET(req(deps, f, `/api/lists?status=todas`))).json()).lists.find(
    (l) => l.id === f.lista.id,
  );
  assert.equal(lista.contactCount, 1);

  // Segunda tentativa: vínculo já encerrado.
  const repetida = await desvincular(deps, f, ana.id);
  assert.equal(repetida.status, 404);
  assert.equal((await repetida.json()).code, 'LINK_NOT_FOUND');
  assert.equal(
    await deps.prisma.eventoAuditoria.count({ where: { acao: 'lista.contato_desvinculado', contatoId: ana.id } }),
    1,
  );
});

test('[PB-023] cliques concorrentes desvinculam uma única vez', { skip }, async (t) => {
  const deps = await load();
  const f = await fixture(t, deps);
  const contato = await f.criarContato('Concorrente');
  const respostas = await Promise.all([desvincular(deps, f, contato.id), desvincular(deps, f, contato.id)]);
  assert.deepEqual(respostas.map((r) => r.status).sort(), [200, 404]);
  assert.equal(
    await deps.prisma.eventoAuditoria.count({ where: { acao: 'lista.contato_desvinculado', contatoId: contato.id } }),
    1,
  );
});

test('[PB-023] erros de lista, contato e sessão', { skip }, async (t) => {
  const deps = await load();
  const f = await fixture(t, deps);
  const fora = await f.criarContato('Fora', { vincular: false });

  assert.equal((await desvincular(deps, f, fora.id)).status, 404);
  const contatoInvalido = await desvincular(deps, f, 'nao-e-uuid');
  assert.equal(contatoInvalido.status, 400);
  assert.equal((await contatoInvalido.json()).code, 'INVALID_CONTACT_ID');
  const listaInvalida = await desvincular(deps, f, fora.id, 'nao-e-uuid');
  assert.equal(listaInvalida.status, 400);
  assert.equal((await listaInvalida.json()).code, 'INVALID_LIST_ID');
  assert.equal((await desvincular(deps, f, fora.id, randomUUID())).status, 404);
  const ausente = randomUUID();
  const semLista = await deps.members.GET(req(deps, f, `/api/lists/${ausente}/contacts`), {
    params: Promise.resolve({ id: ausente }),
  });
  assert.equal(semLista.status, 404);
  assert.equal((await semLista.json()).code, 'LIST_NOT_FOUND');
  assert.equal(
    (
      await deps.members.GET(req(deps, null, `/api/lists/${f.lista.id}/contacts`), {
        params: Promise.resolve({ id: f.lista.id }),
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await deps.member.DELETE(req(deps, null, `/api/lists/${f.lista.id}/contacts/${fora.id}`, 'DELETE'), {
        params: Promise.resolve({ id: f.lista.id, contactId: fora.id }),
      })
    ).status,
    401,
  );
});

test('[PB-023] desempate determinístico por id em membros homônimos e lotes simultâneos', { skip }, async (t) => {
  const deps = await load();
  const f = await fixture(t, deps);
  const instante = new Date('2026-03-01T10:00:00Z');
  const homonimos = [];
  for (let i = 0; i < 4; i++) {
    const contato = await f.criarContato('Maria Silva', { vincular: false });
    homonimos.push(contato);
    await deps.prisma.listaContatoVinculo.create({
      data: { listaId: f.lista.id, contatoId: contato.id, adicionadoPorId: f.userId, criadoEm: instante },
    });
  }
  const vinculos = await deps.prisma.listaContatoVinculo.findMany({
    where: { listaId: f.lista.id, removidoEm: null },
    select: { id: true, contatoId: true },
  });
  const esperado = vinculos.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((v) => v.contatoId);
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(
      (await detalhe(deps, f)).body.members.map((m) => m.contactId),
      esperado,
    );
  }

  const arquivo = await deps.prisma.arquivoAnexo.create({
    data: {
      nomeOriginal: 'simultaneo.csv',
      mimeType: 'text/csv',
      tamanhoBytes: 10,
      caminho: `importacoes/${randomUUID()}.csv`,
      hashSha256: createHash('sha256').update(randomUUID()).digest('hex'),
      categoria: 'importacao_contatos',
      criadoPorId: f.userId,
    },
  });
  const lotes = [];
  for (let i = 0; i < 3; i++) {
    lotes.push(
      await deps.prisma.importacaoContato.create({
        data: { listaId: f.lista.id, arquivoId: arquivo.id, criadoPorId: f.userId, criadoEm: instante },
      }),
    );
  }
  const maiorId = lotes
    .map((l) => l.id)
    .sort()
    .at(-1);
  for (let i = 0; i < 3; i++) {
    assert.equal((await detalhe(deps, f)).body.lastImport.id, maiorId);
  }
});

test('[PB-023] resumo do lote limita as linhas descartadas a 50', { skip }, async (t) => {
  const deps = await load();
  const f = await fixture(t, deps);
  const arquivo = await deps.prisma.arquivoAnexo.create({
    data: {
      nomeOriginal: 'grande.csv',
      mimeType: 'text/csv',
      tamanhoBytes: 1000,
      caminho: `importacoes/${randomUUID()}.csv`,
      hashSha256: createHash('sha256').update(randomUUID()).digest('hex'),
      categoria: 'importacao_contatos',
      criadoPorId: f.userId,
    },
  });
  const lote = await deps.prisma.importacaoContato.create({
    data: {
      listaId: f.lista.id,
      arquivoId: arquivo.id,
      criadoPorId: f.userId,
      status: 'concluida',
      totalLinhas: 60,
      processados: 60,
      invalidos: 60,
      concluidoEm: new Date(),
    },
  });
  await deps.prisma.importacaoLinha.createMany({
    data: Array.from({ length: 60 }, (_, i) => ({
      importacaoId: lote.id,
      numeroLinha: i + 2,
      status: 'invalido',
      motivo: `Linha ${i + 2} inválida`,
    })),
  });

  const { body } = await detalhe(deps, f);
  assert.equal(body.lastImport.invalid, 60);
  assert.equal(body.lastImport.discarded.length, 50);
  assert.equal(body.lastImport.discarded[0].line, 2);
  assert.equal(body.lastImport.discarded.at(-1).line, 51);
});

test('[PB-023] detalhe com id de lista inválido retorna 400', { skip }, async (t) => {
  const deps = await load();
  const f = await fixture(t, deps);
  const resposta = await deps.members.GET(req(deps, f, '/api/lists/nao-e-uuid/contacts'), {
    params: Promise.resolve({ id: 'nao-e-uuid' }),
  });
  assert.equal(resposta.status, 400);
  assert.equal((await resposta.json()).code, 'INVALID_LIST_ID');
});
