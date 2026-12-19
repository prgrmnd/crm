const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { testWithDatabase } = require("./helpers/postgres-test.cjs");
const week = 7 * 86400000;
const start = Date.UTC(new Date().getUTCFullYear() + 2, 0, 1, 12);
const at = (n = 0) => new Date(start + n * week);

// O teste usa conexões distintas e dados sintéticos persistentes no banco descartável.
testWithDatabase("[PB-031] execução no servidor e Hub", async (client, t) => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  t.after(() => {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  });
  process.env.DATABASE_URL = process.env.DATABASE_URL_TEST;
  const { getPrismaClient } = await import("../src/lib/prisma.ts");
  const { changeCampaign } = await import("../src/lib/campaign-lifecycle.ts");
  const { executeDueCampaign } =
    await import("../src/lib/campaign-execution.ts");
  const { planRecovery } = await import("../src/lib/campaign-recovery.ts");
  const db = getPrismaClient();
  t.after(() => db.$disconnect());
  const sql = async (q, ...args) => (await client.query(q, args)).rows;
  const [actor] = await sql(
    `INSERT INTO usuarios(nome,email,senha_hash,perfil)
    VALUES ('Operador',$1,$2,'operador_captacao') RETURNING id,perfil AS profile`,
    randomUUID() + "@luz.example",
    "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0",
  );
  await sql("COMMIT");
  const change = (input) =>
    db.$transaction((tx) => changeCampaign(tx, actor, input));
  async function fixture(count = 1, once = false) {
    const [{ id: listId }] = await sql(
      "INSERT INTO listas_contatos(nome,criado_por_id) VALUES ($1,$2) RETURNING id",
      randomUUID(),
      actor.id,
    );
    const contacts = [];
    for (let i = 0; i < count; i++) {
      const [c] = await sql(
        `INSERT INTO contatos(tipo_pessoa,nome,email,origem_id,classificacao,etapa_captacao_id,responsavel_id,data_cadastro,criado_por)
        VALUES ('PF','Contato',$1,(SELECT id FROM origens WHERE codigo='site'),'inbound',(SELECT id FROM etapas_captacao WHERE ordem=1),$2,CURRENT_TIMESTAMP,$2) RETURNING id,email`,
        randomUUID() + "@luz.example",
        actor.id,
      );
      await sql(
        "INSERT INTO listas_contatos_vinculos(lista_id,contato_id,adicionado_por_id) VALUES ($1,$2,$3)",
        listId,
        c.id,
        actor.id,
      );
      contacts.push(c);
    }
    const save = {
      action: "save",
      subject: "Título",
      body: "Texto congelado",
      listId,
      schedule: once
        ? { frequency: "once", atMs: start }
        : {
            frequency: "weekly",
            weekday: at().getUTCDay(),
            localTime: "09:00",
            startMs: start,
          },
    };
    const { campaignId, versionId, agenda } = await change(save);
    const ids = { campaignId, versionId };
    const calls = [];
    const accept = () => ({
      driver: "api",
      providerMessageId: randomUUID(),
      acceptedAt: new Date().toISOString(),
    });
    const run = (n = 0, send = accept, connection = db) =>
      executeDueCampaign(
        connection,
        {
          send: async (msg) => {
            calls.push(msg);
            return send(msg);
          },
        },
        at(n),
        agenda.id,
      );
    const expire = () =>
      sql(
        "UPDATE campanha_ocorrencias SET lease_ate=now()-interval '1 minute' WHERE agenda_id=$1 AND status='processando'",
        agenda.id,
      );
    const activate = async () => {
      await change({ ...ids, action: "review" });
      return change({ ...ids, action: "activate" });
    };
    const optOut = async (c = contacts[0]) => {
      await sql(
        "UPDATE preferencias_comunicacao SET vigente_ate=clock_timestamp() WHERE contato_id=$1 AND vigente_ate IS NULL",
        c.id,
      );
      await sql(
        "INSERT INTO preferencias_comunicacao(contato_id,canal,situacao,vigente_desde,motivo) VALUES ($1,'email','descadastrado',clock_timestamp(),NULL)",
        c.id,
      );
    };
    const history = () =>
      sql(
        `SELECT e.estado,e.motivo_bloqueio,e.total_tentativas,t.resultado,t.codigo_erro
      FROM envios e JOIN envio_tentativas t ON t.envio_id=e.id WHERE e.versao_id=$1 ORDER BY t.numero_tentativa`,
        versionId,
      );
    const edit = () => change({ ...save, ...ids, body: "Nova revisão" });
    return {
      activate,
      agenda,
      contacts,
      optOut,
      calls,
      accept,
      run,
      expire,
      history,
      edit,
      ids,
    };
  }
  await t.test(
    "rascunho, futura, igualdade, atrasos, reinício e duas reservas",
    async () => {
      const f = await fixture();
      assert.equal(await f.run(), null);
      await f.activate();
      assert.equal(await f.run(-1), null);
      const results = await Promise.all([f.run(3), f.run(3)]);
      assert.equal(results.filter(Boolean).length, 1);
      assert.equal(results.find(Boolean).ignored, 3);
      assert.equal(f.calls.length, 1);
      assert.equal(f.calls[0].text, "Texto congelado");
      assert.equal(f.calls[0].to, f.contacts[0].email);
      const rows = await sql(
        "SELECT * FROM campanha_ocorrencias WHERE agenda_id=$1 ORDER BY agendada_para",
        f.agenda.id,
      );
      assert.deepEqual(
        rows.map((r) => r.status),
        ["ignorada_atraso", "ignorada_atraso", "ignorada_atraso", "executada"],
      );
      assert.deepEqual(
        rows.map((r) => r.tentativas),
        [0, 0, 0, 1],
      );
      assert.equal(
        rows[3].competencia_local,
        at(3).toISOString().slice(0, 10) + " 09:00",
      );
      assert.equal((await f.history()).length, 1);
      assert.equal((await f.history())[0].estado, "aceito");
      const [agenda] = await sql(
        "SELECT * FROM campanha_agendas WHERE id=$1",
        f.agenda.id,
      );
      assert.deepEqual(agenda.proxima_execucao_em, at(4));
      await db.$disconnect();
      assert.equal(await f.run(3), null);
      assert.equal((await f.run(4)).status, "executada");
      assert.notEqual(f.calls[0].idempotencyKey, f.calls[1].idempotencyKey);
      assert.throws(
        () =>
          planRecovery(
            { ...f.agenda, proximaExecucaoEm: at(), horarioLocal: "25:00" },
            at(),
          ),
        /invalid_rule/,
      );
      assert.throws(
        () => planRecovery({ ...f.agenda, proximaExecucaoEm: at() }, at(521)),
        /Limite/,
      );
      assert.equal(
        planRecovery(
          { ...f.agenda, proximaExecucaoEm: at(), fimVigencia: at() },
          at(),
        ).next,
        null,
      );
    },
  );
  await t.test("edição cancela versão e impede execução", async () => {
    const f = await fixture();
    await f.activate();
    await f.edit();
    assert.equal(await f.run(), null);
    assert.equal(f.calls.length, 0);
  });
  await t.test(
    "opt-out anterior e posterior ao congelamento, mesmo sem motivo",
    async () => {
      const f = await fixture(2);
      await f.optOut();
      await f.activate();
      await f.optOut(f.contacts[1]);
      await f.run();
      assert.equal(f.calls.length, 0);
      assert.deepEqual(
        (await f.history()).map((r) => r.motivo_bloqueio),
        ["opt_out"],
      );
    },
  );
  await t.test(
    "descadastro após reserva do público e antes do segundo envio",
    async () => {
      const f = await fixture(2);
      await f.activate();
      await f.run(0, async (msg) => {
        await f.optOut(f.contacts.find((c) => c.email !== msg.to));
        return f.accept();
      });
      assert.equal(f.calls.length, 1);
      assert.deepEqual((await f.history()).map((r) => r.estado).sort(), [
        "aceito",
        "bloqueado",
      ]);
    },
  );
  await t.test(
    "recusa comprovada permite nova tentativa com revalidação",
    async () => {
      const f = await fixture();
      await f.activate();
      assert.equal(
        (await f.run(0, () => ({ rejected: true, transient: true }))).pending,
        1,
      );
      assert.equal(await f.run(), null);
      await f.optOut();
      await f.expire();
      await f.run();
      assert.deepEqual(
        (await f.history()).map((r) => r.resultado),
        ["falha_transitoria", "bloqueado"],
      );
      assert.equal(f.calls.length, 1);
    },
  );
  await t.test(
    "orçamento esgotado antes do envio permite retentativa segura",
    async (t) => {
      const f = await fixture(2, true);
      await f.activate();
      // Avança apenas o relógio monotônico na primeira consulta de elegibilidade.
      let elapsed = 0;
      t.mock.method(performance, "now", () => elapsed);
      const delayed = db.$extends({
        query: {
          campanhaDestinatario: {
            findUniqueOrThrow({ args, query }) {
              elapsed = 12_000;
              return query(args);
            },
          },
        },
      });
      const result = await f.run(0, f.accept, delayed);
      assert.equal(result.pending, 1);
      assert.equal(f.calls.length, 1);
      const [pending] = (await f.history()).filter(
        (row) => row.estado === "pendente",
      );
      assert.equal(pending.resultado, "falha_transitoria");
      assert.equal(pending.codigo_erro, "prazo_insuficiente_antes_do_envio");
      assert.equal(await f.run(), null);
      await f.expire();
      assert.equal((await f.run()).status, "executada");
      assert.deepEqual(
        f.calls.map((m) => m.to).sort(),
        f.contacts.map((c) => c.email).sort(),
      );
      assert.deepEqual((await f.history()).map((r) => r.resultado).sort(), [
        "aceito",
        "aceito",
        "falha_transitoria",
      ]);
    },
  );
  await t.test(
    "transporte lento registra resultado incerto e libera o próximo destinatário",
    async () => {
      const f = await fixture(2, true);
      await f.activate();
      // O primeiro adaptador ignora o sinal e só responderia após a transação.
      let late, rejectLate;
      try {
        const result = await f.run(0, () => {
          if (f.calls.length > 1) {
            rejectLate(new Error("Resposta tardia após o timeout"));
            return f.accept();
          }
          return new Promise((resolve, reject) => {
            rejectLate = reject;
            late = setTimeout(() => resolve(f.accept()), 16_000);
          });
        });
        assert.equal(result.failed, 1);
        assert.equal(result.pending, 0);
        assert.equal(result.status, "falhou");
        assert.equal(f.calls.length, 2);
        assert.equal(f.calls[0].signal.aborted, true);
        assert.equal(f.calls[1].signal.aborted, false);
        const rows = await sql(
          `SELECT estado, resultado, codigo_erro FROM envios e
         JOIN envio_tentativas t ON t.envio_id=e.id WHERE e.id=$1`,
          f.calls[0].correlationId,
        );
        assert.deepEqual(rows, [
          {
            estado: "falha",
            resultado: "falha",
            codigo_erro: "resultado_incerto",
          },
        ]);
        assert.deepEqual((await f.history()).map((r) => r.estado).sort(), [
          "aceito",
          "falha",
        ]);
        assert.equal(await f.run(), null);
        assert.equal(f.calls.length, 2);
      } finally {
        clearTimeout(late);
      }
    },
  );
  await t.test("erro sem confirmação não é reenviado", async () => {
    const f = await fixture();
    await f.activate();
    assert.equal(
      (
        await f.run(0, () => {
          throw Error("timeout");
        })
      ).failed,
      1,
    );
    assert.equal(await f.run(), null);
    assert.equal((await f.history())[0].codigo_erro, "resultado_incerto");
  });
  await t.test(
    "falha após submissão preserva marcador e impede duplicidade",
    async () => {
      const f = await fixture();
      await f.activate();
      const broken = db.$extends({
        query: {
          envioTentativa: {
            create() {
              throw Error("registro indisponível");
            },
          },
        },
      });
      await assert.rejects(f.run(0, f.accept, broken), /registro indisponível/);
      await f.expire();
      await f.run();
      assert.equal(f.calls.length, 1);
      assert.equal((await f.history())[0].codigo_erro, "resultado_incerto");
    },
  );
  await t.test("falha de consulta impede envio", async () => {
    const f = await fixture();
    await f.activate();
    const broken = db.$extends({
      query: {
        campanhaDestinatario: {
          findUniqueOrThrow() {
            throw Error("consulta indisponível");
          },
        },
      },
    });
    await f.run(0, f.accept, broken);
    assert.equal(f.calls.length, 0);
    assert.equal(
      (await f.history())[0].codigo_erro,
      "consulta_elegibilidade_falhou",
    );
    await f.expire();
    await f.run();
    assert.equal(f.calls.length, 1);
  });
  await t.test(
    "rollback dos saltos e recuperação do avanço sem repetir envio",
    async () => {
      const f = await fixture();
      await f.activate();
      const fail = () =>
        db.$extends({
          query: {
            campanhaAgenda: {
              update({ args, query }) {
                if (
                  args.data.proximaExecucaoEm?.getTime() === at(point).getTime()
                )
                  throw Error("cursor");
                return query(args);
              },
            },
          },
        });
      let point = 2;
      await assert.rejects(f.run(2, f.accept, fail()), /cursor/);
      assert.equal(
        (
          await sql(
            "SELECT id FROM campanha_ocorrencias WHERE agenda_id=$1",
            f.agenda.id,
          )
        ).length,
        0,
      );
      assert.equal(f.calls.length, 0);
      point = 3;
      await assert.rejects(f.run(2, f.accept, fail()), /cursor/);
      await f.expire();
      await f.run(2);
      assert.equal(f.calls.length, 1);
      assert.equal((await f.history()).length, 1);
    },
  );

  await t.test(
    "a edição aguarda o envio em curso e preserva o histórico",
    async () => {
      const f = await fixture(1, true);
      await f.activate();
      let edit;
      const result = await f.run(0, async () => {
        edit = f.edit().then(
          () => true,
          (error) => error.status,
        );
        await new Promise((resolve) => setTimeout(resolve, 50));
        return f.accept();
      });
      assert.equal(result.status, "executada");
      assert.equal(await edit, 409);
      assert.equal(await f.run(1), null);
      assert.equal((await f.history()).length, 1);
      assert.equal(
        (
          await sql(
            "SELECT status FROM campanha_agendas WHERE id=$1",
            f.agenda.id,
          )
        )[0].status,
        "concluida",
      );
    },
  );
  await t.test(
    "cancelamento concorrente mantém a agenda fora da seleção",
    async () => {
      const f = await fixture();
      await f.activate();
      await sql("BEGIN");
      try {
        await sql(
          "UPDATE campanha_agendas SET status='cancelada',cancelada_em=now() WHERE id=$1",
          f.agenda.id,
        );
        assert.equal(await f.run(), null);
        await sql("COMMIT");
      } catch (err) {
        await sql("ROLLBACK");
        throw err;
      }
      assert.equal(await f.run(), null);
      assert.equal(f.calls.length, 0);
    },
  );
  await t.test(
    "endereço alterado impede envio ao endereço congelado",
    async () => {
      const f = await fixture();
      await f.activate();
      await sql(
        "UPDATE contatos SET email=$1 WHERE id=$2",
        randomUUID() + "@luz.example",
        f.contacts[0].id,
      );
      await f.run();
      assert.equal(f.calls.length, 0);
      assert.equal(
        (await f.history())[0].motivo_bloqueio,
        "contato_indisponivel",
      );
    },
  );
  await t.test(
    "retomada tardia não reenvia a competência anterior",
    async () => {
      const f = await fixture();
      await f.activate();
      await f.run(0, () => ({ rejected: true, transient: true }));
      await f.expire();
      const result = await f.run(3);
      assert.equal(result.ignored, 2);
      assert.equal(f.calls.length, 2);
      assert.notEqual(f.calls[0].idempotencyKey, f.calls[1].idempotencyKey);
      assert.equal(await f.run(3), null);
    },
  );
  await t.test("falha ao registrar saltos não libera disparos", async () => {
    const f = await fixture();
    await f.activate();
    const broken = db.$extends({
      query: {
        campanhaOcorrencia: {
          async createMany({ args, query }) {
            await query(args);
            throw Error("falha nos saltos");
          },
        },
      },
    });
    await assert.rejects(f.run(3, f.accept, broken), /falha nos saltos/);
    assert.equal(
      (
        await sql(
          "SELECT id FROM campanha_ocorrencias WHERE agenda_id=$1",
          f.agenda.id,
        )
      ).length,
      0,
    );
    assert.equal(f.calls.length, 0);
    assert.equal((await f.run(3)).ignored, 3);
  });
  await t.test("recusas transitórias têm teto e chave estável", async () => {
    const f = await fixture();
    await f.activate();
    for (let i = 0; i < 3; i++) {
      await f.run(0, () => ({ rejected: true, transient: true }));
      await f.expire();
    }
    assert.equal(await f.run(), null);
    assert.equal(new Set(f.calls.map((m) => m.idempotencyKey)).size, 1);
    assert.deepEqual(
      (await f.history()).map((r) => r.resultado),
      ["falha_transitoria", "falha_transitoria", "falha"],
    );
  });

  await t.test(
    "status bloqueado no snapshot impede envio sem depender do motivo",
    async () => {
      const f = await fixture();
      await f.activate();
      await sql(
        "UPDATE campanha_destinatarios SET status='bloqueado_opt_out',motivo_bloqueio='opt_out' WHERE versao_id=$1",
        f.ids.versionId,
      );
      await f.run();
      assert.equal(f.calls.length, 0);
      assert.equal((await f.history())[0].motivo_bloqueio, "opt_out");
    },
  );
  await t.test("sem preferência atual não autoriza envio", async () => {
    const f = await fixture();
    await f.activate();
    await sql(
      "UPDATE preferencias_comunicacao SET vigente_ate=clock_timestamp() WHERE contato_id=$1 AND vigente_ate IS NULL",
      f.contacts[0].id,
    );
    await f.run();
    assert.equal(f.calls.length, 0);
    assert.equal((await f.history())[0].motivo_bloqueio, "preferencia_ausente");
  });
  await t.test("simulação do adaptador não comprova aceite", async () => {
    const f = await fixture();
    await f.activate();
    await f.run(0, () => ({ ...f.accept(), simulated: true }));
    assert.equal((await f.history())[0].estado, "falha");
  });
});
