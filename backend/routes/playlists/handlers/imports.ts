import { Hono, type Context } from "hono";
import * as v from "valibot";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import {
  enqueueImportedPlaylist,
  importListFor,
  requireImportList,
  type ImportedPlaylist,
} from "../../../services/importLists/importPlaylist.ts";
import { logger, safeLogDiagnostic } from "../../../services/logger.ts";
import { findImportedPlaylist } from "../../../services/playlists/importIdentity.ts";
import { asAppError } from "../../../../lib/errors.ts";
import { getErrorStatus } from "../../shared/errorStatus.ts";
import { importSettings, requirePlaylistAccess } from "./utils.ts";
import lastfmImport from "./lastfmImport.ts";
import listenbrainzImport from "./listenbrainzImport.ts";
import spotifyImport from "./spotifyImport.ts";

const reference = {
  provider: v.string(),
  externalId: v.pipe(v.string(), v.trim(), v.nonEmpty("externalId is required")),
  externalUsername: v.nullish(v.string()),
};

const skippedCount = ({ stats }: ImportedPlaylist) =>
  (["unavailable", "podcast", "incomplete", "duplicate"] as const).reduce(
    (sum, key) => sum + Number(stats[key] || 0),
    0,
  );

async function enqueueFetchedPlaylistImport(params: {
  userId: number;
  provider: string;
  list: ReturnType<typeof requireImportList>;
  playlist: ImportedPlaylist;
  name: string;
  externalUsername: string | null | undefined;
  externalName: string | null | undefined;
  requestedInterval: number;
  syncEnabled: boolean | null | undefined;
  keepRemovedTracks: boolean | null | undefined;
}) {
  const syncIntervalHours = params.list.sync ? params.requestedInterval : 0;
  const syncEnabled = params.syncEnabled !== false && syncIntervalHours > 0;
  const identity = {
    provider: params.provider,
    externalId: params.playlist.id,
    externalUsername: params.playlist.externalUsername ?? params.externalUsername,
  };
  const existing = syncEnabled ? findImportedPlaylist(params.userId, identity) : null;
  if (existing) return { success: true, alreadyAdded: true, playlistId: existing.id };
  const result = await enqueueImportedPlaylist({
    ownerUserId: params.userId,
    name: params.name,
    sourceName: params.list.label,
    description: params.playlist.description,
    ...identity,
    externalName: (params.playlist.name || params.externalName || "").trim(),
    tracks: params.playlist.tracks,
    sourceStats: params.playlist.stats,
    artworkUrl: params.playlist.artworkUrl,
    syncEnabled,
    syncIntervalHours,
    keepRemovedTracks: params.keepRemovedTracks !== false,
  });
  if (result.alreadyQueued) {
    return { success: true, alreadyAdded: true, playlistId: result.playlistId };
  }
  return {
    success: true,
    alreadyAdded: false,
    playlistId: result.playlistId,
    tracksQueued: Number(result.tracksQueued || 0),
    queued: result.queued === true,
  };
}

function importFailed<E extends AppEnv>(
  c: Context<E>,
  error: unknown,
  details: {
    provider: string;
    action: "preview" | "import";
    stage?: string;
    playlistName?: string;
  },
) {
  const failure = asAppError(error);
  const status = getErrorStatus(error);
  const label = importListFor(details.provider)?.label;
  logger[status >= 500 ? "error" : "warn"]("playlist-import", `Playlist ${details.action} failed`, {
    ...details,
    reason: safeLogDiagnostic(error),
  });
  return c.json(
    {
      error: `Failed to ${details.action} ${label ? `${label} ` : ""}playlist`,
      message: failure?.message || "Unknown error",
      ...(failure?.code && { code: failure.code }),
    },
    status,
  );
}

export default new Hono<AppEnv>()
  .basePath("/playlists")
  .post(
    "/import/preview",
    requirePlaylistAccess,
    validate(
      "json",
      v.object({
        ...reference,
        previewLimit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100))),
      }),
    ),
    async (c) => {
      const { provider, previewLimit = 3, ...rest } = c.req.valid("json");
      try {
        const playlist = await requireImportList(provider).fetch({
          userId: c.var.user.id,
          ...rest,
        });
        return c.json(
          {
            playlist: {
              id: playlist.id,
              name: playlist.name ?? null,
            },
            trackCount: playlist.tracks.length,
            skipped: skippedCount(playlist),
            previewTracks: playlist.tracks.slice(0, previewLimit),
          },
          200,
        );
      } catch (error) {
        return importFailed(c, error, { provider, action: "preview" });
      }
    },
  )
  .post(
    "/import",
    requirePlaylistAccess,
    validate(
      "json",
      v.object({
        ...reference,
        ...importSettings,
        externalName: v.nullish(v.string()),
        maxTracks: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(5000))),
      }),
    ),
    async (c) => {
      const { provider, externalId, externalUsername, maxTracks, ...body } = c.req.valid("json");
      const requestedInterval = Number(body.syncIntervalHours ?? 24);
      if (!Number.isFinite(requestedInterval) || requestedInterval < 0) {
        return c.json({ error: "syncIntervalHours must be zero or greater" }, 400);
      }
      let stage = "fetch";
      try {
        const list = requireImportList(provider);
        const fetched = await list.fetch({ userId: c.var.user.id, externalId, externalUsername });
        const playlist =
          maxTracks !== undefined && fetched.tracks.length > maxTracks
            ? { ...fetched, tracks: fetched.tracks.slice(0, maxTracks) }
            : fetched;
        const name = body.name.trim() || playlist.name || "";
        if (!name) return c.json({ error: "name is required" }, 400);
        stage = "enqueue";
        const result = await enqueueFetchedPlaylistImport({
          userId: c.var.user.id,
          provider,
          list,
          playlist,
          name,
          externalUsername,
          externalName: body.externalName,
          requestedInterval,
          syncEnabled: body.syncEnabled,
          keepRemovedTracks: body.keepRemovedTracks,
        });
        return c.json(result, 200);
      } catch (error) {
        return importFailed(c, error, {
          provider,
          action: "import",
          stage,
          playlistName: body.name.trim() || undefined,
        });
      }
    },
  )
  .route("/", spotifyImport)
  .route("/", listenbrainzImport)
  .route("/", lastfmImport);
