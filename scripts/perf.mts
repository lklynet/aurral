import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { memoryName, parseRun, renderComparison, type RunResult } from "./perf-report.mts";
import { assetNames, measureAssets } from "../.tests/perf/assets.ts";
import {
  precision,
  profileStatements,
  requestBatches,
  timings,
  workloadMetric,
} from "../.tests/perf/metrics.ts";
import { renderSummary } from "../.tests/perf/summary.ts";
import { EDIT_SETS, genreIndexName, searchIndexName } from "../.tests/perf/seed.ts";
import type { Journey } from "../.tests/perf/browser.ts";
import type { startPerfApp } from "../.tests/perf/harness.ts";
import type { Scenario } from "../.tests/perf/scenarios.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
const dist = path.join(repoRoot, "frontend", "dist");
const { positionals, values: options } = parseArgs({
  allowPositionals: true,
  options: {
    help: { type: "boolean", short: "h" },
    artists: { type: "string", default: "600" },
    samples: { type: "string", default: "5" },
    rounds: { type: "string", default: "2" },
    only: { type: "string" },
    browser: { type: "boolean" },
    statements: { type: "boolean" },
    out: { type: "string" },
    json: { type: "string" },
    "report-only": { type: "boolean", default: false },
  },
});

const [command = "run", target, next] = positionals;
const includeBrowser = options.browser || process.env.AURRAL_PERF_BROWSER === "1";
const names = command === "run" || command === "browser" ? positionals.slice(1) : [];
const matches = (name: string) =>
  (!names.length || names.includes(name)) &&
  (!options.only || name.toLowerCase().includes(options.only.toLowerCase()));

function integer(
  key: "artists" | "samples" | "rounds",
  min: number,
  max = Number.MAX_SAFE_INTEGER,
) {
  const n = Number(options[key]);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    const range = max === Number.MAX_SAFE_INTEGER ? `of at least ${min}` : `from ${min} to ${max}`;
    throw new Error(`--${key} must be an integer ${range}`);
  }
  return n;
}

// The last static playlist and 16 disjoint edit sets need at least 5,116 tracks.
const artists = integer("artists", 62);
const samples = integer("samples", 1, EDIT_SETS - 1);
const rounds = integer("rounds", 1, 10);

function residentBytes(pid: number) {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const kilobytes = Number(/^VmRSS:\s+(\d+) kB/m.exec(status)?.[1]);
    return Number.isFinite(kilobytes) ? kilobytes * 1024 : null;
  } catch {
    return null;
  }
}

async function startup(metrics: RunResult["metrics"]) {
  const { startServerProcess } = await import("../.tests/helpers/backendTestHarness.ts");
  const guard = pathToFileURL(path.join(repoRoot, ".tests", "offline-guard.ts")).href;
  const started = performance.now();
  const server = await startServerProcess({
    extraEnv: { NODE_OPTIONS: `--import=${guard}`, NODE_ENV: "production", AURRAL_TEST_SERVER: "" },
  });
  try {
    if (matches("server startup"))
      metrics["server startup"] = {
        kind: "time",
        samples: [precision(performance.now() - started)],
      };
    const rss = server.child.pid ? residentBytes(server.child.pid) : null;
    if (rss && matches(memoryName)) metrics[memoryName] = { kind: "memory", samples: [rss] };
  } finally {
    await server.stop();
  }
}

type PerfApp = Awaited<ReturnType<typeof startPerfApp>>;

async function serverMetrics(app: PerfApp, selected: Scenario[]) {
  const metrics: RunResult["metrics"] = {};
  for (const [name, ms] of Object.entries(app.indexMs)) {
    if (matches(name)) metrics[name] = { kind: "time", samples: [precision(ms)] };
  }
  for (const scenario of selected) {
    const result = await app.run(scenario, samples);
    metrics[scenario.name] = workloadMetric(result);
    if (options.statements) console.error(profileStatements(scenario.name, result));
  }
  if (matches("server startup") || matches(memoryName)) await startup(metrics);
  if (!assetNames.some(matches)) return metrics;
  const assets = await measureAssets(app.frontend.baseUrl, dist);
  for (const [name, bytes] of Object.entries(assets ?? {})) {
    if (matches(name)) metrics[name] = { kind: "size", samples: [bytes] };
  }
  return metrics;
}

async function browserMetrics(app: PerfApp, selected: Journey[]) {
  const { measureBrowser } = await import("../.tests/perf/browser.ts");
  const results = await measureBrowser(app.frontend, selected, samples);
  return Object.fromEntries(
    Object.entries(results).map(([name, results]) => [name, timings(results)]),
  );
}

async function selectBrowserBatches() {
  if (!includeBrowser && command !== "browser") return [];
  if (!existsSync(path.join(dist, "index.html"))) {
    throw new Error("Browser benchmarks require a frontend build. Run pnpm run build.");
  }
  const { journeys, browserBatches } = await import("../.tests/perf/browser.ts");
  return browserBatches(
    journeys.filter(({ name }) => matches(name)),
    samples,
  );
}

async function serverNames() {
  const { scenarios } = await import("../.tests/perf/scenarios.ts");
  return [
    ...scenarios.map(({ name }) => name),
    searchIndexName,
    genreIndexName,
    "server startup",
    memoryName,
    ...assetNames,
  ];
}

async function run(): Promise<RunResult> {
  const batches = await selectBrowserBatches();
  const server = command !== "browser" && (await serverNames()).some(matches);
  const firstBatch = server ? undefined : batches.shift();
  if (!server && !firstBatch) throw new Error("No benchmarks selected. Run pnpm run perf list.");
  const { startPerfApp } = await import("../.tests/perf/harness.ts");
  const app = await startPerfApp({ artists });
  let metrics: RunResult["metrics"];
  let remainingServerBatches: Scenario[][] = [];
  try {
    if (firstBatch) {
      metrics = await browserMetrics(app, firstBatch);
    } else {
      const { scenarios } = await import("../.tests/perf/scenarios.ts");
      const selected = scenarios.filter(({ name }) => matches(name));
      const serverBatches = requestBatches(selected, (s) => app.requestCount(s) * (samples + 1));
      metrics = await serverMetrics(app, serverBatches.shift() ?? []);
      remainingServerBatches = serverBatches;
    }
  } finally {
    await app.close();
  }
  // Each child gets a fresh database, session, and rate-limit window.
  for (const batch of remainingServerBatches) {
    Object.assign(metrics, runIn(repoRoot, ["run", ...batch.map(({ name }) => name)]).metrics);
  }
  for (const batch of batches) {
    Object.assign(metrics, runIn(repoRoot, ["browser", ...batch.map(({ name }) => name)]).metrics);
  }
  if (!Object.keys(metrics).length)
    throw new Error("No matching measurements. Check the frontend build and platform.");
  const result = { version: 1, seed: app.seed, metrics } as const;
  parseRun(result);
  return result;
}

function readRun(file: string) {
  return parseRun(JSON.parse(readFileSync(file, "utf8")));
}

function runIn(checkout: string, args = ["run"]) {
  const scratch = mkdtempSync(path.join(tmpdir(), "aurral-perf-"));
  try {
    const out = path.join(scratch, "run.json");
    execFileSync(
      process.execPath,
      [
        "scripts/perf.mts",
        ...args,
        ...(args.length > 1 && options.statements ? ["--statements"] : []),
        "--artists",
        String(artists),
        "--samples",
        String(samples),
        "--out",
        out,
      ],
      {
        cwd: checkout,
        stdio: ["ignore", "ignore", "inherit"],
        // An older base checkout can run unchanged and ignore the added measurements.
        env: { ...process.env, AURRAL_PERF_BROWSER: includeBrowser ? "1" : "0" },
      },
    );
    return readRun(out);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function compare(baseCheckout: string) {
  if (!existsSync(path.join(baseCheckout, "scripts", "perf.mts")))
    throw new Error(`${baseCheckout} has no scripts/perf.mts to compare against`);
  if (options.only) throw new Error("Use perf diff on two filtered runs for a focused comparison.");
  const base: RunResult[] = [];
  const head: RunResult[] = [];
  for (let round = 0; round < rounds; round++) {
    const order = round % 2 === 0 ? ["base", "head"] : ["head", "base"];
    for (const side of order) {
      console.error(`Perf round ${round + 1}/${rounds}, ${side}`);
      if (side === "base") base.push(runIn(baseCheckout));
      else head.push(runIn(repoRoot));
    }
  }
  if (options.json) writeFileSync(options.json, JSON.stringify({ base, head }));
  const { markdown, grew } = renderComparison({ base, head });
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
  if (grew && !options["report-only"]) process.exitCode = 1;
  return markdown;
}

async function collect() {
  const result = await run();
  const json = JSON.stringify(result, null, 2);
  if (options.out) writeFileSync(options.out, json);
  if (command === "profile") return renderSummary(result);
  return options.out ? "" : json;
}

function argument(value: string | undefined, usage: string) {
  if (!value) throw new Error(`Usage: perf ${usage}`);
  return value;
}

async function main() {
  if (options.help || command === "help") {
    return `pnpm run perf <command>

  list [--only <text>]                        Find workloads
  profile [--only <text>] [--out <run.json>]  Rank costs and optionally save the run
  run [--only <text>] [--out <run.json>]      Collect JSON (default)
  summary <run.json>                          Read a saved run
  diff <before.json> <after.json>             Compare saved runs
  compare <base checkout> [--json <file>]     Alternate base and head, enforcing budgets
  baseline                                    Rewrite the committed workload budgets

Use --artists 600 and --samples 5 to set the fixture size and repeat count.
Add --browser for Chromium journeys against a built frontend, --statements for
local SQL plans, or --rounds 2 for paired comparisons. See .tests/perf/README.md.`;
  }
  switch (command) {
    case "list": {
      const { journeys } = await import("../.tests/perf/browser.ts");
      return [...(await serverNames()), ...journeys.map(({ name }) => name)]
        .filter(matches)
        .join("\n");
    }
    case "run":
    case "browser":
    case "profile":
      return collect();
    case "summary":
      return renderSummary(readRun(argument(target, "summary <run.json>")));
    case "diff": {
      const usage = "diff <before.json> <after.json>";
      const base = [readRun(argument(target, usage))];
      const head = [readRun(argument(next, usage))];
      return renderComparison({ base, head }, { full: false }).markdown;
    }
    case "compare":
      return compare(path.resolve(argument(target, "compare <base checkout>")));
    case "baseline": {
      const { measureBudgets, writeBaseline } = await import("../.tests/perf/budgets.ts");
      writeBaseline(await measureBudgets());
      return "Wrote .tests/perf/baseline.json";
    }
    default:
      throw new Error("Use run, list, profile, summary, diff, compare, browser, or baseline.");
  }
}

const output = await main();
if (output)
  await new Promise<void>((resolve) => process.stdout.write(output + "\n", () => resolve()));
process.exit();
