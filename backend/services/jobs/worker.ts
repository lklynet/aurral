import * as v from "valibot";
import { asAppError } from "../../../lib/errors.ts";
import {
  getDatabaseDataVersion,
  isDatabaseBusy,
  loadDownloadFolderPath,
} from "../../config/db-sqlite.ts";
import { logger, withLogContext } from "../logger.ts";
import { onQueueWake, ownsQueueHere, type ClaimedJob, type Queue } from "./queue.ts";

type PreparedJob = { release?: () => void };
type RetryDecision = { action?: "fail" | "retry"; message?: string; delayMs?: number };
export type TypedJob<Payload> = ClaimedJob<Payload>;

interface WorkerOptions<Payload> {
  schema: v.GenericSchema<unknown, Payload>;
  processJob: (
    payload: Payload,
    job: TypedJob<Payload>,
    context: { signal: AbortSignal } & PreparedJob,
  ) => unknown;
  prepareJob?: (
    payload: Payload,
    job: TypedJob<Payload>,
    context: { signal: AbortSignal },
  ) => PreparedJob | null | Promise<PreparedJob | null>;
  interruptible?: boolean | ((payload: Payload) => boolean);
  concurrency?: number | (() => number);
  shouldRestart?: () => boolean;
  onStart?: () => boolean;
  filterJob?: (job: TypedJob<Payload>) => boolean;
  resolveRetry?: (error: unknown, job: TypedJob<Payload>) => RetryDecision | null | undefined;
  onJobDequeue?: (payload: Payload, job: TypedJob<Payload>) => void;
  onJobSuccess?: (payload: Payload, job: TypedJob<Payload>, result?: unknown) => void;
  onJobError?: (error: unknown, job: TypedJob<Payload>) => void;
  onFinalFailure?: (job: TypedJob<Payload>, error: unknown) => unknown;
  onLoopError?: (error: unknown) => void;
  shouldLogFailure?: (job: TypedJob<Payload>) => boolean;
}

interface RegisteredWorker {
  stop: () => Promise<void>;
  isRunning: () => boolean;
}

const workers = new Map<string, RegisteredWorker>();
const restartTimers = new Map<string, ReturnType<typeof setTimeout>>();
const restartAttempts = new Map<string, number>();
const shutdownHandlers: (() => unknown)[] = [];
let shuttingDown = false;
let activeJobCount = 0;

const INTERRUPTED = "JOB_INTERRUPTED";
const CANCELLED = "JOB_CANCELLED";
const HEARTBEAT_MAX_MS = 5000;
const MAX_TIMER_MS = 2_147_483_647;

export function jobInterruption(message = "Background job interrupted") {
  return Object.assign(new Error(message), { code: INTERRUPTED });
}

export function isShuttingDown() {
  return shuttingDown;
}

export function hasActiveJobs() {
  return activeJobCount > 0;
}

export function getWorkerStatuses() {
  return [...workers.entries()]
    .map(([name, worker]) => ({ name, running: worker.isRunning() }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function registerShutdownHandler(handler: () => unknown) {
  shutdownHandlers.push(handler);
}

function scheduleRestart(name: string, start: () => unknown, shouldRestart: () => boolean) {
  if (shuttingDown || process.env.NODE_ENV === "test" || !shouldRestart()) return;
  const attempts = restartAttempts.get(name) ?? 0;
  restartAttempts.set(name, attempts + 1);
  clearTimeout(restartTimers.get(name));
  const timer = setTimeout(
    () => {
      restartTimers.delete(name);
      if (shuttingDown || !shouldRestart()) return;
      start();
      restartAttempts.set(name, 0);
    },
    Math.min(30_000, 1000 * 2 ** Math.min(attempts, 5)),
  );
  timer.unref();
  restartTimers.set(name, timer);
}

function jobKind(payload: object) {
  const kind: unknown = Reflect.get(payload, "kind");
  return typeof kind === "string" ? kind : null;
}

function payloadSummary(payload: unknown) {
  const text = JSON.stringify(payload ?? null);
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

let lastDataVersion: number | null = null;
let lastDiscoveryDataVersion: number | null = null;

async function reloadChangedCaches(queueName: string) {
  const group = process.env.AURRAL_BACKGROUND_WORKER_GROUP;
  if (!group) return;
  const version = getDatabaseDataVersion();
  if (version !== lastDataVersion) {
    lastDataVersion = version;
    const { invalidateFlowPlaylistConfigCache } =
      await import("../playlists/flowPlaylistConfig.ts");
    invalidateFlowPlaylistConfigCache();
  }
  if (version !== lastDiscoveryDataVersion && queueName.startsWith("discovery-")) {
    lastDiscoveryDataVersion = version;
    const { reloadDiscoveryPersistedCache } = await import("../discovery/persistence.ts");
    reloadDiscoveryPersistedCache();
  }
}

export function createJobWorker<Payload extends object>(
  queue: Queue<Payload>,
  {
    schema,
    processJob,
    prepareJob,
    interruptible = false,
    concurrency = 1,
    shouldRestart = () => true,
    onStart,
    filterJob,
    resolveRetry,
    onJobDequeue,
    onJobSuccess,
    onJobError,
    onFinalFailure,
    onLoopError,
    shouldLogFailure = () => true,
  }: WorkerOptions<Payload>,
) {
  const { name } = queue;
  let running = false;
  const control = { stopRequested: false };
  let loopPromise: Promise<void> | null = null;
  const activeRuns = new Map<number, { controller: AbortController; interruptible: boolean }>();
  const inFlight = new Set<Promise<void>>();
  let woken = false;
  let wakeUp: (() => void) | null = null;

  const wakeLoop = () => {
    woken = true;
    wakeUp?.();
  };

  onQueueWake(name, wakeLoop);

  const canInterrupt = (payload: Payload) =>
    typeof interruptible === "function" ? interruptible(payload) : interruptible;

  const resolveConcurrency = () => {
    const raw = typeof concurrency === "function" ? concurrency() : concurrency;
    return Number.isFinite(raw) ? Math.max(1, Math.floor(raw)) : 1;
  };

  function waitForSignal(due: number | null) {
    if (woken || control.stopRequested) {
      woken = false;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const timer =
        due == null
          ? null
          : setTimeout(() => done(), Math.min(MAX_TIMER_MS, Math.max(0, due - Date.now()) + 5));
      timer?.unref();
      function done() {
        if (timer) clearTimeout(timer);
        wakeUp = null;
        woken = false;
        resolve();
      }
      wakeUp = done;
    });
  }

  const waitForWork = () => waitForSignal(queue.nextDueAt());
  const waitForSlot = () => waitForSignal(null);

  function logJobFailure(
    action: "fail" | "retry",
    job: TypedJob<Payload>,
    error: unknown,
    message: string,
  ) {
    if (!shouldLogFailure(job)) return;
    logger[action === "fail" ? "error" : "warn"](
      "jobs",
      action === "fail" ? "Job failed" : "Job attempt failed; retrying",
      {
        queue: name,
        jobId: job.id,
        kind: jobKind(job.payload),
        attempt: job.attempts,
        reason: message,
        ...(error instanceof Error && { error }),
      },
    );
  }

  async function failJobPermanently(
    job: TypedJob<Payload>,
    error: unknown,
    logMessage: string,
    reason: string,
  ) {
    logJobFailure("fail", job, error, logMessage);
    job.fail(reason);
    await onFinalFailure?.(job, error);
  }

  function retryJobAttempt(
    job: TypedJob<Payload>,
    error: unknown,
    message: string,
    decision: ReturnType<NonNullable<typeof resolveRetry>> | undefined,
  ) {
    logJobFailure("retry", job, error, message);
    job.retry(decision?.delayMs ?? queue.retryDelayFor(job.attempts), decision?.message ?? message);
  }

  async function handleJobFailure(error: unknown, job: TypedJob<Payload>) {
    const message = asAppError(error)?.message || String(error);
    onJobError?.(error, job);
    const decision = resolveRetry?.(error, job);
    if (decision?.action === "fail") {
      return failJobPermanently(job, error, message, decision.message ?? message);
    }
    if (decision?.action === "retry" || job.attempts < job.maxAttempts) {
      retryJobAttempt(job, error, message, decision);
      return;
    }
    return failJobPermanently(job, error, message, message);
  }

  function startJobHeartbeat(job: TypedJob<Payload>, controller: AbortController) {
    const heartbeat = setInterval(
      () => {
        let state: ReturnType<typeof job.heartbeat>;
        try {
          state = job.heartbeat();
        } catch (error) {
          // A long write elsewhere (a Library scan) can hold the database past the busy timeout.
          // Skip this beat instead of letting the timer throw and take the whole worker down;
          // the lease outlasts several beats, and a lease that does run out is reported as "lost".
          if (isDatabaseBusy(error)) return;
          throw error;
        }
        if (state === "lost") controller.abort(jobInterruption("Background job claim lost"));
        if (state === "cancelled") {
          controller.abort(Object.assign(new Error("Job cancelled"), { code: CANCELLED }));
        }
      },
      Math.min(HEARTBEAT_MAX_MS, Math.max(1000, Math.floor(queue.leaseMs / 3))),
    );
    heartbeat.unref();
    return heartbeat;
  }

  async function executeJobBody(
    job: TypedJob<Payload>,
    controller: AbortController,
    isInterruptible: boolean,
    runState: { waitingAttempt: boolean; announced: boolean; prepared?: PreparedJob | null },
  ) {
    if (isInterruptible && prepareJob) {
      if (!job.adjustAttempts(-1)) throw jobInterruption("Background job claim lost");
      runState.waitingAttempt = true;
    }
    if (process.env.AURRAL_BACKGROUND_WORKER_GROUP) loadDownloadFolderPath();
    runState.prepared = prepareJob
      ? await prepareJob(job.payload, job, { signal: controller.signal })
      : null;
    if (runState.waitingAttempt) {
      if (!job.adjustAttempts(1)) throw jobInterruption("Background job claim lost");
      runState.waitingAttempt = false;
    }
    if (process.env.AURRAL_BACKGROUND_WORKER_GROUP && process.connected && process.send) {
      process.send({
        type: "job-started",
        queue: name,
        jobId: job.id,
        payload: payloadSummary(job.payload),
      });
      runState.announced = true;
    }
    return processJob(job.payload, job, { signal: controller.signal, ...runState.prepared });
  }

  async function handleRunJobError(
    job: TypedJob<Payload>,
    error: unknown,
    waitingAttempt: boolean,
  ) {
    const code = asAppError(error)?.code;
    if (code === INTERRUPTED) {
      job.requeue({ refundAttempt: !waitingAttempt });
      return;
    }
    if (code === CANCELLED) {
      job.retry(0, "Cancelled");
      return;
    }
    if (waitingAttempt) job.adjustAttempts(1);
    await withLogContext({ job: `${name}:${job.id}` }, () => handleJobFailure(error, job));
  }

  function finishRunJob(
    job: TypedJob<Payload>,
    heartbeat: ReturnType<typeof setInterval>,
    runState: { waitingAttempt: boolean; announced: boolean; prepared?: PreparedJob | null },
  ) {
    activeJobCount -= 1;
    clearInterval(heartbeat);
    runState.prepared?.release?.();
    activeRuns.delete(job.id);
    if (runState.announced && process.connected && process.send) {
      process.send({ type: "job-finished", queue: name, jobId: job.id });
    }
  }

  async function runJob(job: TypedJob<Payload>) {
    if (filterJob && !filterJob(job)) {
      job.ack();
      return;
    }
    onJobDequeue?.(job.payload, job);
    const controller = new AbortController();
    const isInterruptible = canInterrupt(job.payload);
    activeRuns.set(job.id, { controller, interruptible: isInterruptible });
    if (control.stopRequested && isInterruptible) {
      controller.abort(jobInterruption("Background worker shutting down"));
    }
    const heartbeat = startJobHeartbeat(job, controller);
    const runState: { waitingAttempt: boolean; announced: boolean; prepared?: PreparedJob | null } =
      { waitingAttempt: false, announced: false };
    activeJobCount += 1;
    try {
      const result = await withLogContext({ job: `${name}:${job.id}` }, () =>
        executeJobBody(job, controller, isInterruptible, runState),
      );
      if (!job.ack()) {
        logger.info("jobs", "Job finished after losing its claim", { queue: name, jobId: job.id });
        return;
      }
      onJobSuccess?.(job.payload, job, result);
    } catch (error) {
      await handleRunJobError(job, error, runState.waitingAttempt);
    } finally {
      finishRunJob(job, heartbeat, runState);
    }
  }

  const isStopRequested = () => control.stopRequested;

  function claimValidatedJob() {
    const job = queue.claim();
    if (!job) return { kind: "empty" as const };
    const parsed = v.safeParse(schema, job.payload);
    if (!parsed.success) {
      const reason = v.summarize(parsed.issues);
      logger.error("jobs", "Job payload unreadable", { queue: name, jobId: job.id, reason });
      job.fail(`Aurral can't read this job: ${reason}`);
      return { kind: "invalid" as const };
    }
    if (isStopRequested()) {
      job.requeue({ refundAttempt: true });
      return { kind: "stopped" as const };
    }
    return { kind: "ready" as const, job: job.withPayload(parsed.output) };
  }

  function trackJobRun(job: TypedJob<Payload>, onError: (error: unknown) => void) {
    const run = runJob(job)
      .catch(onError)
      .finally(() => {
        inFlight.delete(run);
        wakeLoop();
      });
    inFlight.add(run);
    return run;
  }

  async function drainInFlight() {
    if (inFlight.size > 0) await Promise.allSettled([...inFlight]);
  }

  async function runLoop() {
    let failed = false;
    const loopState: { failure: { error: unknown } | null } = { failure: null };
    const recordRunFailure = (error: unknown) => {
      loopState.failure ??= { error };
    };
    try {
      while (!isStopRequested() && !loopState.failure) {
        const limit = resolveConcurrency();
        if (inFlight.size >= limit) {
          await waitForSlot();
          continue;
        }
        const claimed = claimValidatedJob();
        if (claimed.kind === "empty") {
          await waitForWork();
          continue;
        }
        if (claimed.kind === "invalid") continue;
        if (claimed.kind === "stopped") break;
        await reloadChangedCaches(name);
        const run = trackJobRun(claimed.job, recordRunFailure);
        if (limit === 1) await run;
      }
      await drainInFlight();
      if (loopState.failure) throw loopState.failure.error;
    } catch (error) {
      failed = true;
      await drainInFlight();
      if (onLoopError) onLoopError(error);
      else console.error(`[${name}] loop error:`, error);
    } finally {
      running = false;
      loopPromise = null;
      control.stopRequested = false;
      if (failed) scheduleRestart(name, start, shouldRestart);
    }
  }

  function start() {
    if (running) return Promise.resolve();
    if (shuttingDown || !ownsQueueHere(name)) return undefined;
    if (onStart && !onStart()) return;
    running = true;
    control.stopRequested = false;
    loopPromise = runLoop();
    return loopPromise;
  }

  function stop() {
    control.stopRequested = true;
    wakeLoop();
    for (const entry of activeRuns.values()) {
      if (entry.interruptible) {
        entry.controller.abort(jobInterruption("Background worker shutting down"));
      }
    }
    return loopPromise ?? Promise.resolve();
  }

  const isRunning = () => running;
  workers.set(name, { stop, isRunning });
  return { start, stop, isRunning };
}

export async function shutdownJobWorkers({ timeoutMs = 30_000 } = {}) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const timer of restartTimers.values()) clearTimeout(timer);
  restartTimers.clear();
  const stops = Promise.allSettled([...workers.values()].map((worker) => worker.stop()));
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    stops,
    new Promise((resolve) => {
      timer = setTimeout(resolve, Math.max(0, timeoutMs));
    }),
  ]);
  clearTimeout(timer);
  const stillRunning = getWorkerStatuses()
    .filter((worker) => worker.running)
    .map((worker) => worker.name);
  if (stillRunning.length) {
    console.warn(`[jobs] Shutdown timed out waiting for workers: ${stillRunning.join(", ")}`);
  }
  for (const handler of shutdownHandlers) {
    try {
      await handler();
    } catch (error) {
      console.error("[jobs] Shutdown handler error:", error);
    }
  }
}
