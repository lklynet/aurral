import { Hono } from "hono";
import * as v from "valibot";
import { noCache } from "../middleware/cacheHeaders.ts";
import { requireStreamAuth } from "../middleware/guards.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { validate } from "../middleware/validate.ts";
import { sendAudioFile } from "../services/audioFileStream.ts";
import { resolveLibraryTracks } from "../services/libraryTrackLookup.ts";
import { previewStream } from "../services/previewStream.ts";
import { sendViaNode } from "./shared/sendViaNode.ts";

const name = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(500));
const query = v.object({
  artistName: name,
  trackName: name,
  albumName: v.optional(name),
  trackMbid: v.optional(v.pipe(v.string(), v.uuid())),
  durationMs: v.optional(v.pipe(v.string(), v.toNumber(), v.integer(), v.minValue(1))),
  prepare: v.optional(v.picklist(["resolve", "buffer"])),
});

export default new Hono<AppEnv>().get(
  "/previews",
  noCache,
  requireStreamAuth,
  validate("query", query),
  async (c) => {
    const { prepare, ...track } = c.req.valid("query");
    const file = resolveLibraryTracks([track], { ownedOnly: true })[0]?.file;
    if (file?.path) {
      if (prepare) return c.body(null, 204);
      const sent = await sendViaNode(c, sendAudioFile, file.path);
      if (sent) return sent;
    }
    const stream = await previewStream(track, c.req.raw, prepare).catch(() => null);
    return stream || c.body(null, 404);
  },
);
