// Internal calendar contract. The persisted agenda model (PB-063) is external.
type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6; // Sunday = 0
type Ordinal = 1 | 2 | 3 | 4 | 5 | "last";

type CalendarFields = {
  readonly weekday: Weekday;
  readonly localTime: string; // HH:mm
  readonly timeZone: string;
};

export type RecurrenceRule = CalendarFields &
  (
    | { readonly frequency: "weekly" }
    | { readonly frequency: "monthly"; readonly ordinal: Ordinal }
  );

export interface SearchOptions {
  readonly boundary: "inclusive" | "exclusive";
  readonly horizonMs: number; // Inclusive end of the search
}

export interface Occurrence {
  readonly instantMs: number;
  readonly civilDate: string; // YYYY-MM-DD in timeZone
  readonly localTime: string;
  readonly timeZone: string;
}

export type CalendarError =
  | "invalid_rule"
  | "invalid_civil_time"
  | "invalid_reference"
  | "invalid_horizon"
  | "invalid_boundary"
  | "invalid_time_zone"
  | "nonexistent_civil_time"
  | "ambiguous_civil_time";

type Result<T> = { ok: true; value: T } | { ok: false; code: CalendarError };

const DAY = 86_400_000;
const SECOND = 1_000;
const HOUR = 3_600_000;
const formatters = new Map<string, Intl.DateTimeFormat>();
const START = Date.UTC(1900, 0, 1);
const END = Date.UTC(2100, 0, 1) - 1;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function formatter(timeZone: unknown): Intl.DateTimeFormat | undefined {
  // Intl also accepts numeric offsets on some runtimes. Only names are valid.
  if (
    typeof timeZone !== "string" ||
    !/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(timeZone)
  ) {
    return undefined;
  }
  const cached = formatters.get(timeZone);
  if (cached) return cached;
  try {
    const zone = new Intl.DateTimeFormat("sv-SE", {
      timeZone,
      calendar: "gregory",
      numberingSystem: "latn",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(timeZone, zone);
    return zone;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return undefined;
  }
}

const utcFormatter = formatter("UTC")!;

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

function inRange(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= START &&
    value <= END
  );
}

export function validateRecurrence(input: unknown): Result<RecurrenceRule> {
  if (!isRecord(input)) return { ok: false, code: "invalid_rule" };
  const { frequency, weekday, ordinal, localTime, timeZone } = input;
  if (
    (frequency !== "weekly" && frequency !== "monthly") ||
    typeof weekday !== "number" ||
    !Number.isInteger(weekday) ||
    weekday < 0 ||
    weekday > 6 ||
    typeof localTime !== "string" ||
    localTime.length !== 5 ||
    !TIME.test(localTime) ||
    (frequency === "weekly" && ordinal !== undefined) ||
    (frequency === "monthly" &&
      ordinal !== "last" &&
      (typeof ordinal !== "number" ||
        !Number.isInteger(ordinal) ||
        ordinal < 1 ||
        ordinal > 5))
  ) {
    return { ok: false, code: "invalid_rule" };
  }
  if (typeof timeZone !== "string" || !formatter(timeZone)) {
    return { ok: false, code: "invalid_time_zone" };
  }
  const fields = { weekday: weekday as Weekday, localTime, timeZone };
  return {
    ok: true,
    value:
      frequency === "weekly"
        ? { ...fields, frequency }
        : { ...fields, frequency, ordinal: ordinal as Ordinal },
  };
}

function timeOfDay(localTime: string): number {
  const [hour, minute] = localTime.split(":").map(Number);
  return (hour * 60 + minute) * 60_000;
}

function civilInstants(civilMs: number, zone: Intl.DateTimeFormat): number[] {
  // The formatter emits Gregorian YYYY-MM-DD HH:mm:ss with Latin digits.
  // Treat that civil reading as UTC solely to recover the offset in seconds.
  const offsetAt = (instant: number) =>
    Date.parse(zone.format(instant).replace(" ", "T") + "Z") - instant;
  const offsets = new Set<number>();
  for (let probe = civilMs - DAY; probe <= civilMs + DAY; probe += HOUR) {
    offsets.add(offsetAt(probe));
  }
  // Also probe immediately around each inferred instant near a transition.
  for (const offset of [...offsets]) {
    const candidate = civilMs - offset;
    offsets.add(offsetAt(candidate - SECOND));
    offsets.add(offsetAt(candidate));
    offsets.add(offsetAt(candidate + SECOND));
  }

  const wallTime = utcFormatter.format(civilMs);
  return [...offsets]
    .map((offset) => civilMs - offset)
    .filter((candidate) => zone.format(candidate) === wallTime)
    .sort((first, second) => first - second);
}

/** Resolve a civil minute in calendar years 1900–2099 from the runtime's ICU/tzdata. */
export function resolveCivilTime(
  civilDate: unknown,
  localTime: unknown,
  timeZone: unknown,
): Result<number> {
  const parts = typeof civilDate === "string" ? DATE.exec(civilDate) : null;
  if (
    !parts ||
    civilDate !== parts[0] ||
    typeof localTime !== "string" ||
    localTime.length !== 5 ||
    !TIME.test(localTime)
  ) {
    return { ok: false, code: "invalid_civil_time" };
  }
  const [, year, month, day] = parts;
  const civilMs =
    Date.UTC(Number(year), Number(month) - 1, Number(day)) +
    timeOfDay(localTime);
  if (
    !inRange(civilMs) ||
    new Date(civilMs).toISOString().slice(0, 10) !== civilDate
  ) {
    return { ok: false, code: "invalid_civil_time" };
  }
  const zone = formatter(timeZone);
  if (!zone) return { ok: false, code: "invalid_time_zone" };
  const matches = civilInstants(civilMs, zone);
  if (!matches.length) return { ok: false, code: "nonexistent_civil_time" };
  if (matches.length > 1) return { ok: false, code: "ambiguous_civil_time" };
  return { ok: true, value: matches[0] };
}

function* candidateDays(rule: RecurrenceRule, start: number, end: number) {
  if (rule.frequency === "weekly") {
    const offset = (rule.weekday - new Date(start).getUTCDay() + 7) % 7;
    for (let day = start + offset * DAY; day <= end; day += 7 * DAY) {
      yield day;
    }
    return;
  }

  const first = new Date(start);
  let year = first.getUTCFullYear();
  let month = first.getUTCMonth();
  let monthStart = Date.UTC(year, month, 1);
  while (monthStart <= end) {
    const nextMonth = Date.UTC(year, month + 1, 1);
    const lastDay = nextMonth - DAY;
    const candidate =
      rule.ordinal === "last"
        ? lastDay -
          ((new Date(lastDay).getUTCDay() - rule.weekday + 7) % 7) * DAY
        : monthStart +
          (((rule.weekday - new Date(monthStart).getUTCDay() + 7) % 7) +
            7 * (rule.ordinal - 1)) *
            DAY;
    if (candidate >= start && candidate <= end && candidate < nextMonth)
      yield candidate;
    monthStart = nextMonth;
    if (++month === 12) {
      month = 0;
      year++;
    }
  }
}

/**
 * Search using UTC references from 1900 through 2099. Both ends are explicit.
 * A gap inside the projected civil window is an error. A fold is an error
 * whenever at least one matching instant is inside the requested window.
 */
export function nextOccurrence(
  input: unknown,
  referenceMs: number,
  options: SearchOptions,
): Result<Occurrence | null> {
  const validated = validateRecurrence(input);
  if (!validated.ok) return validated;
  if (!inRange(referenceMs)) return { ok: false, code: "invalid_reference" };
  if (!inRange(options?.horizonMs) || options.horizonMs < referenceMs) {
    return { ok: false, code: "invalid_horizon" };
  }
  if (options.boundary !== "inclusive" && options.boundary !== "exclusive") {
    return { ok: false, code: "invalid_boundary" };
  }
  const rule = validated.value;
  const zone = formatter(rule.timeZone)!;
  const lower =
    Math.ceil(
      (referenceMs + (options.boundary === "exclusive" ? 1 : 0)) / SECOND,
    ) * SECOND;
  const upper = Math.floor(options.horizonMs / SECOND) * SECOND;
  if (lower > upper) return { ok: true, value: null };
  const lowerWall = zone.format(lower);
  const upperWall = zone.format(upper);
  const dayFloor = (ms: number) => Math.floor(ms / DAY) * DAY;
  // Include the adjacent civil days because UTC and local dates can differ.
  for (const day of candidateDays(
    rule,
    dayFloor(lower - DAY),
    dayFloor(upper + DAY),
  )) {
    const civilMs = day + timeOfDay(rule.localTime);
    if (civilMs + DAY < lower || civilMs - DAY > upper) continue;
    const matches = civilInstants(civilMs, zone);
    if (!matches.length) {
      const wallTime = utcFormatter.format(civilMs);
      if (wallTime >= lowerWall && wallTime <= upperWall) {
        return { ok: false, code: "nonexistent_civil_time" };
      }
      continue;
    }
    const instantMs = matches.find(
      (instant) => instant >= lower && instant <= upper,
    );
    if (instantMs === undefined) continue;
    if (matches.length > 1) return { ok: false, code: "ambiguous_civil_time" };
    return {
      ok: true,
      value: {
        instantMs,
        civilDate: new Date(civilMs).toISOString().slice(0, 10),
        localTime: rule.localTime,
        timeZone: rule.timeZone,
      },
    };
  }
  return { ok: true, value: null };
}
