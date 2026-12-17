import { smartPlaylistRoutes } from "./smartPlaylists.ts";
import { Hono } from "hono";
import * as v from "valibot";
import {
  cleanupBulkOperations,
  getBulkOperation,
} from "../../../services/playlists/bulkOperationStore.ts";
import { captureStaticPlaylistSelection } from "../../../services/playlists/trackRemoval.ts";
import { randomUUID } from "crypto";
import {
  flowPlaylistConfig,
  isSyncedStaticPlaylist,
  normalizeImportSource,
} from "../../../services/playlists/flowPlaylistConfig.ts";
import { pinnedLibraryPath } from "../../../services/playlists/libraryTrackPin.ts";
import {
  dedupePlaylistTracks,
  normalizePlaylistTrack,
  type PlaylistTrack,
} from "../../../services/playlists/playlistTracks.ts";
import { playlistOperationQueue } from "../../../services/playlists/playlistOperationQueue.ts";
import { audioAnalysisEnabled } from "../../../config/constants.ts";
import {
  reorderStaticPlaylistTracks,
  setSmartOrganize,
} from "../../../services/playlists/playlistOperations.ts";
import { getStaticPlaylistRecommendations } from "../../../services/playlists/playlistRecommendations.ts";
import { syncStaticPlaylistImport } from "../../../services/importLists/importListSync.ts";
import { publishStaticPlaylistToListenBrainz } from "../../../services/playlists/listenbrainzPublish.ts";
import {
  addStaticPlaylistMember,
  peopleToAdd,
  removeStaticPlaylistMember,
} from "../../../services/playlists/playlistMembers.ts";
import {
  enqueueResearchTrack,
  getAccessibleStaticPlaylist,
  ownerOnly,
  requirePlaylistAccess,
  requireDownload,
} from "./utils.ts";
import { asAppError } from "../../../../lib/errors.ts";
import { hasPermission } from "../../../services/auth.ts";
import { validate } from "../../../middleware/validate.ts";
import { errorStatus } from "../../shared/errorStatus.ts";
import type { Context } from "hono";
import type { AppEnv, RequestUser } from "../../../middleware/requestUser.ts";

const text = v.nullish(v.union([v.string(), v.number()]));
const playlistTrack = v.object({
  artistName: text,
  artist: text,
  artist_name: text,
  "Artist Name(s)": text,
  trackName: text,
  title: text,
  name: text,
  track: text,
  "Track Name": text,
  albumName: text,
  album: text,
  "Album Name": text,
  artistMbid: text,
  artistId: text,
  albumMbid: text,
  releaseGroupMbid: text,
  albumId: text,
  trackMbid: text,
  recordingMbid: text,
  recordingId: text,
  mbid: text,
  releaseMbid: text,
  releaseYear: text,
  year: text,
  durationMs: text,
  trackNumber: text,
  discNumber: text,
  artistAliases: v.nullish(v.array(text)),
  reason: text,
  canonicalJobId: text,
  libraryJobId: text,
  membershipId: text,
  path: text,
  libraryTrackId: text,
  libraryAlbumId: text,
});
const playlistTracks = v.nullish(v.array(playlistTrack));

const playlistInput = v.object({
  name: v.nullish(v.string()),
  description: v.nullish(v.string()),
  sourceName: v.nullish(v.string(), null),
  sourceFlowId: v.nullish(v.string(), null),
  tracks: playlistTracks,
  downloadMissing: v.optional(v.boolean(), true),
});
const enabledInput = v.object({ enabled: v.boolean() });
const recommendationsQuery = v.object({
  refresh: v.optional(v.string()),
  limit: v.optional(v.string()),
});
const memberInput = v.object({ username: v.pipe(v.string(), v.trim(), v.nonEmpty()) });
const bulkInput = v.object({ jobIds: v.array(v.string()) });
const orderInput = v.union([
  v.object({
    jobIds: v.pipe(
      v.array(v.string()),
      v.check((ids) => new Set(ids).size === ids.length, "jobIds must not repeat"),
    ),
  }),
  v.object({
    smartOrganize: v.boolean(),
    undo: v.optional(v.object({ updatedAt: v.number(), membershipIds: v.array(v.string()) })),
  }),
]);
const moveInput = v.object({
  jobIds: v.array(v.string()),
  target: v.nullish(v.object({ playlistId: v.optional(v.string()), name: v.optional(v.string()) })),
});
const playlistUpdate = v.object({
  name: v.nullish(v.string()),
  description: v.nullish(v.string()),
  recordHistory: v.optional(v.boolean()),
  tracks: playlistTracks,
  importSource: v.nullish(
    v.object({
      provider: v.optional(v.string()),
      externalId: v.nullish(v.string()),
      externalUsername: v.nullish(v.string()),
      externalName: v.nullish(v.string()),
      syncEnabled: v.optional(v.boolean()),
      syncIntervalHours: v.nullish(v.union([v.number(), v.string()])),
      keepRemovedTracks: v.optional(v.boolean()),
    }),
  ),
});

type QueuedTrack = Partial<PlaylistTrack> & { path?: string };

const tracksToQueue = (tracks: v.InferOutput<typeof playlistTracks>) =>
  (tracks ?? []).flatMap((track): QueuedTrack[] => {
    const normalized = normalizePlaylistTrack(track);
    const pinned = pinnedLibraryPath(track);
    if (pinned) return [{ ...normalized, path: pinned }];
    if (!normalized) return [];
    return typeof track.path === "string" ? [{ ...normalized, path: track.path }] : [normalized];
  });

async function createStaticPlaylist<E extends AppEnv>(
  c: Context<E>,
  user: RequestUser,
  {
    name,
    description,
    sourceName,
    sourceFlowId,
    tracks,
    downloadMissing,
  }: v.InferOutput<typeof playlistInput>,
) {
  const safeName = String(name || "").trim();
  const normalizedTracks = tracksToQueue(tracks);

  if (!safeName) {
    return c.json({ error: "name is required" }, 400);
  }
  if (tracks?.length && normalizedTracks.length === 0) {
    return c.json({ error: "tracks are invalid", message: "Add at least one valid track" }, 400);
  }

  const playlistId = randomUUID();
  const result = await playlistOperationQueue.enqueuePayload({
    kind: "static-playlist-create",
    label: "static-playlist:create",
    playlistId,
    name: safeName,
    description,
    sourceName,
    sourceFlowId,
    tracks: normalizedTracks,
    ownerUserId: user.id,
    downloadMissing,
  });

  return c.json({ success: true, playlistId, queued: true, operationId: result.operationId }, 200);
}

const SYNCED_READ_ONLY_ERROR = "This playlist is synced. Stop syncing to edit its tracks.";

function resolveExistingBulkMoveTarget(user: RequestUser, targetId: string) {
  const targetPlaylist = getAccessibleStaticPlaylist(user, targetId);
  if (!targetPlaylist) return { error: "Destination playlist not found", status: 404 as const };
  if (isSyncedStaticPlaylist(targetPlaylist)) {
    return { error: SYNCED_READ_ONLY_ERROR, status: 409 as const };
  }
  return { target: { playlistId: targetId } };
}

function resolveBulkMoveTarget(
  user: RequestUser,
  sourceId: string,
  requestedTarget: v.InferOutput<typeof moveInput>["target"],
):
  | { error: string; status: 400 | 404 | 409 }
  | { target: { playlistId: string } | { playlistId: string; name: string; create: true } } {
  const targetId = requestedTarget?.playlistId?.trim() ?? "";
  const name = requestedTarget?.name?.trim() ?? "";
  if (Boolean(targetId) === Boolean(name)) {
    return { error: "Specify a destination playlist ID or name", status: 400 };
  }
  if (targetId === sourceId) {
    return { error: "Choose a different destination playlist", status: 400 };
  }
  if (targetId) return resolveExistingBulkMoveTarget(user, targetId);
  return { target: { playlistId: randomUUID(), name, create: true } };
}

async function enqueueBulkAction<E extends AppEnv>(
  c: Context<E>,
  user: RequestUser,
  playlistId: string,
  action: "remove" | "move",
  { jobIds, target: requestedTarget }: v.InferOutput<typeof moveInput>,
) {
  const source = getAccessibleStaticPlaylist(user, playlistId);
  if (!source) return c.json({ error: "Playlist not found" }, 404);
  if (isSyncedStaticPlaylist(source)) {
    return c.json({ error: SYNCED_READ_ONLY_ERROR }, 409);
  }
  if (!jobIds.length || jobIds.some((id) => !id.trim())) {
    return c.json({ error: "jobIds must contain at least one track ID" }, 400);
  }
  const ids = [...new Set(jobIds.map((id) => id.trim()))];
  let target = null;
  if (action === "move") {
    const resolved = resolveBulkMoveTarget(user, source.id, requestedTarget);
    if ("error" in resolved) return c.json({ error: resolved.error }, resolved.status);
    target = resolved.target;
  }
  const selections = [];
  const rejected = [];
  for (const jobId of ids) {
    const selection = captureStaticPlaylistSelection(source, jobId);
    if (selection) selections.push(selection);
    else rejected.push({ jobId, message: "Track not found in this playlist" });
  }
  if (!selections.length) return c.json({ queued: false, acceptedJobIds: [], rejected }, 200);
  const result = await playlistOperationQueue.enqueueBulkPayload({
    ownerUserId: user.id,
    sourcePlaylistId: source.id,
    action,
    target,
    selections,
  });
  return c.json(
    { ...result, acceptedJobIds: selections.map((selection) => selection.jobId), rejected },
    200,
  );
}

function resolveUpdatedTracks(
  currentPlaylist: NonNullable<ReturnType<typeof getAccessibleStaticPlaylist>>,
  body: v.InferOutput<typeof playlistUpdate>,
  hasTracksUpdate: boolean,
) {
  if (!hasTracksUpdate) return { tracks: [] };
  if (isSyncedStaticPlaylist(currentPlaylist)) {
    return { error: SYNCED_READ_ONLY_ERROR, status: 409 as const };
  }
  if (currentPlaylist.memberUserIds) {
    return {
      error: "Add, remove, or reorder tracks on a playlist with collaborators",
      status: 409 as const,
    };
  }
  const normalizedTracks = dedupePlaylistTracks(body.tracks);
  if (body.tracks?.length && normalizedTracks.length === 0) {
    return {
      error: "tracks are invalid",
      message: "Playlist update must include at least one valid track",
      status: 400 as const,
    };
  }
  return { tracks: normalizedTracks };
}

function resolveStaticPlaylistUpdate(
  currentPlaylist: NonNullable<ReturnType<typeof getAccessibleStaticPlaylist>>,
  body: v.InferOutput<typeof playlistUpdate>,
) {
  const hasNameUpdate = Object.hasOwn(body, "name");
  const hasTracksUpdate = Object.hasOwn(body, "tracks");
  const hasImportSourceUpdate = Object.hasOwn(body, "importSource");
  const tracksResult = resolveUpdatedTracks(currentPlaylist, body, hasTracksUpdate);
  if ("error" in tracksResult) {
    return {
      error: tracksResult.error,
      message: "message" in tracksResult ? tracksResult.message : undefined,
      status: tracksResult.status,
    };
  }
  const safeName = String(hasNameUpdate ? body.name || "" : currentPlaylist.name || "").trim();
  if (!safeName) return { error: "name is required", status: 400 as const };
  const importResult = resolveUpdatedImportSource(currentPlaylist, body, hasImportSourceUpdate);
  if ("error" in importResult) return { error: importResult.error, status: importResult.status };
  return {
    safeName,
    normalizedTracks: tracksResult.tracks,
    hasNameUpdate,
    hasTracksUpdate,
    hasImportSourceUpdate,
    importSource: importResult.importSource,
  };
}

function resolveUpdatedImportSource(
  currentPlaylist: NonNullable<ReturnType<typeof getAccessibleStaticPlaylist>>,
  body: v.InferOutput<typeof playlistUpdate>,
  hasImportSourceUpdate: boolean,
) {
  if (!hasImportSourceUpdate) return { importSource: null };
  if (!currentPlaylist.importSource) {
    return { error: "Playlist has no import source", status: 400 as const };
  }
  if (body.importSource == null) {
    return { importSource: null };
  }
  if (currentPlaylist.importSource.recipe || body.importSource.provider === "smart") {
    return { error: "Edit the smart playlist rules instead", status: 409 as const };
  }
  const importSource = normalizeImportSource({
    ...currentPlaylist.importSource,
    ...body.importSource,
  });
  if (!importSource) return { error: "importSource is invalid", status: 400 as const };
  if (importSource.syncEnabled && currentPlaylist.memberUserIds) {
    return { error: "A playlist with collaborators can't sync", status: 409 as const };
  }
  if (!importSource.syncEnabled) {
    return { importSource: null };
  }
  if (!isSyncedStaticPlaylist(currentPlaylist)) {
    return { error: "This playlist is no longer synced", status: 409 as const };
  }
  return { importSource };
}

const bulkActionFailed = <E extends AppEnv>(c: Context<E>, error: unknown) =>
  c.json({ error: "Failed to queue playlist action", message: asAppError(error)?.message }, 500);

const getManagedStaticPlaylist = (user: RequestUser, playlistId: string) => {
  const playlist = getAccessibleStaticPlaylist(user, playlistId);
  return {
    playlist,
    canManage: flowPlaylistConfig.canUserManageStaticPlaylist(user, playlist),
  };
};

const memberEditFailed = <E extends AppEnv>(c: Context<E>, error: unknown) => {
  const failure = asAppError(error);
  return c.json(
    { error: failure?.message || "Failed to update collaborators" },
    errorStatus(failure),
  );
};

const staticPlaylistRoutes = new Hono<AppEnv>()
  .post(
    "/:playlistId/track-removals",
    requirePlaylistAccess,
    validate("json", bulkInput),
    async (c) => {
      try {
        return await enqueueBulkAction(
          c,
          c.var.user,
          c.req.param("playlistId"),
          "remove",
          c.req.valid("json"),
        );
      } catch (error) {
        return bulkActionFailed(c, error);
      }
    },
  )
  .post(
    "/:playlistId/track-moves",
    requirePlaylistAccess,
    validate("json", moveInput),
    async (c) => {
      try {
        return await enqueueBulkAction(
          c,
          c.var.user,
          c.req.param("playlistId"),
          "move",
          c.req.valid("json"),
        );
      } catch (error) {
        return bulkActionFailed(c, error);
      }
    },
  )
  .get("/:playlistId/operations/:operationId", requirePlaylistAccess, (c) => {
    try {
      const playlistId = c.req.param("playlistId");
      cleanupBulkOperations();
      const record = getBulkOperation(c.req.param("operationId"));
      if (
        !record ||
        record.ownerUserId !== c.var.user.id ||
        record.sourcePlaylistId !== playlistId ||
        !getAccessibleStaticPlaylist(c.var.user, playlistId)
      ) {
        return c.json({ error: "Playlist operation not found" }, 404);
      }
      return c.json(
        {
          operationId: record.operationId,
          state: record.state,
          action: record.action,
          outcomes: record.outcomes,
          targetPlaylistId: record.target?.playlistId || null,
          message: record.message || null,
        },
        200,
      );
    } catch (error) {
      return c.json(
        { error: "Failed to read playlist operation", message: asAppError(error)?.message },
        500,
      );
    }
  })
  .get(
    "/:playlistId/recommendations",
    requirePlaylistAccess,
    validate("query", recommendationsQuery),
    async (c) => {
      try {
        const playlistId = c.req.param("playlistId");
        const playlist = getAccessibleStaticPlaylist(c.var.user, playlistId);
        if (!playlist) {
          return c.json({ error: "Playlist not found" }, 404);
        }
        const query = c.req.valid("query");
        const refresh = query.refresh === "1" || query.refresh === "true";
        const parsedLimit = Number(query.limit);
        const result = await getStaticPlaylistRecommendations(c.var.user.id, playlist, {
          refresh,
          ...(Number.isFinite(parsedLimit) && parsedLimit > 0 && { limit: parsedLimit }),
        });
        return c.json(result, 200);
      } catch (error) {
        return c.json(
          {
            error: "Failed to load playlist recommendations",
            message: asAppError(error)?.message,
          },
          500,
        );
      }
    },
  )
  .post("/", requirePlaylistAccess, validate("json", playlistInput), async (c) => {
    try {
      return await createStaticPlaylist(c, c.var.user, c.req.valid("json"));
    } catch (error) {
      return c.json(
        { error: "Failed to create playlist", message: asAppError(error)?.message },
        500,
      );
    }
  })
  .post(
    "/:playlistId/tracks",
    requirePlaylistAccess,
    validate("json", v.object({ tracks: playlistTracks })),
    async (c) => {
      try {
        const playlistId = c.req.param("playlistId");
        const playlist = getAccessibleStaticPlaylist(c.var.user, playlistId);
        if (!playlist) {
          return c.json({ error: "Playlist not found" }, 404);
        }
        if (isSyncedStaticPlaylist(playlist)) {
          return c.json({ error: SYNCED_READ_ONLY_ERROR }, 409);
        }
        const { tracks } = c.req.valid("json");
        const normalizedTracks = tracksToQueue(tracks);
        if (tracks?.length && normalizedTracks.length === 0) {
          return c.json(
            { error: "tracks are invalid", message: "Add at least one valid track" },
            400,
          );
        }
        if (normalizedTracks.length === 0) {
          return c.json(
            { error: "tracks are required", message: "Add at least one valid track" },
            400,
          );
        }

        const result = await playlistOperationQueue.enqueuePayload({
          kind: "static-playlist-append-tracks",
          label: `static-playlist:${playlistId}:tracks:add`,
          playlistId,
          tracks: normalizedTracks,
          actorUserId: c.var.user.id,
        });

        return c.json(
          { success: true, playlistId, queued: true, operationId: result.operationId },
          200,
        );
      } catch (error) {
        return c.json(
          { error: "Failed to add playlist tracks", message: asAppError(error)?.message },
          500,
        );
      }
    },
  )
  .put(
    "/:playlistId/track-availability",
    requirePlaylistAccess,
    validate("json", enabledInput),
    (c) => {
      const playlistId = c.req.param("playlistId");
      const { playlist: current, canManage } = getManagedStaticPlaylist(c.var.user, playlistId);
      if (!current) return c.json({ error: "Playlist not found" }, 404);
      if (!canManage) return ownerOnly(c);
      const playlist = flowPlaylistConfig.updateStaticPlaylist(playlistId, {
        showTrackAvailability: c.req.valid("json").enabled,
      });
      if (!playlist) return c.json({ error: "Playlist not found" }, 404);
      return c.json({ success: true, showTrackAvailability: playlist.showTrackAvailability }, 200);
    },
  )
  .put(
    "/:playlistId/track-order",
    requirePlaylistAccess,
    validate("json", orderInput),
    async (c) => {
      const playlistId = c.req.param("playlistId");
      const playlist = getAccessibleStaticPlaylist(c.var.user, playlistId);
      if (!playlist) {
        return c.json({ error: "Playlist not found" }, 404);
      }
      if (isSyncedStaticPlaylist(playlist)) {
        return c.json({ error: SYNCED_READ_ONLY_ERROR }, 409);
      }
      try {
        const order = c.req.valid("json");
        if ("smartOrganize" in order) {
          if (!flowPlaylistConfig.canUserManageStaticPlaylist(c.var.user, playlist))
            return ownerOnly(c);
          if (order.smartOrganize && !audioAnalysisEnabled)
            return c.json({ error: "Audio analysis is off" }, 409);
          const result = await setSmartOrganize(playlistId, order.smartOrganize, order.undo);
          if (!result) return c.json({ error: "Playlist not found" }, 404);
          if ("conflict" in result)
            return c.json({ error: "The playlist has changed. Refresh and try again." }, 409);
          return c.json(result, 200);
        }
        if (!(await reorderStaticPlaylistTracks(playlistId, order.jobIds))) {
          return c.json({ error: "Playlist not found" }, 404);
        }
        return c.json({ success: true }, 200);
      } catch (error) {
        return c.json(
          { error: "Failed to reorder playlist", message: asAppError(error)?.message },
          500,
        );
      }
    },
  )
  .put(
    "/:playlistId/record-history",
    requirePlaylistAccess,
    validate("json", enabledInput),
    (c) => {
      const playlistId = c.req.param("playlistId");
      const { playlist: current, canManage } = getManagedStaticPlaylist(c.var.user, playlistId);
      if (!current) return c.json({ error: "Playlist not found" }, 404);
      if (!canManage) return ownerOnly(c);
      const playlist = flowPlaylistConfig.updateStaticPlaylist(playlistId, {
        recordHistory: c.req.valid("json").enabled,
      });
      if (!playlist) return c.json({ error: "Playlist not found" }, 404);
      return c.json({ success: true, recordHistory: playlist.recordHistory }, 200);
    },
  )
  .put("/:playlistId", requirePlaylistAccess, validate("json", playlistUpdate), async (c) => {
    try {
      const playlistId = c.req.param("playlistId");
      const body = c.req.valid("json");
      if (!Object.keys(body).length) {
        return c.json({ error: "At least one playlist field is required" }, 400);
      }
      const { playlist: currentPlaylist, canManage } = getManagedStaticPlaylist(
        c.var.user,
        playlistId,
      );
      if (!currentPlaylist) return c.json({ error: "Playlist not found" }, 404);
      if (!canManage) return ownerOnly(c);
      const resolved = resolveStaticPlaylistUpdate(currentPlaylist, body);
      if ("error" in resolved) {
        return c.json(
          "message" in resolved && resolved.message
            ? { error: resolved.error, message: resolved.message }
            : { error: resolved.error },
          resolved.status,
        );
      }

      const result = await playlistOperationQueue.enqueuePayload({
        kind: "static-playlist-update",
        label: `static-playlist:${playlistId}:update`,
        playlistId,
        name: resolved.safeName,
        description: body.description,
        recordHistory: body.recordHistory,
        tracks: resolved.normalizedTracks,
        hasNameUpdate: resolved.hasNameUpdate,
        hasTracksUpdate: resolved.hasTracksUpdate,
        hasImportSourceUpdate: resolved.hasImportSourceUpdate,
        importSource: resolved.importSource,
      });
      return c.json(
        { success: true, playlistId, queued: true, operationId: result.operationId },
        200,
      );
    } catch (error) {
      return c.json(
        { error: "Failed to update playlist", message: asAppError(error)?.message },
        500,
      );
    }
  })
  .delete("/:playlistId/tracks/:jobId", requirePlaylistAccess, async (c) => {
    try {
      const playlistId = c.req.param("playlistId");
      const jobId = c.req.param("jobId");
      const playlist = getAccessibleStaticPlaylist(c.var.user, playlistId);
      if (!playlist) {
        return c.json({ error: "Playlist not found" }, 404);
      }
      if (isSyncedStaticPlaylist(playlist)) {
        return c.json({ error: SYNCED_READ_ONLY_ERROR }, 409);
      }
      if (
        !playlist.tracks.some((track) => (track.canonicalJobId || track.membershipId) === jobId)
      ) {
        return c.json({ error: "Track not found" }, 404);
      }
      const result = await playlistOperationQueue.enqueuePayload({
        kind: "static-playlist-delete-track",
        label: `static-playlist:${playlistId}:track:${jobId}:delete`,
        playlistId,
        jobId,
      });

      return c.json(
        {
          success: true,
          playlistId,
          removedJobId: jobId,
          queued: true,
          operationId: result.operationId,
        },
        200,
      );
    } catch (error) {
      return c.json(
        { error: "Failed to remove playlist track", message: asAppError(error)?.message },
        500,
      );
    }
  })
  .post(
    "/:playlistId/tracks/:jobId/research",
    requirePlaylistAccess,
    requireDownload,
    async (c) => {
      try {
        return await enqueueResearchTrack(
          c,
          c.var.user,
          c.req.param("playlistId"),
          c.req.param("jobId"),
          "static-playlist",
        );
      } catch (error) {
        return c.json(
          { error: "Failed to re-search playlist track", message: asAppError(error)?.message },
          500,
        );
      }
    },
  )
  .delete(
    "/:playlistId",
    requirePlaylistAccess,
    validate("query", v.object({ deleteTracks: v.optional(v.string()) })),
    async (c) => {
      try {
        const playlistId = c.req.param("playlistId");
        const { playlist, canManage } = getManagedStaticPlaylist(c.var.user, playlistId);
        if (!playlist) return c.json({ error: "Playlist not found" }, 404);
        if (!canManage) return ownerOnly(c);
        const deleteTracks =
          !playlist.importSource?.recipe && c.req.valid("query").deleteTracks === "true";
        if (
          deleteTracks &&
          !hasPermission(c.var.user, "deleteTrack") &&
          !hasPermission(c.var.user, "deleteAlbum")
        ) {
          return c.json(
            { error: "Forbidden", message: "Permission required: deleteTrack or deleteAlbum" },
            403,
          );
        }
        const deleted = await playlistOperationQueue.enqueuePayload({
          kind: "static-playlist-delete",
          label: `static-playlist:${playlistId}:delete`,
          playlistId,
          dropFiles: deleteTracks,
        });
        return c.json(
          { success: true, playlistId, queued: true, operationId: deleted.operationId },
          200,
        );
      } catch (error) {
        return c.json(
          { error: "Failed to delete playlist", message: asAppError(error)?.message },
          500,
        );
      }
    },
  )
  .post("/:playlistId/sync", requirePlaylistAccess, async (c) => {
    try {
      const { playlist, canManage } = getManagedStaticPlaylist(
        c.var.user,
        c.req.param("playlistId"),
      );
      if (!playlist) {
        return c.json({ error: "Playlist not found" }, 404);
      }
      if (!canManage) return ownerOnly(c);
      if (playlist.memberUserIds) {
        return c.json({ error: "A playlist with collaborators can't sync" }, 409);
      }
      if (!isSyncedStaticPlaylist(playlist)) {
        return c.json({ error: "This playlist is not synced" }, 409);
      }
      const result = await syncStaticPlaylistImport({
        playlistId: playlist.id,
        user: c.var.user,
        force: true,
      });
      return c.json({ success: true, ...result }, 200);
    } catch (error) {
      const failure = asAppError(error);
      return c.json(
        { error: "Failed to sync playlist", message: failure?.message || "Unknown error" },
        errorStatus(failure),
      );
    }
  })
  .post(
    "/:playlistId/publish-listenbrainz",
    requirePlaylistAccess,
    validate("json", v.optional(v.object({ public: v.optional(v.boolean()) }), {})),
    async (c) => {
      const playlist = getAccessibleStaticPlaylist(c.var.user, c.req.param("playlistId"));
      if (!playlist) return c.json({ error: "Playlist not found" }, 404);
      const body = c.req.valid("json");
      try {
        const result = await publishStaticPlaylistToListenBrainz(c.var.user.id, playlist, {
          isPublic: body.public ?? false,
        });
        return c.json({ success: true as const, ...result }, 200);
      } catch (error) {
        const failure = asAppError(error);
        return c.json(
          {
            error: "Failed to publish playlist to ListenBrainz",
            message: failure?.message || "Unknown error",
          },
          errorStatus(failure),
        );
      }
    },
  );

const memberRoutes = new Hono<AppEnv>()
  .get("/:playlistId/people", requirePlaylistAccess, (c) => {
    const { playlist, canManage } = getManagedStaticPlaylist(c.var.user, c.req.param("playlistId"));
    if (!playlist) return c.json({ error: "Playlist not found" }, 404);
    if (!canManage) return ownerOnly(c);
    try {
      return c.json({ people: peopleToAdd(playlist) }, 200);
    } catch (error) {
      return memberEditFailed(c, error);
    }
  })
  .post("/:playlistId/members", requirePlaylistAccess, validate("json", memberInput), async (c) => {
    const { playlist, canManage } = getManagedStaticPlaylist(c.var.user, c.req.param("playlistId"));
    if (!playlist) return c.json({ error: "Playlist not found" }, 404);
    if (!canManage) return ownerOnly(c);
    try {
      const members = await addStaticPlaylistMember(playlist.id, c.req.valid("json").username);
      return c.json({ members }, 200);
    } catch (error) {
      return memberEditFailed(c, error);
    }
  })
  .delete("/:playlistId/members/:userId", requirePlaylistAccess, async (c) => {
    const { playlist, canManage } = getManagedStaticPlaylist(c.var.user, c.req.param("playlistId"));
    if (!playlist) return c.json({ error: "Playlist not found" }, 404);
    const userId = Number(c.req.param("userId"));
    if (!canManage && userId !== c.var.user.id) return ownerOnly(c);
    try {
      const members = await removeStaticPlaylistMember(playlist.id, userId);
      return c.json({ members }, 200);
    } catch (error) {
      return memberEditFailed(c, error);
    }
  });

export default new Hono<AppEnv>()
  .basePath("/playlists")
  .route("/smart-playlists", smartPlaylistRoutes)
  .route("/static-playlists", memberRoutes)
  .route("/static-playlists", staticPlaylistRoutes);
