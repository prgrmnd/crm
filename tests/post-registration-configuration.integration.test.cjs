const assert = require("node:assert/strict");
const { randomUUID, randomBytes, createHash } = require("node:crypto");
const { testWithDatabase } = require("./helpers/postgres-test.cjs");

testWithDatabase("PB-039 configuração persistida", async (client, t) => {
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = process.env.DATABASE_URL_TEST;
  const { POST } =
    await import("../src/app/api/post-registration-rules/route.ts");
  const { GET, PATCH } =
    await import("../src/app/api/post-registration-rules/[id]/route.ts");
  const { NextRequest } = await import("next/server.js");
  const { SESSION_COOKIE } = await import("../src/lib/auth-service.ts");
  const { getPrismaClient } = await import("../src/lib/prisma.ts");
  const db = getPrismaClient();
  t.after(async () => {
    await db.$disconnect();
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  });
  await client.query("COMMIT");
  async function actor(profile = "administrador", active = true) {
    const token = randomBytes(32).toString("base64url");
    const r = await db.usuario.create({
      data: {
        nome: "Teste 98",
        email: randomUUID() + "@luz.example",
        senhaHash:
          "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0",
        perfil: profile,
        ativo: active,
      },
    });
    await db.sessao.create({
      data: {
        usuarioId: r.id,
        tokenHash: createHash("sha256").update(token).digest("hex"),
        expiraEm: new Date(Date.now() + 3600000),
      },
    });
    return { id: r.id, token, profile, name: r.nome, email: r.email };
  }
  const admin = await actor(),
    other = await actor(),
    op = await actor("operador_captacao"),
    inactive = await actor("operador_captacao", false);
  const origin = await db.origem.create({
    data: {
      nome: "Origem 98",
      codigo: "c" + randomUUID().replaceAll("-", "").slice(0, 14),
    },
  });
  const stage = await db.etapaCaptacao.findFirstOrThrow({
    orderBy: { ordem: "asc" },
  });
  const list = await db.listaContato.create({
    data: { nome: randomUUID(), criadoPorId: admin.id },
  });
  const base = {
    name: "Regra 98",
    originId: origin.id,
    classification: "outbound",
    stageId: stage.id,
    ownerId: op.id,
    listId: list.id,
    task: { text: "Acolher", days: 2 },
  };
  async function call(method, body, id, options = {}) {
    const headers = {
      "content-type": "application/json",
      ...(method === "GET"
        ? {}
        : { "idempotency-key": options.key ?? randomUUID() }),
      cookie: SESSION_COOKIE + "=" + (options.token ?? admin.token),
      ...options.headers,
    };
    const req = new NextRequest(
      "http://localhost/api/post-registration-rules" + (id ? "/" + id : ""),
      {
        method,
        headers,
        ...(method === "GET"
          ? {}
          : { body: typeof body === "string" ? body : JSON.stringify(body) }),
      },
    );
    const response = await (method === "POST"
      ? POST(req)
      : method === "GET"
        ? GET(req, { params: Promise.resolve({ id }) })
        : PATCH(req, { params: Promise.resolve({ id }) }));
    return {
      status: response.status,
      cid: response.headers.get("x-correlation-id"),
      cache: response.headers.get("cache-control"),
      ...(await response.json()),
    };
  }
  let id;
  const events = (id) =>
    db.eventoAuditoria.findMany({ where: { entidadeId: id } });
  await t.test("criação inativa, consulta detalhada e replay", async () => {
    const key = randomUUID(),
      a = await call("POST", base, undefined, { key });
    assert.equal(a.status, 201, JSON.stringify(a));
    id = a.rule.id;
    assert.deepEqual(a.rule, { id, ...base, active: false, version: 1 });
    assert.deepEqual(await call("POST", base, undefined, { key }), a);
    assert.equal((await events(id)).length, 1);
    const read = await call("GET", null, id);
    assert.equal(read.status, 200);
    assert.deepEqual(read.rule, a.rule);
    assert.match(read.cache, /no-store/);
    assert.equal(
      (await call("POST", { ...base, name: "Outra" }, undefined, { key }))
        .status,
      409,
    );
  });
  await t.test("opcionais nulos não são tornados obrigatórios", async () => {
    const r = await call("POST", {
      name: "Mínima",
      originId: origin.id,
      classification: "outbound",
    });
    assert.equal(r.status, 201);
    assert.equal(r.rule.ownerId, null);
    assert.equal(r.rule.task, null);
  });
  await t.test("contrato, UUIDs, versão, chave, mídia e JSON", async () => {
    for (const data of [
      { ...base, active: true },
      { ...base, name: " " },
      { ...base, originId: "bad" },
      { ...base, ownerId: "" },
      { ...base, task: { text: "X", days: 1, extra: 1 } },
      ...[0, -1, 1.5, 366, "2"].map((days) => ({
        ...base,
        task: { text: "X", days },
      })),
    ]) {
      assert.equal(
        (await call("POST", data)).status,
        400,
        JSON.stringify(data),
      );
    }
    assert.equal(
      (await call("POST", base, undefined, { key: "" })).status,
      400,
    );
    assert.equal(
      (await call("POST", base, undefined, { key: "x" })).status,
      400,
    );
    assert.equal(
      (
        await call("POST", base, undefined, {
          headers: { "content-type": "text/plain" },
        })
      ).status,
      415,
    );
    assert.equal((await call("POST", "{")).status, 400);
    assert.equal((await call("GET", null, "bad")).status, 400);
    assert.equal(
      (await call("PATCH", { ...base, expectedVersion: 0 }, id)).status,
      400,
    );
    assert.equal((await call("GET", null, randomUUID())).status, 404);
  });
  await t.test(
    "autenticação e restrição administrativa",
    async () => {
      for (const token of ["", randomUUID()]) {
        assert.equal(
          (await call("POST", base, undefined, { token })).status,
          401,
        );
        assert.equal((await call("GET", null, id, { token })).status, 401);
        assert.equal(
          (await call("PATCH", { ...base, expectedVersion: 1 }, id, { token }))
            .status,
          401,
        );
      }
      for (const method of ["POST", "GET", "PATCH"])
        assert.equal(
          (
            await call(method, base, method === "POST" ? undefined : id, {
              token: op.token,
            })
          ).status,
          403,
        );
    },
  );
  await t.test(
    "referências inexistentes, inativas e classificação fixa",
    async () => {
      for (const field of ["originId", "stageId", "ownerId", "listId"])
        assert.equal(
          (await call("POST", { ...base, [field]: randomUUID() })).status,
          400,
        );
      assert.equal(
        (await call("POST", { ...base, ownerId: inactive.id })).status,
        400,
      );
      await db.listaContato.update({
        where: { id: list.id },
        data: {
          situacao: "arquivada",
          arquivadaEm: new Date(),
          arquivadaPorId: admin.id,
        },
      });
      assert.equal((await call("POST", base)).status, 400);
      await db.listaContato.update({
        where: { id: list.id },
        data: { situacao: "ativa", arquivadaEm: null, arquivadaPorId: null },
      });
      for (const codigo of ["site", "instagram"]) {
        const o = await db.origem.findUniqueOrThrow({ where: { codigo } });
        assert.equal(
          (await call("POST", { ...base, originId: o.id })).status,
          400,
        );
        assert.equal(
          (
            await call("POST", {
              ...base,
              originId: o.id,
              classification: "inbound",
            })
          ).status,
          201,
        );
      }
    },
  );
  await t.test(
    "edição inativa, incremento real, autoria preservada e no-op",
    async () => {
      const before = await db.postCadastroRegra.findUniqueOrThrow({
        where: { id },
      });
      const key = randomUUID(),
        body = { ...base, name: "Configurada", expectedVersion: 1 };
      const r = await call("PATCH", body, id, { key, token: other.token });
      assert.equal(r.status, 200, JSON.stringify(r));
      assert.equal(r.rule.version, 2);
      assert.deepEqual(
        await call("PATCH", body, id, { key, token: other.token }),
        r,
      );
      const stored = await db.postCadastroRegra.findUniqueOrThrow({
        where: { id },
      });
      assert.equal(stored.criadoPorId, before.criadoPorId);
      assert.equal(stored.atualizadoPorId, other.id);
      assert.equal(stored.ativa, false);
      const noop = await call("PATCH", { ...body, expectedVersion: 2 }, id);
      assert.equal(noop.changed, false);
      assert.equal(noop.rule.version, 2);
      assert.equal((await events(id)).length, 2);
      assert.equal((await call("PATCH", body, id)).status, 409);
    },
  );
  await t.test(
    "regra ativa não é editada, pausada ou substituída",
    async () => {
      await db.postCadastroRegra.update({
        where: { id },
        data: { ativa: true },
      });
      const snap = await db.postCadastroRegra.findUniqueOrThrow({
        where: { id },
      });
      assert.equal(
        (await call("PATCH", { ...base, expectedVersion: 2 }, id)).status,
        409,
      );
      assert.deepEqual(
        await db.postCadastroRegra.findUniqueOrThrow({ where: { id } }),
        snap,
      );
      await db.postCadastroRegra.update({
        where: { id },
        data: { ativa: false },
      });
    },
  );
  await t.test(
    "registro antigo prazo zero exige correção para prazo positivo ao editar",
    async () => {
      const r = await db.postCadastroRegra.create({
        data: {
          nome: "Zero",
          origemId: origin.id,
          classificacao: "outbound",
          tarefaTexto: "X",
          tarefaPrazoDias: 0,
        },
      });
      assert.equal((await call("GET", null, r.id)).rule.task.days, 0);
      assert.equal(
        (
          await call(
            "PATCH",
            { ...base, task: { text: "X", days: 0 }, expectedVersion: 1 },
            r.id,
          )
        ).status,
        400,
      );
      assert.deepEqual(
        await db.postCadastroRegra.findUniqueOrThrow({ where: { id: r.id } }),
        r,
      );
      const fixed = await call(
        "PATCH",
        { ...base, task: { text: "X", days: 2 }, expectedVersion: 1 },
        r.id,
      );
      assert.equal(fixed.status, 200);
      assert.equal(fixed.changed, true);
      assert.equal(fixed.rule.version, 2);
      assert.equal(fixed.rule.task.days, 2);
    },
  );
  await t.test("duas edições concorrentes da mesma versão", async () => {
    const r = await call("POST", base),
      version = r.rule.version;
    const both = await Promise.all(
      ["A", "B"].map((name) =>
        call("PATCH", { ...base, name, expectedVersion: version }, r.rule.id),
      ),
    );
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    assert.equal(
      (
        await db.postCadastroRegra.findUniqueOrThrow({
          where: { id: r.rule.id },
        })
      ).versao,
      2,
    );
    assert.equal((await events(r.rule.id)).length, 2);
  });
  await t.test(
    "mesma chave concorrente reproduz uma única criação",
    async () => {
      const key = randomUUID(),
        both = await Promise.all([
          call("POST", base, undefined, { key }),
          call("POST", base, undefined, { key }),
        ]);
      assert.equal(both[0].status, 201);
      assert.deepEqual(both[0], both[1]);
      assert.equal((await events(both[0].rule.id)).length, 1);
    },
  );
  await t.test(
    "ativação controlada concorrente vence antes da releitura",
    async () => {
      const r = await call("POST", base),
        rid = r.rule.id;
      await client.query("BEGIN");
      await client.query(
        "UPDATE regras_pos_cadastro SET ativa=true WHERE id=$1",
        [rid],
      );
      const pending = call(
        "PATCH",
        { ...base, name: "Não deve mudar", expectedVersion: 1 },
        rid,
      );
      try {
        let blocked = false;
        const deadline = Date.now() + 3500;
        while (!blocked && Date.now() < deadline) {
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
        await pending;
      }
      assert.equal((await pending).status, 409);
      const stored = await db.postCadastroRegra.findUniqueOrThrow({
        where: { id: rid },
      });
      assert.equal(stored.ativa, true);
      assert.equal(stored.nome, base.name);
      assert.equal(stored.versao, 1);
      await db.postCadastroRegra.update({
        where: { id: rid },
        data: { ativa: false },
      });
    },
  );
  await t.test(
    "falha de auditoria reverte configuração, versão e chave",
    async () => {
      const { saveConfiguration } =
        await import("../src/lib/post-registration-configuration-service.ts");
      const { withIdempotency } =
        await import("../src/lib/idempotency-service.ts");
      const key = randomUUID(),
        snap = await db.postCadastroRegra.findUniqueOrThrow({ where: { id } });
      const req = new Request("http://localhost", {
        method: "PATCH",
        headers: { "idempotency-key": key },
        body: JSON.stringify(base),
      });
      await assert.rejects(
        withIdempotency(
          req,
          { userId: admin.id, operation: "rollback-98" },
          async (tx) => {
            await saveConfiguration(
              tx,
              admin,
              { ...base, name: "Rollback", expectedVersion: snap.versao },
              "inválida",
              id,
            );
            return Response.json({});
          },
        ),
        /uuid|eventoAuditoria/i,
      );
      assert.deepEqual(
        await db.postCadastroRegra.findUniqueOrThrow({ where: { id } }),
        snap,
      );
      assert.equal(
        await db.requisicaoIdempotente.count({ where: { chave: key } }),
        0,
      );
    },
  );
  await t.test(
    "histórico e efeitos da #99 preservados após edição",
    async () => {
      const { createContactInDatabase } =
        await import("../src/lib/contact-service.ts");
      const r = await call("POST", base),
        rid = r.rule.id;
      await db.postCadastroRegra.update({
        where: { id: rid },
        data: { ativa: true },
      });
      const create = () =>
        db.$transaction((tx) =>
          createContactInDatabase(
            tx,
            admin,
            {
              name: "Contato 98",
              email: randomUUID() + "@luz.example",
              origin: origin.codigo,
              funnel: "Outbound",
              stage: 0,
            },
            randomUUID(),
          ),
        );
      const contact = await create();
      await db.postCadastroRegra.update({
        where: { id: rid },
        data: { ativa: false },
      });
      const snapshot = () =>
        Promise.all([
          db.postCadastroExecucao.findMany({
            where: { contatoId: contact.id },
          }),
          db.tarefaOperacional.findMany({ where: { contatoId: contact.id } }),
          db.contato.findUnique({ where: { id: contact.id } }),
          db.listaContatoVinculo.findMany({ where: { contatoId: contact.id } }),
          db.eventoDominio.count(),
          db.caixaSaida.count(),
        ]);
      const before = await snapshot();
      assert.equal(before[0][0].versaoRegra, 1);
      assert.equal(
        (
          await call(
            "PATCH",
            {
              ...base,
              task: { text: "Nova tarefa", days: 3 },
              expectedVersion: 1,
            },
            rid,
          )
        ).status,
        200,
      );
      assert.deepEqual(await snapshot(), before);
      await db.postCadastroRegra.update({
        where: { id: rid },
        data: { ativa: true },
      });
      const next = await create();
      assert.equal(
        (
          await db.postCadastroExecucao.findUniqueOrThrow({
            where: { contatoId: next.id },
          })
        ).versaoRegra,
        2,
      );
      await db.postCadastroRegra.update({
        where: { id: rid },
        data: { ativa: false },
      });
    },
  );
});
