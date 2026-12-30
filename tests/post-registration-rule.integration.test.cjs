const assert = require("node:assert/strict");
const { randomUUID, randomBytes, createHash } = require("node:crypto");
const { testWithDatabase } = require("./helpers/postgres-test.cjs");

// As sessões independentes precisam enxergar as fixtures confirmadas no banco descartável.
testWithDatabase("PB-038 • gerenciamento de regras", async (client, t) => {
  const old = process.env.DATABASE_URL;
  process.env.DATABASE_URL = process.env.DATABASE_URL_TEST;
  t.after(() => {
    if (old === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = old;
  });
  const { GET } =
    await import("../src/app/api/post-registration-rules/route.ts");
  const { PATCH } =
    await import("../src/app/api/post-registration-rules/[id]/status/route.ts");
  const { NextRequest } = await import("next/server.js");
  const { SESSION_COOKIE } = await import("../src/lib/auth-service.ts");
  const { STRICT_UUID_REGEX } = await import("../src/lib/contact-service.ts");
  const { getPrismaClient } = await import("../src/lib/prisma.ts");
  const db = getPrismaClient();
  t.after(() => db.$disconnect());
  await client.query("COMMIT");
  async function actor(profile) {
    const email = randomUUID() + "@luz.example",
      token = randomBytes(32).toString("base64url");
    const { id } = await db.usuario.create({
      data: {
        nome: "Teste",
        email,
        perfil: profile,
        senhaHash:
          "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0",
      },
    });
    await client.query(
      "INSERT INTO sessoes(usuario_id,token_hash,expira_em) VALUES ($1,$2,now()+interval '1 hour')",
      [id, createHash("sha256").update(token).digest("hex")],
    );
    return { id, token, profile, email, name: "Teste" };
  }
  const admin = await actor("administrador"),
    operator = await actor("operador_captacao");
  const origin = () =>
    db.origem.create({
      data: {
        nome: "Origem teste",
        codigo: "pb" + randomUUID().replaceAll("-", "").slice(0, 14),
      },
    });
  const rule = (o, extra = {}) =>
    db.postCadastroRegra.create({
      data: {
        origemId: o.id,
        nome: "Regra",
        classificacao: "outbound",
        criadoPorId: operator.id,
        ...extra,
      },
    });
  const url = "http://localhost/api/post-registration-rules";
  const cookie = (token) =>
    token ? { cookie: SESSION_COOKIE + "=" + token } : {};
  async function read(query = "", token = admin.token) {
    const r = await GET(
      new NextRequest(url + "?" + query, { headers: cookie(token) }),
    );
    assert.match(r.headers.get("cache-control") ?? "", /no-store/);
    assert.match(r.headers.get("x-correlation-id") ?? "", STRICT_UUID_REGEX);
    return { status: r.status, ...(await r.json()) };
  }
  const input = { active: true, expectedVersion: 1 };
  async function patch(
    id,
    {
      key = randomUUID(),
      token = admin.token,
      body = input,
      type = "application/json",
    } = {},
  ) {
    const request = new NextRequest(url + "/" + id + "/status", {
      method: "PATCH",
      headers: {
        ...cookie(token),
        "Content-Type": type,
        ...(key ? { "Idempotency-Key": key } : {}),
      },
      body: JSON.stringify(body),
    });
    const r = await PATCH(request, { params: Promise.resolve({ id }) });
    assert.match(r.headers.get("cache-control") ?? "", /no-store/);
    assert.match(r.headers.get("x-correlation-id") ?? "", STRICT_UUID_REGEX);
    return {
      status: r.status,
      cid: r.headers.get("x-correlation-id"),
      ...(await r.json()),
    };
  }
  const events = (id) =>
    db.eventoAuditoria.findMany({ where: { entidadeId: id } });
  const a = await origin(),
    b = await origin();
  const first = await rule(a),
    second = await rule(a),
    other = await rule(a, { classificacao: "inbound" }),
    third = await rule(b);

  await t.test(
    "T01,T02 • grupos pausados, homônimos, filtros e projeção",
    async () => {
      const session = () =>
        db.sessao.findFirstOrThrow({ where: { usuarioId: admin.id } });
      const before = await session();
      const all = await read();
      const after = await session();
      assert.equal(after.revogadaEm, null);
      assert.ok(after.ultimoAcessoEm >= before.ultimoAcessoEm);
      assert.equal(all.status, 200);
      assert.equal(
        all.groups.filter((g) => [a.id, b.id].includes(g.originId)).length,
        3,
      );
      const query = "originId=" + a.id + "&classification=outbound";
      const { groups } = await read(query);
      assert.deepEqual(groups, (await read(query)).groups);
      assert.equal(groups.length, 1);
      assert.deepEqual(
        groups[0].rules.map((r) => r.id),
        [first.id, second.id].sort(),
      );
      assert.ok(
        groups[0].rules.every(
          (r) =>
            !r.active &&
            r.canToggle &&
            !("owner" in r.summary) &&
            !("task" in r.summary),
        ),
      );
      assert.deepEqual(await read("originId=" + randomUUID()), {
        status: 200,
        groups: [],
      });
      for (const q of [
        "classification=",
        "classification=Inbound",
        "originId=x",
        "other=x",
        query + "&classification=inbound",
      ])
        assert.equal((await read(q)).status, 400);
    },
  );
  await t.test(
    "T11–13 • sessão, autorização inclusive autor e ausência",
    async () => {
      for (const token of ["", randomUUID()]) {
        assert.equal((await read("", token)).status, 401);
        assert.equal((await patch(first.id, { token })).status, 401);
      }
      const token = operator.token;
      assert.ok(
        (await read("originId=" + a.id, token)).groups.every((g) =>
          g.rules.every((r) => !r.canToggle),
        ),
      );
      assert.equal((await patch(first.id, { token })).status, 403);
      assert.equal((await patch(randomUUID())).status, 404);
    },
  );
  await t.test("T19 • contrato estrito e versão", async () => {
    for (const options of [
      { key: "" },
      { key: "x" },
      { body: { ...input, nome: "teste" } },
      { body: { active: 1, expectedVersion: 1 } },
      ...[0, 1.5, "1", 2147483648].map((expectedVersion) => ({
        body: { active: true, expectedVersion },
      })),
    ])
      assert.equal((await patch(first.id, options)).status, 400);
    assert.equal((await patch("bad")).status, 400);
    assert.equal((await patch(first.id, { type: "text/plain" })).status, 415);
    assert.equal(
      (await patch(first.id, { body: { active: true, expectedVersion: 2 } }))
        .status,
      409,
    );
  });
  await t.test(
    "T03,T07,T14,T15 • replay, recarga e auditoria única",
    async () => {
      const key = randomUUID();
      const r = await patch(first.id, { key });
      assert.equal(r.changed, true, JSON.stringify(r));
      assert.deepEqual(await patch(first.id.toUpperCase(), { key }), r);
      assert.equal(
        (await patch(first.id, { key, body: { ...input, active: false } }))
          .status,
        409,
      );
      assert.equal((await patch(first.id)).changed, false);
      const stored = await db.postCadastroRegra.findUniqueOrThrow({
        where: { id: first.id },
      });
      assert.deepEqual(stored, {
        ...first,
        ativa: true,
        atualizadoEm: stored.atualizadoEm,
      });
      const g = (await read("originId=" + a.id + "&classification=outbound"))
        .groups[0];
      assert.deepEqual(
        g.rules.map((r) => [r.active, r.canToggle]),
        [
          [true, true],
          [false, false],
        ],
      );
      const audit = await events(first.id);
      assert.equal(audit.length, 1);
      assert.equal(audit[0].atorId, admin.id);
      assert.equal(audit[0].correlacaoId, r.cid);
      assert.deepEqual(audit[0].antes, { active: false, version: 1 });
      assert.deepEqual(audit[0].depois, { active: true, version: 1 });
    },
  );
  await t.test(
    "T04,T05 • pausa explícita e rejeição de duplicidade ou prazo zero",
    async () => {
      assert.equal(
        (await patch(first.id, { body: { ...input, active: false } })).status,
        200,
      );
      assert.equal((await patch(first.id)).status, 200);
      const result = await patch(second.id);
      assert.equal(result.status, 409);
      assert.match(result.error, /Já existe/);
      assert.equal((await events(second.id)).length, 0);
      const zero = await rule(await origin(), {
        tarefaTexto: "Ligar",
        tarefaPrazoDias: 0,
      });
      assert.match((await patch(zero.id)).error, /prazo.*positivo/);
      assert.equal(
        (await patch(zero.id, { body: { ...input, active: false } })).changed,
        false,
      );
    },
  );

  await t.test(
    "T06 • duas sessões chegam ao UPDATE antes de liberar o índice",
    async () => {
      const o = await origin(),
        x = await rule(o),
        y = await rule(o);
      await client.query("BEGIN");
      await client.query("LOCK TABLE regras_pos_cadastro IN SHARE MODE");
      const both = Promise.all([patch(x.id), patch(y.id)]);
      try {
        let waiting = 0;
        const deadline = Date.now() + 3500;
        while (waiting < 2 && Date.now() < deadline) {
          const result = await client.query(
            "SELECT count(distinct pid)::int AS n FROM pg_locks WHERE relation='regras_pos_cadastro'::regclass AND mode='RowExclusiveLock' AND NOT granted",
          );
          waiting = result.rows[0].n;
          if (waiting < 2)
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.equal(waiting, 2);
      } finally {
        await client.query("ROLLBACK");
        await both;
      }
      const results = await both;
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
      assert.match(results.find((r) => r.status === 409).error, /Já existe/);
      assert.equal(
        await db.postCadastroRegra.count({
          where: { origemId: o.id, ativa: true },
        }),
        1,
      );
      assert.equal(
        (await events(x.id)).length + (await events(y.id)).length,
        1,
      );
    },
  );
  await t.test(
    "T08 • pares independentes e chave igual em recursos distintos",
    async () => {
      const key = randomUUID();
      const both = await Promise.all([
        patch(other.id, { key }),
        patch(third.id, { key }),
      ]);
      assert.ok(both.every((r) => r.changed));
    },
  );
  await t.test("T20 • mesma regra, chaves distintas e iguais", async () => {
    for (const same of [false, true]) {
      const { id } = await rule(await origin()),
        key = randomUUID();
      const results = await Promise.all([
        patch(id, { key }),
        patch(id, { key: same ? key : randomUUID() }),
      ]);
      assert.ok(results.every((r) => r.status === 200));
      assert.equal(results.filter((r) => r.changed).length, same ? 2 : 1);
      assert.equal((await events(id)).length, 1);
    }
  });
  await t.test(
    "T09,T10 • fixas e incompatibilidade posterior à criação",
    async () => {
      for (const codigo of ["site", "instagram"]) {
        const o = await db.origem.findUniqueOrThrow({ where: { codigo } });
        await rule(o, { classificacao: "inbound" });
        assert.equal(
          (await read("originId=" + o.id)).groups[0].fixedClassification,
          "inbound",
        );
      }
      const o = await origin(),
        x = await rule(o);
      await db.origem.update({
        where: { id: o.id },
        data: { classificacaoFixa: "inbound" },
      });
      assert.match((await patch(x.id)).error, /Classificação/);
    },
  );
  await t.test(
    "T19 • configuração concorrente confirmada antes da releitura",
    async () => {
      const { id } = await rule(await origin());
      await client.query("BEGIN");
      await client.query(
        "UPDATE regras_pos_cadastro SET versao=2 WHERE id=$1",
        [id],
      );
      const pending = patch(id);
      try {
        const deadline = Date.now() + 3500;
        let blocked = false;
        while (!blocked && Date.now() < deadline) {
          blocked = (
            await client.query(
              "SELECT EXISTS(SELECT FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting",
            )
          ).rows[0].waiting;
          if (!blocked) await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.ok(blocked);
      } finally {
        await client.query("COMMIT");
        await pending;
      }
      assert.equal((await pending).status, 409);
      assert.equal((await events(id)).length, 0);
    },
  );
  await t.test(
    "T16 • UUID inválido na auditoria reverte regra e chave",
    async () => {
      const { setRuleStatus } =
        await import("../src/lib/post-registration-rule-service.ts");
      const { withIdempotency } =
        await import("../src/lib/idempotency-service.ts");
      const { id } = await rule(await origin()),
        key = randomUUID();
      const req = new Request(url, {
        method: "PATCH",
        headers: { "idempotency-key": key },
        body: JSON.stringify(input),
      });
      await assert.rejects(
        withIdempotency(
          req,
          { operation: "teste-97", userId: admin.id },
          async (tx) => {
            await setRuleStatus(tx, admin, id, true, 1, "invalido");
            return Response.json({});
          },
        ),
        /eventoAuditoria|uuid/i,
      );
      assert.equal(
        await db.requisicaoIdempotente.count({ where: { chave: key } }),
        0,
      );
      assert.equal(
        (await db.postCadastroRegra.findUniqueOrThrow({ where: { id } })).ativa,
        false,
      );
      assert.equal((await events(id)).length, 0);
    },
  );
  await t.test(
    "T17,T18 • sem retroação e execução somente no cadastro novo",
    async () => {
      const { createContactInDatabase } =
        await import("../src/lib/contact-service.ts");
      const o = await origin();
      const create = () =>
        db.$transaction((tx) =>
          createContactInDatabase(
            tx,
            admin,
            {
              name: "Teste Cadastro",
              email: randomUUID() + "@luz.example",
              origin: o.codigo,
              funnel: "Outbound",
              stage: 0,
            },
            randomUUID(),
          ),
        );
      const oldContact = await create();
      const { id } = await rule(o, {
        tarefaTexto: "Teste",
        tarefaPrazoDias: 2,
      });
      const snapshot = () =>
        Promise.all([
          db.postCadastroExecucao.findMany({
            where: { contatoId: oldContact.id },
          }),
          db.eventoDominio.count(),
          db.tarefaOperacional.count(),
          db.listaContatoVinculo.count(),
          db.postCadastroExecucao.count(),
        ]);
      const before = await snapshot();
      assert.equal(before[0][0].situacao, "sem_regra");
      assert.equal((await patch(id)).changed, true);
      assert.deepEqual(await snapshot(), before);
      const next = await create();
      const rows = await db.postCadastroExecucao.findMany({
        where: { contatoId: next.id },
      });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].regraId, id);
    },
  );
});
