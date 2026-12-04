/**
 * This oracle owns release date normalization and release window predicates in
 * `lib/releaseDate.ts`.
 *
 * ```ts
 * yearFirstReleaseDate("25/03/2022") // → "2022-03-25"
 * yearFirstReleaseDate("29/02/2023") // → "2023" (not a real leap day)
 * yearFirstReleaseDate("00/00/2022") // → "2022" (impossible month/day)
 * isNewRelease("2026-11-01", now)    // → true iff within (now - 60d, now] UTC
 * ```
 *
 * Why did `yearFirstReleaseDate` store `"2022-00-00"`, `"2022-03-99"`, and
 * `"2022-02-31"`? It only checked `Number(month) <= 12`, never verifying that
 * `(year, month, day)` is a real calendar date without UTC rollover.
 *
 * Two moving parts govern the contract: unambiguous calendar-valid
 * `D/M/YYYY` or `M/D/YYYY` conversion (falling back to `YYYY` whenever
 * ambiguous or invalid), and UTC day-string window comparisons for
 * `isUnreleased`, `releasedSince`, and `isNewRelease`.
 *
 * For every input string, `yearFirstReleaseDate` trims it, returns `null` when
 * blank, preserves non-DMY/MDY strings as trimmed, and for `a<sep>b<sep>YYYY`
 * (separators `.`, `/`, `-`) returns `YYYY-MM-DD` iff month and day are
 * unambiguous (`a > 12`, `b > 12`, or numeric `a === b`) and round-trip as a
 * real UTC calendar date (including leap years), otherwise returns `YYYY`
 * (`lib/releaseDate.ts`; Decision by Lee (GitHub lklynet) via Sol review,
 * 2026-12-04).
 *
 * For every release date string and UTC timestamps `since` and `now`,
 * `utcDay(t)` returns `YYYY-MM-DD` in UTC; `day` is the trimmed first 10 chars
 * when starting with 4 digits (else `null`); `isUnreleased(d, now)` holds iff
 * `day > utcDay(now)`; `releasedSince(d, since, now)` holds iff
 * `utcDay(since) < day <= utcDay(now)`; `isNewRelease(d, now)` holds iff
 * trimmed `d` starts with `YYYY-MM-DD` and `releasedSince(d, now - 60d, now)`
 * (`lib/releaseDate.ts`; Decision by Lee (GitHub lklynet) via Sol review,
 * 2026-12-04).
 *
 * The models compute calendar validity via UTC round-trip and window bounds
 * directly without calling `lib/releaseDate.ts`. Limits: valid ISO dates passed
 * to `yearFirstReleaseDate` are returned unchanged (not calendar-validated).
 */

import fc from "fast-check";
import { differs, oracleProperty, pass, violation, type Observation } from "@tanstack/oracles";
import {
  isNewRelease,
  isUnreleased,
  releasedSince,
  utcDay,
  yearFirstReleaseDate,
} from "../../lib/releaseDate.ts";

function readError(observations: ReadonlyArray<Observation>): string | null {
  const entry = observations.find((o) => o.checkpoint === "error");
  return typeof entry?.value === "string" ? entry.value : null;
}

function readObs<T>(observations: ReadonlyArray<Observation>, checkpoint: string): T | undefined {
  return observations.find((o) => o.checkpoint === checkpoint)?.value as T | undefined;
}

function isRealUtcDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

// --- Law 1: yearFirstReleaseDate ---

type YearFirstHistory =
  | { kind: "dmy"; first: string; sep1: string; second: string; sep2: string; year: string }
  | { kind: "raw"; text: string };

const SEP_ARB = fc.constantFrom("/", "-", ".");
const PART_ARB = fc.constantFrom(
  "0",
  "00",
  "1",
  "01",
  "2",
  "02",
  "5",
  "05",
  "12",
  "13",
  "25",
  "28",
  "29",
  "30",
  "31",
  "99",
);
const YEAR_ARB = fc.constantFrom("2020", "2022", "2023", "2024", "1900", "2000");

const yearFirstArb: fc.Arbitrary<YearFirstHistory> = fc.oneof(
  fc.record({
    kind: fc.constant("dmy" as const),
    first: PART_ARB,
    sep1: SEP_ARB,
    second: PART_ARB,
    sep2: SEP_ARB,
    year: YEAR_ARB,
  }),
  fc.record({
    kind: fc.constant("raw" as const),
    text: fc.constantFrom("", "   ", "2022-03-25", "2022", "2022-03", "not-a-date"),
  }),
);

function renderYearFirst(h: YearFirstHistory): string {
  return h.kind === "raw" ? h.text : `${h.first}${h.sep1}${h.second}${h.sep2}${h.year}`;
}

oracleProperty({
  id: "release-date-year-first",
  owns: ["lib/releaseDate.ts#yearFirstReleaseDate"],
  law: {
    statement:
      "For every input string, yearFirstReleaseDate trims it, returns null when blank, preserves non-DMY/MDY strings, and for a<sep>b<sep>YYYY returns YYYY-MM-DD iff month and day are unambiguous and form a real UTC calendar date (including leap years), otherwise returns YYYY.",
    authority: "lib/releaseDate.ts; Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04",
    limits: "Non-DMY/MDY strings pass through trimmed.",
  },
  histories: {
    arbitrary: yearFirstArb,
    runs: 120,
    fixedSeeds: [20261204],
    states: [
      "impossible-zero-date",
      "impossible-day-99",
      "non-leap-feb-29",
      "leap-feb-29",
      "ambiguous-kept-year",
      "equal-numeric-parts",
    ],
    constructed: [
      {
        name: "zero-month-day-falls-back-to-year",
        enters: ["impossible-zero-date"],
        build: (): YearFirstHistory => ({
          kind: "dmy",
          first: "00",
          sep1: "/",
          second: "00",
          sep2: "/",
          year: "2022",
        }),
      },
      {
        name: "day-99-falls-back-to-year",
        enters: ["impossible-day-99"],
        build: (): YearFirstHistory => ({
          kind: "dmy",
          first: "99",
          sep1: "/",
          second: "02",
          sep2: "/",
          year: "2022",
        }),
      },
      {
        name: "non-leap-feb-29-falls-back-to-year",
        enters: ["non-leap-feb-29"],
        build: (): YearFirstHistory => ({
          kind: "dmy",
          first: "29",
          sep1: "/",
          second: "02",
          sep2: "/",
          year: "2023",
        }),
      },
      {
        name: "leap-feb-29-accepted",
        enters: ["leap-feb-29"],
        build: (): YearFirstHistory => ({
          kind: "dmy",
          first: "29",
          sep1: "-",
          second: "02",
          sep2: "/",
          year: "2024",
        }),
      },
      {
        name: "ambiguous-date-keeps-year",
        enters: ["ambiguous-kept-year"],
        build: (): YearFirstHistory => ({
          kind: "dmy",
          first: "02",
          sep1: "/",
          second: "05",
          sep2: "/",
          year: "2022",
        }),
      },
      {
        name: "equal-numeric-1-01-resolved",
        enters: ["equal-numeric-parts"],
        build: (): YearFirstHistory => ({
          kind: "dmy",
          first: "1",
          sep1: "/",
          second: "01",
          sep2: "/",
          year: "2022",
        }),
      },
    ],
  },
  model: (h) => {
    if (h.kind === "raw") {
      const trimmed = h.text.trim();
      return trimmed || null;
    }
    const a = Number(h.first);
    const b = Number(h.second);
    const y = Number(h.year);
    let d: number | null = null;
    let m: number | null = null;
    if (a > 12 || a === b) {
      d = a;
      m = b;
    } else if (b > 12) {
      d = b;
      m = a;
    }
    if (d !== null && m !== null && isRealUtcDate(y, m, d)) {
      return `${h.year}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    }
    return h.year;
  },
  reached: (h) => {
    if (h.kind !== "dmy") return [];
    const a = Number(h.first);
    const b = Number(h.second);
    const y = Number(h.year);
    const states: Array<string> = [];
    if (a === 0 && b === 0) states.push("impossible-zero-date");
    if (a === 99 || b === 99) states.push("impossible-day-99");
    if ((a === 29 && b === 2) || (b === 29 && a === 2)) {
      states.push(isRealUtcDate(y, 2, 29) ? "leap-feb-29" : "non-leap-feb-29");
    }
    if (a <= 12 && b <= 12 && a !== b) states.push("ambiguous-kept-year");
    if (a === b && a >= 1 && a <= 12) states.push("equal-numeric-parts");
    return states;
  },
  driver: (h, observe) => {
    try {
      observe("out", yearFirstReleaseDate(renderYearFirst(h)));
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_h, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "year-first");
    return differs("out", "year-first", readObs(observations, "out"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "invalid-calendar-date-rejected",
      law: "year-first",
      history: { constructed: "non-leap-feb-29-falls-back-to-year" },
      corrupt: (trace) =>
        trace.map((obs) => (obs.checkpoint === "out" ? { ...obs, value: "2023-02-29" } : obs)),
    },
  ],
});

// --- Law 2: Release window predicates ---

type WindowHistory = {
  releaseDate: string | null;
  nowDayOffset: number;
  sinceDaysAgo: number;
};

const BASE_UTC = Date.UTC(2026, 5, 15, 12, 0, 0);

const windowArb: fc.Arbitrary<WindowHistory> = fc.record({
  releaseDate: fc.constantFrom(
    null,
    "",
    "not-a-date",
    "2026",
    "2026-06",
    "  2026-06-15  ",
    "2026-06-15T00:00:00Z",
    "2026-06-16",
    "2026-04-16",
    "2026-04-17",
    "2026-01-01",
  ),
  nowDayOffset: fc.integer({ min: -5, max: 5 }),
  sinceDaysAgo: fc.integer({ min: 0, max: 90 }),
});

oracleProperty({
  id: "release-date-windows",
  owns: [
    "lib/releaseDate.ts#utcDay",
    "lib/releaseDate.ts#isUnreleased",
    "lib/releaseDate.ts#releasedSince",
    "lib/releaseDate.ts#isNewRelease",
  ],
  law: {
    statement:
      "For every release date and UTC timestamps since and now, utcDay returns YYYY-MM-DD, isUnreleased holds iff trimmed day > utcDay(now), releasedSince holds iff utcDay(since) < day <= utcDay(now), and isNewRelease requires trimmed YYYY-MM-DD prefix and releasedSince(d, now - 60d, now).",
    authority: "lib/releaseDate.ts; Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04",
    limits: "Finite UTC timestamps.",
  },
  histories: {
    arbitrary: windowArb,
    runs: 100,
    fixedSeeds: [20261204],
    states: ["exact-60-day-boundary", "future-unreleased", "partial-year-not-new"],
    constructed: [
      {
        name: "exact-60-day-new-release-boundary",
        enters: ["exact-60-day-boundary"],
        build: (): WindowHistory => ({
          releaseDate: "2026-04-16",
          nowDayOffset: 0,
          sinceDaysAgo: 60,
        }),
      },
      {
        name: "future-date-unreleased",
        enters: ["future-unreleased"],
        build: (): WindowHistory => ({
          releaseDate: "2026-06-16",
          nowDayOffset: 0,
          sinceDaysAgo: 30,
        }),
      },
      {
        name: "year-only-never-new-release",
        enters: ["partial-year-not-new"],
        build: (): WindowHistory => ({
          releaseDate: "2026",
          nowDayOffset: 0,
          sinceDaysAgo: 90,
        }),
      },
    ],
  },
  model: (h) => {
    const now = BASE_UTC + h.nowDayOffset * 86_400_000;
    const since = now - h.sinceDaysAgo * 86_400_000;
    const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const nowStr = fmt(now);
    const sinceStr = fmt(since);
    const newSinceStr = fmt(now - 60 * 86_400_000);
    const trimmed = (h.releaseDate ?? "").trim();
    const prefix = trimmed.slice(0, 10);
    const day = /^\d{4}/.test(prefix) ? prefix : null;
    return {
      utc: nowStr,
      unreleased: day !== null && day > nowStr,
      since: day !== null && day > sinceStr && day <= nowStr,
      isNew:
        /^\d{4}-\d{2}-\d{2}/.test(trimmed) && day !== null && day > newSinceStr && day <= nowStr,
    };
  },
  reached: (h) => {
    const states: Array<string> = [];
    if (h.releaseDate === "2026-04-16" && h.nowDayOffset === 0)
      states.push("exact-60-day-boundary");
    if (h.releaseDate === "2026-06-16" && h.nowDayOffset === 0) states.push("future-unreleased");
    if (h.releaseDate === "2026") states.push("partial-year-not-new");
    return states;
  },
  driver: (h, observe) => {
    try {
      const now = BASE_UTC + h.nowDayOffset * 86_400_000;
      const since = now - h.sinceDaysAgo * 86_400_000;
      observe("out", {
        utc: utcDay(now),
        unreleased: isUnreleased(h.releaseDate, now),
        since: releasedSince(h.releaseDate, since, now),
        isNew: isNewRelease(h.releaseDate, now),
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_h, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "release-windows");
    return differs("out", "release-windows", readObs(observations, "out"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "wrong-unreleased-rejected",
      law: "release-windows",
      history: { constructed: "future-date-unreleased" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out" && obs.value && typeof obs.value === "object"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), unreleased: false } }
            : obs,
        ),
    },
  ],
});
