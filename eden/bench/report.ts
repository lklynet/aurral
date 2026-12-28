import * as v from "valibot";

const interval = v.tuple([v.number(), v.number()]);
export type Interval = v.InferOutput<typeof interval>;

export const probeReport = v.object({
  queries: v.number(),
  writes: v.number(),
  statements: v.record(v.string(), v.object({ count: v.number(), ms: v.number() })),
  provider: v.array(interval),
  metadata: v.array(interval),
});
export type ProbeReport = v.InferOutput<typeof probeReport>;

export type ScenarioResult = {
  jobs: number;
  settled: Record<string, number>;
  retries: number;
  wallMs: number;
  overheadMsPerJob: number;
  waitMsPerJob: number;
  firstPlayableMs: number | null;
  jobsPerMinute: number;
  queriesPerJob: number;
  writesPerJob: number;
  sqlMsPerJob: number;
  cpuMsPerJob: number;
  peakMemoryMb: number;
  peakToolMemoryMb: number;
  providerMsPerJob: number;
  providerCalls: number;
  metadataCalls: number;
  busiestStatements: { sql: string; perJob: number; msPerJob: number }[];
};

export const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

export const length = (intervals: Interval[]) => sum(intervals.map(([start, end]) => end - start));

type SqlTotals = Pick<ProbeReport, "queries" | "writes"> & {
  ms: number;
  statements: Map<string, { count: number; ms: number }>;
};

export function sqlTotals(reports: ProbeReport[]) {
  const totals: SqlTotals = { queries: 0, writes: 0, ms: 0, statements: new Map() };
  for (const report of reports) {
    totals.queries += report.queries;
    totals.writes += report.writes;
    for (const [sql, { count, ms }] of Object.entries(report.statements)) {
      const seen = totals.statements.get(sql) ?? { count: 0, ms: 0 };
      totals.statements.set(sql, { count: seen.count + count, ms: seen.ms + ms });
      totals.ms += ms;
    }
  }
  return totals;
}

export const busiest = (before: SqlTotals, after: SqlTotals, jobs: number) =>
  [...after.statements]
    .map(([sql, entry]) => ({
      sql: sql.replace(/\s+/gu, " ").trim().slice(0, 240),
      perJob: (entry.count - (before.statements.get(sql)?.count ?? 0)) / jobs,
      msPerJob: (entry.ms - (before.statements.get(sql)?.ms ?? 0)) / jobs,
    }))
    .toSorted((left, right) => right.msPerJob - left.msPerJob)
    .slice(0, 40);

// The part of a run in which at least one of these was in flight.
export function covered(intervals: Interval[], from: number, to: number) {
  let end = from;
  let total = 0;
  for (const [start, stop] of intervals.toSorted((left, right) => left[0] - right[0])) {
    const begin = Math.max(start, end);
    const finish = Math.min(stop, to);
    if (finish <= begin) continue;
    total += finish - begin;
    end = finish;
  }
  return total;
}

export const within = (intervals: Interval[], from: number, to: number) =>
  intervals.filter(([start, end]) => end > from && start < to);

const median = (values: number[]) => values.toSorted((a, b) => a - b)[values.length >> 1] ?? 0;

const COLUMNS = {
  jobs: "Jobs",
  overheadMsPerJob: "Overhead / job (ms)",
  waitMsPerJob: "Step waits / job (ms)",
  firstPlayableMs: "First playable (ms)",
  jobsPerMinute: "Jobs / min",
  queriesPerJob: "Queries / job",
  writesPerJob: "Writes / job",
  sqlMsPerJob: "SQL / job (ms)",
  cpuMsPerJob: "CPU / job (ms)",
  peakMemoryMb: "Peak memory (MB)",
  peakToolMemoryMb: "Peak tool memory (MB)",
  providerMsPerJob: "Provider / job (ms)",
} as const;

export function renderTable(results: Record<string, ScenarioResult[]>) {
  const keys = Object.keys(COLUMNS).filter((key): key is keyof typeof COLUMNS => key in COLUMNS);
  const rows = Object.entries(results).map(
    ([name, runs]) =>
      `| ${name} | ${keys.map((key) => Math.round(median(runs.map((run) => run[key] ?? 0)))).join(" | ")} |`,
  );
  return [
    `| Scenario | ${keys.map((key) => COLUMNS[key]).join(" | ")} |`,
    `| --- |${keys.map(() => " ---: |").join("")}`,
    ...rows,
  ].join("\n");
}
