import { constants, setPriority } from "node:os";
import { parentPort } from "node:worker_threads";
import { createShuffleAnalyzer } from "./analysis.ts";

// On Linux priority is per thread and ffmpeg inherits it.
if (process.platform === "linux") setPriority(0, constants.priority.PRIORITY_LOW);
const analyze = createShuffleAnalyzer();

const controller = new AbortController();
parentPort?.on("message", async (file: { path: string; slow: boolean } | null) => {
  if (!file) {
    controller.abort();
    parentPort?.close();
    return;
  }
  const reply = await analyze(file.path, file.slow, controller.signal).catch(() => null);
  if (!controller.signal.aborted) parentPort?.postMessage(reply ?? { result: null, cpuMs: null });
});
