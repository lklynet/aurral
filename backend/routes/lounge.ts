import { Hono, type Context } from "hono";
import * as v from "valibot";
import { noCache } from "../middleware/cacheHeaders.ts";
import { requireStreamAuth } from "../middleware/guards.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { validate } from "../middleware/validate.ts";
import { LoungeError, loungeService } from "../services/loungeService.ts";
import { streamQuery, streamSubsonicAudio } from "../services/subsonicTranscodeService.ts";
import { sendViaNode } from "./shared/sendViaNode.ts";

const shortString = (max: number) => v.pipe(v.string(), v.maxLength(max));
const nonEmptyShort = (max: number) =>
  v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(max));
const positiveInt = v.pipe(v.number(), v.integer(), v.minValue(1));

const trackInputSchema = v.object({
  entryId: nonEmptyShort(128),
  title: shortString(300),
  artist: shortString(300),
  album: v.optional(shortString(300), ""),
  durationMs: v.optional(v.nullable(v.pipe(v.number(), v.minValue(0)))),
  libraryTrackId: v.optional(v.nullable(positiveInt)),
  libraryAlbumId: v.optional(v.nullable(positiveInt)),
  libraryArtistId: v.optional(v.nullable(positiveInt)),
  playlistJobId: v.optional(v.nullable(shortString(128))),
  trackMbid: v.optional(v.nullable(shortString(64))),
  albumMbid: v.optional(v.nullable(shortString(64))),
  artistMbid: v.optional(v.nullable(shortString(64))),
  artworkUrl: v.optional(v.nullable(shortString(1000))),
});

const playbackInputSchema = v.object({
  currentTrack: v.nullable(trackInputSchema),
  isPlaying: v.boolean(),
  positionMs: v.pipe(v.number(), v.minValue(0)),
});

const createLoungeSchema = v.object({
  playback: playbackInputSchema,
  queue: v.optional(v.pipe(v.array(trackInputSchema), v.maxLength(100)), []),
  guestQueueEnabled: v.optional(v.boolean()),
  guestManageQueueEnabled: v.optional(v.boolean()),
  hostClientId: nonEmptyShort(128),
});

const claimHostSchema = v.object({
  hostClientId: nonEmptyShort(128),
});

const updateStateSchema = v.object({
  playback: playbackInputSchema,
  queue: v.pipe(v.array(trackInputSchema), v.maxLength(100)),
  hostClientId: nonEmptyShort(128),
});

const updateSettingsSchema = v.object({
  guestQueueEnabled: v.optional(v.boolean()),
  guestManageQueueEnabled: v.optional(v.boolean()),
  regenerateCode: v.optional(v.boolean()),
});

const reorderQueueSchema = v.object({
  entryIds: v.pipe(v.array(nonEmptyShort(128)), v.minLength(1), v.maxLength(100)),
});

const enqueueTrackSchema = v.object({
  albumId: positiveInt,
  trackId: positiveInt,
});

const enqueueBatchSchema = v.object({
  tracks: v.pipe(v.array(enqueueTrackSchema), v.minLength(1), v.maxLength(10)),
});

const searchQuerySchema = v.object({
  q: v.optional(shortString(200), ""),
  limit: v.optional(
    v.pipe(
      v.string(),
      v.transform((value) => Number.parseInt(value, 10)),
      v.number(),
    ),
  ),
});

function loungeActor(c: Context<AppEnv>) {
  const user = c.var.user;
  if (user) {
    return { id: user.id, name: user.username || "Listener" };
  }
  return { id: 0, name: "Host" };
}

export default new Hono<AppEnv>()
  .basePath("/lounge")
  .use(requireStreamAuth, noCache)
  .get("/", (c) => {
    const actor = loungeActor(c);
    return c.json({
      lounges: loungeService.getActiveLounges(),
      current: loungeService.getLoungeForUser(actor.id),
      serverTimeMs: Date.now(),
    });
  })
  .get("/time", (c) => c.json({ serverTimeMs: Date.now() }))
  .post("/", validate("json", createLoungeSchema), (c) => {
    const actor = loungeActor(c);
    const body = c.req.valid("json");
    const lounge = loungeService.createLounge({
      hostUserId: actor.id,
      hostName: actor.name,
      hostClientId: body.hostClientId,
      playback: body.playback,
      queue: body.queue,
      guestQueueEnabled: body.guestQueueEnabled,
      guestManageQueueEnabled: body.guestManageQueueEnabled,
    });
    return c.json({ lounge }, 201);
  })
  .post("/:id/join", (c) => {
    const actor = loungeActor(c);
    const lounge = loungeService.joinAsUser(c.req.param("id"), {
      userId: actor.id,
      name: actor.name,
    });
    return c.json({ lounge });
  })
  .post("/:id/leave", (c) => {
    loungeService.leaveAsUser(c.req.param("id"), loungeActor(c).id);
    return c.json({ ok: true });
  })
  .delete("/:id", (c) => {
    loungeService.endLounge(c.req.param("id"), loungeActor(c).id);
    return c.json({ ok: true });
  })
  .post("/:id/claim", validate("json", claimHostSchema), (c) => {
    const body = c.req.valid("json");
    const lounge = loungeService.claimHostConnection(
      c.req.param("id"),
      loungeActor(c).id,
      body.hostClientId,
    );
    return c.json({ lounge });
  })
  .put("/:id/state", validate("json", updateStateSchema), (c) => {
    const body = c.req.valid("json");
    const lounge = loungeService.updateHostState(c.req.param("id"), loungeActor(c).id, body);
    return c.json({ lounge });
  })
  .patch("/:id/settings", validate("json", updateSettingsSchema), (c) => {
    const body = c.req.valid("json");
    const lounge = loungeService.updateSettings(c.req.param("id"), loungeActor(c).id, body);
    return c.json({ lounge });
  })
  .delete("/:id/participants/:participantId", (c) => {
    const lounge = loungeService.kickParticipant(
      c.req.param("id"),
      loungeActor(c).id,
      c.req.param("participantId"),
    );
    return c.json({ lounge });
  })
  .get("/:id/search", validate("query", searchQuerySchema), (c) => {
    const { q, limit } = c.req.valid("query");
    const results = loungeService.searchAsUser(
      c.req.param("id"),
      loungeActor(c).id,
      q,
      Number.isFinite(limit) ? limit : 20,
    );
    return c.json({ results });
  })
  .post("/:id/queue", validate("json", enqueueTrackSchema), (c) => {
    const body = c.req.valid("json");
    const result = loungeService.enqueueAsUser(c.req.param("id"), loungeActor(c).id, body);
    return c.json(result, 201);
  })
  .post("/:id/queue/batch", validate("json", enqueueBatchSchema), (c) => {
    const body = c.req.valid("json");
    const result = loungeService.enqueueBatchAsUser(
      c.req.param("id"),
      loungeActor(c).id,
      body.tracks,
    );
    return c.json(result, 201);
  })
  .get("/:id/stream/:entryId", validate("query", streamQuery), async (c) => {
    const resolved = loungeService.resolveUserStreamEntry(
      c.req.param("id"),
      loungeActor(c).id,
      c.req.param("entryId"),
    );
    if (!resolved) return c.json({ error: "Track not found" }, 404);
    const sent = await sendViaNode(
      c,
      streamSubsonicAudio,
      resolved.file.path,
      c.req.valid("query"),
    );
    return sent || c.json({ error: "Track file missing" }, 404);
  })
  .post("/:id/queue/reorder", validate("json", reorderQueueSchema), (c) => {
    const body = c.req.valid("json");
    const lounge = loungeService.reorderQueueAsUser(
      c.req.param("id"),
      loungeActor(c).id,
      body.entryIds,
    );
    return c.json({ lounge });
  })
  .delete("/:id/queue/:entryId", (c) => {
    const lounge = loungeService.removeQueuedTrackAsUser(
      c.req.param("id"),
      loungeActor(c).id,
      c.req.param("entryId"),
    );
    return c.json({ lounge });
  })
  .onError((error, c) => {
    if (error instanceof LoungeError) {
      return c.json({ error: error.code, message: error.message }, error.status);
    }
    throw error;
  });
