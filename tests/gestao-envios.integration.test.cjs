const assert = require('node:assert/strict');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { testWithDatabase } = require('./helpers/postgres-test.cjs');

const SENHA_HASH = '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0';
const week = 7 * 86400000;
const start = Date.UTC(new Date().getUTCFullYear() + 2, 0, 1, 12);
const at = (n = 0) => new Date(start + n * week);
const hour = 3600000;

// PB-027: painel de envios e recorrências com pausar, retomar e cancelar.
// Os registros são imutáveis e ficam no banco descartável de testes.
testWithDatabase('[PB-027] gestão de envios e recorrências', async (client, t) => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  t.after(() => {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  });
  process.env.DATABASE_URL = process.env.DATABASE_URL_TEST;
  const { NextRequest } = await import('next/server.js');
  const { getPrismaClient } = await import('../src/lib/prisma.ts');
  const { SESSION_COOKIE } = await import('../src/lib/auth-service.ts');
  const { changeCampaign } = await import('../src/lib/campaign-lifecycle.ts');
  const { executeDueCampaign } = await import('../src/lib/campaign-execution.ts');
  const { changeSchedule, listScheduledSends } = await import('../src/lib/campaign-schedule-service.ts');
  const collection = await import('../src/app/api/campaigns/schedules/route.ts');
  const member = await import('../src/app/api/campaigns/schedules/[id]/route.ts');
  const db = getPrismaClient();
  t.after(() => db.$disconnect());
  const sql = async (q, ...args) => (await client.query(q, args)).rows;

  async function user(perfil = 'operador_captacao') {
    const [u] = await sql(
      `INSERT INTO usuarios(nome,email,senha_hash,perfil) VALUES ($1,$2,$3,$4) RETURNING id,nome,perfil AS profile`,
      'Usuário ' + perfil,
      randomUUID() + '@luz.example',
      SENHA_HASH,
      perfil,
    );
    const token = randomBytes(32).toString('base64url');
    await sql(
      "INSERT INTO sessoes(usuario_id,token_hash,expira_em) VALUES ($1,$2,now()+interval '1 hour')",
      u.id,
      createHash('sha256').update(token).digest('hex'),
    );
    return { ...u, token };
  }
  const actor = await user();
  const other = await user();
  const admin = await user('administrador');
  await sql('COMMIT');

  const change = (input, who = actor) => db.$transaction((tx) => changeCampaign(tx, who, input));
  const schedule = (campaignId, input, now = new Date(), who = actor) =>
    db.$transaction((tx) => changeSchedule(tx, who, campaignId, input, randomUUID(), now));

  async function fixture({ count = 1, once = false, activate = true, subject = 'Boletim ' + randomUUID() } = {}) {
    const [{ id: listId }] = await sql(
      'INSERT INTO listas_contatos(nome,criado_por_id) VALUES ($1,$2) RETURNING id',
      randomUUID(),
      actor.id,
    );
    for (let i = 0; i < count; i++) {
      const [c] = await sql(
        `INSERT INTO contatos(tipo_pessoa,nome,email,origem_id,classificacao,etapa_captacao_id,responsavel_id,data_cadastro,criado_por)
        VALUES ('PF','Contato',$1,(SELECT id FROM origens WHERE codigo='site'),'inbound',(SELECT id FROM etapas_captacao WHERE ordem=1),$2,CURRENT_TIMESTAMP,$2) RETURNING id`,
        randomUUID() + '@luz.example',
        actor.id,
      );
      await sql(
        'INSERT INTO listas_contatos_vinculos(lista_id,contato_id,adicionado_por_id) VALUES ($1,$2,$3)',
        listId,
        c.id,
        actor.id,
      );
    }
    const draft = await change({
      action: 'save',
      subject,
      body: 'Texto congelado',
      listId,
      schedule: once
        ? { frequency: 'once', atMs: start }
        : { frequency: 'weekly', weekday: at().getUTCDay(), localTime: '09:00', startMs: start },
    });
    const ids = { campaignId: draft.campaignId, versionId: draft.versionId };
    if (activate) {
      await change({ ...ids, action: 'review' });
      await change({ ...ids, action: 'activate' });
    }
    const calls = [];
    const accept = () => ({ driver: 'api', providerMessageId: randomUUID(), acceptedAt: new Date().toISOString() });
    const run = (reference, send = accept) =>
      executeDueCampaign(
        db,
        {
          send: async (msg) => {
            calls.push(msg);
            return send(msg);
          },
        },
        reference,
        draft.agenda.id,
      );
    const state = async () =>
      (
        await sql(
          `SELECT c.status AS campaign,a.status AS agenda,a.proxima_execucao_em AS next,v.status AS version,
          (SELECT count(*)::int FROM campanha_ocorrencias o WHERE o.agenda_id=a.id) AS runs
          FROM campanhas c JOIN campanha_agendas a ON a.campanha_id=c.id JOIN campanha_versoes v ON v.id=a.versao_id
          WHERE a.id=$1`,
          draft.agenda.id,
        )
      )[0];
    return { ...ids, agendaId: draft.agenda.id, listId, subject, run, calls, state };
  }

  await t.test('painel lista envios únicos e recorrentes com estado, próxima execução e ações', async () => {
    const recurring = await fixture();
    const once = await fixture({ once: true });
    const draft = await fixture({ activate: false });
    const items = await listScheduledSends(db, actor, {});
    const byId = new Map(items.map((i) => [i.id, i]));

    const r = byId.get(recurring.campaignId);
    assert.equal(r.type, 'recorrente');
    assert.equal(r.schedule.status, 'ativa');
    assert.equal(r.schedule.frequency, 'semanal');
    assert.equal(r.schedule.localTime, '09:00');
    assert.equal(r.schedule.nextRunAt, at().toISOString());
    assert.equal(r.recipients, 1);
    assert.deepEqual(r.actions, ['pause', 'cancel']);

    const o = byId.get(once.campaignId);
    assert.equal(o.type, 'unica');
    assert.equal(o.schedule.kind, 'unico');
    assert.equal(o.schedule.scheduledAt, at().toISOString());
    assert.deepEqual(o.actions, ['pause', 'cancel']);

    const d = byId.get(draft.campaignId);
    assert.equal(d.schedule.status, 'inativa');
    assert.equal(d.schedule.nextRunAt, null);
    assert.deepEqual(d.actions, ['cancel']);

    const onlyOnce = await listScheduledSends(db, actor, { type: 'unica', q: once.subject });
    assert.deepEqual(
      onlyOnce.map((i) => i.id),
      [once.campaignId],
    );
    const inactive = await listScheduledSends(db, actor, { status: 'inativa' });
    assert.ok(inactive.every((i) => i.schedule.status === 'inativa'));
    assert.ok(inactive.some((i) => i.id === draft.campaignId));

    assert.equal((await listScheduledSends(db, other, { q: recurring.subject })).length, 0);
    const forAdmin = await listScheduledSends(db, admin, { q: recurring.subject });
    assert.equal(forAdmin.length, 1);
    assert.deepEqual(forAdmin[0].actions, ['pause', 'cancel']);
  });

  await t.test('pausar interrompe imediatamente a elegibilidade para os workers', async () => {
    const f = await fixture();
    const paused = await schedule(f.campaignId, { action: 'pause', agendaId: f.agendaId });
    assert.equal(paused.status, 'pausada');
    assert.equal(paused.campaignStatus, 'pausada');
    assert.equal(paused.nextRunAt, null);
    assert.deepEqual(paused.actions, ['resume', 'cancel']);
    assert.equal(await f.run(at(5)), null);
    assert.equal(f.calls.length, 0);
    assert.deepEqual(await f.state(), {
      campaign: 'pausada',
      agenda: 'pausada',
      next: null,
      version: 'ativa',
      runs: 0,
    });
    const [audit] = await sql(
      "SELECT acao,depois FROM eventos_auditoria WHERE entidade_tipo='campanha_agenda' AND entidade_id=$1",
      f.agendaId,
    );
    assert.equal(audit.acao, 'agenda.pausada');
    assert.equal(audit.depois.status, 'pausada');
    // Pausar de novo não é uma transição válida.
    await assert.rejects(schedule(f.campaignId, { action: 'pause', agendaId: f.agendaId }), {
      code: 'INVALID_TRANSITION',
    });
  });

  await t.test('retomar recalcula a próxima data futura sem disparar ocorrências vencidas na pausa', async () => {
    const f = await fixture();
    assert.equal((await f.run(at(0))).status, 'executada');
    assert.equal(f.calls.length, 1);
    await schedule(f.campaignId, { action: 'pause', agendaId: f.agendaId }, new Date(at(0).getTime() + hour));
    // Três semanas de pausa: as competências 1, 2 e 3 venceram.
    const resumed = await schedule(
      f.campaignId,
      { action: 'resume', agendaId: f.agendaId },
      new Date(at(3).getTime() + hour),
    );
    assert.equal(resumed.status, 'ativa');
    assert.equal(resumed.nextRunAt, at(4).toISOString());
    assert.equal(await f.run(new Date(at(3).getTime() + 2 * hour)), null);
    assert.equal(f.calls.length, 1);
    const result = await f.run(at(4));
    assert.equal(result.status, 'executada');
    assert.equal(result.ignored, 0);
    assert.equal(f.calls.length, 2);
    const runs = await sql(
      'SELECT status,agendada_para FROM campanha_ocorrencias WHERE agenda_id=$1 ORDER BY agendada_para',
      f.agendaId,
    );
    assert.deepEqual(
      runs.map((r) => [r.status, r.agendada_para.toISOString()]),
      [
        ['executada', at(0).toISOString()],
        ['executada', at(4).toISOString()],
      ],
    );

    // Retomar no instante exato de uma competência não a dispara de novo.
    await schedule(f.campaignId, { action: 'pause', agendaId: f.agendaId }, new Date(at(4).getTime() + hour));
    const exact = await schedule(f.campaignId, { action: 'resume', agendaId: f.agendaId }, at(6));
    assert.equal(exact.nextRunAt, at(7).toISOString());
  });

  await t.test('envio único vencido durante a pausa não é retomado', async () => {
    const f = await fixture({ once: true });
    await schedule(f.campaignId, { action: 'pause', agendaId: f.agendaId });
    await assert.rejects(
      schedule(f.campaignId, { action: 'resume', agendaId: f.agendaId }, new Date(at(0).getTime() + hour)),
      { code: 'SCHEDULE_EXPIRED', status: 422 },
    );
    assert.equal((await f.state()).agenda, 'pausada');
    const resumed = await schedule(f.campaignId, { action: 'resume', agendaId: f.agendaId });
    assert.equal(resumed.nextRunAt, at(0).toISOString());
  });

  await t.test('pausa durante uma execução encerra os envios ainda pendentes', async () => {
    const f = await fixture({ count: 2 });
    let pausing;
    const run = f.run(at(0), async () => {
      if (!pausing) {
        pausing = schedule(f.campaignId, { action: 'pause', agendaId: f.agendaId }, at(0));
        // A pausa aguarda o lock da campanha enquanto o primeiro envio termina.
        await new Promise((r) => setTimeout(r, 300));
      }
      return { driver: 'api', providerMessageId: randomUUID(), acceptedAt: new Date().toISOString() };
    });
    await assert.rejects(run, /Reserva cancelada/);
    const paused = await pausing;
    assert.equal(paused.interruptedSends, 1);
    assert.equal(f.calls.length, 1);
    const envios = await sql(
      'SELECT estado,motivo_falha FROM envios WHERE campanha_id=$1 ORDER BY estado',
      f.campaignId,
    );
    assert.deepEqual(
      envios.map((e) => [e.estado, e.motivo_falha]),
      [
        ['aceito', null],
        ['falha', 'interrompido_pela_pausa'],
      ],
    );
    const [occurrence] = await sql('SELECT status,lease_ate FROM campanha_ocorrencias WHERE agenda_id=$1', f.agendaId);
    assert.equal(occurrence.status, 'falhou');
    assert.equal(occurrence.lease_ate, null);
    assert.equal((await f.state()).agenda, 'pausada');
  });

  await t.test('cancelar encerra a agenda e bloqueia novas ações e edições', async () => {
    const f = await fixture();
    await schedule(f.campaignId, { action: 'pause', agendaId: f.agendaId });
    const cancelled = await schedule(f.campaignId, {
      action: 'cancel',
      agendaId: f.agendaId,
      reason: '  Campanha encerrada  ',
    });
    assert.equal(cancelled.status, 'cancelada');
    assert.deepEqual(cancelled.actions, []);
    assert.deepEqual(await f.state(), {
      campaign: 'cancelada',
      agenda: 'cancelada',
      next: null,
      version: 'cancelada',
      runs: 0,
    });
    const [agenda] = await sql('SELECT motivo_cancelamento FROM campanha_agendas WHERE id=$1', f.agendaId);
    assert.equal(agenda.motivo_cancelamento, 'Campanha encerrada');
    assert.equal(await f.run(at(1)), null);
    await assert.rejects(schedule(f.campaignId, { action: 'resume', agendaId: f.agendaId }), {
      code: 'INVALID_TRANSITION',
    });
    await assert.rejects(
      change({
        ...f,
        action: 'save',
        subject: 'Nova',
        body: 'Nova',
        listId: f.listId,
        schedule: { frequency: 'once', atMs: start },
      }),
      { status: 409 },
    );
  });

  await t.test('rotas: sessão, validação, permissão, concorrência e idempotência', async () => {
    const f = await fixture();
    const req = (url, { method = 'GET', body, token = actor.token, key, corr } = {}) => {
      const headers = {};
      if (token) headers.cookie = `${SESSION_COOKIE}=${token}`;
      if (key) headers['idempotency-key'] = key;
      if (corr) headers['x-correlation-id'] = corr;
      if (body !== undefined) headers['content-type'] = 'application/json';
      return new NextRequest('http://localhost' + url, {
        method,
        headers,
        body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
      });
    };
    const post = async (id, body, opts = {}) => {
      const res = await member.POST(req('/api/campaigns/schedules/' + id, { method: 'POST', body, ...opts }), {
        params: Promise.resolve({ id }),
      });
      return { status: res.status, headers: res.headers, data: await res.json() };
    };

    const listCorr = randomUUID();
    const list = await collection.GET(
      req('/api/campaigns/schedules?status=ativa&q=' + encodeURIComponent(f.subject), { corr: listCorr }),
    );
    assert.equal(list.status, 200);
    assert.equal(list.headers.get('x-correlation-id'), listCorr);
    assert.deepEqual(
      (await list.json()).items.map((i) => i.id),
      [f.campaignId],
    );
    const badFilterCorr = randomUUID();
    const badFilter = await collection.GET(req('/api/campaigns/schedules?status=qualquer', { corr: badFilterCorr }));
    assert.equal(badFilter.status, 400);
    assert.equal(badFilter.headers.get('x-correlation-id'), badFilterCorr);
    assert.equal((await badFilter.json()).code, 'INVALID_STATUS');
    const unauthGetCorr = randomUUID();
    const unauthGet = await collection.GET(req('/api/campaigns/schedules', { token: null, corr: unauthGetCorr }));
    assert.equal(unauthGet.status, 401);
    assert.equal(unauthGet.headers.get('x-correlation-id'), unauthGetCorr);

    const unauthPostCorr = randomUUID();
    const unauthPost = await post(f.campaignId, { action: 'pause', agendaId: f.agendaId }, { token: null, corr: unauthPostCorr });
    assert.equal(unauthPost.status, 401);
    assert.equal(unauthPost.headers.get('x-correlation-id'), unauthPostCorr);

    const invalidIdCorr = randomUUID();
    let r = await post('nao-e-uuid', { action: 'pause', agendaId: f.agendaId }, { corr: invalidIdCorr });
    assert.deepEqual([r.status, r.data.code], [400, 'INVALID_CAMPAIGN_ID']);
    assert.equal(r.headers.get('x-correlation-id'), invalidIdCorr);

    const invalidJsonCorr = randomUUID();
    r = await post(f.campaignId, '{invalido', { corr: invalidJsonCorr });
    assert.equal(r.status, 400);
    assert.equal(r.headers.get('x-correlation-id'), invalidJsonCorr);

    const badKeyCorr = randomUUID();
    r = await post(f.campaignId, { action: 'pause', agendaId: f.agendaId }, { key: 'nao-e-uuid', corr: badKeyCorr });
    assert.equal(r.status, 400);
    assert.equal(r.headers.get('x-correlation-id'), badKeyCorr);

    r = await post(f.campaignId, { action: 'apagar', agendaId: f.agendaId });
    assert.deepEqual([r.status, r.data.code], [400, 'INVALID_ACTION']);
    r = await post(f.campaignId, { action: 'pause', agendaId: 'x' });
    assert.deepEqual([r.status, r.data.code], [400, 'INVALID_AGENDA_ID']);
    r = await post(randomUUID(), { action: 'pause', agendaId: f.agendaId });
    assert.deepEqual([r.status, r.data.code], [404, 'CAMPAIGN_NOT_FOUND']);
    r = await post(f.campaignId, { action: 'pause', agendaId: randomUUID() });
    assert.deepEqual([r.status, r.data.code], [409, 'STALE_SCHEDULE']);
    r = await post(f.campaignId, { action: 'pause', agendaId: f.agendaId }, { token: other.token });
    assert.deepEqual([r.status, r.data.code], [403, 'FORBIDDEN']);

    const key = randomUUID();
    const first = await post(f.campaignId, { action: 'pause', agendaId: f.agendaId }, { key });
    assert.equal(first.status, 200);
    assert.equal(first.data.schedule.status, 'pausada');
    const replay = await post(f.campaignId, { action: 'pause', agendaId: f.agendaId }, { key });
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.data, first.data);
    const conflictKeyCorr = randomUUID();
    const conflictKey = await post(f.campaignId, { action: 'cancel', agendaId: f.agendaId }, { key, corr: conflictKeyCorr });
    assert.equal(conflictKey.status, 409);
    assert.equal(conflictKey.headers.get('x-correlation-id'), conflictKeyCorr);
    r = await post(f.campaignId, { action: 'pause', agendaId: f.agendaId });
    assert.deepEqual([r.status, r.data.code], [409, 'INVALID_TRANSITION']);

    // Início de vigência futuro: retomar volta para a primeira execução programada.
    r = await post(f.campaignId, { action: 'resume', agendaId: f.agendaId }, { token: admin.token });
    assert.equal(r.status, 200);
    assert.equal(r.data.schedule.nextRunAt, at(0).toISOString());
    const audits = await sql(
      "SELECT acao,ator_id FROM eventos_auditoria WHERE entidade_tipo='campanha_agenda' AND entidade_id=$1 ORDER BY criado_em",
      f.agendaId,
    );
    assert.deepEqual(
      audits.map((a) => [a.acao, a.ator_id]),
      [
        ['agenda.pausada', actor.id],
        ['agenda.retomada', admin.id],
      ],
    );
  });
});
