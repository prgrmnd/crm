const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { testWithDatabase } = require('./helpers/postgres-test.cjs');

const SENHA_HASH = '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0';

const dia = (deslocamento) => {
  const data = new Date();
  data.setUTCDate(data.getUTCDate() + deslocamento);
  return data.toISOString().slice(0, 10);
};

async function criarUsuario(client, nome) {
  const {
    rows: [usuario],
  } = await client.query(
    `INSERT INTO usuarios (nome, email, senha_hash, perfil)
     VALUES ($1, $2, $3, 'operador_captacao') RETURNING id`,
    [nome, `${randomUUID()}@luz.example`, SENHA_HASH],
  );
  return usuario.id;
}

async function criarContato(client, responsavelId) {
  const {
    rows: [contato],
  } = await client.query(
    `INSERT INTO contatos
       (tipo_pessoa, nome, email, origem_id, classificacao, etapa_captacao_id,
        responsavel_id, data_cadastro, criado_por)
     VALUES ('PF', 'Contato da tarefa', $1,
       (SELECT id FROM origens WHERE codigo = 'site'), 'inbound',
       (SELECT id FROM etapas_captacao WHERE ordem = 1), $2, CURRENT_TIMESTAMP, $2)
     RETURNING id`,
    [`${randomUUID()}@luz.example`, responsavelId],
  );
  return contato.id;
}

async function fixtures(client) {
  const responsavel = await criarUsuario(client, 'Responsável de tarefas');
  const outroResponsavel = await criarUsuario(client, 'Outro responsável');
  return {
    responsavel,
    outroResponsavel,
    contato: await criarContato(client, responsavel),
  };
}

function criarTarefa(client, dados) {
  return client.query(
    `INSERT INTO tarefas_operacionais
       (chave_origem, tipo, titulo, responsavel_id, contato_id, prazo, status, concluido_em)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [
      dados.chaveOrigem,
      dados.tipo ?? 'pos_cadastro',
      dados.titulo ?? 'Acompanhar contato',
      dados.responsavelId,
      dados.contatoId ?? null,
      dados.prazo ?? dia(2),
      dados.status ?? 'pendente',
      dados.concluidoEm ?? null,
    ],
  ).then(({ rows: [tarefa] }) => tarefa);
}

async function rejeita(client, operacao, codigo, constraint) {
  await client.query('SAVEPOINT invalido');
  try {
    await assert.rejects(operacao, (error) => {
      if (codigo) assert.equal(error.code, codigo, error.message);
      if (constraint) assert.equal(error.constraint, constraint);
      return true;
    });
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT invalido');
    await client.query('RELEASE SAVEPOINT invalido');
  }
}

testWithDatabase('[PB-067] migration cria tarefas e impede chave_origem duplicada', async (client) => {
  const migration = await client.query(
    `SELECT 1 FROM _prisma_migrations
      WHERE migration_name = '20261221100000_create_tarefas_operacionais'
        AND finished_at IS NOT NULL AND rolled_back_at IS NULL`,
  );
  assert.equal(migration.rowCount, 1);

  const f = await fixtures(client);
  const chave = `pos-cadastro:${randomUUID()}`;
  const tarefa = await criarTarefa(client, {
    chaveOrigem: `  ${chave.toUpperCase()}  `,
    titulo: '  Ligar para o contato  ',
    responsavelId: f.responsavel,
    contatoId: f.contato,
    tipo: 'pos_cadastro',
  });

  assert.equal(tarefa.chave_origem, chave);
  assert.equal(tarefa.titulo, 'Ligar para o contato');
  assert.equal(tarefa.status, 'pendente');
  assert.equal(tarefa.concluido_em, null);

  // Variação de caixa/espaços aponta para a mesma pendência de origem.
  await rejeita(
    client,
    () => criarTarefa(client, { chaveOrigem: chave, responsavelId: f.responsavel }),
    '23505',
    'tarefas_operacionais_chave_origem_unico',
  );
  const ignorada = await client.query(
    `INSERT INTO tarefas_operacionais (chave_origem, tipo, titulo, responsavel_id, prazo)
     VALUES ($1, 'pos_cadastro', 'Tarefa repetida', $2, $3) ON CONFLICT (chave_origem) DO NOTHING`,
    [chave, f.responsavel, dia(2)],
  );
  assert.equal(ignorada.rowCount, 0);

  await rejeita(
    client,
    () => criarTarefa(client, { chaveOrigem: '   ', responsavelId: f.responsavel }),
    '23514',
    'tarefas_operacionais_chave_origem_nao_vazia',
  );
  await rejeita(
    client,
    () => client.query(`UPDATE tarefas_operacionais SET chave_origem = $2 WHERE id = $1`, [tarefa.id, 'outra-chave']),
    '55000',
  );
});

testWithDatabase('[PB-067] consultas por responsável/pendência e conclusão no sino', async (client) => {
  const f = await fixtures(client);
  const sufixo = randomUUID();

  const pendente = await criarTarefa(client, {
    chaveOrigem: `pos-cadastro:${sufixo}`,
    responsavelId: f.responsavel,
    contatoId: f.contato,
    prazo: dia(2),
  });
  const alheia = await criarTarefa(client, {
    chaveOrigem: `cobranca:${sufixo}`,
    responsavelId: f.outroResponsavel,
    contatoId: f.contato,
    prazo: dia(1),
  });
  const semContato = await criarTarefa(client, {
    chaveOrigem: `reengajamento:${sufixo}`,
    titulo: 'Reengajar sem contato vinculado',
    responsavelId: f.responsavel,
    prazo: dia(3),
  });
  const concluida = await criarTarefa(client, {
    chaveOrigem: `cobranca-concluida:${sufixo}`,
    responsavelId: f.responsavel,
    contatoId: f.contato,
    prazo: dia(-1),
    status: 'concluida',
  });
  const cancelada = await criarTarefa(client, {
    chaveOrigem: `pos-cadastro-cancelada:${sufixo}`,
    responsavelId: f.responsavel,
    prazo: dia(5),
    status: 'cancelada',
  });

  assert.ok(concluida.concluido_em);
  assert.equal(cancelada.concluido_em, null);

  const pendentes = await client.query(
    `SELECT id FROM tarefas_operacionais
      WHERE responsavel_id = $1 AND status = 'pendente' ORDER BY prazo, id`,
    [f.responsavel],
  );
  assert.deepEqual(
    pendentes.rows.map((r) => r.id),
    [pendente.id, semContato.id],
  );

  const noPrazo = await client.query(
    `SELECT id FROM tarefas_operacionais
      WHERE responsavel_id = $1 AND status = 'pendente'
        AND prazo BETWEEN $2 AND $3
      ORDER BY prazo, id`,
    [f.responsavel, dia(0), dia(3)],
  );
  assert.deepEqual(
    noPrazo.rows.map((r) => r.id),
    [pendente.id, semContato.id],
  );

  const { rows: [fechada] } = await client.query(
    `UPDATE tarefas_operacionais SET status = 'concluida' WHERE id = $1 RETURNING concluido_em`,
    [pendente.id],
  );
  assert.ok(fechada.concluido_em);
  const { rows: [reaberta] } = await client.query(
    `UPDATE tarefas_operacionais SET status = 'pendente' WHERE id = $1 RETURNING concluido_em`,
    [pendente.id],
  );
  assert.equal(reaberta.concluido_em, null);

  const sino = await client.query(
    `SELECT id FROM tarefas_operacionais WHERE contato_id = $1 ORDER BY criado_em DESC, id DESC`,
    [f.contato],
  );
  assert.deepEqual(
    sino.rows.map((r) => r.id).sort(),
    [pendente.id, alheia.id, concluida.id].sort(),
  );

  const { rows: [semVinculo] } = await client.query(
    `SELECT contato_id, status FROM tarefas_operacionais WHERE id = $1`,
    [semContato.id],
  );
  assert.equal(semVinculo.contato_id, null);
  assert.equal(semVinculo.status, 'pendente');
});

testWithDatabase('[PB-067] vínculos, tipos e status inválidos são rejeitados', async (client) => {
  const f = await fixtures(client);
  const sufixo = randomUUID();

  await rejeita(
    client,
    () => criarTarefa(client, { chaveOrigem: `sem-responsavel:${sufixo}`, responsavelId: randomUUID() }),
    '23503',
    'tarefas_operacionais_responsavel_id_fkey',
  );
  await rejeita(
    client,
    () =>
      criarTarefa(client, {
        chaveOrigem: `contato-inexistente:${sufixo}`,
        responsavelId: f.responsavel,
        contatoId: randomUUID(),
      }),
    '23503',
    'tarefas_operacionais_contato_id_fkey',
  );
  await rejeita(
    client,
    () => criarTarefa(client, { chaveOrigem: `tipo:${sufixo}`, responsavelId: f.responsavel, tipo: 'outro' }),
    '23514',
    'tarefas_operacionais_tipo_valido',
  );
  await rejeita(
    client,
    () => criarTarefa(client, { chaveOrigem: `status:${sufixo}`, responsavelId: f.responsavel, status: 'aberta' }),
    '23514',
  );

  await rejeita(
    client,
    () => criarTarefa(client, { chaveOrigem: `titulo:${sufixo}`, titulo: '   ', responsavelId: f.responsavel }),
    '23514',
    'tarefas_operacionais_titulo_nao_vazio',
  );
});
