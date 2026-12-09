import assert from "node:assert/strict";
import { test } from "node:test";
import {
  validateCadenceResume,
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

const resumeContext = Object.freeze({
  episode: Object.freeze({
    closedAt: null,
    exitCaptureStageCode: "consideracao_solucao",
    exitDate: "2024-02-20",
  }),
  captureStageCodes: Object.freeze([
    "aprendizado_descoberta",
    "reconhecimento_problema",
    "consideracao_solucao",
    "decisao_doacao",
  ]),
  messages: Object.freeze([
    Object.freeze({ id: "msg-1", status: "cancelled" }),
    Object.freeze({ id: "msg-2", status: "sent" }),
    Object.freeze({ id: "msg-3", status: "cancelled" }),
  ]),
  referenceDate: "2024-03-01",
});

test("[PB-017] retoma na última etapa de captação e encerra o episódio", () => {
  assert.deepEqual(
    validateCadenceResume({ reason: "  Pediu para voltar. \n" }, resumeContext),
    {
      ok: true,
      value: {
        reason: "Pediu para voltar.",
        returnStageCode: "consideracao_solucao",
        closedOn: "2024-03-01",
        keptCancelledMessageIds: ["msg-1", "msg-3"],
      },
    },
  );
});

test("[PB-017] permite escolher outra etapa válida do funil de captação", () => {
  const result = validateCadenceResume(
    { reason: "Recomeçar", returnStageCode: "aprendizado_descoberta" },
    resumeContext,
  );
  assert.equal(result.ok, true);
  assert.equal(
    result.ok && result.value.returnStageCode,
    "aprendizado_descoberta",
  );

  for (const returnStageCode of [null, "", "  "]) {
    const fallback = validateCadenceResume(
      { reason: "Recomeçar", returnStageCode },
      resumeContext,
    );
    assert.equal(
      fallback.ok && fallback.value.returnStageCode,
      "consideracao_solucao",
    );
  }
  for (const returnStageCode of [
    "perda_registrada",
    "Decisão de doação",
    " decisao_doacao ",
    3,
  ]) {
    assert.deepEqual(
      validateCadenceResume(
        { reason: "Recomeçar", returnStageCode },
        resumeContext,
      ),
      { ok: false, field: "returnStageCode", code: "stage_not_found" },
    );
  }
});

test("[PB-017] não reativa mensagens canceladas e não altera o contexto", () => {
  const result = validateCadenceResume({ reason: "Retomar" }, resumeContext);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value.keptCancelledMessageIds, ["msg-1", "msg-3"]);
  assert.deepEqual(
    resumeContext.messages.map((message) => message.status),
    ["cancelled", "sent", "cancelled"],
  );
  assert.deepEqual(
    validateCadenceResume(
      { reason: "Retomar" },
      { ...resumeContext, messages: [] },
    ),
    {
      ok: true,
      value: {
        reason: "Retomar",
        returnStageCode: "consideracao_solucao",
        closedOn: "2024-03-01",
        keptCancelledMessageIds: [],
      },
    },
  );
});

test("[PB-017] exige episódio de perda aberto", () => {
  for (const episode of [
    null,
    undefined,
    { ...resumeContext.episode, closedAt: "2024-02-25T12:00:00Z" },
  ]) {
    assert.deepEqual(
      validateCadenceResume(
        { reason: "Retomar" },
        { ...resumeContext, episode },
      ),
      { ok: false, field: "episode", code: "episode_not_open" },
    );
  }
});

test("[PB-017] exige motivo textual da retomada", () => {
  for (const reason of [undefined, null, "", " \t\n "]) {
    assert.deepEqual(validateCadenceResume({ reason }, resumeContext), {
      ok: false,
      field: "reason",
      code: "reason_required",
    });
  }
  for (const reason of [42, false, {}, ["texto"]]) {
    assert.deepEqual(validateCadenceResume({ reason }, resumeContext), {
      ok: false,
      field: "reason",
      code: "invalid_reason",
    });
  }
  assert.deepEqual(
    validateCadenceResume({ reason: "a".repeat(2001) }, resumeContext),
    { ok: false, field: "reason", code: "reason_too_long" },
  );
  assert.equal(
    validateCadenceResume({ reason: ` ${"a".repeat(2000)} ` }, resumeContext)
      .ok,
    true,
  );
});

test("[PB-017] rejeita referência inválida ou anterior à saída", () => {
  for (const referenceDate of [
    undefined,
    "2024-02-30",
    "2024-03-01T00:00:00Z",
    "2024-02-19",
  ]) {
    assert.deepEqual(
      validateCadenceResume(
        { reason: "Retomar" },
        { ...resumeContext, referenceDate },
      ),
      { ok: false, field: "dateContext", code: "invalid_date_context" },
    );
  }
  assert.deepEqual(
    validateCadenceResume(
      { reason: "Retomar" },
      {
        ...resumeContext,
        episode: { ...resumeContext.episode, exitDate: "2024/02/20" },
      },
    ),
    { ok: false, field: "dateContext", code: "invalid_date_context" },
  );
  const sameDay = validateCadenceResume(
    { reason: "Retomar" },
    { ...resumeContext, referenceDate: "2024-02-20" },
  );
  assert.equal(sameDay.ok && sameDay.value.closedOn, "2024-02-20");
});
