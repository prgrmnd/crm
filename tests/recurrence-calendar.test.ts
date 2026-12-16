import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import {
  nextOccurrence,
  resolveCivilTime,
  validateRecurrence,
  type RecurrenceRule,
} from "../src/lib/recurrence-calendar.ts";

const saoPaulo = "America/Sao_Paulo";
const weekly = {
  frequency: "weekly",
  weekday: 2,
  localTime: "09:00",
  timeZone: saoPaulo,
} as const;

function next(
  rule: RecurrenceRule,
  reference: string,
  horizon: string,
  boundary: "inclusive" | "exclusive" = "exclusive",
) {
  return nextOccurrence(rule, Date.parse(reference), {
    boundary,
    horizonMs: Date.parse(horizon),
  });
}

function expectInstant(
  result: ReturnType<typeof nextOccurrence>,
  expected: string,
) {
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(result.value?.instantMs, Date.parse(expected));
}

test("weekly calculation preserves the configured civil time and crosses year boundaries", () => {
  expectInstant(
    next(weekly, "2026-12-15T11:59Z", "2026-12-22T12:00Z"),
    "2026-12-15T12:00Z",
  );
  expectInstant(
    next({ ...weekly, weekday: 4 }, "2026-12-31T12:01Z", "2027-01-07T12:00Z"),
    "2027-01-07T12:00Z",
  );
});

test("equality is explicit at the reference and the horizon is inclusive", () => {
  const reference = "2026-12-15T12:00Z";
  const horizon = "2026-12-22T12:00Z";
  expectInstant(next(weekly, reference, horizon, "inclusive"), reference);
  expectInstant(next(weekly, reference, horizon, "exclusive"), horizon);
  assert.deepEqual(next(weekly, reference, reference), {
    ok: true,
    value: null,
  });
});

test("the first four monthly ordinals stay inside the selected month", () => {
  for (const [ordinal, day] of [
    [1, "01"],
    [2, "08"],
    [3, "15"],
    [4, "22"],
  ] as const) {
    expectInstant(
      next(
        { ...weekly, frequency: "monthly", weekday: 1, ordinal },
        "2027-02-01T00:00Z",
        "2027-02-28T23:59Z",
      ),
      `2027-02-${day}T12:00Z`,
    );
  }
});

test("last weekday works with 28, 29, 30 and 31 days and in leap years", () => {
  for (const [month, day] of [
    ["2027-02", "26"],
    ["2028-02", "25"],
    ["2027-04", "30"],
    ["2027-01", "29"],
  ]) {
    expectInstant(
      next(
        { ...weekly, frequency: "monthly", weekday: 5, ordinal: "last" },
        `${month}-01T00:00Z`,
        new Date(
          Date.parse(`${month}-01T00:00Z`) + 32 * 86_400_000,
        ).toISOString(),
      ),
      `${month}-${day}T12:00Z`,
    );
  }
  expectInstant(
    next(
      { ...weekly, frequency: "monthly", ordinal: "last" },
      "2028-02-01T00:00Z",
      "2028-03-01T00:00Z",
    ),
    "2028-02-29T12:00Z",
  );
});

test("a missing fifth weekday is skipped until it exists or the horizon ends", () => {
  const fifthMonday = {
    ...weekly,
    frequency: "monthly",
    weekday: 1,
    ordinal: 5,
  } as const;
  assert.deepEqual(
    next(fifthMonday, "2027-02-01T00:00Z", "2027-03-01T00:00Z"),
    { ok: true, value: null },
  );
  expectInstant(
    next(fifthMonday, "2027-02-01T00:00Z", "2027-03-31T00:00Z"),
    "2027-03-29T12:00Z",
  );
  expectInstant(
    next(
      { ...fifthMonday, ordinal: 1 },
      "2026-12-31T12:01Z",
      "2027-01-31T00:00Z",
    ),
    "2027-01-04T12:00Z",
  );
});

test("civil dates can differ from UTC dates and the offset can change", () => {
  assert.deepEqual(
    next(
      { ...weekly, localTime: "23:30" },
      "2026-12-15T12:00Z",
      "2026-12-17T00:00Z",
    ),
    {
      ok: true,
      value: {
        instantMs: Date.parse("2026-12-16T02:30Z"),
        civilDate: "2026-12-15",
        localTime: "23:30",
        timeZone: saoPaulo,
      },
    },
  );
  assert.deepEqual(resolveCivilTime("2018-11-03", "09:00", saoPaulo), {
    ok: true,
    value: Date.parse("2018-11-03T12:00Z"),
  });
  assert.deepEqual(resolveCivilTime("2018-11-04", "09:00", saoPaulo), {
    ok: true,
    value: Date.parse("2018-11-04T11:00Z"),
  });
  assert.deepEqual(resolveCivilTime("1970-01-01", "09:00", "Africa/Monrovia"), {
    ok: true,
    value: Date.parse("1970-01-01T09:44:30Z"),
  });
});

test("historical gaps and folds return different errors, even when the window includes only one fold instant", () => {
  const missing = { ok: false, code: "nonexistent_civil_time" };
  const ambiguous = { ok: false, code: "ambiguous_civil_time" };
  assert.deepEqual(resolveCivilTime("2018-11-04", "00:30", saoPaulo), missing);
  assert.deepEqual(
    resolveCivilTime("2019-02-16", "23:30", saoPaulo),
    ambiguous,
  );
  assert.deepEqual(
    next(
      { ...weekly, weekday: 0, localTime: "00:30" },
      "2018-11-04T02:00Z",
      "2018-11-04T04:00Z",
    ),
    missing,
  );
  assert.deepEqual(
    next(
      { ...weekly, weekday: 6, localTime: "23:30" },
      "2019-02-17T02:00Z",
      "2019-02-17T03:00Z",
    ),
    ambiguous,
  );
  assert.deepEqual(
    next(
      { ...weekly, weekday: 0, localTime: "00:30" },
      "2018-11-04T03:00Z",
      "2018-11-04T04:00Z",
    ),
    { ok: true, value: null },
  );
});

test("rules, civil inputs and zones are validated at runtime", () => {
  for (const rule of [
    null,
    [],
    {},
    { ...weekly, weekday: "2" },
    { ...weekly, weekday: 7 },
    { ...weekly, localTime: "24:00" },
    { ...weekly, localTime: "09:00\n" },
    { ...weekly, ordinal: 1 },
    { ...weekly, frequency: "monthly" },
    { ...weekly, frequency: "monthly", ordinal: 6 },
  ]) {
    assert.deepEqual(validateRecurrence(rule), {
      ok: false,
      code: "invalid_rule",
    });
  }
  for (const timeZone of ["Invalid/Zone", "+03:00", "", null]) {
    assert.deepEqual(validateRecurrence({ ...weekly, timeZone }), {
      ok: false,
      code: "invalid_time_zone",
    });
  }
  for (const [date, time] of [
    ["2027-02-29", "09:00"],
    ["2027-04-31", "09:00"],
    ["1899-12-31", "09:00"],
    ["2100-01-01", "09:00"],
    ["2026-12-15", "09:60"],
  ]) {
    assert.deepEqual(resolveCivilTime(date, time, saoPaulo), {
      ok: false,
      code: "invalid_civil_time",
    });
  }
});

test("invalid instants, reversed horizons and missing boundary are distinct from no result", () => {
  const start = Date.parse("1900-01-01T00:00Z");
  const end = Date.parse("2100-01-01T00:00Z") - 1;
  for (const bad of [
    NaN,
    Infinity,
    -Infinity,
    start - 1,
    end + 1,
    start + 0.5,
  ]) {
    assert.deepEqual(
      nextOccurrence(weekly, bad, { boundary: "inclusive", horizonMs: end }),
      { ok: false, code: "invalid_reference" },
    );
    assert.deepEqual(
      nextOccurrence(weekly, start, { boundary: "inclusive", horizonMs: bad }),
      { ok: false, code: "invalid_horizon" },
    );
  }
  assert.deepEqual(
    nextOccurrence(weekly, start + 1, {
      boundary: "inclusive",
      horizonMs: start,
    }),
    { ok: false, code: "invalid_horizon" },
  );
  assert.deepEqual(
    nextOccurrence(weekly, start, { horizonMs: start } as never),
    { ok: false, code: "invalid_boundary" },
  );
  assert.deepEqual(
    nextOccurrence(weekly, end, { boundary: "exclusive", horizonMs: end }),
    { ok: true, value: null },
  );
});

test("successive exclusive queries are ordered, deterministic and do not duplicate", () => {
  const horizonMs = Date.parse("2027-01-05T12:00Z");
  let reference = Date.parse("2026-12-15T12:00Z");
  for (const expected of [
    "2026-12-22T12:00Z",
    "2026-12-29T12:00Z",
    "2027-01-05T12:00Z",
  ]) {
    const options = { boundary: "exclusive", horizonMs } as const;
    const result = nextOccurrence(weekly, reference, options);
    assert.deepEqual(nextOccurrence(weekly, reference, options), result);
    expectInstant(result, expected);
    assert.ok(result.ok && result.value && result.value.instantMs > reference);
    reference = result.value.instantMs;
  }
});

test("Gregorian February handles a non-leap century and a modern leap year", () => {
  const lastWednesday = {
    ...weekly,
    frequency: "monthly",
    weekday: 3,
    ordinal: "last",
    timeZone: "UTC",
  } as const;
  expectInstant(
    next(lastWednesday, "1900-02-01T00:00Z", "1900-03-01T00:00Z"),
    "1900-02-28T09:00Z",
  );
  assert.deepEqual(resolveCivilTime("1900-02-29", "09:00", "UTC"), {
    ok: false,
    code: "invalid_civil_time",
  });
  expectInstant(
    next(
      { ...lastWednesday, weekday: 4 },
      "2024-02-01T00:00Z",
      "2024-03-01T00:00Z",
    ),
    "2024-02-29T09:00Z",
  );
});

test("calendar results match across independent process time zones", () => {
  const moduleUrl = new URL(
    "../src/lib/recurrence-calendar.ts",
    import.meta.url,
  ).href;
  const script = `
    import { nextOccurrence, resolveCivilTime } from ${JSON.stringify(moduleUrl)};
    const result = nextOccurrence(
      { frequency: "weekly", weekday: 2, localTime: "23:30", timeZone: "America/Sao_Paulo" },
      Date.parse("2026-12-15T12:00Z"),
      { boundary: "exclusive", horizonMs: Date.parse("2026-12-17T00:00Z") },
    );
    process.stdout.write(JSON.stringify([
      result,
      resolveCivilTime("2018-11-04", "00:30", "America/Sao_Paulo"),
      resolveCivilTime("2019-02-16", "23:30", "America/Sao_Paulo"),
    ]));
  `;
  for (const TZ of ["UTC", "America/Sao_Paulo", "America/Los_Angeles"]) {
    const output = execFileSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--experimental-strip-types",
        "--input-type=module",
        "--eval",
        script,
      ],
      {
        env: { ...process.env, TZ },
        encoding: "utf8",
      },
    );
    assert.deepEqual(
      JSON.parse(output),
      [
        {
          ok: true,
          value: {
            instantMs: Date.parse("2026-12-16T02:30Z"),
            civilDate: "2026-12-15",
            localTime: "23:30",
            timeZone: saoPaulo,
          },
        },
        { ok: false, code: "nonexistent_civil_time" },
        { ok: false, code: "ambiguous_civil_time" },
      ],
      TZ,
    );
  }
});

test("a worker-style batch advances 256 occurrences without repeating or drifting", () => {
  const weekMs = 7 * 86_400_000;
  const start = Date.parse("2026-12-15T12:00Z");
  const horizonMs = start + 256 * weekMs;
  let cursor = start;
  for (let index = 1; index <= 256; index++) {
    const result = nextOccurrence(weekly, cursor, {
      boundary: "exclusive",
      horizonMs,
    });
    assert.ok(result.ok && result.value);
    assert.equal(result.value.instantMs, start + index * weekMs);
    cursor = result.value.instantMs;
  }
});
