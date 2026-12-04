/**
 * This oracle owns the SQLite job queue and TTL lock contract in
 * `backend/services/jobs/queue.ts`, checked after every action on a single
 * queue and lock table over a controlled virtual clock. It owns
 * `backend/services/jobs/queue.ts#defineQueue`, `#recoverAbandonedJobs`,
 * `#tryLock`, `#renewLock`, `#releaseLock`, `#isLockHeld`, and `#ownsLock`.
 *
 * ```ts
 * const id = queue.enqueue({ kind: "sync" }, { dedupeKey: "k", priority: 5 })
 * const job = queue.claim("worker-a", now) // → highest priority, earliest runAt, lowest id
 * job.heartbeat()                          // → "held" | "cancelled" | "lost"
 * job.ack()                                // → true only while this claim is live
 * jobs.tryLock("scan", "worker:a", 1000)   // → true only when unheld or expired
 * ```
 *
 * Why can a settled or lapsed handle still overwrite a live job? When a worker
 * refunds an attempt with `requeue({ refundAttempt: true })` or decrements it
 * with `adjustAttempts(-1)` and the same worker reclaims the job, `(id,
 * worker_id, attempts)` collides with the old handle. Likewise, a worker whose
 * lease already passed `lease_until <= now` can still heartbeat or settle if
 * the fence ignores the lease deadline before another worker calls `claim()`.
 *
 * Three moving parts govern the contract: the claim fence (an immutable
 * per-claim identity plus live lease deadline `lease_until > now`), the active
 * dedupe slot (one `'pending'` or `'running'` row per non-null `dedupe_key`),
 * and cooperative cancellation (`cancel_requested` observed on heartbeat and
 * taking precedence over `max_attempts` on retry, requeue, expiry, and
 * abandonment while still allowing a live `ack()` or `fail()`).
 *
 * For every queue and clock time `now`, `claim(workerId, now)` expires that
 * queue's running jobs with `lease_until <= now`, claims only a pending job
 * with `run_at <= now` in `(priority DESC, run_at ASC, id ASC)` order,
 * increments `attempts` by 1, and never gives two active claims on the same
 * job (`docs/architecture/0012-job-queue.md`, `.tests/jobs/queue.test.ts`).
 *
 * For every claimed handle `h` (and any `h.withPayload(...)` view), once `h`
 * has settled, its lease has lapsed (`lease_until <= now`), or another claim
 * has superseded it, every later `ack`, `fail`, `retry`, `requeue`,
 * `adjustAttempts`, or `heartbeat` returns `false` or `"lost"` and leaves the
 * job unchanged (`docs/architecture/0012-job-queue.md`, Decision by Lee
 * (GitHub lklynet), 2026-12-03).
 *
 * For every non-null `dedupeKey`, while a job with that key is `'pending'` or
 * `'running'` (including an expired running row not yet transitioned),
 * `enqueue` with the same key returns that job's ID; once terminal (`'done'`,
 * `'failed'`, `'cancelled'`), a new `enqueue` creates a new job
 * (`docs/architecture/0012-job-queue.md`, `.tests/jobs/queue.test.ts`).
 *
 * For every pending job, `cancel(id)` immediately sets `'cancelled'`; for
 * every running job, `cancel(id)` sets `cancel_requested = 1`, causes the next
 * live `heartbeat()` to return `"cancelled"`, allows live `ack()` or `fail()`
 * to settle `'done'` or `'failed'`, and causes `retry()`, `requeue()`, lease
 * expiry, or `recoverAbandonedJobs()` to settle `'cancelled'` ahead of
 * `max_attempts`. Uncancelled expired or abandoned jobs settle `'failed'` when
 * `attempts >= max_attempts` and `'pending'` otherwise (Decision by Lee
 * (GitHub lklynet), 2026-12-03).
 *
 * After every step, `list()` returns active jobs ordered by `id` with parsed
 * payloads, `readyCount(now)` counts due pending jobs, `hasClaimableJobs(now)`
 * reports whether any pending job is due or any running lease has lapsed,
 * `nextDueAt(now)` returns the earliest future pending `run_at` (`> now`) or
 * any running `lease_until`, and positive-TTL locks enforce exclusive
 * ownership, live-owner renewal, and owner-matched release until
 * `expires_at <= now` (`.tests/jobs/queue.test.ts`, Decision by Lee
 * (GitHub lklynet), 2026-12-03).
 *
 * The model is a pure step function over an in-memory map of jobs, handles,
 * locks, and a virtual clock. The driver runs each sequence against real
 * SQLite with fake `Date` timers and compares every return value and post-step
 * snapshot at each checkpoint.
 *
 * Limits: `maxAttempts <= 0`, non-positive lock TTLs (`ttlMs <= 0`), `mergeInto`,
 * `pruneFinishedJobs`, `withLock`, and multi-process IPC wakes are outside
 * this oracle's domain.
 */

import fc from "fast-check";
import { vi } from "vitest";
import { differs, oracleProperty, pass, violation, type Observation } from "@tanstack/oracles";
import { db } from "../../backend/config/db-sqlite.ts";
import {
  defineQueue,
  isLockHeld,
  ownsLock,
  recoverAbandonedJobs,
  releaseLock,
  renewLock,
  tryLock,
  type ClaimedJob,
  type JobState,
  type JsonObject,
} from "../../backend/services/jobs/queue.ts";

const T0 = 1_700_000_000_000;
const LEASE_MS = 10_000;
const QUEUE_NAME = "oracle-job-queue";
const WORKERS = ["worker:a", "worker:b"] as const;
const LOCK_OWNERS = ["worker:a", "worker:b", "other:c"] as const;
const LOCK_NAMES = ["scan", "sync"] as const;
const DEDUPE_KEYS = [null, "k1", "k2"] as const;
const PAYLOAD_KINDS = ["work", "", null] as const;

type QueueAction =
  | { kind: "advance"; ms: number }
  | {
      kind: "enqueue";
      payloadKind: string | null;
      priority: number;
      delayMs: number;
      maxAttempts: number;
      dedupeKey: string | null;
    }
  | { kind: "claim"; worker: string }
  | { kind: "ack"; handleIndex: number; viaWithPayload: boolean }
  | { kind: "fail"; handleIndex: number; error: string }
  | { kind: "retry"; handleIndex: number; delayMs: number; error: string }
  | { kind: "requeue"; handleIndex: number; refundAttempt: boolean | null }
  | { kind: "adjustAttempts"; handleIndex: number; delta: number }
  | { kind: "heartbeat"; handleIndex: number; viaWithPayload: boolean }
  | { kind: "cancel"; jobIndex: number }
  | { kind: "recoverAbandoned"; group: string | null }
  | { kind: "tryLock"; lock: string; owner: string; ttlMs: number }
  | { kind: "renewLock"; lock: string; owner: string; ttlMs: number }
  | { kind: "releaseLock"; lock: string; owner: string };

type QueueHistory = ReadonlyArray<QueueAction>;

interface ModelJob {
  id: number;
  kind: string;
  payload: JsonObject;
  priority: number;
  createdAt: number;
  runAt: number;
  finishedAt: number | null;
  maxAttempts: number;
  attempts: number;
  dedupeKey: string | null;
  state: JobState;
  cancelRequested: boolean;
  lastError: string | null;
  workerId: string | null;
  leaseUntil: number | null;
  claimGen: number;
}

interface ModelHandle {
  jobId: number;
  workerId: string;
  claimGen: number;
  attempts: number;
}

interface ModelLock {
  owner: string;
  expiresAt: number;
}

interface ActiveRowSummary {
  id: number;
  kind: string;
  payload: JsonObject | null;
  state: JobState;
  attempts: number;
  cancelRequested: boolean;
}

interface LockSummary {
  lock: string;
  held: boolean;
  owners: Record<string, boolean>;
}

interface TargetJobSummary {
  kind: string;
  state: JobState;
  attempts: number;
  cancelRequested: boolean;
  finishedAt: number | null;
  lastError: string | null;
}

interface StepExpectation {
  actionKind: QueueAction["kind"];
  result: unknown;
  handleAttempts: number | null;
  targetJob: TargetJobSummary | null;
  activeList: Array<ActiveRowSummary>;
  readyCount: number;
  hasClaimableJobs: boolean;
  nextDueAt: number | null;
  locks: Array<LockSummary>;
}

interface ModelOutcome {
  steps: Array<StepExpectation>;
  reached: Set<string>;
}

function isHandleLive(job: ModelJob, handle: ModelHandle, now: number): boolean {
  return (
    job.state === "running" &&
    job.workerId === handle.workerId &&
    job.claimGen === handle.claimGen &&
    job.leaseUntil !== null &&
    job.leaseUntil > now
  );
}

function snapshotLocks(locks: Map<string, ModelLock>, now: number): Array<LockSummary> {
  return LOCK_NAMES.map((lock) => {
    const entry = locks.get(lock);
    const held = Boolean(entry && entry.expiresAt > now);
    const owners: Record<string, boolean> = {};
    for (const owner of LOCK_OWNERS) {
      owners[owner] = Boolean(entry && entry.owner === owner && entry.expiresAt > now);
    }
    return { lock, held, owners };
  });
}

function snapshotQueries(jobs: Map<number, ModelJob>, now: number) {
  const activeList: Array<ActiveRowSummary> = [];
  let readyCount = 0;
  let hasClaimableJobs = false;
  let nextDueAt: number | null = null;
  const all = [...jobs.values()].sort((a, b) => a.id - b.id);
  for (const job of all) {
    if (job.state === "pending" || job.state === "running") {
      activeList.push({
        id: job.id,
        kind: job.kind,
        payload: job.payload,
        state: job.state,
        attempts: job.attempts,
        cancelRequested: job.cancelRequested,
      });
    }
    if (job.state === "pending" && job.runAt <= now) {
      readyCount += 1;
      hasClaimableJobs = true;
    }
    if (job.state === "running" && job.leaseUntil !== null && job.leaseUntil <= now) {
      hasClaimableJobs = true;
    }
    if (job.state === "pending" && job.runAt > now) {
      nextDueAt = nextDueAt === null ? job.runAt : Math.min(nextDueAt, job.runAt);
    }
    if (job.state === "running" && job.leaseUntil !== null) {
      nextDueAt = nextDueAt === null ? job.leaseUntil : Math.min(nextDueAt, job.leaseUntil);
    }
  }
  return { activeList, readyCount, hasClaimableJobs, nextDueAt };
}

function buildPayload(payloadKind: string | null): JsonObject {
  return payloadKind === null ? { tag: "plain" } : { kind: payloadKind, tag: "typed" };
}

function runModel(history: QueueHistory): ModelOutcome {
  let now = T0;
  let nextJobId = 1;
  const jobs = new Map<number, ModelJob>();
  const handles: Array<ModelHandle> = [];
  const locks = new Map<string, ModelLock>();
  const steps: Array<StepExpectation> = [];
  const reached = new Set<string>();

  for (const action of history) {
    let result: unknown = null;
    let targetJobId: number | null = null;
    let handleAttempts: number | null = null;

    switch (action.kind) {
      case "advance": {
        now += action.ms;
        result = now;
        break;
      }
      case "enqueue": {
        const existing =
          action.dedupeKey !== null
            ? [...jobs.values()].find(
                (j) =>
                  j.dedupeKey === action.dedupeKey &&
                  (j.state === "pending" || j.state === "running"),
              )
            : undefined;
        if (existing) {
          reached.add("dedupe-hit");
          if (
            existing.state === "running" &&
            existing.leaseUntil !== null &&
            existing.leaseUntil <= now
          ) {
            reached.add("dedupe-hit-expired-running");
          }
          result = existing.id;
          targetJobId = existing.id;
        } else {
          const hadTerminalSameKey =
            action.dedupeKey !== null &&
            [...jobs.values()].some(
              (j) =>
                j.dedupeKey === action.dedupeKey && j.state !== "pending" && j.state !== "running",
            );
          if (hadTerminalSameKey) reached.add("dedupe-reused-after-terminal");
          const id = nextJobId++;
          const payload = buildPayload(action.payloadKind);
          const resolvedKind =
            typeof action.payloadKind === "string" && action.payloadKind
              ? action.payloadKind
              : QUEUE_NAME;
          jobs.set(id, {
            id,
            kind: resolvedKind,
            payload,
            priority: action.priority,
            createdAt: now,
            runAt: now + Math.max(0, action.delayMs),
            finishedAt: null,
            maxAttempts: action.maxAttempts,
            attempts: 0,
            dedupeKey: action.dedupeKey,
            state: "pending",
            cancelRequested: false,
            lastError: null,
            workerId: null,
            leaseUntil: null,
            claimGen: 0,
          });
          result = id;
          targetJobId = id;
        }
        break;
      }
      case "claim": {
        for (const job of jobs.values()) {
          if (job.state === "running" && job.leaseUntil !== null && job.leaseUntil <= now) {
            if (job.cancelRequested) {
              job.state = "cancelled";
              job.finishedAt = now;
              reached.add("expired-cancelled");
            } else if (job.attempts >= job.maxAttempts) {
              job.state = "failed";
              job.finishedAt = now;
              reached.add("expired-failed");
            } else {
              job.state = "pending";
              job.finishedAt = null;
              reached.add("expired-requeued");
            }
            job.lastError = "The worker stopped renewing its claim";
            job.workerId = null;
            job.leaseUntil = null;
          }
        }
        const due = [...jobs.values()]
          .filter((j) => j.state === "pending" && j.runAt <= now)
          .sort((a, b) => b.priority - a.priority || a.runAt - b.runAt || a.id - b.id);
        if (due.length >= 2) reached.add("claim-competing-order");
        const picked = due[0];
        if (picked) {
          picked.state = "running";
          picked.workerId = action.worker;
          picked.leaseUntil = now + LEASE_MS;
          picked.attempts += 1;
          picked.claimGen += 1;
          handles.push({
            jobId: picked.id,
            workerId: action.worker,
            claimGen: picked.claimGen,
            attempts: picked.attempts,
          });
          result = {
            jobId: picked.id,
            queue: QUEUE_NAME,
            kind: picked.kind,
            payload: picked.payload,
            attempts: picked.attempts,
            maxAttempts: picked.maxAttempts,
            createdAt: picked.createdAt,
            runAt: picked.runAt,
          };
          targetJobId = picked.id;
          reached.add("claim-success");
        } else {
          result = null;
          reached.add("claim-empty");
        }
        break;
      }
      case "ack": {
        if (handles.length === 0) {
          result = "no-handle";
        } else {
          const handle = handles[action.handleIndex % handles.length]!;
          const job = jobs.get(handle.jobId)!;
          targetJobId = job.id;
          handleAttempts = handle.attempts;
          if (isHandleLive(job, handle, now)) {
            if (job.cancelRequested) reached.add("ack-after-cancel");
            if (action.viaWithPayload) reached.add("with-payload-mutator");
            job.state = "done";
            job.finishedAt = now;
            job.leaseUntil = null;
            result = true;
          } else {
            if (
              job.state === "running" &&
              job.workerId === handle.workerId &&
              job.claimGen === handle.claimGen &&
              job.leaseUntil !== null &&
              job.leaseUntil <= now
            ) {
              reached.add("stale-expired-before-claim");
            } else if (
              job.state === "running" &&
              job.workerId === handle.workerId &&
              job.claimGen !== handle.claimGen
            ) {
              reached.add("stale-same-worker-reclaim");
            }
            result = false;
          }
        }
        break;
      }
      case "fail": {
        if (handles.length === 0) {
          result = "no-handle";
        } else {
          const handle = handles[action.handleIndex % handles.length]!;
          const job = jobs.get(handle.jobId)!;
          targetJobId = job.id;
          handleAttempts = handle.attempts;
          if (isHandleLive(job, handle, now)) {
            if (job.cancelRequested) reached.add("fail-after-cancel");
            job.state = "failed";
            job.finishedAt = now;
            job.leaseUntil = null;
            job.lastError = action.error.slice(0, 2000);
            result = true;
            reached.add("fail-live");
          } else {
            result = false;
            reached.add("fail-stale");
          }
        }
        break;
      }
      case "retry": {
        if (handles.length === 0) {
          result = "no-handle";
        } else {
          const handle = handles[action.handleIndex % handles.length]!;
          const job = jobs.get(handle.jobId)!;
          targetJobId = job.id;
          handleAttempts = handle.attempts;
          if (isHandleLive(job, handle, now)) {
            if (job.cancelRequested) {
              job.state = "cancelled";
              job.finishedAt = now;
              reached.add("retry-cancelled");
            } else {
              job.state = "pending";
              job.finishedAt = null;
              reached.add("retry-live");
            }
            job.workerId = null;
            job.leaseUntil = null;
            job.runAt = now + Math.max(0, action.delayMs);
            job.lastError = action.error.slice(0, 2000);
            result = true;
          } else {
            result = false;
            reached.add("retry-stale");
          }
        }
        break;
      }
      case "requeue": {
        if (handles.length === 0) {
          result = "no-handle";
        } else {
          const handle = handles[action.handleIndex % handles.length]!;
          const job = jobs.get(handle.jobId)!;
          targetJobId = job.id;
          handleAttempts = handle.attempts;
          if (isHandleLive(job, handle, now)) {
            if (job.cancelRequested) {
              job.state = "cancelled";
              job.finishedAt = now;
              reached.add("requeue-cancelled");
            } else {
              job.state = "pending";
              job.finishedAt = null;
            }
            job.workerId = null;
            job.leaseUntil = null;
            job.runAt = now + 1000;
            const refund = action.refundAttempt ?? true;
            job.attempts = Math.max(0, job.attempts - (refund ? 1 : 0));
            result = true;
          } else {
            result = false;
          }
        }
        break;
      }
      case "adjustAttempts": {
        if (handles.length === 0) {
          result = "no-handle";
        } else {
          const handle = handles[action.handleIndex % handles.length]!;
          const job = jobs.get(handle.jobId)!;
          targetJobId = job.id;
          if (isHandleLive(job, handle, now)) {
            job.attempts = Math.max(0, job.attempts + action.delta);
            handle.attempts = Math.max(0, handle.attempts + action.delta);
            result = true;
          } else {
            result = false;
          }
          handleAttempts = handle.attempts;
        }
        break;
      }
      case "heartbeat": {
        if (handles.length === 0) {
          result = "no-handle";
        } else {
          const handle = handles[action.handleIndex % handles.length]!;
          const job = jobs.get(handle.jobId)!;
          targetJobId = job.id;
          handleAttempts = handle.attempts;
          if (isHandleLive(job, handle, now)) {
            if (action.viaWithPayload) reached.add("with-payload-mutator");
            job.leaseUntil = now + LEASE_MS;
            result = job.cancelRequested ? "cancelled" : "held";
            if (job.cancelRequested) reached.add("heartbeat-cancelled");
          } else {
            if (
              job.state === "running" &&
              job.workerId === handle.workerId &&
              job.claimGen === handle.claimGen &&
              job.leaseUntil !== null &&
              job.leaseUntil <= now
            ) {
              reached.add("stale-expired-before-claim");
            }
            result = "lost";
          }
        }
        break;
      }
      case "cancel": {
        if (jobs.size === 0) {
          result = "no-job";
        } else {
          const id = (action.jobIndex % jobs.size) + 1;
          const job = jobs.get(id)!;
          targetJobId = id;
          if (job.state === "pending") {
            job.state = "cancelled";
            job.finishedAt = now;
            job.cancelRequested = true;
            result = true;
            reached.add("cancel-pending");
          } else if (job.state === "running") {
            job.cancelRequested = true;
            result = true;
            reached.add("cancel-running");
          } else {
            result = false;
          }
        }
        break;
      }
      case "recoverAbandoned": {
        let count = 0;
        for (const job of jobs.values()) {
          if (job.state === "running" && (action.group === null || action.group === "worker")) {
            count += 1;
            if (job.cancelRequested) {
              job.state = "cancelled";
              job.finishedAt = now;
              reached.add("abandoned-cancelled");
            } else if (job.attempts >= job.maxAttempts) {
              job.state = "failed";
              job.finishedAt = now;
              reached.add("abandoned-failed");
            } else {
              job.state = "pending";
              job.finishedAt = null;
              reached.add("abandoned-requeued");
            }
            job.lastError = "Worker exited";
            job.workerId = null;
            job.leaseUntil = null;
          }
        }
        if (action.group === null) {
          locks.clear();
        } else {
          for (const [name, entry] of locks) {
            if (entry.owner.startsWith(`${action.group}:`)) locks.delete(name);
          }
        }
        result = count;
        break;
      }
      case "tryLock": {
        const entry = locks.get(action.lock);
        if (!entry || entry.expiresAt <= now) {
          if (entry && entry.expiresAt <= now) reached.add("lock-taken-after-expiry");
          locks.set(action.lock, { owner: action.owner, expiresAt: now + action.ttlMs });
          result = true;
        } else {
          reached.add("lock-contended");
          result = false;
        }
        break;
      }
      case "renewLock": {
        const entry = locks.get(action.lock);
        if (entry && entry.owner === action.owner && entry.expiresAt > now) {
          entry.expiresAt = now + action.ttlMs;
          result = true;
          reached.add("lock-renewed");
        } else {
          result = false;
        }
        break;
      }
      case "releaseLock": {
        const entry = locks.get(action.lock);
        if (entry && entry.owner === action.owner) {
          locks.delete(action.lock);
          reached.add("lock-released");
        }
        result = true;
        break;
      }
    }

    const target = targetJobId === null ? null : (jobs.get(targetJobId) ?? null);
    const queries = snapshotQueries(jobs, now);
    steps.push({
      actionKind: action.kind,
      result,
      handleAttempts,
      targetJob: target
        ? {
            kind: target.kind,
            state: target.state,
            attempts: target.attempts,
            cancelRequested: target.cancelRequested,
            finishedAt: target.finishedAt,
            lastError: target.lastError,
          }
        : null,
      ...queries,
      locks: snapshotLocks(locks, now),
    });
  }

  return { steps, reached };
}

const queue = defineQueue<JsonObject>({
  name: QUEUE_NAME,
  group: "worker",
  leaseMs: LEASE_MS,
  maxAttempts: 3,
  retryDelayMs: 1000,
  backoff: "exponential",
  timeoutMs: LEASE_MS,
  skipInTest: true,
  start: async () => undefined,
});

async function runDriver(
  history: QueueHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  db.exec("DELETE FROM jobs; DELETE FROM job_locks; DELETE FROM job_schedules;");
  let now = T0;
  vi.useFakeTimers({ toFake: ["Date"], now });
  const realIdToLogical = new Map<number, number>();
  const logicalToRealId = new Map<number, number>();
  let nextLogicalId = 1;
  const handles: Array<{ handle: ClaimedJob; logicalJobId: number }> = [];

  const registerId = (realId: number) => {
    const existing = realIdToLogical.get(realId);
    if (existing !== undefined) return existing;
    const logical = nextLogicalId++;
    realIdToLogical.set(realId, logical);
    logicalToRealId.set(logical, realId);
    return logical;
  };

  try {
    const observedSteps: Array<StepExpectation> = [];
    for (const action of history) {
      let result: unknown = null;
      let targetRealId: number | null = null;
      let handleAttempts: number | null = null;

      switch (action.kind) {
        case "advance": {
          now += action.ms;
          vi.setSystemTime(now);
          result = now;
          break;
        }
        case "enqueue": {
          const realId = queue.enqueue(buildPayload(action.payloadKind), {
            priority: action.priority,
            delayMs: action.delayMs,
            maxAttempts: action.maxAttempts,
            ...(action.dedupeKey !== null && { dedupeKey: action.dedupeKey }),
          });
          const logical = registerId(realId);
          result = logical;
          targetRealId = realId;
          break;
        }
        case "claim": {
          const claimed = queue.claim(action.worker);
          if (claimed) {
            const logical = registerId(claimed.id);
            handles.push({ handle: claimed, logicalJobId: logical });
            result = {
              jobId: logical,
              queue: claimed.queue,
              kind: claimed.kind,
              payload: claimed.payload,
              attempts: claimed.attempts,
              maxAttempts: claimed.maxAttempts,
              createdAt: claimed.createdAt,
              runAt: claimed.runAt,
            };
            targetRealId = claimed.id;
          } else {
            result = null;
          }
          break;
        }
        case "ack": {
          if (handles.length === 0) {
            result = "no-handle";
          } else {
            const entry = handles[action.handleIndex % handles.length]!;
            const h = action.viaWithPayload
              ? entry.handle.withPayload({ kind: "wrapped" })
              : entry.handle;
            targetRealId = entry.handle.id;
            result = h.ack();
            handleAttempts = entry.handle.attempts;
          }
          break;
        }
        case "fail": {
          if (handles.length === 0) {
            result = "no-handle";
          } else {
            const entry = handles[action.handleIndex % handles.length]!;
            targetRealId = entry.handle.id;
            result = entry.handle.fail(action.error);
            handleAttempts = entry.handle.attempts;
          }
          break;
        }
        case "retry": {
          if (handles.length === 0) {
            result = "no-handle";
          } else {
            const entry = handles[action.handleIndex % handles.length]!;
            targetRealId = entry.handle.id;
            result = entry.handle.retry(action.delayMs, action.error);
            handleAttempts = entry.handle.attempts;
          }
          break;
        }
        case "requeue": {
          if (handles.length === 0) {
            result = "no-handle";
          } else {
            const entry = handles[action.handleIndex % handles.length]!;
            targetRealId = entry.handle.id;
            result =
              action.refundAttempt === null
                ? entry.handle.requeue()
                : entry.handle.requeue({ refundAttempt: action.refundAttempt });
            handleAttempts = entry.handle.attempts;
          }
          break;
        }
        case "adjustAttempts": {
          if (handles.length === 0) {
            result = "no-handle";
          } else {
            const entry = handles[action.handleIndex % handles.length]!;
            targetRealId = entry.handle.id;
            result = entry.handle.adjustAttempts(action.delta);
            handleAttempts = entry.handle.attempts;
          }
          break;
        }
        case "heartbeat": {
          if (handles.length === 0) {
            result = "no-handle";
          } else {
            const entry = handles[action.handleIndex % handles.length]!;
            const h = action.viaWithPayload
              ? entry.handle.withPayload({ kind: "wrapped" })
              : entry.handle;
            targetRealId = entry.handle.id;
            result = h.heartbeat();
            handleAttempts = entry.handle.attempts;
          }
          break;
        }
        case "cancel": {
          if (logicalToRealId.size === 0) {
            result = "no-job";
          } else {
            const logical = (action.jobIndex % logicalToRealId.size) + 1;
            const realId = logicalToRealId.get(logical)!;
            targetRealId = realId;
            result = queue.cancel(realId);
          }
          break;
        }
        case "recoverAbandoned": {
          result = await recoverAbandonedJobs("Worker exited", action.group);
          break;
        }
        case "tryLock": {
          result = tryLock(action.lock, action.owner, action.ttlMs);
          break;
        }
        case "renewLock": {
          result = renewLock(action.lock, action.owner, action.ttlMs);
          break;
        }
        case "releaseLock": {
          releaseLock(action.lock, action.owner);
          result = true;
          break;
        }
      }

      const row = targetRealId === null ? null : queue.getJob(targetRealId);
      const activeList: Array<ActiveRowSummary> = queue.list().map((item) => ({
        id: registerId(item.id),
        kind: item.kind,
        payload: item.payload,
        state: item.state,
        attempts: item.attempts,
        cancelRequested: item.cancel_requested === 1,
      }));
      const locks: Array<LockSummary> = LOCK_NAMES.map((lock) => {
        const owners: Record<string, boolean> = {};
        for (const owner of LOCK_OWNERS) {
          owners[owner] = ownsLock(lock, owner);
        }
        return { lock, held: isLockHeld(lock), owners };
      });

      observedSteps.push({
        actionKind: action.kind,
        result,
        handleAttempts,
        targetJob: row
          ? {
              kind: row.kind,
              state: row.state,
              attempts: row.attempts,
              cancelRequested: row.cancel_requested === 1,
              finishedAt: row.finished_at,
              lastError: row.last_error,
            }
          : null,
        activeList,
        readyCount: queue.readyCount(),
        hasClaimableJobs: queue.hasClaimableJobs(),
        nextDueAt: queue.nextDueAt(),
        locks,
      });
    }
    observe("steps", observedSteps);
  } catch (error) {
    observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  } finally {
    vi.useRealTimers();
  }
}

const actionArbitrary: fc.Arbitrary<QueueAction> = fc.oneof(
  fc.record({ kind: fc.constant("advance" as const), ms: fc.integer({ min: 0, max: 15_000 }) }),
  fc.record({
    kind: fc.constant("enqueue" as const),
    payloadKind: fc.constantFrom(...PAYLOAD_KINDS),
    priority: fc.integer({ min: -2, max: 5 }),
    delayMs: fc.integer({ min: -500, max: 10_000 }),
    maxAttempts: fc.integer({ min: 1, max: 4 }),
    dedupeKey: fc.constantFrom(...DEDUPE_KEYS),
  }),
  fc.record({ kind: fc.constant("claim" as const), worker: fc.constantFrom(...WORKERS) }),
  fc.record({
    kind: fc.constant("ack" as const),
    handleIndex: fc.integer({ min: 0, max: 7 }),
    viaWithPayload: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("fail" as const),
    handleIndex: fc.integer({ min: 0, max: 7 }),
    error: fc.constantFrom("failed", "timeout"),
  }),
  fc.record({
    kind: fc.constant("retry" as const),
    handleIndex: fc.integer({ min: 0, max: 7 }),
    delayMs: fc.integer({ min: -500, max: 5_000 }),
    error: fc.constantFrom("retry", "busy"),
  }),
  fc.record({
    kind: fc.constant("requeue" as const),
    handleIndex: fc.integer({ min: 0, max: 7 }),
    refundAttempt: fc.constantFrom(true, false, null),
  }),
  fc.record({
    kind: fc.constant("adjustAttempts" as const),
    handleIndex: fc.integer({ min: 0, max: 7 }),
    delta: fc.integer({ min: -2, max: 2 }),
  }),
  fc.record({
    kind: fc.constant("heartbeat" as const),
    handleIndex: fc.integer({ min: 0, max: 7 }),
    viaWithPayload: fc.boolean(),
  }),
  fc.record({ kind: fc.constant("cancel" as const), jobIndex: fc.integer({ min: 0, max: 7 }) }),
  fc.record({
    kind: fc.constant("recoverAbandoned" as const),
    group: fc.constantFrom(null, "worker", "other"),
  }),
  fc.record({
    kind: fc.constant("tryLock" as const),
    lock: fc.constantFrom(...LOCK_NAMES),
    owner: fc.constantFrom(...LOCK_OWNERS),
    ttlMs: fc.integer({ min: 1, max: 12_000 }),
  }),
  fc.record({
    kind: fc.constant("renewLock" as const),
    lock: fc.constantFrom(...LOCK_NAMES),
    owner: fc.constantFrom(...LOCK_OWNERS),
    ttlMs: fc.integer({ min: 1, max: 12_000 }),
  }),
  fc.record({
    kind: fc.constant("releaseLock" as const),
    lock: fc.constantFrom(...LOCK_NAMES),
    owner: fc.constantFrom(...LOCK_OWNERS),
  }),
);

const historyArbitrary: fc.Arbitrary<QueueHistory> = fc.array(actionArbitrary, {
  minLength: 1,
  maxLength: 26,
});

function readError(observations: ReadonlyArray<Observation>): string | null {
  const entry = observations.find((o) => o.checkpoint === "error");
  return typeof entry?.value === "string" ? entry.value : null;
}

function readSteps(observations: ReadonlyArray<Observation>): Array<StepExpectation> {
  const entry = observations.find((o) => o.checkpoint === "steps");
  return Array.isArray(entry?.value) ? (entry.value as Array<StepExpectation>) : [];
}

oracleProperty({
  id: "queue-claim-order",
  owns: ["backend/services/jobs/queue.ts#defineQueue"],
  law: {
    statement:
      "For every queue and clock time now, claim(workerId, now) expires running jobs with lease_until <= now, claims only a pending job with run_at <= now in (priority DESC, run_at ASC, id ASC) order, increments attempts by 1, and never gives two active claims on the same job.",
    authority: "docs/architecture/0012-job-queue.md, .tests/jobs/queue.test.ts",
    limits: "Single queue; maxAttempts >= 1; mergeInto not modeled.",
  },
  histories: {
    arbitrary: historyArbitrary,
    runs: 60,
    fixedSeeds: [20261203],
    states: ["claim-competing-order", "claim-success", "claim-empty"],
    measured: ["expired-requeued"],
    constructed: [
      {
        name: "priority-and-due-order",
        enters: ["claim-competing-order", "claim-success", "claim-empty"],
        build: (): QueueHistory => [
          {
            kind: "enqueue",
            payloadKind: null,
            priority: 0,
            delayMs: -200,
            maxAttempts: 3,
            dedupeKey: null,
          },
          {
            kind: "enqueue",
            payloadKind: "work",
            priority: 5,
            delayMs: 0,
            maxAttempts: 3,
            dedupeKey: null,
          },
          {
            kind: "enqueue",
            payloadKind: "",
            priority: 5,
            delayMs: 5000,
            maxAttempts: 3,
            dedupeKey: null,
          },
          { kind: "claim", worker: "worker:a" },
          { kind: "claim", worker: "worker:b" },
          { kind: "claim", worker: "worker:a" },
        ],
      },
    ],
  },
  model: (history) => runModel(history),
  reached: (_history, _trace, expected) =>
    [...expected.reached].filter((s) =>
      ["claim-competing-order", "claim-success", "claim-empty", "expired-requeued"].includes(s),
    ),
  driver: runDriver,
  check: (_history, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "claim-order");
    const actual = readSteps(observations).filter((s) => s.actionKind === "claim");
    const owed = expected.steps.filter((s) => s.actionKind === "claim");
    return (
      differs(
        "steps",
        "claim-order",
        actual.map((s) => s.result),
        owed.map((s) => s.result),
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "wrong-claim-order-rejected",
      law: "claim-order",
      history: { constructed: "priority-and-due-order" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "steps" || !Array.isArray(obs.value)) return obs;
          const copy = (obs.value as Array<StepExpectation>).map((step) =>
            step.actionKind === "claim" ? { ...step, result: null } : step,
          );
          return { ...obs, value: copy };
        }),
    },
  ],
});

oracleProperty({
  id: "queue-fenced-handles",
  owns: ["backend/services/jobs/queue.ts#defineQueue"],
  law: {
    statement:
      "For every claimed handle h (and any h.withPayload view), once h has settled, its lease has lapsed (lease_until <= now), or another claim has superseded it, every later ack, fail, retry, requeue, adjustAttempts, or heartbeat returns false or 'lost' and leaves the job unchanged.",
    authority:
      "docs/architecture/0012-job-queue.md; Decision by Lee (GitHub lklynet), 2026-12-03: fence on immutable claim generation and lease_until > now",
    limits: "Single queue; maxAttempts >= 1.",
  },
  histories: {
    arbitrary: historyArbitrary,
    runs: 60,
    fixedSeeds: [20261203],
    states: [
      "stale-same-worker-reclaim",
      "stale-expired-before-claim",
      "with-payload-mutator",
      "fail-live",
      "fail-stale",
      "retry-live",
      "retry-stale",
    ],
    constructed: [
      {
        name: "stale-after-requeue-refund",
        enters: ["stale-same-worker-reclaim"],
        build: (): QueueHistory => [
          {
            kind: "enqueue",
            payloadKind: "work",
            priority: 0,
            delayMs: 0,
            maxAttempts: 3,
            dedupeKey: null,
          },
          { kind: "claim", worker: "worker:a" },
          { kind: "requeue", handleIndex: 0, refundAttempt: null },
          { kind: "advance", ms: 2000 },
          { kind: "claim", worker: "worker:a" },
          { kind: "ack", handleIndex: 0, viaWithPayload: false },
          { kind: "ack", handleIndex: 1, viaWithPayload: false },
        ],
      },
      {
        name: "stale-after-adjust-attempts",
        enters: ["stale-same-worker-reclaim"],
        build: (): QueueHistory => [
          {
            kind: "enqueue",
            payloadKind: "work",
            priority: 0,
            delayMs: 0,
            maxAttempts: 3,
            dedupeKey: null,
          },
          { kind: "claim", worker: "worker:a" },
          { kind: "advance", ms: LEASE_MS },
          { kind: "claim", worker: "worker:a" },
          { kind: "adjustAttempts", handleIndex: 1, delta: -1 },
          { kind: "ack", handleIndex: 0, viaWithPayload: false },
          { kind: "ack", handleIndex: 1, viaWithPayload: false },
        ],
      },
      {
        name: "stale-at-exact-lease-expiry",
        enters: ["stale-expired-before-claim", "fail-stale", "retry-stale"],
        build: (): QueueHistory => [
          {
            kind: "enqueue",
            payloadKind: "work",
            priority: 0,
            delayMs: 0,
            maxAttempts: 3,
            dedupeKey: null,
          },
          { kind: "claim", worker: "worker:a" },
          { kind: "advance", ms: LEASE_MS },
          { kind: "heartbeat", handleIndex: 0, viaWithPayload: false },
          { kind: "ack", handleIndex: 0, viaWithPayload: false },
          { kind: "fail", handleIndex: 0, error: "failed" },
          { kind: "retry", handleIndex: 0, delayMs: 0, error: "retry" },
          { kind: "requeue", handleIndex: 0, refundAttempt: true },
          { kind: "adjustAttempts", handleIndex: 0, delta: -1 },
        ],
      },
      {
        name: "live-retry-and-fail",
        enters: ["retry-live", "fail-live"],
        build: (): QueueHistory => [
          {
            kind: "enqueue",
            payloadKind: "work",
            priority: 0,
            delayMs: 0,
            maxAttempts: 3,
            dedupeKey: null,
          },
          { kind: "claim", worker: "worker:a" },
          { kind: "retry", handleIndex: 0, delayMs: 500, error: "busy" },
          { kind: "advance", ms: 500 },
          { kind: "claim", worker: "worker:b" },
          { kind: "requeue", handleIndex: 1, refundAttempt: false },
          { kind: "advance", ms: 1000 },
          { kind: "claim", worker: "worker:a" },
          { kind: "fail", handleIndex: 2, error: "timeout" },
        ],
      },
      {
        name: "with-payload-shares-fence",
        enters: ["with-payload-mutator"],
        build: (): QueueHistory => [
          {
            kind: "enqueue",
            payloadKind: "work",
            priority: 0,
            delayMs: 0,
            maxAttempts: 3,
            dedupeKey: null,
          },
          { kind: "claim", worker: "worker:a" },
          { kind: "heartbeat", handleIndex: 0, viaWithPayload: true },
          { kind: "ack", handleIndex: 0, viaWithPayload: true },
          { kind: "ack", handleIndex: 0, viaWithPayload: false },
        ],
      },
    ],
  },
  model: (history) => runModel(history),
  reached: (_history, _trace, expected) =>
    [...expected.reached].filter((s) =>
      [
        "stale-same-worker-reclaim",
        "stale-expired-before-claim",
        "with-payload-mutator",
        "fail-live",
        "fail-stale",
        "retry-live",
        "retry-stale",
      ].includes(s),
    ),
  driver: runDriver,
  check: (_history, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "fenced-handles");
    const mutators = new Set(["ack", "fail", "retry", "requeue", "adjustAttempts", "heartbeat"]);
    const actual = readSteps(observations)
      .filter((s) => mutators.has(s.actionKind))
      .map((s) => ({
        kind: s.actionKind,
        result: s.result,
        handleAttempts: s.handleAttempts,
        job: s.targetJob,
      }));
    const owed = expected.steps
      .filter((s) => mutators.has(s.actionKind))
      .map((s) => ({
        kind: s.actionKind,
        result: s.result,
        handleAttempts: s.handleAttempts,
        job: s.targetJob,
      }));
    return differs("steps", "fenced-handles", actual, owed) ?? pass;
  },
  calibrations: [
    {
      name: "broken-fence-rejected",
      law: "fenced-handles",
      history: { constructed: "with-payload-shares-fence" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "steps" || !Array.isArray(obs.value)) return obs;
          const copy = (obs.value as Array<StepExpectation>).map((step) =>
            step.actionKind === "ack" ? { ...step, result: !step.result } : step,
          );
          return { ...obs, value: copy };
        }),
    },
  ],
});

oracleProperty({
  id: "queue-dedupe",
  owns: ["backend/services/jobs/queue.ts#defineQueue"],
  law: {
    statement:
      "For every queue and non-null dedupeKey, while a job with that key is pending or running (even if its lease lapsed before transitioning), enqueue with the same key returns that job's ID; once terminal, a new enqueue creates a new job.",
    authority: "docs/architecture/0012-job-queue.md, .tests/jobs/queue.test.ts",
    limits: "Single queue; mergeInto not modeled.",
  },
  histories: {
    arbitrary: historyArbitrary,
    runs: 60,
    fixedSeeds: [20261203],
    states: ["dedupe-hit", "dedupe-hit-expired-running", "dedupe-reused-after-terminal"],
    constructed: [
      {
        name: "dedupe-lifecycle",
        enters: ["dedupe-hit", "dedupe-hit-expired-running", "dedupe-reused-after-terminal"],
        build: (): QueueHistory => [
          {
            kind: "enqueue",
            payloadKind: "work",
            priority: 0,
            delayMs: 0,
            maxAttempts: 1,
            dedupeKey: "k1",
          },
          {
            kind: "enqueue",
            payloadKind: "work",
            priority: 0,
            delayMs: 0,
            maxAttempts: 1,
            dedupeKey: "k1",
          },
          { kind: "claim", worker: "worker:a" },
          { kind: "advance", ms: LEASE_MS },
          {
            kind: "enqueue",
            payloadKind: "work",
            priority: 0,
            delayMs: 0,
            maxAttempts: 1,
            dedupeKey: "k1",
          },
          { kind: "claim", worker: "worker:b" },
          {
            kind: "enqueue",
            payloadKind: "work",
            priority: 0,
            delayMs: 0,
            maxAttempts: 1,
            dedupeKey: "k1",
          },
        ],
      },
    ],
  },
  model: (history) => runModel(history),
  reached: (_history, _trace, expected) =>
    [...expected.reached].filter((s) =>
      ["dedupe-hit", "dedupe-hit-expired-running", "dedupe-reused-after-terminal"].includes(s),
    ),
  driver: runDriver,
  check: (_history, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "dedupe");
    const actual = readSteps(observations)
      .filter((s) => s.actionKind === "enqueue")
      .map((s) => s.result);
    const owed = expected.steps.filter((s) => s.actionKind === "enqueue").map((s) => s.result);
    return differs("steps", "dedupe", actual, owed) ?? pass;
  },
  calibrations: [
    {
      name: "duplicate-id-rejected",
      law: "dedupe",
      history: { constructed: "dedupe-lifecycle" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "steps" || !Array.isArray(obs.value)) return obs;
          const copy = (obs.value as Array<StepExpectation>).map((step) =>
            step.actionKind === "enqueue" ? { ...step, result: 999 } : step,
          );
          return { ...obs, value: copy };
        }),
    },
  ],
});

oracleProperty({
  id: "queue-expiry-and-cancel",
  owns: [
    "backend/services/jobs/queue.ts#defineQueue",
    "backend/services/jobs/queue.ts#recoverAbandonedJobs",
  ],
  law: {
    statement:
      "For every pending job, cancel(id) immediately sets cancelled; for every running job, cancel(id) sets cancel_requested = 1, causes the next live heartbeat() to return 'cancelled', allows live ack()/fail() to settle done/failed, and causes retry(), requeue(), lease expiry, or recoverAbandonedJobs() to settle cancelled ahead of maxAttempts; uncancelled expired/abandoned jobs settle failed when attempts >= maxAttempts and pending otherwise.",
    authority:
      "docs/architecture/0012-job-queue.md, .tests/jobs/queue.test.ts; Decision by Lee (GitHub lklynet), 2026-12-03",
    limits: "Single queue; maxAttempts >= 1; onAbandoned payload rewrite not modeled.",
  },
  histories: {
    arbitrary: historyArbitrary,
    runs: 60,
    fixedSeeds: [20261203],
    states: [
      "cancel-pending",
      "cancel-running",
      "heartbeat-cancelled",
      "ack-after-cancel",
      "retry-cancelled",
      "requeue-cancelled",
      "expired-cancelled",
      "expired-failed",
      "abandoned-requeued",
      "abandoned-failed",
      "abandoned-cancelled",
    ],
    constructed: [
      {
        name: "cancel-and-expiry-precedence",
        enters: [
          "cancel-pending",
          "cancel-running",
          "heartbeat-cancelled",
          "ack-after-cancel",
          "retry-cancelled",
          "requeue-cancelled",
          "expired-cancelled",
          "expired-failed",
        ],
        build: (): QueueHistory => [
          {
            kind: "enqueue",
            payloadKind: "work",
            priority: 0,
            delayMs: 0,
            maxAttempts: 1,
            dedupeKey: null,
          },
          { kind: "cancel", jobIndex: 0 },
          { kind: "cancel", jobIndex: 0 },
          {
            kind: "enqueue",
            payloadKind: "work",
            priority: 0,
            delayMs: 0,
            maxAttempts: 1,
            dedupeKey: null,
          },
          { kind: "claim", worker: "worker:a" },
          { kind: "cancel", jobIndex: 1 },
          { kind: "heartbeat", handleIndex: 0, viaWithPayload: false },
          { kind: "ack", handleIndex: 0, viaWithPayload: false },
          {
            kind: "enqueue",
            payloadKind: "work",
            priority: 0,
            delayMs: 0,
            maxAttempts: 1,
            dedupeKey: null,
          },
          { kind: "claim", worker: "worker:a" },
          { kind: "cancel", jobIndex: 2 },
          { kind: "retry", handleIndex: 1, delayMs: 0, error: "retry" },
          {
            kind: "enqueue",
            payloadKind: "work",
            priority: 0,
            delayMs: 0,
            maxAttempts: 1,
            dedupeKey: null,
          },
          { kind: "claim", worker: "worker:a" },
          { kind: "cancel", jobIndex: 3 },
          { kind: "requeue", handleIndex: 2, refundAttempt: true },
          {
            kind: "enqueue",
            payloadKind: "work",
            priority: 0,
            delayMs: 0,
            maxAttempts: 1,
            dedupeKey: null,
          },
          { kind: "claim", worker: "worker:a" },
          { kind: "cancel", jobIndex: 4 },
          { kind: "advance", ms: LEASE_MS },
          { kind: "claim", worker: "worker:b" },
          {
            kind: "enqueue",
            payloadKind: "work",
            priority: 0,
            delayMs: 0,
            maxAttempts: 1,
            dedupeKey: null,
          },
          { kind: "claim", worker: "worker:a" },
          { kind: "advance", ms: LEASE_MS },
          { kind: "claim", worker: "worker:b" },
        ],
      },
      {
        name: "abandoned-recovery-outcomes",
        enters: ["abandoned-requeued", "abandoned-failed", "abandoned-cancelled"],
        build: (): QueueHistory => [
          {
            kind: "enqueue",
            payloadKind: "work",
            priority: 0,
            delayMs: 0,
            maxAttempts: 2,
            dedupeKey: null,
          },
          {
            kind: "enqueue",
            payloadKind: "work",
            priority: 0,
            delayMs: 0,
            maxAttempts: 1,
            dedupeKey: null,
          },
          {
            kind: "enqueue",
            payloadKind: "work",
            priority: 0,
            delayMs: 0,
            maxAttempts: 1,
            dedupeKey: null,
          },
          { kind: "claim", worker: "worker:a" },
          { kind: "claim", worker: "worker:a" },
          { kind: "claim", worker: "worker:a" },
          { kind: "cancel", jobIndex: 2 },
          { kind: "recoverAbandoned", group: "worker" },
        ],
      },
    ],
  },
  model: (history) => runModel(history),
  reached: (_history, _trace, expected) =>
    [...expected.reached].filter((s) =>
      [
        "cancel-pending",
        "cancel-running",
        "heartbeat-cancelled",
        "ack-after-cancel",
        "retry-cancelled",
        "requeue-cancelled",
        "expired-cancelled",
        "expired-failed",
        "abandoned-requeued",
        "abandoned-failed",
        "abandoned-cancelled",
      ].includes(s),
    ),
  driver: runDriver,
  check: (_history, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "expiry-and-cancel");
    const actual = readSteps(observations).map((s) => ({
      kind: s.actionKind,
      result: s.result,
      job: s.targetJob,
    }));
    const owed = expected.steps.map((s) => ({
      kind: s.actionKind,
      result: s.result,
      job: s.targetJob,
    }));
    return differs("steps", "expiry-and-cancel", actual, owed) ?? pass;
  },
  calibrations: [
    {
      name: "wrong-cancel-state-rejected",
      law: "expiry-and-cancel",
      history: { constructed: "abandoned-recovery-outcomes" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "steps" || !Array.isArray(obs.value)) return obs;
          const copy = (obs.value as Array<StepExpectation>).map((step) =>
            step.actionKind === "recoverAbandoned" ? { ...step, result: 0 } : step,
          );
          return { ...obs, value: copy };
        }),
    },
  ],
});

oracleProperty({
  id: "queue-queries-and-locks",
  owns: [
    "backend/services/jobs/queue.ts#defineQueue",
    "backend/services/jobs/queue.ts#tryLock",
    "backend/services/jobs/queue.ts#renewLock",
    "backend/services/jobs/queue.ts#releaseLock",
    "backend/services/jobs/queue.ts#isLockHeld",
    "backend/services/jobs/queue.ts#ownsLock",
  ],
  law: {
    statement:
      "After every valid step, list() returns active jobs ordered by id with parsed payloads, readyCount(now) counts due pending jobs, hasClaimableJobs(now) reports due pending or expired running jobs, nextDueAt(now) returns the earliest future pending run_at (> now) or any running lease_until, and positive-TTL locks enforce exclusive ownership, live-owner renewal, and owner-matched release until expires_at <= now.",
    authority:
      ".tests/jobs/queue.test.ts; Decision by Lee (GitHub lklynet), 2026-12-03: nextDueAt includes running leases as written; non-positive TTLs out of domain",
    limits: "Positive TTLs (ttlMs >= 1); single queue; withLock not modeled.",
  },
  histories: {
    arbitrary: historyArbitrary,
    runs: 60,
    fixedSeeds: [20261203],
    states: ["lock-contended", "lock-renewed", "lock-taken-after-expiry", "lock-released"],
    constructed: [
      {
        name: "lock-ttl-and-ownership",
        enters: ["lock-contended", "lock-renewed", "lock-taken-after-expiry", "lock-released"],
        build: (): QueueHistory => [
          { kind: "tryLock", lock: "scan", owner: "worker:a", ttlMs: 1000 },
          { kind: "tryLock", lock: "scan", owner: "worker:b", ttlMs: 1000 },
          { kind: "advance", ms: 999 },
          { kind: "renewLock", lock: "scan", owner: "worker:a", ttlMs: 1000 },
          { kind: "advance", ms: 1000 },
          { kind: "tryLock", lock: "scan", owner: "worker:b", ttlMs: 1000 },
          { kind: "releaseLock", lock: "scan", owner: "worker:a" },
          { kind: "releaseLock", lock: "scan", owner: "worker:b" },
        ],
      },
    ],
  },
  model: (history) => runModel(history),
  reached: (_history, _trace, expected) =>
    [...expected.reached].filter((s) =>
      ["lock-contended", "lock-renewed", "lock-taken-after-expiry", "lock-released"].includes(s),
    ),
  driver: runDriver,
  check: (_history, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "queries-and-locks");
    const actual = readSteps(observations).map((s) => ({
      activeList: s.activeList,
      readyCount: s.readyCount,
      hasClaimableJobs: s.hasClaimableJobs,
      nextDueAt: s.nextDueAt,
      locks: s.locks,
      lockResult: s.actionKind === "tryLock" || s.actionKind === "renewLock" ? s.result : undefined,
    }));
    const owed = expected.steps.map((s) => ({
      activeList: s.activeList,
      readyCount: s.readyCount,
      hasClaimableJobs: s.hasClaimableJobs,
      nextDueAt: s.nextDueAt,
      locks: s.locks,
      lockResult: s.actionKind === "tryLock" || s.actionKind === "renewLock" ? s.result : undefined,
    }));
    return differs("steps", "queries-and-locks", actual, owed) ?? pass;
  },
  calibrations: [
    {
      name: "wrong-lock-ownership-rejected",
      law: "queries-and-locks",
      history: { constructed: "lock-ttl-and-ownership" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "steps" || !Array.isArray(obs.value)) return obs;
          const copy = (obs.value as Array<StepExpectation>).map((step) => ({
            ...step,
            readyCount: step.readyCount + 1,
          }));
          return { ...obs, value: copy };
        }),
    },
  ],
});
