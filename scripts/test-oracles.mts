import { spawnSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import oracles from "@tanstack/oracles/package.json" with { type: "json" };

const sources = new Set<string>();
for (const file of globSync(".tests/**/*.oracle.ts")) {
  const paths = readFileSync(file, "utf8").match(/(?<=["'`])[^"'`\s]+\.ts(?=#)/g);
  if (!paths) throw new Error(`No owned source found in ${file}`);
  for (const path of paths) sources.add(path);
}

const cli = new URL(
  oracles.bin["oracle-gaps"],
  import.meta.resolve("@tanstack/oracles/package.json"),
);
const run = spawnSync(
  process.execPath,
  [
    fileURLToPath(cli),
    "--package",
    ".",
    "--config",
    "vitest.oracle.config.ts",
    "--seed",
    "1",
    "--source",
    [...sources].sort().join(","),
    ...process.argv.slice(2),
  ],
  { stdio: "inherit" },
);
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;
