const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test, after } = require('node:test');

const skip = !process.env.DATABASE_URL_TEST;
const SENHA_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0';

let depsPromise;
function load() {
  depsPromise ??= Promise.all([
    import('../src/lib/post-registration-triage-service.ts'),
    import('../src/lib/contact-service.ts'),
    import('../src/lib/prisma.ts'),
  ]).then(([triage, contacts, { getPrismaClient }]) => ({
    ...triage,
    ...contacts,
    prisma: getPrismaClient(),
  }));
  return depsPromise;
}

after(async () => {
  if (depsPromise) await (await depsPromise).prisma.$disconnect();
});

const ROLLBACK_MARKER = Symbol('rollback-triage-test');

async function withRollback(prisma, fn) {
  try {
    await prisma.$transaction(async (tx) => {
      await fn(tx);
      throw ROLLBACK_MARKER;
    });
  } catch (error) {
    if (error !== ROLLBACK_MARKER) throw error;
  }
}

async function createActor(db, { profile = 'administrador', active = true } = {}) {
  const id = randomUUID();
  const email = `${id}@luz.example`;
  const nome = `Ator triagem ${id.slice(0, 8)}`;
  await db.usuario.create({
    data: {
      id,
      nome,
      email,
      senhaHash: SENHA_HASH,
      perfil: profile,
      ativo: active,
    },
  });
  return { id, name: nome, email, profile };
}

async function createOrigin(db) {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  return db.origem.create({
    data: {
      codigo: `tri${suffix}`,
      nome: `Origem triagem ${suffix}`,
      classificacaoFixa: null,
    },
  });
}

async function createRule(db, { originId, classificacao = 'outbound', etapaInicialId, responsavelId, listaId, tarefaTexto, tarefaPrazoDias = 2 }) {
  return db.postCadastroRegra.create({
    data: {
      nome: `Regra triagem ${randomUUID().slice(0, 8)}`,
      origemId: originId,
      classificacao,
      etapaInicialId: etapaInicialId ?? null,
      responsavelId: responsavelId ?? null,
      listaId: listaId ?? null,
      tarefaTexto: tarefaTexto ?? null,
      tarefaPrazoDias: tarefaTexto ? tarefaPrazoDias : null,
      ativa: true,
      versao: 1,
    },
  });
}

async function createList(db, actorId) {
  return db.listaContato.create({
    data: {
      nome: `Lista triagem ${randomUUID().slice(0, 8)}`,
      categoria: 'Triagem',
      criadoPorId: actorId,
    },
  });
}

async function createManualContact(db, { origin, actor, stageOrder = 1 }) {
  const stage = await db.etapaCaptacao.findFirstOrThrow({ where: { ordem: stageOrder } });
  return db.contato.create({
    data: {
      tipoPessoa: 'PF',
      nome: 'Contato manual triagem',
      email: `${randomUUID()}@luz.example`,
      origemId: origin.id,
      classificacao: 'outbound',
      etapaCaptacaoId: stage.id,
      responsavelId: actor.id,
      criadoPorId: actor.id,
      dataCadastro: new Date('2026-12-20T12:00:00.000Z'),
    },
  });
}

test('[Issue #99] cadastro com regra completa persiste contato, histórico, vínculo, tarefa, execução, evento e outbox', { skip }, async () => {
  const deps = await load();
  await withRollback(deps.prisma, async (tx) => {
    const actor = await createActor(tx);
    const fixedOwner = await createActor(tx, { profile: 'operador_captacao' });
    const origin = await createOrigin(tx);
    const targetStage = await tx.etapaCaptacao.findFirstOrThrow({ where: { ordem: 3 } });
    const list = await createList(tx, actor.id);
    const rule = await createRule(tx, {
      originId: origin.id,
      etapaInicialId: targetStage.id,
      responsavelId: fixedOwner.id,
      listaId: list.id,
      tarefaTexto: 'Ligar para apresentar as obras sociais',
      tarefaPrazoDias: 2,
    });

    const email = `${randomUUID()}@luz.example`;
    const correlationId = randomUUID();
    const contact = await deps.createContactInDatabase(
      tx,
      actor,
      {
        name: 'Pessoa Triagem Completa',
        email,
        origin: origin.codigo,
        funnel: 'Outbound',
        stage: 0,
        dataCadastro: '2026-12-20T12:00:00.000Z',
      },
      correlationId,
    );

    assert.equal(contact.stage, 2);
    assert.equal(contact.owner, fixedOwner.id);
    assert.equal(contact.ownerName, fixedOwner.name);
    assert.equal(contact.version, 2);

    const [history, links, tasks, executions, events, outbox] = await Promise.all([
      tx.contatoEtapa.findMany({ where: { contatoId: contact.id } }),
      tx.listaContatoVinculo.findMany({ where: { contatoId: contact.id, removidoEm: null } }),
      tx.tarefaOperacional.findMany({ where: { contatoId: contact.id } }),
      tx.postCadastroExecucao.findMany({ where: { contatoId: contact.id } }),
      tx.eventoDominio.findMany({ where: { contatoId: contact.id } }),
      tx.caixaSaida.findMany({ where: { evento: { contatoId: contact.id } } }),
    ]);

    assert.equal(history.length, 1);
    assert.equal(history[0].etapaId, targetStage.id);
    assert.equal(links.length, 1);
    assert.equal(links[0].listaId, list.id);
    assert.equal(links[0].adicionadoPorId, actor.id);
    assert.equal(tasks.length, 1);
    assert.equal(
      tasks[0].chaveOrigem,
      `pos_cadastro:${contact.id}:${rule.id}:1:acompanhamento`,
    );
    assert.equal(tasks[0].responsavelId, fixedOwner.id);
    assert.equal(tasks[0].prazoEm.toISOString(), '2026-12-22T12:00:00.000Z');
    assert.equal(executions.length, 1);
    assert.equal(executions[0].situacao, 'concluida');
    assert.equal(executions[0].regraId, rule.id);
    assert.equal(executions[0].versaoRegra, 1);
    assert.equal(executions[0].correlacaoId, correlationId);
    assert.ok(executions[0].concluidoEm instanceof Date);
    assert.equal(events.length, 1);
    assert.equal(events[0].tipo, 'captacao.pos_cadastro_concluido');
    assert.equal(events[0].versaoEsquema, 1);
    assert.equal(events[0].atorTipo, 'sistema');
    assert.equal(events[0].atorId, null);
    assert.equal(events[0].correlacaoId, correlationId);
    assert.equal(events[0].chaveDeduplicacao, `captacao.pos_cadastro_concluido:${contact.id}`);
    assert.deepEqual(events[0].payload, {
      contatoId: contact.id,
      situacao: 'concluida',
      regraId: rule.id,
      versaoRegra: 1,
      etapaFinal: targetStage.codigo,
      responsavelId: fixedOwner.id,
      listaId: list.id,
      tarefaId: tasks[0].id,
    });
    assert.ok(!JSON.stringify(events[0].payload).includes(email));
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0].eventoId, events[0].id);
    assert.equal(outbox[0].topico, 'captacao.pos_cadastro_concluido');
    assert.equal(outbox[0].situacao, 'pendente');
  });
});

test('[Issue #99] sem regra ativa registra execução sem_regra e evento sem ações', { skip }, async () => {
  const deps = await load();
  await withRollback(deps.prisma, async (tx) => {
    const actor = await createActor(tx);
    const origin = await createOrigin(tx);
    const correlationId = randomUUID();

    const contact = await deps.createContactInDatabase(
      tx,
      actor,
      {
        name: 'Pessoa Sem Regra',
        email: `${randomUUID()}@luz.example`,
        origin: origin.codigo,
        funnel: 'Outbound',
        stage: 0,
      },
      correlationId,
    );

    const [executions, events, tasks] = await Promise.all([
      tx.postCadastroExecucao.findMany({ where: { contatoId: contact.id } }),
      tx.eventoDominio.findMany({ where: { contatoId: contact.id } }),
      tx.tarefaOperacional.findMany({ where: { contatoId: contact.id } }),
    ]);
    assert.equal(executions.length, 1);
    assert.equal(executions[0].situacao, 'sem_regra');
    assert.equal(executions[0].regraId, null);
    assert.equal(executions[0].versaoRegra, null);
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.situacao, 'sem_regra');
    assert.equal(tasks.length, 0);
    assert.equal(contact.version, 1);
  });
});

test('[Issue #99] etapa e responsável iguais ao cadastro não geram movimentação redundante', { skip }, async () => {
  const deps = await load();
  await withRollback(deps.prisma, async (tx) => {
    const actor = await createActor(tx);
    const origin = await createOrigin(tx);
    const stage = await tx.etapaCaptacao.findFirstOrThrow({ where: { ordem: 1 } });
    await createRule(tx, {
      originId: origin.id,
      etapaInicialId: stage.id,
      responsavelId: actor.id,
    });

    const contact = await deps.createContactInDatabase(
      tx,
      actor,
      {
        name: 'Pessoa Etapa Igual',
        email: `${randomUUID()}@luz.example`,
        origin: origin.codigo,
        funnel: 'Outbound',
        stage: 0,
      },
      randomUUID(),
    );

    const history = await tx.contatoEtapa.findMany({ where: { contatoId: contact.id } });
    assert.equal(history.length, 0);
    assert.equal(contact.version, 1);
    assert.equal(contact.stage, 0);
    assert.equal(contact.owner, actor.id);
  });
});

test('[Issue #99] repetir a execução da triagem não duplica efeitos nem evento', { skip }, async () => {
  const deps = await load();
  await withRollback(deps.prisma, async (tx) => {
    const actor = await createActor(tx);
    const owner = await createActor(tx);
    const origin = await createOrigin(tx);
    const targetStage = await tx.etapaCaptacao.findFirstOrThrow({ where: { ordem: 2 } });
    const list = await createList(tx, actor.id);
    await createRule(tx, {
      originId: origin.id,
      etapaInicialId: targetStage.id,
      responsavelId: owner.id,
      listaId: list.id,
      tarefaTexto: 'Acompanhar contato',
    });

    const contact = await deps.createContactInDatabase(
      tx,
      actor,
      {
        name: 'Pessoa Reexecução',
        email: `${randomUUID()}@luz.example`,
        origin: origin.codigo,
        funnel: 'Outbound',
        stage: 0,
      },
      randomUUID(),
    );

    const result = await deps.executePostRegistrationTriage(tx, {
      contactId: contact.id,
      actor,
      correlationId: randomUUID(),
    });
    assert.equal(result.jaExecutada, true);

    const [history, links, tasks, executions, events, outbox] = await Promise.all([
      tx.contatoEtapa.count({ where: { contatoId: contact.id } }),
      tx.listaContatoVinculo.count({ where: { contatoId: contact.id, removidoEm: null } }),
      tx.tarefaOperacional.count({ where: { contatoId: contact.id } }),
      tx.postCadastroExecucao.count({ where: { contatoId: contact.id } }),
      tx.eventoDominio.count({ where: { contatoId: contact.id } }),
      tx.caixaSaida.count({ where: { evento: { contatoId: contact.id } } }),
    ]);
    assert.deepEqual({ history, links, tasks, executions, events, outbox }, {
      history: 1,
      links: 1,
      tasks: 1,
      executions: 1,
      events: 1,
      outbox: 1,
    });
  });
});

test('[Issue #99] vínculo vigente pré-existente é reutilizado sem criar outro', { skip }, async () => {
  const deps = await load();
  await withRollback(deps.prisma, async (tx) => {
    const actor = await createActor(tx);
    const origin = await createOrigin(tx);
    const list = await createList(tx, actor.id);
    await createRule(tx, {
      originId: origin.id,
      listaId: list.id,
    });
    const contact = await createManualContact(tx, { origin, actor });
    const existingLink = await tx.listaContatoVinculo.create({
      data: { listaId: list.id, contatoId: contact.id, adicionadoPorId: actor.id },
    });

    await deps.executePostRegistrationTriage(tx, {
      contactId: contact.id,
      actor,
      correlationId: randomUUID(),
    });

    const links = await tx.listaContatoVinculo.findMany({
      where: { listaId: list.id, contatoId: contact.id, removidoEm: null },
    });
    assert.equal(links.length, 1);
    assert.equal(links[0].id, existingLink.id);
  });
});

test('[Issue #99] responsável inativo provoca rollback integral do cadastro', { skip }, async () => {
  const deps = await load();
  await withRollback(deps.prisma, async (tx) => {
    const actor = await createActor(tx);
    const inactiveOwner = await createActor(tx, { active: false });
    const origin = await createOrigin(tx);
    const targetStage = await tx.etapaCaptacao.findFirstOrThrow({ where: { ordem: 2 } });
    await createRule(tx, {
      originId: origin.id,
      etapaInicialId: targetStage.id,
      responsavelId: inactiveOwner.id,
    });
    const email = `${randomUUID()}@luz.example`;
    const correlationId = randomUUID();

    await tx.$executeRawUnsafe('SAVEPOINT triage_invalid_owner');
    await assert.rejects(
      () =>
        deps.createContactInDatabase(
          tx,
          actor,
          {
            name: 'Pessoa Responsável Inativo',
            email,
            origin: origin.codigo,
            funnel: 'Outbound',
            stage: 0,
          },
          correlationId,
        ),
      (error) => {
        assert.equal(error.code, 'TRIAGE_INVALID_OWNER');
        assert.equal(error.status, 409);
        return true;
      },
    );
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT triage_invalid_owner');

    const [contacts, executions, events] = await Promise.all([
      tx.contato.count({ where: { email } }),
      tx.postCadastroExecucao.count({ where: { correlacaoId: correlationId } }),
      tx.eventoDominio.count({ where: { correlacaoId: correlationId } }),
    ]);
    assert.equal(contacts, 0);
    assert.equal(executions, 0);
    assert.equal(events, 0);
  });
});

test('[Issue #99] falha ao inserir evento desfaz etapa, histórico, vínculo, tarefa e execução', { skip }, async () => {
  const deps = await load();
  await withRollback(deps.prisma, async (tx) => {
    const actor = await createActor(tx);
    const owner = await createActor(tx);
    const origin = await createOrigin(tx);
    const targetStage = await tx.etapaCaptacao.findFirstOrThrow({ where: { ordem: 2 } });
    const list = await createList(tx, actor.id);
    const rule = await createRule(tx, {
      originId: origin.id,
      etapaInicialId: targetStage.id,
      responsavelId: owner.id,
      listaId: list.id,
      tarefaTexto: 'Acompanhar contato',
    });
    const contact = await createManualContact(tx, { origin, actor });
    const preExistingEvent = await tx.eventoDominio.create({
      data: {
        tipo: 'captacao.pos_cadastro_concluido',
        versaoEsquema: 1,
        agregadoTipo: 'Contato',
        agregadoId: contact.id,
        contatoId: contact.id,
        atorTipo: 'sistema',
        atorId: null,
        payload: { contatoId: contact.id },
        chaveDeduplicacao: `captacao.pos_cadastro_concluido:${contact.id}`,
        correlacaoId: randomUUID(),
      },
    });

    await tx.$executeRawUnsafe('SAVEPOINT triage_event_failure');
    await assert.rejects(
      () =>
        deps.executePostRegistrationTriage(tx, {
          contactId: contact.id,
          actor,
          correlationId: randomUUID(),
        }),
      (error) => {
        assert.equal(error.code, 'P2002');
        return true;
      },
    );
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT triage_event_failure');

    const [updated, history, links, tasks, executions, events] = await Promise.all([
      tx.contato.findUniqueOrThrow({ where: { id: contact.id } }),
      tx.contatoEtapa.count({ where: { contatoId: contact.id } }),
      tx.listaContatoVinculo.count({ where: { contatoId: contact.id } }),
      tx.tarefaOperacional.count({
        where: {
          chaveOrigem: `pos_cadastro:${contact.id}:${rule.id}:1:acompanhamento`,
        },
      }),
      tx.postCadastroExecucao.count({ where: { contatoId: contact.id } }),
      tx.eventoDominio.count({ where: { contatoId: contact.id } }),
    ]);
    assert.equal(updated.etapaCaptacaoId, contact.etapaCaptacaoId);
    assert.equal(updated.responsavelId, actor.id);
    assert.equal(updated.versao, 1);
    assert.equal(history, 0);
    assert.equal(links, 0);
    assert.equal(tasks, 0);
    assert.equal(executions, 0);
    assert.equal(events, 1);
    assert.ok(preExistingEvent.id);
  });
});

test('[Issue #99] regra de outra origem/classificação não é aplicada', { skip }, async () => {
  const deps = await load();
  await withRollback(deps.prisma, async (tx) => {
    const actor = await createActor(tx);
    const otherOrigin = await createOrigin(tx);
    await createRule(tx, {
      originId: otherOrigin.id,
      classificacao: 'inbound',
      tarefaTexto: 'Não deve ser aplicada',
    });
    const contactOrigin = await createOrigin(tx);

    const contact = await deps.createContactInDatabase(
      tx,
      actor,
      {
        name: 'Pessoa Outra Regra',
        email: `${randomUUID()}@luz.example`,
        origin: contactOrigin.codigo,
        funnel: 'Outbound',
        stage: 0,
      },
      randomUUID(),
    );

    const execution = await tx.postCadastroExecucao.findUniqueOrThrow({
      where: { contatoId: contact.id },
    });
    assert.equal(execution.situacao, 'sem_regra');
    assert.equal(execution.regraId, null);
    assert.equal(
      await tx.tarefaOperacional.count({ where: { contatoId: contact.id } }),
      0,
    );
  });
});

test('[Issue #99] índice parcial impede duas regras ativas para a mesma origem/classificação', { skip }, async () => {
  const deps = await load();
  await withRollback(deps.prisma, async (tx) => {
    const origin = await createOrigin(tx);
    await createRule(tx, { originId: origin.id, classificacao: 'outbound' });
    await tx.$executeRawUnsafe('SAVEPOINT duplicate_active_rule');
    await assert.rejects(
      () => createRule(tx, { originId: origin.id, classificacao: 'outbound' }),
      (error) => {
        assert.equal(error.code, 'P2002');
        return true;
      },
    );
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT duplicate_active_rule');
  });
});

test('[Issue #99] origem com classificação fixa rejeita regra incompatível', { skip }, async () => {
  const deps = await load();
  await withRollback(deps.prisma, async (tx) => {
    const origin = await tx.origem.findUniqueOrThrow({ where: { codigo: 'site' } });
    await tx.$executeRawUnsafe('SAVEPOINT fixed_origin_rule');
    await assert.rejects(
      () =>
        createRule(tx, {
          originId: origin.id,
          classificacao: 'outbound',
        }),
      (error) => {
        assert.match(error.message, /classificação fixa da origem/i);
        return true;
      },
    );
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT fixed_origin_rule');
  });
});

test('[Issue #99] lista arquivada provoca rollback integral do cadastro', { skip }, async () => {
  const deps = await load();
  await withRollback(deps.prisma, async (tx) => {
    const actor = await createActor(tx);
    const origin = await createOrigin(tx);
    const list = await createList(tx, actor.id);
    await tx.listaContato.update({
      where: { id: list.id },
      data: {
        situacao: 'arquivada',
        arquivadaEm: new Date(),
        arquivadaPorId: actor.id,
      },
    });
    await createRule(tx, { originId: origin.id, listaId: list.id });
    const email = `${randomUUID()}@luz.example`;
    const correlationId = randomUUID();

    await tx.$executeRawUnsafe('SAVEPOINT triage_archived_list');
    await assert.rejects(
      () =>
        deps.createContactInDatabase(
          tx,
          actor,
          {
            name: 'Pessoa Lista Arquivada',
            email,
            origin: origin.codigo,
            funnel: 'Outbound',
            stage: 0,
          },
          correlationId,
        ),
      (error) => {
        assert.equal(error.code, 'TRIAGE_INVALID_LIST');
        assert.equal(error.status, 409);
        return true;
      },
    );
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT triage_archived_list');

    assert.equal(await tx.contato.count({ where: { email } }), 0);
    assert.equal(
      await tx.postCadastroExecucao.count({ where: { correlacaoId: correlationId } }),
      0,
    );
    assert.equal(
      await tx.eventoDominio.count({ where: { correlacaoId: correlationId } }),
      0,
    );
  });
});

test('[Issue #99] duas execuções concorrentes geram uma única execução, tarefa, vínculo e evento', { skip }, async () => {
  const deps = await load();
  const { prisma } = deps;
  const actor = await createActor(prisma);
  const owner = await createActor(prisma);
  const origin = await prisma.origem.findUniqueOrThrow({ where: { codigo: 'email' } });
  const targetStage = await prisma.etapaCaptacao.findFirstOrThrow({ where: { ordem: 2 } });
  const list = await createList(prisma, actor.id);
  const rule = await createRule(prisma, {
    originId: origin.id,
    classificacao: 'outbound',
    etapaInicialId: targetStage.id,
    responsavelId: owner.id,
    listaId: list.id,
    tarefaTexto: 'Acompanhar contato',
  });
  const stage = await prisma.etapaCaptacao.findFirstOrThrow({ where: { ordem: 1 } });
  const contact = await prisma.contato.create({
    data: {
      tipoPessoa: 'PF',
      nome: 'Contato concorrente triagem',
      email: `${randomUUID()}@luz.example`,
      origemId: origin.id,
      classificacao: 'outbound',
      etapaCaptacaoId: stage.id,
      responsavelId: actor.id,
      criadoPorId: actor.id,
      dataCadastro: new Date('2026-12-20T12:00:00.000Z'),
    },
  });

  try {
    const results = await Promise.all([
      prisma.$transaction((tx) =>
        deps.executePostRegistrationTriage(tx, {
          contactId: contact.id,
          actor,
          correlationId: randomUUID(),
        }),
      ),
      prisma.$transaction((tx) =>
        deps.executePostRegistrationTriage(tx, {
          contactId: contact.id,
          actor,
          correlationId: randomUUID(),
        }),
      ),
    ]);

    assert.equal(results.filter((r) => !r.jaExecutada).length, 1);
    const [history, links, tasks, executions, events, outbox] = await Promise.all([
      prisma.contatoEtapa.count({ where: { contatoId: contact.id } }),
      prisma.listaContatoVinculo.count({ where: { contatoId: contact.id, removidoEm: null } }),
      prisma.tarefaOperacional.count({ where: { contatoId: contact.id } }),
      prisma.postCadastroExecucao.count({ where: { contatoId: contact.id } }),
      prisma.eventoDominio.count({ where: { contatoId: contact.id } }),
      prisma.caixaSaida.count({ where: { evento: { contatoId: contact.id } } }),
    ]);
    assert.deepEqual({ history, links, tasks, executions, events, outbox }, {
      history: 1,
      links: 1,
      tasks: 1,
      executions: 1,
      events: 1,
      outbox: 1,
    });
  } finally {
    await prisma.postCadastroRegra.update({
      where: { id: rule.id },
      data: { ativa: false },
    });
  }
});

test('[Issue #99] contato soft-deleted (excluidoEm !== null) é rejeitado pela triagem', { skip }, async () => {
  const deps = await load();
  await withRollback(deps.prisma, async (tx) => {
    const actor = await createActor(tx);
    const origin = await createOrigin(tx);
    await createRule(tx, {
      originId: origin.id,
      tarefaTexto: 'Não deve rodar em contato excluído',
    });
    const contact = await createManualContact(tx, { origin, actor });
    await tx.contato.update({
      where: { id: contact.id },
      data: { excluidoEm: new Date() },
    });

    await assert.rejects(
      () =>
        deps.executePostRegistrationTriage(tx, {
          contactId: contact.id,
          actor,
          correlationId: randomUUID(),
        }),
      (error) => {
        assert.equal(error.status, 404);
        assert.equal(error.code, 'TRIAGE_CONTACT_NOT_FOUND');
        return true;
      },
    );

    const [executions, tasks, events] = await Promise.all([
      tx.postCadastroExecucao.count({ where: { contatoId: contact.id } }),
      tx.tarefaOperacional.count({ where: { contatoId: contact.id } }),
      tx.eventoDominio.count({ where: { contatoId: contact.id } }),
    ]);
    assert.deepEqual({ executions, tasks, events }, {
      executions: 0,
      tasks: 0,
      events: 0,
    });
  });
});

test('[Issue #99] execucoes_pos_cadastro bloqueia DELETE físico e UPDATE após conclusão (SQLSTATE 55000)', { skip }, async () => {
  const deps = await load();
  await withRollback(deps.prisma, async (tx) => {
    const actor = await createActor(tx);
    const origin = await createOrigin(tx);
    const contact = await deps.createContactInDatabase(
      tx,
      actor,
      {
        name: 'Pessoa Execução Imutável',
        email: `${randomUUID()}@luz.example`,
        origin: origin.codigo,
        funnel: 'Outbound',
        stage: 0,
      },
      randomUUID(),
    );

    const execution = await tx.postCadastroExecucao.findUniqueOrThrow({
      where: { contatoId: contact.id },
    });
    assert.ok(execution.concluidoEm instanceof Date);

    await tx.$executeRawUnsafe('SAVEPOINT exec_delete_guard');
    await assert.rejects(
      () =>
        tx.$executeRaw`DELETE FROM execucoes_pos_cadastro WHERE id = ${execution.id}::uuid`,
      (error) => {
        const msg = `${error.message || ''} ${error?.meta?.message || ''}`;
        assert.match(msg, /55000|append-only|DELETE/i);
        return true;
      },
    );
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT exec_delete_guard');

    await tx.$executeRawUnsafe('SAVEPOINT exec_update_after_done_guard');
    await assert.rejects(
      () =>
        tx.$executeRaw`
          UPDATE execucoes_pos_cadastro
             SET concluido_em = CURRENT_TIMESTAMP
           WHERE id = ${execution.id}::uuid
        `,
      (error) => {
        const msg = `${error.message || ''} ${error?.meta?.message || ''}`;
        assert.match(msg, /55000|já concluída|não pode ser alterada/i);
        return true;
      },
    );
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT exec_update_after_done_guard');

    await tx.$executeRawUnsafe('SAVEPOINT exec_update_situacao_guard');
    await assert.rejects(
      () =>
        tx.$executeRaw`
          UPDATE execucoes_pos_cadastro
             SET situacao = 'concluida'
           WHERE id = ${execution.id}::uuid
        `,
      (error) => {
        const msg = `${error.message || ''} ${error?.meta?.message || ''}`;
        assert.match(msg, /55000|já concluída|imutáveis/i);
        return true;
      },
    );
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT exec_update_situacao_guard');
  });
});
