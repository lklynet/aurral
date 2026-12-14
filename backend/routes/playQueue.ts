import { extname } from "node:path";
import { Hono } from "hono";
import * as v from "valibot";
import { noCache } from "../middleware/cacheHeaders.ts";
import { requireAuth, requireUserAccount } from "../middleware/guards.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { validate } from "../middleware/validate.ts";
import type { DownloadJob } from "../services/downloadJobs/downloadTracker.ts";
import { libraryTagsByPath } from "../services/libraryTrackLookup.ts";
import { canAccessJob } from "../services/downloadJobs/jobAccess.ts";
import { downloadTracker } from "../services/downloadJobs/downloadTracker.ts";
import { flowPlaylistConfig } from "../services/playlists/flowPlaylistConfig.ts";
import { resolveDirectLibraryPlaylistTrack } from "../services/playlists/playlistJobs.ts";
import { clearPlayerQueue, getPlayerQueue, savePlayerQueue } from "../services/playQueueService.ts";
import { entryForStreamPath } from "../services/queueEntry.ts";
import { toQueueTracks } from "../services/queueTracks.ts";
import { queueEntryForStableId } from "../services/subsonicLibraryService.ts";

const MAX_ENTRIES = 1000;

const device = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(100));

const playQueueInput = v.object({
  streamPaths: v.pipe(v.array(v.pipe(v.string(), v.maxLength(500))), v.maxLength(MAX_ENTRIES)),
  current: v.pipe(v.number(), v.integer(), v.minValue(0)),
  positionMs: v.pipe(v.number(), v.integer(), v.minValue(0)),
  device,
});

const stableId = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(500));

const resolveQueueInput = v.object({
  refs: v.pipe(
    v.array(v.nullable(v.object({ songId: v.optional(stableId), jobId: v.optional(stableId) }))),
    v.maxLength(MAX_ENTRIES),
  ),
});

type ResolvedEntry = ReturnType<typeof queueEntryForStableId> | undefined;

function entryTrackId(entry: ResolvedEntry) {
  return entry && "trackId" in entry ? entry.trackId : null;
}

function directLibraryTrackId(user: AppEnv["Variables"]["user"], membershipId: string) {
  const direct = resolveDirectLibraryPlaylistTrack(membershipId);
  const playlist = direct ? flowPlaylistConfig.getStaticPlaylist(direct.playlistId) : null;
  if (!direct || !playlist || !flowPlaylistConfig.canUserAccessStaticPlaylist(user, playlist)) {
    return null;
  }
  return direct.trackId;
}

function resolvedQueueTracks(
  user: AppEnv["Variables"]["user"],
  refs: ({ songId?: string; jobId?: string } | null)[],
) {
  const entries = refs.map((ref) => (ref?.songId ? queueEntryForStableId(user, ref.songId) : null));
  const jobIds = [...new Set(refs.flatMap((ref) => (ref?.jobId ? [ref.jobId] : [])))];
  const jobs = downloadTracker.getJobs(jobIds);
  const directTrackIds = new Map<string, number>();
  for (const jobId of jobIds) {
    if (jobs.has(jobId)) continue;
    const trackId = directLibraryTrackId(user, jobId);
    if (trackId != null) directTrackIds.set(jobId, trackId);
  }
  const trackIds: number[] = [];
  for (const entry of entries) {
    const trackId = entryTrackId(entry);
    if (trackId != null) trackIds.push(trackId);
  }
  trackIds.push(...directTrackIds.values());
  const library = new Map(
    toQueueTracks(trackIds).map((track) => [String(track.libraryTrackId), track] as const),
  );
  const jobTags = libraryTagsByPath([...jobs.values()].map((job) => job.finalPath));
  const jobTrack = (job: DownloadJob | null | undefined) => {
    if (!job || job.status !== "done" || !canAccessJob(user, job)) return null;
    return jobQueueTrack(job, job.finalPath ? jobTags.get(job.finalPath) : undefined);
  };
  const directTrack = (membershipId: string, trackId: number) => {
    const track = library.get(String(trackId));
    if (!track) return null;
    return { ...track, streamPath: `/playlists/stream/${encodeURIComponent(membershipId)}` };
  };
  const tracks = refs.map((ref, index) => {
    const trackId = entryTrackId(entries[index]);
    const track = trackId == null ? undefined : library.get(String(trackId));
    if (track) return track;
    const jobId = ref?.jobId;
    if (!jobId) return null;
    const directId = directTrackIds.get(jobId);
    return directId == null ? jobTrack(jobs.get(jobId)) : directTrack(jobId, directId);
  });
  return { tracks };
}

type LibraryPathTag = ReturnType<typeof libraryTagsByPath> extends Map<string, infer T> ? T : never;

const libraryTagFields = (job: DownloadJob, tag: LibraryPathTag | undefined) => {
  if (tag) {
    return {
      title: tag.trackName,
      artist: tag.artistName,
      album: tag.albumName,
      libraryTrackId: tag.libraryTrackId,
      libraryAlbumId: tag.libraryAlbumId,
      libraryArtistId: tag.libraryArtistId,
      artworkUrl: `/api/library/artwork/album/${tag.libraryAlbumId}`,
      artworkSource: "album" as const,
    };
  }
  return {
    title: job.trackName || "Unknown Track",
    artist: job.artistName || "Unknown Artist",
    album: job.albumName || "Unknown Album",
    libraryTrackId: null,
    libraryAlbumId: null,
    libraryArtistId: null,
    artworkUrl: null,
    artworkSource: null,
  };
};

const jobQueueTrack = (job: DownloadJob, libraryTag?: LibraryPathTag) => ({
  id: String(job.id),
  streamPath: `/playlists/stream/${encodeURIComponent(job.id)}`,
  streamFormat:
    extname(job.finalPath || "")
      .slice(1)
      .toLowerCase() || null,
  quality: null,
  durationMs: job.durationMs ?? null,
  artistMbid: job.artistMbid ?? null,
  albumMbid: job.albumMbid ?? null,
  trackMbid: job.trackMbid ?? null,
  ...libraryTagFields(job, libraryTag),
});

export default new Hono<AppEnv>()
  .basePath("/play-queue")
  .use(requireAuth, requireUserAccount, noCache)
  .get("/", (c) => {
    const saved = getPlayerQueue(c.var.user);
    if (!saved) return c.json({ queue: null }, 200);
    const library = new Map(
      toQueueTracks(saved.entries.flatMap((entry) => entry?.trackId ?? [])).map((track) => [
        track.libraryTrackId,
        track,
      ]),
    );
    const jobTags = libraryTagsByPath(saved.entries.map((entry) => entry?.job?.finalPath));
    const tracks = saved.entries.flatMap((entry, index) => {
      const track = entry?.job
        ? jobQueueTrack(
            entry.job,
            entry.job.finalPath ? jobTags.get(entry.job.finalPath) : undefined,
          )
        : entry?.trackId != null && library.get(entry.trackId);
      return track ? [{ track, index }] : [];
    });
    if (!tracks.length) return c.json({ queue: null }, 200);
    const current = tracks.findIndex(({ index }) => index === saved.current);
    return c.json(
      {
        queue: {
          changed: saved.changed,
          changedBy: saved.changedBy,
          tracks: tracks.map(({ track }) => track),
          currentIndex: Math.max(0, current),
          positionMs: current < 0 ? 0 : saved.positionMs,
        },
      },
      200,
    );
  })
  .put("/", validate("json", playQueueInput), (c) => {
    const { streamPaths, ...queue } = c.req.valid("json");
    const changed = savePlayerQueue(c.var.user, {
      ...queue,
      entries: streamPaths.map(entryForStreamPath),
    });
    return c.json({ changed: changed ?? null }, 200);
  })
  .post("/resolve", validate("json", resolveQueueInput), (c) => {
    const { refs } = c.req.valid("json");
    return c.json(resolvedQueueTracks(c.var.user, refs), 200);
  })
  .delete(
    "/",
    validate(
      "json",
      v.object({ device, changed: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0)), 0) }),
    ),
    (c) => {
      const { device, changed } = c.req.valid("json");
      clearPlayerQueue(c.var.user, device, changed);
      return c.body(null, 204);
    },
  );
