const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

test("PB-038 • somente o índice parcial representa conflito de ativação", async () => {
  const { isActiveConflict } =
    await import("../src/lib/post-registration-rule-service.ts");
  for (const constraint of [
    "regras_pos_cadastro_ativa_unica",
    "outra",
    undefined,
  ]) {
    const expected = constraint === "regras_pos_cadastro_ativa_unica";
    assert.equal(isActiveConflict({ code: "23505", constraint }), expected);
    assert.equal(
      isActiveConflict({
        code: "P2002",
        meta: {
          driverAdapterError: {
            cause: { originalCode: "23505", constraint: { index: constraint } },
          },
        },
      }),
      expected,
    );
  }
  assert.equal(isActiveConflict({ code: "P2002" }), false);
});

test("PB-038 • Site e Instagram exigem inbound mesmo sem metadado", async () => {
  const { transitionBlock } =
    await import("../src/lib/post-registration-rule-service.ts");
  for (const codigo of ["site", "instagram"]) {
    const rule = {
      ativa: false,
      origem: { codigo, classificacaoFixa: null },
      classificacao: "outbound",
      tarefaPrazoDias: null,
    };
    assert.match(transitionBlock(rule, false), /Classificação/);
    assert.equal(
      transitionBlock({ ...rule, classificacao: "inbound" }, false),
      null,
    );
  }
});

test("PB-038 • GET e PATCH respeitam ordem 401 -> 503 e headers de segurança", async (t) => {
  const savedDatabaseUrl = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  t.after(() => {
    if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedDatabaseUrl;
  });

  const { GET } =
    await import("../src/app/api/post-registration-rules/route.ts");
  const { PATCH } =
    await import("../src/app/api/post-registration-rules/[id]/status/route.ts");
  const { NextRequest } = await import("next/server.js");
  const { SESSION_COOKIE } = await import("../src/lib/auth-service.ts");
  const { STRICT_UUID_REGEX } = await import("../src/lib/contact-service.ts");

  const validCid = randomUUID();
  const ruleId = randomUUID();
  const cookieHeader = { cookie: `${SESSION_COOKIE}=token-sintetico-sem-banco` };

  // 1. Sem cookie e sem DATABASE_URL -> 401 (não 503), com x-correlation-id e no-store
  const getAnon = await GET(
    new NextRequest("http://localhost/api/post-registration-rules", {
      headers: { "x-correlation-id": validCid },
    }),
  );
  assert.equal(getAnon.status, 401);
  assert.equal(getAnon.headers.get("x-correlation-id"), validCid);
  assert.match(getAnon.headers.get("cache-control") ?? "", /no-store/);

  const patchAnon = await PATCH(
    new NextRequest(
      `http://localhost/api/post-registration-rules/${ruleId}/status`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "idempotency-key": randomUUID(),
          "x-correlation-id": validCid,
        },
        body: JSON.stringify({ active: true, expectedVersion: 1 }),
      },
    ),
    { params: Promise.resolve({ id: ruleId }) },
  );
  assert.equal(patchAnon.status, 401);
  assert.equal(patchAnon.headers.get("x-correlation-id"), validCid);
  assert.match(patchAnon.headers.get("cache-control") ?? "", /no-store/);

  // 2. Com cookie e sem DATABASE_URL -> 503 DATABASE_NOT_CONFIGURED (não 500), com headers
  const getNoDb = await GET(
    new NextRequest("http://localhost/api/post-registration-rules", {
      headers: cookieHeader,
    }),
  );
  assert.equal(getNoDb.status, 503);
  assert.match(
    getNoDb.headers.get("x-correlation-id") ?? "",
    STRICT_UUID_REGEX,
  );
  assert.match(getNoDb.headers.get("cache-control") ?? "", /no-store/);
  assert.equal((await getNoDb.json()).code, "DATABASE_NOT_CONFIGURED");

  const patchNoDb = await PATCH(
    new NextRequest(
      `http://localhost/api/post-registration-rules/${ruleId}/status`,
      {
        method: "PATCH",
        headers: {
          ...cookieHeader,
          "content-type": "application/json",
          "idempotency-key": randomUUID(),
        },
        body: JSON.stringify({ active: true, expectedVersion: 1 }),
      },
    ),
    { params: Promise.resolve({ id: ruleId }) },
  );
  assert.equal(patchNoDb.status, 503);
  assert.match(
    patchNoDb.headers.get("x-correlation-id") ?? "",
    STRICT_UUID_REGEX,
  );
  assert.match(patchNoDb.headers.get("cache-control") ?? "", /no-store/);
  assert.equal((await patchNoDb.json()).code, "DATABASE_NOT_CONFIGURED");
});
