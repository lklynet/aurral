import { planLibraryAlbumResearch } from "../../../services/libraryAlbumResearchService.ts";
import { Hono } from "hono";
import * as v from "valibot";
import { libraryManager } from "../../../services/libraryManager.ts";
import { noCache } from "../../../middleware/cacheHeaders.ts";
import { requireAuth, requirePermission } from "../../../middleware/guards.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import { UUID_REGEX } from "../../../../lib/uuid.ts";
import { logger } from "../../../services/logger.ts";
import { withOwnedTracks } from "../../../services/queueTracks.ts";
import {
  libraryDownloadIssues,
  requestLibraryTrack,
} from "../../../services/libraryTrackRequests.ts";
import { requestFastYtdlpPrepare } from "../../../services/ytdlpPrepare.ts";
import { resolveAurralOwnedTrackJob } from "../../../services/libraryTrackResearchService.ts";
import { playlistOperationQueue } from "../../../services/playlists/playlistOperationQueue.ts";
import { downloadTracker } from "../../../services/downloadJobs/downloadTracker.ts";
import {
  getDownloadSourceNotConfiguredMessage,
  isAnyDownloadSourceConfigured,
} from "../../../services/downloadSourceService.ts";
import {
  DOWNLOAD_STATE_MAX_KEY_LENGTH,
  DOWNLOAD_STATE_MAX_TARGETS,
} from "../../../../lib/apiContract.ts";
import { asAppError } from "../../../../lib/errors.ts";
import { isErrorStatus, isFailure } from "../../shared/errorStatus.ts";
import { invalidateRequestsCache } from "../../requests.ts";

type ActiveTrackRow = ReturnType<
  typeof downloadTracker.getLibraryDownloadStateFor
>["tracks"][number];

function toTrackRef(row: ActiveTrackRow) {
  return {
    mbid: row.track_mbid || null,
    artistName: row.artist_name,
    trackName: row.track_name,
    albumMbid: row.album_mbid,
    albumName: row.album_name,
    status: row.status,
  };
}

function readActiveDownloads() {
  const albums = new Set<string>();
  const artists = new Set<string>();
  const tracks = downloadTracker.getActiveLibraryRefs().map((row) => {
    if (row.request_group_id) {
      if (row.album_mbid) albums.add(row.album_mbid);
      if (row.artist_mbid) artists.add(row.artist_mbid);
    }
    return toTrackRef(row);
  });
  return { albums: [...albums], artists: [...artists], tracks };
}

let activeDownloadsCache:
  | { revision: number; payload: ReturnType<typeof readActiveDownloads> }
  | undefined;

function getActiveLibraryDownloads() {
  const revision = downloadTracker.getRevision();
  if (activeDownloadsCache?.revision !== revision) {
    activeDownloadsCache = { revision, payload: readActiveDownloads() };
  }
  return activeDownloadsCache.payload;
}

const id = v.union([v.string(), v.number()]);
const text = v.optional(v.nullable(v.string()));
const count = v.optional(v.nullable(v.number()));

const downloadStateKey = v.pipe(v.string(), v.maxLength(DOWNLOAD_STATE_MAX_KEY_LENGTH));
const downloadStateTargetList = v.optional(
  v.pipe(v.array(downloadStateKey), v.maxLength(DOWNLOAD_STATE_MAX_TARGETS)),
  [],
);
const downloadStateInput = v.object({
  albums: downloadStateTargetList,
  artists: downloadStateTargetList,
  trackMbids: downloadStateTargetList,
  trackNames: downloadStateTargetList,
});

const researchInput = v.object({ albumId: v.optional(v.nullable(id)) });

const trackInput = v.object({
  artistName: text,
  trackName: text,
  albumName: text,
  artistMbid: text,
  albumMbid: text,
  releaseMbid: text,
  trackMbid: text,
  releaseYear: v.optional(v.nullable(id)),
  durationMs: count,
  trackNumber: count,
  discNumber: count,
  albumTrackCount: count,
  albumTrackTitles: v.optional(v.nullable(v.array(v.string()))),
  libraryTrackId: v.optional(v.nullable(id)),
});

const trimText = (value: string | null | undefined) => (value || "").trim();

function parseTrackDownloadInput(body: v.InferOutput<typeof trackInput>) {
  const releaseMbid = trimText(body.releaseMbid);
  return {
    artistName: trimText(body.artistName),
    trackName: trimText(body.trackName),
    albumName: trimText(body.albumName) || null,
    artistMbid: trimText(body.artistMbid) || null,
    albumMbid: trimText(body.albumMbid) || null,
    releaseMbid: UUID_REGEX.test(releaseMbid) ? releaseMbid : null,
    trackMbid: trimText(body.trackMbid) || null,
    releaseYear: String(body.releaseYear || "").trim() || null,
    durationMs: body.durationMs,
    trackNumber: body.trackNumber,
    discNumber: body.discNumber,
    albumTrackCount: body.albumTrackCount,
    albumTrackTitles: body.albumTrackTitles,
  };
}

const statusQuery = v.object({
  albumIds: v.optional(v.union([v.string(), v.array(v.string())])),
});

export default new Hono<AppEnv>()
  .basePath("/library")
  .post("/albums/:albumId/research", requireAuth, requirePermission("addAlbum"), async (c) => {
    const albumId = Number(c.req.param("albumId"));
    const plan = planLibraryAlbumResearch(albumId);
    if (!plan.owned) return c.json({ error: "Album has no available Aurral-managed tracks" }, 404);
    if (plan.skippedReasons.alreadySearching === plan.owned)
      return c.json({ error: "A search for every track of this album is already running" }, 409);
    if (!isAnyDownloadSourceConfigured()) {
      const message = getDownloadSourceNotConfiguredMessage();
      return c.json({ error: message, message }, 400);
    }
    if (!plan.queued) {
      return c.json(
        {
          success: true,
          operationId: null,
          queued: 0,
          skipped: plan.skipped,
          skippedReasons: plan.skippedReasons,
        },
        200,
      );
    }
    try {
      const result = await playlistOperationQueue.enqueuePayload(
        {
          kind: "library-album-research",
          label: `library-album-research:${albumId}`,
          albumId,
        },
        { dedupeKey: `library-album-research:${albumId}` },
      );
      return c.json(
        {
          success: true,
          operationId: result.operationId,
          queued: plan.queued,
          skipped: plan.skipped,
          skippedReasons: plan.skippedReasons,
        },
        202,
      );
    } catch (error) {
      const failure = asAppError(error);
      logger.error("library", "Failed to queue album replacement search", failure?.message);
      return c.json({ error: "Failed to queue album replacement search" }, 500);
    }
  })
  .post(
    "/downloads/tracks/:trackId/research",
    requireAuth,
    requirePermission("addAlbum"),
    validate("json", researchInput),
    async (c) => {
      const trackId = Number(c.req.param("trackId"));
      const { albumId } = c.req.valid("json");
      const sourceJob = resolveAurralOwnedTrackJob({ trackId, albumId });
      if (!sourceJob) {
        return c.json({ error: "Track is not an available Aurral-managed library track" }, 404);
      }
      if (!isAnyDownloadSourceConfigured()) {
        const message = getDownloadSourceNotConfiguredMessage();
        return c.json({ error: message, message }, 400);
      }
      if (await downloadTracker.isReplacementActive(sourceJob)) {
        return c.json({ error: "A search for this track is already running" }, 409);
      }
      try {
        const result = await playlistOperationQueue.enqueuePayload({
          kind: "library-track-research",
          label: `library-track-research:${trackId}:${albumId || "all"}`,
          trackId,
          albumId: albumId ?? null,
        });
        return c.json({ success: true, queued: true, operationId: result.operationId }, 202);
      } catch (error) {
        const failure = asAppError(error);
        logger.error("library", "Failed to queue track replacement search", failure?.message);
        return c.json(
          { error: "Failed to queue track replacement search", message: failure?.message },
          500,
        );
      }
    },
  )
  .post(
    "/downloads/tracks/:trackId/replacement-job",
    requireAuth,
    requirePermission("addAlbum"),
    validate("json", researchInput),
    async (c) => {
      const { albumId } = c.req.valid("json");
      const job = resolveAurralOwnedTrackJob({ trackId: c.req.param("trackId"), albumId });
      if (!job) {
        return c.json({ error: "Track is not an available Aurral-managed library track" }, 404);
      }
      if (await downloadTracker.isReplacementActive(job)) {
        return c.json({ error: "A search for this track is already running" }, 409);
      }
      return c.json({ id: job.id, trackName: job.trackName, artistName: job.artistName }, 200);
    },
  )
  .post(
    "/downloads/track",
    requireAuth,
    requirePermission("addAlbum"),
    validate("json", trackInput),
    async (c) => {
      const body = c.req.valid("json");
      const track = parseTrackDownloadInput(body);
      if (!track.artistName || !track.trackName) {
        return c.json({ error: "artistName and trackName are required" }, 400);
      }
      try {
        const result = await requestLibraryTrack(track, {
          libraryTrackId: body.libraryTrackId,
          user: c.var.user,
        });
        if (isFailure(result)) {
          return c.json(
            { error: result.error },
            isErrorStatus(result.statusCode) ? result.statusCode : 400,
          );
        }
        if ("alreadyOwned" in result && result.alreadyOwned) {
          return c.json({ success: true, ...result }, 200);
        }
        if (!("reused" in result && result.reused)) invalidateRequestsCache();
        return c.json({ success: true, ...result }, 202);
      } catch (error) {
        const failure = asAppError(error);
        logger.error("library", "Failed to queue track acquisition", failure?.message);
        return c.json(
          { error: "Failed to queue track acquisition", message: failure?.message },
          500,
        );
      }
    },
  )
  .post(
    "/downloads/track/prepare",
    requireAuth,
    requirePermission("addAlbum"),
    validate("json", trackInput),
    (c) => {
      const track = parseTrackDownloadInput(c.req.valid("json"));
      if (track.artistName && track.trackName) {
        requestFastYtdlpPrepare({
          artistName: track.artistName,
          trackName: track.trackName,
          albumName: track.albumName,
          albumMbid: track.albumMbid,
          artistMbid: track.artistMbid,
          trackMbid: track.trackMbid,
          releaseMbid: track.releaseMbid,
          durationMs: track.durationMs,
        });
      }
      return c.json({ ok: true }, 202);
    },
  )
  .get("/downloads/status", noCache, validate("query", statusQuery), async (c) => {
    try {
      const { albumIds } = c.req.valid("query");
      if (!albumIds) return c.json({ error: "albumIds query parameter is required" }, 400);
      const albumIdArray = Array.isArray(albumIds) ? albumIds : albumIds.split(",");
      const statuses: Record<
        string,
        Exclude<ReturnType<typeof libraryManager.getAlbumStatuses>[number], { error: string }>
      > = {};
      libraryManager.getAlbumStatuses(albumIdArray).forEach((status, index) => {
        const id = albumIdArray[index];
        if (id && !isFailure(status)) statuses[id] = status;
      });
      return c.json(statuses, 200);
    } catch (error) {
      return c.json(
        { error: "Failed to fetch download status", message: asAppError(error)?.message },
        500,
      );
    }
  })
  .get(
    "/downloads/track",
    requireAuth,
    noCache,
    validate(
      "query",
      v.object({
        artistName: v.pipe(v.string(), v.trim(), v.nonEmpty()),
        trackName: v.pipe(v.string(), v.trim(), v.nonEmpty()),
        albumName: v.optional(v.string()),
        albumMbid: v.optional(v.string()),
        artistMbid: v.optional(v.string()),
        trackMbid: v.optional(v.string()),
        durationMs: v.optional(v.pipe(v.string(), v.digits(), v.toNumber())),
      }),
    ),
    (c) => {
      const [track] = withOwnedTracks([c.req.valid("query")]);
      return c.json({ owned: track?.owned ?? null });
    },
  )
  .get("/downloads/state", requireAuth, noCache, (c) =>
    c.json({ ...getActiveLibraryDownloads(), issues: libraryDownloadIssues(c.var.user) }),
  )
  .post("/downloads/state", requireAuth, noCache, validate("json", downloadStateInput), (c) => {
    const state = downloadTracker.getLibraryDownloadStateFor(c.req.valid("json"));
    return c.json({
      albums: state.albums,
      artists: state.artists,
      tracks: state.tracks.map(toTrackRef),
      issues: libraryDownloadIssues(c.var.user, state.issues),
    });
  })
  .get("/downloads/active", noCache, (c) => {
    try {
      const { albums, artists, tracks } = getActiveLibraryDownloads();
      return c.json(
        {
          albums,
          artists,
          tracks: tracks.map(({ mbid, artistName, trackName }) => ({
            mbid,
            artistName,
            trackName,
          })),
        },
        200,
      );
    } catch (error) {
      return c.json(
        { error: "Failed to fetch active downloads", message: asAppError(error)?.message },
        500,
      );
    }
  });
