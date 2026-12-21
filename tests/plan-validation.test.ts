import assert from "node:assert/strict";
import { test } from "node:test";
import {
  validatePlanAdhesion,
  type PlanValidationResult,
} from "../src/lib/plan-validation.ts";

function assertInvalid(
  result: PlanValidationResult,
  field: string,
  code: string,
): void {
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.field, field);
  assert.equal(result.code, code);
  assert.equal(typeof result.message, "string");
  assert.ok(result.message.length > 0);
}

test("aprova plano Pontual sem dia de vencimento", () => {
  assert.deepEqual(
    validatePlanAdhesion({ modalidade: "Pontual", valor: 50 }),
    {
      ok: true,
      value: { modalidade: "Pontual", valor: 50, diaVencimento: null },
    },
  );
  assert.deepEqual(
    validatePlanAdhesion({ mode: "Pontual", amount: "12.50", due: null }),
    {
      ok: true,
      value: { modalidade: "Pontual", valor: 12.5, diaVencimento: null },
    },
  );
});

test("rejeita vencimento indevido em plano Pontual", () => {
  for (const diaVencimento of [1, 15, 28, 29, 0, 10.5, "15"]) {
    assertInvalid(
      validatePlanAdhesion({ modalidade: "Pontual", valor: 50, diaVencimento }),
      "diaVencimento",
      "unexpected_dia_vencimento",
    );
  }
});

test("aprova plano Recorrente nos limites 1 e 28 e no valor intermediário 15", () => {
  for (const diaVencimento of [1, 15, 28]) {
    assert.deepEqual(
      validatePlanAdhesion({
        modalidade: "Recorrente",
        valor: 75.99,
        diaVencimento,
      }),
      {
        ok: true,
        value: {
          modalidade: "Recorrente",
          valor: 75.99,
          diaVencimento,
        },
      },
    );
  }
  assert.deepEqual(
    validatePlanAdhesion({ mode: "Recorrente", amount: 80, due: "15" }),
    {
      ok: true,
      value: { modalidade: "Recorrente", valor: 80, diaVencimento: 15 },
    },
  );
});

test("rejeita vencimentos recorrentes fora de 1..28", () => {
  for (const diaVencimento of [0, 29, 30, 31, 10.5, null, undefined, "", "29"]) {
    assertInvalid(
      validatePlanAdhesion({
        modalidade: "Recorrente",
        valor: 50,
        diaVencimento,
      }),
      "diaVencimento",
      diaVencimento === null ||
        diaVencimento === undefined ||
        diaVencimento === ""
        ? "dia_vencimento_required"
        : "invalid_dia_vencimento",
    );
  }
});

test("rejeita modalidade e valor inválidos", () => {
  for (const modalidade of [undefined, null, "", "pontual", "Mensal", 1]) {
    assertInvalid(
      validatePlanAdhesion({ modalidade, valor: 10, diaVencimento: 10 }),
      "modalidade",
      "invalid_modalidade",
    );
  }
  for (const valor of [
    undefined,
    null,
    false,
    true,
    0,
    -1,
    "abc",
    Number.NaN,
    999999999999.99 + 0.01,
  ]) {
    assertInvalid(
      validatePlanAdhesion({
        modalidade: "Pontual",
        valor,
      }),
      "valor",
      "invalid_valor",
    );
  }
});
