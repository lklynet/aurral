import fs from "node:fs";

const TERMINATE_GRACE_MS = 5_000;
const KILL_WAIT_MS = 1_000;
const RENDERER_RECOVERY_DELAY_MS = 500;
const RENDERER_RECOVERY_MAX_ATTEMPTS = 3;
const RENDERER_RECOVERY_WINDOW_MS = 60_000;

export function nextRendererReloadDelay(timestamps: number[], now: number) {
  const recent = timestamps.filter((timestamp) => now - timestamp < RENDERER_RECOVERY_WINDOW_MS);
  const oldest =
    recent.length >= RENDERER_RECOVERY_MAX_ATTEMPTS
      ? recent[recent.length - RENDERER_RECOVERY_MAX_ATTEMPTS]
      : undefined;
  const delayMs =
    oldest === undefined
      ? RENDERER_RECOVERY_DELAY_MS
      : Math.max(RENDERER_RECOVERY_DELAY_MS, oldest + RENDERER_RECOVERY_WINDOW_MS - now);
  return { delayMs, nextTimestamps: [...recent, now + delayMs] };
}

const readProc = (file: string) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
};

const childPids = (pid: number) => {
  let tasks: string[];
  try {
    tasks = fs.readdirSync(`/proc/${pid}/task`);
  } catch {
    return [];
  }
  return tasks.flatMap((task) =>
    (readProc(`/proc/${pid}/task/${task}/children`) ?? "")
      .split(" ")
      .filter((entry) => entry.trim() !== "")
      .map(Number)
      .filter((childPid) => Number.isInteger(childPid) && childPid > 0),
  );
};

const isZygote = (pid: number) =>
  (readProc(`/proc/${pid}/cmdline`) ?? "")
    .replaceAll("\0", " ")
    .split(" ")
    .includes("--type=zygote");

const isRunning = (pid: number) => {
  const stat = readProc(`/proc/${pid}/stat`);
  if (!stat) return false;
  const state = stat.charAt(stat.lastIndexOf(")") + 2);
  return state !== "Z" && state !== "X";
};

const signalPids = (pids: readonly number[], signal: NodeJS.Signals) => {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {}
  }
};

const waitUntilStopped = (pids: readonly number[], maxMs: number) => {
  const tick = new Int32Array(new SharedArrayBuffer(4));
  let running = pids.filter(isRunning);
  for (let waited = 0; waited < maxMs && running.length > 0; waited += 10) {
    Atomics.wait(tick, 0, 0, 10);
    running = running.filter(isRunning);
  }
  return running;
};

// On a Linux AppImage, the FUSE mount disappears as soon as main exits, so
// surviving children or Chromium zygotes die with SIGBUS.
export function stopChildProcessesBeforeExit(pid: number) {
  const children = childPids(pid);
  signalPids(children, "SIGTERM");
  const survivors = waitUntilStopped(children, TERMINATE_GRACE_MS);
  signalPids(survivors, "SIGKILL");
  waitUntilStopped(survivors, KILL_WAIT_MS);
}

export function stopZygotesBeforeExit(pid: number) {
  const zygotes = childPids(pid).filter(isZygote);
  signalPids(zygotes, "SIGKILL");
  waitUntilStopped(zygotes, KILL_WAIT_MS);
}
