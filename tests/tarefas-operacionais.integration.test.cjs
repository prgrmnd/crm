const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { testWithDatabase } = require('./helpers/postgres-test.cjs');

const SENHA_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0';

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
  return client
    .query(
      `INSERT INTO tarefas_operacionais
         (chave_origem, tipo, titulo, descricao, responsavel_id, contato_id,
          prazo_em, status, concluida_em)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [
        dados.chaveOrigem,
        dados.tipo ?? 'pos_cadastro',
        dados.titulo ?? 'Acompanhar contato',
        dados.descricao ?? null,
        dados.responsavelId,
        dados.contatoId ?? null,
        dados.prazoEm ?? null,
        dados.status ?? 'pendente',
        dados.concluidaEm ?? null,
      ],
    )
    .then(({ rows: [tarefa] }) => tarefa);
}

async function rejeita(client, operacao, codigo, constraint) {
  await client.query('SAVEPOINT invalido');
  try {
    await assert.rejects(operacao, (error) => {
      assert.equal(error.code, codigo, error.message);
      if (constraint) assert.equal(error.constraint, constraint);
      return true;
    });
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT invalido');
    await client.query('RELEASE SAVEPOINT invalido');
  }
}

testWithDatabase('[PB-067] migration de tarefas operacionais aplicada e finalizada', async (client) => {
  const migration = await client.query(
    `SELECT 1 FROM _prisma_migrations
      WHERE migration_name = '20261225100000_create_tarefas_operacionais'
        AND finished_at IS NOT NULL AND rolled_back_at IS NULL`,
  );
  assert.equal(migration.rowCount, 1);

  const tabela = await client.query(`SELECT to_regclass('public.tarefas_operacionais') AS nome`);
  assert.equal(tabela.rows[0].nome, 'tarefas_operacionais');
});

testWithDatabase('[PB-067] cria tarefa sem contato com UUID e defaults do banco', async (client) => {
  const responsavel = await criarUsuario(client, 'Responsável sem contato');
  const chave = `pos_cadastro:${randomUUID()}`;
  const {
    rows: [tarefa],
  } = await client.query(
    `INSERT INTO tarefas_operacionais (chave_origem, tipo, titulo, responsavel_id)
     VALUES ($1, 'pos_cadastro', 'Ligar após cadastro', $2) RETURNING *`,
    [chave, responsavel],
  );

  assert.match(tarefa.id, /^[0-9a-f-]{36}$/i);
  assert.equal(tarefa.chave_origem, chave);
  assert.equal(tarefa.tipo, 'pos_cadastro');
  assert.equal(tarefa.titulo, 'Ligar após cadastro');
  assert.equal(tarefa.descricao, null);
  assert.equal(tarefa.responsavel_id, responsavel);
  assert.equal(tarefa.contato_id, null);
  assert.equal(tarefa.prazo_em, null);
  assert.equal(tarefa.status, 'pendente');
  assert.equal(tarefa.concluida_em, null);
  assert.ok(tarefa.criado_em instanceof Date);
  assert.ok(tarefa.atualizado_em instanceof Date);
});

testWithDatabase('[PB-067] cria tarefa vinculada a contato e responsável válidos', async (client) => {
  const f = await fixtures(client);
  const tarefa = await criarTarefa(client, {
    chaveOrigem: `cobranca:${randomUUID()}`,
    tipo: 'cobranca',
    titulo: 'Confirmar pagamento',
    descricao: 'Entrar em contato sobre a parcela em aberto',
    responsavelId: f.responsavel,
    contatoId: f.contato,
    prazoEm: '2027-01-10T12:00:00Z',
  });

  assert.equal(tarefa.responsavel_id, f.responsavel);
  assert.equal(tarefa.contato_id, f.contato);
  assert.equal(tarefa.descricao, 'Entrar em contato sobre a parcela em aberto');
  assert.equal(tarefa.prazo_em.toISOString(), '2027-01-10T12:00:00.000Z');
});

testWithDatabase('[PB-067] chave_origem é única e chaves diferentes coexistem', async (client) => {
  const f = await fixtures(client);
  const chave = `reengajamento:${randomUUID()}`;
  const primeira = await criarTarefa(client, {
    chaveOrigem: chave,
    tipo: 'reengajamento',
    responsavelId: f.responsavel,
  });

  await rejeita(
    client,
    () => criarTarefa(client, { chaveOrigem: chave, responsavelId: f.responsavel }),
    '23505',
    'tarefas_operacionais_chave_origem_unico',
  );

  const outra = await criarTarefa(client, {
    chaveOrigem: `reengajamento:${randomUUID()}`,
    tipo: 'reengajamento',
    responsavelId: f.responsavel,
  });
  assert.notEqual(outra.id, primeira.id);
});

testWithDatabase('[PB-067] integridade referencial de responsável e contato', async (client) => {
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
    () => criarTarefa(client, { chaveOrigem: `sem-contato:${sufixo}`, responsavelId: null }),
    '23502',
  );

  const semContato = await criarTarefa(client, {
    chaveOrigem: `contato-nulo:${sufixo}`,
    responsavelId: f.responsavel,
    contatoId: null,
  });
  assert.equal(semContato.contato_id, null);
});

testWithDatabase('[PB-067] consulta por responsável retorna somente suas tarefas', async (client) => {
  const f = await fixtures(client);
  const sufixo = randomUUID();
  const tarefaA = await criarTarefa(client, {
    chaveOrigem: `pos_cadastro:${sufixo}:a`,
    responsavelId: f.responsavel,
  });
  const tarefaB = await criarTarefa(client, {
    chaveOrigem: `pos_cadastro:${sufixo}:b`,
    responsavelId: f.responsavel,
  });
  const tarefaOutro = await criarTarefa(client, {
    chaveOrigem: `pos_cadastro:${sufixo}:outro`,
    responsavelId: f.outroResponsavel,
  });

  const doResponsavel = await client.query(
    `SELECT id FROM tarefas_operacionais WHERE responsavel_id = $1 ORDER BY id`,
    [f.responsavel],
  );
  assert.deepEqual(
    doResponsavel.rows.map((r) => r.id).sort(),
    [tarefaA.id, tarefaB.id].sort(),
  );

  const doOutro = await client.query(
    `SELECT id FROM tarefas_operacionais WHERE responsavel_id = $1`,
    [f.outroResponsavel],
  );
  assert.deepEqual(
    doOutro.rows.map((r) => r.id),
    [tarefaOutro.id],
  );
});

testWithDatabase('[PB-067] consulta de pendências exclui concluídas e ordena por prazo', async (client) => {
  const f = await fixtures(client);
  const sufixo = randomUUID();
  const pendentePrazoMaior = await criarTarefa(client, {
    chaveOrigem: `cobranca:${sufixo}:pendente`,
    responsavelId: f.responsavel,
    prazoEm: '2027-01-20T12:00:00Z',
    status: 'pendente',
  });
  const emAndamentoPrazoMenor = await criarTarefa(client, {
    chaveOrigem: `cobranca:${sufixo}:andamento`,
    responsavelId: f.responsavel,
    prazoEm: '2027-01-10T12:00:00Z',
    status: 'em_andamento',
  });
  const pendenteSemPrazo = await criarTarefa(client, {
    chaveOrigem: `reengajamento:${sufixo}:sem-prazo`,
    responsavelId: f.responsavel,
    prazoEm: null,
    status: 'pendente',
  });
  const concluida = await criarTarefa(client, {
    chaveOrigem: `pos_cadastro:${sufixo}:concluida`,
    responsavelId: f.responsavel,
    prazoEm: '2027-01-01T12:00:00Z',
    status: 'concluida',
    concluidaEm: '2027-01-02T09:00:00Z',
  });

  const pendencias = await client.query(
    `SELECT id FROM tarefas_operacionais
      WHERE responsavel_id = $1 AND status IN ('pendente', 'em_andamento')
      ORDER BY prazo_em ASC NULLS LAST, id`,
    [f.responsavel],
  );
  assert.deepEqual(
    pendencias.rows.map((r) => r.id),
    [emAndamentoPrazoMenor.id, pendentePrazoMaior.id, pendenteSemPrazo.id],
  );
  assert.ok(!pendencias.rows.some((r) => r.id === concluida.id));
});

testWithDatabase('[PB-067] consistência entre status e concluida_em', async (client) => {
  const f = await fixtures(client);
  const sufixo = randomUUID();

  for (const status of ['pendente', 'em_andamento', 'cancelada']) {
    await rejeita(
      client,
      () =>
        criarTarefa(client, {
          chaveOrigem: `${status}:${sufixo}`,
          responsavelId: f.responsavel,
          status,
          concluidaEm: '2027-01-02T09:00:00Z',
        }),
      '23514',
      'tarefas_operacionais_conclusao_consistente',
    );
  }
  await rejeita(
    client,
    () =>
      criarTarefa(client, {
        chaveOrigem: `concluida-sem-data:${sufixo}`,
        responsavelId: f.responsavel,
        status: 'concluida',
        concluidaEm: null,
      }),
    '23514',
    'tarefas_operacionais_conclusao_consistente',
  );

  const concluida = await criarTarefa(client, {
    chaveOrigem: `concluida:${sufixo}`,
    responsavelId: f.responsavel,
    status: 'concluida',
    concluidaEm: '2027-01-02T09:00:00Z',
  });
  assert.equal(concluida.status, 'concluida');
  assert.equal(concluida.concluida_em.toISOString(), '2027-01-02T09:00:00.000Z');
});

testWithDatabase('[PB-067] rejeita tipo e status fora dos domínios', async (client) => {
  const f = await fixtures(client);
  const sufixo = randomUUID();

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
    'tarefas_operacionais_status_valido',
  );
});
