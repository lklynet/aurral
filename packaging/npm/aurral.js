#!/usr/bin/env node
// `npx aurral`. Installs the server the first time, or the version in AURRAL_VERSION, then hands over to its own `aurral` command.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const installed = path.join(os.homedir(), ".aurral", "current", "aurral");
const command = process.argv.length > 2 ? process.argv.slice(2) : ["serve"];

if (process.platform === "win32") {
  console.error("The Aurral server runs on Linux and Mac. For Windows, get Aurral Desktop:");
  console.error("https://aurral.org/download");
  process.exit(1);
}

if (command[0] === "uninstall" && !fs.existsSync(installed)) {
  console.error("Aurral isn't installed.");
  process.exit(1);
}

if (process.env.AURRAL_VERSION || !fs.existsSync(installed)) {
  const { version } = JSON.parse(fs.readFileSync(new URL("package.json", import.meta.url), "utf8"));
  const install = spawnSync("sh", [fileURLToPath(new URL("install.sh", import.meta.url))], {
    stdio: "inherit",
    env: {
      ...process.env,
      AURRAL_VERSION: process.env.AURRAL_VERSION || version,
      // The installer stops when it finds another `aurral`, unless it is this one.
      AURRAL_FROM_NPM: fs.realpathSync(self),
    },
  });
  if (install.status !== 0) process.exit(install.status ?? 1);
}

const child = spawn(installed, command, {
  stdio: "inherit",
  env: { ...process.env, AURRAL_COMMAND: "npx aurral" },
});
// The terminal sends Ctrl+C to both. Stay until the server has finished stopping.
process.on("SIGINT", () => {});
for (const signal of /** @type {const} */ (["SIGTERM", "SIGHUP"])) {
  process.on(signal, () => child.kill(signal));
}
child.on("error", (error) => {
  console.error(error.message);
  process.exit(1);
});
child.on("exit", (code) => process.exit(code ?? 1));
