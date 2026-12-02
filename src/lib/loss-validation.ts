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

const MAX_RESUME_REASON_LENGTH = 2000;

interface CadenceResumeInput {
  readonly reason?: unknown;
  readonly returnStageCode?: unknown;
}

interface LossEpisodeSnapshot {
  /** `null` enquanto o episódio estiver aberto (`episodios_perda.encerrado_em`). */
  readonly closedAt: string | null;
  /** Última etapa de captação antes da saída (`etapa_captacao_saida_id`). */
  readonly exitCaptureStageCode: string;
  readonly exitDate: string;
}

interface CadenceMessageSnapshot {
  readonly id: string;
  readonly status: string;
}

interface CadenceResumeContext {
  readonly episode: LossEpisodeSnapshot | null | undefined;
  readonly captureStageCodes: readonly string[];
  readonly messages: readonly CadenceMessageSnapshot[];
  readonly referenceDate: unknown;
}

type CadenceResumeValidationResult =
  | {
      ok: true;
      value: {
        reason: string;
        returnStageCode: string;
        closedOn: string;
        keptCancelledMessageIds: string[];
      };
    }
  | { ok: false; field: "episode"; code: "episode_not_open" }
  | {
      ok: false;
      field: "reason";
      code: "reason_required" | "invalid_reason" | "reason_too_long";
    }
  | { ok: false; field: "returnStageCode"; code: "stage_not_found" }
  | { ok: false; field: "dateContext"; code: "invalid_date_context" };

/**
 * Valida a retomada da cadência de captação (PB-017): encerra o episódio de
 * perda aberto e devolve o contato ao funil de captação. Sem etapa informada,
 * o retorno ocorre na última etapa alcançada antes da saída.
 *
 * Mensagens canceladas na saída (PB-015) nunca são reativadas: o resultado
 * lista seus identificadores para que o chamador as mantenha canceladas, e
 * novos envios dependem de novas regras disparadas pela retomada.
 */
export function validateCadenceResume(
  { reason, returnStageCode }: CadenceResumeInput,
  { episode, captureStageCodes, messages, referenceDate }: CadenceResumeContext,
): CadenceResumeValidationResult {
  if (!episode || episode.closedAt !== null) {
    return { ok: false, field: "episode", code: "episode_not_open" };
  }

  if (reason == null || (typeof reason === "string" && !reason.trim())) {
    return { ok: false, field: "reason", code: "reason_required" };
  }
  if (typeof reason !== "string") {
    return { ok: false, field: "reason", code: "invalid_reason" };
  }
  const normalizedReason = reason.trim();
  if (normalizedReason.length > MAX_RESUME_REASON_LENGTH) {
    return { ok: false, field: "reason", code: "reason_too_long" };
  }

  const stageCode =
    returnStageCode == null ||
    (typeof returnStageCode === "string" && !returnStageCode.trim())
      ? episode.exitCaptureStageCode
      : returnStageCode;
  if (typeof stageCode !== "string" || !captureStageCodes.includes(stageCode)) {
    return { ok: false, field: "returnStageCode", code: "stage_not_found" };
  }

  if (
    !isCivilDate(referenceDate) ||
    !isCivilDate(episode.exitDate) ||
    referenceDate < episode.exitDate
  ) {
    return { ok: false, field: "dateContext", code: "invalid_date_context" };
  }

  return {
    ok: true,
    value: {
      reason: normalizedReason,
      returnStageCode: stageCode,
      closedOn: referenceDate,
      keptCancelledMessageIds: messages
        .filter((message) => message.status === "cancelled")
        .map((message) => message.id),
    },
  };
}
