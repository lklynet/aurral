import { setPlaybackActive } from "./playbackActivity.ts";
import { MEDIA_WORKER_GROUP, WORKER_GROUPS } from "./jobs/groups.ts";
import { logger, safeLogDiagnostic, startLogSink } from "./logger.ts";
import { asAppError } from "../../lib/errors.ts";
import { isRecord } from "../../lib/isRecord.ts";
import { isOwnKey } from "../../lib/ownKey.ts";

const group = WORKER_GROUPS.find((name) => name === process.env.AURRAL_BACKGROUND_WORKER_GROUP);
if (!group || !process.send) {
  throw new Error("Background worker process requires a supervised queue group");
}
const sendToSupervisor = process.send.bind(process);
const isMediaWorker = group === MEDIA_WORKER_GROUP;

function exitAfterReporting(label: string) {
  return (error: unknown) => {
    logger.error("system", label, error ?? undefined);
    if (!process.connected) process.exit(1);
    const reason = `Worker crashed: ${safeLogDiagnostic(error)}`;
    sendToSupervisor({ type: "crashed", reason }, () => process.exit(1));
  };
}
process.on("uncaughtException", exitAfterReporting("Uncaught Exception:"));
process.on("unhandledRejection", exitAfterReporting("Unhandled Rejection:"));

if (isMediaWorker) {
  startLogSink((entry) => {
    if (process.connected) process.send?.({ type: "log", entry });
  });
} else {
  (await import("./logs.ts")).startWorkerLogging();
}

const runtime = isMediaWorker
  ? null
  : {
      ...(await import("./appRuntime.ts")),
      ...(await import("./jobs/worker.ts")),
      ...(await import("./jobs/queue.ts")),
      ...(await import("./ytdlpFast.ts")),
      localDownloadOwner: (
        await import("./downloadJobs/downloadOwnerClient.ts")
      ).getLocalDownloadOwnerState(),
    };

const DEFAULT_IDLE_STOP_MS = isMediaWorker ? 15_000 : 30_000;
const hasConfiguredIdleStop = Boolean(process.env.AURRAL_WORKER_IDLE_STOP_MS?.trim());
const IDLE_STOP_MS = (() => {
  const configured = Number(process.env.AURRAL_WORKER_IDLE_STOP_MS);
  if (!Number.isFinite(configured)) return DEFAULT_IDLE_STOP_MS;
  return configured <= 0 ? 0 : Math.max(5000, Math.floor(configured));
})();

let stopping = false;
let ownerCommandsInFlight = 0;
let lastOwnerCommandAt = 0;
let lastBusyAt = Date.now();
type SupervisorMessage =
  | { type: "playback"; active: boolean }
  | { type: "shutdown" | "retire" | "queue-wake" }
  | { type: "download-owner-command"; requestId: number; method: unknown; args?: unknown };

function isSupervisorMessage(value: unknown): value is SupervisorMessage {
  if (!isRecord(value) || typeof value.type !== "string") return false;
  if (value.type === "playback") return typeof value.active === "boolean";
  if (value.type === "shutdown" || value.type === "retire" || value.type === "queue-wake") {
    return true;
  }
  return value.type === "download-owner-command" && typeof value.requestId === "number";
}

async function executeMediaWorkerCommand(method: string, args: unknown[]) {
  if (!method.startsWith("media:")) {
    throw new Error(`Unsupported media worker command: ${method}`);
  }
  const { mediaWorkerCommands } = await import("./mediaWorkerCommands.ts");
  const command = method.slice("media:".length);
  if (!isOwnKey(mediaWorkerCommands, command)) {
    throw new Error(`Unsupported media worker command: ${method}`);
  }
  const result: unknown = await Reflect.apply(mediaWorkerCommands[command], undefined, args);
  return result;
}

const READ_ONLY_OWNER_COMMANDS = new Set(["hasActiveLocalReplacement"]);

async function executeDownloadOwnerCommand(method: string, args: unknown[]) {
  if (method.startsWith("media:")) {
    throw new Error(`Media commands must run in the media worker: ${method}`);
  }
  const [{ invalidateFlowPlaylistConfigCache }, { downloadOwnerCommands }] = await Promise.all([
    import("./playlists/flowPlaylistConfig.ts"),
    import("./downloadJobs/downloadOwnerCommands.ts"),
  ]);
  if (!isOwnKey(downloadOwnerCommands, method)) {
    throw new Error("Unsupported download worker command");
  }
  if (!READ_ONLY_OWNER_COMMANDS.has(method)) invalidateFlowPlaylistConfigCache();
  const result: unknown = await Reflect.apply(downloadOwnerCommands[method], undefined, args);
  return result;
}

function readErrorRetryUntil(error: unknown) {
  if (!(error instanceof Error) || !("retryUntil" in error)) return undefined;
  return typeof error.retryUntil === "number" && Number.isFinite(error.retryUntil)
    ? error.retryUntil
    : undefined;
}

function reportWorkerCommandFailure(requestId: number, method: unknown, error: unknown) {
  const failure = asAppError(error);
  logger.error("workers", "Worker command failed", {
    group,
    method,
    requestId,
    reason: failure?.message || String(error),
  });
  if (!process.connected) return;
  const retryUntil = readErrorRetryUntil(error);
  sendToSupervisor({
    type: "download-owner-response",
    requestId,
    error: failure?.message || String(error),
    ...(failure?.code !== undefined && { errorCode: failure.code }),
    ...(failure?.statusCode !== undefined && { errorStatusCode: failure.statusCode }),
    ...(retryUntil !== undefined && { errorRetryUntil: retryUntil }),
  });
}

async function handleWorkerCommand(
  message: Extract<SupervisorMessage, { type: "download-owner-command" }>,
) {
  const { requestId, method, args = [] } = message;
  try {
    if (typeof method !== "string" || !Array.isArray(args)) {
      throw new Error("Unsupported background worker command");
    }
    const result = isMediaWorker
      ? await executeMediaWorkerCommand(method, args)
      : await executeDownloadOwnerCommand(method, args);
    if (!process.connected) return;
    if (!isMediaWorker && !READ_ONLY_OWNER_COMMANDS.has(method)) {
      sendToSupervisor({ type: "playlists-changed" });
    }
    sendToSupervisor({ type: "download-owner-response", requestId, result });
  } catch (error) {
    reportWorkerCommandFailure(requestId, method, error);
  }
}

async function stop() {
  if (stopping) return;
  stopping = true;
  if (runtime) await runtime.shutdownJobWorkers({ timeoutMs: 3000 });
  process.exit(0);
}

function isBusy() {
  if (ownerCommandsInFlight > 0) return true;
  if (!runtime) return false;
  if (runtime.hasActiveJobs() || runtime.localDownloadOwner.hasWork()) return true;
  try {
    return runtime.hasQueuedBackgroundWork();
  } catch {
    return true;
  }
}

function shouldKeepYtdlpWarm() {
  if (hasConfiguredIdleStop || isMediaWorker || !runtime) return false;
  return runtime.isYtdlpWarmActive();
}

function isIdle() {
  if (stopping || !IDLE_STOP_MS) return false;
  if (isBusy() || shouldKeepYtdlpWarm()) lastBusyAt = Date.now();
  return Date.now() - Math.max(lastBusyAt, lastOwnerCommandAt) >= IDLE_STOP_MS;
}

process.on("message", (received) => {
  if (!isSupervisorMessage(received)) return;
  if (received.type === "playback") setPlaybackActive(received.active);
  if (received.type === "shutdown") void stop();
  if (received.type === "download-owner-command") {
    const readOnly =
      typeof received.method === "string" && READ_ONLY_OWNER_COMMANDS.has(received.method);
    ownerCommandsInFlight += 1;
    void handleWorkerCommand(received).finally(() => {
      ownerCommandsInFlight -= 1;
      if (!readOnly) lastOwnerCommandAt = Date.now();
    });
  }
  if (received.type === "queue-wake") runtime?.wakeQueuedBackgroundWork();
  if (received.type === "retire") {
    if (isIdle()) void stop();
    else if (process.connected) sendToSupervisor({ type: "busy" });
  }
});
process.once("SIGTERM", () => {
  void stop();
});
process.once("SIGINT", () => {
  void stop();
});
process.once("disconnect", () => {
  void stop();
});

setPlaybackActive(process.env.AURRAL_PLAYBACK_ACTIVE === "1");
runtime?.startGroupWorkers();
sendToSupervisor({ type: "ready", group });
const heartbeat = setInterval(() => {
  if (process.connected) {
    const downloadOwnerStatus = runtime?.localDownloadOwner.getStatus() ?? null;
    const { rss, heapUsed } = process.memoryUsage();
    sendToSupervisor({
      type: "heartbeat",
      group,
      memory: { rss, heapUsed },
      workers: runtime
        ? runtime.getWorkerStatuses().filter((worker) => runtime.ownsQueueHere(worker.name))
        : [],
      ...(downloadOwnerStatus && { downloadOwnerStatus }),
    });
  }
}, 5000);
heartbeat.unref();
const idleCheck = setInterval(() => {
  if (process.connected && isIdle()) sendToSupervisor({ type: "idle" });
}, 1000);
idleCheck.unref();
