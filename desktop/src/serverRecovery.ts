import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isRecord } from "../../lib/isRecord.ts";

export const LOCAL_SERVER_RECOVERY_FILE = "local-server-owner.json";

export type LocalServerRecoveryRecord = {
  version: 1;
  launcherPid: number;
  serverPid: number;
  port: number;
  dataDir: string;
  startedAt: number;
};

export type ProcessProbe = {
  isAlive: (pid: number) => boolean;
  isAurralServer: (pid: number) => boolean;
  signal: (pid: number, sig: NodeJS.Signals) => void;
  sleepMs: (ms: number) => Promise<void>;
};

const TERMINATE_GRACE_MS = 3_000;
const KILL_WAIT_MS = 1_000;
const POLL_INTERVAL_MS = 100;

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isRecord(error) && error.code === "EPERM";
  }
}

function readProcessCommandLine(pid: number): string | null {
  if (process.platform === "linux") {
    try {
      return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin") {
    try {
      return execFileSync("ps", ["-p", String(pid), "-o", "command="], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      return null;
    }
  }
  return null;
}

export function isAurralServerProcess(pid: number): boolean {
  const cmdline = readProcessCommandLine(pid);
  if (cmdline === null) return false;
  return (
    cmdline.includes("backend/dist/server.mjs") ||
    cmdline.includes("backend\\dist\\server.mjs") ||
    cmdline.includes("backend/server.ts") ||
    cmdline.includes("backend\\server.ts")
  );
}

const defaultProbe: ProcessProbe = {
  isAlive: isProcessAlive,
  isAurralServer: isAurralServerProcess,
  signal: (pid, sig) => {
    try {
      process.kill(pid, sig);
    } catch {}
  },
  sleepMs: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

const isValidPid = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value > 1;

export function readRecoveryRecord(recordPath: string): LocalServerRecoveryRecord | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    if (!isRecord(parsed) || parsed.version !== 1) return null;
    if (!isValidPid(parsed.launcherPid) || !isValidPid(parsed.serverPid)) return null;
    if (parsed.launcherPid === parsed.serverPid) return null;
    if (
      typeof parsed.port !== "number" ||
      typeof parsed.dataDir !== "string" ||
      typeof parsed.startedAt !== "number"
    ) {
      return null;
    }
    return {
      version: 1,
      launcherPid: parsed.launcherPid,
      serverPid: parsed.serverPid,
      port: parsed.port,
      dataDir: parsed.dataDir,
      startedAt: parsed.startedAt,
    };
  } catch {
    return null;
  }
}

export function writeRecoveryRecord(
  recordPath: string,
  record: Omit<LocalServerRecoveryRecord, "version">,
): void {
  try {
    fs.mkdirSync(path.dirname(recordPath), { recursive: true });
    const tmp = `${recordPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, ...record }));
    fs.renameSync(tmp, recordPath);
  } catch {}
}

export function clearRecoveryRecord(recordPath: string, expectedServerPid?: number): void {
  try {
    if (expectedServerPid !== undefined) {
      const existing = readRecoveryRecord(recordPath);
      if (existing && existing.serverPid !== expectedServerPid) return;
    }
    fs.rmSync(recordPath, { force: true });
  } catch {}
}

async function waitForExit(pid: number, maxMs: number, probe: ProcessProbe): Promise<boolean> {
  for (let waited = 0; waited < maxMs; waited += POLL_INTERVAL_MS) {
    if (!probe.isAlive(pid)) return true;
    await probe.sleepMs(POLL_INTERVAL_MS);
  }
  return !probe.isAlive(pid);
}

export async function reapOrphanedLocalServer(
  recordPath: string,
  options: { currentPid?: number; probe?: ProcessProbe } = {},
): Promise<"none" | "active-launcher" | "stale" | "reaped" | "skipped-unverified"> {
  const record = readRecoveryRecord(recordPath);
  if (!record) return "none";

  const currentPid = options.currentPid ?? process.pid;
  const probe = options.probe ?? defaultProbe;

  if (record.launcherPid !== currentPid && probe.isAlive(record.launcherPid)) {
    return "active-launcher";
  }

  if (!probe.isAlive(record.serverPid)) {
    clearRecoveryRecord(recordPath, record.serverPid);
    return "stale";
  }

  if (!probe.isAurralServer(record.serverPid)) {
    clearRecoveryRecord(recordPath, record.serverPid);
    return "skipped-unverified";
  }

  probe.signal(record.serverPid, "SIGTERM");
  const stopped = await waitForExit(record.serverPid, TERMINATE_GRACE_MS, probe);
  if (!stopped) {
    probe.signal(record.serverPid, "SIGKILL");
    await waitForExit(record.serverPid, KILL_WAIT_MS, probe);
  }
  clearRecoveryRecord(recordPath, record.serverPid);
  return "reaped";
}
