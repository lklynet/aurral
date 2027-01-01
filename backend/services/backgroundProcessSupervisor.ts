import { youtubeLimitedUntil } from "./apiClients/youtubeLimit.ts";
import { playbackActivity, playbackSignal } from "./playbackActivity.ts";
import { fork, type ChildProcess, type ForkOptions } from "node:child_process";
import v8 from "node:v8";
import { MEDIA_WORKER_GROUP, WORKER_GROUP, WORKER_GROUPS } from "./jobs/groups.ts";
import { resolveRuntimeEntry } from "./runtimeEntry.ts";
import type { getWorkerStatuses } from "./jobs/worker.ts";
import type { LogEntry } from "./logger.ts";
import type { DownloadOwnerStatus } from "./downloadJobs/downloadOwnerClient.ts";
import type { WebSocketChannelPayload } from "./websocketService.ts";
import { asAppError } from "../../lib/errors.ts";
import { isOwnKey } from "../../lib/ownKey.ts";

type WorkerStatus = ReturnType<typeof getWorkerStatuses>[number];

export type WorkerMessage =
  | { type: "ready"; group: string }
  | {
      type: "heartbeat";
      group: string;
      memory: { rss: number; heapUsed: number };
      workers: WorkerStatus[];
      downloadOwnerStatus?: DownloadOwnerStatus;
    }
  | { type: "idle" }
  | { type: "busy" }
  | { type: "crashed"; reason: string }
  | { type: "job-started"; queue: string; jobId: number; payload: string | null }
  | { type: "job-finished"; queue: string; jobId: number }
  | { type: "queue-wake"; queue: string }
  | { type: "log"; entry: LogEntry }
  | { type: "playlists-changed" }
  | { type: "sync-share-listener" }
  | { type: "rescan-managed-slskd-shares" }
  | {
      type: "websocket-broadcast";
      channel: string;
      data: WebSocketChannelPayload;
      userId?: number | null;
    }
  | {
      type: "download-owner-client-request";
      requestId: number;
      method: string;
      args: unknown[];
      timeoutMs: number;
    }
  | { type: "download-owner-response"; requestId: number; result?: unknown; error?: undefined }
  | {
      type: "download-owner-response";
      requestId: number;
      error: string;
      errorCode?: string | number;
      errorStatusCode?: number;
      errorRetryUntil?: number;
      result?: undefined;
    };

type ActiveJob = { queue: string; jobId: number; startedAt: number; payload: string | null };
type PendingRequest = {
  group: string;
  resolve: (result: unknown) => void;
  reject: (error: unknown) => void;
  timer: NodeJS.Timeout;
  sent: boolean;
  message: { type: "download-owner-command"; requestId: number; method: string; args: unknown[] };
};

const ENTRY = resolveRuntimeEntry(import.meta.url, "./backgroundWorkerProcess.ts");
const RESTART_BASE_MS = 1000;
const RESTART_MAX_MS = 30000;
const UNRESPONSIVE_MS = 120000;
const MB = 1024 * 1024;
const DEFAULT_HEAP_LIMIT_MB = 512;
const MEDIA_HEAP_LIMIT_MB = 256;

const workerLabel = (group: string) => (group === "worker" ? "worker" : `${group} worker`);

function workerExecArgv(group: string) {
  const execArgv = process.execArgv.filter(
    (arg) =>
      !/^--(?:watch|watch-path|inspect|inspect-brk|test(?:-.*)?|experimental-test-.*)(?:=|$)/.test(
        arg,
      ),
  );
  const configuredMb = Number(process.env.AURRAL_WORKER_MAX_HEAP_MB);
  if (Number.isInteger(configuredMb) && configuredMb > 0) {
    return [...execArgv, `--max-old-space-size=${configuredMb}`];
  }
  const userLimit = /--max[-_]old[-_]space[-_]size/.test(
    `${process.env.NODE_OPTIONS || ""} ${execArgv.join(" ")}`,
  );
  const defaultLimitMb = group === MEDIA_WORKER_GROUP ? MEDIA_HEAP_LIMIT_MB : DEFAULT_HEAP_LIMIT_MB;
  if (userLimit || defaultLimitMb * MB >= v8.getHeapStatistics().heap_size_limit) return execArgv;
  return [...execArgv, `--max-old-space-size=${defaultLimitMb}`];
}

// A group's process runs only while it has work or download owner requests.
// Idle processes exit, and a timer set to the next due job brings them back.
export function createBackgroundProcessSupervisor({
  groups = WORKER_GROUPS,
  findGroupsWithWork = () => [],
  getNextWorkAt = () => null,
  forkProcess = fork,
  onMessage = () => {},
  onExit = () => {},
  logger = console,
  jobTimeoutsMs = {},
  unresponsiveMs = UNRESPONSIVE_MS,
  watchdogIntervalMs = 15000,
}: {
  groups?: readonly string[];
  findGroupsWithWork?: (now: number) => readonly string[];
  getNextWorkAt?: (now: number) => number | null;
  forkProcess?: (entry: string, args: readonly string[], options: ForkOptions) => ChildProcess;
  onMessage?: (message: WorkerMessage, group: string, child: ChildProcess) => void;
  onExit?: (
    group: string,
    code: number | null,
    signal: NodeJS.Signals | null,
    pid: number | undefined,
    exitReason: string | null,
    retired: boolean,
  ) => void | Promise<void>;
  logger?: Pick<Console, "error" | "warn">;
  jobTimeoutsMs?: Readonly<Record<string, number | undefined>>;
  unresponsiveMs?: number;
  watchdogIntervalMs?: number;
} = {}) {
  const children = new Map<string, ChildProcess>();
  const restartTimers = new Map<string, NodeJS.Timeout>();
  const attempts = new Map<string, number>();
  const lastSeen = new Map<string, number>();
  const workerStatuses = new Map<string, WorkerStatus[]>();
  const workerMemory = new Map<string, { rss: number; heapUsed: number }>();
  const activeJobs = new Map<string, Map<string, ActiveJob>>();
  const exitReasons = new Map<string, string>();
  const pendingRequests = new Map<number, PendingRequest>();
  const downloadOwnerStatuses = new Map<string, DownloadOwnerStatus>();
  const readyGroups = new Set<string>();
  const retiringGroups = new Set<string>();
  const recoveringGroups = new Set<string>();
  const relaunchGroups = new Set<string>();
  let nextRequestId = 0;
  let watchdogInterval: NodeJS.Timeout | null = null;
  let demandTimer: NodeJS.Timeout | null = null;
  let started = false;
  let stopping = false;

  function canSend(group: string) {
    const child = children.get(group);
    return (
      child !== undefined &&
      readyGroups.has(group) &&
      !retiringGroups.has(group) &&
      child.connected !== false
    );
  }

  function hasRequests(group: string) {
    return [...pendingRequests.values()].some((pending) => pending.group === group);
  }

  function sendRequest(requestId: number) {
    const pending = pendingRequests.get(requestId);
    if (!pending || pending.sent || !canSend(pending.group)) return false;
    try {
      children.get(pending.group)?.send(pending.message);
      pending.sent = true;
    } catch (error) {
      pendingRequests.delete(requestId);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    return true;
  }

  function flushRequests(group: string) {
    for (const [requestId, pending] of pendingRequests) {
      if (pending.group === group) sendRequest(requestId);
    }
  }

  function describeRun(group: string) {
    const jobs = [...(activeJobs.get(group)?.values() || [])].map(
      ({ queue, jobId, payload }) => `${queue} job ${jobId}${payload ? ` ${payload}` : ""}`,
    );
    const memory = workerMemory.get(group);
    return `${jobs.length ? `; running ${jobs.join(", ")}` : ""}${
      memory
        ? `; last memory ${Math.round(memory.rss / MB)} MB RSS, ${Math.round(memory.heapUsed / MB)} MB heap`
        : ""
    }`;
  }

  function retire(group: string, child: ChildProcess) {
    if (stopping || !canSend(group) || hasRequests(group) || activeJobs.get(group)?.size) return;
    retiringGroups.add(group);
    try {
      child.send({ type: "retire" });
    } catch {
      retiringGroups.delete(group);
    }
  }

  function launch(group: string) {
    if (stopping || !started || children.has(group) || recoveringGroups.has(group)) return;
    let child: ChildProcess;
    try {
      child = forkProcess(ENTRY, [], {
        env: {
          ...process.env,
          AURRAL_BACKGROUND_WORKER_GROUP: group,
          AURRAL_PLAYBACK_ACTIVE: playbackSignal().aborted ? "1" : "0",
          AURRAL_YOUTUBE_LIMITED_UNTIL: String(youtubeLimitedUntil()),
        },
        stdio: ["inherit", "inherit", "inherit", "ipc"],
        execArgv: workerExecArgv(group),
      });
    } catch (error) {
      logger.error(`[BackgroundWorkers] Could not start ${group}:`, error);
      scheduleRestart(group);
      return;
    }
    children.set(group, child);
    const playbackChanged = (active: boolean) => {
      if (child.connected) child.send({ type: "playback", active });
    };
    if (group === WORKER_GROUP) playbackActivity.on("change", playbackChanged);
    startWatchdog();
    lastSeen.set(group, Date.now());
    const startedAt = Date.now();
    const settleDownloadOwnerResponse = (
      message: Extract<WorkerMessage, { type: "download-owner-response" }>,
    ) => {
      if ("errorRetryUntil" in message && typeof message.errorRetryUntil === "number") {
        onMessage(message, group, child);
      }
      const pending = pendingRequests.get(message.requestId);
      if (!pending || pending.group !== group) return;
      pendingRequests.delete(message.requestId);
      clearTimeout(pending.timer);
      if (message.error) {
        const error = Object.assign(new Error(message.error), {
          ...(message.errorCode !== undefined && { code: message.errorCode }),
          ...(message.errorStatusCode !== undefined && { statusCode: message.errorStatusCode }),
          ...(message.errorRetryUntil !== undefined && { retryUntil: message.errorRetryUntil }),
        });
        pending.reject(error);
      } else {
        pending.resolve(message.result);
      }
    };
    const trackWorkerMessageState = (message: WorkerMessage) => {
      if (message.type === "ready") {
        readyGroups.add(group);
        flushRequests(group);
        try {
          child.send({ type: "queue-wake" });
        } catch {}
      } else if (message.type === "heartbeat" && Array.isArray(message.workers)) {
        workerStatuses.set(group, message.workers);
        workerMemory.set(group, message.memory);
        if (message.downloadOwnerStatus) {
          downloadOwnerStatuses.set(group, message.downloadOwnerStatus);
        }
      } else if (message.type === "job-started" && Number.isInteger(message.jobId)) {
        const jobs = activeJobs.get(group) ?? new Map<string, ActiveJob>();
        activeJobs.set(group, jobs);
        jobs.set(`${message.queue}:${message.jobId}`, {
          queue: message.queue,
          jobId: message.jobId,
          startedAt: Date.now(),
          payload: typeof message.payload === "string" ? message.payload : null,
        });
      } else if (message.type === "job-finished") {
        activeJobs.get(group)?.delete(`${message.queue}:${message.jobId}`);
      }
    };
    child.on("message", (message: WorkerMessage) => {
      lastSeen.set(group, Date.now());
      if (message.type === "idle") {
        retire(group, child);
        return;
      }
      if (message.type === "crashed") {
        exitReasons.set(group, message.reason);
        return;
      }
      if (message.type === "busy") {
        retiringGroups.delete(group);
        relaunchGroups.delete(group);
        flushRequests(group);
        return;
      }
      if (message.type === "download-owner-response") {
        settleDownloadOwnerResponse(message);
        return;
      }
      trackWorkerMessageState(message);
      try {
        onMessage(message, group, child);
      } catch (error) {
        logger.error(`[BackgroundWorkers] Could not handle ${group} message:`, error);
      }
    });
    // "on", not "once": a child that is exiting can fail more than one IPC write (EPIPE), and an
    // "error" event with no listener is thrown in the main process and stops the whole app.
    child.on("error", (error) => {
      logger.error(`[BackgroundWorkers] ${group} process error:`, error);
    });
    const clearExitedChildState = () => {
      playbackActivity.off("change", playbackChanged);
      if (children.get(group) === child) children.delete(group);
      if (!children.size) {
        if (watchdogInterval) clearInterval(watchdogInterval);
        watchdogInterval = null;
      }
      const retiring = retiringGroups.delete(group);
      readyGroups.delete(group);
      lastSeen.delete(group);
      workerStatuses.delete(group);
      workerMemory.delete(group);
      activeJobs.delete(group);
      downloadOwnerStatuses.delete(group);
      for (const [id, pending] of pendingRequests) {
        if (pending.group !== group || !pending.sent) continue;
        pendingRequests.delete(id);
        clearTimeout(pending.timer);
        pending.reject(new Error(`${workerLabel(group)} exited before responding`));
      }
      const exitReason = exitReasons.get(group) || null;
      exitReasons.delete(group);
      return { retiring, exitReason };
    };
    let exited = false;
    const handleExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (exited) return;
      exited = true;
      const run = describeRun(group);
      const { retiring, exitReason } = clearExitedChildState();
      if (stopping) return;
      const retired = retiring && code === 0 && !exitReason;
      if (!retired) {
        if (Date.now() - startedAt > 60000) attempts.delete(group);
        logger.warn(`[BackgroundWorkers] ${group} exited (${signal || code})${run}; restarting`);
      }
      recoveringGroups.add(group);
      Promise.resolve()
        .then(() => onExit(group, code, signal, child.pid, exitReason, retired))
        .catch((error) => {
          logger.error(`[BackgroundWorkers] Could not handle ${group} exit:`, error);
        })
        .finally(() => {
          recoveringGroups.delete(group);
          const wanted = relaunchGroups.delete(group) || hasRequests(group);
          if (!retired) scheduleRestart(group);
          else if (wanted) launch(group);
          launchGroupsWithWork();
        });
    };
    child.once("exit", handleExit);
    child.once("close", handleExit);
  }

  function scheduleRestart(group: string) {
    if (stopping || restartTimers.has(group)) return;
    const count = attempts.get(group) || 0;
    attempts.set(group, count + 1);
    const delay = Math.min(RESTART_MAX_MS, RESTART_BASE_MS * 2 ** Math.min(count, 5));
    const timer = setTimeout(() => {
      restartTimers.delete(group);
      launch(group);
    }, delay);
    timer.unref();
    restartTimers.set(group, timer);
  }

  function ensure(group: string) {
    if (!started || stopping || !groups.includes(group)) return false;
    if (retiringGroups.has(group) || recoveringGroups.has(group)) relaunchGroups.add(group);
    else if (!restartTimers.has(group)) launch(group);
    return true;
  }

  function launchGroupsWithWork() {
    if (!started || stopping) return;
    if (demandTimer) clearTimeout(demandTimer);
    demandTimer = null;
    let nextWorkAt: number | null = null;
    try {
      const inspectedAt = Date.now();
      for (const group of findGroupsWithWork(inspectedAt)) ensure(group);
      nextWorkAt = getNextWorkAt(inspectedAt);
    } catch (error) {
      logger.warn(
        "[BackgroundWorkers] Could not check for queued work:",
        asAppError(error)?.message || error,
      );
      nextWorkAt = Date.now() + RESTART_MAX_MS;
    }
    if (nextWorkAt != null) {
      demandTimer = setTimeout(
        launchGroupsWithWork,
        Math.max(1, Math.min(nextWorkAt - Date.now(), 2147483647)),
      );
      demandTimer.unref();
    }
  }

  function jobTimeoutFor(key: string) {
    return isOwnKey(jobTimeoutsMs, key) ? jobTimeoutsMs[key] : undefined;
  }

  function startWatchdog() {
    if (watchdogInterval) return;
    watchdogInterval = setInterval(() => {
      for (const [group, child] of children) {
        const unresponsive = Date.now() - (lastSeen.get(group) || 0) > unresponsiveMs;
        const job = [...(activeJobs.get(group)?.values() || [])].find((entry) => {
          const limit = jobTimeoutFor(entry.queue) || jobTimeoutFor(group);
          return limit && Date.now() - entry.startedAt > limit;
        });
        const jobTimedOut = Boolean(job);
        if (!unresponsive && !jobTimedOut) continue;
        const reason = job
          ? `${group} ${job.queue || "worker"} job ${job.jobId} timed out`
          : `${workerLabel(group)} stopped responding`;
        exitReasons.set(group, reason);
        logger.error(`[BackgroundWorkers] ${reason}${describeRun(group)}; restarting its worker`);
        lastSeen.set(group, Date.now());
        activeJobs.delete(group);
        try {
          child.kill("SIGKILL");
        } catch (error) {
          logger.error(`[BackgroundWorkers] Could not stop ${group}:`, error);
        }
      }
    }, watchdogIntervalMs);
    watchdogInterval.unref();
  }

  function start() {
    if (started) return false;
    started = true;
    launchGroupsWithWork();
    return true;
  }

  async function stop({ timeoutMs = 3000 }: { timeoutMs?: number } = {}) {
    stopping = true;
    if (demandTimer) clearTimeout(demandTimer);
    demandTimer = null;
    if (watchdogInterval) clearInterval(watchdogInterval);
    watchdogInterval = null;
    for (const timer of restartTimers.values()) clearTimeout(timer);
    restartTimers.clear();
    const pending = [...children.values()].map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resolve();
            return;
          }
          let timer: NodeJS.Timeout | null = null;
          const exitState = { exited: false };
          const done = () => {
            if (exitState.exited) return;
            exitState.exited = true;
            if (timer) clearTimeout(timer);
            resolve();
          };
          child.once("exit", done);
          child.once("close", done);
          try {
            child.send({ type: "shutdown" });
          } catch {
            child.kill();
          }
          if (!exitState.exited) {
            timer = setTimeout(() => {
              try {
                child.kill("SIGKILL");
              } catch {}
              resolve();
            }, timeoutMs);
          }
        }),
    );
    await Promise.all(pending);
    children.clear();
    readyGroups.clear();
    retiringGroups.clear();
    relaunchGroups.clear();
    workerStatuses.clear();
    workerMemory.clear();
    activeJobs.clear();
    exitReasons.clear();
    downloadOwnerStatuses.clear();
    for (const pending of pendingRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Background workers stopped"));
    }
    pendingRequests.clear();
  }

  function request(
    group: string,
    method: string,
    args: unknown[] = [],
    { timeoutMs = 30000, startIfIdle = true }: { timeoutMs?: number; startIfIdle?: boolean } = {},
  ) {
    if (!started || stopping || !groups.includes(group)) {
      return startIfIdle
        ? Promise.reject(new Error(`${workerLabel(group)} is unavailable`))
        : Promise.resolve(undefined);
    }
    if (!startIfIdle && !canSend(group)) return Promise.resolve(undefined);
    return new Promise<unknown>((resolve, reject) => {
      const requestId = ++nextRequestId;
      const timer = setTimeout(() => {
        pendingRequests.delete(requestId);
        reject(new Error(`${workerLabel(group)} request timed out: ${method}`));
      }, timeoutMs);
      pendingRequests.set(requestId, {
        group,
        resolve,
        reject,
        timer,
        sent: false,
        message: { type: "download-owner-command", requestId, method, args },
      });
      if (!sendRequest(requestId)) ensure(group);
    });
  }

  function wake(group: string) {
    if (!canSend(group)) {
      launchGroupsWithWork();
      return false;
    }
    try {
      children.get(group)?.send({ type: "queue-wake" });
      return true;
    } catch (error) {
      logger.warn(`[BackgroundWorkers] Could not wake ${group}:`, error);
      return false;
    }
  }

  return {
    start,
    stop,
    getGroups: () => [...children.keys()],
    isRunningJob: (queue: string) =>
      [...activeJobs.values()].some((jobs) =>
        [...jobs.values()].some((job) => job.queue === queue),
      ),
    getWorkerStatuses: () => [...workerStatuses.values()].flat(),
    getDownloadOwnerStatus: () =>
      downloadOwnerStatuses.get(WORKER_GROUP) ||
      downloadOwnerStatuses.values().next().value ||
      null,
    request,
    wake,
  };
}
