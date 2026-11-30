import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test, afterAll } from "vite-plus/test";
import { createBackgroundProcessSupervisor } from "../../backend/services/backgroundProcessSupervisor.ts";
import { createMediaWorkerRelay } from "../../backend/services/mediaWorkerRelay.ts";
import { setupIsolatedBackend, cleanupIsolatedState } from "../helpers/backendTestHarness.ts";

const [state, { db }, jobQueue, schedules] = await setupIsolatedBackend(
  "on-demand-workers",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/jobs/queue.ts"),
  () => import("../../backend/services/jobs/schedules.ts"),
);
afterAll(() => cleanupIsolatedState(state));

test(
  "a due schedule runs in background processes that exit once idle",
  { timeout: 30000 },
  async (t: import("vite-plus/test").TestContext) => {
    const previousIdleStop = process.env.AURRAL_WORKER_IDLE_STOP_MS;
    schedules.syncSchedules();
    db.prepare("DELETE FROM job_schedules WHERE name != 'session-cleanup'").run();
    db.prepare("UPDATE job_schedules SET next_run_at = ?").run(Date.now() - 1);

    const started = Promise.withResolvers<{ payload: string | null }>();
    const finished = Promise.withResolvers<{ queue: string }>();
    const heartbeat = Promise.withResolvers<{ memory: { rss: number; heapUsed: number } }>();
    const exited = Promise.withResolvers<void>();
    const exits: { group: string; code: number | null; retired: boolean }[] = [];
    process.env.NODE_ENV = "production";
    process.env.AURRAL_WORKER_IDLE_STOP_MS = "5000";
    const supervisor = createBackgroundProcessSupervisor({
      groups: ["worker"],
      findGroupsWithWork: (now) => {
        schedules.runDueSchedules(now);
        return jobQueue.listGroupsWithWork(now);
      },
      getNextWorkAt: (now) => {
        const next = jobQueue.getNextWorkAt(now);
        return next != null && next - now > 60_000 ? null : next;
      },
      onMessage(message, group) {
        if (message.type === "job-started") started.resolve(message);
        if (message.type === "job-finished") finished.resolve(message);
        if (message.type === "heartbeat" && group === "worker") heartbeat.resolve(message);
      },
      onExit(group, code, _signal, _pid, _reason, retired) {
        exits.push({ group, code, retired });
        exited.resolve();
      },
    });
    t.onTestFinished(async () => {
      await supervisor.stop();
      db.prepare("DELETE FROM job_schedules").run();
      process.env.NODE_ENV = "test";
      if (previousIdleStop === undefined) delete process.env.AURRAL_WORKER_IDLE_STOP_MS;
      else process.env.AURRAL_WORKER_IDLE_STOP_MS = previousIdleStop;
    });

    supervisor.start();
    assert.deepEqual(supervisor.getGroups(), ["worker"]);
    assert.match((await started.promise).payload ?? "", /"kind":"session-cleanup"/);
    assert.equal((await finished.promise).queue, "system-task-maintenance");
    const { memory } = await heartbeat.promise;
    assert.ok(memory.rss > 0 && memory.heapUsed > 0);
    await exited.promise;
    assert.deepEqual(exits, [{ group: "worker", code: 0, retired: true }]);
    assert.deepEqual(supervisor.getGroups(), []);
    assert.deepEqual(db.prepare("SELECT kind, state FROM jobs").all(), [
      { kind: "session-cleanup", state: "done" },
    ]);
  },
);

test(
  "the download owner cancels one persisted job over IPC",
  { timeout: 30000 },
  async (t: import("vite-plus/test").TestContext) => {
    const { downloadTracker } =
      await import("../../backend/services/downloadJobs/downloadTracker.ts");
    const jobId = downloadTracker.addJob(
      { artistName: "Disposable IPC Artist", trackName: "Waiting song" },
      "library",
    );
    assert.ok(jobId != null);
    downloadTracker.setPending(jobId, "Waiting for retry", { asRetryCycle: true });
    const supervisor = createBackgroundProcessSupervisor({ groups: ["worker"] });
    process.env.NODE_ENV = "production";
    t.onTestFinished(async () => {
      await supervisor.stop();
      process.env.NODE_ENV = "test";
      downloadTracker.reconcileCommittedJobs();
    });
    supervisor.start();
    const result = await supervisor.request("worker", "cancelTrackDownload", [jobId]);
    assert.ok(
      result && typeof result === "object" && "status" in result && "cleanupFailed" in result,
    );
    assert.equal(result.status, "cancelled");
    assert.equal(result.cleanupFailed, false);
    assert.equal(downloadTracker.getJob(jobId)!.status, "cancelled");
  },
);

test(
  "media commands run sharp in the dedicated on-demand media worker over IPC, including when relayed from a job worker",
  { timeout: 30000 },
  async (t: import("vite-plus/test").TestContext) => {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    ).toString("base64");
    const mediaRelay = createMediaWorkerRelay((method, args, options) =>
      supervisor.request("media", method, args, options),
    );
    const supervisor = createBackgroundProcessSupervisor({
      groups: ["worker", "media"],
      onMessage(message, _group, child) {
        if (message.type === "download-owner-client-request") {
          void mediaRelay.relayWorkerClientRequest(message, child, (method, args, options) =>
            supervisor.request("worker", method, args, options),
          );
        }
      },
    });
    process.env.NODE_ENV = "production";
    t.onTestFinished(async () => {
      await supervisor.stop();
      process.env.NODE_ENV = "test";
    });
    supervisor.start();

    const inspected = await mediaRelay.request("media:inspectImage", [png, 40_000_000], {
      timeoutMs: 15_000,
    });
    assert.deepEqual(inspected, { width: 1, height: 1, format: "png" });
    const optimized = await mediaRelay.request("media:optimizeImage", [png, 512, 70, 40_000_000], {
      timeoutMs: 15_000,
    });
    assert.equal(typeof optimized, "string");
    assert.ok(Buffer.from(String(optimized), "base64").length > 0);
    await assert.rejects(
      supervisor.request("media", "getStatus", []),
      /Unsupported media worker command/,
    );

    const mediaClientUrl = new URL("../../backend/services/mediaWorkerClient.ts", import.meta.url)
      .href;
    const workerChild = spawn(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `
          const { shouldOffloadMedia, requestMediaWorker } = await import(${JSON.stringify(mediaClientUrl)});
          const offload = shouldOffloadMedia();
          const result = await requestMediaWorker("inspectImage", [${JSON.stringify(png)}, 40000000]);
          process.send({ type: "test-result", offload, result });
        `,
      ],
      {
        env: {
          ...process.env,
          NODE_ENV: "production",
          AURRAL_BACKGROUND_WORKER_GROUP: "worker",
        },
        stdio: ["ignore", "inherit", "inherit", "ipc"],
      },
    );
    t.onTestFinished(() => {
      if (workerChild.exitCode === null) workerChild.kill();
    });
    const relayed = await new Promise<{ offload: boolean; result: unknown }>((resolve, reject) => {
      workerChild.on("message", (message) => {
        if (
          typeof message === "object" &&
          message !== null &&
          Reflect.get(message, "type") === "download-owner-client-request"
        ) {
          void mediaRelay.relayWorkerClientRequest(
            message as {
              type: "download-owner-client-request";
              requestId: number;
              method: string;
              args?: unknown[];
              timeoutMs?: number;
            },
            workerChild,
            (method, args, options) => supervisor.request("worker", method, args, options),
          );
          return;
        }
        if (
          typeof message === "object" &&
          message !== null &&
          Reflect.get(message, "type") === "test-result"
        ) {
          resolve({
            offload: Boolean(Reflect.get(message, "offload")),
            result: Reflect.get(message, "result"),
          });
        }
      });
      workerChild.once("exit", (code) => {
        if (code !== 0) reject(new Error(`Worker relay test child exited with code ${code}`));
      });
    });
    assert.equal(relayed.offload, true);
    assert.deepEqual(relayed.result, { width: 1, height: 1, format: "png" });
  },
);
