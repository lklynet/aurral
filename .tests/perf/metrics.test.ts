import { expect, test } from "vite-plus/test";
import { parseComparison, parseRun, renderComparison } from "../../scripts/perf-report.mts";
import { profileStatements, requestBatches, timings, workloadMetric } from "./metrics.ts";
import { renderSummary } from "./summary.ts";

const seed = { artists: 120, albums: 837, tracks: 10044 };
const sample = (ms: number) => ({
  ms,
  rows: ms * 3,
  queries: ms,
  cpuMs: ms / 2,
  allocatedBytes: ms * 1024,
  sqlMs: ms / 4,
  changes: 0,
  scans: ["library_tracks"],
  fullScans: 2,
  sorts: 3,
  calls: { metadata: 1, "fake.invalid": 2 },
  bytes: 4096,
  statements: [
    {
      source: "SELECT title FROM library_tracks WHERE id = ?",
      plan: ["SCAN library_tracks"],
      count: ms,
      rows: ms,
      ms: ms / 4,
    },
  ],
});
const result = { first: sample(40), warm: [sample(3), sample(2), sample(50)] };

test("the first and warm measurements remain separate and SQL stays in the local profiler", () => {
  const metric = workloadMetric(result);
  expect(metric).toMatchObject({
    samples: [3, 2, 50],
    queries: 3,
    rows: 9,
    calls: 3,
    scans: 2,
    firstMs: 40,
    firstQueries: 40,
    firstRows: 120,
    firstCalls: 3,
    cpuMs: 1.5,
    sqlMs: 0.75,
    firstSqlMs: 10,
    allocatedBytes: 3072,
    firstAllocatedBytes: 40960,
  });
  expect(JSON.stringify(metric)).not.toContain("SELECT");
  expect(profileStatements("tracks", result)).toContain("SCAN library_tracks");
  expect(profileStatements("tracks", result)).toContain("55 executions, 55 rows  SELECT title");
  const summary = renderSummary({ version: 1, seed, metrics: { tracks: metric } });
  expect(summary).toMatch(/tracks.*40\.0 ms.*2\.0 ms.*3\.0 ms.*50\.0 ms/);
  expect(
    timings([
      { ms: 10, scriptMs: 1 },
      { ms: 20, scriptMs: 4 },
    ]),
  ).toEqual({ kind: "time", samples: [10, 20], scriptMs: 2.5 });
});

test("only bounded numeric observations and safe names can enter a PR comment", () => {
  const metric = { kind: "time", samples: [1, 2], queries: 2, sqlMs: 0.5 };
  const data = (name: string, value: unknown) => ({ version: 1, seed, metrics: { [name]: value } });
  const run = parseRun(data("queue", { ...metric, debug: "<details>untrusted</details>" }));
  expect(run.metrics.queue).toEqual(metric);
  for (const name of ["<summary>", "queue | 0", "text\nbody", "__proto__", "a".repeat(81)]) {
    expect(() => parseRun(data(name, metric))).toThrow();
  }
  for (const invalid of [
    { rows: -1 },
    { cpuMs: Infinity },
    { bytes: 1e12 },
    { scriptMs: "1" },
    { samples: [] },
    { samples: Array(1001).fill(1) },
  ]) {
    expect(() => parseRun(data("queue", { ...metric, ...invalid }))).toThrow();
  }
  expect(() => parseComparison({ base: [], head: [run] })).toThrow();
  expect(() => parseComparison({ base: Array(11).fill(run), head: Array(11).fill(run) })).toThrow();
});

test("the PR comment fits even when every long workload name has changed", () => {
  const data = (prefix: string) =>
    parseRun({
      version: 1,
      seed,
      metrics: Object.fromEntries(
        Array.from({ length: 500 }, (_, index) => [
          prefix + String(index).padStart(70, "x"),
          workloadMetric(result),
        ]),
      ),
    });
  const { markdown } = renderComparison(
    { base: [data("base")], head: [data("head")] },
    { full: false },
  );
  expect(markdown.length).toBeLessThan(65_000);
  expect(markdown).toContain("comparison artifact");
});

test("request batches keep every workload intact and in order, including workers without HTTP", () => {
  const batch = (counts: number[]) => requestBatches(counts, (count) => count);
  expect(batch([])).toEqual([]);
  expect(batch([0, 1600, 2900, 0, 32, 4500])).toEqual([[0, 1600, 2900, 0], [32], [4500]]);
  expect(() => batch([4501])).toThrow(/--samples/);
});

test("focused diffs show database and provider work without claiming to have checked budgets", () => {
  const metric = workloadMetric(result);
  const base = parseRun({ version: 1, seed, metrics: { queue: metric } });
  const head = parseRun({
    version: 1,
    seed,
    metrics: { queue: { ...metric, sorts: 2, scans: 1, calls: 0 } },
  });
  const { markdown } = renderComparison({ base: [base], head: [head] }, { full: false });
  expect(markdown).not.toContain("Nothing grew past its budget");
  expect(markdown).toContain("sorts | scans | calls");
  expect(markdown).toContain("3 → 2 | 2 → 1 | 3 → 0");
});

test("a change in sample count cannot masquerade as a change in the lower quartile", () => {
  const metric = workloadMetric(result);
  const base = parseRun({ version: 1, seed, metrics: { queue: metric } });
  const head = parseRun({ version: 1, seed, metrics: { queue: { ...metric, samples: [3] } } });
  expect(() => renderComparison({ base: [base], head: [head] }, { full: false })).toThrow(
    /sample count/,
  );
});
