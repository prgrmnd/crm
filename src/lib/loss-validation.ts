import D from "./domain.cjs";

const MAX_NOTE_LENGTH = 2000;

interface LossReason {
  readonly code: string;
  readonly requiresNote: boolean;
}

interface LossExitInput {
  readonly reasonCode?: unknown;
  readonly note?: unknown;
  readonly exitDate: unknown;
}

interface LossExitContext {
  readonly reasons: readonly LossReason[];
  readonly registrationDate: unknown;
  readonly referenceDate: unknown;
}

type LossExitValidationResult =
  | { ok: true; value: { reasonCode: string; note: string; exitDate: string } }
  | {
      ok: false;
      field: "reasonCode";
      code: "reason_required" | "reason_not_found";
    }
  | {
      ok: false;
      field: "note";
      code: "note_required" | "invalid_note" | "note_too_long";
    }
  | {
      ok: false;
      field: "exitDate";
      code: "invalid_exit_date" | "before_registration" | "after_reference";
    }
  | { ok: false; field: "dateContext"; code: "invalid_date_context" };

function isCivilDate(value: unknown): value is string {
  return typeof value === "string" && D.validDate(value);
}

/**
 * O chamador fornece os dias civis de cadastro e referência já resolvidos
 * em America/Sao_Paulo. O motivo é comparado pelo código exato do catálogo.
 */
export function validateLossExit(
  { reasonCode, note, exitDate }: LossExitInput,
  { reasons, registrationDate, referenceDate }: LossExitContext,
): LossExitValidationResult {
  if (
    reasonCode == null ||
    (typeof reasonCode === "string" && !reasonCode.trim())
  ) {
    return { ok: false, field: "reasonCode", code: "reason_required" };
  }

  const reason = reasons.find((entry) => entry.code === reasonCode);
  if (!reason) {
    return { ok: false, field: "reasonCode", code: "reason_not_found" };
  }

  const rawNote = note ?? "";
  if (typeof rawNote !== "string") {
    return { ok: false, field: "note", code: "invalid_note" };
  }
  const normalizedNote = rawNote.trim();
  if (reason.requiresNote && !normalizedNote) {
    return { ok: false, field: "note", code: "note_required" };
  }
  if (normalizedNote.length > MAX_NOTE_LENGTH) {
    return { ok: false, field: "note", code: "note_too_long" };
  }

  if (
    !isCivilDate(registrationDate) ||
    !isCivilDate(referenceDate) ||
    registrationDate > referenceDate
  ) {
    return { ok: false, field: "dateContext", code: "invalid_date_context" };
  }
  if (!isCivilDate(exitDate)) {
    return { ok: false, field: "exitDate", code: "invalid_exit_date" };
  }
  if (exitDate < registrationDate) {
    return { ok: false, field: "exitDate", code: "before_registration" };
  }
  if (exitDate > referenceDate) {
    return { ok: false, field: "exitDate", code: "after_reference" };
  }

  return {
    ok: true,
    value: { reasonCode: reason.code, note: normalizedNote, exitDate },
  };
}

interface LossSchedulingInput {
  readonly requiresScheduling: boolean;
  readonly followUpDate?: unknown;
}

interface LossSchedulingContext {
  readonly referenceDate: unknown;
  readonly allowSameDay: boolean;
}

type LossSchedulingValidationResult =
  | { ok: true; value: { followUpDate: string | null } }
  | {
      ok: false;
      field: "followUpDate";
      code:
        "date_required" | "invalid_date" | "past_date" | "same_day_not_allowed";
    }
  | { ok: false; field: "dateContext"; code: "invalid_date_context" };

/**
 * A referência é um dia civil já resolvido pelo chamador em America/Sao_Paulo.
 * O chamador também fornece a política de agendamento no mesmo dia.
 */
export function validateScheduling(
  { requiresScheduling, followUpDate }: LossSchedulingInput,
  { referenceDate, allowSameDay }: LossSchedulingContext,
): LossSchedulingValidationResult {
  if (!isCivilDate(referenceDate)) {
    return { ok: false, field: "dateContext", code: "invalid_date_context" };
  }

  if (
    followUpDate == null ||
    (typeof followUpDate === "string" && !followUpDate.trim())
  ) {
    if (requiresScheduling) {
      return { ok: false, field: "followUpDate", code: "date_required" };
    }
    return { ok: true, value: { followUpDate: null } };
  }

  if (!isCivilDate(followUpDate)) {
    return { ok: false, field: "followUpDate", code: "invalid_date" };
  }
  if (followUpDate < referenceDate) {
    return { ok: false, field: "followUpDate", code: "past_date" };
  }
  if (followUpDate === referenceDate && !allowSameDay) {
    return { ok: false, field: "followUpDate", code: "same_day_not_allowed" };
  }

  return { ok: true, value: { followUpDate } };
}
