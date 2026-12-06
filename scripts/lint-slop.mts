import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as v from "valibot";

const RULES = [
  { cli: "eslint/complexity", name: "complexity" },
  { cli: "typescript/no-unnecessary-condition", name: "no-unnecessary-condition" },
  { cli: "typescript/no-non-null-assertion", name: "no-non-null-assertion" },
  { cli: "eslint/no-nested-ternary", name: "no-nested-ternary" },
] as const;

type RuleName = (typeof RULES)[number]["name"];
const RULE_NAMES = new Set<string>(RULES.map((rule) => rule.name));
const isRuleName = (value: string): value is RuleName => RULE_NAMES.has(value);

const baselinePath = new URL("../lint-slop-baseline.json", import.meta.url);
const update = process.argv.includes("--update");
const baselineSchema = v.record(v.string(), v.record(v.string(), v.number()));

const result = spawnSync(
  fileURLToPath(new URL("../node_modules/.bin/vp", import.meta.url)),
  ["lint", ...RULES.flatMap((rule) => ["-D", rule.cli]), "-f", "unix"],
  { cwd: new URL("..", import.meta.url), encoding: "utf8", maxBuffer: 1 << 28 },
);
const output = `${result.stdout}${result.stderr}`;

if (result.error || result.signal || ![0, 1].includes(result.status ?? -1)) {
  process.stderr.write(output);
  console.error(`lint did not finish: ${result.error?.message ?? result.signal ?? result.status}`);
  process.exit(1);
}

type Finding = { file: string; rule: RuleName; line: string };

const FINDING_PATTERN = /^([^:\s]+\.(?:ts|tsx|mts|js|mjs)):\d+:\d+: .*\(([a-z-]+)\)\]$/;

function parseFindings(raw: string): Finding[] {
  const parsed: Finding[] = [];
  for (const line of raw.split("\n")) {
    const match = FINDING_PATTERN.exec(line);
    if (!match) continue;
    const [, file, rule] = match;
    if (!file || !rule || file.startsWith(".tests/") || !isRuleName(rule)) continue;
    parsed.push({ file, rule, line });
  }
  return parsed;
}

const findings = parseFindings(output);
const counts: Record<string, Record<string, number>> = {};
for (const { file, rule } of findings) {
  const fileCounts = (counts[file] ??= {});
  fileCounts[rule] = (fileCounts[rule] ?? 0) + 1;
}

const sorted = Object.fromEntries(
  Object.entries(counts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([file, rules]) => [
      file,
      Object.fromEntries(Object.entries(rules).sort(([a], [b]) => a.localeCompare(b))),
    ]),
);

const totalsByRule = (table: Record<string, Record<string, number>>) => {
  const totals: Record<string, number> = {};
  for (const rules of Object.values(table)) {
    for (const [rule, count] of Object.entries(rules)) {
      totals[rule] = (totals[rule] ?? 0) + count;
    }
  }
  return totals;
};

const formatSummary = (totals: Record<string, number>) =>
  RULES.map(({ name }) => `${name}=${totals[name] ?? 0}`).join(", ");

if (update) {
  writeFileSync(baselinePath, `${JSON.stringify(sorted, null, 2)}\n`);
  console.log(
    `Wrote ${findings.length} slop findings across ${Object.keys(sorted).length} files (${formatSummary(totalsByRule(sorted))}).`,
  );
  process.exit(0);
}

const baseline = v.parse(baselineSchema, JSON.parse(readFileSync(baselinePath, "utf8")));
const regressions: { file: string; rule: string; count: number; allowed: number }[] = [];

for (const [file, rules] of Object.entries(sorted)) {
  const baselineFile = baseline[file] ?? {};
  for (const [rule, count] of Object.entries(rules)) {
    const allowed = baselineFile[rule] ?? 0;
    if (count > allowed) regressions.push({ file, rule, count, allowed });
  }
}

if (regressions.length > 0) {
  for (const { file, rule, count, allowed } of regressions) {
    console.error(`${file}: ${count} ${rule} findings, baseline allows ${allowed}`);
    for (const finding of findings) {
      if (finding.file === file && finding.rule === rule) console.error(`  ${finding.line}`);
    }
  }
  console.error(
    "\nFix the new complexity/branching findings. Never raise lint-slop-baseline.json to pass.",
  );
  process.exit(1);
}

let improvedFiles = 0;
for (const [file, rules] of Object.entries(baseline)) {
  const current = sorted[file] ?? {};
  if (Object.entries(rules).some(([rule, allowed]) => (current[rule] ?? 0) < allowed)) {
    improvedFiles += 1;
  }
}

const allowedTotals = totalsByRule(baseline);
const allowedSum = Object.values(allowedTotals).reduce((sum, count) => sum + count, 0);
console.log(
  `${findings.length} slop findings, baseline allows ${allowedSum} (${formatSummary(totalsByRule(sorted))}).`,
);
if (improvedFiles > 0) {
  console.log(
    `${improvedFiles} files improved. Run \`pnpm run lint:slop --update\` to lock it in.`,
  );
}
