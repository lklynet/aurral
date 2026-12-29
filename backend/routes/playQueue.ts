import { Hono } from "hono";
import * as v from "valibot";
import { noCache } from "../middleware/cacheHeaders.ts";
import { requireAuth, requireUserAccount } from "../middleware/guards.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { validate } from "../middleware/validate.ts";
import { jobQueueTrack, resolveQueueTracks } from "../services/queueResolution.ts";
import { libraryTagsByPath } from "../services/libraryTrackLookup.ts";
import { clearPlayerQueue, getPlayerQueue, savePlayerQueue } from "../services/playQueueService.ts";
import { entryForStreamPath } from "../services/queueEntry.ts";
import { toQueueTracks } from "../services/queueTracks.ts";

const MAX_ENTRIES = 1000;

const device = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(100));

const playQueueInput = v.object({
  streamPaths: v.pipe(v.array(v.pipe(v.string(), v.maxLength(500))), v.maxLength(MAX_ENTRIES)),
  current: v.pipe(v.number(), v.integer(), v.minValue(0)),
  positionMs: v.pipe(v.number(), v.integer(), v.minValue(0)),
  device,
});

const positiveId = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const queueReference = v.object({
  songId: v.optional(v.pipe(v.string(), v.startsWith("song:recording:"), v.maxLength(500))),
  trackId: v.optional(positiveId),
  albumId: v.optional(positiveId),
  jobId: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(500))),
});
const resolveQueueInput = v.object({
  refs: v.pipe(v.array(v.nullable(queueReference)), v.maxLength(MAX_ENTRIES)),
});

export default new Hono<AppEnv>()
  .basePath("/play-queue")
  .use(requireAuth, requireUserAccount)
  .get("/", (c) => {
    const saved = getPlayerQueue(c.var.user);
    if (!saved) return c.json({ queue: null }, 200);
    const library = new Map(
      toQueueTracks(saved.entries.flatMap((entry) => entry?.trackId ?? [])).map((track) => [
        track.libraryTrackId,
        track,
      ]),
    );
    const jobTags = libraryTagsByPath(saved.entries.map((entry) => entry?.job?.finalPath));
    const tracks = saved.entries.flatMap((entry, index) => {
      const track = entry?.job
        ? jobQueueTrack(
            entry.job,
            entry.job.finalPath ? jobTags.get(entry.job.finalPath) : undefined,
          )
        : entry?.trackId != null && library.get(entry.trackId);
      return track ? [{ track, index }] : [];
    });
    if (!tracks.length) return c.json({ queue: null }, 200);
    const current = tracks.findIndex(({ index }) => index === saved.current);
    return c.json(
      {
        queue: {
          changed: saved.changed,
          changedBy: saved.changedBy,
          tracks: tracks.map(({ track }) => track),
          currentIndex: Math.max(0, current),
          positionMs: current < 0 ? 0 : saved.positionMs,
        },
      },
      200,
    );
  })
  .post("/resolve", noCache, validate("json", resolveQueueInput), (c) => {
    const { refs } = c.req.valid("json");
    return c.json({ tracks: resolveQueueTracks(c.var.user, refs) }, 200);
  })
  .put("/", noCache, validate("json", playQueueInput), (c) => {
    const { streamPaths, ...queue } = c.req.valid("json");
    const changed = savePlayerQueue(c.var.user, {
      ...queue,
      entries: streamPaths.map(entryForStreamPath),
    });
    return c.json({ changed: changed ?? null }, 200);
  })
  .delete(
    "/",
    noCache,
    validate(
      "json",
      v.object({ device, changed: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0)), 0) }),
    ),
    (c) => {
      const { device, changed } = c.req.valid("json");
      clearPlayerQueue(c.var.user, device, changed);
      return c.body(null, 204);
    },
  );
