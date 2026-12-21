import assert from "node:assert/strict";
import * as v from "valibot";
import { test, beforeEach, afterAll } from "vite-plus/test";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";
import { useFakeClock } from "../helpers/fakeClock.ts";
import { insertJob } from "../helpers/jobs.ts";

const [state, { db }, { defineQueue }, { createJobWorker }, { logger }] =
  await setupIsolatedBackend(
    "job-worker",
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/services/jobs/queue.ts"),
    () => import("../../backend/services/jobs/worker.ts"),
    () => import("../../backend/services/logger.ts"),
  );
useFakeClock();

const queue = defineQueue<{ kind: string }>({
  name: "test-worker-jobs",
  group: "worker",
  leaseMs: 30_000,
  maxAttempts: 3,
  retryDelayMs: 1000,
  timeoutMs: 30_000,
  skipInTest: true,
  start: async () => undefined,
});
const schema = v.looseObject({ kind: v.string() });

beforeEach(() => resetDatabase(db));
afterAll(() => cleanupIsolatedState(state));

function untilAborted(signal: AbortSignal) {
  return new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

function captureLogs() {
  const events: { level: string; message: string; data?: object }[] = [];
  const original = { warn: logger.warn, error: logger.error };
  logger.warn = (_category, message, data) => events.push({ level: "warn", message, data });
  logger.error = (_category, message, data) => events.push({ level: "error", message, data });
  return {
    events,
    [Symbol.dispose]() {
      Object.assign(logger, original);
    },
  };
}

test("stopping a worker lets its running job finish and settle", async () => {
  const id = queue.enqueue({ kind: "finish" });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const worker = createJobWorker(queue, {
    schema,
    processJob: async () => {
      started.resolve();
      await release.promise;
    },
  });
  void worker.start();
  await started.promise;
  let stopped = false;
  const stopping = worker.stop().then(() => {
    stopped = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, false);
  release.resolve();
  await stopping;
  assert.equal(queue.getJob(id)?.state, "done");
});

test("stopping an interruptible job puts it back without spending its last attempt", async () => {
  const id = queue.enqueue({ kind: "interrupt" });
  db.prepare("UPDATE jobs SET attempts = 2 WHERE id = ?").run(id);
  const started = Promise.withResolvers<void>();
  const worker = createJobWorker(queue, {
    schema,
    interruptible: true,
    processJob: (_payload, _job, { signal }) => {
      started.resolve();
      return untilAborted(signal);
    },
  });
  void worker.start();
  await started.promise;
  await worker.stop();
  const row = queue.getJob(id);
  assert.deepEqual([row?.state, row?.attempts, row?.worker_id], ["pending", 2, null]);
  const retry = queue.claim("replacement", Date.now() + 1000);
  assert.equal(retry?.id, id);
  assert.equal(retry.attempts, 3);
});

test("cancelling a running job aborts its work and leaves it cancelled", async () => {
  const id = queue.enqueue({ kind: "cancel" });
  const started = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const worker = createJobWorker(queue, {
    schema,
    processJob: (_payload, _job, { signal }) => {
      started.resolve();
      signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      return untilAborted(signal);
    },
  });
  void worker.start();
  await started.promise;
  assert.equal(queue.cancel(id), true);
  await aborted.promise;
  await worker.stop();
  assert.equal(queue.getJob(id)?.state, "cancelled");
});

test("a failing job retries, then fails, and the log leaves out its payload", async () => {
  using logs = captureLogs();
  const id = insertJob(db, queue.name, { kind: "flaky", secret: "do-not-log" }, { maxAttempts: 2 });
  const failed = Promise.withResolvers<void>();
  const worker = createJobWorker(queue, {
    schema,
    processJob: () => {
      throw new Error("source unavailable");
    },
    onFinalFailure: () => failed.resolve(),
  });
  void worker.start();
  await failed.promise;
  await worker.stop();
  assert.deepEqual(
    logs.events.map(({ level, message, data }) => [
      level,
      message,
      Reflect.get(data ?? {}, "attempt"),
    ]),
    [
      ["warn", "Job attempt failed; retrying", 1],
      ["error", "Job failed", 2],
    ],
  );
  assert.ok(!JSON.stringify(logs.events).includes("do-not-log"));
  const row = queue.getJob(id);
  assert.deepEqual([row?.state, row?.last_error], ["failed", "source unavailable"]);
});

test("starting a worker that is already running answers at once", async () => {
  queue.enqueue({ kind: "wake" });
  const answered = Promise.withResolvers<string>();
  const worker = createJobWorker(queue, {
    schema,
    processJob: async () => {
      answered.resolve(
        await Promise.race([
          Promise.resolve(worker.start()).then(() => "answered"),
          new Promise<string>((resolve) => setImmediate(() => resolve("still waiting"))),
        ]),
      );
    },
  });
  const loop = worker.start();
  assert.equal(await answered.promise, "answered");
  await worker.stop();
  await loop;
});

test("a job Aurral can't read fails at once without running", async () => {
  using logs = captureLogs();
  const id = insertJob(db, queue.name, { kind: 7 });
  let ran = false;
  const worker = createJobWorker(queue, {
    schema,
    processJob: () => {
      ran = true;
    },
  });
  const loop = worker.start();
  await new Promise((resolve) => setImmediate(resolve));
  await worker.stop();
  await loop;
  assert.equal(ran, false);
  const row = queue.getJob(id);
  assert.deepEqual([row?.state, row?.attempts], ["failed", 1]);
  assert.deepEqual(
    logs.events.map((event) => event.message),
    ["Job payload unreadable"],
  );
});

test("a heartbeat that finds the database busy is skipped and the job still finishes", async () => {
  const id = queue.enqueue({ kind: "busy-heartbeat" });
  let busyBeats = 0;
  const worker = createJobWorker(queue, {
    schema,
    processJob: async (_payload, job) => {
      const heartbeat = job.heartbeat;
      job.heartbeat = () => {
        busyBeats += 1;
        throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
      };
      while (busyBeats < 2) await new Promise((resolve) => setTimeout(resolve, 1000));
      job.heartbeat = heartbeat;
    },
  });
  void worker.start();
  for (let i = 0; i < 60 && queue.getJob(id)?.state !== "done"; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  await worker.stop();
  assert.ok(busyBeats >= 2);
  assert.equal(queue.getJob(id)?.state, "done");
});

test("onJobSuccess runs after ack so follow-up jobs can reuse the dedupe key, and skips lost claims", async () => {
  const firstId = queue.enqueue({ kind: "chained" }, { dedupeKey: "chained-job" });
  const done = Promise.withResolvers<{ followUpId: number | null; result: unknown }>();
  const worker = createJobWorker(queue, {
    schema,
    processJob: () => ({ remaining: true }),
    onJobSuccess: (payload, _job, result) => {
      if (payload.kind !== "chained") return;
      done.resolve({
        followUpId: queue.enqueue(
          { kind: "chained-next" },
          { delayMs: 60_000, dedupeKey: "chained-job" },
        ),
        result,
      });
    },
  });
  void worker.start();
  const { followUpId, result } = await done.promise;
  await worker.stop();
  assert.equal(queue.getJob(firstId)?.state, "done");
  assert.deepEqual(result, { remaining: true });
  assert.ok(followUpId != null && followUpId !== firstId);
  assert.equal(queue.getJob(followUpId)?.state, "pending");

  resetDatabase(db);
  const lostId = queue.enqueue({ kind: "lost-claim" }, { dedupeKey: "lost-job" });
  let successCalled = false;
  const processed = Promise.withResolvers<void>();
  const worker2 = createJobWorker(queue, {
    schema,
    processJob: () => {
      db.prepare("UPDATE jobs SET worker_id = 'other-worker' WHERE id = ?").run(lostId);
      processed.resolve();
    },
    onJobSuccess: () => {
      successCalled = true;
    },
  });
  void worker2.start();
  await processed.promise;
  await worker2.stop();
  assert.equal(successCalled, false);
});

test("a concurrent worker runs up to its concurrency limit and waits for every running job on stop", async () => {
  const ids = [1, 2, 3, 4].map((index) => queue.enqueue({ kind: `parallel-${index}` }));
  const gates = new Map(ids.map((id) => [id, Promise.withResolvers<void>()]));
  const started: number[] = [];
  let waitCount = 0;
  let waitResolve: (() => void) | null = null;
  const waitForStarts = (count: number) =>
    started.length >= count
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          waitCount = count;
          waitResolve = resolve;
        });

  const worker = createJobWorker(queue, {
    schema,
    concurrency: 2,
    processJob: async (_payload, job) => {
      started.push(job.id);
      if (waitResolve && started.length >= waitCount) {
        const wake = waitResolve;
        waitResolve = null;
        wake();
      }
      await gates.get(job.id)?.promise;
    },
  });

  void worker.start();
  await waitForStarts(2);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(started.length, 2);

  gates.get(ids[0] ?? -1)?.resolve();
  await waitForStarts(3);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(started.length, 3);

  let stopped = false;
  const stopping = worker.stop().then(() => {
    stopped = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, false);

  gates.get(ids[1] ?? -1)?.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, false);

  gates.get(ids[2] ?? -1)?.resolve();
  await stopping;
  assert.equal(stopped, true);
  assert.deepEqual(
    ids.map((id) => queue.getJob(id)?.state),
    ["done", "done", "done", "pending"],
  );
});

test("stopping a concurrent worker aborts every interruptible running job", async () => {
  const first = queue.enqueue({ kind: "interrupt-1" });
  const second = queue.enqueue({ kind: "interrupt-2" });
  let startedCount = 0;
  const bothStarted = Promise.withResolvers<void>();
  const worker = createJobWorker(queue, {
    schema,
    concurrency: 2,
    interruptible: true,
    processJob: (_payload, _job, { signal }) => {
      startedCount += 1;
      if (startedCount === 2) bothStarted.resolve();
      return untilAborted(signal);
    },
  });
  void worker.start();
  await bothStarted.promise;
  await worker.stop();
  assert.deepEqual(
    [first, second].map((id) => [queue.getJob(id)?.state, queue.getJob(id)?.attempts]),
    [
      ["pending", 0],
      ["pending", 0],
    ],
  );
});

test("a rejecting callback in a concurrent worker drains sibling jobs and reports the loop error", async () => {
  using _logs = captureLogs();
  const failingId = insertJob(db, queue.name, { kind: "boom" }, { maxAttempts: 1 });
  const siblingId = queue.enqueue({ kind: "sibling" });
  const siblingStarted = Promise.withResolvers<void>();
  const siblingRelease = Promise.withResolvers<void>();
  const loopErrors: unknown[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const worker = createJobWorker(queue, {
      schema,
      concurrency: 2,
      shouldRestart: () => false,
      processJob: async (payload) => {
        if (payload.kind === "boom") throw new Error("boom");
        siblingStarted.resolve();
        await siblingRelease.promise;
      },
      onFinalFailure: async () => {
        throw new Error("final failure callback broke");
      },
      onLoopError: (error) => {
        loopErrors.push(error);
      },
    });

    const loop = worker.start();
    await siblingStarted.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(loopErrors.length, 0);

    siblingRelease.resolve();
    await loop;

    assert.equal(unhandled.length, 0);
    assert.equal(loopErrors.length, 1);
    assert.match(String(loopErrors[0]), /final failure callback broke/);
    assert.equal(queue.getJob(failingId)?.state, "failed");
    assert.equal(queue.getJob(siblingId)?.state, "done");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
