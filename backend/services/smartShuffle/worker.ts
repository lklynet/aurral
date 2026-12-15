import { on, once } from "node:events";
import { readFileSync } from "node:fs";
import { availableParallelism, cpus, loadavg } from "node:os";
import { setImmediate, setTimeout } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import * as v from "valibot";
import { audioAnalysisEnabled } from "../../config/apiContract.ts";
import { db } from "../../config/db-sqlite.ts";
import type { LibraryMediaFilesRow, ShuffleSongsRow, ShuffleLinksRow } from "../../db/rows.ts";
import { smartShuffleQueue } from "../jobs/queues.ts";
import { createJobWorker } from "../jobs/worker.ts";
import { playbackSignal } from "../playbackActivity.ts";
import { resolveRuntimeEntry } from "../runtimeEntry.ts";
import { pendingGroups } from "../soundGroups/store.ts";
import { matchSongs, readBeats } from "./fingerprint.ts";
import { sampleSongs, scheduleShuffleIndex, type AnalysisSchedule } from "./index.ts";

type FileRow = Pick<LibraryMediaFilesRow, "id" | "path" | "size" | "mtime_ms" | "track_id"> & {
  artist: string;
};
const busy = db.prepare(`SELECT 1 FROM jobs WHERE state='running'
  AND queue IN ('library-scan','library-files','download-pipeline') LIMIT 1`);
const batch = db.prepare<[number, number], FileRow>(`
  WITH recent AS (SELECT track_id FROM play_events ORDER BY id DESC LIMIT 64),
  newest AS (SELECT file_id FROM shuffle_songs WHERE bpm IS NULL ORDER BY file_id DESC LIMIT ?),
  choices AS (
    SELECT f.id AS file_id, 1 AS played FROM recent r
      CROSS JOIN library_media_files f ON f.track_id=r.track_id
      CROSS JOIN shuffle_songs s ON s.file_id=f.id
      WHERE s.bpm IS NULL
    UNION ALL SELECT file_id, 0 FROM newest
  )
  SELECT f.id,f.path,f.size,f.mtime_ms,f.track_id,coalesce(t.artist_name,f.artist_tag,'') AS artist
  FROM choices c JOIN library_media_files f ON f.id=c.file_id JOIN library_tracks t ON t.id=f.track_id
  GROUP BY c.file_id ORDER BY max(c.played) DESC,c.file_id DESC LIMIT ?`);
const candidates = db.prepare<
  [number, number, number, number, number, string, number],
  Pick<ShuffleSongsRow, "file_id" | "beats">
>(`
  SELECT file_id,beats FROM shuffle_songs WHERE file_id IN (
  SELECT s.file_id FROM shuffle_songs s INDEXED BY shuffle_sample
  CROSS JOIN library_media_files f ON f.id=s.file_id
  CROSS JOIN library_tracks t ON t.id=f.track_id
  WHERE s.bpm>0 AND s.sample>=? AND s.sample<? AND s.bpm BETWEEN ? AND ?
    AND f.track_id<>? AND coalesce(t.artist_name,f.artist_tag,'')<>? COLLATE NOCASE
  ORDER BY s.sample LIMIT ?)`);
const update = db.prepare<[number, Buffer | null, number, string, number, number | null]>(`
 UPDATE shuffle_songs SET bpm=?, beats=? WHERE bpm IS NULL AND file_id IN
 (SELECT id FROM library_media_files WHERE id=? AND path=? AND size=? AND mtime_ms IS ?)`);
const save =
  db.prepare<ShuffleLinksRow>(`INSERT OR IGNORE INTO shuffle_links(source,target,exit,enter,overlap,score)
 SELECT @source,@target,@exit,@enter,@overlap,@score WHERE EXISTS
 (SELECT 1 FROM shuffle_songs WHERE file_id=@target AND bpm>0)`);

const analysis = v.nullable(v.object({ bpm: v.number(), data: v.instance(Uint8Array) }));

async function saveMatches(
  file: FileRow,
  result: v.InferOutput<typeof analysis>,
  signal: AbortSignal,
) {
  const data = result ? Buffer.from(result.data) : null;
  const links: ShuffleLinksRow[] = [];
  if (data && result) {
    const song = readBeats(data);
    const others = sampleSongs(24, (from, to, limit) =>
      candidates.all(
        from,
        to,
        result.bpm / 1.04,
        result.bpm * 1.04,
        file.track_id,
        file.artist,
        limit,
      ),
    );
    for (const other of others) {
      await setImmediate(undefined, { signal });
      if (!other.beats) continue;
      for (const match of matchSongs(song, readBeats(other.beats))) {
        links.push({ ...match, source: file.id, target: other.file_id });
      }
    }
  }
  db.transaction(() => {
    if (!update.run(result?.bpm ?? 0, data, file.id, file.path, file.size, file.mtime_ms).changes)
      return;
    for (const link of links) {
      if (save.run(link).changes)
        save.run({
          ...link,
          source: link.target,
          target: link.source,
          exit: link.enter,
          enter: link.exit,
        });
    }
  })();
}

const analyzerPath = resolveRuntimeEntry(import.meta.url, "./shuffleAnalyzer.ts");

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
  )
    return null;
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

function backgroundBudget() {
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
  worker.postMessage({ path: file.path, slow: share <= 0.1 });
  return (decoderMs: number | null) => {
    const { user, system } = process.cpuUsage(cpu);
    return analysisDelay(share, performance.now() - start, (user + system) / 1000, decoderMs);
  };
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

async function analyzeBatch(
  worker: Worker,
  files: ArrayIterator<FileRow>,
  first: FileRow,
  share: number,
  budget: () => number | null,
  signal: AbortSignal,
) {
  const deadline = performance.now() + 5 * 60_000;
  let file = first;
  let cooldown = startTrack(worker, file, share);
  for await (const [message] of on(worker, "message", { signal, close: ["exit"] })) {
    signal.throwIfAborted();
    const { result, cpuMs } = v.parse(reply, message);
    await saveMatches(file, result, signal);
    const delay = cooldown(cpuMs);
    const next = files.next().value;
    if (!next || delay > 30_000 || performance.now() + delay >= deadline)
      return { delayMs: Math.max(delay, 1000) };
    if (budget() === null) return resourceRetry;
    await setTimeout(delay, undefined, { signal });
    const nextShare = budget();
    if (nextShare === null) return resourceRetry;
    file = next;
    cooldown = startTrack(worker, file, nextShare);
  }
  throw new Error("Smart Shuffle analyzer exited early");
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
      await setTimeout(elapsed * (1 / share - 1), undefined, { signal });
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
  const playback = playbackSignal();
  if (playback.aborted) return retryLater;
  const share = budget();
  if (share === null) return resourceRetry;
  const files = batch.all(count, count).values();
  const first = files.next().value;
  const refresh = pendingGroups(!!first);
  const stop = AbortSignal.any([signal, playback]);
  let worker: Worker | undefined;
  try {
    if (refresh) return await updateGroups(refresh.changes, share, stop, budget);
    if (!first) return retryLater;
    // Node --watch otherwise posts dependency reports on the analyzer's result channel.
    worker = new Worker(analyzerPath, {
      env: { ...process.env, WATCH_REPORT_DEPENDENCIES: "" },
    });
    return await analyzeBatch(worker, files, first, share, budget, stop);
  } catch (error) {
    signal.throwIfAborted();
    if (stop.aborted) return retryLater;
    throw error;
  } finally {
    if (worker) await stopAnalyzer(worker, stop.aborted);
  }
}

let nextRun: AnalysisSchedule = retryLater;
export const { start: startSmartShuffleWorker } = createJobWorker(smartShuffleQueue, {
  schema: v.object({ batch: v.number() }),
  interruptible: true,
  async processJob({ batch }, _, { signal }) {
    nextRun = await indexBatch(Math.min(batch, 32), signal);
  },
  onJobSuccess: () => scheduleShuffleIndex(nextRun),
});
