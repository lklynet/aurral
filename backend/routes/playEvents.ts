import { setTasteExclusion, tasteExclusions } from "../services/tasteExclusions.ts";
import { Hono } from "hono";
import * as v from "valibot";
import { requireAuth, requireUserAccount } from "../middleware/guards.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { validate } from "../middleware/validate.ts";
import { getPlayHistory, recordPlayEvent, sendNowPlaying } from "../services/playEventService.ts";
import { asAppError } from "../../lib/errors.ts";

const itemKey = v.pipe(v.string(), v.minLength(1), v.maxLength(4096));
const tasteChange = v.object({ key: itemKey, excluded: v.boolean() });

const value = v.nullish(v.union([v.string(), v.number()]));

const historyQuery = v.object({ limit: v.optional(v.string()), offset: v.optional(v.string()) });

const playEventInput = v.object({
  trackId: value,
  title: value,
  artist: value,
  album: value,
  albumKey: value,
  albumId: value,
  albumMbid: value,
  artistMbid: value,
  trackMbid: value,
  durationMs: value,
  playedAt: value,
  source: value,
  playlistKey: v.optional(itemKey),
  streamPath: value,
});

export default new Hono<AppEnv>()
  .basePath("/play-events")
  .use(requireAuth)
  .get("/taste-exclusions", requireUserAccount, (c) => c.json(tasteExclusions(c.var.user.id), 200))
  .put("/taste-exclusions", requireUserAccount, validate("json", tasteChange), (c) => {
    const { key, excluded } = c.req.valid("json");
    setTasteExclusion(c.var.user.id, key, excluded);
    return c.body(null, 204);
  })
  .get("/", validate("query", historyQuery), (c) =>
    c.json({ events: getPlayHistory(c.var.user.id, c.req.valid("query")) }, 200),
  )
  .post("/", requireUserAccount, validate("json", playEventInput), (c) => {
    try {
      return c.json({ event: recordPlayEvent(c.var.user.id, c.req.valid("json")) }, 201);
    } catch (error) {
      return c.json({ error: asAppError(error)?.message || "Could not record play event" }, 400);
    }
  })
  .post("/now-playing", requireUserAccount, validate("json", playEventInput), (c) => {
    try {
      void sendNowPlaying(c.var.user.id, c.req.valid("json"));
      return c.body(null, 202);
    } catch (error) {
      return c.json({ error: asAppError(error)?.message || "Could not send now playing" }, 400);
    }
  });
