const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { testWithDatabase } = require('./helpers/postgres-test.cjs');

const SENHA_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0';

async function fixture(client) {
  const { rows: [usuario] } = await client.query(
    `INSERT INTO usuarios (nome, email, senha_hash, perfil)
     VALUES ('Operador PB-059', $1, $2, 'operador_captacao') RETURNING id`,
    [`${randomUUID()}@luz.example`, SENHA_HASH],
  );
  const { rows: [origem] } = await client.query(`SELECT id FROM origens WHERE codigo = 'whatsapp'`);
  const { rows: [contato] } = await client.query(
    `INSERT INTO contatos (tipo_pessoa, nome, email, origem_id, classificacao,
       etapa_captacao_id, responsavel_id, data_cadastro, criado_por)
     VALUES ('PF', 'Contato PB-059', $1, $2, 'outbound',
       (SELECT id FROM etapas_captacao WHERE ordem = 1), $3, CURRENT_TIMESTAMP, $3)
     RETURNING id`,
    [`${randomUUID()}@luz.example`, origem.id, usuario.id],
  );
  const { rows: [hoje] } = await client.query(
    `SELECT ((CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo')::date)::text AS hoje`,
  );
  const id = (sql) => client.query(sql).then(({ rows }) => rows[0].id);
  return {
    contato: contato.id,
    usuario: usuario.id,
    hoje: hoje.hoje,
    etapaCaptacao1: await id(`SELECT id FROM etapas_captacao WHERE ordem = 1`),
    etapaCaptacao2: await id(`SELECT id FROM etapas_captacao WHERE ordem = 2`),
    motivoSemRetorno: await id(`SELECT id FROM motivos_perda WHERE codigo = 'sem_retorno'`),
    motivoOutros: await id(`SELECT id FROM motivos_perda WHERE codigo = 'outros'`),
    perdaRegistrada: await id(`SELECT id FROM etapas_perda WHERE codigo = 'perda_registrada'`),
    retomadaAgendada: await id(`SELECT id FROM etapas_perda WHERE codigo = 'retomada_agendada'`),
  };
}

function episodio(f, overrides = {}) {
  return {
    contato_id: f.contato,
    motivo_perda_id: f.motivoSemRetorno,
    etapa_perda_id: f.perdaRegistrada,
    etapa_captacao_saida_id: f.etapaCaptacao1,
    usuario_registro_id: f.usuario,
    data_saida: f.hoje,
    ...overrides,
  };
}

async function inserir(client, tabela, dados) {
  const colunas = Object.keys(dados);
  const { rows } = await client.query(
    `INSERT INTO ${tabela} (${colunas.join(', ')})
     VALUES (${colunas.map((_, i) => '$' + (i + 1)).join(', ')}) RETURNING *`,
    Object.values(dados),
  );
  return rows[0];
}

async function rejeita(client, operacao, codigo, constraint) {
  await client.query('SAVEPOINT pb059');
  try {
    await assert.rejects(operacao, (error) => {
      assert.equal(error.code, codigo);
      if (constraint) assert.equal(error.constraint, constraint);
      return true;
    });
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT pb059');
    await client.query('RELEASE SAVEPOINT pb059');
  }
}

testWithDatabase('[PB-059] migration de captação e perdas está aplicada', async (client) => {
  const { rowCount } = await client.query(
    `SELECT 1 FROM _prisma_migrations
     WHERE migration_name = '20261128100000_create_captacao_perdas'
       AND finished_at IS NOT NULL AND rolled_back_at IS NULL`,
  );
  assert.equal(rowCount, 1);
});

testWithDatabase('[PB-059] no máximo um episódio aberto por contato', async (client) => {
  const f = await fixture(client);
  const primeiro = await inserir(client, 'episodios_perda', episodio(f));
  await rejeita(
    client,
    () => inserir(client, 'episodios_perda', episodio(f)),
    '23505',
    'episodios_perda_um_aberto_por_contato',
  );

  // Outro contato pode ter episódio aberto simultaneamente.
  const outro = await client.query(
    `INSERT INTO contatos (tipo_pessoa, nome, email, origem_id, classificacao,
       etapa_captacao_id, responsavel_id, data_cadastro, criado_por)
     SELECT 'PF', 'Outro', $1, id, 'outbound',
       (SELECT id FROM etapas_captacao WHERE ordem = 1), $2, CURRENT_TIMESTAMP, $2
     FROM origens WHERE codigo = 'whatsapp' RETURNING id`,
    [`${randomUUID()}@luz.example`, f.usuario],
  );
  await inserir(client, 'episodios_perda', episodio(f, { contato_id: outro.rows[0].id }));

  // Após encerrar o primeiro, um novo episódio aberto é permitido.
  await client.query(
    'UPDATE episodios_perda SET encerrado_em = CURRENT_TIMESTAMP WHERE id = $1',
    [primeiro.id],
  );
  await inserir(client, 'episodios_perda', episodio(f));
});

testWithDatabase('[PB-059] observação obrigatória quando o motivo exige', async (client) => {
  const f = await fixture(client);
  await rejeita(
    client,
    () => inserir(client, 'episodios_perda', episodio(f, { motivo_perda_id: f.motivoOutros })),
    '23514',
    'episodios_perda_observacao_obrigatoria',
  );
  await inserir(
    client,
    'episodios_perda',
    episodio(f, { motivo_perda_id: f.motivoOutros, observacao: 'Pediu para ligar depois.' }),
  );
});

testWithDatabase('[PB-059] etapa de retomada agendada exige data de retomada', async (client) => {
  const f = await fixture(client);
  await rejeita(
    client,
    () => inserir(client, 'episodios_perda', episodio(f, { etapa_perda_id: f.retomadaAgendada })),
    '23514',
    'episodios_perda_agendamento_obrigatorio',
  );
  await inserir(
    client,
    'episodios_perda',
    episodio(f, { etapa_perda_id: f.retomadaAgendada, data_retomada: f.hoje }),
  );
});

testWithDatabase('[PB-059] datas: retomada não antecede a saída e saída não é futura', async (client) => {
  const f = await fixture(client);
  await rejeita(
    client,
    () => inserir(client, 'episodios_perda', episodio(f, {
      etapa_perda_id: f.retomadaAgendada,
      data_retomada: '2000-01-01',
    })),
    '23514',
    'episodios_perda_retomada_valida',
  );
  await rejeita(
    client,
    () => inserir(client, 'episodios_perda', episodio(f, {
      data_saida: '2999-01-01',
    })),
    '23514',
    'episodios_perda_data_saida_nao_futura',
  );
  await rejeita(
    client,
    () => inserir(client, 'episodios_perda', episodio(f, {
      encerrado_em: new Date().toISOString(),
    })),
    '23514',
    'episodios_perda_nasce_aberto',
  );
});

testWithDatabase('[PB-059] identidade do episódio é imutável e o encerrado é final', async (client) => {
  const f = await fixture(client);
  const ep = await inserir(client, 'episodios_perda', episodio(f));

  // Campo editável enquanto aberto.
  await client.query(`UPDATE episodios_perda SET observacao = 'Nova nota' WHERE id = $1`, [ep.id]);

  await rejeita(
    client,
    () => client.query(
      'UPDATE episodios_perda SET data_saida = data_saida - 1 WHERE id = $1',
      [ep.id],
    ),
    '55000',
  );

  await client.query(
    'UPDATE episodios_perda SET encerrado_em = CURRENT_TIMESTAMP WHERE id = $1',
    [ep.id],
  );
  await rejeita(
    client,
    () => client.query(`UPDATE episodios_perda SET observacao = 'Depois' WHERE id = $1`, [ep.id]),
    '55000',
  );
});

testWithDatabase('[PB-059] episódios de perda não são apagados nem truncados', async (client) => {
  const f = await fixture(client);
  const ep = await inserir(client, 'episodios_perda', episodio(f));
  await rejeita(client, () => client.query('DELETE FROM episodios_perda WHERE id = $1', [ep.id]), '55000');
  await rejeita(client, () => client.query('TRUNCATE episodios_perda'), '55000');
});

testWithDatabase('[PB-059] histórico de etapas: primeiro registro sem anterior e mudança real', async (client) => {
  const f = await fixture(client);
  const primeiro = await inserir(client, 'contatos_etapas', {
    contato_id: f.contato,
    etapa_id: f.etapaCaptacao1,
    usuario_id: f.usuario,
  });
  assert.equal(primeiro.etapa_anterior_id, null);

  await inserir(client, 'contatos_etapas', {
    contato_id: f.contato,
    etapa_anterior_id: f.etapaCaptacao1,
    etapa_id: f.etapaCaptacao2,
    usuario_id: f.usuario,
    anotacoes: 'Demonstrou interesse.',
  });

  await rejeita(
    client,
    () => inserir(client, 'contatos_etapas', {
      contato_id: f.contato,
      etapa_anterior_id: f.etapaCaptacao2,
      etapa_id: f.etapaCaptacao2,
      usuario_id: f.usuario,
    }),
    '23514',
    'contatos_etapas_etapa_muda',
  );
});

testWithDatabase('[PB-059] histórico de etapas é imutável', async (client) => {
  const f = await fixture(client);
  const registro = await inserir(client, 'contatos_etapas', {
    contato_id: f.contato,
    etapa_id: f.etapaCaptacao1,
    usuario_id: f.usuario,
  });
  await rejeita(client, () => client.query('UPDATE contatos_etapas SET anotacoes = $2 WHERE id = $1', [registro.id, 'x']), '55000');
  await rejeita(client, () => client.query('DELETE FROM contatos_etapas WHERE id = $1', [registro.id]), '55000');
  await rejeita(client, () => client.query('TRUNCATE contatos_etapas'), '55000');
});

testWithDatabase('[PB-059] chaves estrangeiras impedem referências inexistentes', async (client) => {
  const f = await fixture(client);
  for (const [tabela, sobrescrita] of [
    ['episodios_perda', { contato_id: randomUUID() }],
    ['episodios_perda', { motivo_perda_id: randomUUID() }],
    ['episodios_perda', { etapa_perda_id: randomUUID() }],
    ['episodios_perda', { etapa_captacao_saida_id: randomUUID() }],
    ['contatos_etapas', { contato_id: randomUUID(), etapa_id: f.etapaCaptacao1, usuario_id: f.usuario }],
    ['contatos_etapas', { contato_id: f.contato, etapa_id: randomUUID(), usuario_id: f.usuario }],
  ]) {
    const dados = tabela === 'episodios_perda'
      ? episodio(f, sobrescrita)
      : { contato_id: f.contato, etapa_id: f.etapaCaptacao1, usuario_id: f.usuario, ...sobrescrita };
    await rejeita(client, () => inserir(client, tabela, dados), '23503');
  }
});

testWithDatabase('[PB-059] índices relacionais e o índice parcial existem', async (client) => {
  const { rows } = await client.query(
    `SELECT indexname, indexdef FROM pg_indexes
     WHERE tablename IN ('episodios_perda', 'contatos_etapas')`,
  );
  const indices = Object.fromEntries(rows.map((r) => [r.indexname, r.indexdef]));
  assert.match(indices.episodios_perda_um_aberto_por_contato, /UNIQUE INDEX .*\(contato_id\) WHERE \(encerrado_em IS NULL\)/);
  for (const nome of [
    'episodios_perda_contato_criado_em_idx',
    'episodios_perda_motivo_idx',
    'episodios_perda_etapa_perda_idx',
    'episodios_perda_etapa_captacao_saida_idx',
    'episodios_perda_usuario_registro_idx',
    'contatos_etapas_contato_movimentacao_idx',
    'contatos_etapas_etapa_idx',
    'contatos_etapas_etapa_anterior_idx',
    'contatos_etapas_usuario_idx',
  ]) {
    assert.ok(indices[nome], `índice ausente: ${nome}`);
  }
});