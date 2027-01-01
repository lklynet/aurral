import { spawn } from "node:child_process";
import { playbackActivity, playbackSignal } from "./playbackActivity.ts";

// Players fetch a whole song at once, so nothing else happens until the next one.
const IDLE_MS = 15 * 60_000;

let idle: NodeJS.Timeout | undefined;

function stayAwake() {
  if (process.send) {
    process.send({ type: "aurral:keep-awake", on: true });
    return () => {
      if (process.connected) process.send?.({ type: "aurral:keep-awake", on: false });
    };
  }
  if (process.platform !== "darwin") return () => {};
  // `-w` ends it with this process, even after a crash.
  const caffeinate = spawn("caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" });
  caffeinate.on("error", () => {});
  return () => {
    caffeinate.kill();
  };
}

/** Keeps the computer from going to sleep until nothing has called this for a while. */
export function keepAwake() {
  if (idle) {
    idle.refresh();
    return;
  }
  const allowSleep = stayAwake();
  idle = setTimeout(() => {
    if (playbackSignal().aborted) {
      idle?.refresh();
      return;
    }
    idle = undefined;
    allowSleep();
  }, IDLE_MS);
  idle.unref();
}

export function keepAwakeDuringPlayback() {
  playbackActivity.on("change", keepAwake);
}
