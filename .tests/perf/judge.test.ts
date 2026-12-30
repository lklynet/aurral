import { renderComparison, requireBudgets, type RunResult } from "../../scripts/perf-report.mts";
import { expect, test } from "vite-plus/test";
import { judge, type MetricKind } from "./judge.ts";

const rounds = (...values: number[]) => values.map((value) => [value, value, value]);
const KIB = 1024;
const MIB = 1024 * KIB;

test.each<[string, MetricKind, number[][], number[][], string | null]>([
  ["a doubled time", "time", rounds(21, 22), rounds(42, 44), null],
  ["a few MiB of memory", "memory", rounds(176 * MIB), rounds(180 * MIB), null],
  ["a heavy new startup cost", "memory", rounds(176 * MIB), rounds(215 * MIB), "bigger"],
  [
    "memory that fell in one round",
    "memory",
    rounds(176 * MIB, 210 * MIB),
    rounds(200 * MIB, 209 * MIB),
    null,
  ],
  ["a few KiB of bundle", "size", rounds(300 * KIB), rounds(303 * KIB), null],
  ["a heavy new import", "size", rounds(300 * KIB), rounds(330 * KIB), "bigger"],
  ["a dropped dependency", "size", rounds(330 * KIB), rounds(300 * KIB), "smaller"],
])("%s", (_, kind, base, head, verdict) => {
  expect(judge(kind, base, head).verdict).toBe(verdict);
});

test("a comparison needs both budgets on each side in every round", () => {
  const seed = { artists: 1, albums: 1, tracks: 1 };
  const metrics: RunResult["metrics"] = {
    "initial JS and CSS, gzip": { kind: "size", samples: [KIB] },
    "server memory at startup": { kind: "memory", samples: [MIB] },
  };
  const full = { version: 1 as const, seed, metrics };
  for (const side of ["head", "base"] as const) {
    for (const name of Object.keys(metrics)) {
      const partial = {
        ...full,
        metrics: Object.fromEntries(Object.entries(metrics).filter(([key]) => key !== name)),
      };
      const comparison = { head: [full, full], base: [full, full] };
      expect(() => requireBudgets({ ...comparison, [side]: [full, partial] })).toThrow(name);
    }
  }
});

const run = (metrics: RunResult["metrics"]): RunResult => ({
  version: 1,
  seed: { artists: 120, albums: 837, tracks: 10038 },
  metrics: {
    "initial JS and CSS, gzip": { kind: "size", samples: [KIB] },
    "server memory at startup": { kind: "memory", samples: [MIB] },
    ...metrics,
  },
});

test("new benchmarks show their first result and removed benchmarks remain visible", () => {
  const base = run({ retired: { kind: "time", samples: [7] } });
  const head = run({ added: { kind: "time", samples: [42], queries: 17 } });
  const { markdown } = renderComparison({ base: [base], head: [head] });
  expect(markdown).toMatch(/added.*42\.0 ms.*new.*17/);
  expect(markdown).toMatch(/retired.*7\.0 ms.*removed/);
});

test("switching from the old runner to first and warm samples cannot claim a speedup", () => {
  const previous = run({ queue: { kind: "time", samples: [80], queries: 4 } });
  const current = run({
    queue: { kind: "time", samples: [10], firstMs: 90, queries: 4, rows: 10 },
  });
  const { markdown } = renderComparison({
    base: [previous, previous],
    head: [current, current],
  });
  expect(markdown).toMatch(/queue.*80\.0 ms.*10\.0 ms.*changed method/);
  expect(markdown).not.toMatch(/\*\*faster\*\*|-\d+%/);
});

test("incomplete rounds, different fixtures and mismatched units cannot give a clean report", () => {
  const full = run({ search: { kind: "time", samples: [4] } });
  const missing = run({});
  const differentSeed = { ...full, seed: { ...full.seed, tracks: 100 } };
  const otherUnit = run({ search: { kind: "size", samples: [4] } });
  for (const invalid of [missing, differentSeed, otherUnit]) {
    expect(() => renderComparison({ base: [full, full], head: [full, invalid] })).toThrow();
  }
});

test("repeated timing shifts are advisory and one noisy round cannot qualify", () => {
  const base = rounds(30, 33);
  const slower = rounds(40, 45);
  expect(judge("time", base, slower)).toMatchObject({ timing: "slower", verdict: null });
  expect(judge("time", slower, base)).toMatchObject({ timing: "faster", verdict: null });
  expect(judge("time", base, rounds(75, 32)).timing).toBeNull();
  expect(judge("time", rounds(1, 2), rounds(4, 5)).timing).toBeNull();
  expect(judge("time", rounds(20), rounds(400)).timing).toBeNull();
});

test("a missing lazy route or a wrong budget unit cannot turn a regression green", () => {
  const base = run({ "library JS and CSS, gzip": { kind: "size", samples: [300 * KIB] } });
  const head = run({ "library JS and CSS, gzip": { kind: "size", samples: [330 * KIB] } });
  expect(renderComparison({ base: [base], head: [head] }).grew).toBe(1);
  expect(() => requireBudgets({ base: [base], head: [run({})] })).toThrow("library JS");
  const wrong = run({ "initial JS and CSS, gzip": { kind: "time", samples: [20] } });
  expect(() => requireBudgets({ base: [wrong], head: [wrong] })).toThrow("initial JS");
});

test("reports show the median resource counts across rounds and the browser's own work", () => {
  const makeRun = (queries: number) =>
    run({
      queue: {
        kind: "time",
        samples: [12, 14, 20],
        firstMs: 32,
        queries,
        rows: 40,
        changes: 3,
        bytes: 10 * KIB,
        cpuMs: 9,
        sqlMs: 7,
      },
      browser: {
        kind: "time",
        samples: [50, 60],
        scriptMs: 25,
        layoutMs: 10,
        nodes: 600,
        apiRequests: 8,
        transferBytes: 100 * KIB,
      },
    });
  const { markdown, grew } = renderComparison({
    base: [makeRun(2), makeRun(4)],
    head: [makeRun(4), makeRun(6)],
  });
  expect(grew).toBe(0);
  expect(markdown).toMatch(/queue.*32\.0 ms.*3 → 5.*40.*10\.0 KiB/);
  expect(markdown).toMatch(/browser.*25\.0 ms.*10\.0 ms.*600.*8.*100\.0 KiB/);
});
