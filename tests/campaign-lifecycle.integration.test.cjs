const assert = require("node:assert/strict");
const { createHash, randomUUID, randomBytes } = require("node:crypto");
const { testWithDatabase } = require("./helpers/postgres-test.cjs");

// O teste usa sessões concorrentes reais. Os registros imutáveis ficam no banco descartável.
testWithDatabase(
  "[PB-030] ciclo transacional de campanhas",
  async (client, t) => {
    process.env.DATABASE_URL = process.env.DATABASE_URL_TEST;
    const { POST } =
      await import("../src/app/api/campaigns/lifecycle/route.ts");
    const { NextRequest } = await import("next/server.js");
    const { SESSION_COOKIE } = await import("../src/lib/auth-service.ts");
    const { getPrismaClient } = await import("../src/lib/prisma.ts");
    const { changeCampaign } = await import("../src/lib/campaign-lifecycle.ts");
    const db = getPrismaClient();
    t.after(() => db.$disconnect());
    async function one(sql, ...values) {
      return (await client.query(sql, values)).rows[0];
    }
    const actor = await one(
      `INSERT INTO usuarios(nome,email,senha_hash,perfil)
    VALUES ('Operador',$1,$2,'operador_captacao') RETURNING id,perfil AS profile`,
      randomUUID() + "@luz.example",
      "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0",
    );
    const token = randomBytes(32).toString("base64url");
    await one(
      "INSERT INTO sessoes(usuario_id,token_hash,expira_em) VALUES ($1,$2,now()+interval '1 hour')",
      actor.id,
      createHash("sha256").update(token).digest("hex"),
    );
    const { id: listId } = await one(
      "INSERT INTO listas_contatos(nome,criado_por_id) VALUES ($1,$2) RETURNING id",
      randomUUID(),
      actor.id,
    );
    async function addContact() {
      const contact = await one(
        `INSERT INTO contatos(tipo_pessoa,nome,email,origem_id,classificacao,etapa_captacao_id,responsavel_id,data_cadastro,criado_por)
    VALUES ('PF','Contato',$1,(SELECT id FROM origens WHERE codigo='site'),'inbound',(SELECT id FROM etapas_captacao WHERE ordem=1),$2,CURRENT_TIMESTAMP,$2) RETURNING id,email`,
        randomUUID() + "@luz.example",
        actor.id,
      );
      await one(
        "INSERT INTO listas_contatos_vinculos(lista_id,contato_id,adicionado_por_id) VALUES ($1,$2,$3)",
        listId,
        contact.id,
        actor.id,
      );
      return contact;
    }
    const first = await addContact();
    await client.query("COMMIT");
    async function post(input, key = randomUUID(), session = token) {
      const response = await POST(
        new NextRequest("http://localhost/api/campaigns/lifecycle", {
          method: "POST",
          headers: {
            cookie: SESSION_COOKIE + "=" + session,
            "idempotency-key": key,
          },
          body: JSON.stringify(input),
        }),
      );
      return { status: response.status, data: await response.json() };
    }
    async function ok(input, key) {
      const r = await post(input, key);
      assert.equal(r.status, 200, JSON.stringify(r.data));
      return r.data;
    }
    const at = Date.UTC(new Date().getUTCFullYear() + 2, 0, 1, 12);
    const save = {
      action: "save",
      subject: "Assunto",
      body: "Mensagem",
      listId,
      schedule: {
        frequency: "weekly",
        weekday: new Date(at).getUTCDay(),
        localTime: "09:00",
        startMs: at,
        endMs: at,
      },
    };
    const key = randomUUID();
    const draft = await ok(save, key);
    const { campaignId, versionId } = draft;
    const ids = { campaignId, versionId };
    const activate = { action: "activate", ...ids };
    const state = () =>
      one(
        `SELECT c.status,v.status AS version,a.status AS agenda,a.proxima_execucao_em AS next,
    (SELECT count(*)::int FROM campanha_ocorrencias WHERE campanha_id=c.id) AS runs,
    (SELECT count(*)::int FROM campanha_destinatarios WHERE versao_id=v.id) AS recipients
    FROM campanhas c JOIN campanha_versoes v ON c.id=v.campanha_id JOIN campanha_agendas a ON v.id=a.versao_id WHERE v.id=$1`,
        versionId,
      );
    await t.test(
      "rascunho inativo, autenticação, reenvio e revisão obrigatória",
      async () => {
        assert.equal((await post(save, key, "")).status, 401);
        assert.deepEqual(await ok(save, key), draft);
        assert.equal(
          (await post({ ...save, subject: "Outra" }, key)).status,
          409,
        );
        assert.equal((await post(activate)).status, 409);
        assert.deepEqual(await state(), {
          status: "rascunho",
          version: "rascunho",
          agenda: "inativa",
          next: null,
          runs: 0,
          recipients: 0,
        });
      },
    );
    await t.test("outro operador não pode revisar a campanha", async () => {
      await assert.rejects(
        db.$transaction((tx) =>
          changeCampaign(
            tx,
            { ...actor, id: randomUUID() },
            { action: "review", ...ids },
          ),
        ),
        { status: 403 },
      );
    });
    const review = await ok({ action: "review", ...ids });
    assert.equal(review.eligibleCount, 1);
    assert.equal((await state()).agenda, "inativa");
    await t.test(
      "falha após congelamento reverte prévia, público e agenda",
      async () => {
        await assert.rejects(
          db.$transaction(async (tx) => {
            await changeCampaign(tx, actor, activate);
            throw Error("falha simulada");
          }),
          /falha simulada/,
        );
        assert.equal((await state()).recipients, 0);
        assert.equal(
          (
            await one(
              "SELECT consumida_em FROM campanhas_previas WHERE id=$1",
              versionId,
            )
          ).consumida_em,
          null,
        );
      },
    );
    async function race(input) {
      const keys = [randomUUID(), randomUUID()];
      const results = await Promise.all(keys.map((k) => post(input, k)));
      assert.deepEqual(
        results.map((r) => r.status).sort(),
        [200, 409],
        JSON.stringify(results),
      );
      const index = results.findIndex((r) => r.status === 200);
      assert.deepEqual(await ok(input, keys[index]), results[index].data);
      return results[index].data;
    }
    await race(activate);
    assert.deepEqual(await state(), {
      status: "ativa",
      version: "ativa",
      agenda: "ativa",
      next: new Date(at),
      runs: 0,
      recipients: 1,
    });
    const edit = {
      ...save,
      ...ids,
      subject: "Revisão",
      schedule: { frequency: "once", atMs: at },
    };
    await one(
      `INSERT INTO campanha_ocorrencias(agenda_id,campanha_id,versao_id,competencia_local,agendada_para)
    VALUES ($1,$2,$3,$4,$5)`,
      draft.agenda.id,
      campaignId,
      versionId,
      new Date(at).toISOString().slice(0, 10) + " 09:00",
      new Date(at),
    );
    await t.test(
      "rollback da edição restaura a execução pendente",
      async () => {
        await assert.rejects(
          db.$transaction(async (tx) => {
            await changeCampaign(tx, actor, edit);
            throw Error("falha simulada");
          }),
          /falha simulada/,
        );
        assert.equal((await state()).agenda, "ativa");
        assert.equal(
          (
            await one(
              "SELECT status FROM campanha_ocorrencias WHERE versao_id=$1",
              versionId,
            )
          ).status,
          "agendada",
        );
      },
    );
    await t.test(
      "processamento em curso impede substituição e reverte cancelamento",
      async () => {
        await one(
          "UPDATE campanha_ocorrencias SET status='processando' WHERE versao_id=$1",
          versionId,
        );
        assert.equal((await post(edit)).status, 409);
        assert.equal((await state()).agenda, "ativa");
        await one(
          "UPDATE campanha_ocorrencias SET status='agendada' WHERE versao_id=$1",
          versionId,
        );
      },
    );
    const second = await race(edit);
    assert.equal(second.agenda.status, "inativa");
    assert.equal((await state()).version, "substituida");
    assert.equal((await state()).agenda, "cancelada");
    assert.equal(
      (
        await one(
          "SELECT status FROM campanha_ocorrencias WHERE versao_id=$1",
          versionId,
        )
      ).status,
      "cancelada",
    );
    const review2 = {
      action: "review",
      campaignId,
      versionId: second.versionId,
    };
    await ok(review2);
    await addContact();
    assert.equal((await post({ ...review2, action: "activate" })).status, 409);
    const third = await ok({ ...edit, versionId: second.versionId });
    await ok({ ...review2, versionId: third.versionId });
    await ok({ ...activate, versionId: third.versionId });
    assert.deepEqual(
      await one(
        `SELECT assunto,email_snapshot FROM campanha_versoes v JOIN campanha_destinatarios d ON d.versao_id=v.id WHERE v.id=$1`,
        versionId,
      ),
      { assunto: "Assunto", email_snapshot: first.email },
    );
    assert.equal((await state()).recipients, 1);
    assert.deepEqual(
      await one(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE status IN ('ativa','pausada'))::int AS current FROM campanha_agendas WHERE campanha_id=$1`,
        campaignId,
      ),
      { total: 3, current: 1 },
    );
    assert.equal(
      (
        await one(
          "SELECT total_destinatarios FROM campanha_versoes WHERE id=$1",
          third.versionId,
        )
      ).total_destinatarios,
      2,
    );
    await t.test("vigência encerrada não consome a prévia", async () => {
      const expired = await ok({
        ...save,
        schedule: {
          ...save.schedule,
          startMs: Date.UTC(2020, 0, 1),
          endMs: Date.UTC(2020, 0, 2),
        },
      });
      const target = {
        campaignId: expired.campaignId,
        versionId: expired.versionId,
      };
      await ok({ ...target, action: "review" });
      assert.equal((await post({ ...target, action: "activate" })).status, 422);
      assert.equal(
        (
          await one(
            "SELECT consumida_em FROM campanhas_previas WHERE id=$1",
            target.versionId,
          )
        ).consumida_em,
        null,
      );
    });
  },
);
