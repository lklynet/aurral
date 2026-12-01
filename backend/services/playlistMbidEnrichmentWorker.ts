import * as v from "valibot";
import { createJobWorker } from "./jobs/worker.ts";
import { playlistMbidEnrichmentQueue } from "./jobs/queues.ts";
import { enrichStaticPlaylistMbids } from "./playlistMbidEnrichmentService.ts";

export const playlistMbidEnrichmentSchema = v.looseObject({
  kind: v.literal("playlist-mbid-enrichment"),
  playlistId: v.string(),
  workerExits: v.optional(v.number()),
});

// Enrichment reads a playlist in one pass and reports no progress while it
// runs, so a playlist that blocks the event loop long enough for the watchdog
// to kill the worker would do it again on every restart. The queue's
// `onAbandoned` records the exit on the job, and the second exit fails it
// instead of running the same pass forever.
export const MAX_WORKER_EXITS = 2;

export const WORKER_EXITS_REASON =
  "Playlist metadata enrichment stopped the background worker twice; giving up on this playlist";

export const exceededWorkerExits = (payload: { workerExits?: number | undefined }) =>
  Number(payload.workerExits || 0) >= MAX_WORKER_EXITS;

export const { start: startPlaylistMbidEnrichmentWorker } = createJobWorker(
  playlistMbidEnrichmentQueue,
  {
    schema: playlistMbidEnrichmentSchema,
    processJob: (payload) => {
      if (exceededWorkerExits(payload)) throw new Error(WORKER_EXITS_REASON);
      return enrichStaticPlaylistMbids(payload.playlistId);
    },
    resolveRetry: (_error, job) =>
      exceededWorkerExits(job.payload)
        ? { action: "fail", message: WORKER_EXITS_REASON }
        : undefined,
  },
);
