import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";
import { asAppError } from "../../lib/errors.ts";
import { logger } from "./logger.ts";
import { getAvailableUpdate } from "./updates.ts";

const run = promisify(execFile);
// An update waits up to about 5 minutes for the new version, and as long again when it goes back.
const STALLED_MS = 20 * 60 * 1000;

type SelfUpdate =
  | { state: "available" }
  | { state: "updating" }
  | { state: "failed"; message: string };

// packaging/server/aurral sets both when it runs Aurral in the background.
const { AURRAL_UPDATER: updater, AURRAL_UPDATE_LOG: log } = process.env;

function readLastUpdate(file: string) {
  if (!fs.existsSync(file)) return null;
  const [first, ...lines] = fs.readFileSync(file, "utf8").trim().split("\n");
  const finished = /^exit \d+$/.test(lines.at(-1) ?? "");
  return {
    version: first?.replace("Updating to ", ""),
    running: !finished && Date.now() - fs.statSync(file).mtimeMs < STALLED_MS,
    failed: lines.at(-1) !== "exit 0",
    message: finished ? lines.slice(0, -1).findLast(Boolean) : undefined,
  };
}

export function getSelfUpdate(): SelfUpdate | null {
  if (!updater || !log) return null;
  const last = readLastUpdate(log);
  if (last?.running) return { state: "updating" };
  const update = getAvailableUpdate();
  if (!update) return null;
  if (!last?.failed || last.version !== update.latest) return { state: "available" };
  return { state: "failed", message: last.message ?? "The update stopped before it finished." };
}

export async function startSelfUpdate() {
  const version = getAvailableUpdate()?.latest;
  if (!updater || !version || getSelfUpdate()?.state === "updating") return false;
  logger.info("system", `Updating Aurral to ${version}`);
  try {
    await run(updater, ["update", "--detach", version]);
    return true;
  } catch (error) {
    logger.error("system", "Couldn't start the update:", { message: asAppError(error)?.message });
    return false;
  }
}
