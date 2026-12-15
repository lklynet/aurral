import { on, once } from "node:events";
import { readFileSync } from "node:fs";
import { availableParallelism, cpus, loadavg } from "node:os";
import { setTimeout as delayTimeout } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import * as v from "valibot";
import { audioAnalysisEnabled } from "../../config/constants.ts";
import { db } from "../../config/db-sqlite.ts";
import type { LibraryMediaFilesRow } from "../../db/rows.ts";
import { audioAnalysisQueue } from "../jobs/queues.ts";
import { createJobWorker, registerShutdownHandler } from "../jobs/worker.ts";
import { playbackSignal } from "../playbackActivity.ts";
import { resolveRuntimeEntry } from "../runtimeEntry.ts";
import { playlistsAwaitingAudio } from "../playlists/smartOrganize.ts";
import { pendingGroups } from "../soundGroups/store.ts";
import { scheduleAudioAnalysis, type AnalysisSchedule } from "./index.ts";

type FileRow = Pick<LibraryMediaFilesRow, "id" | "path" | "size" | "mtime_ms" | "duration_ms">;
type PendingUpdate = {
  bpm: number;
  features: Buffer | null;
  file: FileRow;
};

const busy = db.prepare(`SELECT 1 FROM jobs WHERE state='running'
  AND queue IN ('library-scan','library-files','download-pipeline') LIMIT 1`);
const batch = db.prepare<[number, number], FileRow>(`
  WITH recent AS (SELECT track_id FROM play_events ORDER BY id DESC LIMIT 64),
  newest AS (SELECT file_id FROM audio_profiles WHERE bpm IS NULL ORDER BY file_id DESC LIMIT ?),
  choices AS (
    SELECT f.id AS file_id, 1 AS played FROM recent r
      CROSS JOIN library_media_files f ON f.track_id=r.track_id
      CROSS JOIN audio_profiles s ON s.file_id=f.id
      WHERE s.bpm IS NULL
    UNION ALL SELECT file_id, 0 FROM newest
  )
  SELECT f.id,f.path,f.size,f.mtime_ms,f.duration_ms
  FROM choices c JOIN library_media_files f ON f.id=c.file_id
  GROUP BY c.file_id ORDER BY max(c.played) DESC,c.file_id DESC LIMIT ?`);
const update = db.prepare<[number, Buffer | null, number, string, number, number | null]>(`
 UPDATE audio_profiles SET bpm=?, features=? WHERE bpm IS NULL AND file_id IN
 (SELECT id FROM library_media_files WHERE id=? AND path=? AND size=? AND mtime_ms IS ?)`);
const commitUpdates = db.transaction((items: PendingUpdate[]) => {
  for (const { bpm, features, file } of items) {
    update.run(bpm, features, file.id, file.path, file.size, file.mtime_ms);
  }
});

const analysis = v.nullable(v.object({ bpm: v.number(), data: v.instance(Uint8Array) }));
const analyzerPath = resolveRuntimeEntry(import.meta.url, "./profileAnalyzer.ts");

type Resources = {
  cores: number;
  hostCores?: number;
  load: number;
  availableBytes: number;
  cpuPressure?: number;
};

export function analysisBudget({
  cores,
  hostCores = cores,
  load,
  availableBytes,
  cpuPressure,
}: Resources) {
  const hostBusy = load >= hostCores * 0.7;
  if (
    availableBytes < 512 * 1024 ** 2 ||
    (cpuPressure === undefined ? hostBusy : cpuPressure >= 20)
  ) {
    return null;
  }
  if (hostBusy || cores <= 2 || availableBytes < 1024 ** 3) return 0.1;
  return cores < 8 || load > hostCores * 0.3 ? 0.25 : 0.5;
}

const hostCores = cpus().length;

function containerCpuPressure(cores: number) {
  if (process.platform !== "linux" || cores >= hostCores) return;
  try {
    // Linux loadavg spans the host. PSI measures time this cgroup actually waited for CPU.
    const pressure = readFileSync("/sys/fs/cgroup/cpu.pressure", "utf8");
    const average = /^some avg10=(\d+(?:\.\d+)?)/m.exec(pressure)?.[1];
    return average === undefined ? undefined : Number(average);
  } catch {
    return undefined;
  }
}

function readBackgroundBudget() {
  if (!audioAnalysisEnabled || busy.get()) return null;
  const cores = process.platform === "win32" ? 1 : availableParallelism();
  return analysisBudget({
    cores,
    hostCores: Math.max(cores, hostCores),
    load: loadavg()[0] ?? 0,
    availableBytes: process.availableMemory(),
    cpuPressure: containerCpuPressure(cores),
  });
}

const BUDGET_CACHE_MS = 250;
const COMMIT_BATCH_SIZE = 32;
const COMMIT_MAX_AGE_MS = 500;
const MIN_SLEEP_MS = 40;
const IDLE_WORKER_MS = 15_000;
const BATCH_SIZE = 512;

let cachedBudgetAt = -Infinity;
let cachedBudgetValue: number | null = null;

function backgroundBudget() {
  const now = performance.now();
  if (now - cachedBudgetAt < BUDGET_CACHE_MS) return cachedBudgetValue;
  cachedBudgetValue = readBackgroundBudget();
  cachedBudgetAt = now;
  return cachedBudgetValue;
}

const reply = v.object({ result: analysis, cpuMs: v.nullable(v.number()) });
const resourceRetry = { delayMs: 30_000, waitingForResources: true };
const retryLater = { delayMs: 60_000 };

export function analysisDelay(
  budget: number,
  elapsed: number,
  nodeMs: number,
  decoderMs: number | null,
) {
  const work = nodeMs + (decoderMs ?? elapsed);
  return Math.max(0, work / budget - elapsed);
}

function startTrack(worker: Worker, file: FileRow, share: number) {
  const start = performance.now();
  const cpu = process.cpuUsage();
  worker.postMessage({ path: file.path, durationMs: file.duration_ms });
  return (decoderMs: number | null) => {
    const { user, system } = process.cpuUsage(cpu);
    return analysisDelay(share, performance.now() - start, (user + system) / 1000, decoderMs);
  };
}

let activeWorker: Worker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;

function clearIdleTimer() {
  if (!idleTimer) return;
  clearTimeout(idleTimer);
  idleTimer = null;
}

async function stopAnalyzer(worker: Worker, interrupted: boolean) {
  if (interrupted && worker.threadId !== -1) {
    worker.postMessage(null);
    try {
      await once(worker, "exit", { signal: AbortSignal.timeout(1500) });
      return;
    } catch {
      // The analyzer may still be in a synchronous FFT when the grace period expires.
    }
  }
  await worker.terminate();
}

export async function closeAudioAnalysisWorker(interrupted = false) {
  clearIdleTimer();
  const worker = activeWorker;
  activeWorker = null;
  if (worker) await stopAnalyzer(worker, interrupted);
}

function acquireWorker() {
  clearIdleTimer();
  if (activeWorker && activeWorker.threadId !== -1) return activeWorker;
  // Node --watch otherwise posts dependency reports on the analyzer's result channel.
  const worker = new Worker(analyzerPath, {
    env: { ...process.env, WATCH_REPORT_DEPENDENCIES: "" },
  });
  worker.once("exit", () => {
    if (activeWorker === worker) activeWorker = null;
  });
  activeWorker = worker;
  return worker;
}

function parkWorker(worker: Worker) {
  clearIdleTimer();
  if (activeWorker !== worker) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (activeWorker === worker) {
      activeWorker = null;
      void stopAnalyzer(worker, true);
    }
  }, IDLE_WORKER_MS);
  idleTimer.unref();
}

registerShutdownHandler(() => closeAudioAnalysisWorker(true));

async function flushPending(pending: PendingUpdate[]) {
  if (pending.length === 0) return;
  commitUpdates(pending);
  const ids = playlistsAwaitingAudio(
    pending.flatMap(({ file, bpm }) => (bpm > 0 ? [file.id] : [])),
  );
  pending.length = 0;
  if (ids.length) {
    const { playlistManager } = await import("../playlists/playlistManager.ts");
    playlistManager.requestPlaylistSync(ids);
  }
}

async function waitForCooldown(
  pendingDelayMs: number,
  budget: () => number | null,
  signal: AbortSignal,
) {
  const share = budget();
  if (share === null) return { share: null, remainingDelay: pendingDelayMs };
  if (pendingDelayMs < MIN_SLEEP_MS) return { share, remainingDelay: pendingDelayMs };
  await delayTimeout(pendingDelayMs, undefined, { signal });
  const afterShare = pendingDelayMs >= BUDGET_CACHE_MS ? budget() : share;
  return { share: afterShare, remainingDelay: 0 };
}

type BatchOutcome = {
  schedule: AnalysisSchedule;
  keepWorker: boolean;
};

async function maybeFlush(pending: PendingUpdate[], now: number, lastCommitAt: number) {
  if (pending.length < COMMIT_BATCH_SIZE && now - lastCommitAt < COMMIT_MAX_AGE_MS) {
    return lastCommitAt;
  }
  await flushPending(pending);
  return now;
}

async function analyzeBatch(
  worker: Worker,
  files: ArrayIterator<FileRow>,
  first: FileRow,
  share: number,
  budget: () => number | null,
  signal: AbortSignal,
  fullBatch: boolean,
): Promise<BatchOutcome> {
  const deadline = performance.now() + 5 * 60_000;
  const pending: PendingUpdate[] = [];
  let lastCommitAt = performance.now();
  let pendingDelayMs = 0;
  let file = first;
  let cooldown = startTrack(worker, file, share);
  try {
    for await (const [message] of on(worker, "message", { signal, close: ["exit"] })) {
      signal.throwIfAborted();
      const { result, cpuMs } = v.parse(reply, message);
      pending.push({
        bpm: result?.bpm ?? 0,
        features: result ? Buffer.from(result.data) : null,
        file,
      });
      const now = performance.now();
      lastCommitAt = await maybeFlush(pending, now, lastCommitAt);
      pendingDelayMs += cooldown(cpuMs);
      const next = files.next().value;
      if (!next || pendingDelayMs > 30_000 || now + pendingDelayMs >= deadline) {
        const keepWorker = (fullBatch || next !== undefined) && pendingDelayMs <= 30_000;
        return { schedule: { delayMs: pendingDelayMs }, keepWorker };
      }
      const nextStep = await waitForCooldown(pendingDelayMs, budget, signal);
      if (nextStep.share === null) return { schedule: resourceRetry, keepWorker: false };
      pendingDelayMs = nextStep.remainingDelay;
      file = next;
      cooldown = startTrack(worker, file, nextStep.share);
    }
    throw new Error("Audio analyzer exited early");
  } finally {
    await flushPending(pending);
  }
}

async function updateGroups(
  changes: number,
  share: number,
  signal: AbortSignal,
  budget: () => number | null,
) {
  const { refreshGroups } = await import("../soundGroups/indexer.ts");
  let start = performance.now();
  const busyError = new Error("Background work paused");
  try {
    await refreshGroups(changes, async () => {
      signal.throwIfAborted();
      const elapsed = performance.now() - start;
      if (elapsed < 8) return;
      await delayTimeout(elapsed * (1 / share - 1), undefined, { signal });
      const next = budget();
      if (next === null) throw busyError;
      share = next;
      start = performance.now();
    });
    return { delayMs: 1000 };
  } catch (error) {
    if (error === busyError) return resourceRetry;
    throw error;
  }
}

export async function indexBatch(
  count: number,
  signal: AbortSignal,
  budget: () => number | null = backgroundBudget,
) {
  signal.throwIfAborted();
  cachedBudgetAt = -Infinity;
  const playback = playbackSignal();
  if (playback.aborted) {
    await closeAudioAnalysisWorker(true);
    return retryLater;
  }
  const share = budget();
  if (share === null) {
    await closeAudioAnalysisWorker(true);
    return resourceRetry;
  }
  const rows = batch.all(count, count);
  const files = rows.values();
  const first = files.next().value;
  const stop = AbortSignal.any([signal, playback]);
  const refresh = pendingGroups(!!first);
  let keepWorker = false;
  let worker: Worker | undefined;
  try {
    if (refresh) return await updateGroups(refresh.changes, share, stop, budget);
    if (!first) return retryLater;
    worker = acquireWorker();
    const outcome = await analyzeBatch(
      worker,
      files,
      first,
      share,
      budget,
      stop,
      rows.length >= count,
    );
    keepWorker = outcome.keepWorker;
    return outcome.schedule;
  } catch (error) {
    signal.throwIfAborted();
    if (stop.aborted) return retryLater;
    throw error;
  } finally {
    if (worker && keepWorker && !stop.aborted) parkWorker(worker);
    else await closeAudioAnalysisWorker(stop.aborted);
  }
}

let nextRun: AnalysisSchedule = retryLater;
export const { start: startAudioAnalysisWorker } = createJobWorker(audioAnalysisQueue, {
  schema: v.object({ waitingForResources: v.optional(v.boolean()) }),
  interruptible: true,
  async processJob(_payload, _, { signal }) {
    nextRun = await indexBatch(BATCH_SIZE, signal);
  },
  onJobSuccess: () => scheduleAudioAnalysis(nextRun),
});
