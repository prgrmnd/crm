const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { testWithDatabase } = require('./helpers/postgres-test.cjs');

const SENHA_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0';
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

async function fixture(client) {
  const {
    rows: [usuario],
  } = await client.query(
    `INSERT INTO usuarios (nome, email, senha_hash, perfil)
     VALUES ('Operador de mensageria', $1, $2, 'operador_captacao')
     RETURNING id`,
    [`${randomUUID()}@luz.example`, SENHA_HASH],
  );

  const {
    rows: [lista],
  } = await client.query(
    `INSERT INTO listas_contatos (nome, categoria, criado_por_id)
     VALUES ($1, 'Campanhas', $2)
     RETURNING id`,
    [`Lista ${randomUUID().slice(0, 8)}`, usuario.id],
  );

  const contato = async (nome = 'Contato Mensageria') => {
    const email = `${randomUUID()}@luz.example`;
    const {
      rows: [row],
    } = await client.query(
      `INSERT INTO contatos
         (tipo_pessoa, nome, email, origem_id, classificacao, etapa_captacao_id,
          responsavel_id, data_cadastro, criado_por)
       VALUES ('PF', $1, $2,
         (SELECT id FROM origens WHERE codigo = 'site'), 'inbound',
         (SELECT id FROM etapas_captacao WHERE ordem = 1), $3, CURRENT_TIMESTAMP, $3)
       RETURNING id, nome, email`,
      [nome, email, usuario.id],
    );
    return row;
  };

  return { usuario: usuario.id, lista: lista.id, contato };
}

async function rejeita(client, operacao, codigo, constraint) {
  await client.query('SAVEPOINT invalido');
  try {
    await assert.rejects(operacao, (error) => {
      if (codigo) assert.equal(error.code, codigo, error.message);
      if (constraint) assert.equal(error.constraint, constraint, error.message);
      return true;
    });
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT invalido');
    await client.query('RELEASE SAVEPOINT invalido');
  }
}

testWithDatabase('[PB-063] migration registrada e prévias/campanhas confirmadas protegem snapshot', async (client) => {
  const migration = await client.query(
    `SELECT 1 FROM _prisma_migrations
     WHERE migration_name = '20261216140000_create_motor_mensagens'
       AND finished_at IS NOT NULL AND rolled_back_at IS NULL`,
  );
  assert.equal(migration.rowCount, 1);

  const f = await fixture(client);
  const hashConteudo = sha256('assunto+corpo');
  const hashDestinatarios = sha256('destinatarios-v1');

  // Rejeita resumo de bloqueados inconsistente ou motivo desconhecido
  await rejeita(
    client,
    () =>
      client.query(
        `INSERT INTO campanhas_previas
           (lista_id, criada_por, hash_conteudo, hash_destinatarios,
            total_analisado, total_elegiveis, total_bloqueados, bloqueados_por_motivo, expira_em)
         VALUES ($1, $2, $3, $4, 3, 2, 1, '{"opt_out": 2}'::jsonb, CURRENT_TIMESTAMP + interval '1 hour')`,
        [f.lista, f.usuario, hashConteudo, hashDestinatarios],
      ),
    '23514',
    'campanhas_bloqueados_por_motivo_consistente',
  );
  await rejeita(
    client,
    () =>
      client.query(
        `INSERT INTO campanhas_previas
           (lista_id, criada_por, hash_conteudo, hash_destinatarios,
            total_analisado, total_elegiveis, total_bloqueados, bloqueados_por_motivo, expira_em)
         VALUES ($1, $2, $3, $4, 2, 1, 1, '{"motivo_invalido": 1}'::jsonb, CURRENT_TIMESTAMP + interval '1 hour')`,
        [f.lista, f.usuario, hashConteudo, hashDestinatarios],
      ),
    '23514',
    'campanhas_bloqueados_por_motivo_valido',
  );

  const {
    rows: [previa],
  } = await client.query(
    `INSERT INTO campanhas_previas
       (lista_id, criada_por, hash_conteudo, hash_destinatarios,
        total_analisado, total_elegiveis, total_bloqueados, bloqueados_por_motivo, expira_em)
     VALUES ($1, $2, $3, $4, 3, 2, 1, '{"opt_out": 1}'::jsonb, CURRENT_TIMESTAMP + interval '1 hour')
     RETURNING *`,
    [f.lista, f.usuario, hashConteudo, hashDestinatarios],
  );

  // Consome a prévia uma única vez; segunda mutação ou exclusão são bloqueadas
  await client.query(
    `UPDATE campanhas_previas SET consumida_em = CURRENT_TIMESTAMP WHERE id = $1`,
    [previa.id],
  );
  await rejeita(
    client,
    () => client.query(`UPDATE campanhas_previas SET consumida_em = CURRENT_TIMESTAMP WHERE id = $1`, [previa.id]),
    '55000',
  );
  await rejeita(
    client,
    () => client.query(`DELETE FROM campanhas_previas WHERE id = $1`, [previa.id]),
    '55000',
  );
  await rejeita(client, () => client.query(`TRUNCATE campanhas_previas CASCADE`), '55000');

  // Campanha confirmada via prévia exige snapshot_hash e protege conteúdo contra mutação
  const {
    rows: [campanha],
  } = await client.query(
    `INSERT INTO campanhas
       (lista_id, criada_por, previa_id, tipo, assunto, corpo, status, confirmada_em,
        snapshot_hash, total_analisado, total_elegiveis, total_bloqueados, bloqueados_por_motivo)
     VALUES ($1, $2, $3, 'unica', 'Boletim Mensal', 'Conteúdo congelado', 'confirmada', CURRENT_TIMESTAMP,
             $4, 3, 2, 1, '{"opt_out": 1}'::jsonb)
     RETURNING *`,
    [f.lista, f.usuario, previa.id, sha256('snapshot')],
  );

  // Avançar status operacional é permitido
  await client.query(`UPDATE campanhas SET status = 'processando' WHERE id = $1`, [campanha.id]);
  // Alterar conteúdo após confirmação é bloqueado
  await rejeita(
    client,
    () => client.query(`UPDATE campanhas SET assunto = 'Alterado' WHERE id = $1`, [campanha.id]),
    '55000',
  );
  await rejeita(client, () => client.query(`DELETE FROM campanhas WHERE id = $1`, [campanha.id]), '55000');
  await rejeita(client, () => client.query(`TRUNCATE campanhas CASCADE`), '55000');
});

testWithDatabase('[PB-063] versões congeladas e destinatários nominais impedem mutação retroativa', async (client) => {
  const f = await fixture(client);
  const c1 = await f.contato('Ana');
  const c2 = await f.contato('Bruno');
  const c3 = await f.contato('Carla');

  const {
    rows: [campanha],
  } = await client.query(
    `INSERT INTO campanhas (lista_id, criada_por, tipo, assunto, corpo, status)
     VALUES ($1, $2, 'recorrente', 'Newsletter Semanal', 'Corpo v1', 'rascunho')
     RETURNING id`,
    [f.lista, f.usuario],
  );

  // Versão 1 criada como rascunho inativo (congelada_em NULL)
  const {
    rows: [v1],
  } = await client.query(
    `INSERT INTO campanha_versoes
       (campanha_id, numero_versao, assunto, corpo, lista_origem_id, status, hash_conteudo, criada_por)
     VALUES ($1, 1, 'Newsletter v1', 'Corpo v1', $2, 'rascunho', $3, $4)
     RETURNING *`,
    [campanha.id, f.lista, sha256('v1'), f.usuario],
  );

  // Antes de congelar, destinatários nominais são fixados na versão
  await client.query(
    `INSERT INTO campanha_destinatarios (campanha_id, versao_id, contato_id, email_snapshot, nome_snapshot)
     VALUES ($1, $2, $3, $4, $5), ($1, $2, $6, $7, $8)`,
    [campanha.id, v1.id, c1.id, c1.email, c1.nome, c2.id, c2.email, c2.nome],
  );

  // Duplicidade de contato na mesma versão é bloqueada
  await rejeita(
    client,
    () =>
      client.query(
        `INSERT INTO campanha_destinatarios (campanha_id, versao_id, contato_id, email_snapshot, nome_snapshot)
         VALUES ($1, $2, $3, $4, $5)`,
        [campanha.id, v1.id, c1.id, c1.email, c1.nome],
      ),
    '23505',
    'campanha_destinatarios_versao_contato_unico',
  );

  // Ativação exige congelada_em, hash_destinatarios e total_destinatarios > 0
  await rejeita(
    client,
    () => client.query(`UPDATE campanha_versoes SET status = 'ativa' WHERE id = $1`, [v1.id]),
    '23514',
    'campanha_versoes_congelamento_consistente',
  );

  // Congela e ativa v1
  await client.query(
    `UPDATE campanha_versoes
     SET status = 'ativa', congelada_em = CURRENT_TIMESTAMP, congelada_por = $2,
         hash_destinatarios = $3, total_destinatarios = 2
     WHERE id = $1`,
    [v1.id, f.usuario, sha256('c1+c2')],
  );

  // Após congelada, não aceita mutação retroativa de conteúdo nem inserção tardia de destinatário
  await rejeita(
    client,
    () => client.query(`UPDATE campanha_versoes SET corpo = 'Corpo adulterado' WHERE id = $1`, [v1.id]),
    '55000',
  );
  await rejeita(
    client,
    () =>
      client.query(
        `INSERT INTO campanha_destinatarios (campanha_id, versao_id, contato_id, email_snapshot, nome_snapshot)
         VALUES ($1, $2, $3, $4, $5)`,
        [campanha.id, v1.id, c3.id, c3.email, c3.nome],
      ),
    '55000',
  );

  // Destinatário congelado permite apenas atualização operacional de status/motivo (não e-mail/nome/delete)
  const {
    rows: [dest1],
  } = await client.query(
    `SELECT id FROM campanha_destinatarios WHERE versao_id = $1 AND contato_id = $2`,
    [v1.id, c1.id],
  );
  await rejeita(
    client,
    () =>
      client.query(
        `UPDATE campanha_destinatarios SET status = 'bloqueado_opt_out' WHERE id = $1`,
        [dest1.id],
      ),
    '23514',
    'campanha_destinatarios_opt_out_explicito',
  );
  await client.query(
    `UPDATE campanha_destinatarios SET status = 'bloqueado_opt_out', motivo_bloqueio = 'opt_out' WHERE id = $1`,
    [dest1.id],
  );
  // Status final (bloqueado_opt_out / enviado) não pode regredir para pendente
  await rejeita(
    client,
    () =>
      client.query(
        `UPDATE campanha_destinatarios SET status = 'pendente', motivo_bloqueio = NULL WHERE id = $1`,
        [dest1.id],
      ),
    '55000',
  );
  const {
    rows: [dest2],
  } = await client.query(
    `SELECT id FROM campanha_destinatarios WHERE versao_id = $1 AND contato_id = $2`,
    [v1.id, c2.id],
  );
  await client.query(`UPDATE campanha_destinatarios SET status = 'enviado' WHERE id = $1`, [dest2.id]);
  await rejeita(
    client,
    () => client.query(`UPDATE campanha_destinatarios SET status = 'pendente' WHERE id = $1`, [dest2.id]),
    '55000',
  );
  await rejeita(
    client,
    () =>
      client.query(
        `UPDATE campanha_destinatarios SET email_snapshot = 'outro@luz.example' WHERE id = $1`,
        [dest1.id],
      ),
    '55000',
  );
  await rejeita(
    client,
    () => client.query(`DELETE FROM campanha_destinatarios WHERE id = $1`, [dest1.id]),
    '55000',
  );

  // Não pode haver duas versões ativas simultâneas na mesma campanha
  const {
    rows: [v2],
  } = await client.query(
    `INSERT INTO campanha_versoes
       (campanha_id, numero_versao, assunto, corpo, lista_origem_id, status, hash_conteudo, criada_por)
     VALUES ($1, 2, 'Newsletter v2', 'Corpo v2', $2, 'rascunho', $3, $4)
     RETURNING *`,
    [campanha.id, f.lista, sha256('v2'), f.usuario],
  );
  await rejeita(
    client,
    () =>
      client.query(
        `UPDATE campanha_versoes
         SET status = 'ativa', congelada_em = CURRENT_TIMESTAMP, congelada_por = $2,
             hash_destinatarios = $3, total_destinatarios = 1
         WHERE id = $1`,
        [v2.id, f.usuario, sha256('c1')],
      ),
    '23505',
    'campanha_versoes_ativa_unica',
  );

  // Substituir v1 libera ativação de v2; v1 substituída não pode ser reaberta
  await client.query(`UPDATE campanha_versoes SET status = 'substituida' WHERE id = $1`, [v1.id]);
  await rejeita(
    client,
    () => client.query(`UPDATE campanha_versoes SET status = 'ativa' WHERE id = $1`, [v1.id]),
    '55000',
  );
  await client.query(
    `UPDATE campanha_versoes
     SET status = 'ativa', congelada_em = CURRENT_TIMESTAMP, congelada_por = $2,
         hash_destinatarios = $3, total_destinatarios = 1
     WHERE id = $1`,
    [v2.id, f.usuario, sha256('c1')],
  );

  // Versão cancelada ainda como rascunho (congelada_em NULL) também não pode ser reaberta
  const {
    rows: [v3],
  } = await client.query(
    `INSERT INTO campanha_versoes
       (campanha_id, numero_versao, assunto, corpo, status, hash_conteudo, criada_por)
     VALUES ($1, 3, 'Newsletter v3', 'Corpo v3', 'rascunho', $2, $3)
     RETURNING id`,
    [campanha.id, sha256('v3'), f.usuario],
  );
  await client.query(`UPDATE campanha_versoes SET status = 'cancelada' WHERE id = $1`, [v3.id]);
  await rejeita(
    client,
    () => client.query(`UPDATE campanha_versoes SET status = 'rascunho' WHERE id = $1`, [v3.id]),
    '55000',
  );
});

testWithDatabase('[PB-063] agendas recorrentes validam fuso IANA, unicidade vigente e ocorrências', async (client) => {
  const f = await fixture(client);

  const {
    rows: [campanha],
  } = await client.query(
    `INSERT INTO campanhas (lista_id, criada_por, tipo, assunto, corpo, status)
     VALUES ($1, $2, 'recorrente', 'Envio Mensal', 'Corpo mensal', 'rascunho')
     RETURNING id`,
    [f.lista, f.usuario],
  );

  const {
    rows: [versaoRascunho],
  } = await client.query(
    `INSERT INTO campanha_versoes
       (campanha_id, numero_versao, assunto, corpo, status, hash_conteudo, criada_por)
     VALUES ($1, 1, 'Envio Mensal v1', 'Corpo mensal', 'rascunho', $2, $3)
     RETURNING id`,
    [campanha.id, sha256('m1'), f.usuario],
  );

  // Não pode ativar agenda para versão ainda não congelada
  await rejeita(
    client,
    () =>
      client.query(
        `INSERT INTO campanha_agendas
           (campanha_id, versao_id, tipo_agenda, fuso_horario, frequencia, dia_semana, ordinal_mensal,
            horario_local, status, proxima_execucao_em, criada_por)
         VALUES ($1, $2, 'recorrente', 'America/Sao_Paulo', 'mensal', 2, 'ultima',
                 '09:00', 'ativa', CURRENT_TIMESTAMP + interval '1 day', $3)`,
        [campanha.id, versaoRascunho.id, f.usuario],
      ),
    '55000',
  );

  // Congela a versão 1
  await client.query(
    `UPDATE campanha_versoes
     SET status = 'ativa', congelada_em = CURRENT_TIMESTAMP, congelada_por = $2,
         hash_destinatarios = $3, total_destinatarios = 1
     WHERE id = $1`,
    [versaoRascunho.id, f.usuario, sha256('dest')],
  );

  // Rejeita offsets e nomes não-IANA pela CHECK constraint
  for (const fusoInvalido of ['-03:00', '+03:00', 'UTC+3', 'GMT-3', 'Etc/GMT+3']) {
    await rejeita(
      client,
      () =>
        client.query(
          `INSERT INTO campanha_agendas
             (campanha_id, versao_id, tipo_agenda, fuso_horario, frequencia, dia_semana,
              horario_local, status, proxima_execucao_em, criada_por)
           VALUES ($1, $2, 'recorrente', $3, 'semanal', 2,
                   '09:00', 'ativa', CURRENT_TIMESTAMP + interval '1 day', $4)`,
          [campanha.id, versaoRascunho.id, fusoInvalido, f.usuario],
        ),
      '23514',
      'campanha_agendas_fuso_iana_valido',
    );
  }

  // Rejeita fuso sintaticamente semelhante a IANA mas inexistente em pg_timezone_names (ERRCODE 22023)
  await rejeita(
    client,
    () =>
      client.query(
        `INSERT INTO campanha_agendas
           (campanha_id, versao_id, tipo_agenda, fuso_horario, frequencia, dia_semana,
            horario_local, status, proxima_execucao_em, criada_por)
         VALUES ($1, $2, 'recorrente', 'America/Inexistente', 'semanal', 2,
                 '09:00', 'ativa', CURRENT_TIMESTAMP + interval '1 day', $3)`,
        [campanha.id, versaoRascunho.id, f.usuario],
      ),
    '22023',
  );

  // Rejeita horario_local inválido
  for (const horarioInvalido of ['25:00', '9:00', '09:60']) {
    await rejeita(
      client,
      () =>
        client.query(
          `INSERT INTO campanha_agendas
             (campanha_id, versao_id, tipo_agenda, frequencia, dia_semana,
              horario_local, status, proxima_execucao_em, criada_por)
           VALUES ($1, $2, 'recorrente', 'semanal', 2,
                   $3, 'ativa', CURRENT_TIMESTAMP + interval '1 day', $4)`,
          [campanha.id, versaoRascunho.id, horarioInvalido, f.usuario],
        ),
      '23514',
      'campanha_agendas_horario_local_valido',
    );
  }

  // Rejeita recorrência mensal sem ordinal_mensal
  await rejeita(
    client,
    () =>
      client.query(
        `INSERT INTO campanha_agendas
           (campanha_id, versao_id, tipo_agenda, frequencia, dia_semana,
            horario_local, status, proxima_execucao_em, criada_por)
         VALUES ($1, $2, 'recorrente', 'mensal', 2,
                 '09:00', 'ativa', CURRENT_TIMESTAMP + interval '1 day', $3)`,
        [campanha.id, versaoRascunho.id, f.usuario],
      ),
    '23514',
    'campanha_agendas_calendario_consistente',
  );

  // Cria agenda mensal recorrente com fuso IANA padrão America/Sao_Paulo
  const {
    rows: [agenda],
  } = await client.query(
    `INSERT INTO campanha_agendas
       (campanha_id, versao_id, tipo_agenda, frequencia, dia_semana, ordinal_mensal,
        horario_local, status, proxima_execucao_em, criada_por)
     VALUES ($1, $2, 'recorrente', 'mensal', 2, 'ultima',
             '09:00', 'ativa', '2026-12-29T12:00:00Z', $3)
     RETURNING *`,
    [campanha.id, versaoRascunho.id, f.usuario],
  );
  assert.equal(agenda.fuso_horario, 'America/Sao_Paulo');
  assert.equal(agenda.tipo_agenda, 'recorrente');

  // Segunda agenda ativa para a mesma campanha é bloqueada
  await rejeita(
    client,
    () =>
      client.query(
        `INSERT INTO campanha_agendas
           (campanha_id, versao_id, tipo_agenda, frequencia, dia_semana,
            horario_local, status, proxima_execucao_em, criada_por)
         VALUES ($1, $2, 'recorrente', 'semanal', 1,
                 '10:00', 'ativa', '2026-12-28T13:00:00Z', $3)`,
        [campanha.id, versaoRascunho.id, f.usuario],
      ),
    '23505',
    'campanha_agendas_vigente_unica',
  );

  // Registra ocorrências: deduplicação e salto por atraso (ignorada_atraso)
  const {
    rows: [oc1],
  } = await client.query(
    `INSERT INTO campanha_ocorrencias
       (agenda_id, campanha_id, versao_id, competencia_local, agendada_para, status)
     VALUES ($1, $2, $3, '2026-12-29 09:00', '2026-12-29T12:00:00Z', 'agendada')
     RETURNING *`,
    [agenda.id, campanha.id, versaoRascunho.id],
  );
  await rejeita(
    client,
    () =>
      client.query(
        `INSERT INTO campanha_ocorrencias
           (agenda_id, campanha_id, versao_id, competencia_local, agendada_para, status)
         VALUES ($1, $2, $3, '2026-12-29 09:00', '2026-12-29T12:00:00Z', 'agendada')`,
        [agenda.id, campanha.id, versaoRascunho.id],
      ),
    '23505',
    'campanha_ocorrencias_agenda_instante_unico',
  );

  // ignorada_atraso exige motivo
  await rejeita(
    client,
    () =>
      client.query(
        `UPDATE campanha_ocorrencias SET status = 'ignorada_atraso' WHERE id = $1`,
        [oc1.id],
      ),
    '23514',
    'campanha_ocorrencias_atraso_motivo_obrigatorio',
  );
  await client.query(
    `UPDATE campanha_ocorrencias
     SET status = 'ignorada_atraso', ignorada_motivo = 'Salto por atraso prolongado (proteção contra rajadas)'
     WHERE id = $1`,
    [oc1.id],
  );

  // Ocorrência finalizada não pode ser alterada nem excluída
  await rejeita(
    client,
    () => client.query(`UPDATE campanha_ocorrencias SET status = 'executada', executada_em = CURRENT_TIMESTAMP WHERE id = $1`, [oc1.id]),
    '55000',
  );
  await rejeita(
    client,
    () => client.query(`DELETE FROM campanha_ocorrencias WHERE id = $1`, [oc1.id]),
    '55000',
  );

  // Pausar, cancelar agenda e bloquear reabertura
  await client.query(
    `UPDATE campanha_agendas SET status = 'pausada', pausada_em = CURRENT_TIMESTAMP WHERE id = $1`,
    [agenda.id],
  );
  await client.query(
    `UPDATE campanha_agendas
     SET status = 'cancelada', cancelada_em = CURRENT_TIMESTAMP, motivo_cancelamento = 'Nova revisão criada'
     WHERE id = $1`,
    [agenda.id],
  );
  await rejeita(
    client,
    () => client.query(`UPDATE campanha_agendas SET status = 'ativa', cancelada_em = NULL, pausada_em = NULL WHERE id = $1`, [agenda.id]),
    '55000',
  );

  // Não pode ativar agenda para versão congelada porém já substituída
  await client.query(`UPDATE campanha_versoes SET status = 'substituida' WHERE id = $1`, [versaoRascunho.id]);
  await rejeita(
    client,
    () =>
      client.query(
        `INSERT INTO campanha_agendas
           (campanha_id, versao_id, tipo_agenda, frequencia, dia_semana,
            horario_local, status, proxima_execucao_em, criada_por)
         VALUES ($1, $2, 'recorrente', 'semanal', 1,
                 '10:00', 'ativa', '2026-12-28T13:00:00Z', $3)`,
        [campanha.id, versaoRascunho.id, f.usuario],
      ),
    '55000',
  );

  await rejeita(client, () => client.query(`DELETE FROM campanha_agendas WHERE id = $1`, [agenda.id]), '55000');
  await rejeita(client, () => client.query(`TRUNCATE campanha_agendas CASCADE`), '55000');
});
