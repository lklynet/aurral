import { Hono } from "hono";
import * as v from "valibot";
import { noCache } from "../../../middleware/cacheHeaders.ts";
import { requireAuth } from "../../../middleware/guards.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import { bridgeSongs, songBridge } from "../../../services/songBridge.ts";
import { shuffle } from "../../../../lib/shuffle.ts";
import { canAccessCollections } from "../../../../lib/permissions.ts";
import { canAccessPlaylistType } from "../../../services/downloadJobs/jobAccess.ts";
import {
  playlistLibraryTrackIds,
  playlistSongs,
} from "../../../services/playlists/playlistFileTracks.ts";
import { buildRadio } from "../../../services/radio.ts";
import { radioWithNewSongs } from "../../../services/radioNewSongs.ts";
import { toQueueTracks } from "../../../services/queueTracks.ts";

const trackId = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const bridgeInput = v.object({
  from: trackId,
  to: trackId,
  avoid: v.optional(v.pipe(v.array(trackId), v.maxLength(18)), []),
  length: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(5), v.maxValue(20)), 5),
});

const MAX_SEEDS = 500;
const refs = v.optional(v.pipe(v.array(v.string()), v.maxLength(MAX_SEEDS)));

const radioInput = v.object({
  playlistId: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
  trackIds: refs,
  albumIds: refs,
  artists: v.optional(
    v.pipe(
      v.array(
        v.object({
          id: v.nullish(v.string()),
          mbid: v.nullish(v.string()),
          name: v.nullish(v.string()),
        }),
      ),
      v.maxLength(50),
    ),
  ),
  exclude: v.optional(v.pipe(v.array(v.string()), v.maxLength(2000))),
  limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100))),
  newSongs: v.optional(v.boolean(), false),
  heard: v.optional(v.pipe(v.array(v.pipe(v.string(), v.uuid())), v.maxLength(500))),
});

// Older players may still have the retired feature cached.
const emptyStation = { tracks: [], links: [], remaining: 0 };

export default new Hono<AppEnv>()
  .basePath("/library")
  .post("/smart-shuffle", requireAuth, noCache, (c) => c.json(emptyStation))
  .get("/smart-shuffle", requireAuth, noCache, (c) => c.json(emptyStation))
  .get(
    "/bridge",
    requireAuth,
    noCache,
    validate("query", v.object({ q: v.pipe(v.string(), v.trim(), v.maxLength(180)) })),
    (c) => c.json({ tracks: bridgeSongs(c.var.user.id, c.req.valid("query").q) }, 200),
  )
  .post("/bridge", requireAuth, noCache, validate("json", bridgeInput), (c) =>
    c.json({ tracks: songBridge(c.var.user.id, c.req.valid("json")) }, 200),
  )
  .post("/radio", requireAuth, noCache, validate("json", radioInput), async (c) => {
    const { playlistId, exclude = [], limit, newSongs, heard, ...seed } = c.req.valid("json");
    if (playlistId) {
      if (!canAccessCollections(c.var.user) || !canAccessPlaylistType(c.var.user, playlistId))
        return c.json({ error: "Playlist not found" }, 404);
      const trackIds = playlistLibraryTrackIds(playlistId).map(String);
      exclude.push(...trackIds);
      seed.trackIds = shuffle(trackIds).slice(0, MAX_SEEDS);
    }
    const userId = c.var.user.id > 0 ? c.var.user.id : null;
    const options = { userId, user: c.var.user, seed, exclude, limit };
    if (newSongs) {
      const avoid = playlistId ? playlistSongs(playlistId) : [];
      return c.json(await radioWithNewSongs({ ...options, heard, avoid }), 200);
    }
    return c.json({ tracks: toQueueTracks(await buildRadio(options)), newSongs: [] }, 200);
  });
