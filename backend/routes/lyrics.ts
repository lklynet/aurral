import { Hono } from "hono";
import * as v from "valibot";
import { requireAdmin, requireAuth } from "../middleware/guards.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { validate } from "../middleware/validate.ts";
import { resolveLibraryTrackPath } from "../services/libraryReadModel.ts";
import {
  findTrackLyrics,
  MAX_SYNCED_LRC_BYTES,
  saveSyncedSidecar,
} from "../services/lyricsService.ts";

const lyricsQuery = v.object({
  artist: v.string(),
  title: v.string(),
  album: v.optional(v.string()),
  durationMs: v.optional(v.string()),
  libraryAlbumId: v.optional(v.string()),
  libraryTrackId: v.optional(v.string()),
});

const syncedSidecarBody = v.object({
  libraryAlbumId: v.pipe(v.string(), v.minLength(1)),
  libraryTrackId: v.pipe(v.string(), v.minLength(1)),
  lrc: v.pipe(
    v.string(),
    v.check(
      (lrc) => Buffer.byteLength(lrc, "utf8") <= MAX_SYNCED_LRC_BYTES,
      "lrc must be 512 KB or less",
    ),
    v.check(
      (lrc) => /\[\d+:[0-5]\d(?:\.\d{1,3})?\]/.test(lrc),
      "lrc needs at least one line timestamp",
    ),
  ),
});

export default new Hono<AppEnv>()
  .basePath("/lyrics")
  .use(requireAuth)
  .get("/", validate("query", lyricsQuery), async (c) => {
    const { libraryAlbumId, libraryTrackId, durationMs, ...track } = c.req.valid("query");
    const lyrics = await findTrackLyrics({
      ...track,
      filePath:
        libraryAlbumId && libraryTrackId
          ? resolveLibraryTrackPath(libraryAlbumId, libraryTrackId)
          : null,
      durationSec: Number(durationMs) / 1000 || null,
    });
    return c.json({ lyrics }, 200);
  })
  .put("/sidecar", requireAdmin, validate("json", syncedSidecarBody), async (c) => {
    const { libraryAlbumId, libraryTrackId, lrc } = c.req.valid("json");
    const filePath = resolveLibraryTrackPath(libraryAlbumId, libraryTrackId);
    if (!filePath) {
      return c.json({ error: "Not found", message: "Track not found in the Library" }, 404);
    }
    if (!(await saveSyncedSidecar(filePath, lrc))) {
      return c.json(
        { error: "Forbidden", message: "Only tracks in the Library folder can be synced" },
        403,
      );
    }
    return c.json({ saved: true }, 200);
  });
