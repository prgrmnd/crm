const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { testWithDatabase } = require('./helpers/postgres-test.cjs');

const SENHA_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0';

function sha256(conteudo) {
  return createHash('sha256').update(conteudo).digest('hex');
}

async function inserir(client, tabela, dados) {
  const colunas = Object.keys(dados);
  const { rows } = await client.query(
    `INSERT INTO ${tabela} (${colunas.join(', ')})
     VALUES (${colunas.map((_, indice) => `$${indice + 1}`).join(', ')}) RETURNING *`,
    Object.values(dados),
  );
  return rows[0];
}

async function rejeita(client, operacao, codigo, constraint) {
  await client.query('SAVEPOINT invalid_pb061');
  try {
    await assert.rejects(operacao, (error) => {
      assert.equal(error.code, codigo);
      if (constraint) assert.equal(error.constraint, constraint);
      return true;
    });
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT invalid_pb061');
    await client.query('RELEASE SAVEPOINT invalid_pb061');
  }
}

async function garantirInstituicao(client) {
  const existente = await client.query('SELECT id FROM instituicoes LIMIT 1');
  if (existente.rowCount > 0) {
    return existente.rows[0].id;
  }
  const {
    rows: [instituicao],
  } = await client.query(
    `INSERT INTO instituicoes (nome, documento, cidade, uf, fuso_horario, email_remetente)
     VALUES ('Instituto Luz da Esperança', '12345678000195', 'São Paulo', 'SP', 'America/Sao_Paulo', 'contato@luz.example')
     RETURNING id`,
  );
  return instituicao.id;
}

async function fixture(client) {
  const instituicao = await garantirInstituicao(client);
  const {
    rows: [usuario],
  } = await client.query(
    `INSERT INTO usuarios (nome, email, senha_hash, perfil)
     VALUES ('Operador PB-061', $1, $2, 'operador_captacao') RETURNING id`,
    [`${randomUUID()}@luz.example`, SENHA_HASH],
  );
  const {
    rows: [contato],
  } = await client.query(
    `INSERT INTO contatos
      (tipo_pessoa, nome, email, origem_id, classificacao, etapa_captacao_id,
       responsavel_id, data_cadastro, criado_por)
     VALUES ('PF', 'Doador PB-061', $1,
       (SELECT id FROM origens WHERE codigo = 'whatsapp'), 'outbound',
       (SELECT id FROM etapas_captacao WHERE ordem = 4), $2, CURRENT_TIMESTAMP, $2)
     RETURNING id`,
    [`${randomUUID()}@luz.example`, usuario.id],
  );
  const plano = await inserir(client, 'planos_adesao', {
    contato_id: contato.id,
    modalidade: 'Recorrente',
    valor_pactuado: '150.00',
    dia_vencimento: 10,
    data_adesao: '2026-01-05T12:00:00Z',
  });
  const competencia = await inserir(client, 'competencias_recorrentes', {
    plano_adesao_id: plano.id,
    competencia: '2026-01-01',
    vencimento_em: '2026-01-10',
    valor: '150.00',
    situacao: 'agendada',
  });
  return {
    instituicao,
    usuario: usuario.id,
    contato: contato.id,
    plano: plano.id,
    competencia: competencia.id,
  };
}

function arquivo(overrides = {}) {
  const sufixo = randomUUID();
  return {
    nome_original: `comprovante-${sufixo}.pdf`,
    mime_type: 'application/pdf',
    tamanho_bytes: 24576,
    caminho: `comprovantes-adesao/${sufixo}.pdf`,
    hash_sha256: sha256(`conteudo-${sufixo}`),
    categoria: 'comprovante_adesao',
    ...overrides,
  };
}

function recebimento(f, overrides = {}) {
  return {
    contato_id: f.contato,
    plano_adesao_id: f.plano,
    competencia_id: f.competencia,
    valor_recebido: '150.00',
    data_pagamento: '2026-01-10',
    forma_pagamento: 'pix',
    referencia_pix: `E0000000020260110${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    registrado_por: f.usuario,
    ...overrides,
  };
}

function snapshotValido(overrides = {}) {
  return {
    instituicao: { nome: 'Instituto Luz da Esperança', cnpj: '12345678000195' },
    doador: { nome: 'Doador PB-061' },
    valorRecebido: '150.00',
    formaPagamento: 'pix',
    dataPagamento: '2026-01-10',
    destinacao: 'Obras Sociais',
    ...overrides,
  };
}

testWithDatabase('[PB-061] migration cria arquivos_anexos com metadados e SHA-256 válidos', async (client) => {
  const migration = await client.query(
    `SELECT 1 FROM _prisma_migrations
     WHERE migration_name = '20261209160000_create_arquivos_recebimentos_recibos'
       AND finished_at IS NOT NULL AND rolled_back_at IS NULL`,
  );
  assert.equal(migration.rowCount, 1);

  const f = await fixture(client);
  const hash = sha256('pdf-comprovante-adesao');
  const salvo = await inserir(
    client,
    'arquivos_anexos',
    arquivo({
      nome_original: 'termo-adesao.pdf',
      mime_type: 'application/pdf',
      tamanho_bytes: 4096,
      caminho: `adesoes/${randomUUID()}.pdf`,
      hash_sha256: hash,
      categoria: 'comprovante_adesao',
      criado_por: f.usuario,
    }),
  );

  assert.match(salvo.id, /^[0-9a-f-]{36}$/i);
  assert.equal(salvo.nome_original, 'termo-adesao.pdf');
  assert.equal(salvo.mime_type, 'application/pdf');
  assert.equal(salvo.tamanho_bytes, 4096);
  assert.equal(salvo.hash_sha256, hash);
  assert.equal(salvo.categoria, 'comprovante_adesao');
  assert.equal(salvo.criado_por, f.usuario);
  assert.ok(salvo.criado_em instanceof Date);

  const semAutor = await inserir(client, 'arquivos_anexos', arquivo({ criado_por: null }));
  assert.equal(semAutor.criado_por, null);
});

testWithDatabase('[PB-061] arquivos_anexos rejeita metadados inválidos, path traversal e mutações', async (client) => {
  const base = await inserir(client, 'arquivos_anexos', arquivo());

  await rejeita(
    client,
    () => inserir(client, 'arquivos_anexos', arquivo({ caminho: base.caminho })),
    '23505',
    'arquivos_anexos_caminho_unico',
  );

  for (const [alteracao, constraint] of [
    [{ nome_original: '   ' }, 'arquivos_anexos_nome_nao_vazio'],
    [{ mime_type: 'pdf-invalido' }, 'arquivos_anexos_mime_type_valido'],
    [{ mime_type: 'APPLICATION/PDF' }, 'arquivos_anexos_mime_type_valido'],
    [{ tamanho_bytes: 0 }, 'arquivos_anexos_tamanho_positivo'],
    [{ tamanho_bytes: -5 }, 'arquivos_anexos_tamanho_positivo'],
    [{ caminho: '../segredo.pdf' }, 'arquivos_anexos_caminho_seguro'],
    [{ caminho: '/etc/passwd' }, 'arquivos_anexos_caminho_seguro'],
    [{ caminho: '\\windows\\arquivo.pdf' }, 'arquivos_anexos_caminho_seguro'],
    [{ caminho: 'pasta\\arquivo.pdf' }, 'arquivos_anexos_caminho_seguro'],
    [{ caminho: 'pasta//arquivo.pdf' }, 'arquivos_anexos_caminho_seguro'],
    [{ caminho: '  pasta/arquivo.pdf  ' }, 'arquivos_anexos_caminho_seguro'],
    [{ hash_sha256: 'abc123' }, 'arquivos_anexos_hash_sha256_valido'],
    [{ hash_sha256: sha256('maiusculo').toUpperCase() }, 'arquivos_anexos_hash_sha256_valido'],
    [{ categoria: 'categoria_desconhecida' }, 'arquivos_anexos_categoria_valida'],
  ]) {
    await rejeita(client, () => inserir(client, 'arquivos_anexos', arquivo(alteracao)), '23514', constraint);
  }

  await rejeita(
    client,
    () => client.query('UPDATE arquivos_anexos SET nome_original = $1 WHERE id = $2', ['outro.pdf', base.id]),
    '55000',
  );
  await rejeita(client, () => client.query('DELETE FROM arquivos_anexos WHERE id = $1', [base.id]), '55000');
});

testWithDatabase('[PB-061] vincula arquivos à logo da instituição e ao comprovante de adesão', async (client) => {
  const f = await fixture(client);

  const logo = await inserir(
    client,
    'arquivos_anexos',
    arquivo({
      nome_original: 'logo.png',
      mime_type: 'image/png',
      categoria: 'logo_instituicao',
      caminho: `instituicao/${randomUUID()}.png`,
    }),
  );
  await client.query('UPDATE instituicoes SET logo_arquivo_id = $1 WHERE id = $2', [logo.id, f.instituicao]);

  for (const [ext, mime] of [
    ['jpg', 'image/jpeg'],
    ['webp', 'image/webp'],
  ]) {
    const logoPermitida = await inserir(
      client,
      'arquivos_anexos',
      arquivo({
        nome_original: `logo.${ext}`,
        mime_type: mime,
        categoria: 'logo_instituicao',
        caminho: `instituicao/${randomUUID()}.${ext}`,
      }),
    );
    await client.query('UPDATE instituicoes SET logo_arquivo_id = $1 WHERE id = $2', [
      logoPermitida.id,
      f.instituicao,
    ]);
  }

  const logoSvg = await inserir(
    client,
    'arquivos_anexos',
    arquivo({
      nome_original: 'logo.svg',
      mime_type: 'image/svg+xml',
      categoria: 'logo_instituicao',
      caminho: `instituicao/${randomUUID()}.svg`,
    }),
  );
  const imagemOutraCategoria = await inserir(
    client,
    'arquivos_anexos',
    arquivo({
      nome_original: 'recibo-foto.png',
      mime_type: 'image/png',
      categoria: 'comprovante_pagamento',
      caminho: `pagamentos/${randomUUID()}.png`,
    }),
  );

  await rejeita(
    client,
    () => client.query('UPDATE instituicoes SET logo_arquivo_id = $1 WHERE id = $2', [randomUUID(), f.instituicao]),
    '23503',
    'instituicoes_logo_arquivo_id_fkey',
  );
  await rejeita(
    client,
    () => client.query('UPDATE instituicoes SET logo_arquivo_id = $1 WHERE id = $2', [logoSvg.id, f.instituicao]),
    '23514',
    'instituicoes_logo_imagem_valida',
  );
  await rejeita(
    client,
    () =>
      client.query('UPDATE instituicoes SET logo_arquivo_id = $1 WHERE id = $2', [
        imagemOutraCategoria.id,
        f.instituicao,
      ]),
    '23514',
    'instituicoes_logo_imagem_valida',
  );

  const comprovantePdf = await inserir(
    client,
    'arquivos_anexos',
    arquivo({ categoria: 'comprovante_adesao', mime_type: 'application/pdf' }),
  );
  await rejeita(
    client,
    () =>
      client.query('UPDATE instituicoes SET logo_arquivo_id = $1 WHERE id = $2', [
        comprovantePdf.id,
        f.instituicao,
      ]),
    '23514',
    'instituicoes_logo_imagem_valida',
  );
  await client.query('UPDATE planos_adesao SET comprovante_arquivo_id = $1 WHERE id = $2', [
    comprovantePdf.id,
    f.plano,
  ]);

  const outroPlano = await inserir(client, 'planos_adesao', {
    contato_id: f.contato,
    modalidade: 'Pontual',
    valor_pactuado: '80.00',
    dia_vencimento: null,
    data_adesao: '2026-01-12T12:00:00Z',
  });

  await rejeita(
    client,
    () =>
      client.query('UPDATE planos_adesao SET comprovante_arquivo_id = $1 WHERE id = $2', [
        comprovantePdf.id,
        outroPlano.id,
      ]),
    '23505',
    'planos_adesao_comprovante_arquivo_unico',
  );
  await rejeita(
    client,
    () =>
      client.query('UPDATE planos_adesao SET comprovante_arquivo_id = $1 WHERE id = $2', [
        logo.id,
        outroPlano.id,
      ]),
    '23514',
    'planos_adesao_comprovante_pdf_valido',
  );
  await rejeita(
    client,
    () =>
      client.query('UPDATE planos_adesao SET comprovante_arquivo_id = $1 WHERE id = $2', [
        randomUUID(),
        outroPlano.id,
      ]),
    '23503',
    'planos_adesao_comprovante_arquivo_id_fkey',
  );
});

testWithDatabase('[PB-061] recebimentos validam comprovação, unicidade Pix, coerência relacional e imutabilidade', async (client) => {
  const f = await fixture(client);
  const comprovantePgto = await inserir(
    client,
    'arquivos_anexos',
    arquivo({
      nome_original: 'comprovante-pix.png',
      mime_type: 'image/png',
      categoria: 'comprovante_pagamento',
      caminho: `pagamentos/${randomUUID()}.png`,
    }),
  );

  const porPix = await inserir(client, 'recebimentos', recebimento(f));
  assert.equal(porPix.valor_recebido, '150.00');
  assert.equal(porPix.forma_pagamento, 'pix');
  assert.equal(porPix.competencia_id, f.competencia);

  const porAnexo = await inserir(
    client,
    'recebimentos',
    recebimento(f, {
      competencia_id: null,
      forma_pagamento: 'transferencia',
      referencia_pix: null,
      comprovante_arquivo_id: comprovantePgto.id,
      valor_recebido: '75.50',
    }),
  );
  assert.equal(porAnexo.comprovante_arquivo_id, comprovantePgto.id);
  assert.equal(porAnexo.referencia_pix, null);

  await rejeita(
    client,
    () =>
      inserir(
        client,
        'recebimentos',
        recebimento(f, { referencia_pix: null, comprovante_arquivo_id: null }),
      ),
    '23514',
    'recebimentos_comprovacao_obrigatoria',
  );
  await rejeita(
    client,
    () => inserir(client, 'recebimentos', recebimento(f, { referencia_pix: porPix.referencia_pix })),
    '23505',
    'recebimentos_referencia_pix_unica',
  );
  await rejeita(
    client,
    () => inserir(client, 'recebimentos', recebimento(f, { referencia_pix: '  PIX-COM-ESPACO  ' })),
    '23514',
    'recebimentos_referencia_pix_normalizada',
  );
  await rejeita(
    client,
    () => inserir(client, 'recebimentos', recebimento(f, { valor_recebido: '0' })),
    '23514',
    'recebimentos_valor_positivo',
  );
  await rejeita(
    client,
    () => inserir(client, 'recebimentos', recebimento(f, { data_pagamento: '2099-01-01' })),
    '23514',
    'recebimentos_data_pagamento_nao_futura',
  );

  // Coerência cruzada: plano de outro contato e competência de outro plano
  const {
    rows: [outroContato],
  } = await client.query(
    `INSERT INTO contatos
      (tipo_pessoa, nome, email, origem_id, classificacao, etapa_captacao_id,
       responsavel_id, data_cadastro, criado_por)
     VALUES ('PF', 'Outro Doador', $1,
       (SELECT id FROM origens WHERE codigo = 'whatsapp'), 'outbound',
       (SELECT id FROM etapas_captacao WHERE ordem = 4), $2, CURRENT_TIMESTAMP, $2)
     RETURNING id`,
    [`${randomUUID()}@luz.example`, f.usuario],
  );
  const outroPlano = await inserir(client, 'planos_adesao', {
    contato_id: outroContato.id,
    modalidade: 'Recorrente',
    valor_pactuado: '200.00',
    dia_vencimento: 15,
    data_adesao: '2026-01-05T12:00:00Z',
  });
  const outraCompetencia = await inserir(client, 'competencias_recorrentes', {
    plano_adesao_id: outroPlano.id,
    competencia: '2026-01-01',
    vencimento_em: '2026-01-15',
    valor: '200.00',
    situacao: 'agendada',
  });

  await rejeita(
    client,
    () => inserir(client, 'recebimentos', recebimento(f, { plano_adesao_id: outroPlano.id, competencia_id: null })),
    '23514',
    'recebimentos_plano_pertence_ao_contato',
  );
  await rejeita(
    client,
    () => inserir(client, 'recebimentos', recebimento(f, { competencia_id: outraCompetencia.id })),
    '23514',
    'recebimentos_competencia_pertence_ao_plano',
  );
  await rejeita(
    client,
    () => inserir(client, 'recebimentos', recebimento(f, { plano_adesao_id: randomUUID(), competencia_id: null })),
    '23503',
    'recebimentos_plano_adesao_id_fkey',
  );

  // Categoria do comprovante em recebimentos deve ser comprovante_pagamento
  const arquivoAdesao = await inserir(
    client,
    'arquivos_anexos',
    arquivo({ categoria: 'comprovante_adesao', mime_type: 'application/pdf' }),
  );
  await rejeita(
    client,
    () =>
      inserir(
        client,
        'recebimentos',
        recebimento(f, {
          competencia_id: null,
          referencia_pix: null,
          comprovante_arquivo_id: arquivoAdesao.id,
        }),
      ),
    '23514',
    'recebimentos_comprovante_categoria_valida',
  );
  await rejeita(
    client,
    () =>
      inserir(
        client,
        'recebimentos',
        recebimento(f, {
          competencia_id: null,
          referencia_pix: null,
          comprovante_arquivo_id: randomUUID(),
        }),
      ),
    '23503',
    'recebimentos_comprovante_arquivo_id_fkey',
  );

  await rejeita(
    client,
    () => client.query('UPDATE recebimentos SET valor_recebido = 999.99 WHERE id = $1', [porPix.id]),
    '55000',
  );
  await rejeita(client, () => client.query('DELETE FROM recebimentos WHERE id = $1', [porPix.id]), '55000');
});

testWithDatabase('[PB-061] recibos geram sequência LUZ-00001, sanitizam snapshot e garantem imutabilidade', async (client) => {
  const f = await fixture(client);
  const r1 = await inserir(client, 'recebimentos', recebimento(f));
  const r2 = await inserir(client, 'recebimentos', recebimento(f, { competencia_id: null, valor_recebido: '50.00' }));

  const pdf1 = await inserir(
    client,
    'arquivos_anexos',
    arquivo({
      nome_original: 'recibo-1.pdf',
      mime_type: 'application/pdf',
      categoria: 'recibo_doacao',
      caminho: `recibos/${randomUUID()}.pdf`,
    }),
  );
  const pdf2 = await inserir(
    client,
    'arquivos_anexos',
    arquivo({
      nome_original: 'recibo-2.pdf',
      mime_type: 'application/pdf',
      categoria: 'recibo_doacao',
      caminho: `recibos/${randomUUID()}.pdf`,
    }),
  );
  const arquivoErrado = await inserir(
    client,
    'arquivos_anexos',
    arquivo({
      nome_original: 'adesao.pdf',
      mime_type: 'application/pdf',
      categoria: 'comprovante_adesao',
      caminho: `adesoes/${randomUUID()}.pdf`,
    }),
  );

  // Inserção sem arquivo_id (para gerar PDF com código LUZ-... e vincular uma única vez)
  const recibo1 = await inserir(client, 'recibos', {
    recebimento_id: r1.id,
    instituicao_id: f.instituicao,
    snapshot_dados: JSON.stringify(snapshotValido()),
    emitido_por: f.usuario,
  });
  assert.match(recibo1.codigo, /^LUZ-[0-9]{5,}$/);
  assert.equal(recibo1.codigo, `LUZ-${String(recibo1.numero_sequencial).padStart(5, '0')}`);
  assert.equal(recibo1.arquivo_id, null);

  // Recusar vínculo de arquivo de categoria incorreta
  await rejeita(
    client,
    () => client.query('UPDATE recibos SET arquivo_id = $1 WHERE id = $2', [arquivoErrado.id, recibo1.id]),
    '23514',
    'recibos_arquivo_pdf_valido',
  );

  // Vínculo inicial único de arquivo_id é permitido
  const vinculado = await client.query(
    'UPDATE recibos SET arquivo_id = $1 WHERE id = $2 RETURNING arquivo_id',
    [pdf1.id, recibo1.id],
  );
  assert.equal(vinculado.rows[0].arquivo_id, pdf1.id);

  // Após vinculado, qualquer UPDATE ou DELETE é bloqueado
  await rejeita(
    client,
    () => client.query('UPDATE recibos SET arquivo_id = $1 WHERE id = $2', [pdf2.id, recibo1.id]),
    '55000',
  );
  await rejeita(
    client,
    () =>
      client.query('UPDATE recibos SET snapshot_dados = $1::jsonb WHERE id = $2', [
        JSON.stringify(snapshotValido({ valorRecebido: '999.99' })),
        recibo1.id,
      ]),
    '55000',
  );
  await rejeita(client, () => client.query('DELETE FROM recibos WHERE id = $1', [recibo1.id]), '55000');

  // Segundo recibo já com PDF na inserção e numeração estritamente crescente
  const recibo2 = await inserir(client, 'recibos', {
    recebimento_id: r2.id,
    instituicao_id: f.instituicao,
    arquivo_id: pdf2.id,
    snapshot_dados: JSON.stringify(snapshotValido({ valorRecebido: '50.00' })),
    emitido_por: f.usuario,
  });
  assert.ok(recibo2.numero_sequencial > recibo1.numero_sequencial);
  assert.equal(recibo2.codigo, `LUZ-${String(recibo2.numero_sequencial).padStart(5, '0')}`);
  assert.equal(recibo2.arquivo_id, pdf2.id);

  // Unicidade 1:1 com recebimento e validações de snapshot/código
  const r3 = await inserir(client, 'recebimentos', recebimento(f, { competencia_id: null, valor_recebido: '25.00' }));
  await rejeita(
    client,
    () =>
      inserir(client, 'recibos', {
        recebimento_id: r1.id,
        instituicao_id: f.instituicao,
        snapshot_dados: JSON.stringify(snapshotValido()),
        emitido_por: f.usuario,
      }),
    '23505',
    'recibos_recebimento_unico',
  );
  await rejeita(
    client,
    () =>
      inserir(client, 'recibos', {
        recebimento_id: r3.id,
        instituicao_id: f.instituicao,
        codigo: 'LUZ-99999',
        snapshot_dados: JSON.stringify(snapshotValido()),
        emitido_por: f.usuario,
      }),
    '23514',
    'recibos_codigo_coerente',
  );
  await rejeita(
    client,
    () =>
      inserir(client, 'recibos', {
        recebimento_id: r3.id,
        instituicao_id: f.instituicao,
        snapshot_dados: JSON.stringify({}),
        emitido_por: f.usuario,
      }),
    '23514',
    'recibos_snapshot_objeto_nao_vazio',
  );
  await rejeita(
    client,
    () =>
      inserir(client, 'recibos', {
        recebimento_id: r3.id,
        instituicao_id: f.instituicao,
        snapshot_dados: JSON.stringify(snapshotValido({ senha: 'segredo-nao-permitido' })),
        emitido_por: f.usuario,
      }),
    '23514',
    'recibos_snapshot_sanitizado',
  );

  // Numeração acima de 5 dígitos não deve ser truncada pelo lpad (100000 -> LUZ-100000)
  const reciboSeisDigitos = await inserir(client, 'recibos', {
    numero_sequencial: 100000,
    recebimento_id: r3.id,
    instituicao_id: f.instituicao,
    snapshot_dados: JSON.stringify(snapshotValido({ valorRecebido: '25.00' })),
    emitido_por: f.usuario,
  });
  assert.equal(reciboSeisDigitos.numero_sequencial, 100000);
  assert.equal(reciboSeisDigitos.codigo, 'LUZ-100000');
});

testWithDatabase('[PB-061] data_pagamento é determinística em America/Sao_Paulo independente do TIME ZONE da sessão', async (client) => {
  const f = await fixture(client);
  const {
    rows: [{ hoje_sp: hojeSp, amanha_sp: amanhaSp }],
  } = await client.query(
    `SELECT
       ((CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo')::date)::text AS hoje_sp,
       (((CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo')::date) + 1)::text AS amanha_sp`,
  );

  for (const tz of ['UTC', 'Pacific/Kiritimati']) {
    await client.query(`SET LOCAL TIME ZONE '${tz}'`);

    const hojeSalvo = await inserir(
      client,
      'recebimentos',
      recebimento(f, { competencia_id: null, data_pagamento: hojeSp }),
    );
    assert.ok(hojeSalvo.id);

    await rejeita(
      client,
      () =>
        inserir(
          client,
          'recebimentos',
          recebimento(f, { competencia_id: null, data_pagamento: amanhaSp }),
        ),
      '23514',
      'recebimentos_data_pagamento_nao_futura',
    );
  }
});
