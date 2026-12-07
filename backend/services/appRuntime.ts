import { MEDIA_WORKER_GROUP, WORKER_GROUP } from "./jobs/groups.ts";
import {
  configureQueueWake,
  getNextWorkAt,
  getQueue,
  listGroupsWithWork,
  listQueues,
  notifyLocalWaiters,
  ownsQueueHere,
  pruneFinishedJobs,
  recoverAbandonedJobs,
} from "./jobs/queue.ts";
import "./jobs/queues.ts";
import { runDueSchedules } from "./jobs/schedules.ts";
import { enqueueStartupTasks } from "./jobs/startup.ts";
import { getWorkerStatuses, isShuttingDown, registerShutdownHandler } from "./jobs/worker.ts";
import { createBackgroundProcessSupervisor } from "./backgroundProcessSupervisor.ts";
import { configureDownloadOwnerClient } from "./downloadJobs/downloadOwnerClient.ts";
import { configureMediaWorkerClient } from "./mediaWorkerClient.ts";
import { createMediaWorkerRelay } from "./mediaWorkerRelay.ts";
import type { WorkerMessage } from "./backgroundProcessSupervisor.ts";
import { writeLogEntry, type RuntimeLogger } from "./logger.ts";
import { asAppError } from "../../lib/errors.ts";
import {
  currentWorkerChange,
  LIBRARY_DOWNLOADS_CHANNEL,
} from "./downloadJobs/libraryDownloadEvents.ts";

const JOB_HISTORY_MS = 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 5 * 60 * 1000;
const MAX_TIMER_MS = 2_147_483_647;

let backgroundWorkersStarted = false;
let groupWorkersStarted = false;
let groupWakeTimer: ReturnType<typeof setTimeout> | null = null;
let backgroundProcessSupervisor: ReturnType<typeof createBackgroundProcessSupervisor> | null = null;
let stopLibraryFileWatcher: (() => void) | null = null;
let lastPrunedAt = 0;

export function getIsolatedWorkerStatuses() {
  return backgroundProcessSupervisor?.getWorkerStatuses() || [];
}

function ownedQueues() {
  return listQueues().filter((queue) => ownsQueueHere(queue.name));
}

function scheduleGroupWake(at: number | null) {
  if (groupWakeTimer) clearTimeout(groupWakeTimer);
  groupWakeTimer = null;
  if (at == null) return;
  groupWakeTimer = setTimeout(
    wakeQueuedBackgroundWork,
    Math.min(MAX_TIMER_MS, Math.max(0, at - Date.now()) + 5),
  );
  groupWakeTimer.unref?.();
}

export function wakeQueuedBackgroundWork() {
  if (!groupWorkersStarted || isShuttingDown()) return;
  const running = new Set(
    getWorkerStatuses()
      .filter((worker) => worker.running)
      .map((worker) => worker.name),
  );
  let nextDueAt: number | null = null;
  for (const queue of ownedQueues()) {
    try {
      if (running.has(queue.name)) {
        notifyLocalWaiters(queue.name);
        continue;
      }
      if (queue.hasClaimableJobs()) {
        queue.start().catch((error) => {
          console.warn(
            `[AppRuntime] Failed to start ${queue.name}:`,
            asAppError(error)?.message || error,
          );
        });
        continue;
      }
      const due = queue.nextDueAt();
      if (due != null && (nextDueAt == null || due < nextDueAt)) nextDueAt = due;
    } catch (error) {
      console.warn(
        `[AppRuntime] Failed to inspect ${queue.name} queue:`,
        asAppError(error)?.message || error,
      );
    }
  }
  scheduleGroupWake(nextDueAt);
}

export function hasQueuedBackgroundWork() {
  return ownedQueues().some((queue) => queue.hasClaimableJobs());
}

export function startGroupWorkers() {
  if (groupWorkersStarted || process.env.AURRAL_TEST_SERVER === "1") return;
  groupWorkersStarted = true;
  wakeQueuedBackgroundWork();
}

registerShutdownHandler(() => {
  groupWorkersStarted = false;
  scheduleGroupWake(null);
  stopLibraryFileWatcher?.();
  configureMediaWorkerClient(null);
  return backgroundProcessSupervisor?.stop();
});

export async function forwardWorkerBroadcast(message: WorkerMessage) {
  if (message?.type !== "websocket-broadcast" || typeof message.channel !== "string") return;
  const { websocketService } = await import("./websocketService.ts");
  const userId = message.userId ?? null;
  if (message.channel === "discovery" && userId != null) {
    const [{ dbOps }, { getUserDiscoveryNamespace }] = await Promise.all([
      import("../db/helpers/index.ts"),
      import("./discovery/userRefreshRequests.ts"),
    ]);
    dbOps.invalidateDiscoveryCache(getUserDiscoveryNamespace(userId));
  } else if (message.channel === "discovery") {
    try {
      const { synchronizeDiscoveryCacheFromWorker } = await import("./discovery/persistence.ts");
      synchronizeDiscoveryCacheFromWorker(message.data);
    } catch (error) {
      console.warn(
        "[AppRuntime] Could not refresh discovery state:",
        asAppError(error)?.message || error,
      );
    }
  }
  if (message.channel === "library" && message.data?.type === "library_scan_completed") {
    const { invalidateLibraryQueryCache } = await import("./libraryQueryService.ts");
    invalidateLibraryQueryCache({ persistedGenres: false });
    void import("./managedSlskd.ts")
      .then(({ scheduleManagedSlskdShareRescan }) => scheduleManagedSlskdShareRescan())
      .catch(() => undefined);
  }
  if (
    message.channel === LIBRARY_DOWNLOADS_CHANNEL &&
    message.data.type === "library_downloads_changed"
  ) {
    const change = currentWorkerChange(message.data);
    if (change.started.length === 0 && change.finished.length === 0) return;
    websocketService.broadcast(
      message.channel,
      { type: "library_downloads_changed", ...change },
      { userId },
    );
    return;
  }
  websocketService.broadcast(message.channel, message.data, { userId });
}

function findGroupsWithWork(now: number, logger: RuntimeLogger) {
  if (isShuttingDown()) return [];
  try {
    runDueSchedules(now);
  } catch (error) {
    logger.warn?.(
      "[AppRuntime] Could not run scheduled tasks:",
      asAppError(error)?.message || error,
    );
  }
  if (now - lastPrunedAt >= PRUNE_INTERVAL_MS) {
    lastPrunedAt = now;
    pruneFinishedJobs(now - JOB_HISTORY_MS);
  }
  return listGroupsWithWork(now);
}

export function startBackgroundWorkers({ logger = console }: { logger?: RuntimeLogger } = {}) {
  if (backgroundWorkersStarted || process.env.AURRAL_TEST_SERVER === "1") {
    return false;
  }
  backgroundWorkersStarted = true;
  import("./aurralHistoryRequests.ts")
    .then(({ syncProcessingActivityHistory }) => syncProcessingActivityHistory())
    .catch((error) => {
      logger.warn?.(
        "[AppRuntime] Failed to reconcile stuck activity history on startup:",
        asAppError(error)?.message || error,
      );
    });
  const mediaRelay = createMediaWorkerRelay((method, args, options) =>
    backgroundProcessSupervisor!.request(MEDIA_WORKER_GROUP, method, args, options),
  );
  backgroundProcessSupervisor = createBackgroundProcessSupervisor({
    logger,
    getNextWorkAt,
    jobTimeoutsMs: Object.fromEntries(listQueues().map((queue) => [queue.name, queue.timeoutMs])),
    findGroupsWithWork: (now) => findGroupsWithWork(now, logger),
    onMessage(message, _group, child) {
      if (message?.type === "log") {
        writeLogEntry(message.entry);
        return;
      }
      if (message?.type === "queue-wake") {
        const group = getQueue(message.queue)?.group;
        if (group) backgroundProcessSupervisor!.wake(group);
        return;
      }
      if (message?.type === "download-owner-client-request") {
        void mediaRelay.relayWorkerClientRequest(message, child, (method, args, options) =>
          backgroundProcessSupervisor!.request(WORKER_GROUP, method, args, options),
        );
        return;
      }
      if (
        message?.type === "download-owner-response" &&
        "errorRetryUntil" in message &&
        typeof message.errorRetryUntil === "number"
      ) {
        mediaRelay.noteYoutubeRateLimit(message.errorRetryUntil);
        return;
      }
      if (message?.type === "sync-share-listener") {
        void import("./shareLinks/shareListener.ts")
          .then(({ syncShareListener }) => syncShareListener())
          .catch((error) => {
            logger.warn?.(
              "[AppRuntime] Could not sync share listener:",
              asAppError(error)?.message || error,
            );
          });
        return;
      }
      if (message?.type === "rescan-managed-slskd-shares") {
        void import("./managedSlskd.ts")
          .then(({ scheduleManagedSlskdShareRescan }) => scheduleManagedSlskdShareRescan())
          .catch(() => undefined);
        return;
      }
      if (message?.type === "cache-invalidate" && message.cache === "playlists") {
        void import("./playlists/flowPlaylistConfig.ts")
          .then(({ invalidateFlowPlaylistConfigCache }) => {
            invalidateFlowPlaylistConfigCache();
          })
          .catch((error) => {
            logger.warn?.(
              "[AppRuntime] Could not refresh flow cache:",
              asAppError(error)?.message || error,
            );
          });
        return;
      }
      if (
        message?.type === "job-finished" &&
        (message.queue === "download-pipeline" ||
          message.queue === "playlist-operation" ||
          message.queue === "flow-run" ||
          message.queue === "playback" ||
          message.queue === "library-files" ||
          message.queue === "system-task" ||
          message.queue === "playlist-mbid-enrichment")
      ) {
        void import("./playlists/flowPlaylistConfig.ts").then(
          ({ invalidateFlowPlaylistConfigCache }) => {
            invalidateFlowPlaylistConfigCache();
          },
        );
        return;
      }
      if (message?.type === "cache-invalidate" && message.cache === "news") {
        void import("./newsService.ts")
          .then(({ invalidateNewsResponseCache }) => {
            invalidateNewsResponseCache();
          })
          .catch((error) => {
            logger.warn?.(
              "[AppRuntime] Could not refresh news cache:",
              asAppError(error)?.message || error,
            );
          });
        return;
      }
      void forwardWorkerBroadcast(message).catch((error) => {
        logger.warn?.(
          "[AppRuntime] Failed to forward worker update:",
          asAppError(error)?.message || error,
        );
      });
    },
    onExit(group, _code, _signal, _pid, reason, retired) {
      if (group === MEDIA_WORKER_GROUP) return;
      if (group === WORKER_GROUP && !retired) {
        backgroundProcessSupervisor!
          .request(WORKER_GROUP, "startIfPending", [], { timeoutMs: 5 * 60_000 })
          .catch((error) => {
            logger.warn?.(
              "[AppRuntime] Could not resume downloads after the worker exited:",
              asAppError(error)?.message || error,
            );
          });
      }
      const recovery = recoverAbandonedJobs(reason || "Background worker process exited", group)
        .then(async () => {
          if (group !== WORKER_GROUP) return;
          const { downloadTracker } = await import("./downloadJobs/downloadTracker.ts");
          downloadTracker.resetDownloadingToPending();
        })
        .catch((error) => {
          logger.warn?.(
            `[AppRuntime] Could not recover ${group} jobs:`,
            asAppError(error)?.message || error,
          );
        });
      if (retired || group !== WORKER_GROUP) return recovery;
      void import("./discovery/persistence.ts")
        .then(({ markInterruptedDiscoveryRefresh }) => {
          if (!markInterruptedDiscoveryRefresh("Discovery refresh stopped unexpectedly")) return;
          return forwardWorkerBroadcast({
            type: "websocket-broadcast",
            channel: "discovery",
            data: {
              type: "discovery_update",
              isUpdating: false,
              phase: "error",
              progressMessage: "Discovery refresh stopped; queued jobs will retry",
            },
          });
        })
        .catch((error) => {
          logger.warn?.(
            "[AppRuntime] Failed to report discovery restart:",
            asAppError(error)?.message || error,
          );
        });
      return recovery;
    },
  });
  configureDownloadOwnerClient({
    request: (method, args, options) =>
      backgroundProcessSupervisor!.request(WORKER_GROUP, method, args, options),
    getStatus: () => backgroundProcessSupervisor!.getDownloadOwnerStatus(),
  });
  configureMediaWorkerClient((method, args, options) => mediaRelay.request(method, args, options));
  configureQueueWake((name) => {
    const group = getQueue(name)?.group;
    if (group && !isShuttingDown()) backgroundProcessSupervisor?.wake(group);
  });
  void recoverAbandonedJobs("Aurral restarted")
    .catch((error) => {
      logger.warn?.(
        "[AppRuntime] Could not recover jobs from before the restart:",
        asAppError(error)?.message || error,
      );
    })
    .finally(() => {
      if (isShuttingDown()) return;
      enqueueStartupTasks();
      backgroundProcessSupervisor?.start();
    });
  void import("./libraryFileWatcher.ts")
    .then((module) => {
      stopLibraryFileWatcher = module.stopLibraryFileWatcher;
      if (isShuttingDown()) return;
      return module.startLibraryFileWatcher({ logger });
    })
    .catch((error) => {
      logger.warn?.(
        "[AppRuntime] Failed to start library file watcher:",
        asAppError(error)?.message || error,
      );
    });
  return true;
}

export function initializeAppRuntime({ logger = console }: { logger?: RuntimeLogger } = {}) {
  startBackgroundWorkers({ logger });
}
