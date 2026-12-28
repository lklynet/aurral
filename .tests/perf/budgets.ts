import { readFileSync, writeFileSync } from "node:fs";
import * as v from "valibot";
import { startPerfApp } from "./harness.ts";
import { scenarios } from "./scenarios.ts";

const BASELINE_PATH = new URL("./baseline.json", import.meta.url);
const BUDGET_ARTISTS = 120;

const runs = v.object({ cold: v.number(), warm: v.number() });
const budget = v.object({
  queries: runs,
  rows: runs,
  changes: v.optional(runs),
  sorts: v.optional(runs),
  fullScans: v.optional(runs),
  firstBytes: v.optional(v.number()),
  bytes: v.number(),
  scans: v.array(v.string()),
  calls: v.optional(v.record(v.string(), runs)),
});
const baselineFile = v.record(v.string(), budget);

type Budgets = v.InferOutput<typeof baselineFile>;
type Calls = NonNullable<Budgets[string]["calls"]>;

export function readBaseline(): Budgets {
  return v.parse(baselineFile, JSON.parse(readFileSync(BASELINE_PATH, "utf8")));
}

export function writeBaseline(budgets: Budgets) {
  writeFileSync(BASELINE_PATH, `${JSON.stringify(budgets, null, 2)}\n`);
}

export async function measureBudgets(): Promise<Budgets> {
  const app = await startPerfApp({ artists: BUDGET_ARTISTS });
  try {
    const budgets: Budgets = {};
    for (const scenario of scenarios) {
      if (Object.hasOwn(budgets, scenario.name))
        throw new Error(`Duplicate perf scenario: ${scenario.name}`);
      const {
        first: cold,
        warm: [warm],
      } = await app.run(scenario, 1);
      if (!warm) throw new Error(`Missing warm run for ${scenario.name}`);
      const hosts = [...new Set([...Object.keys(cold.calls), ...Object.keys(warm.calls)])].sort();
      budgets[scenario.name] = {
        queries: { cold: cold.queries, warm: warm.queries },
        rows: { cold: cold.rows, warm: warm.rows },
        ...((cold.changes || warm.changes) && {
          changes: { cold: cold.changes, warm: warm.changes },
        }),
        ...((cold.sorts || warm.sorts) && { sorts: { cold: cold.sorts, warm: warm.sorts } }),
        ...((cold.fullScans || warm.fullScans) && {
          fullScans: { cold: cold.fullScans, warm: warm.fullScans },
        }),
        ...(cold.bytes !== warm.bytes && { firstBytes: cold.bytes }),
        bytes: warm.bytes,
        scans: [...new Set([...cold.scans, ...warm.scans])].sort(),
        ...(hosts.length && {
          calls: Object.fromEntries(
            hosts.map((host) => [
              host,
              { cold: cold.calls[host] ?? 0, warm: warm.calls[host] ?? 0 },
            ]),
          ),
        }),
      };
    }
    return budgets;
  } finally {
    await app.close();
  }
}

const drift = (label: string, measured: number, baseline: number, tolerance: number) => {
  const allowed = Math.floor(baseline * tolerance);
  if (measured > baseline + allowed) return `${label} rose from ${baseline} to ${measured}`;
  if (measured < baseline - allowed) return `${label} fell from ${baseline} to ${measured}`;
  return null;
};

const callChanges = (expected: Calls, actual: Calls) =>
  [...new Set([...Object.keys(expected), ...Object.keys(actual)])].flatMap((host) =>
    (["cold", "warm"] as const).flatMap((run) => {
      const before = expected[host]?.[run] ?? 0;
      const after = actual[host]?.[run] ?? 0;
      return before === after ? [] : [`${run} calls to ${host} went from ${before} to ${after}`];
    }),
  );

export function compareBudgets(baseline: Budgets, measured: Budgets) {
  const problems: string[] = [];
  for (const name of new Set([...Object.keys(baseline), ...Object.keys(measured)])) {
    const expected = baseline[name];
    const actual = measured[name];
    if (!expected || !actual) {
      problems.push(`${name}: ${expected ? "no longer measured" : "has no baseline"}`);
      continue;
    }
    const scenario = scenarios.find((item) => item.name === name);
    const tolerance = scenario && "random" in scenario && scenario.random ? 0.25 : 0.05;
    const changes = [
      ...(["queries", "rows", "changes", "sorts", "fullScans"] as const).flatMap((metric) =>
        (["cold", "warm"] as const).map((run) =>
          drift(
            `${run} ${metric}`,
            actual[metric]?.[run] ?? 0,
            expected[metric]?.[run] ?? 0,
            metric === "rows" ? tolerance : 0.05,
          ),
        ),
      ),
      drift(
        "first response bytes",
        actual.firstBytes ?? actual.bytes,
        expected.firstBytes ?? expected.bytes,
        tolerance,
      ),
      drift("warm response bytes", actual.bytes, expected.bytes, tolerance),
      ...actual.scans
        .filter((table) => !expected.scans.includes(table))
        .map((table) => `added a scan of ${table}`),
      ...expected.scans
        .filter((table) => !actual.scans.includes(table))
        .map((table) => `removed a scan of ${table}`),
      ...callChanges(expected.calls ?? {}, actual.calls ?? {}),
    ].filter((change) => change !== null);
    if (changes.length) problems.push(`${name}: ${changes.join(", ")}`);
  }
  return problems;
}
