#!/usr/bin/env node
// `npx aurral`. Installs the server the first time, then hands over to its own `aurral` command.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const installed = path.join(os.homedir(), ".aurral", "current", "aurral");
const command = process.argv.length > 2 ? process.argv.slice(2) : ["serve"];

const isSelf = (/** @type {string} */ folder) => {
  try {
    return fs.realpathSync(path.join(folder, "aurral")) === fs.realpathSync(self);
  } catch {
    return false;
  }
};

if (process.platform === "win32") {
  console.error("The Aurral server runs on Linux and Mac. For Windows, get Aurral Desktop:");
  console.error("https://aurral.org/download");
  process.exit(1);
}

if (!fs.existsSync(installed)) {
  const { version } = JSON.parse(fs.readFileSync(new URL("package.json", import.meta.url), "utf8"));
  const install = spawnSync("sh", [fileURLToPath(new URL("install.sh", import.meta.url))], {
    stdio: "inherit",
    env: {
      ...process.env,
      // The installer stops when it finds another `aurral`, and this is one.
      PATH: (process.env.PATH ?? "")
        .split(":")
        .filter((folder) => !isSelf(folder))
        .join(":"),
      AURRAL_VERSION: process.env.AURRAL_VERSION || version,
      AURRAL_FROM_NPM: "1",
    },
  });
  if (install.status !== 0) process.exit(install.status ?? 1);
}

const child = spawn(installed, command, { stdio: "inherit" });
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
