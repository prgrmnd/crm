const { test } = require("node:test");
const assert = require("node:assert/strict");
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
