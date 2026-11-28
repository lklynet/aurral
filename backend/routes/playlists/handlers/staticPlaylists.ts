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
  normalizeImportSource,
} from "../../../services/playlists/flowPlaylistConfig.ts";
import {
  dedupePlaylistTracks,
  normalizePlaylistTrack,
} from "../../../services/playlists/playlistTracks.ts";
import { playlistOperationQueue } from "../../../services/playlists/playlistOperationQueue.ts";
import { reorderStaticPlaylistTracks } from "../../../services/playlists/playlistOperations.ts";
import { syncStaticPlaylistImport } from "../../../services/importLists/importListSync.ts";
import {
  editStaticPlaylistTrack,
  type TrackEdit,
} from "../../../services/playlists/playlistTrackEdit.ts";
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
} from "./utils.ts";
import { asAppError } from "../../../../lib/errors.ts";
import { UUID_REGEX } from "../../../../lib/uuid.ts";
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
});
const playlistTracks = v.nullish(v.array(playlistTrack));

const EDITABLE_TRACK_KEYS = [
  "artistName",
  "trackName",
  "albumName",
  "artistMbid",
  "albumMbid",
  "trackMbid",
  "releaseMbid",
  "releaseYear",
  "durationMs",
  "trackNumber",
  "discNumber",
] as const;
const READ_ONLY_TRACK_KEYS = [
  "id",
  "playlistId",
  "status",
  "downloadSource",
  "createdAt",
  "final_path",
] as const;

const requiredText = (label: string) =>
  v.pipe(v.string(`${label} must be text`), v.trim(), v.nonEmpty(`${label} is required`));
const optionalText = (label: string) => v.optional(v.nullable(v.string(`${label} must be text`)));
const optionalUuid = (label: string) =>
  v.optional(
    v.nullable(
      v.pipe(
        v.string(`${label} must be a UUID`),
        v.trim(),
        v.regex(UUID_REGEX, `${label} must be a UUID`),
      ),
    ),
  );
const optionalPositiveInt = (label: string) =>
  v.optional(
    v.pipe(
      v.unknown(),
      v.transform((value) =>
        value == null || String(value).trim() === "" ? null : Math.trunc(Number(value)),
      ),
      v.nullable(
        v.pipe(
          v.number(`${label} must be a whole number`),
          v.integer(`${label} must be a whole number`),
          v.minValue(1, `${label} must be positive`),
        ),
      ),
    ),
  );
const optionalYear = v.optional(
  v.pipe(
    v.unknown(),
    v.transform((value) =>
      value == null || String(value).trim() === "" ? null : String(Math.trunc(Number(value))),
    ),
    v.nullable(v.pipe(v.string(), v.regex(/^\d{4}$/, "releaseYear must be a 4-digit year"))),
  ),
);

const trackEditInput = v.looseObject({
  artistName: v.optional(requiredText("artistName")),
  trackName: v.optional(requiredText("trackName")),
  albumName: optionalText("albumName"),
  artistMbid: optionalUuid("artistMbid"),
  albumMbid: optionalUuid("albumMbid"),
  trackMbid: optionalUuid("trackMbid"),
  releaseMbid: optionalUuid("releaseMbid"),
  releaseYear: optionalYear,
  durationMs: optionalPositiveInt("durationMs"),
  trackNumber: optionalPositiveInt("trackNumber"),
  discNumber: optionalPositiveInt("discNumber"),
});

const playlistInput = v.object({
  name: v.nullish(v.string()),
  sourceName: v.nullish(v.string(), null),
  sourceFlowId: v.nullish(v.string(), null),
  tracks: playlistTracks,
  downloadMissing: v.optional(v.boolean(), true),
});
const enabledInput = v.object({ enabled: v.boolean() });
const memberInput = v.object({ username: v.pipe(v.string(), v.trim(), v.nonEmpty()) });
const bulkInput = v.object({ jobIds: v.array(v.string()) });
const orderInput = v.object({
  jobIds: v.pipe(
    v.array(v.string()),
    v.check((ids) => new Set(ids).size === ids.length, "jobIds must not repeat"),
  ),
});
const moveInput = v.object({
  jobIds: v.array(v.string()),
  target: v.nullish(v.object({ playlistId: v.optional(v.string()), name: v.optional(v.string()) })),
});
const playlistUpdate = v.object({
  name: v.nullish(v.string()),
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

async function createStaticPlaylist<E extends AppEnv>(
  c: Context<E>,
  user: RequestUser,
  { name, sourceName, sourceFlowId, tracks, downloadMissing }: v.InferOutput<typeof playlistInput>,
) {
  const safeName = String(name || "").trim();
  const normalizedTracks = (tracks ?? []).flatMap((track) => {
    const normalized = normalizePlaylistTrack(track);
    if (!normalized) return [];
    return typeof track.path === "string" ? [{ ...normalized, path: track.path }] : [normalized];
  });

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
    sourceName,
    sourceFlowId,
    tracks: normalizedTracks,
    ownerUserId: user.id,
    downloadMissing,
  });

  return c.json({ success: true, playlistId, queued: true, operationId: result.operationId }, 200);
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
  if (!jobIds.length || jobIds.some((id) => !id.trim())) {
    return c.json({ error: "jobIds must contain at least one track ID" }, 400);
  }
  const ids = [...new Set(jobIds.map((id) => id.trim()))];
  let target = null;
  if (action === "move") {
    const targetId = requestedTarget?.playlistId?.trim() ?? "";
    const name = requestedTarget?.name?.trim() ?? "";
    if (Boolean(targetId) === Boolean(name)) {
      return c.json({ error: "Specify a destination playlist ID or name" }, 400);
    }
    if (targetId === source.id) {
      return c.json({ error: "Choose a different destination playlist" }, 400);
    }
    if (targetId && !getAccessibleStaticPlaylist(user, targetId)) {
      return c.json({ error: "Destination playlist not found" }, 404);
    }
    target = targetId ? { playlistId: targetId } : { playlistId: randomUUID(), name, create: true };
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

const isTruthyQuery = (value: string | undefined) =>
  value === "1" || value?.toLowerCase() === "true";

const updateStaticPlaylistTrack = async (c: Context<AppEnv>) => {
  const playlistId = String(c.req.param("playlistId") ?? "");
  const jobId = String(c.req.param("jobId") ?? "");
  const body: Record<string, unknown> = await c.req.json();
  const readOnly = READ_ONLY_TRACK_KEYS.filter((key) => Object.hasOwn(body, key));
  if (readOnly.length) {
    return c.json({ error: "Read-only fields", message: `Read-only: ${readOnly.join(", ")}` }, 400);
  }
  const edit: Record<string, unknown> = {};
  for (const key of EDITABLE_TRACK_KEYS) {
    if (Object.hasOwn(body, key)) edit[key] = body[key];
  }
  if (Object.keys(edit).length === 0) {
    return c.json({ error: "At least one track field is required" }, 400);
  }
  if (!getAccessibleStaticPlaylist(c.var.user, playlistId)) {
    return c.json({ error: "Playlist not found" }, 404);
  }
  try {
    const result = await editStaticPlaylistTrack({
      playlistId,
      jobId,
      edit: edit as TrackEdit,
      force: isTruthyQuery(c.req.query("force")),
    });
    if (result.kind === "missingPlaylist") return c.json({ error: "Playlist not found" }, 404);
    if (result.kind === "missingJob") return c.json({ error: "Track not found" }, 404);
    if (result.kind === "inFlight") {
      return c.json(
        {
          error: "Track is being processed",
          message: result.forceable
            ? "Pass ?force=1 to cancel the download and apply the edit"
            : "The download could not be stopped yet; retry when its cleanup finishes",
          status: result.status,
        },
        409,
      );
    }
    return c.json({ success: true, job: result.job }, 200);
  } catch (error) {
    return c.json(
      { error: "Failed to update playlist track", message: asAppError(error)?.message },
      500,
    );
  }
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
        if (!getAccessibleStaticPlaylist(c.var.user, playlistId)) {
          return c.json({ error: "Playlist not found" }, 404);
        }
        const { tracks } = c.req.valid("json");
        const normalizedTracks = Array.isArray(tracks) ? dedupePlaylistTracks(tracks) : [];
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
      return c.json({ success: true, showTrackAvailability: playlist!.showTrackAvailability }, 200);
    },
  )
  .put(
    "/:playlistId/track-order",
    requirePlaylistAccess,
    validate("json", orderInput),
    async (c) => {
      const playlistId = c.req.param("playlistId");
      if (!getAccessibleStaticPlaylist(c.var.user, playlistId)) {
        return c.json({ error: "Playlist not found" }, 404);
      }
      try {
        if (!(await reorderStaticPlaylistTracks(playlistId, c.req.valid("json").jobIds))) {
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
      return c.json({ success: true, recordHistory: playlist!.recordHistory }, 200);
    },
  )
  .put("/:playlistId", requirePlaylistAccess, validate("json", playlistUpdate), async (c) => {
    try {
      const playlistId = c.req.param("playlistId");
      const body = c.req.valid("json");
      const hasNameUpdate = Object.hasOwn(body, "name");
      const hasTracksUpdate = Object.hasOwn(body, "tracks");
      const hasImportSourceUpdate = Object.hasOwn(body, "importSource");
      if (!hasNameUpdate && !hasTracksUpdate && !hasImportSourceUpdate) {
        return c.json({ error: "At least one playlist field is required" }, 400);
      }
      const { playlist: currentPlaylist, canManage } = getManagedStaticPlaylist(
        c.var.user,
        playlistId,
      );
      if (!currentPlaylist) {
        return c.json({ error: "Playlist not found" }, 404);
      }
      if (!canManage) return ownerOnly(c);
      if (hasTracksUpdate && currentPlaylist.memberUserIds) {
        return c.json(
          { error: "Add, remove, or reorder tracks on a playlist with collaborators" },
          409,
        );
      }
      const safeName = hasNameUpdate
        ? String(body.name || "").trim()
        : String(currentPlaylist.name || "").trim();
      if (!safeName) {
        return c.json({ error: "name is required" }, 400);
      }
      const normalizedTracks = hasTracksUpdate
        ? dedupePlaylistTracks(body.tracks)
        : currentPlaylist.tracks;
      if (hasTracksUpdate && body.tracks?.length && normalizedTracks.length === 0) {
        return c.json(
          {
            error: "tracks are invalid",
            message: "Playlist update must include at least one valid track",
          },
          400,
        );
      }
      let importSource = null;
      if (hasImportSourceUpdate) {
        if (!currentPlaylist.importSource) {
          return c.json({ error: "Playlist has no import source" }, 400);
        }
        importSource = normalizeImportSource({
          ...currentPlaylist.importSource,
          ...body.importSource,
        });
        if (!importSource) {
          return c.json({ error: "importSource is invalid" }, 400);
        }
        if (importSource.syncEnabled && currentPlaylist.memberUserIds) {
          return c.json({ error: "A playlist with collaborators can't sync" }, 409);
        }
      }

      const result = await playlistOperationQueue.enqueuePayload({
        kind: "static-playlist-update",
        label: `static-playlist:${playlistId}:update`,
        playlistId,
        name: safeName,
        tracks: normalizedTracks,
        hasNameUpdate,
        hasTracksUpdate,
        hasImportSourceUpdate,
        importSource,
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
  .put(
    "/:playlistId/tracks/:jobId",
    requirePlaylistAccess,
    validate("json", trackEditInput),
    updateStaticPlaylistTrack,
  )
  .patch(
    "/:playlistId/tracks/:jobId",
    requirePlaylistAccess,
    validate("json", trackEditInput),
    updateStaticPlaylistTrack,
  )
  .delete("/:playlistId/tracks/:jobId", requirePlaylistAccess, async (c) => {
    try {
      const playlistId = c.req.param("playlistId");
      const jobId = c.req.param("jobId");
      const playlist = getAccessibleStaticPlaylist(c.var.user, playlistId);
      if (!playlist) {
        return c.json({ error: "Playlist not found" }, 404);
      }
      if (!playlist.tracks.some((track) => track.canonicalJobId === jobId)) {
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
  .post("/:playlistId/tracks/:jobId/research", requirePlaylistAccess, async (c) => {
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
  })
  .delete("/:playlistId", requirePlaylistAccess, async (c) => {
    try {
      const playlistId = c.req.param("playlistId");
      const { playlist, canManage } = getManagedStaticPlaylist(c.var.user, playlistId);
      if (!playlist) return c.json({ error: "Playlist not found" }, 404);
      if (!canManage) return ownerOnly(c);
      const deleted = await playlistOperationQueue.enqueuePayload({
        kind: "static-playlist-delete",
        label: `static-playlist:${playlistId}:delete`,
        playlistId,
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
  })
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
  });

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
  .route("/static-playlists", memberRoutes)
  .route("/static-playlists", staticPlaylistRoutes);
