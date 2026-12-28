import type { startPerfApp } from "./harness.ts";
import { median } from "./judge.ts";
import { detailKeys, type Metric } from "../../scripts/perf-report.mts";

type App = Awaited<ReturnType<typeof startPerfApp>>;
type Measurement = Awaited<ReturnType<App["run"]>>;
type Sample = Measurement["first"];

export const precision = (value: number) => Math.round(value * 1000) / 1000;

// Leave room in the 5,000-request window for assets and setup. Keep each
// workload's first and warm samples together so they share the same caches.
export function requestBatches<T>(items: T[], requests: (item: T) => number) {
  const batches: T[][] = [];
  let total = 0;
  for (const item of items) {
    const count = requests(item);
    if (count > 4500) throw new Error("Too many requests for one workload. Reduce --samples.");
    if (!batches.length || total + count > 4500) {
      batches.push([]);
      total = 0;
    }
    batches.at(-1)!.push(item);
    total += count;
  }
  return batches;
}

function counters(sample: Sample) {
  const { queries, rows, changes, sorts, bytes, cpuMs, sqlMs, ms } = sample;
  const calls = Object.values(sample.calls).reduce((sum, n) => sum + n, 0);
  return {
    queries,
    rows,
    changes,
    sorts,
    bytes,
    cpuMs,
    sqlMs,
    ms,
    calls,
    scans: sample.fullScans,
    allocatedBytes: sample.allocatedBytes,
  };
}

export function timings(
  samples: ({ ms: number } & Partial<Record<(typeof detailKeys)[number], number>>)[],
): Metric {
  const metric: Metric = { kind: "time", samples: samples.map(({ ms }) => precision(ms)) };
  for (const key of detailKeys) {
    const values = samples.map((sample) => sample[key]).filter((value) => value !== undefined);
    if (values.length) metric[key] = precision(median(values));
  }
  return metric;
}

export function workloadMetric({ first, warm }: Measurement): Metric {
  const { ms, queries, rows, calls, bytes, cpuMs, sqlMs } = counters(first);
  return {
    ...timings(warm.map(counters)),
    firstMs: precision(ms),
    firstQueries: queries,
    firstRows: rows,
    firstChanges: first.changes,
    firstScans: first.fullScans,
    firstSorts: first.sorts,
    firstCalls: calls,
    firstBytes: bytes,
    firstAllocatedBytes: first.allocatedBytes,
    firstCpuMs: precision(cpuMs),
    firstSqlMs: precision(sqlMs),
  };
}

// Keep SQL out of the PR artifact. Group by statement text, never by bound values.
export function profileStatements(name: string, { first, warm }: Measurement) {
  const lines = [];
  for (const [label, samples] of [
    ["first", [first]],
    ["warm", warm],
  ] as const) {
    const statements = new Map<
      string,
      { ms: number; count: number; rows: number; plan: string[] }
    >();
    for (const { statements: entries } of samples) {
      for (const entry of entries) {
        const total = statements.get(entry.source) ?? {
          ms: 0,
          count: 0,
          rows: 0,
          plan: entry.plan,
        };
        total.ms += entry.ms;
        total.count += entry.count;
        total.rows += entry.rows;
        statements.set(entry.source, total);
      }
    }
    const top = [...statements.entries()].sort(([, a], [, b]) => b.ms - a.ms).slice(0, 5);
    if (!top.length) continue;
    lines.push(`\n${name} (${label}, totals across ${samples.length} samples)`);
    for (const [sql, totals] of top) {
      const details = `${totals.ms.toFixed(2)} ms, ${totals.count} executions, ${totals.rows} rows`;
      lines.push(`  ${details}  ${sql.replace(/\s+/g, " ").trim().slice(0, 320)}`);
      for (const step of totals.plan) lines.push(`    ${step}`);
    }
  }
  return lines.join("\n");
}
