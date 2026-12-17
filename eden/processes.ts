import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { childEnv } from "./aurral.ts";
import { local, until } from "./services/service.ts";
import { freePort, paths, REPO_ROOT, STATE_DIR, type Ports } from "./state.ts";

const coreScript = path.join(REPO_ROOT, "eden/core.ts");
const corePid = path.join(STATE_DIR, "core.pid");
export const devScript = path.join(REPO_ROOT, "scripts/dev.mts");

export function ownedPid(file: string, marker: string) {
  if (!existsSync(file)) return;
  const pid = Number(readFileSync(file, "utf8"));
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  const { stdout, status } = spawnSync("ps", ["-ww", "-p", String(pid), "-o", "command="], {
    encoding: "utf8",
  });
  if (status === 0 && ` ${stdout.trimEnd()} `.includes(` ${marker} `)) return pid;
}

export async function stopProcess(file: string, marker: string, group = false) {
  const pid = ownedPid(file, marker);
  if (pid) {
    process.kill(group ? -pid : pid, "SIGTERM");
    await until(`${marker} to stop`, async () => ownedPid(file, marker) !== pid, 30_000);
  }
  rmSync(file, { force: true });
}

const coreMarker = `${coreScript} ${STATE_DIR}`;
export const stopCore = () => stopProcess(corePid, coreMarker);
export const devRunning = () => ownedPid(paths.devPid, devScript);

export async function responds(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(1500) }).catch(() => null);
  await response?.body?.cancel();
  return response?.ok ?? false;
}

export async function coreReady(ports: Ports) {
  if (!ownedPid(corePid, coreMarker)) return false;
  return (
    await Promise.all(
      [ports.metadata, ports.outside].map((port) => responds(`${local(port)}/health`)),
    )
  ).every(Boolean);
}

export async function startCore(ports: Ports) {
  if (!ownedPid(corePid, coreMarker)) {
    await Promise.all([freePort(ports.metadata), freePort(ports.outside)]);
    const log = openSync(path.join(STATE_DIR, "core.log"), "a");
    const child = spawn(process.execPath, [coreScript, STATE_DIR], {
      cwd: REPO_ROOT,
      detached: true,
      stdio: ["ignore", log, log],
      env: childEnv({
        EDEN_PORT_METADATA: String(ports.metadata),
        EDEN_PORT_OUTSIDE: String(ports.outside),
        EDEN_OUTSIDE: paths.outside,
        EDEN_FAULT: paths.fault,
      }),
    });
    closeSync(log);
    child.unref();
    writeFileSync(corePid, String(child.pid));
  }
  await until("Eden metadata and proxy", () => coreReady(ports), 20_000);
}
