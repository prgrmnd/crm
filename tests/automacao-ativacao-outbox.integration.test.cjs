const assert = require('node:assert/strict');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { testWithDatabase } = require('./helpers/postgres-test.cjs');

const SENHA_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0';

// PB-036 (Issue #95): ativação explícita não retroativa, consumo idempotente da
// caixa_saida e cancelamento automático em saída da cadência (PB-015) e opt-out (PB-011).
testWithDatabase('[PB-036] ativação não retroativa, Outbox idempotente e cancelamentos', async (client, t) => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  t.after(() => {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  });
  process.env.DATABASE_URL = process.env.DATABASE_URL_TEST;

  const { NextRequest } = await import('next/server.js');
  const { getPrismaClient } = await import('../src/lib/prisma.ts');
  const { SESSION_COOKIE } = await import('../src/lib/auth-service.ts');
  const ruleService = await import('../src/lib/automation-rule-service.ts');
  const engine = await import('../src/lib/automation-engine-service.ts');
  const statusRoute = await import('../src/app/api/automation-rules/[id]/status/route.ts');
  const contactService = await import('../src/lib/contact-service.ts');
  const lossService = await import('../src/lib/loss-service.ts');
  const { lossCivilDate } = await import('../src/lib/loss-dates.mjs');
  const { runWorkerCycle } = await import('../src/lib/worker-service.ts');

  const db = getPrismaClient();
  const sql = async (q, ...args) => (await client.query(q, args)).rows;

  const [actor] = await sql(
    `INSERT INTO usuarios(nome,email,senha_hash,perfil) VALUES ('Enzo Automacao',$1,$2,'administrador')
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
  const [site] = await sql("SELECT id,nome FROM origens WHERE codigo='site'");
  const [stage1] = await sql('SELECT id,codigo,nome FROM etapas_captacao WHERE ordem=1');
  const [stage2] = await sql('SELECT id,codigo,nome FROM etapas_captacao WHERE ordem=2');
  await sql('COMMIT');

  const createdContactIds = [];
  const createdRuleIds = [];
  const createdEventIds = [];

  // Cleanup seguro: sem DISABLE TRIGGER USER e sem DELETE físico em tabelas protegidas.
  t.after(async () => {
    for (const evId of createdEventIds) {
      await db.$executeRaw`
        UPDATE caixa_saida
        SET situacao = 'publicado',
            publicado_em = COALESCE(publicado_em, CURRENT_TIMESTAMP),
            bloqueado_ate = NULL
        WHERE evento_id = ${evId}::uuid
          AND situacao IN ('pendente', 'processando', 'falhou')
      `;
    }
    if (createdRuleIds.length) {
      await db.$executeRaw`
        UPDATE automacao_execucoes
        SET status = 'cancelada',
            cancelada_em = CURRENT_TIMESTAMP,
            motivo_status = 'limpeza_teste'
        WHERE regra_id = ANY(${createdRuleIds}::uuid[])
          AND status = 'agendada'
      `;
      await db.regraAutomacao.updateMany({
        where: { id: { in: createdRuleIds }, status: 'ativa' },
        data: { status: 'pausada', pausadaEm: new Date() },
      });
      await db.regraAutomacao.deleteMany({
        where: { id: { in: createdRuleIds }, execucoes: { none: {} } },
      });
    }
    await db.$executeRaw`
      UPDATE fila_trabalhos
      SET situacao = 'cancelado',
          cancelado_em = CURRENT_TIMESTAMP,
          reservado_por = NULL,
          reservado_em = NULL,
          lease_ate = NULL,
          lease_token = NULL
      WHERE fila IN ('outbox', 'automacoes')
        AND evento_dominio_id = ANY(${createdEventIds}::uuid[])
        AND situacao IN ('pendente', 'processando')
    `;
    await db.$executeRaw`
      DELETE FROM fila_trabalhos
      WHERE evento_dominio_id = ANY(${createdEventIds}::uuid[])
    `;
    await db.requisicaoIdempotente.deleteMany({ where: { usuarioId: actor.id } });
    await db.sessao.deleteMany({ where: { usuarioId: actor.id } });
    if (createdContactIds.length) {
      await db.contato.updateMany({
        where: { id: { in: createdContactIds } },
        data: { excluidoEm: new Date() },
      });
    }
    await db.usuario.update({ where: { id: actor.id }, data: { ativo: false } });
    await db.$disconnect();
  });

  const tag = randomUUID().slice(0, 8);
  const tx = (fn) => db.$transaction(fn);
  const sentEmails = [];
  const mockEmailProvider = {
    driver: 'console',
    async send(message) {
      sentEmails.push(message);
      return {
        driver: 'console',
        providerMessageId: `mock-${randomUUID().slice(0, 8)}`,
        acceptedAt: new Date().toISOString(),
        simulated: true,
      };
    },
  };

  const callStatus = (id, body, { key, auth = true } = {}) => {
    const corr = randomUUID();
    const headers = { 'content-type': 'application/json', 'x-correlation-id': corr };
    if (auth) headers.cookie = `${SESSION_COOKIE}=${token}`;
    if (key) headers['idempotency-key'] = key;
    const req = new NextRequest(`http://localhost/api/automation-rules/${id}/status`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify(body),
    });
    return statusRoute.PATCH(req, { params: Promise.resolve({ id }) }).then((res) => ({ res, corr }));
  };

  async function createRule(overrides = {}) {
    const rule = await tx((tClient) =>
      ruleService.createAutomationRule(tClient, actor, {
        name: `Regra PB036 ${tag} ${randomUUID().slice(0, 4)}`,
        event: 'cadastro',
        originId: site.id,
        classification: 'inbound',
        stageId: null,
        delayMinutes: 0,
        subject: 'Bem-vindo(a), {{nome}}!',
        body: 'Olá {{nome}}, recebemos seu cadastro via {{origem}}.',
        ...overrides,
      }),
    );
    createdRuleIds.push(rule.id);
    return rule;
  }

  async function createContact(nameSuffix) {
    const contact = await tx((tClient) =>
      contactService.createContactInDatabase(
        tClient,
        actor,
        {
          name: `Contato ${nameSuffix} ${tag}`,
          type: 'PF',
          email: `pb036.${nameSuffix}.${randomUUID().slice(0, 8)}@luz.example`,
          origin: site.nome,
          funnel: 'Inbound',
          stage: 0,
        },
        randomUUID(),
      ),
    );
    createdContactIds.push(contact.id);
    const events = await sql(
      'SELECT id, tipo, criado_em FROM eventos_dominio WHERE contato_id=$1 ORDER BY criado_em ASC',
      contact.id,
    );
    for (const ev of events) createdEventIds.push(ev.id);
    return { contact, events };
  }

  await t.test('PATCH /api/automation-rules/:id/status: UUID estrito, versão otimista, idempotência e cabeçalhos', async () => {
    const rule = await createRule({ name: `Status API ${tag}` });
    const ruleB = await createRule({ name: `Status API B ${tag}` });

    // UUID inválido antes da idempotência
    const invalidKey = randomUUID();
    const { res: badId, corr: badCorr } = await callStatus(
      '00000000-0000-0000-0000-000000000000',
      { status: 'ativa', expectedVersion: 1 },
      { key: invalidKey },
    );
    assert.equal(badId.status, 400);
    assert.equal(badId.headers.get('cache-control'), 'private, no-store');
    assert.equal(badId.headers.get('x-correlation-id'), badCorr);
    assert.equal(await db.requisicaoIdempotente.count({ where: { chave: invalidKey } }), 0);

    // Rascunho não pode ser pausado -> 409
    const { res: pauseDraft } = await callStatus(rule.id, { status: 'pausada', expectedVersion: 1 });
    assert.equal(pauseDraft.status, 409);
    assert.equal((await pauseDraft.json()).code, 'INVALID_STATUS_TRANSITION');

    // Conflito de versão -> 409
    const { res: staleVer } = await callStatus(rule.id, { status: 'ativa', expectedVersion: 99 });
    assert.equal(staleVer.status, 409);
    assert.equal((await staleVer.json()).code, 'VERSION_CONFLICT');

    // Ativação idempotente + replay + conflito + isolamento por :id
    const key = randomUUID();
    const { res: first, corr: firstCorr } = await callStatus(
      rule.id,
      { status: 'ativa', expectedVersion: 1 },
      { key },
    );
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('cache-control'), 'private, no-store');
    assert.equal(first.headers.get('x-correlation-id'), firstCorr);
    const firstJson = await first.json();
    assert.equal(firstJson.rule.status, 'ativa');
    assert.equal(firstJson.rule.version, 2);
    assert.ok(firstJson.rule.activatedAt);

    const { res: replay, corr: replayCorr } = await callStatus(
      rule.id,
      { status: 'ativa', expectedVersion: 1 },
      { key },
    );
    assert.equal(replay.status, 200);
    assert.equal(replay.headers.get('cache-control'), 'private, no-store');
    assert.equal(replay.headers.get('x-correlation-id'), replayCorr);
    assert.deepEqual(await replay.json(), firstJson);

    const { res: conflict } = await callStatus(
      rule.id,
      { status: 'pausada', expectedVersion: 1 },
      { key },
    );
    assert.equal(conflict.status, 409);

    // Mesma chave em outra regra ativa a regra B independentemente
    const { res: otherRule } = await callStatus(
      ruleB.id,
      { status: 'ativa', expectedVersion: 1 },
      { key },
    );
    assert.equal(otherRule.status, 200);
    assert.equal((await otherRule.json()).rule.id, ruleB.id);

    // Pausa as duas regras para não interferir nos subtestes seguintes
    await callStatus(rule.id, { status: 'pausada', expectedVersion: 2 });
    await callStatus(ruleB.id, { status: 'pausada', expectedVersion: 2 });
  });

  await t.test('ativação estritamente não retroativa: contatos legados não disparam; novos disparam idempotentemente via Outbox e Worker', async () => {
    const rule = await createRule({ name: `NaoRetro ${tag}`, delayMinutes: 0 });

    // 1. Contato legado cadastrado ANTES da ativação da regra
    const legacy = await createContact('legado');
    assert.ok(legacy.events.length >= 1);

    // 2. Ativa a regra explicitamente APÓS o cadastro legado
    const { res: actRes } = await callStatus(rule.id, {
      status: 'ativa',
      expectedVersion: 1,
    });
    assert.equal(actRes.status, 200);
    const activatedRule = (await actRes.json()).rule;
    assert.ok(activatedRule.activatedAt);

    // 3. Novo contato cadastrado APÓS a ativação
    const fresh = await createContact('novo');
    const freshEvent = fresh.events.find((e) => e.tipo === 'captacao.pos_cadastro_concluido');
    assert.ok(freshEvent);

    // 4. Ciclo do worker: Outbox -> fila durável -> automacao_execucoes -> envio real via EmailProvider
    const cycle1 = await runWorkerCycle(db, {
      workerId: `worker-pb036-${tag}`,
      queues: ['outbox', 'automacoes'],
      batchSize: 40,
      enableCampaignScheduler: false,
      enableImportScheduler: false,
      enableDelinquencyScheduler: false,
      emailProvider: mockEmailProvider,
    });
    assert.ok(cycle1.outbox.published >= 2);

    // Contato legado NUNCA recebeu execução retroativa!
    const legacyExecs = await sql(
      'SELECT id, status FROM automacao_execucoes WHERE regra_id=$1 AND contato_id=$2',
      rule.id,
      legacy.contact.id,
    );
    assert.equal(legacyExecs.length, 0);

    // Novo contato recebeu exatamente 1 execução e foi enviada pelo worker!
    const freshExecs = await sql(
      'SELECT id, status, envio_id FROM automacao_execucoes WHERE regra_id=$1 AND contato_id=$2',
      rule.id,
      fresh.contact.id,
    );
    assert.equal(freshExecs.length, 1);
    assert.equal(freshExecs[0].status, 'enviada');
    assert.ok(freshExecs[0].envio_id);

    const [envio] = await sql(
      'SELECT origem_tipo, estado, assunto, email_destino FROM envios WHERE id=$1',
      freshExecs[0].envio_id,
    );
    assert.equal(envio.origem_tipo, 'automacao');
    assert.equal(envio.estado, 'aceito');
    assert.match(envio.assunto, /Contato novo/);
    assert.equal(sentEmails.some((m) => m.to === envio.email_destino), true);

    // 5. Reconsumo concorrente/repetido do mesmo evento respeita UNIQUE (regra_id, evento_id, contato_id)
    const [evRow] = await sql('SELECT * FROM eventos_dominio WHERE id=$1', freshEvent.id);
    const replayPayload = {
      id: evRow.id,
      tipo: evRow.tipo,
      contatoId: evRow.contato_id,
      correlacaoId: evRow.correlacao_id,
      criadoEm: evRow.criado_em,
      payload: evRow.payload,
    };
    const [dup1, dup2] = await Promise.all([
      engine.consumeAutomationDomainEvent(db, replayPayload),
      engine.consumeAutomationDomainEvent(db, replayPayload),
    ]);
    assert.equal(dup1.scheduledCount, 0);
    assert.equal(dup2.scheduledCount, 0);
    assert.equal(dup1.deduplicatedCount, 1);
    assert.equal(dup2.deduplicatedCount, 1);

    // 6. Pausa e reativa: eventos durante a pausa não são disparados retroativamente
    await callStatus(rule.id, { status: 'pausada', expectedVersion: 2 });
    const duringPause = await createContact('pausa');
    await callStatus(rule.id, { status: 'ativa', expectedVersion: 3 });
    await runWorkerCycle(db, {
      workerId: `worker-pb036-pause-${tag}`,
      queues: ['outbox', 'automacoes'],
      batchSize: 40,
      enableCampaignScheduler: false,
      enableImportScheduler: false,
      enableDelinquencyScheduler: false,
      emailProvider: mockEmailProvider,
    });
    const pauseExecs = await sql(
      'SELECT id FROM automacao_execucoes WHERE regra_id=$1 AND contato_id=$2',
      rule.id,
      duringPause.contact.id,
    );
    assert.equal(pauseExecs.length, 0);

    await callStatus(rule.id, { status: 'pausada', expectedVersion: 4 });
  });

  await t.test('saída da cadência (PB-015) cancela disparos pendentes preservando enviados e registra trilha', async () => {
    const immediateRule = await createRule({
      name: `Imediata Cadencia ${tag}`,
      event: 'cadastro',
      delayMinutes: 0,
    });
    const delayedRule = await createRule({
      name: `Atrasada Etapa ${tag}`,
      event: 'entrada_etapa',
      stageId: stage2.id,
      delayMinutes: 1440,
    });
    await callStatus(immediateRule.id, { status: 'ativa', expectedVersion: 1 });
    await callStatus(delayedRule.id, { status: 'ativa', expectedVersion: 1 });

    const { contact } = await createContact('cadencia');
    // Processa o cadastro (imediata -> enviada)
    await runWorkerCycle(db, {
      workerId: `worker-pb036-cad1-${tag}`,
      queues: ['outbox', 'automacoes'],
      batchSize: 40,
      enableCampaignScheduler: false,
      enableImportScheduler: false,
      enableDelinquencyScheduler: false,
      emailProvider: mockEmailProvider,
    });

    // Move contato para etapa 2 -> gera evento captacao.etapa_alterada -> agenda execução futura (atraso 24h)
    const currentBeforeMove = await db.contato.findUniqueOrThrow({ where: { id: contact.id } });
    await tx((tClient) =>
      contactService.moveContactStageInDatabase(
        tClient,
        actor,
        contact.id,
        { stage: 1, note: 'Avanço para acompanhamento', expectedVersion: currentBeforeMove.versao },
        randomUUID(),
      ),
    );
    const stageEvents = await sql(
      "SELECT id FROM eventos_dominio WHERE contato_id=$1 AND tipo='captacao.etapa_alterada'",
      contact.id,
    );
    for (const ev of stageEvents) createdEventIds.push(ev.id);

    await runWorkerCycle(db, {
      workerId: `worker-pb036-cad2-${tag}`,
      queues: ['outbox', 'automacoes'],
      batchSize: 40,
      enableCampaignScheduler: false,
      enableImportScheduler: false,
      enableDelinquencyScheduler: false,
      emailProvider: mockEmailProvider,
    });

    const [sentBefore] = await sql(
      'SELECT id, status FROM automacao_execucoes WHERE regra_id=$1 AND contato_id=$2',
      immediateRule.id,
      contact.id,
    );
    const [pendingBefore] = await sql(
      'SELECT id, status FROM automacao_execucoes WHERE regra_id=$1 AND contato_id=$2',
      delayedRule.id,
      contact.id,
    );
    assert.equal(sentBefore.status, 'enviada');
    assert.equal(pendingBefore.status, 'agendada');

    // Executa saída da cadência (PB-015)
    const currentBeforeExit = await db.contato.findUniqueOrThrow({ where: { id: contact.id } });
    await tx((tClient) =>
      lossService.updateLossLifecycle(
        tClient,
        actor,
        contact.id,
        {
          action: 'exit',
          reasonCode: 'sem_retorno',
          exitDate: lossCivilDate(new Date()),
          version: currentBeforeExit.versao,
        },
        randomUUID(),
      ),
    );
    const exitEvents = await sql(
      "SELECT id FROM eventos_dominio WHERE contato_id=$1 AND tipo='captacao.saida_cadencia'",
      contact.id,
    );
    assert.equal(exitEvents.length, 1);
    createdEventIds.push(exitEvents[0].id);

    // Pendente foi cancelada com cancelada_por_evento_id; enviada permanece intacta
    const [sentAfter] = await sql('SELECT status FROM automacao_execucoes WHERE id=$1', sentBefore.id);
    const [cancelledAfter] = await sql(
      'SELECT status, motivo_status, cancelada_por_evento_id FROM automacao_execucoes WHERE id=$1',
      pendingBefore.id,
    );
    assert.equal(sentAfter.status, 'enviada');
    assert.equal(cancelledAfter.status, 'cancelada');
    assert.equal(cancelledAfter.motivo_status, 'saida_cadencia');
    assert.equal(cancelledAfter.cancelada_por_evento_id, exitEvents[0].id);

    const transitions = await sql(
      'SELECT status_anterior, status_novo, evento_gatilho_id FROM automacao_execucao_transicoes WHERE execucao_id=$1 ORDER BY criado_em ASC, id ASC',
      pendingBefore.id,
    );
    assert.deepEqual(
      transitions.map((tr) => [tr.status_anterior, tr.status_novo]),
      [
        [null, 'agendada'],
        ['agendada', 'cancelada'],
      ],
    );
    assert.equal(transitions[1].evento_gatilho_id, exitEvents[0].id);

    await callStatus(immediateRule.id, { status: 'pausada', expectedVersion: 2 });
    await callStatus(delayedRule.id, { status: 'pausada', expectedVersion: 2 });
  });

  await t.test('opt-out (PB-011) cancela disparos pendentes e pausa de regra cancela agendados', async () => {
    const delayedRule = await createRule({
      name: `Atrasada OptOut ${tag}`,
      event: 'cadastro',
      delayMinutes: 1440,
    });
    await callStatus(delayedRule.id, { status: 'ativa', expectedVersion: 1 });

    const { contact: optOutContact } = await createContact('optout');
    const { contact: pauseContact } = await createContact('pausaregra');

    await runWorkerCycle(db, {
      workerId: `worker-pb036-opt1-${tag}`,
      queues: ['outbox', 'automacoes'],
      batchSize: 40,
      enableCampaignScheduler: false,
      enableImportScheduler: false,
      enableDelinquencyScheduler: false,
      emailProvider: mockEmailProvider,
    });

    const [optExecBefore] = await sql(
      'SELECT id, status FROM automacao_execucoes WHERE regra_id=$1 AND contato_id=$2',
      delayedRule.id,
      optOutContact.id,
    );
    const [pauseExecBefore] = await sql(
      'SELECT id, status FROM automacao_execucoes WHERE regra_id=$1 AND contato_id=$2',
      delayedRule.id,
      pauseContact.id,
    );
    assert.equal(optExecBefore.status, 'agendada');
    assert.equal(pauseExecBefore.status, 'agendada');

    // Registra opt-out (PB-011)
    await tx((tClient) =>
      contactService.createResponseInDatabase(
        tClient,
        actor,
        optOutContact.id,
        { classificacao: 'descadastro', conteudo: 'Não deseja mais receber e-mails.' },
        randomUUID(),
      ),
    );
    const optOutEvents = await sql(
      "SELECT id FROM eventos_dominio WHERE contato_id=$1 AND tipo='comunicacao.descadastro'",
      optOutContact.id,
    );
    assert.equal(optOutEvents.length, 1);
    createdEventIds.push(optOutEvents[0].id);

    const [optExecAfter] = await sql(
      'SELECT status, motivo_status, cancelada_por_evento_id FROM automacao_execucoes WHERE id=$1',
      optExecBefore.id,
    );
    assert.equal(optExecAfter.status, 'cancelada');
    assert.equal(optExecAfter.motivo_status, 'opt_out');
    assert.equal(optExecAfter.cancelada_por_evento_id, optOutEvents[0].id);

    // Pausa da regra cancela o disparo pendente do outro contato
    const { res: pauseRes } = await callStatus(delayedRule.id, {
      status: 'pausada',
      expectedVersion: 2,
    });
    assert.equal(pauseRes.status, 200);
    const pauseJson = await pauseRes.json();
    assert.equal(pauseJson.cancelledExecutions, 1);

    const [pauseExecAfter] = await sql(
      'SELECT status, motivo_status FROM automacao_execucoes WHERE id=$1',
      pauseExecBefore.id,
    );
    assert.equal(pauseExecAfter.status, 'cancelada');
    assert.equal(pauseExecAfter.motivo_status, 'regra_pausada');
  });
});
