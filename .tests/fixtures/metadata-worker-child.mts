import { notifyLocalWaiters } from "../../backend/services/jobs/queue.ts";
import { shutdownJobWorkers } from "../../backend/services/jobs/worker.ts";
import { startSystemTaskWorker } from "../../backend/services/systemTaskWorker.ts";

const start = () => {
  void startSystemTaskWorker("release-metadata-refresh");
  void startSystemTaskWorker("system-task");
  notifyLocalWaiters("release-metadata-refresh");
  notifyLocalWaiters("system-task");
};

process.on("message", async (message: { type: "queue-wake" | "shutdown" }) => {
  if (message.type === "queue-wake") start();
  if (message.type === "shutdown") {
    await shutdownJobWorkers();
    process.exit(0);
  }
});
process.send?.({ type: "ready" });
