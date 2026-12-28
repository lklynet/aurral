import { readFileSync } from "node:fs";
import { judge, lowerQuartile, median, type MetricKind } from "../.tests/perf/judge.ts";

// The PR comment runs on main with a write token. Accept only known numeric
// fields from the untrusted comparison artifact and keep this file dependency-free.
export const detailKeys = [
  "queries",
  "rows",
  "changes",
  "sorts",
  "scans",
  "bytes",
  "calls",
  "cpuMs",
  "allocatedBytes",
  "firstAllocatedBytes",
  "sqlMs",
  "firstMs",
  "firstQueries",
  "firstRows",
  "firstChanges",
  "firstScans",
  "firstSorts",
  "firstCalls",
  "firstBytes",
  "firstCpuMs",
  "firstSqlMs",
  "fcpMs",
  "longTasks",
  "blockingMs",
  "scriptMs",
  "layoutMs",
  "heapBytes",
  "nodes",
  "requests",
  "apiRequests",
  "transferBytes",
] as const;
type Detail = (typeof detailKeys)[number];
export type Metric = { kind: MetricKind; samples: number[] } & Partial<Record<Detail, number>>;
export type RunResult = {
  version: 1;
  seed: { artists: number; albums: number; tracks: number };
  metrics: Record<string, Metric>;
};
type Comparison = { base: RunResult[]; head: RunResult[] };

const NAME = /^[\w ,.-]{1,80}$/;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isAmount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value < 1e12;
const isKind = (value: unknown): value is MetricKind =>
  value === "time" || value === "size" || value === "memory";

function parseMetric(name: string, value: unknown): Metric {
  if (!NAME.test(name) || name in Object.prototype || !isRecord(value))
    throw new Error("Unreadable perf metric");
  const { kind, samples } = value;
  if (
    !isKind(kind) ||
    !Array.isArray(samples) ||
    !samples.length ||
    samples.length > 1000 ||
    !samples.every(isAmount)
  ) {
    throw new Error(`Unreadable perf metric: ${name}`);
  }
  const metric: Metric = { kind, samples };
  for (const key of detailKeys) {
    const amount = value[key];
    if (amount === undefined) continue;
    if (!isAmount(amount)) throw new Error(`Invalid ${key} for ${name}`);
    metric[key] = amount;
  }
  return metric;
}

export function parseRun(value: unknown): RunResult {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.seed) || !isRecord(value.metrics))
    throw new Error("Not a perf run result");
  const { artists, albums, tracks } = value.seed;
  const entries = Object.entries(value.metrics);
  if (
    !isAmount(artists) ||
    !isAmount(albums) ||
    !isAmount(tracks) ||
    !entries.length ||
    entries.length > 500
  )
    throw new Error("Not a perf run result");
  return {
    version: 1,
    seed: { artists, albums, tracks },
    metrics: Object.fromEntries(entries.map(([name, metric]) => [name, parseMetric(name, metric)])),
  };
}

export function parseComparison(value: unknown): Comparison {
  if (
    !isRecord(value) ||
    !Array.isArray(value.base) ||
    !Array.isArray(value.head) ||
    !value.head.length ||
    value.head.length > 10 ||
    value.base.length !== value.head.length
  ) {
    throw new Error("Not a perf comparison");
  }
  return { base: value.base.map(parseRun), head: value.head.map(parseRun) };
}

export function format(kind: MetricKind, value: number) {
  if (kind === "time") return value >= 100 ? `${value.toFixed(0)} ms` : `${value.toFixed(1)} ms`;
  if (value < 1024) return `${value} B`;
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MiB`;
  return `${(value / 1024).toFixed(1)} KiB`;
}

export const bundleName = "initial JS and CSS, gzip";
export const memoryName = "server memory at startup";

function validBudget(metric: Metric | undefined, kind: MetricKind) {
  return (
    metric?.kind === kind && metric.samples.length > 0 && metric.samples.every((value) => value > 0)
  );
}

export function requireBudgets({ base, head }: Comparison) {
  const required = new Map<string, MetricKind>([
    [bundleName, "size"],
    [memoryName, "memory"],
  ]);
  for (const [name, metric] of Object.entries(base[0]?.metrics ?? {})) {
    if (metric.kind !== "time" && !required.has(name)) required.set(name, metric.kind);
  }
  for (const [side, rounds] of Object.entries({ base, head })) {
    if (!rounds.length || rounds.length !== head.length) throw new Error("Missing perf round");
    for (const [index, run] of rounds.entries()) {
      for (const [name, kind] of required) {
        if (!validBudget(run.metrics[name], kind)) {
          throw new Error(`Missing or invalid ${name} in ${side} round ${index + 1}`);
        }
      }
    }
  }
}

function sameLibrary(a: RunResult["seed"], b: RunResult["seed"]) {
  return a.tracks === b.tracks && a.albums === b.albums && a.artists === b.artists;
}

function validateRun(run: RunResult, reference: RunResult, head: RunResult) {
  const { seed, metrics } = run;
  if (!sameLibrary(seed, head.seed)) throw new Error("Cannot compare different Library fixtures");
  const names = new Set([...Object.keys(reference.metrics), ...Object.keys(metrics)]);
  for (const name of names) {
    const metric = metrics[name];
    const expected = reference.metrics[name];
    if (
      !metric ||
      !expected ||
      metric.kind !== expected.kind ||
      (metric.firstMs === undefined) !== (expected.firstMs === undefined) ||
      metric.samples.length !== expected.samples.length
    )
      throw new Error(`Inconsistent rounds for ${name}`);
    const other = head.metrics[name];
    if (!other) continue;
    if (other.kind !== metric.kind) throw new Error(`Different units for ${name}`);
    if (other.samples.length !== metric.samples.length)
      throw new Error(`Different sample counts for ${name}`);
  }
}

function validateRounds({ base, head }: Comparison) {
  const first = head[0];
  if (!first || head.length !== base.length) throw new Error("Missing perf round");
  for (const rounds of [base, head]) {
    const [reference] = rounds;
    if (!reference) throw new Error("Missing perf round");
    for (const run of rounds) validateRun(run, reference, first);
  }
  return first;
}

function detail(rounds: Metric[], key: Detail) {
  const values = rounds.map((metric) => metric[key]).filter((value) => value !== undefined);
  if (values.length) return median(values);
}

function change(base: Metric[], head: Metric[], key: Detail, kind?: MetricKind) {
  const previous = detail(base, key);
  const current = detail(head, key);
  const display = (value: number) => (kind ? format(kind, value) : String(value));
  if (current === undefined) return previous === undefined ? "" : display(previous);
  if (previous === undefined) return display(current);
  const tolerance = kind === "time" ? Math.max(5, previous * 0.2) : previous * 0.05;
  if (Math.abs(previous - current) <= tolerance) return display(current);
  return `${display(previous)} → ${display(current)}`;
}

function delta(kind: MetricKind, before: number, after: number) {
  if (before === 0) return after === 0 ? "0%" : `+${format(kind, after)}`;
  const percent = Math.round(((after - before) / before) * 100);
  return `${percent > 0 ? "+" : ""}${percent}%`;
}

function compareSamples(kind: MetricKind, before: Metric[], after: Metric[]) {
  const left = before.map((entry) => entry.samples);
  const right = after.map((entry) => entry.samples);
  const previous = left.length ? format(kind, lowerQuartile(left.flat())) : "";
  const current = right.length ? format(kind, lowerQuartile(right.flat())) : "";
  const unpaired = (difference: string) => ({
    previous,
    current,
    difference,
    label: null,
    impact: 0,
  });
  if (!left.length || !right.length) return unpaired(left.length ? "removed" : "new");
  // The previous runner interleaved pages. Its cache state and instrumentation
  // differ from consecutive first and warm samples even on identical app code.
  if (kind === "time" && (before[0]?.firstMs === undefined) !== (after[0]?.firstMs === undefined))
    return unpaired("changed method");
  const { verdict, timing, baseValue, headValue } = judge(kind, left, right);
  const label = verdict ?? timing;
  const percent = delta(kind, baseValue, headValue);
  const difference = label ? `**${label}** (${percent})` : percent;
  return { previous, current, label, difference, impact: Math.abs(headValue - baseValue) };
}

const sections = {
  budgets: ["asset or memory"],
  browser: [
    "browser",
    "FCP",
    "script",
    "style and layout",
    "blocking",
    "JS heap",
    "elements",
    "API requests",
    "encoded",
  ],
  server: [
    "server",
    "first",
    "CPU",
    "SQL",
    "JS allocated",
    "queries",
    "rows",
    "changes",
    "sorts",
    "scans",
    "calls",
    "bytes",
  ],
};

function columns(metric: Metric, before: Metric[], after: Metric[]) {
  const field = (key: Detail, kind?: MetricKind) => change(before, after, key, kind);
  if (metric.kind !== "time") return { section: "budgets", extra: [] } as const;
  if (metric.scriptMs !== undefined) {
    return {
      section: "browser",
      extra: [
        field("fcpMs", "time"),
        field("scriptMs", "time"),
        field("layoutMs", "time"),
        field("blockingMs", "time"),
        field("heapBytes", "memory"),
        field("nodes"),
        field("apiRequests"),
        field("transferBytes", "size"),
      ],
    } as const;
  }
  return {
    section: "server",
    extra: [
      field("firstMs", "time"),
      field("cpuMs", "time"),
      field("sqlMs", "time"),
      field("allocatedBytes", "size"),
      field("queries"),
      field("rows"),
      field("changes"),
      field("sorts"),
      field("scans"),
      field("calls"),
      field("bytes", "size"),
    ],
  } as const;
}

function comparisonRow(name: string, { base, head }: Comparison) {
  const find = (runs: RunResult[]) =>
    runs.map((run) => run.metrics[name]).filter((entry) => entry !== undefined);
  const before = find(base);
  const after = find(head);
  const metric = after[0] ?? before[0];
  if (!metric) throw new Error(`No results for ${name}`);
  const result = compareSamples(metric.kind, before, after);
  const { previous, current, difference } = result;
  const { section, extra } = columns(metric, before, after);
  const fields = [name, previous, current, difference, ...extra];
  return {
    name,
    section,
    ...result,
    line: `| ${fields.join(" | ")} |`,
  };
}

type Row = ReturnType<typeof comparisonRow>;

function highlights(rows: Row[]) {
  const highlights = [];
  for (const label of ["bigger", "smaller", "slower", "faster"] as const) {
    const matches = rows.filter((row) => row.label === label).sort((a, b) => b.impact - a.impact);
    for (const row of matches.slice(0, 5)) {
      highlights.push(`- ${row.name} ${row.previous} → ${row.current} ${row.difference}`);
    }
  }
  return highlights.length ? [...highlights, ""] : [];
}

function comparisonTable(rows: Row[]) {
  const lines: string[] = [];
  // Leave room for the summary and workflow marker in a GitHub comment.
  let remaining = 55_000;
  for (const [key, [title, ...extra]] of Object.entries(sections)) {
    const group = rows.filter((row) => row.section === key);
    if (!group.length) continue;
    const columns = [title, "base", "head", "change", ...extra];
    lines.push(`| ${columns.join(" | ")} |`, `| --- |${" ---: |".repeat(columns.length - 1)}`);
    for (const { line } of group) {
      remaining -= line.length + 1;
      if (remaining < 0) {
        lines.push("", "See the comparison artifact for the remaining measurements.");
        return lines;
      }
      lines.push(line);
    }
    lines.push("");
  }
  return lines;
}

function comparisonHeadline(full: boolean, grew: number) {
  if (!full) return "Local comparison of saved profiles.";
  if (!grew) return "Nothing grew past its budget.";
  return `${grew} ${grew === 1 ? "measurement grew" : "measurements grew"} past budget.`;
}

export function renderComparison({ base, head }: Comparison, { full = true } = {}) {
  const firstHead = validateRounds({ base, head });
  if (full && process.platform === "linux") requireBudgets({ base, head });
  const names = new Set([
    ...Object.keys(firstHead.metrics),
    ...Object.keys(base[0]?.metrics ?? {}),
  ]);
  const rows = [...names].map((name) => comparisonRow(name, { base, head }));
  const grew = rows.filter((row) => row.label === "bigger").length;
  const headline = comparisonHeadline(full, grew);
  const details = [
    `${firstHead.seed.tracks.toLocaleString("en-US")} tracks, ${head.length} ${head.length === 1 ? "round" : "rounds"} per side. Base and head show lower quartiles. First shows the first server sample. Other columns show medians.`,
    "",
    ...highlights(rows),
    ...(rows.some((row) => row.difference === "changed method")
      ? [
          "The runners used different cache and sampling methods. Rows marked **changed method** establish a new timing baseline.",
          "",
        ]
      : []),
    full
      ? "Bundle sizes and startup memory enforce budgets. Faster and slower mark shifts of at least 20% and 5 ms in every pair across two or more rounds. Timings are advisory. `pnpm test` checks SQL work, payloads, scans and outbound calls."
      : "This comparison is advisory. Run `pnpm test` to check database work, response sizes and outbound calls against the committed baseline.",
    "",
    ...comparisonTable(rows),
    "",
  ].join("\n");
  const markdown = `## Performance\n\n${headline}\n\n${details}`;
  return { markdown, headline, details, grew };
}

if (import.meta.main) {
  const [file] = process.argv.slice(2);
  if (!file) throw new Error("Usage: node scripts/perf-report.mts <comparison.json>");
  const { headline, details, grew } = renderComparison(
    parseComparison(JSON.parse(readFileSync(file, "utf8"))),
  );
  process.stdout.write(
    `<details${grew ? " open" : ""}>\n<summary>Performance: ${headline}</summary>\n\n${details}\n</details>\n`,
  );
}
