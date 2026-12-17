import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import * as v from "valibot";
import { noCache } from "../middleware/cacheHeaders.ts";
import { requireAuth, requireUserAccount } from "../middleware/guards.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { validate } from "../middleware/validate.ts";
import type { ConnectCommand, ConnectQueueTrack } from "../services/playerConnectService.ts";
import { activePlugin, isCapabilityOn } from "../services/plugins/pluginStore.ts";
import { toQueueTracks } from "../services/queueTracks.ts";
import { websocketService } from "../services/websocketService.ts";

const trackIds = v.pipe(
  v.array(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
  v.minLength(1),
  v.maxLength(200),
);
const labelText = v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(120)));

const playerCommandSchema = v.variant("type", [
  v.object({ type: v.literal("play") }),
  v.object({ type: v.literal("pause") }),
  v.object({ type: v.literal("toggle_play_pause") }),
  v.object({ type: v.literal("next") }),
  v.object({ type: v.literal("previous") }),
  v.object({ type: v.literal("seek"), position: v.pipe(v.number(), v.minValue(0)) }),
  v.object({
    type: v.literal("set_volume"),
    volume: v.pipe(v.number(), v.minValue(0), v.maxValue(1)),
  }),
  v.object({ type: v.literal("set_muted"), muted: v.boolean() }),
  v.object({ type: v.literal("toggle_mute") }),
  v.object({ type: v.literal("set_shuffle"), enabled: v.boolean() }),
  v.object({ type: v.literal("toggle_shuffle") }),
  v.object({ type: v.literal("toggle_repeat") }),
  v.object({
    type: v.literal("play_tracks"),
    trackIds,
    label: labelText,
    shuffle: v.optional(v.boolean()),
  }),
  v.object({
    type: v.literal("queue_next"),
    trackIds,
    label: labelText,
  }),
  v.object({
    type: v.literal("add_to_queue"),
    trackIds,
    label: labelText,
  }),
]);

const commandBodySchema = v.object({
  deviceId: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128))),
  command: playerCommandSchema,
});

function toConnectTracks(ids: number[]): ConnectQueueTrack[] {
  return toQueueTracks(ids).map((track) => ({
    entryId: `srv-${randomUUID()}`,
    id: track.id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    src: `/api${track.streamPath}`,
    artwork: track.artworkUrl ?? null,
    artworkSource: track.artworkSource,
    streamFormat: track.streamFormat ?? null,
    durationMs: track.durationMs ?? null,
    isPreview: false,
    recordHistory: true,
    artistMbid: track.artistMbid ?? null,
    albumMbid: track.albumMbid ?? null,
    trackMbid: track.trackMbid ?? null,
    libraryTrackId: track.libraryTrackId,
    libraryAlbumId: track.libraryAlbumId,
    libraryArtistId: track.libraryArtistId ?? null,
  }));
}

function buildConnectCommand(
  input: v.InferOutput<typeof playerCommandSchema>,
): { ok: true; command: ConnectCommand } | { ok: false; error: string } {
  if (input.type === "play_tracks") {
    const tracks = toConnectTracks(input.trackIds);
    if (!tracks.length) return { ok: false, error: "None of the requested tracks are available" };
    return {
      ok: true,
      command: {
        type: "play_queue",
        tracks,
        shuffle: input.shuffle,
        source: input.label ? { type: "plugin", id: "plugin", label: input.label } : null,
      },
    };
  }
  if (input.type === "queue_next" || input.type === "add_to_queue") {
    const tracks = toConnectTracks(input.trackIds);
    if (!tracks.length) return { ok: false, error: "None of the requested tracks are available" };
    return {
      ok: true,
      command: {
        type: input.type,
        tracks,
        source: input.label ? { type: "plugin", id: "plugin", label: input.label } : null,
      },
    };
  }
  return { ok: true, command: input };
}

export default new Hono<AppEnv>()
  .basePath("/player")
  .get("/devices", requireAuth, requireUserAccount, noCache, (c) =>
    c.json({ devices: websocketService.playerConnect.getDevicesForUser(c.var.user.id) }, 200),
  )
  .get("/state", requireAuth, requireUserAccount, noCache, (c) =>
    c.json(
      { state: websocketService.playerConnect.getPlaybackSnapshotForUser(c.var.user.id) },
      200,
    ),
  )
  .post(
    "/commands",
    requireAuth,
    requireUserAccount,
    noCache,
    validate("json", commandBodySchema),
    async (c) => {
      const pluginAuth = c.var.pluginAuth;
      if (pluginAuth) {
        const plugin = activePlugin(pluginAuth.pluginId);
        if (!plugin?.manifest.playerControl || !isCapabilityOn(plugin, "playerControl")) {
          return c.json(
            {
              error: "Forbidden",
              message: "This plugin does not have playerControl permission",
            },
            403,
          );
        }
      }
      const { deviceId, command } = c.req.valid("json");
      const built = buildConnectCommand(command);
      if (!built.ok) return c.json({ error: built.error }, 400);
      const outcome = await websocketService.playerConnect.dispatchServerCommand(
        c.var.user.id,
        deviceId ?? null,
        built.command,
      );
      if (!outcome.ok) {
        return c.json(
          { error: outcome.error || "Player command failed", deviceId: outcome.deviceId },
          409,
        );
      }
      return c.json(outcome, 200);
    },
  );
