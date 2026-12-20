import { setTimeout as delay } from "node:timers/promises";
import { libraryScanArtworkQueue } from "./jobs/queues.ts";
import { createJobWorker, isShuttingDown, jobInterruption } from "./jobs/worker.ts";
import {
  enqueueScanArtworkAlbums,
  libraryScanArtworkSchema,
  SCAN_ARTWORK_JOB_BATCH_SIZE,
} from "./libraryScanArtwork.ts";
import { playbackActivity, playbackSignal } from "./playbackActivity.ts";

const MIN_WORK_SLICE_MS = 8;
const SCAN_ARTWORK_WORK_SHARE = 0.5;
export { SCAN_ARTWORK_JOB_BATCH_SIZE };
let unpacedWorkMs = 0;

function throwIfStopped(signal: AbortSignal) {
  if (isShuttingDown()) throw jobInterruption("Library scan artwork interrupted by shutdown");
  signal.throwIfAborted();
}

function waitForPlaybackChange(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: unknown) => {
      playbackActivity.off("change", changed);
      signal.removeEventListener("abort", aborted);
      if (error) reject(error);
      else resolve();
    };
    const changed = () => finish();
    const aborted = () => finish(signal.reason);
    playbackActivity.once("change", changed);
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) finish(signal.reason);
    else if (!playbackSignal().aborted) finish();
  });
}

async function waitForPlaybackQuiet(signal: AbortSignal) {
  let paused = false;
  while (playbackSignal().aborted) {
    throwIfStopped(signal);
    paused = true;
    await waitForPlaybackChange(signal);
  }
  return paused;
}

async function paceArtworkWork(signal: AbortSignal) {
  if (unpacedWorkMs < MIN_WORK_SLICE_MS) return;
  const pauseMs = unpacedWorkMs * (1 / SCAN_ARTWORK_WORK_SHARE - 1);
  const playback = playbackSignal();
  const stop = AbortSignal.any([signal, playback]);
  try {
    await delay(pauseMs, undefined, { signal: stop });
    unpacedWorkMs = 0;
  } catch (error) {
    throwIfStopped(signal);
    if (playback.aborted) {
      unpacedWorkMs = 0;
      return;
    }
    throw error;
  }
}

export async function processLibraryScanArtworkBatch(
  albumIds: readonly number[],
  signal: AbortSignal,
  resolveAlbum: (albumId: number) => Promise<unknown>,
) {
  let processed = 0;
  for (const albumId of albumIds) {
    throwIfStopped(signal);
    if (playbackSignal().aborted) break;
    const started = performance.now();
    await resolveAlbum(albumId);
    unpacedWorkMs += performance.now() - started;
    processed += 1;
    await paceArtworkWork(signal);
  }
  return processed;
}

export async function processScanArtworkJob(
  albumIds: readonly number[],
  signal: AbortSignal,
  resolveAlbum: (albumId: number) => Promise<unknown>,
) {
  const processed = await processLibraryScanArtworkBatch(
    albumIds.slice(0, SCAN_ARTWORK_JOB_BATCH_SIZE),
    signal,
    resolveAlbum,
  );
  enqueueScanArtworkAlbums(albumIds.slice(processed));
}

export const {
  start: startLibraryScanArtworkWorker,
  stop: stopLibraryScanArtworkWorker,
  isRunning: isLibraryScanArtworkWorkerRunning,
} = createJobWorker(libraryScanArtworkQueue, {
  schema: libraryScanArtworkSchema,
  interruptible: true,
  async prepareJob(_payload, _job, { signal }) {
    if (await waitForPlaybackQuiet(signal)) unpacedWorkMs = 0;
    return null;
  },
  async processJob(payload, _job, { signal }) {
    const { resolveAlbumCover } = await import("./libraryArtwork.ts");
    await processScanArtworkJob(payload.albumIds, signal, (albumId) =>
      resolveAlbumCover(albumId, { localOnly: true }),
    );
  },
});
