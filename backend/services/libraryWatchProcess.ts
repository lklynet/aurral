import { fork } from "node:child_process";
import { EventEmitter } from "node:events";
import { isRecord } from "../../lib/isRecord.ts";
import type { PathMapping } from "./pathMappings.ts";
import { resolveRuntimeEntry } from "./runtimeEntry.ts";

export type WatchMessage =
  | { type: "ready"; root: string }
  | { type: "change"; root: string; eventType: string; filename: string | null }
  | { type: "error"; message: string; code?: string | number };

function isWatchMessage(message: unknown): message is WatchMessage {
  if (!isRecord(message) || typeof message.type !== "string") return false;
  if (message.type === "ready") return typeof message.root === "string";
  if (message.type === "change") {
    return (
      typeof message.root === "string" &&
      typeof message.eventType === "string" &&
      (message.filename === null || typeof message.filename === "string")
    );
  }
  if (message.type === "error") return typeof message.message === "string";
  return false;
}

const WATCH_CHILD_ENTRY = resolveRuntimeEntry(import.meta.url, "./libraryWatchProcessChild.ts");
const WATCH_CHILD_EXEC_ARGV = ["--max-semi-space-size=1"];

// Recursive fs.watch setup can synchronously traverse a whole library. Keep all
// filesystem access in a child so even a stalled mount cannot block the API.
export function createIsolatedLibraryWatcher(
  root: string,
  { pathMappings = [] }: { recursive?: boolean; pathMappings?: PathMapping[] } = {},
  onChange: (eventType: string, filename: string | null, root: string) => void,
  { forkImpl = fork }: { forkImpl?: typeof fork } = {},
) {
  let closed = false;
  const child = forkImpl(WATCH_CHILD_ENTRY, [root, JSON.stringify(pathMappings)], {
    execArgv: WATCH_CHILD_EXEC_ARGV,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    windowsHide: true,
  });

  const watcher = Object.assign(new EventEmitter(), {
    close() {
      if (closed) return;
      closed = true;
      // SIGTERM cannot interrupt a JS-blocked watcher setup on every platform.
      if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
      watcher.emit("close");
    },
  });

  function fail(error: Error) {
    if (closed) return;
    watcher.close();
    watcher.emit("error", error);
  }

  child.on("message", (message) => {
    if (closed || !isWatchMessage(message)) return;
    if (message.type === "ready") {
      watcher.emit("ready", message.root);
    } else if (message.type === "change") {
      onChange(message.eventType, message.filename, message.root);
    } else if (message.type === "error") {
      fail(Object.assign(new Error(message.message), { code: message.code }));
    }
  });
  child.on("error", fail);
  child.on("exit", (code, signal) => {
    fail(new Error(`Library watcher exited unexpectedly (${signal || code})`));
  });
  child.unref();
  child.channel?.unref();
  return watcher;
}
