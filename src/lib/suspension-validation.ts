export interface SuspensionInput {
  readonly inicioEm?: unknown;
  readonly inicio?: unknown;
  readonly fimEm?: unknown;
  readonly fim?: unknown;
  readonly motivo?: unknown;
  readonly reason?: unknown;
}

export interface ValidatedSuspension {
  readonly inicioEm: string;
  readonly fimEm: string | null;
  readonly motivo: string | null;
}

export type SuspensionValidationField = "inicioEm" | "fimEm" | "motivo" | "planoAdesaoId";

export type SuspensionValidationResult =
  | { ok: true; value: ValidatedSuspension }
  | { ok: false; field: SuspensionValidationField; code: string; message: string };

const DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})$/;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function parseDateTime(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw) return null;

  const dateOnly = DATE_ONLY_REGEX.exec(raw);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    if (!isValidCalendarDate(year, month, day)) return null;
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    date.setUTCHours(0, 0, 0, 0);
    return date;
  }

  const iso = ISO_DATETIME_REGEX.exec(raw);
  if (!iso) return null;

  const year = Number(iso[1]);
  const month = Number(iso[2]);
  const day = Number(iso[3]);
  const hour = Number(iso[4]);
  const minute = Number(iso[5]);
  const second = iso[6] ? Number(iso[6]) : 0;
  const timezone = iso[8];

  if (!isValidCalendarDate(year, month, day)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  if (timezone !== "Z") {
    const [offsetHour, offsetMinute] = timezone.slice(1).split(":").map(Number);
    if (offsetHour > 23 || offsetMinute > 59) return null;
  }

  const date = new Date(raw);
  return Number.isFinite(date.getTime()) ? date : null;
}

export function validateSuspensionInput(input: SuspensionInput): SuspensionValidationResult {
  const inicioRaw = input.inicioEm ?? input.inicio;
  const inicio = parseDateTime(inicioRaw);
  if (!inicio) {
    return {
      ok: false,
      field: "inicioEm",
      code: "INVALID_SUSPENSION_START",
      message: "Informe uma data/hora de início válida para a suspensão.",
    };
  }

  const fimRaw = input.fimEm ?? input.fim;
  const hasFim = !(fimRaw == null || (typeof fimRaw === "string" && fimRaw.trim() === ""));
  const fim = hasFim ? parseDateTime(fimRaw) : null;
  if (hasFim && !fim) {
    return {
      ok: false,
      field: "fimEm",
      code: "INVALID_SUSPENSION_END",
      message: "Informe uma data/hora de fim válida para a suspensão.",
    };
  }
  if (fim && fim.getTime() <= inicio.getTime()) {
    return {
      ok: false,
      field: "fimEm",
      code: "INVALID_SUSPENSION_PERIOD",
      message: "O fim da suspensão deve ser posterior ao início.",
    };
  }

  const motivoRaw = input.motivo ?? input.reason;
  if (motivoRaw != null && typeof motivoRaw !== "string") {
    return {
      ok: false,
      field: "motivo",
      code: "INVALID_SUSPENSION_REASON",
      message: "O motivo da suspensão deve ser um texto.",
    };
  }
  const motivo = typeof motivoRaw === "string" && motivoRaw.trim() ? motivoRaw.trim() : null;
  if (motivo && motivo.length > 500) {
    return {
      ok: false,
      field: "motivo",
      code: "INVALID_SUSPENSION_REASON",
      message: "O motivo da suspensão deve ter no máximo 500 caracteres.",
    };
  }

  return {
    ok: true,
    value: {
      inicioEm: inicio.toISOString(),
      fimEm: fim ? fim.toISOString() : null,
      motivo,
    },
  };
}
