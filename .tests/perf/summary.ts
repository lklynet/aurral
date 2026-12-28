import { format, type Metric, type RunResult } from "../../scripts/perf-report.mts";
import { lowerQuartile, median } from "./judge.ts";

const time = (ms?: number) => (ms !== undefined ? format("time", ms) : "");
const bytes = (value?: number) => (value !== undefined ? format("size", value) : "");

function table(headers: string[], rows: (string | number | undefined)[][]) {
  if (!rows.length) return [];
  const line = (cells: (string | number | undefined)[]) => `| ${cells.join(" | ")} |`;
  return [line(headers), line(headers.map((_, i) => (i ? "---:" : "---"))), ...rows.map(line), ""];
}

function distribution(metric: Metric) {
  const samples = [...metric.samples].sort((a, b) => a - b);
  return [
    time(lowerQuartile(samples)),
    time(median(samples)),
    time(samples[Math.ceil(samples.length * 0.95) - 1]),
  ];
}

export function renderSummary({ seed, metrics }: RunResult) {
  const entries = Object.entries(metrics);
  const timings = entries
    .filter(([, metric]) => metric.kind === "time")
    .sort(([, a], [, b]) => lowerQuartile(b.samples) - lowerQuartile(a.samples));
  const server = timings.filter(([, metric]) => metric.queries !== undefined);
  const browser = timings.filter(([, metric]) => metric.scriptMs !== undefined);
  const other = entries.filter(
    ([, metric]) => metric.queries === undefined && metric.scriptMs === undefined,
  );
  const leads = (
    ["queries", "rows", "changes", "sorts", "bytes", "allocatedBytes", "sqlMs"] as const
  ).flatMap((key) => {
    const highest = server
      .filter(([, metric]) => metric[key])
      .sort(([, a], [, b]) => b[key]! - a[key]!)
      .slice(0, 3);
    if (!highest.length) return [];
    const values = highest.map(([name, metric]) => {
      const value = metric[key];
      const amount =
        key === "sqlMs"
          ? time(value)
          : key === "allocatedBytes" || key === "bytes"
            ? bytes(value)
            : value;
      return `${name} (${amount})`;
    });
    const label = {
      bytes: "Response size",
      allocatedBytes: "JS allocated",
      sqlMs: "SQL time",
      queries: "Queries",
      rows: "Rows",
      changes: "Writes",
      sorts: "Sorts",
    }[key];
    return [`- ${label} — ${values.join(", ")}`];
  });
  return [
    `## ${entries.length} ${entries.length === 1 ? "measurement" : "measurements"} on ${seed.artists} artists, ${seed.albums} albums and ${seed.tracks} tracks`,
    "",
    ...(server.length > 3 ? [...leads, ""] : []),
    ...table(
      [
        "workload",
        "first",
        "warm p25",
        "p50",
        "p95",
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
      server.map(([name, m]) => [
        name,
        time(m.firstMs),
        ...distribution(m),
        time(m.cpuMs),
        time(m.sqlMs),
        bytes(m.allocatedBytes),
        m.queries,
        m.rows,
        m.changes,
        m.sorts,
        m.scans,
        m.calls,
        bytes(m.bytes),
      ]),
    ),
    ...table(
      [
        "browser",
        "p25",
        "p50",
        "p95",
        "FCP",
        "script",
        "style and layout",
        "long tasks",
        "blocking",
        "JS heap",
        "elements",
        "resources",
        "API",
        "encoded",
      ],
      browser.map(([name, m]) => [
        name,
        ...distribution(m),
        time(m.fcpMs),
        time(m.scriptMs),
        time(m.layoutMs),
        m.longTasks,
        time(m.blockingMs),
        bytes(m.heapBytes),
        m.nodes,
        m.requests,
        m.apiRequests,
        bytes(m.transferBytes),
      ]),
    ),
    ...table(
      ["startup, indexing and assets", "value"],
      other.map(([name, metric]) => [name, format(metric.kind, lowerQuartile(metric.samples))]),
    ),
  ].join("\n");
}
