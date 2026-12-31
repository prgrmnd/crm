const { test } = require("node:test");
const assert = require("node:assert/strict");
test("PB-039 • valida configuração, limites e campos permitidos", async () => {
  const { parseConfiguration } =
    await import("../src/lib/post-registration-configuration-service.ts");
  const base = {
    name: " R ",
    originId: "11111111-1111-4111-8111-111111111111",
    classification: "inbound",
  };
  assert.equal(parseConfiguration(base, false).data.nome, "R");
  assert.equal(parseConfiguration(base, false).data.tarefaTexto, null);
  for (const days of [0, -1, 1.2, 366, "1", null])
    assert.throws(
      () => parseConfiguration({ ...base, task: { text: "T", days } }, false),
      /Prazo/,
    );
  for (const days of [1, 365])
    assert.equal(
      parseConfiguration({ ...base, task: { text: " T ", days } }, false).data
        .tarefaPrazoDias,
      days,
    );
  assert.throws(
    () => parseConfiguration({ ...base, active: false }, false),
    /Campo/,
  );
  assert.throws(
    () => parseConfiguration({ ...base, expectedVersion: 1 }, false),
    /Campo/,
  );
  assert.throws(() =>
    parseConfiguration({ ...base, name: "x".repeat(181) }, false),
  );
  assert.throws(() =>
    parseConfiguration(
      { ...base, task: { text: "x".repeat(1001), days: 1 } },
      false,
    ),
  );
  assert.throws(() => parseConfiguration({ ...base, task: [] }, false));
  for (const expectedVersion of [0, -1, 1.5, 2147483648, "1"])
    assert.throws(() => parseConfiguration({ ...base, expectedVersion }, true));
});

test("PB-039 • rotas preservam 401 -> 503 e headers em todos os retornos", async () => {
  const saved = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try {
    const { NextRequest } = await import("next/server.js");
    const { POST } =
      await import("../src/app/api/post-registration-rules/route.ts");
    const detail =
      await import("../src/app/api/post-registration-rules/[id]/route.ts");
    const options =
      await import("../src/app/api/post-registration-rules/options/route.ts");
    const id = "11111111-1111-4111-8111-111111111111";
    const cid = "22222222-2222-4222-8222-222222222222";
    for (const cookie of [false, true]) {
      for (const [method, handler, ctx] of [
        ["POST", POST, undefined],
        ["GET", detail.GET, { params: Promise.resolve({ id }) }],
        ["PATCH", detail.PATCH, { params: Promise.resolve({ id }) }],
        ["GET", options.GET, undefined],
      ]) {
        const req = new NextRequest(
          "http://localhost/api/post-registration-rules",
          {
            method,
            headers: {
              "x-correlation-id": cid,
              ...(cookie ? { cookie: "luz_crm_session=teste" } : {}),
            },
          },
        );
        const response = await handler(req, ctx);
        assert.equal(response.status, cookie ? 503 : 401);
        assert.match(response.headers.get("cache-control"), /no-store/);
        assert.equal(response.headers.get("x-correlation-id"), cid);
      }
    }
  } finally {
    if (saved === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = saved;
  }
});
