import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import * as v from "valibot";
import { libraryManager } from "../../../services/libraryManager.ts";
import { getTrackUsage } from "../../../services/library/read.ts";
import { cacheFor, noCache } from "../../../middleware/cacheHeaders.ts";
import { hasPermission } from "../../../services/auth.ts";
import { requireAdmin, requireAuth, requirePermission } from "../../../middleware/guards.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import { getAlbumTracksByAlbumMbid } from "../../../services/providers/metadataProvider.ts";
import { chooseLibraryRelease } from "../../../services/releaseResolver.ts";
import { deezerGetAlbumTracks } from "../../../services/apiClients/index.ts";
import { deezerPreviewSearchPath } from "../../../../lib/deezerPreview.ts";
import fsp from "fs/promises";
import path from "path";
import { logger } from "../../../services/logger.ts";
import {
  getLibraryForTrackIds,
  getLibraryTrackQueueIds,
} from "../../../services/libraryQueryService.ts";
import { getLibraryStars } from "../../../services/subsonicLibraryService.ts";
import { toQueueTracks } from "../../../services/queueTracks.ts";
import { LIBRARY_STATUSES } from "../../../../lib/libraryStatus.ts";
import { asAppError } from "../../../../lib/errors.ts";
import { isErrorStatus, isFailure } from "../../shared/errorStatus.ts";

const canReadAudioFile = async (filePath: string | null | undefined) => {
  if (!filePath) return false;
  try {
    const stat = await fsp.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
};

type PreviewOnlyTrack = {
  path: null;
  hasFile: false;
  size: number;
  quality: null;
  addedAt: string;
  albumId?: undefined;
  length?: number | null;
};

type TrackListEntry =
  | (Awaited<ReturnType<typeof libraryManager.getTracks>>[number] & { title?: string })
  | (Awaited<ReturnType<typeof deezerGetAlbumTracks>>[number] & PreviewOnlyTrack)
  | (PreviewOnlyTrack & {
      id: string;
      mbid: string;
      trackName: string;
      trackNumber: number;
      discNumber: number;
      releaseMbid: string | null;
      title: string;
    });

async function fetchRemoteAlbumTracks(releaseGroupMbid: string): Promise<TrackListEntry[]> {
  if (releaseGroupMbid.startsWith("dz-")) {
    const dzTracks = await deezerGetAlbumTracks(releaseGroupMbid);
    return dzTracks.map((t) => ({
      ...t,
      path: null,
      hasFile: false,
      size: 0,
      quality: null,
      addedAt: new Date().toISOString(),
    }));
  }
  try {
    const metadataTracks = await getAlbumTracksByAlbumMbid(releaseGroupMbid, {
      chooseRelease: chooseLibraryRelease,
    });
    return metadataTracks.map((track) => ({
      id: track.recordingId || track.id,
      mbid: track.recordingId || track.id,
      trackName: track.title,
      trackNumber: track.trackPosition || track.trackNumber || 0,
      discNumber: track.mediumNumber || 1,
      releaseMbid: track.releaseMbid || null,
      title: track.title,
      length: track.durationMs || null,
      path: null,
      hasFile: false,
      size: 0,
      quality: null,
      addedAt: new Date().toISOString(),
    }));
  } catch (mbError) {
    const failure = asAppError(mbError);
    logger.warn("library", `Failed to fetch tracks from metadata provider: ${failure?.message}`);
    return [];
  }
}

const requireTrackDeletion = createMiddleware<AppEnv>(async (c, next) => {
  const user = c.var.user;
  if (!hasPermission(user, "deleteTrack") && !hasPermission(user, "deleteAlbum")) {
    return c.json(
      { error: "Forbidden", message: "Permission required: deleteTrack or deleteAlbum" },
      403,
    );
  }
  await next();
});

const trackMonitoringInput = v.object({
  monitored: v.optional(v.boolean()),
  albumId: v.optional(v.union([v.number(), v.string()])),
});

const queueQuery = v.object({ page: v.optional(v.string()), pageSize: v.optional(v.string()) });

const trackQueueInput = v.object({
  kind: v.optional(v.picklist(["tracks", "albums"])),
  source: v.optional(v.string()),
  query: v.optional(v.string()),
  genre: v.optional(v.string()),
  status: v.optional(v.picklist(LIBRARY_STATUSES)),
  artistId: v.optional(v.union([v.string(), v.number()])),
  favorite: v.optional(v.boolean()),
  sort: v.optional(v.string()),
  direction: v.optional(v.string()),
  shuffle: v.optional(v.boolean()),
  offset: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100))),
  exclude: v.optional(v.pipe(v.array(v.union([v.string(), v.number()])), v.maxLength(2000))),
});

const tracksQuery = v.object({
  albumId: v.optional(v.string()),
  releaseGroupMbid: v.optional(v.string()),
  artistName: v.optional(v.string()),
  albumTitle: v.optional(v.string()),
  releaseType: v.optional(v.string()),
  releaseDate: v.optional(v.string()),
  deezerAlbumId: v.optional(v.string()),
});

export default new Hono<AppEnv>()
  .basePath("/library")
  .get("/tracks/:id/usage", requireAuth, requireTrackDeletion, noCache, (c) => {
    const usage = getTrackUsage(c.req.param("id"), c.var.user.id);
    if (!usage) return c.json({ error: "Track not found" }, 404);
    return c.json(usage, 200);
  })
  .delete("/tracks/:id", requireAuth, requireTrackDeletion, async (c) => {
    try {
      const result = await libraryManager.deleteTrack(c.req.param("id"));
      if (!result.success) {
        if (result.code === "not_found") {
          return c.json(
            { error: "Track not found", message: "The track or its file no longer exists." },
            404,
          );
        }
        if (result.code === "read_only") {
          return c.json(
            {
              error: "Read-only file",
              message:
                "This file is in a read-only folder, so Aurral did not delete it. Remove it from the folder yourself.",
            },
            409,
          );
        }
        logger.error("library", `Track deletion failed: ${result.error}`);
        return c.json({ error: "Failed to delete track", message: "Failed to delete track" }, 500);
      }
      return c.json({ success: true, message: "Track deleted successfully" }, 200);
    } catch (error) {
      logger.error("library", `Track deletion threw: ${asAppError(error)?.message}`);
      return c.json({ error: "Failed to delete track", message: "Failed to delete track" }, 500);
    }
  })
  .put(
    "/tracks/:trackId",
    requireAuth,
    requirePermission("changeMonitoring"),
    validate("json", trackMonitoringInput),
    async (c) => {
      const { monitored, albumId } = c.req.valid("json");
      try {
        const result = await libraryManager.setTrackMonitoring(c.req.param("trackId"), {
          monitored,
          albumId,
        });
        if (isFailure(result)) {
          const { error, statusCode, ...details } = result;
          return c.json({ ...details, error }, isErrorStatus(statusCode) ? statusCode : 500);
        }
        return c.json(result, 200);
      } catch (error) {
        return c.json(
          { error: "Failed to update track monitoring", message: asAppError(error)?.message },
          500,
        );
      }
    },
  )
  .get("/playback-queue", cacheFor(120), validate("query", queueQuery), async (c) => {
    const query = c.req.valid("query");
    try {
      const tracks = await libraryManager.getPlaybackQueue({
        page: Number.parseInt(query.page ?? "", 10) || 1,
        pageSize: Number.parseInt(query.pageSize ?? "", 10) || 100,
      });
      return c.json(tracks, 200);
    } catch (error) {
      return c.json(
        { error: "Failed to build playback queue", message: asAppError(error)?.message },
        500,
      );
    }
  })
  .post("/tracks/queue", requireAuth, noCache, validate("json", trackQueueInput), (c) => {
    const input = c.req.valid("json");
    const user = c.var.user;
    const { trackIds, hasMore } = getLibraryTrackQueueIds({
      kind: input.kind,
      source: input.source ?? null,
      query: input.query,
      genre: input.genre,
      status: input.status ?? null,
      artistId: input.artistId ?? null,
      sort: input.sort ?? null,
      direction: input.direction,
      userId: user.id > 0 ? user.id : null,
      favorites: input.favorite ? getLibraryStars(user).favorites : null,
      shuffle: input.shuffle === true,
      offset: input.offset ?? 0,
      limit: input.limit ?? 50,
      exclude: input.exclude ?? [],
    });
    return c.json({ tracks: toQueueTracks(trackIds), hasMore }, 200);
  })
  .get("/tracks/:id/files", requireAdmin, noCache, (c) => {
    const [track] = getLibraryForTrackIds({ ids: [c.req.param("id")] }).tracks;
    if (!track) return c.json({ error: "Track not found" }, 404);
    return c.json(
      {
        paths: track.files
          .filter((file) => file.available)
          .map((file) => file.path)
          .filter(Boolean),
      },
      200,
    );
  })
  .get("/tracks", cacheFor(120), validate("query", tracksQuery), async (c) => {
    const query = c.req.valid("query");
    try {
      const { albumId, releaseGroupMbid } = query;
      let tracks: TrackListEntry[] = [];

      if (albumId) {
        tracks = await libraryManager.getTracks(albumId);
      }

      if (tracks.length === 0 && releaseGroupMbid) {
        tracks = await fetchRemoteAlbumTracks(releaseGroupMbid);
      }

      const formatted = tracks.map((track) => ({
        ...track,
        title: track.trackName || track.title,
        trackNumber: track.trackNumber || 0,
      }));

      const tracksWithStreamState = await Promise.all(
        formatted.map(async (track) => {
          const readable = track.hasFile && (await canReadAudioFile(track.path));
          const streamAlbumId = track.albumId ?? albumId;
          const canStream = readable && Boolean(streamAlbumId);
          const streamFormat =
            canStream && track.path
              ? path.extname(track.path).replace(/^\./, "").toLowerCase()
              : null;
          return {
            ...track,
            streamPath:
              canStream && streamAlbumId
                ? `/library/file-stream/${encodeURIComponent(streamAlbumId)}/${encodeURIComponent(track.id)}`
                : null,
            streamFormat,
            path: undefined,
          };
        }),
      );

      const fallbackArtist = query.artistName?.trim() ?? "";
      return c.json(
        tracksWithStreamState.map((track) => {
          const trackTitle = String(track.title || "").trim();
          const previewArtist = fallbackArtist;
          return {
            ...track,
            preview_url:
              track.streamPath || !previewArtist || !trackTitle
                ? null
                : deezerPreviewSearchPath(previewArtist, trackTitle, track.length, {
                    title: query.albumTitle,
                    position: track.trackNumber,
                    disc: "discNumber" in track ? track.discNumber : undefined,
                  }),
          };
        }),
        200,
      );
    } catch (error) {
      return c.json({ error: "Failed to fetch tracks", message: asAppError(error)?.message }, 500);
    }
  });
