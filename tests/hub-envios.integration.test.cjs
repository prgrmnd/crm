const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { testWithDatabase } = require('./helpers/postgres-test.cjs');

const SENHA_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0';
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

async function fixture(client) {
  const {
    rows: [usuario],
  } = await client.query(
    `INSERT INTO usuarios (nome, email, senha_hash, perfil)
     VALUES ('Operador Hub Envios', $1, $2, 'operador_captacao')
     RETURNING id`,
    [`${randomUUID()}@luz.example`, SENHA_HASH],
  );

  const {
    rows: [instituicao],
  } = await client.query(
    `INSERT INTO instituicoes (nome, cidade, uf)
     VALUES ('Associação Luz da Esperança', 'Teresina', 'PI')
     ON CONFLICT DO NOTHING
     RETURNING id`,
  );
  const instituicaoId =
    instituicao?.id ||
    (await client.query(`SELECT id FROM instituicoes LIMIT 1`)).rows[0].id;

  const {
    rows: [contato],
  } = await client.query(
    `INSERT INTO contatos
       (tipo_pessoa, nome, email, origem_id, classificacao, etapa_captacao_id,
        responsavel_id, data_cadastro, criado_por)
     VALUES ('PF', 'Maria Destinatária', $1,
       (SELECT id FROM origens WHERE codigo = 'site'), 'inbound',
       (SELECT id FROM etapas_captacao WHERE ordem = 1), $2, CURRENT_TIMESTAMP, $2)
     RETURNING id, nome, email`,
    [`${randomUUID()}@luz.example`, usuario.id],
  );

  const {
    rows: [campanha],
  } = await client.query(
    `INSERT INTO campanhas (criada_por, tipo, assunto, corpo, status)
     VALUES ($1, 'recorrente', 'Boletim de Prestação de Contas', 'Conteúdo oficial', 'ativa')
     RETURNING id`,
    [usuario.id],
  );

  const {
    rows: [versao],
  } = await client.query(
    `INSERT INTO campanha_versoes
       (campanha_id, numero_versao, assunto, corpo, status, hash_conteudo, criada_por)
     VALUES ($1, 1, 'Boletim v1', 'Conteúdo v1', 'rascunho', $2, $3)
     RETURNING id`,
    [campanha.id, sha256('boletim-v1'), usuario.id],
  );

  const {
    rows: [campanhaDestinatario],
  } = await client.query(
    `INSERT INTO campanha_destinatarios
       (campanha_id, versao_id, contato_id, email_snapshot, nome_snapshot)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [campanha.id, versao.id, contato.id, contato.email, contato.nome],
  );

  await client.query(
    `UPDATE campanha_versoes
     SET status = 'ativa', congelada_em = CURRENT_TIMESTAMP, congelada_por = $2,
         hash_destinatarios = $3, total_destinatarios = 1
     WHERE id = $1`,
    [versao.id, usuario.id, sha256('dest-1')],
  );

  const {
    rows: [agenda],
  } = await client.query(
    `INSERT INTO campanha_agendas
       (campanha_id, versao_id, tipo_agenda, fuso_horario, frequencia, dia_semana,
        horario_local, status, proxima_execucao_em, criada_por)
     VALUES ($1, $2, 'recorrente', 'America/Sao_Paulo', 'semanal', 3,
             '09:00', 'ativa', '2026-12-23T12:00:00Z', $3)
     RETURNING id`,
    [campanha.id, versao.id, usuario.id],
  );

  const {
    rows: [ocorrencia],
  } = await client.query(
    `INSERT INTO campanha_ocorrencias
       (agenda_id, campanha_id, versao_id, competencia_local, agendada_para, status)
     VALUES ($1, $2, $3, '2026-12-23 09:00', '2026-12-23T12:00:00Z', 'agendada')
     RETURNING id`,
    [agenda.id, campanha.id, versao.id],
  );

  const {
    rows: [plano],
  } = await client.query(
    `INSERT INTO planos_adesao (contato_id, modalidade, valor_pactuado, data_adesao)
     VALUES ($1, 'Pontual', 120.00, CURRENT_TIMESTAMP)
     RETURNING id`,
    [contato.id],
  );

  const {
    rows: [recebimento],
  } = await client.query(
    `INSERT INTO recebimentos
       (contato_id, plano_adesao_id, valor_recebido, data_pagamento, forma_pagamento, referencia_pix, registrado_por)
     VALUES ($1, $2, 120.00, CURRENT_DATE, 'pix', $3, $4)
     RETURNING id`,
    [contato.id, plano.id, `pix-${randomUUID()}`, usuario.id],
  );

  const {
    rows: [recibo],
  } = await client.query(
    `INSERT INTO recibos (recebimento_id, instituicao_id, snapshot_dados, emitido_por)
     VALUES ($1, $2, '{"valor": 120.0}'::jsonb, $3)
     RETURNING id`,
    [recebimento.id, instituicaoId, usuario.id],
  );

  return {
    usuario: usuario.id,
    contato,
    campanha: campanha.id,
    versao: versao.id,
    campanhaDestinatario: campanhaDestinatario.id,
    ocorrencia: ocorrencia.id,
    recibo: recibo.id,
  };
}

async function rejeita(client, operacao, codigo, constraint) {
  await client.query('SAVEPOINT invalido_hub_envios');
  try {
    await assert.rejects(operacao, (error) => {
      if (codigo) assert.equal(error.code, codigo, error.message);
      if (constraint) assert.equal(error.constraint, constraint, error.message);
      return true;
    });
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT invalido_hub_envios');
    await client.query('RELEASE SAVEPOINT invalido_hub_envios');
  }
}

testWithDatabase('[PB-065] migration registrada e envios unificados validam origem e coerência', async (client) => {
  const migration = await client.query(
    `SELECT 1 FROM _prisma_migrations
     WHERE migration_name = '20261216190000_create_hub_envios'
       AND finished_at IS NOT NULL AND rolled_back_at IS NULL`,
  );
  assert.equal(migration.rowCount, 1);

  const f = await fixture(client);

  // Envio de campanha normaliza e-mail e vincula campanha/versão/ocorrência/destinatário
  const {
    rows: [envioCampanha],
  } = await client.query(
    `INSERT INTO envios
       (origem_tipo, contato_id, campanha_id, versao_id, ocorrencia_id, campanha_destinatario_id,
        solicitado_por, email_destino, nome_destino, assunto, hash_conteudo, chave_idempotencia)
     VALUES ('campanha', $1, $2, $3, $4, $5, $6, $7, $8, 'Boletim Mensal', $9, $10)
     RETURNING *`,
    [
      f.contato.id,
      f.campanha,
      f.versao,
      f.ocorrencia,
      f.campanhaDestinatario,
      f.usuario,
      `  ${f.contato.email.toUpperCase()}  `,
      f.contato.nome,
      sha256('conteudo-boletim'),
      `campanha:${f.ocorrencia}:${f.contato.id}`,
    ],
  );
  assert.equal(envioCampanha.email_destino, f.contato.email);
  assert.equal(envioCampanha.estado, 'pendente');
  assert.equal(envioCampanha.total_tentativas, 0);

  // Envio de recibo e envio transacional sem campanha
  const {
    rows: [envioRecibo],
  } = await client.query(
    `INSERT INTO envios
       (origem_tipo, contato_id, recibo_id, solicitado_por, email_destino, assunto)
     VALUES ('recibo', $1, $2, $3, $4, 'Seu recibo de doação')
     RETURNING *`,
    [f.contato.id, f.recibo, f.usuario, f.contato.email],
  );
  assert.equal(envioRecibo.origem_tipo, 'recibo');
  assert.equal(envioRecibo.recibo_id, f.recibo);

  // Rejeita campanha sem campanha_id ou recibo sem recibo_id
  await rejeita(
    client,
    () =>
      client.query(
        `INSERT INTO envios (origem_tipo, email_destino, assunto)
         VALUES ('campanha', 'a@luz.example', 'Assunto')`,
      ),
    '23514',
    'envios_origem_consistente',
  );
  await rejeita(
    client,
    () =>
      client.query(
        `INSERT INTO envios (origem_tipo, email_destino, assunto)
         VALUES ('recibo', 'a@luz.example', 'Recibo')`,
      ),
    '23514',
    'envios_origem_consistente',
  );

  // Rejeita versão de outra campanha no mesmo envio
  const {
    rows: [outraCampanha],
  } = await client.query(
    `INSERT INTO campanhas (criada_por, tipo, assunto, corpo, status)
     VALUES ($1, 'unica', 'Outra', 'Corpo', 'rascunho')
     RETURNING id`,
    [f.usuario],
  );
  await rejeita(
    client,
    () =>
      client.query(
        `INSERT INTO envios
           (origem_tipo, campanha_id, versao_id, email_destino, assunto)
         VALUES ('campanha', $1, $2, $3, 'Incompatível')`,
        [outraCampanha.id, f.versao, f.contato.email],
      ),
    '23514',
    'envios_versao_campanha_compativel',
  );
});

testWithDatabase('[PB-065] máquina de estados de envios valida transições aceito, entregue, bloqueado e falha', async (client) => {
  const f = await fixture(client);

  const criarEnvio = async (sufixo) => {
    const {
      rows: [row],
    } = await client.query(
      `INSERT INTO envios (origem_tipo, contato_id, email_destino, assunto, chave_idempotencia)
       VALUES ('transacional', $1, $2, 'Mensagem CRM', $3)
       RETURNING *`,
      [f.contato.id, f.contato.email, `transacional:${sufixo}:${randomUUID()}`],
    );
    return row;
  };

  // Fluxo 1: pendente -> aceito -> entregue
  const e1 = await criarEnvio('entregue');
  // Proibido pular direto de pendente para entregue
  await rejeita(
    client,
    () =>
      client.query(
        `UPDATE envios
         SET estado = 'entregue', aceito_em = CURRENT_TIMESTAMP, entregue_em = CURRENT_TIMESTAMP,
             provedor = 'resend', mensagem_provedor_id = 'msg-skip'
         WHERE id = $1`,
        [e1.id],
      ),
    '55000',
  );

  // Aceite exige provedor, mensagem_provedor_id e aceito_em
  await rejeita(
    client,
    () => client.query(`UPDATE envios SET estado = 'aceito' WHERE id = $1`, [e1.id]),
    '23514',
    'envios_estado_consistente',
  );

  const {
    rows: [e1Aceito],
  } = await client.query(
    `UPDATE envios
     SET estado = 'aceito', aceito_em = CURRENT_TIMESTAMP, provedor = 'Resend', mensagem_provedor_id = 'msg-001'
     WHERE id = $1
     RETURNING *`,
    [e1.id],
  );
  assert.equal(e1Aceito.provedor, 'resend');
  assert.equal(e1Aceito.estado, 'aceito');

  // Aceito não pode regredir para pendente ou bloqueado nem alterar mensagem_provedor_id
  await rejeita(
    client,
    () =>
      client.query(
        `UPDATE envios SET estado = 'pendente', aceito_em = NULL, provedor = NULL, mensagem_provedor_id = NULL WHERE id = $1`,
        [e1.id],
      ),
    '55000',
  );
  await rejeita(
    client,
    () =>
      client.query(
        `UPDATE envios SET mensagem_provedor_id = 'msg-adulterado' WHERE id = $1`,
        [e1.id],
      ),
    '55000',
  );

  // Transição aceito -> entregue
  await client.query(
    `UPDATE envios
     SET estado = 'entregue', entregue_em = aceito_em + interval '2 seconds'
     WHERE id = $1`,
    [e1.id],
  );

  // Estado final entregue é imutável
  await rejeita(
    client,
    () =>
      client.query(
        `UPDATE envios
         SET estado = 'falha', falhou_em = CURRENT_TIMESTAMP, motivo_falha = 'Bounce tardio'
         WHERE id = $1`,
        [e1.id],
      ),
    '55000',
  );

  // Fluxo 2: pendente -> bloqueado (exige motivo_bloqueio e bloqueia regressão)
  const e2 = await criarEnvio('bloqueado');
  await rejeita(
    client,
    () =>
      client.query(
        `UPDATE envios SET estado = 'bloqueado', bloqueado_em = CURRENT_TIMESTAMP WHERE id = $1`,
        [e2.id],
      ),
    '23514',
    'envios_estado_consistente',
  );
  await client.query(
    `UPDATE envios
     SET estado = 'bloqueado', bloqueado_em = CURRENT_TIMESTAMP, motivo_bloqueio = 'opt_out'
     WHERE id = $1`,
    [e2.id],
  );
  await rejeita(
    client,
    () =>
      client.query(
        `UPDATE envios
         SET estado = 'aceito', bloqueado_em = NULL, motivo_bloqueio = NULL,
             aceito_em = CURRENT_TIMESTAMP, provedor = 'resend', mensagem_provedor_id = 'msg-002'
         WHERE id = $1`,
        [e2.id],
      ),
    '55000',
  );

  // Fluxo 3: pendente -> aceito -> falha (exige motivo_falha e bloqueia mudança posterior)
  const e3 = await criarEnvio('falha');
  await client.query(
    `UPDATE envios
     SET estado = 'aceito', aceito_em = CURRENT_TIMESTAMP, provedor = 'ses', mensagem_provedor_id = 'ses-003'
     WHERE id = $1`,
    [e3.id],
  );
  await client.query(
    `UPDATE envios
     SET estado = 'falha', falhou_em = CURRENT_TIMESTAMP, motivo_falha = 'Hard bounce: caixa inexistente', codigo_erro_provedor = '550 5.1.1'
     WHERE id = $1`,
    [e3.id],
  );
  await rejeita(
    client,
    () =>
      client.query(
        `UPDATE envios SET estado = 'entregue', entregue_em = CURRENT_TIMESTAMP, falhou_em = NULL, motivo_falha = NULL WHERE id = $1`,
        [e3.id],
      ),
    '55000',
  );

  // Imutabilidade de campos de snapshot e bloqueio de DELETE/TRUNCATE
  await rejeita(
    client,
    () => client.query(`UPDATE envios SET email_destino = 'outro@luz.example' WHERE id = $1`, [e1.id]),
    '55000',
  );
  await rejeita(client, () => client.query(`DELETE FROM envios WHERE id = $1`, [e1.id]), '55000');
  await rejeita(client, () => client.query(`TRUNCATE envios CASCADE`), '55000');
});

testWithDatabase('[PB-065] trilha de tentativas mantém ordem sequencial, sanitização e imutabilidade', async (client) => {
  const f = await fixture(client);
  const {
    rows: [envio],
  } = await client.query(
    `INSERT INTO envios (origem_tipo, contato_id, email_destino, assunto)
     VALUES ('automacao', $1, $2, 'Lembrete de contribuição')
     RETURNING *`,
    [f.contato.id, f.contato.email],
  );

  // Número de tentativa precisa iniciar em 1
  await rejeita(
    client,
    () =>
      client.query(
        `INSERT INTO envio_tentativas (envio_id, numero_tentativa, resultado, detalhe)
         VALUES ($1, 2, 'falha_transitoria', 'Fora de ordem')`,
        [envio.id],
      ),
    '23514',
    'envio_tentativas_numero_sequencial',
  );

  // Metadados sensíveis são rejeitados
  await rejeita(
    client,
    () =>
      client.query(
        `INSERT INTO envio_tentativas (envio_id, numero_tentativa, resultado, metadados)
         VALUES ($1, 1, 'falha_transitoria', '{"apiToken": "segredo"}'::jsonb)`,
        [envio.id],
      ),
    '23514',
    'envio_tentativas_metadados_sanitizados',
  );

  // Tentativa 1: falha transitória
  const {
    rows: [t1],
  } = await client.query(
    `INSERT INTO envio_tentativas
       (envio_id, numero_tentativa, resultado, provedor, codigo_erro, detalhe, duracao_ms, proxima_tentativa_em)
     VALUES ($1, 1, 'falha_transitoria', 'Resend', '429', 'Rate limit temporário', 180, CURRENT_TIMESTAMP + interval '5 minutes')
     RETURNING *`,
    [envio.id],
  );
  assert.equal(t1.provedor, 'resend');

  // Tentativa 2: aceito
  await client.query(
    `INSERT INTO envio_tentativas
       (envio_id, numero_tentativa, resultado, provedor, mensagem_provedor_id, duracao_ms)
     VALUES ($1, 2, 'aceito', 'resend', 'msg-retry-2', 95)`,
    [envio.id],
  );

  // Envio pai foi sincronizado com total_tentativas = 2
  const {
    rows: [envioAtualizado],
  } = await client.query(`SELECT total_tentativas, ultima_tentativa_em FROM envios WHERE id = $1`, [envio.id]);
  assert.equal(envioAtualizado.total_tentativas, 2);
  assert.ok(envioAtualizado.ultima_tentativa_em instanceof Date);

  // Finaliza envio como aceito -> entregue
  await client.query(
    `UPDATE envios
     SET estado = 'aceito', aceito_em = CURRENT_TIMESTAMP, provedor = 'resend', mensagem_provedor_id = 'msg-retry-2'
     WHERE id = $1`,
    [envio.id],
  );
  await client.query(
    `UPDATE envios SET estado = 'entregue', entregue_em = CURRENT_TIMESTAMP WHERE id = $1`,
    [envio.id],
  );

  // Nova tentativa após estado final é bloqueada
  await rejeita(
    client,
    () =>
      client.query(
        `INSERT INTO envio_tentativas (envio_id, numero_tentativa, resultado)
         VALUES ($1, 3, 'aceito')`,
        [envio.id],
      ),
    '55000',
  );

  // Trilha append-only bloqueia UPDATE, DELETE e TRUNCATE
  await rejeita(
    client,
    () => client.query(`UPDATE envio_tentativas SET detalhe = 'alterado' WHERE id = $1`, [t1.id]),
    '55000',
  );
  await rejeita(client, () => client.query(`DELETE FROM envio_tentativas WHERE id = $1`, [t1.id]), '55000');
  await rejeita(client, () => client.query(`TRUNCATE envio_tentativas CASCADE`), '55000');
});

testWithDatabase('[PB-065] deduplicação de envios e webhooks de e-mail sob concorrência', async (client) => {
  const f = await fixture(client);
  const chaveEnvio = `recibo:${f.recibo}`;

  // Deduplicação por chave_idempotencia
  const {
    rows: [envio],
  } = await client.query(
    `INSERT INTO envios
       (origem_tipo, contato_id, recibo_id, email_destino, assunto, chave_idempotencia,
        estado, provedor, mensagem_provedor_id, aceito_em)
     VALUES ('recibo', $1, $2, $3, 'Recibo LUZ', $4,
             'aceito', 'resend', 'msg-webhook-100', CURRENT_TIMESTAMP)
     RETURNING id`,
    [f.contato.id, f.recibo, f.contato.email, chaveEnvio],
  );

  await rejeita(
    client,
    () =>
      client.query(
        `INSERT INTO envios
           (origem_tipo, contato_id, recibo_id, email_destino, assunto, chave_idempotencia)
         VALUES ('recibo', $1, $2, $3, 'Recibo LUZ duplicado', $4)`,
        [f.contato.id, f.recibo, f.contato.email, chaveEnvio],
      ),
    '23505',
    'envios_chave_idempotencia_unica',
  );

  // Deduplicação por (provedor, mensagem_provedor_id)
  await rejeita(
    client,
    () =>
      client.query(
        `INSERT INTO envios
           (origem_tipo, contato_id, email_destino, assunto, estado, provedor, mensagem_provedor_id, aceito_em)
         VALUES ('manual', $1, $2, 'Outro assunto', 'aceito', 'RESEND', 'msg-webhook-100', CURRENT_TIMESTAMP)`,
        [f.contato.id, f.contato.email],
      ),
    '23505',
    'envios_provedor_mensagem_unica',
  );

  // Webhook idempotente: (provedor, chave_deduplicacao) e (provedor, evento_provedor_id)
  const {
    rows: [wh],
  } = await client.query(
    `INSERT INTO envio_webhooks
       (provedor, chave_deduplicacao, evento_provedor_id, tipo_evento, estado_mapeado,
        envio_id, mensagem_provedor_id, email_destinatario, ocorrido_em, payload)
     VALUES ('Resend', 'wh-svix-001', 'evt-001', 'email.delivered', 'entregue',
             $1, 'msg-webhook-100', $2, CURRENT_TIMESTAMP, '{"type":"email.delivered"}'::jsonb)
     RETURNING *`,
    [envio.id, f.contato.email],
  );
  assert.equal(wh.provedor, 'resend');
  assert.equal(wh.situacao_processamento, 'recebido');

  // Reenvio do mesmo webhook (mesma chave_deduplicacao) falha com 23505
  await rejeita(
    client,
    () =>
      client.query(
        `INSERT INTO envio_webhooks
           (provedor, chave_deduplicacao, tipo_evento, payload)
         VALUES ('resend', 'wh-svix-001', 'email.delivered', '{}'::jsonb)`,
      ),
    '23505',
    'envio_webhooks_chave_deduplicacao_unica',
  );

  // Mesmo evento_provedor_id com chave distinta também é deduplicado
  await rejeita(
    client,
    () =>
      client.query(
        `INSERT INTO envio_webhooks
           (provedor, chave_deduplicacao, evento_provedor_id, tipo_evento, payload)
         VALUES ('resend', 'wh-svix-002', 'evt-001', 'email.delivered', '{}'::jsonb)`,
      ),
    '23505',
    'envio_webhooks_provedor_evento_unico',
  );

  // Payload com dado sensível é rejeitado
  await rejeita(
    client,
    () =>
      client.query(
        `INSERT INTO envio_webhooks
           (provedor, chave_deduplicacao, tipo_evento, payload)
         VALUES ('resend', 'wh-svix-secret', 'email.delivered', '{"secret": "xyz"}'::jsonb)`,
      ),
    '23514',
    'envio_webhooks_payload_sanitizado',
  );

  // Ciclo de processamento do webhook: recebido -> erro -> aplicado (imutável depois)
  await client.query(
    `UPDATE envio_webhooks
     SET situacao_processamento = 'erro', erro_processamento = 'Falha transitória de rede'
     WHERE id = $1`,
    [wh.id],
  );
  await client.query(
    `UPDATE envio_webhooks
     SET situacao_processamento = 'aplicado', processado_em = CURRENT_TIMESTAMP, erro_processamento = NULL
     WHERE id = $1`,
    [wh.id],
  );
  await rejeita(
    client,
    () =>
      client.query(
        `UPDATE envio_webhooks SET situacao_processamento = 'ignorado' WHERE id = $1`,
        [wh.id],
      ),
    '55000',
  );
  await rejeita(client, () => client.query(`DELETE FROM envio_webhooks WHERE id = $1`, [wh.id]), '55000');
  await rejeita(client, () => client.query(`TRUNCATE envio_webhooks CASCADE`), '55000');

  // Concorrência real de webhooks duplicados entre duas transações sem poluir o banco
  const chaveConcorrente = `wh-conc-${randomUUID()}`;
  const sessaoA = new Client({ connectionString: process.env.DATABASE_URL_TEST });
  const sessaoB = new Client({ connectionString: process.env.DATABASE_URL_TEST });
  await sessaoA.connect();
  await sessaoB.connect();
  try {
    await sessaoA.query('BEGIN');
    await sessaoB.query('BEGIN');

    await sessaoA.query(
      `INSERT INTO envio_webhooks (provedor, chave_deduplicacao, tipo_evento, payload)
       VALUES ('resend', $1, 'email.delivered', '{}'::jsonb)`,
      [chaveConcorrente],
    );

    let bConcluiu = false;
    const tentativaB = sessaoB
      .query(
        `INSERT INTO envio_webhooks (provedor, chave_deduplicacao, tipo_evento, payload)
         VALUES ('resend', $1, 'email.delivered', '{}'::jsonb)`,
        [chaveConcorrente],
      )
      .finally(() => {
        bConcluiu = true;
      });

    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(bConcluiu, false, 'a segunda inserção de webhook deve aguardar a primeira transação');

    // Se A desistir (rollback), B prossegue e grava o único webhook com essa chave
    await sessaoA.query('ROLLBACK');
    const resultadoB = await tentativaB;
    assert.equal(resultadoB.rowCount, 1);
    const { rows } = await sessaoB.query(
      `SELECT count(*)::int AS total FROM envio_webhooks WHERE chave_deduplicacao = $1`,
      [chaveConcorrente],
    );
    assert.equal(rows[0].total, 1);
  } finally {
    await sessaoA.query('ROLLBACK').catch(() => {});
    await sessaoB.query('ROLLBACK').catch(() => {});
    await sessaoA.end();
    await sessaoB.end();
  }
});

testWithDatabase('[PB-065] índices cobrem histórico consolidado, auditoria por destinatário e deduplicação', async (client) => {
  const { rows } = await client.query(
    `SELECT tablename, indexname
     FROM pg_indexes
     WHERE tablename IN ('envios', 'envio_tentativas', 'envio_webhooks')`,
  );
  const porTabela = rows.reduce((acc, row) => {
    acc[row.tablename] ??= new Set();
    acc[row.tablename].add(row.indexname);
    return acc;
  }, {});

  for (const idx of [
    'envios_chave_idempotencia_unica',
    'envios_provedor_mensagem_unica',
    'envios_historico_consolidado_idx',
    'envios_estado_criado_em_idx',
    'envios_origem_criado_em_idx',
    'envios_contato_auditoria_idx',
    'envios_email_destino_auditoria_idx',
    'envios_campanha_criado_em_idx',
    'envios_ocorrencia_estado_idx',
    'envios_versao_idx',
    'envios_campanha_destinatario_idx',
    'envios_recibo_idx',
    'envios_evento_dominio_idx',
    'envios_solicitado_por_idx',
  ]) {
    assert.ok(porTabela.envios?.has(idx), `Índice ausente em envios: ${idx}`);
  }

  for (const idx of [
    'envio_tentativas_envio_numero_unico',
    'envio_tentativas_resultado_criado_em_idx',
  ]) {
    assert.ok(porTabela.envio_tentativas?.has(idx), `Índice ausente em envio_tentativas: ${idx}`);
  }

  for (const idx of [
    'envio_webhooks_chave_deduplicacao_unica',
    'envio_webhooks_provedor_evento_unico',
    'envio_webhooks_envio_criado_em_idx',
    'envio_webhooks_provedor_mensagem_idx',
    'envio_webhooks_email_criado_em_idx',
    'envio_webhooks_situacao_criado_em_idx',
  ]) {
    assert.ok(porTabela.envio_webhooks?.has(idx), `Índice ausente em envio_webhooks: ${idx}`);
  }
});
