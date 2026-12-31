const assert = require("node:assert/strict");
const { randomUUID, randomBytes, createHash } = require("node:crypto");
const { testWithDatabase } = require("./helpers/postgres-test.cjs");
testWithDatabase(
  "PB-038/039 • APIs combinadas e disputa real",
  async (client, t) => {
    const old = process.env.DATABASE_URL;
    process.env.DATABASE_URL = process.env.DATABASE_URL_TEST;
    const { getPrismaClient } = await import("../src/lib/prisma.ts");
    const db = getPrismaClient();
    t.after(async () => {
      await db.$disconnect();
      if (old === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = old;
    });
    await client.query("COMMIT");
    const { GET: collection, POST } =
      await import("../src/app/api/post-registration-rules/route.ts");
    const { GET: options } =
      await import("../src/app/api/post-registration-rules/options/route.ts");
    const { PATCH: edit } =
      await import("../src/app/api/post-registration-rules/[id]/route.ts");
    const { PATCH: activate } =
      await import("../src/app/api/post-registration-rules/[id]/status/route.ts");
    const { NextRequest } = await import("next/server.js");
    const token = randomBytes(32).toString("base64url");
    const user = await db.usuario.create({
      data: {
        nome: "Teste combinado",
        email: randomUUID() + "@luz.example",
        perfil: "administrador",
        senhaHash:
          "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0",
      },
    });
    await db.sessao.create({
      data: {
        usuarioId: user.id,
        tokenHash: createHash("sha256").update(token).digest("hex"),
        expiraEm: new Date(Date.now() + 3600000),
      },
    });
    const baseURL = "http://localhost/api/post-registration-rules";
    function req(method, body, url = baseURL, key = randomUUID()) {
      return new NextRequest(url, {
        method,
        headers: {
          cookie: "luz_crm_session=" + token,
          "content-type": "application/json",
          "idempotency-key": key,
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    }
    await t.test(
      "GET e POST coexistem; catálogos reais e privados",
      async () => {
        const o = await db.origem.create({
          data: {
            nome: "Origem combinada",
            codigo: "cb" + randomUUID().replaceAll("-", "").slice(0, 12),
          },
        });
        const r = await POST(
          req("POST", {
            name: "Regra combinada",
            originId: o.id,
            classification: "inbound",
          }),
        );
        assert.equal(r.status, 201);
        const id = (await r.json()).rule.id;
        const listed = await collection(req("GET", null));
        assert.equal(listed.status, 200);
        assert.ok(
          (await listed.json()).groups.some(
            (g) =>
              g.originId === o.id &&
              g.rules.some((r) => r.id === id && !r.active),
          ),
        );
        const choices = await options(req("GET", null));
        assert.equal(choices.status, 200);
        assert.match(choices.headers.get("cache-control"), /no-store/);
        const c = await choices.json();
        assert.ok(c.origins.some((x) => x.id === o.id));
        assert.ok(c.owners.some((x) => x.id === user.id));
        assert.ok(c.stages.length);
        const key = randomUUID(),
          context = { params: Promise.resolve({ id }) };
        for (let i = 0; i < 2; i++) {
          const state = await activate(
            req(
              "PATCH",
              { active: true, expectedVersion: 1 },
              baseURL + "/" + id + "/status",
              key,
            ),
            context,
          );
          assert.equal(state.status, 200);
          assert.match(state.headers.get("cache-control"), /no-store/);
        }
      },
    );
    for (const first of ["activate", "edit"])
      await t.test("ordem " + first + " antes da concorrente", async () => {
        const o = await db.origem.create({
          data: {
            nome: "Disputa",
            codigo: "ds" + randomUUID().replaceAll("-", "").slice(0, 12),
          },
        });
        const body = {
          name: "Anterior",
          originId: o.id,
          classification: "outbound",
        };
        const r = await POST(req("POST", body));
        const id = (await r.json()).rule.id;
        await client.query("BEGIN");
        await client.query(
          "SELECT id FROM regras_pos_cadastro WHERE id=$1 FOR UPDATE",
          [id],
        );
        const ctx = { params: Promise.resolve({ id }) };
        const editing = () =>
          edit(
            req(
              "PATCH",
              { ...body, name: "Nova", expectedVersion: 1 },
              baseURL + "/" + id,
            ),
            ctx,
          );
        const activating = () =>
          activate(
            req(
              "PATCH",
              { active: true, expectedVersion: 1 },
              baseURL + "/" + id + "/status",
            ),
            ctx,
          );
        async function blocked(n) {
          const deadline = Date.now() + 3500;
          while (Date.now() < deadline) {
            await client.query("SELECT pg_stat_clear_snapshot()");
            const { rows } = await client.query(
              "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%regras_pos_cadastro%'",
            );
            if (rows[0].n >= n) return;
            await new Promise((r) => setTimeout(r, 10));
          }
          throw Error("Operações não chegaram à barreira");
        }
        let a, b;
        try {
          a = first === "activate" ? activating() : editing();
          await blocked(1);
          b = first === "activate" ? editing() : activating();
          await blocked(2);
        } finally {
          await client.query("COMMIT");
        }
        const [x, y] = await Promise.all([a, b]);
        assert.equal(x.status, 200, JSON.stringify(await x.clone().json()));
        assert.equal(y.status, 409);
        const saved = await db.postCadastroRegra.findUniqueOrThrow({
          where: { id },
        });
        assert.equal(saved.ativa, first === "activate");
        assert.equal(saved.versao, first === "activate" ? 1 : 2);
        assert.equal(saved.nome, first === "activate" ? "Anterior" : "Nova");
        assert.equal(
          await db.eventoAuditoria.count({ where: { entidadeId: id } }),
          2,
        );
        await db.postCadastroRegra.update({
          where: { id },
          data: { ativa: false },
        });
      });
    await t.test(
      "substituição atômica explícita, rollback e replay",
      async () => {
        const o = await db.origem.create({
          data: {
            nome: "Substituição",
            codigo: "sp" + randomUUID().replaceAll("-", "").slice(0, 12),
          },
        });
        const body = {
          name: "Regra",
          originId: o.id,
          classification: "outbound",
        };
        async function create() {
          const r = await POST(req("POST", body));
          return (await r.json()).rule.id;
        }
        const old = await create(),
          next = await create();
        const activateRequest = (id, payload, key = randomUUID()) =>
          activate(req("PATCH", payload, baseURL + "/" + id + "/status", key), {
            params: Promise.resolve({ id }),
          });
        assert.equal(
          (await activateRequest(old, { active: true, expectedVersion: 1 }))
            .status,
          200,
        );
        const { setRuleStatus } =
          await import("../src/lib/post-registration-rule-service.ts");
        const { withIdempotency } =
          await import("../src/lib/idempotency-service.ts");
        const actor = {
          id: user.id,
          profile: "administrador",
          name: user.nome,
          email: user.email,
        };
        const key = randomUUID(),
          request = new Request(baseURL, {
            method: "PATCH",
            headers: { "idempotency-key": key },
            body: "{}",
          });
        await assert.rejects(
          withIdempotency(
            request,
            { userId: user.id, operation: "rollback-substituicao" },
            async (tx) => {
              await setRuleStatus(tx, actor, next, true, 1, "inválida", {
                id: old,
                expectedVersion: 1,
              });
              return Response.json({});
            },
          ),
          /uuid|eventoAuditoria/i,
        );
        assert.equal(
          (await db.postCadastroRegra.findUniqueOrThrow({ where: { id: old } }))
            .ativa,
          true,
        );
        assert.equal(
          (
            await db.postCadastroRegra.findUniqueOrThrow({
              where: { id: next },
            })
          ).ativa,
          false,
        );
        assert.equal(
          await db.requisicaoIdempotente.count({ where: { chave: key } }),
          0,
        );
        const intent = {
            active: true,
            expectedVersion: 1,
            replaceActive: { id: old, expectedVersion: 1 },
          },
          intentKey = randomUUID();
        const first = await activateRequest(next, intent, intentKey);
        assert.equal(first.status, 200);
        const json = await first.json();
        const replay = await activateRequest(next, intent, intentKey);
        assert.deepEqual(await replay.json(), json);
        assert.equal(
          (await db.postCadastroRegra.findUniqueOrThrow({ where: { id: old } }))
            .ativa,
          false,
        );
        assert.equal(
          (
            await db.postCadastroRegra.findUniqueOrThrow({
              where: { id: next },
            })
          ).ativa,
          true,
        );
        assert.equal(
          await db.eventoAuditoria.count({
            where: { entidadeId: old, acao: "regra_pos_cadastro.pausada" },
          }),
          1,
        );
        assert.equal(
          await db.eventoAuditoria.count({
            where: { entidadeId: next, acao: "regra_pos_cadastro.ativada" },
          }),
          1,
        );
        assert.equal(
          (await activateRequest(next, { active: false, expectedVersion: 1 }))
            .status,
          200,
        );
      },
    );
    await t.test(
      "duas substituições concorrentes mantêm uma única vencedora",
      async () => {
        const o = await db.origem.create({
          data: {
            nome: "Substituição concorrente",
            codigo: "sc" + randomUUID().replaceAll("-", "").slice(0, 12),
          },
        });
        const body = {
          name: "Regra",
          originId: o.id,
          classification: "outbound",
        };
        const ids = [];
        for (let i = 0; i < 3; i++) {
          const r = await POST(req("POST", body));
          ids.push((await r.json()).rule.id);
        }
        const call = (id, payload) =>
          activate(req("PATCH", payload, baseURL + "/" + id + "/status"), {
            params: Promise.resolve({ id }),
          });
        await call(ids[0], { active: true, expectedVersion: 1 });
        const payload = {
          active: true,
          expectedVersion: 1,
          replaceActive: { id: ids[0], expectedVersion: 1 },
        };
        const responses = await Promise.all(
          ids.slice(1).map((id) => call(id, payload)),
        );
        assert.deepEqual(responses.map((r) => r.status).sort(), [200, 409]);
        assert.equal(
          await db.postCadastroRegra.count({
            where: { origemId: o.id, ativa: true },
          }),
          1,
        );
      },
    );

    await t.test(
      "classificação fixa é relida após aguardar lock da origem",
      async () => {
        const o = await db.origem.create({
          data: {
            nome: "Classificação concorrente",
            codigo: "fx" + randomUUID().replaceAll("-", "").slice(0, 12),
          },
        });
        const r = await POST(
          req("POST", {
            name: "Regra",
            originId: o.id,
            classification: "outbound",
          }),
        );
        const id = (await r.json()).rule.id;
        await client.query("BEGIN");
        await client.query(
          "UPDATE origens SET classificacao_fixa='inbound' WHERE id=$1",
          [o.id],
        );
        const pending = activate(
          req(
            "PATCH",
            { active: true, expectedVersion: 1 },
            baseURL + "/" + id + "/status",
          ),
          { params: Promise.resolve({ id }) },
        );
        try {
          let blocked = false;
          const deadline = Date.now() + 3500;
          while (!blocked && Date.now() < deadline) {
            await client.query("SELECT pg_stat_clear_snapshot()");
            blocked = (
              await client.query(
                "SELECT EXISTS(SELECT FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting",
              )
            ).rows[0].waiting;
            if (!blocked) await new Promise((r) => setTimeout(r, 10));
          }
          assert.ok(blocked);
        } finally {
          await client.query("COMMIT");
        }
        const result = await pending;
        assert.equal(result.status, 409);
        assert.match((await result.json()).error, /Classificação/);
        assert.equal(
          (await db.postCadastroRegra.findUniqueOrThrow({ where: { id } }))
            .ativa,
          false,
        );
      },
    );
  },
);
