const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { testWithDatabase } = require('./helpers/postgres-test.cjs');

const SENHA_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0';

async function criarUsuario(client, nome = 'Operador Automação') {
  const {
    rows: [usuario],
  } = await client.query(
    `INSERT INTO usuarios (nome, email, senha_hash, perfil)
     VALUES ($1, $2, $3, 'administrador') RETURNING id`,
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
     VALUES ('PF', 'Contato Automação', $1,
       (SELECT id FROM origens WHERE codigo = 'site'), 'inbound',
       (SELECT id FROM etapas_captacao WHERE ordem = 1), $2, CURRENT_TIMESTAMP, $2)
     RETURNING id, email`,
    [`${randomUUID()}@luz.example`, responsavelId],
  );
  return contato;
}

async function criarEvento(client, { tipo = 'contato.cadastrado', contatoId, atorId }) {
  const {
    rows: [evento],
  } = await client.query(
    `INSERT INTO eventos_dominio
       (tipo, agregado_tipo, agregado_id, contato_id, ator_tipo, ator_id, payload, correlacao_id)
     VALUES ($1, 'contato', $2, $2, 'usuario', $3, '{}'::jsonb, $4)
     RETURNING id`,
    [tipo, contatoId, atorId, randomUUID()],
  );
  return evento.id;
}

async function criarRegra(client, dados = {}) {
  const {
    rows: [regra],
  } = await client.query(
    `INSERT INTO regras_automacao
       (nome, tipo_evento, origem_id, classificacao, etapa_captacao_id, atraso_minutos,
        assunto, corpo, status, ativada_em, pausada_em, criado_por_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     RETURNING *`,
    [
      dados.nome ?? 'Boas-vindas',
      dados.tipoEvento ?? 'cadastro',
      dados.origemId ?? null,
      dados.classificacao ?? null,
      dados.etapaCaptacaoId ?? null,
      dados.atrasoMinutos ?? 0,
      dados.assunto ?? 'Bem-vindo(a), {{nome}}!',
      dados.corpo ?? 'Olá, {{nome}}! Obrigado pelo contato.',
      dados.status ?? 'rascunho',
      dados.ativadaEm ?? null,
      dados.pausadaEm ?? null,
      dados.criadoPorId ?? null,
    ],
  );
  return regra;
}

async function criarEnvio(client, { origemTipo = 'automacao', contatoId, emailDestino, eventoDominioId }) {
  const {
    rows: [envio],
  } = await client.query(
    `INSERT INTO envios
       (origem_tipo, canal, contato_id, evento_dominio_id, email_destino, assunto, estado)
     VALUES ($1, 'email', $2, $3, $4, 'Assunto automação', 'pendente')
     RETURNING id`,
    [origemTipo, contatoId, eventoDominioId ?? null, emailDestino],
  );
  return envio.id;
}

async function criarExecucao(client, dados) {
  const {
    rows: [execucao],
  } = await client.query(
    `INSERT INTO automacao_execucoes
       (regra_id, versao_regra, evento_id, contato_id, envio_id, correlacao_id,
        agendado_para, status, motivo_status, executada_em, bloqueada_em,
        cancelada_em, falhou_em, cancelada_por_evento_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     RETURNING *`,
    [
      dados.regraId,
      dados.versaoRegra ?? 1,
      dados.eventoId,
      dados.contatoId,
      dados.envioId ?? null,
      dados.correlacaoId ?? randomUUID(),
      dados.agendadoPara ?? new Date().toISOString(),
      dados.status ?? 'agendada',
      dados.motivoStatus ?? null,
      dados.executadaEm ?? null,
      dados.bloqueadaEm ?? null,
      dados.canceladaEm ?? null,
      dados.falhouEm ?? null,
      dados.canceladaPorEventoId ?? null,
    ],
  );
  return execucao;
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

testWithDatabase('[PB-064] migration de automação de e-mails aplicada com tabelas e índices', async (client) => {
  const migration = await client.query(
    `SELECT 1 FROM _prisma_migrations
      WHERE migration_name = '20261230180000_create_automacao_emails'
        AND finished_at IS NOT NULL AND rolled_back_at IS NULL`,
  );
  assert.equal(migration.rowCount, 1);

  for (const tabela of ['regras_automacao', 'automacao_execucoes', 'automacao_execucao_transicoes']) {
    const res = await client.query(`SELECT to_regclass($1) AS nome`, [`public.${tabela}`]);
    assert.equal(res.rows[0].nome, tabela);
  }
});

testWithDatabase('[PB-064] regras_automacao valida ciclo de vida, campos obrigatórios e classificação fixa da origem', async (client) => {
  const usuarioId = await criarUsuario(client);
  const {
    rows: [site],
  } = await client.query(`SELECT id FROM origens WHERE codigo = 'site'`);

  const rascunho = await criarRegra(client, {
    origemId: site.id,
    classificacao: 'inbound',
    criadoPorId: usuarioId,
  });
  assert.equal(rascunho.status, 'rascunho');
  assert.equal(rascunho.versao, 1);
  assert.equal(rascunho.atraso_minutos, 0);
  assert.equal(rascunho.ativada_em, null);

  // Ativação exige ativada_em (base anti-retroatividade da PB-036)
  await rejeita(
    client,
    () =>
      client.query(`UPDATE regras_automacao SET status = 'ativa', ativada_em = NULL WHERE id = $1`, [
        rascunho.id,
      ]),
    '23514',
    'regras_automacao_status_consistente',
  );

  const {
    rows: [ativa],
  } = await client.query(
    `UPDATE regras_automacao
        SET status = 'ativa', ativada_em = CURRENT_TIMESTAMP, ativada_por_id = $2
      WHERE id = $1 RETURNING *`,
    [rascunho.id, usuarioId],
  );
  assert.equal(ativa.status, 'ativa');
  assert.ok(ativa.ativada_em instanceof Date);

  const {
    rows: [pausada],
  } = await client.query(
    `UPDATE regras_automacao
        SET status = 'pausada', pausada_em = CURRENT_TIMESTAMP
      WHERE id = $1 RETURNING *`,
    [rascunho.id],
  );
  assert.equal(pausada.status, 'pausada');
  assert.ok(pausada.pausada_em instanceof Date);
  assert.ok(pausada.ativada_em instanceof Date);

  // Origem fixa (Site/Instagram) rejeita outbound
  await rejeita(
    client,
    () => criarRegra(client, { origemId: site.id, classificacao: 'outbound' }),
    '23514',
    'regras_automacao_classificacao_origem_compativel',
  );

  // Tipo de evento e atraso fora do domínio
  await rejeita(
    client,
    () => criarRegra(client, { tipoEvento: 'evento_desconhecido' }),
    '23514',
    'regras_automacao_tipo_evento_valido',
  );
  await rejeita(
    client,
    () => criarRegra(client, { atrasoMinutos: -1 }),
    '23514',
    'regras_automacao_atraso_valido',
  );
});

testWithDatabase('[PB-064] unicidade absoluta (regra_id, evento_id, contato_id) impede disparos duplicados', async (client) => {
  const usuarioId = await criarUsuario(client);
  const contato1 = await criarContato(client, usuarioId);
  const contato2 = await criarContato(client, usuarioId);
  const evento1 = await criarEvento(client, { contatoId: contato1.id, atorId: usuarioId });
  const evento2 = await criarEvento(client, { contatoId: contato1.id, atorId: usuarioId });
  const regra1 = await criarRegra(client, { status: 'ativa', ativadaEm: new Date().toISOString() });
  const regra2 = await criarRegra(client, {
    nome: 'Segunda regra',
    status: 'ativa',
    ativadaEm: new Date().toISOString(),
  });

  await criarExecucao(client, { regraId: regra1.id, eventoId: evento1, contatoId: contato1.id });

  // Mesma tripla (regra_id, evento_id, contato_id) -> 23505
  await rejeita(
    client,
    () => criarExecucao(client, { regraId: regra1.id, eventoId: evento1, contatoId: contato1.id }),
    '23505',
    'automacao_execucoes_regra_evento_contato_unico',
  );

  // Qualquer componente distinto da tripla é permitido
  const outraRegra = await criarExecucao(client, {
    regraId: regra2.id,
    eventoId: evento1,
    contatoId: contato1.id,
  });
  const outroEvento = await criarExecucao(client, {
    regraId: regra1.id,
    eventoId: evento2,
    contatoId: contato1.id,
  });
  const outroContato = await criarExecucao(client, {
    regraId: regra1.id,
    eventoId: evento1,
    contatoId: contato2.id,
  });

  assert.ok(outraRegra.id && outroEvento.id && outroContato.id);
});

testWithDatabase('[PB-064] trilha automática de transições e integridade de envio vinculado', async (client) => {
  const usuarioId = await criarUsuario(client);
  const contato = await criarContato(client, usuarioId);
  const outroContato = await criarContato(client, usuarioId);
  const eventoId = await criarEvento(client, { contatoId: contato.id, atorId: usuarioId });
  const regra = await criarRegra(client, { status: 'ativa', ativadaEm: new Date().toISOString() });
  const execucao = await criarExecucao(client, {
    regraId: regra.id,
    eventoId,
    contatoId: contato.id,
  });

  // Transição agendada -> processando
  await client.query(`UPDATE automacao_execucoes SET status = 'processando' WHERE id = $1`, [
    execucao.id,
  ]);

  // Envio com origem_tipo <> 'automacao' é rejeitado
  const envioManual = await criarEnvio(client, {
    origemTipo: 'manual',
    contatoId: contato.id,
    emailDestino: contato.email,
  });
  await rejeita(
    client,
    () =>
      client.query(
        `UPDATE automacao_execucoes
            SET status = 'enviada', envio_id = $2, executada_em = CURRENT_TIMESTAMP
          WHERE id = $1`,
        [execucao.id, envioManual],
      ),
    '23514',
    'automacao_execucoes_envio_compativel',
  );

  // Envio de outro contato é rejeitado
  const envioOutroContato = await criarEnvio(client, {
    origemTipo: 'automacao',
    contatoId: outroContato.id,
    emailDestino: outroContato.email,
  });
  await rejeita(
    client,
    () =>
      client.query(
        `UPDATE automacao_execucoes
            SET status = 'enviada', envio_id = $2, executada_em = CURRENT_TIMESTAMP
          WHERE id = $1`,
        [execucao.id, envioOutroContato],
      ),
    '23514',
    'automacao_execucoes_envio_compativel',
  );

  // Envio válido conclui execução e registra transição processando -> enviada
  const envioValido = await criarEnvio(client, {
    origemTipo: 'automacao',
    contatoId: contato.id,
    emailDestino: contato.email,
    eventoDominioId: eventoId,
  });
  await client.query(
    `UPDATE automacao_execucoes
        SET status = 'enviada', envio_id = $2, executada_em = CURRENT_TIMESTAMP
      WHERE id = $1`,
    [execucao.id, envioValido],
  );

  const { rows: transicoes } = await client.query(
    `SELECT status_anterior, status_novo, evento_gatilho_id
       FROM automacao_execucao_transicoes
      WHERE execucao_id = $1
      ORDER BY criado_em ASC, id ASC`,
    [execucao.id],
  );
  assert.deepEqual(
    transicoes.map((t) => [t.status_anterior, t.status_novo]),
    [
      [null, 'agendada'],
      ['agendada', 'processando'],
      ['processando', 'enviada'],
    ],
  );
  assert.equal(transicoes[0].evento_gatilho_id, eventoId);

  // Reuso do mesmo envio_id em outra execução -> 23505
  const outroEvento = await criarEvento(client, { contatoId: contato.id, atorId: usuarioId });
  await rejeita(
    client,
    () =>
      criarExecucao(client, {
        regraId: regra.id,
        eventoId: outroEvento,
        contatoId: contato.id,
        envioId: envioValido,
        status: 'enviada',
        executadaEm: new Date().toISOString(),
      }),
    '23505',
    'automacao_execucoes_envio_unico',
  );
});

testWithDatabase('[PB-064] cancelamento de pendentes na saída da cadência preserva terminais e registra trilha', async (client) => {
  const usuarioId = await criarUsuario(client);
  const contato = await criarContato(client, usuarioId);
  const eventoCadastro = await criarEvento(client, { contatoId: contato.id, atorId: usuarioId });
  const eventoEtapa = await criarEvento(client, {
    tipo: 'captacao.etapa_alterada',
    contatoId: contato.id,
    atorId: usuarioId,
  });
  const eventoSaidaCadencia = await criarEvento(client, {
    tipo: 'captacao.saida_cadencia',
    contatoId: contato.id,
    atorId: usuarioId,
  });
  const regraA = await criarRegra(client, {
    nome: 'Regra A',
    status: 'ativa',
    ativadaEm: new Date().toISOString(),
  });
  const regraB = await criarRegra(client, {
    nome: 'Regra B',
    tipoEvento: 'entrada_etapa',
    atrasoMinutos: 1440,
    status: 'ativa',
    ativadaEm: new Date().toISOString(),
  });

  // 1 execução já enviada (terminal) e 2 agendadas (pendentes)
  const envioAnterior = await criarEnvio(client, {
    origemTipo: 'automacao',
    contatoId: contato.id,
    emailDestino: contato.email,
    eventoDominioId: eventoCadastro,
  });
  const jaEnviada = await criarExecucao(client, {
    regraId: regraA.id,
    eventoId: eventoCadastro,
    contatoId: contato.id,
    envioId: envioAnterior,
    status: 'enviada',
    executadaEm: new Date().toISOString(),
  });
  const pendente1 = await criarExecucao(client, {
    regraId: regraB.id,
    eventoId: eventoCadastro,
    contatoId: contato.id,
    agendadoPara: new Date(Date.now() + 3_600_000).toISOString(),
  });
  const pendente2 = await criarExecucao(client, {
    regraId: regraB.id,
    eventoId: eventoEtapa,
    contatoId: contato.id,
    agendadoPara: new Date(Date.now() + 7_200_000).toISOString(),
  });

  // Cancelamento em massa filtrado por status = 'agendada' (compatível com trigger 55000)
  const canceladas = await client.query(
    `UPDATE automacao_execucoes
        SET status = 'cancelada',
            cancelada_em = CURRENT_TIMESTAMP,
            motivo_status = 'Contato saiu da cadência principal (PB-015).',
            cancelada_por_evento_id = $2
      WHERE contato_id = $1
        AND status = 'agendada'
      RETURNING id`,
    [contato.id, eventoSaidaCadencia],
  );
  assert.deepEqual(
    canceladas.rows.map((r) => r.id).sort(),
    [pendente1.id, pendente2.id].sort(),
  );

  // Execução anterior permanece enviada
  const {
    rows: [preservada],
  } = await client.query(`SELECT status FROM automacao_execucoes WHERE id = $1`, [jaEnviada.id]);
  assert.equal(preservada.status, 'enviada');

  // Trilha de cancelamento registrada com evento_gatilho_id
  const { rows: trilhaCancelada } = await client.query(
    `SELECT execucao_id, status_anterior, status_novo, motivo, evento_gatilho_id
       FROM automacao_execucao_transicoes
      WHERE execucao_id = ANY($1::uuid[]) AND status_novo = 'cancelada'`,
    [[pendente1.id, pendente2.id]],
  );
  assert.equal(trilhaCancelada.length, 2);
  for (const row of trilhaCancelada) {
    assert.equal(row.status_anterior, 'agendada');
    assert.equal(row.evento_gatilho_id, eventoSaidaCadencia);
    assert.match(row.motivo, /PB-015/);
  }
});

testWithDatabase('[PB-064] estados terminais, identidade, DELETE e trilha append-only protegidos com SQLSTATE 55000', async (client) => {
  const usuarioId = await criarUsuario(client);
  const contato = await criarContato(client, usuarioId);
  const eventoId = await criarEvento(client, { contatoId: contato.id, atorId: usuarioId });
  const regra = await criarRegra(client, { status: 'ativa', ativadaEm: new Date().toISOString() });
  const execucao = await criarExecucao(client, {
    regraId: regra.id,
    eventoId,
    contatoId: contato.id,
  });

  // Consistência de estados exige motivo e timestamp
  await rejeita(
    client,
    () =>
      client.query(
        `UPDATE automacao_execucoes
            SET status = 'cancelada', cancelada_em = CURRENT_TIMESTAMP, motivo_status = NULL
          WHERE id = $1`,
        [execucao.id],
      ),
    '23514',
    'automacao_execucoes_estado_consistente',
  );

  // Identidade imutável mesmo enquanto agendada
  await rejeita(
    client,
    () => client.query(`UPDATE automacao_execucoes SET versao_regra = 2 WHERE id = $1`, [execucao.id]),
    '55000',
  );

  // DELETE físico bloqueado em automacao_execucoes
  await rejeita(
    client,
    () => client.query(`DELETE FROM automacao_execucoes WHERE id = $1`, [execucao.id]),
    '55000',
  );

  // Transita para bloqueada (terminal) e tenta alterar depois -> 55000
  await client.query(
    `UPDATE automacao_execucoes
        SET status = 'bloqueada',
            bloqueada_em = CURRENT_TIMESTAMP,
            motivo_status = 'Contato descadastrado (opt-out).'
      WHERE id = $1`,
    [execucao.id],
  );
  await rejeita(
    client,
    () =>
      client.query(
        `UPDATE automacao_execucoes
            SET status = 'cancelada', cancelada_em = CURRENT_TIMESTAMP, motivo_status = 'Tentativa tardia'
          WHERE id = $1`,
        [execucao.id],
      ),
    '55000',
  );

  // Trilha append-only proíbe UPDATE e DELETE
  const {
    rows: [transicao],
  } = await client.query(
    `SELECT id FROM automacao_execucao_transicoes WHERE execucao_id = $1 LIMIT 1`,
    [execucao.id],
  );
  await rejeita(
    client,
    () =>
      client.query(`UPDATE automacao_execucao_transicoes SET motivo = 'adulterado' WHERE id = $1`, [
        transicao.id,
      ]),
    '55000',
  );
  await rejeita(
    client,
    () => client.query(`DELETE FROM automacao_execucao_transicoes WHERE id = $1`, [transicao.id]),
    '55000',
  );
});
