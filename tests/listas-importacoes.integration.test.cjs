const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { testWithDatabase } = require('./helpers/postgres-test.cjs');

const SENHA_HASH = '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0';

async function fixture(client) {
  const {
    rows: [usuario],
  } = await client.query(
    `INSERT INTO usuarios(nome, email, senha_hash, perfil)
     VALUES ('Operador de listas', $1, $2, 'operador_captacao') RETURNING id`,
    [`${randomUUID()}@luz.example`, SENHA_HASH],
  );
  const contato = async () => {
    const {
      rows: [row],
    } = await client.query(
      `INSERT INTO contatos
        (tipo_pessoa, nome, email, origem_id, classificacao, etapa_captacao_id,
         responsavel_id, data_cadastro, criado_por)
       VALUES ('PF', 'Contato da lista', $1,
         (SELECT id FROM origens WHERE codigo = 'site'), 'inbound',
         (SELECT id FROM etapas_captacao WHERE ordem = 1), $2, CURRENT_TIMESTAMP, $2)
       RETURNING id`,
      [`${randomUUID()}@luz.example`, usuario.id],
    );
    return row.id;
  };
  const {
    rows: [arquivo],
  } = await client.query(
    `INSERT INTO arquivos_anexos (nome_original, mime_type, tamanho_bytes, caminho, hash_sha256, categoria, criado_por)
     VALUES ('contatos.csv', 'text/csv', 120, $1, $2, 'importacao_contatos', $3) RETURNING id`,
    [`importacoes/${randomUUID()}.csv`, createHash('sha256').update(randomUUID()).digest('hex'), usuario.id],
  );
  return { usuario: usuario.id, contato, arquivo: arquivo.id };
}

async function criarLista(client, f, nome = `Lista ${randomUUID().slice(0, 8)}`, extra = {}) {
  const {
    rows: [lista],
  } = await client.query(
    `INSERT INTO listas_contatos (nome, categoria, descricao, criado_por_id)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [nome, extra.categoria ?? 'Eventos', extra.descricao ?? null, f.usuario],
  );
  return lista;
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

testWithDatabase('[PB-062] migration cria listas ativas e impede nome ativo repetido', async (client) => {
  const migration = await client.query(
    `SELECT 1 FROM _prisma_migrations
     WHERE migration_name = '20261216120000_create_listas_importacoes'
       AND finished_at IS NOT NULL AND rolled_back_at IS NULL`,
  );
  assert.equal(migration.rowCount, 1);

  const f = await fixture(client);
  const nome = `Bazar ${randomUUID().slice(0, 6)}`;
  const lista = await criarLista(client, f, nome);
  assert.equal(lista.situacao, 'ativa');
  assert.equal(lista.arquivada_em, null);

  await rejeita(
    client,
    () => criarLista(client, f, `  ${nome.toUpperCase()} `),
    '23505',
    'listas_contatos_nome_ativo_unico',
  );
  await rejeita(client, () => criarLista(client, f, '   '), '23514', 'listas_contatos_nome_nao_vazio');
  await rejeita(
    client,
    () => criarLista(client, f, undefined, { categoria: ' ' }),
    '23514',
    'listas_contatos_categoria_nao_vazia',
  );

  // Arquivar libera o nome para uma nova lista ativa.
  await client.query(
    `UPDATE listas_contatos SET situacao = 'arquivada', arquivada_em = CURRENT_TIMESTAMP, arquivada_por_id = $2 WHERE id = $1`,
    [lista.id, f.usuario],
  );
  const nova = await criarLista(client, f, nome);
  assert.notEqual(nova.id, lista.id);
});

testWithDatabase('[PB-062] listas não são apagadas e o arquivamento é consistente', async (client) => {
  const f = await fixture(client);
  const lista = await criarLista(client, f);

  await rejeita(client, () => client.query('DELETE FROM listas_contatos WHERE id = $1', [lista.id]), '55000');
  await rejeita(client, () => client.query('TRUNCATE listas_contatos CASCADE'), '55000');
  await rejeita(
    client,
    () => client.query(`UPDATE listas_contatos SET situacao = 'arquivada' WHERE id = $1`, [lista.id]),
    '23514',
    'listas_contatos_arquivamento_consistente',
  );
  await rejeita(
    client,
    () => client.query(`UPDATE listas_contatos SET arquivada_em = CURRENT_TIMESTAMP WHERE id = $1`, [lista.id]),
    '23514',
    'listas_contatos_arquivamento_consistente',
  );
  await rejeita(
    client,
    () => client.query(`UPDATE listas_contatos SET situacao = 'excluida' WHERE id = $1`, [lista.id]),
    '23514',
  );
  await rejeita(
    client,
    () => client.query(`UPDATE listas_contatos SET criado_por_id = gen_random_uuid() WHERE id = $1`, [lista.id]),
    '23503',
    'listas_contatos_criado_por_id_fkey',
  );

  const antes = lista.atualizado_em;
  const {
    rows: [arquivada],
  } = await client.query(
    `UPDATE listas_contatos SET situacao = 'arquivada', arquivada_em = CURRENT_TIMESTAMP + interval '1 second', arquivada_por_id = $2
     WHERE id = $1 RETURNING *`,
    [lista.id, f.usuario],
  );
  assert.equal(arquivada.situacao, 'arquivada');
  assert.ok(arquivada.atualizado_em >= antes);

  // Reativar volta ao estado consistente.
  const {
    rows: [reativada],
  } = await client.query(
    `UPDATE listas_contatos SET situacao = 'ativa', arquivada_em = NULL, arquivada_por_id = NULL WHERE id = $1 RETURNING situacao`,
    [lista.id],
  );
  assert.equal(reativada.situacao, 'ativa');
});

testWithDatabase('[PB-062] um único vínculo vigente por lista e contato', async (client) => {
  const f = await fixture(client);
  const lista = await criarLista(client, f);
  const outraLista = await criarLista(client, f);
  const contato = await f.contato();
  const vincular = (listaId = lista.id, contatoId = contato) =>
    client.query(
      `INSERT INTO listas_contatos_vinculos (lista_id, contato_id, adicionado_por_id) VALUES ($1, $2, $3) RETURNING *`,
      [listaId, contatoId, f.usuario],
    );

  const {
    rows: [vinculo],
  } = await vincular();
  await rejeita(client, () => vincular(), '23505', 'listas_contatos_vinculos_vigente_unico');
  await vincular(outraLista.id); // mesmo contato em outra lista é permitido

  // ON CONFLICT DO NOTHING (skipDuplicates) respeita o índice parcial.
  const ignorado = await client.query(
    `INSERT INTO listas_contatos_vinculos (lista_id, contato_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [lista.id, contato],
  );
  assert.equal(ignorado.rowCount, 0);

  // Encerrar o vínculo preserva a linha e permite um novo vínculo vigente.
  await client.query(
    `UPDATE listas_contatos_vinculos SET removido_em = CURRENT_TIMESTAMP, removido_por_id = $2 WHERE id = $1`,
    [vinculo.id, f.usuario],
  );
  await vincular();
  const historico = await client.query(
    `SELECT removido_em IS NULL AS vigente FROM listas_contatos_vinculos
     WHERE lista_id = $1 AND contato_id = $2 ORDER BY criado_em, removido_em NULLS LAST`,
    [lista.id, contato],
  );
  assert.deepEqual(
    historico.rows.map((r) => r.vigente),
    [false, true],
  );
});

testWithDatabase('[PB-062] vínculos não são apagados nem reabertos e respeitam as FKs', async (client) => {
  const f = await fixture(client);
  const lista = await criarLista(client, f);
  const outra = await criarLista(client, f);
  const contato = await f.contato();
  const {
    rows: [vinculo],
  } = await client.query(
    `INSERT INTO listas_contatos_vinculos (lista_id, contato_id, adicionado_por_id) VALUES ($1, $2, $3) RETURNING id`,
    [lista.id, contato, f.usuario],
  );

  await rejeita(
    client,
    () => client.query('DELETE FROM listas_contatos_vinculos WHERE id = $1', [vinculo.id]),
    '55000',
  );
  await rejeita(client, () => client.query('TRUNCATE listas_contatos_vinculos'), '55000');
  await rejeita(
    client,
    () => client.query('UPDATE listas_contatos_vinculos SET lista_id = $2 WHERE id = $1', [vinculo.id, outra.id]),
    '55000',
  );
  await rejeita(
    client,
    () =>
      client.query('UPDATE listas_contatos_vinculos SET removido_por_id = $2 WHERE id = $1', [vinculo.id, f.usuario]),
    '23514',
    'listas_contatos_vinculos_remocao_consistente',
  );
  await rejeita(
    client,
    () =>
      client.query(`UPDATE listas_contatos_vinculos SET removido_em = criado_em - interval '1 day' WHERE id = $1`, [
        vinculo.id,
      ]),
    '23514',
    'listas_contatos_vinculos_remocao_consistente',
  );

  await client.query(
    'UPDATE listas_contatos_vinculos SET removido_em = CURRENT_TIMESTAMP, removido_por_id = $2 WHERE id = $1',
    [vinculo.id, f.usuario],
  );
  await rejeita(
    client,
    () =>
      client.query('UPDATE listas_contatos_vinculos SET removido_em = NULL, removido_por_id = NULL WHERE id = $1', [
        vinculo.id,
      ]),
    '55000',
  );

  for (const [sql, params, constraint] of [
    [
      'INSERT INTO listas_contatos_vinculos (lista_id, contato_id) VALUES ($1, $2)',
      [randomUUID(), contato],
      'listas_contatos_vinculos_lista_id_fkey',
    ],
    [
      'INSERT INTO listas_contatos_vinculos (lista_id, contato_id) VALUES ($1, $2)',
      [lista.id, randomUUID()],
      'listas_contatos_vinculos_contato_id_fkey',
    ],
  ]) {
    await rejeita(client, () => client.query(sql, params), '23503', constraint);
  }

  // O contato não pode ser apagado enquanto houver vínculo (histórico preservado).
  await rejeita(client, () => client.query('DELETE FROM contatos WHERE id = $1', [contato]), undefined);
});

testWithDatabase('[PB-062] lote de importação mantém contadores coerentes e é preservado', async (client) => {
  const f = await fixture(client);
  const lista = await criarLista(client, f);
  const inserir = (extra = {}) =>
    client.query(
      `INSERT INTO importacoes_contatos (lista_id, arquivo_id, criado_por, chave_idempotencia, total_linhas)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [extra.lista ?? lista.id, f.arquivo, f.usuario, extra.chave ?? null, extra.total ?? 3],
    );

  const {
    rows: [lote],
  } = await inserir({ chave: 'chave-1' });
  assert.equal(lote.status, 'pendente');
  assert.equal(lote.processados, 0);

  await rejeita(client, () => inserir({ chave: 'chave-1' }), '23505', 'importacoes_contatos_chave_idempotencia_unica');
  await inserir(); // chave nula não colide
  await rejeita(client, () => inserir({ lista: randomUUID() }), '23503', 'importacoes_contatos_lista_id_fkey');

  for (const [set, constraint] of [
    [`status = 'cancelada'`, 'importacoes_contatos_status_valido'],
    [`importados = 1`, 'importacoes_contatos_classificados_igual_processados'],
    [`processados = 4, importados = 4`, 'importacoes_contatos_processados_ate_total'],
    [`duplicados = -1, processados = -1`, 'importacoes_contatos_contadores_nao_negativos'],
    [`status = 'concluida'`, 'importacoes_contatos_conclusao_consistente'],
    [`concluido_em = CURRENT_TIMESTAMP`, 'importacoes_contatos_conclusao_consistente'],
  ]) {
    await rejeita(
      client,
      () => client.query(`UPDATE importacoes_contatos SET ${set} WHERE id = $1`, [lote.id]),
      '23514',
      constraint,
    );
  }

  const {
    rows: [concluido],
  } = await client.query(
    `UPDATE importacoes_contatos
     SET status = 'concluida', processados = 3, importados = 1, duplicados = 1, invalidos = 1,
         iniciado_em = CURRENT_TIMESTAMP, concluido_em = CURRENT_TIMESTAMP
     WHERE id = $1 RETURNING *`,
    [lote.id],
  );
  assert.equal(concluido.status, 'concluida');

  await rejeita(client, () => client.query('DELETE FROM importacoes_contatos WHERE id = $1', [lote.id]), '55000');
  await rejeita(client, () => client.query('TRUNCATE importacoes_contatos CASCADE'), '55000');
});

testWithDatabase('[PB-062] log linha a linha classifica válidos, duplicados e inválidos', async (client) => {
  const f = await fixture(client);
  const {
    rows: [lote],
  } = await client.query(`INSERT INTO importacoes_contatos (arquivo_id, criado_por) VALUES ($1, $2) RETURNING id`, [
    f.arquivo,
    f.usuario,
  ]);
  const contato = await f.contato();
  const linha = (numero, status, extra = {}) =>
    client.query(
      `INSERT INTO importacao_linhas (importacao_id, numero_linha, status, contato_id, dados_linha, motivo)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [
        extra.importacao ?? lote.id,
        numero,
        status,
        extra.contato ?? null,
        extra.dados === undefined ? JSON.stringify({ nome: 'Ana', email: 'ana@luz.example' }) : extra.dados,
        extra.motivo ?? null,
      ],
    );

  await linha(2, 'importado', { contato });
  await linha(3, 'duplicado', { contato, motivo: 'E-mail já cadastrado' });
  await linha(4, 'invalido', { motivo: 'E-mail inválido' });
  const resumo = await client.query(
    `SELECT status, count(*)::int AS total FROM importacao_linhas WHERE importacao_id = $1 GROUP BY status ORDER BY status`,
    [lote.id],
  );
  assert.deepEqual(resumo.rows, [
    { status: 'duplicado', total: 1 },
    { status: 'importado', total: 1 },
    { status: 'invalido', total: 1 },
  ]);

  for (const [args, codigo, constraint] of [
    [[2, 'importado', { contato }], '23505', 'importacao_linhas_importacao_numero_unico'],
    [[0, 'importado', { contato }], '23514', 'importacao_linhas_numero_positivo'],
    [[5, 'ignorado', { motivo: 'x' }], '23514', 'importacao_linhas_status_valido'],
    [[6, 'importado'], '23514', 'importacao_linhas_importado_com_contato'],
    [[7, 'invalido', { motivo: '  ' }], '23514', 'importacao_linhas_motivo_obrigatorio'],
    [[8, 'duplicado'], '23514', 'importacao_linhas_motivo_obrigatorio'],
    [[9, 'invalido', { motivo: 'x', dados: JSON.stringify(['a']) }], '23514', 'importacao_linhas_dados_objeto'],
    [[10, 'importado', { contato: randomUUID() }], '23503', 'importacao_linhas_contato_id_fkey'],
    [[11, 'invalido', { motivo: 'x', importacao: randomUUID() }], '23503', 'importacao_linhas_importacao_id_fkey'],
  ]) {
    await rejeita(client, () => linha(...args), codigo, constraint);
  }

  await rejeita(
    client,
    () => client.query(`UPDATE importacao_linhas SET motivo = 'outro' WHERE importacao_id = $1`, [lote.id]),
    '55000',
  );
  await rejeita(
    client,
    () => client.query('DELETE FROM importacao_linhas WHERE importacao_id = $1', [lote.id]),
    '55000',
  );
  await rejeita(client, () => client.query('TRUNCATE importacao_linhas'), '55000');
});
