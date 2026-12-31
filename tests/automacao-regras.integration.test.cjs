const assert = require('node:assert/strict');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { testWithDatabase } = require('./helpers/postgres-test.cjs');

const SENHA_HASH = '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0';

// PB-034: catálogo e CRUD de regras de automação por evento persistidos no PostgreSQL.
testWithDatabase('[PB-034] catálogo de regras de automação por evento', async (client, t) => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  t.after(() => {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  });
  process.env.DATABASE_URL = process.env.DATABASE_URL_TEST;
  const { NextRequest } = await import('next/server.js');
  const { getPrismaClient } = await import('../src/lib/prisma.ts');
  const { SESSION_COOKIE } = await import('../src/lib/auth-service.ts');
  const service = await import('../src/lib/automation-rule-service.ts');
  const collection = await import('../src/app/api/automation-rules/route.ts');
  const member = await import('../src/app/api/automation-rules/[id]/route.ts');
  const options = await import('../src/app/api/automation-rules/options/route.ts');
  const db = getPrismaClient();
  t.after(() => db.$disconnect());
  const sql = async (q, ...args) => (await client.query(q, args)).rows;

  const [actor] = await sql(
    `INSERT INTO usuarios(nome,email,senha_hash,perfil) VALUES ('Marina Regras',$1,$2,'operador_captacao')
     RETURNING id,nome,perfil AS profile`,
    randomUUID() + '@luz.example',
    SENHA_HASH,
  );
  const token = randomBytes(32).toString('base64url');
  await sql(
    "INSERT INTO sessoes(usuario_id,token_hash,expira_em) VALUES ($1,$2,now()+interval '1 hour')",
    actor.id,
    createHash('sha256').update(token).digest('hex'),
  );
  const [site] = await sql("SELECT id FROM origens WHERE codigo='site'");
  const [manual] = await sql('SELECT id FROM origens WHERE classificacao_fixa IS NULL AND ativo ORDER BY nome LIMIT 1');
  const [stage] = await sql('SELECT id,nome FROM etapas_captacao ORDER BY ordem LIMIT 1 OFFSET 1');
  await sql('COMMIT');

  const tag = randomUUID().slice(0, 8);
  const tx = (fn) => db.$transaction(fn);
  const create = (input) => tx((t) => service.createAutomationRule(t, actor, input));
  const base = (overrides = {}) => ({
    name: `Boas-vindas ${tag}`,
    event: 'cadastro',
    originId: null,
    classification: 'inbound',
    stageId: null,
    delayMinutes: 0,
    subject: 'Olá, {{nome}}',
    body: 'Obrigado por conhecer a Luz da Esperança.',
    ...overrides,
  });

  async function execution(ruleId, status = 'agendada', version = 1) {
    const [c] = await sql(
      `INSERT INTO contatos(tipo_pessoa,nome,email,origem_id,classificacao,etapa_captacao_id,responsavel_id,data_cadastro,criado_por)
       VALUES ('PF','Contato ' || $3,$1,(SELECT id FROM origens WHERE codigo='site'),'inbound',(SELECT id FROM etapas_captacao WHERE ordem=1),$2,CURRENT_TIMESTAMP,$2)
       RETURNING id`,
      randomUUID() + '@luz.example',
      actor.id,
      tag,
    );
    const [e] = await sql(
      `INSERT INTO eventos_dominio(tipo,agregado_tipo,agregado_id,contato_id,ator_tipo,ator_id,payload,correlacao_id)
       VALUES ('contato.cadastrado','contato',$1,$1,'usuario',$2,'{}'::jsonb,$3) RETURNING id`,
      c.id,
      actor.id,
      randomUUID(),
    );
    const terminal = {
      bloqueada: ", bloqueada_em=now(), motivo_status='opt_out'",
      cancelada: ", cancelada_em=now(), motivo_status='saida_cadencia'",
      falha: ", falhou_em=now(), motivo_status='erro'",
    };
    const [x] = await sql(
      `INSERT INTO automacao_execucoes(regra_id,versao_regra,evento_id,contato_id,correlacao_id,agendado_para)
       VALUES ($1,$2,$3,$4,$5,now()+interval '1 day') RETURNING id`,
      ruleId,
      version,
      e.id,
      c.id,
      randomUUID(),
    );
    if (terminal[status])
      await sql(`UPDATE automacao_execucoes SET status=$2${terminal[status]} WHERE id=$1`, x.id, status);
    await sql('COMMIT');
    return x.id;
  }

  await t.test('cria regras em rascunho por evento com gatilho, filtros e atraso', async () => {
    const welcome = await create(base({ originId: site.id }));
    assert.equal(welcome.status, 'rascunho');
    assert.equal(welcome.version, 1);
    assert.equal(welcome.eventLabel, 'Cadastro');
    assert.equal(welcome.originName !== null, true);
    assert.equal(welcome.updatedByName, 'Marina Regras');
    assert.equal(welcome.executions.total, 0);

    const followUp = await create(
      base({
        name: `Acompanhamento ${tag}`,
        event: 'entrada_etapa',
        classification: null,
        stageId: stage.id,
        delayMinutes: 1440,
      }),
    );
    assert.equal(followUp.stageName, stage.nome);
    assert.equal(followUp.delayMinutes, 1440);
    await create(base({ name: `Agradecimento ${tag}`, event: 'contribuicao', classification: null }));

    const [audit] = await sql(
      "SELECT acao FROM eventos_auditoria WHERE entidade_tipo='regra_automacao' AND entidade_id=$1",
      welcome.id,
    );
    assert.equal(audit.acao, 'automacao.regra_criada');
  });

  await t.test('catálogo filtra por evento, situação e busca com ordenação estável', async () => {
    const all = await service.listAutomationRules(db, { q: tag });
    assert.deepEqual(
      all.map((r) => r.event),
      ['cadastro', 'contribuicao', 'entrada_etapa'],
    );
    const stageRules = await service.listAutomationRules(db, { event: 'entrada_etapa', q: tag });
    assert.deepEqual(
      stageRules.map((r) => r.name),
      [`Acompanhamento ${tag}`],
    );
    assert.equal((await service.listAutomationRules(db, { status: 'ativa', q: tag })).length, 0);
    assert.equal((await service.listAutomationRules(db, { event: '', status: '  ', q: tag })).length, 3);
    await assert.rejects(service.listAutomationRules(db, { event: 'pagamento' }), {
      status: 400,
      code: 'INVALID_EVENT',
    });
    await assert.rejects(service.listAutomationRules(db, { status: 'excluida' }), { code: 'INVALID_STATUS' });
  });

  await t.test('valida gatilho, filtros de etapa/origem e atraso', async () => {
    const cases = [
      [{ event: 'pagamento' }, 'INVALID_EVENT'],
      [{ stageId: stage.id }, 'INVALID_STAGE'],
      [{ event: 'entrada_etapa', stageId: randomUUID() }, 'INVALID_STAGE'],
      [{ originId: 'nao-e-uuid' }, 'INVALID_ORIGIN'],
      [{ originId: randomUUID() }, 'INVALID_ORIGIN'],
      [{ originId: site.id, classification: 'outbound' }, 'INVALID_CLASSIFICATION'],
      [{ classification: 'ambas' }, 'INVALID_CLASSIFICATION'],
      [{ delayMinutes: -1 }, 'INVALID_DELAY'],
      [{ delayMinutes: 1.5 }, 'INVALID_DELAY'],
      [{ delayMinutes: 525601 }, 'INVALID_DELAY'],
      [{ name: '   ' }, 'INVALID_RULE'],
      [{ subject: 'x'.repeat(181) }, 'INVALID_RULE'],
    ];
    for (const [overrides, code] of cases)
      await assert.rejects(create(base(overrides)), { status: 400, code }, JSON.stringify(overrides));
    const ok = await create(
      base({ name: `Manual ${tag}`, originId: manual.id, classification: 'outbound', event: 'contribuicao' }),
    );
    assert.equal(ok.classification, 'outbound');
  });

  await t.test('edição com versão otimista; regra ativa volta a rascunho e cancela pendentes', async () => {
    const rule = await create(base({ name: `Edição ${tag}` }));
    await sql(
      "UPDATE regras_automacao SET status='ativa', ativada_em=now(), ativada_por_id=$2 WHERE id=$1",
      rule.id,
      actor.id,
    );
    await sql('COMMIT');
    const pending = await execution(rule.id);
    const sent = await execution(rule.id, 'cancelada');

    await assert.rejects(
      tx((t) => service.updateAutomationRule(t, actor, rule.id, { ...base(), expectedVersion: 7 })),
      { status: 409, code: 'VERSION_CONFLICT' },
    );
    await assert.rejects(
      tx((t) => service.updateAutomationRule(t, actor, rule.id, base())),
      {
        code: 'INVALID_VERSION',
      },
    );
    const result = await tx((t) =>
      service.updateAutomationRule(t, actor, rule.id, {
        ...base({ name: `Edição ${tag} v2`, delayMinutes: 60 }),
        expectedVersion: 1,
      }),
    );
    assert.equal(result.rule.version, 2);
    assert.equal(result.rule.status, 'rascunho');
    assert.equal(result.rule.activatedAt, null);
    assert.equal(result.returnedToDraft, true);
    assert.equal(result.cancelledExecutions, 1);
    const [p] = await sql('SELECT status,motivo_status FROM automacao_execucoes WHERE id=$1', pending);
    assert.deepEqual(p, { status: 'cancelada', motivo_status: 'regra_editada' });
    const trail = await sql(
      'SELECT status_novo FROM automacao_execucao_transicoes WHERE execucao_id=$1 ORDER BY status_novo',
      pending,
    );
    assert.deepEqual(
      trail.map((r) => r.status_novo),
      ['agendada', 'cancelada'],
    );
    const [s] = await sql('SELECT status FROM automacao_execucoes WHERE id=$1', sent);
    assert.equal(s.status, 'cancelada');

    // Regra pausada editada permanece pausada.
    await sql("UPDATE regras_automacao SET status='pausada', pausada_em=now() WHERE id=$1", rule.id);
    await sql('COMMIT');
    const paused = await tx((t) =>
      service.updateAutomationRule(t, actor, rule.id, { ...base({ name: `Edição ${tag} v3` }), expectedVersion: 2 }),
    );
    assert.equal(paused.rule.status, 'pausada');
    assert.equal(paused.returnedToDraft, false);
  });

  await t.test('detalhe exibe histórico resumido; exclusão só para rascunho sem execuções', async () => {
    const rule = await create(base({ name: `Histórico ${tag}` }));
    const ids = [await execution(rule.id), await execution(rule.id, 'bloqueada'), await execution(rule.id, 'falha')];
    const detail = await service.getAutomationRule(db, rule.id);
    assert.equal(detail.rule.executions.total, 3);
    assert.equal(detail.rule.executions.byStatus.agendada, 1);
    assert.equal(detail.rule.executions.byStatus.bloqueada, 1);
    assert.equal(detail.rule.executions.byStatus.falha, 1);
    assert.ok(detail.rule.executions.lastExecutionAt);
    assert.deepEqual(detail.recentExecutions.map((e) => e.id).sort(), [...ids].sort());
    const blocked = detail.recentExecutions.find((e) => e.status === 'bloqueada');
    assert.equal(blocked.reason, 'opt_out');
    assert.match(blocked.contactName, /Contato/);
    const listed = (await service.listAutomationRules(db, { q: `Histórico ${tag}` }))[0];
    assert.equal(listed.executions.total, 3);

    await assert.rejects(
      tx((t) => service.deleteAutomationRule(t, actor, rule.id)),
      { status: 409, code: 'RULE_HAS_EXECUTIONS' },
    );
    const draft = await create(base({ name: `Descartável ${tag}` }));
    await tx((t) => service.deleteAutomationRule(t, actor, draft.id));
    await assert.rejects(service.getAutomationRule(db, draft.id), { status: 404 });
    await assert.rejects(service.getAutomationRule(db, 'nao-e-uuid'), { status: 400, code: 'INVALID_RULE_ID' });
  });

  await t.test('rotas: sessão, opções, idempotência, erros e 404', async () => {
    const req = (url, { method = 'GET', body, auth = true, key } = {}) => {
      const headers = {};
      if (auth) headers.cookie = `${SESSION_COOKIE}=${token}`;
      if (key) headers['idempotency-key'] = key;
      if (body) headers['content-type'] = 'application/json';
      return new NextRequest('http://localhost' + url, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
      });
    };
    const json = async (res) => ({ status: res.status, data: await res.json() });
    const params = (id) => ({ params: Promise.resolve({ id }) });

    assert.equal((await collection.GET(req('/api/automation-rules', { auth: false }))).status, 401);
    const opts = await json(await options.GET(req('/api/automation-rules/options')));
    assert.equal(opts.status, 200);
    assert.deepEqual(
      opts.data.events.map((e) => e.id),
      ['cadastro', 'entrada_etapa', 'contribuicao'],
    );
    assert.ok(opts.data.origins.some((o) => o.id === site.id && o.fixedClassification === 'inbound'));
    assert.ok(opts.data.stages.length >= 2);

    const key = randomUUID();
    const body = base({ name: `Rota ${tag}`, event: 'contribuicao', classification: null });
    const first = await json(await collection.POST(req('/api/automation-rules', { method: 'POST', body, key })));
    assert.equal(first.status, 201);
    const replay = await json(await collection.POST(req('/api/automation-rules', { method: 'POST', body, key })));
    assert.deepEqual(replay.data.rule.id, first.data.rule.id);
    assert.equal((await service.listAutomationRules(db, { q: `Rota ${tag}` })).length, 1);

    const bad = await json(
      await collection.POST(req('/api/automation-rules', { method: 'POST', body: { ...body, delayMinutes: -5 } })),
    );
    assert.deepEqual([bad.status, bad.data.code], [400, 'INVALID_DELAY']);
    const filtered = await json(
      await collection.GET(req(`/api/automation-rules?event=contribuicao&q=${encodeURIComponent('Rota ' + tag)}`)),
    );
    assert.deepEqual(
      filtered.data.rules.map((r) => r.id),
      [first.data.rule.id],
    );
    assert.equal((await collection.GET(req('/api/automation-rules?event=xyz'))).status, 400);

    const id = first.data.rule.id;
    const detail = await json(await member.GET(req('/api/automation-rules/' + id), params(id)));
    assert.equal(detail.data.rule.name, `Rota ${tag}`);
    assert.deepEqual(detail.data.recentExecutions, []);
    const patched = await json(
      await member.PATCH(
        req('/api/automation-rules/' + id, {
          method: 'PATCH',
          body: { ...body, subject: 'Obrigado, {{nome}}!', expectedVersion: 1 },
        }),
        params(id),
      ),
    );
    assert.equal(patched.status, 200);
    assert.equal(patched.data.rule.version, 2);
    const stale = await json(
      await member.PATCH(
        req('/api/automation-rules/' + id, { method: 'PATCH', body: { ...body, expectedVersion: 1 } }),
        params(id),
      ),
    );
    assert.deepEqual([stale.status, stale.data.code], [409, 'VERSION_CONFLICT']);
    assert.equal((await member.GET(req('/api/automation-rules/x'), params('x'))).status, 400);
    const missing = randomUUID();
    assert.equal((await member.GET(req('/api/automation-rules/' + missing), params(missing))).status, 404);
    const removed = await json(
      await member.DELETE(req('/api/automation-rules/' + id, { method: 'DELETE' }), params(id)),
    );
    assert.equal(removed.status, 200);
    assert.equal((await member.GET(req('/api/automation-rules/' + id), params(id))).status, 404);
  });
});
