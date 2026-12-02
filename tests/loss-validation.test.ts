import assert from "node:assert/strict";
import { test } from "node:test";
import {
  validateLossExit,
  validateScheduling,
} from "../src/lib/loss-validation.ts";

const context = Object.freeze({
  reasons: Object.freeze([
    Object.freeze({ code: "sem_retorno", requiresNote: false }),
    Object.freeze({ code: "outros", requiresNote: true }),
    Object.freeze({ code: "motivo_documentado", requiresNote: true }),
  ]),
  registrationDate: "2024-02-28",
  referenceDate: "2024-03-01",
});
const input = Object.freeze({
  reasonCode: "sem_retorno",
  exitDate: "2024-02-29",
});

test("exige código de motivo e consulta o catálogo informado", () => {
  const missing = { ok: false, field: "reasonCode", code: "reason_required" };
  assert.deepEqual(
    validateLossExit({ exitDate: input.exitDate }, context),
    missing,
  );
  for (const reasonCode of [null, "", " \t\n "]) {
    assert.deepEqual(
      validateLossExit({ ...input, reasonCode }, context),
      missing,
    );
  }
  for (const reasonCode of [
    "desconhecido",
    "Sem retorno",
    " sem_retorno ",
    1,
  ]) {
    assert.deepEqual(validateLossExit({ ...input, reasonCode }, context), {
      ok: false,
      field: "reasonCode",
      code: "reason_not_found",
    });
  }
  assert.deepEqual(validateLossExit(input, context), {
    ok: true,
    value: { ...input, note: "" },
  });
});

test("determina a obrigatoriedade da justificativa pela flag do motivo", () => {
  for (const reasonCode of ["outros", "motivo_documentado"]) {
    const requiredInput = { ...input, reasonCode };
    const missing = { ok: false, field: "note", code: "note_required" };
    assert.deepEqual(validateLossExit(requiredInput, context), missing);
    for (const note of [null, "", " \t\n "]) {
      assert.deepEqual(
        validateLossExit({ ...requiredInput, note }, context),
        missing,
      );
    }
    assert.deepEqual(
      validateLossExit(
        { ...requiredInput, note: "  Contato solicitou a saída. \n" },
        context,
      ),
      {
        ok: true,
        value: { ...requiredInput, note: "Contato solicitou a saída." },
      },
    );
  }
  for (const note of [null, "", "   "]) {
    assert.deepEqual(validateLossExit({ ...input, note }, context), {
      ok: true,
      value: { ...input, note: "" },
    });
  }
});

test("rejeita justificativa não textual sem converter o valor", () => {
  for (const reasonCode of ["sem_retorno", "outros"]) {
    for (const note of [42, false, {}, ["texto"]]) {
      assert.deepEqual(
        validateLossExit({ ...input, reasonCode, note }, context),
        {
          ok: false,
          field: "note",
          code: "invalid_note",
        },
      );
    }
  }
});

test("mede até 2000 unidades UTF-16 após trim, inclusive com emoji", () => {
  for (const note of ["a".repeat(2000), "😀".repeat(1000)]) {
    assert.deepEqual(
      validateLossExit({ ...input, note: `  ${note}\n` }, context),
      {
        ok: true,
        value: { ...input, note },
      },
    );
    assert.deepEqual(
      validateLossExit({ ...input, note: `  ${note}a\n` }, context),
      {
        ok: false,
        field: "note",
        code: "note_too_long",
      },
    );
  }
});

test("rejeita data de saída fora do formato ou inexistente no calendário", () => {
  for (const exitDate of [
    "29/02/2024",
    "2024-2-29",
    "2024-02-29T00:00:00Z",
    20240229,
    null,
    "2026-02-30",
    "2025-02-29",
    "1900-02-29",
  ]) {
    assert.deepEqual(validateLossExit({ ...input, exitDate }, context), {
      ok: false,
      field: "exitDate",
      code: "invalid_exit_date",
    });
  }
});

test("aceita o ano bissexto e os dois extremos do intervalo", () => {
  for (const exitDate of ["2024-02-28", "2024-02-29", "2024-03-01"]) {
    assert.deepEqual(validateLossExit({ ...input, exitDate }, context), {
      ok: true,
      value: { ...input, exitDate, note: "" },
    });
  }
  assert.deepEqual(
    validateLossExit(input, {
      ...context,
      registrationDate: input.exitDate,
      referenceDate: input.exitDate,
    }),
    { ok: true, value: { ...input, note: "" } },
  );
});

test("distingue data anterior ao cadastro de uma data posterior à referência", () => {
  assert.deepEqual(
    validateLossExit({ ...input, exitDate: "2024-02-27" }, context),
    {
      ok: false,
      field: "exitDate",
      code: "before_registration",
    },
  );
  assert.deepEqual(
    validateLossExit({ ...input, exitDate: "2024-03-02" }, context),
    {
      ok: false,
      field: "exitDate",
      code: "after_reference",
    },
  );
});

test("distingue limites inválidos ou invertidos da data de saída inválida", () => {
  for (const invalidLimits of [
    { registrationDate: "2024-02-30" },
    { referenceDate: null },
    { referenceDate: "2024-02-27" },
  ]) {
    assert.deepEqual(
      validateLossExit(
        { ...input, exitDate: "" },
        { ...context, ...invalidLimits },
      ),
      {
        ok: false,
        field: "dateContext",
        code: "invalid_date_context",
      },
    );
  }
});

test("valida motivo antes da justificativa e justificativa antes da data", () => {
  const invalid = { reasonCode: "", note: "", exitDate: "" };
  assert.deepEqual(validateLossExit(invalid, context), {
    ok: false,
    field: "reasonCode",
    code: "reason_required",
  });
  assert.deepEqual(
    validateLossExit({ ...invalid, reasonCode: "outros" }, context),
    {
      ok: false,
      field: "note",
      code: "note_required",
    },
  );
  assert.deepEqual(
    validateLossExit(
      { ...invalid, reasonCode: "outros", note: "Texto" },
      context,
    ),
    {
      ok: false,
      field: "exitDate",
      code: "invalid_exit_date",
    },
  );
});

test("retorna dados normalizados de forma determinística sem alterar entrada ou catálogo", () => {
  const frozenInput = Object.freeze({
    ...input,
    reasonCode: "outros",
    note: "  Texto  ",
  });
  const before = structuredClone({ input: frozenInput, context });
  const expected = {
    ok: true,
    value: { reasonCode: "outros", note: "Texto", exitDate: "2024-02-29" },
  };
  assert.deepEqual(validateLossExit(frozenInput, context), expected);
  assert.deepEqual(validateLossExit(frozenInput, context), expected);
  assert.deepEqual({ input: frozenInput, context }, before);
});

const schedulingContext = { referenceDate: "2024-02-28", allowSameDay: false };

test("exige data quando a etapa exige agendamento", () => {
  const required = { ok: false, field: "followUpDate", code: "date_required" };
  assert.deepEqual(
    validateScheduling({ requiresScheduling: true }, schedulingContext),
    required,
  );
  for (const followUpDate of [null, "", " \t "]) {
    assert.deepEqual(
      validateScheduling(
        { requiresScheduling: true, followUpDate },
        schedulingContext,
      ),
      required,
    );
  }
});

test("rejeita formatos inválidos e datas inexistentes", () => {
  for (const followUpDate of [
    "29/02/2024",
    "2024-2-29",
    "2024-02-29T00:00:00Z",
    20240229,
    "2026-02-30",
    "2025-02-29",
  ]) {
    assert.deepEqual(
      validateScheduling(
        { requiresScheduling: true, followUpDate },
        schedulingContext,
      ),
      { ok: false, field: "followUpDate", code: "invalid_date" },
    );
  }
});

test("rejeita ontem e aceita amanhã nas duas políticas", () => {
  for (const allowSameDay of [false, true]) {
    const dateContext = { ...schedulingContext, allowSameDay };
    assert.deepEqual(
      validateScheduling(
        { requiresScheduling: true, followUpDate: "2024-02-27" },
        dateContext,
      ),
      { ok: false, field: "followUpDate", code: "past_date" },
    );
    assert.deepEqual(
      validateScheduling(
        { requiresScheduling: true, followUpDate: "2024-02-29" },
        dateContext,
      ),
      { ok: true, value: { followUpDate: "2024-02-29" } },
    );
  }
});

test("aplica a política explícita quando a data é igual à referência", () => {
  const followUpDate = schedulingContext.referenceDate;
  const schedulingInput = { requiresScheduling: true, followUpDate };
  assert.deepEqual(validateScheduling(schedulingInput, schedulingContext), {
    ok: false,
    field: "followUpDate",
    code: "same_day_not_allowed",
  });
  assert.deepEqual(
    validateScheduling(schedulingInput, {
      ...schedulingContext,
      allowSameDay: true,
    }),
    { ok: true, value: { followUpDate } },
  );
});

test("permite etapa sem exigência de agendamento e preserva a data válida informada", () => {
  assert.deepEqual(
    validateScheduling({ requiresScheduling: false }, schedulingContext),
    { ok: true, value: { followUpDate: null } },
  );
  assert.deepEqual(
    validateScheduling(
      { requiresScheduling: false, followUpDate: "2024-03-01" },
      schedulingContext,
    ),
    { ok: true, value: { followUpDate: "2024-03-01" } },
  );
  assert.deepEqual(
    validateScheduling(
      { requiresScheduling: false, followUpDate: "2024-02-30" },
      schedulingContext,
    ),
    { ok: false, field: "followUpDate", code: "invalid_date" },
  );
});

test("distingue referência civil inválida de data de agendamento inválida", () => {
  for (const referenceDate of [
    undefined,
    null,
    "2025-02-29",
    "2024-02-28T00:00:00Z",
  ]) {
    assert.deepEqual(
      validateScheduling(
        { requiresScheduling: true, followUpDate: "2024-03-01" },
        { ...schedulingContext, referenceDate },
      ),
      { ok: false, field: "dateContext", code: "invalid_date_context" },
    );
  }
});
