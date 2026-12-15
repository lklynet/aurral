import { constants, setPriority } from "node:os";
import { parentPort } from "node:worker_threads";
import { createAnalyzer } from "./analysis.ts";

// On Linux priority is per thread and ffmpeg inherits it.
if (process.platform === "linux") setPriority(0, constants.priority.PRIORITY_LOW);
const analyze = createAnalyzer();

const controller = new AbortController();
parentPort?.on("message", async (file: { path: string; durationMs: number | null } | null) => {
  if (!file) {
    controller.abort();
    await analyze.free().catch(() => {});
    parentPort?.close();
    return;
  }
  const reply = await analyze(file.path, controller.signal, file.durationMs).catch(() => null);
  if (!controller.signal.aborted) parentPort?.postMessage(reply ?? { result: null, cpuMs: null });
});
