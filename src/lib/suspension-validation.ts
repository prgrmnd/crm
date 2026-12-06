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

function parseDateTime(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw) return null;
  // Aceita YYYY-MM-DD (interpreta como início do dia em UTC para consistência) ou ISO datetime.
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00.000Z` : raw;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return null;
  // Rejeita datas obviamente inválidas (ex.: 2026-02-31 virou março)
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const [y, m, d] = raw.split("-").map(Number);
    const check = new Date(Date.UTC(y, m - 1, d));
    if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
      return null;
    }
  }
  return date;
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
