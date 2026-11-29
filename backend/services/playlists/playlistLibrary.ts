import fs from "node:fs/promises";
import { db } from "../../config/db-sqlite.ts";
import { asAppError } from "../../../lib/errors.ts";
import { recordTrackJobQueued } from "../aurralHistoryService.ts";
import { cancelTrackDownload, cancelTrackDownloads } from "../albumJobs.ts";
import {
  downloadTracker,
  type DownloadJob,
  type JobCause,
} from "../downloadJobs/downloadTracker.ts";
import { downloadWorker } from "../downloadJobs/downloadWorker.ts";
import {
  fileExists,
  jobDownloadedItsFile,
  reuseTrackForPlaylist,
} from "../downloadJobs/fileReuse.ts";
import { removeLibraryMediaFiles } from "../libraryMediaStore.ts";
import { removeSidecars } from "../libraryFiles/fileTransfer.ts";
import { classifyLibraryFileQuality } from "../qualityProfile.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import type { ArtistMatchFields } from "../../../lib/artistMatch.ts";
import type {
  LibraryAlbumTracksRow,
  LibraryMediaFilesRow,
  LibraryTracksRow,
} from "../../db/rows.ts";
import { logger } from "../logger.ts";
import { filterBlockedArtistsForUser } from "../discovery/feedback.ts";
import { flowPlaylistConfig, invalidateFlowPlaylistConfigCache } from "./flowPlaylistConfig.ts";
import {
  buildCoreTrackIdentity,
  normalizePlaylistTrack,
  tracksShareMembership,
  type PlaylistTrack,
} from "./playlistTracks.ts";

const LIBRARY = "library";

const STATUS_RANK: Partial<Record<DownloadJob["status"], number>> = {
  downloading: 0,
  pending: 1,
  blocked: 2,
  done: 3,
  saved: 4,
  failed: 5,
};

const starredFileStmt = db.prepare<[string], { 1: number }>(`
  SELECT 1 FROM library_media_files AS media
  JOIN library_tracks AS track ON track.id = media.track_id
  JOIN subsonic_stars AS star ON star.entity_kind = 'song' AND star.entity_key = track.identity_key
  WHERE media.path = ?
  LIMIT 1
`);

const songPathsStmt = db.prepare<[string], { path: string }>(`
  SELECT media.path FROM library_media_files AS media
  JOIN library_tracks AS track ON track.id = media.track_id
  WHERE track.identity_key = ?
`);

const isLibraryJob = (job: DownloadJob | null): job is DownloadJob =>
  job?.playlistType === LIBRARY && !job.upgradeForJobId;

function libraryJobIndex() {
  const index = new Map<string, DownloadJob[]>();
  for (const job of downloadTracker.getAll()) {
    if (!isLibraryJob(job) || STATUS_RANK[job.status] === undefined) continue;
    const key = buildCoreTrackIdentity(job);
    if (key) index.set(key, [...(index.get(key) ?? []), job]);
  }
  return index;
}

const bestLibraryJob = (index: Map<string, DownloadJob[]>, track: PlaylistTrack) =>
  (index.get(buildCoreTrackIdentity(track)) ?? [])
    .filter(
      (job) =>
        tracksShareMembership(job, track) &&
        !(job.trackMbid && track.trackMbid && job.trackMbid !== track.trackMbid),
    )
    .sort((a, b) => (STATUS_RANK[a.status] ?? 9) - (STATUS_RANK[b.status] ?? 9))[0] ?? null;

function keepFor(job: DownloadJob, startedByPlaylist: string | null) {
  if (job.startedByPlaylist && job.startedByPlaylist !== startedByPlaylist)
    downloadTracker.setStartedByPlaylist(job.id, null);
}

const canRequeue = (job: DownloadJob) => job.status === "saved" || job.status === "failed";

const requeue = (job: DownloadJob, cause: JobCause) =>
  (job.status === "saved" && downloadTracker.setPending(job.id, null, { cause })) ||
  (job.status === "failed" &&
    downloadTracker.setPending(job.id, "Requested again", { asRetryCycle: true, cause }));

async function createLibraryJob(
  track: PlaylistTrack,
  { startedByPlaylist, cause }: { startedByPlaylist: string | null; cause: JobCause },
) {
  const jobId = downloadTracker.addJob(track, LIBRARY, { saved: true, cause });
  if (!jobId) return null;
  try {
    const reuse = await reuseTrackForPlaylist(track, LIBRARY, {
      downloadRoot: downloadWorker.downloadRoot,
      existingJobId: jobId,
      targetPlaylistType: LIBRARY,
      skipHistory: true,
    });
    if (reuse.reused) return { jobId, reused: true };
  } catch (error) {
    logger.warn("playlists", "Track reuse failed; queueing a download", {
      artist: track.artistName,
      track: track.trackName,
      error: asAppError(error)?.message,
    });
  }
  if (startedByPlaylist) downloadTracker.setStartedByPlaylist(jobId, startedByPlaylist);
  return { jobId, reused: false };
}

export function keepInLibrary(track: Parameters<typeof buildCoreTrackIdentity>[0]) {
  for (const job of libraryJobIndex().get(buildCoreTrackIdentity(track)) ?? []) {
    if (job.startedByPlaylist && tracksShareMembership(job, track))
      downloadTracker.setStartedByPlaylist(job.id, null);
  }
}

export function keepSongsInLibrary(songKeys: string[]) {
  const paths = new Set(songKeys.flatMap((key) => songPathsStmt.all(key).map((row) => row.path)));
  if (!paths.size) return;
  for (const job of downloadTracker.getAll()) {
    if (job.startedByPlaylist && job.finalPath && paths.has(job.finalPath))
      downloadTracker.setStartedByPlaylist(job.id, null);
  }
}

// Downloads start in the same transaction that saves what links them, so an
// attempt that dies first leaves saved jobs a retry reuses.
export async function linkTracksToLibrary(
  tracks: PlaylistTrack[],
  { startedByPlaylist, download = true }: { startedByPlaylist: string | null; download?: boolean },
) {
  const cause: JobCause = startedByPlaylist
    ? { kind: "playlist", playlistId: startedByPlaylist }
    : { kind: "request", playlistId: null };
  const index = libraryJobIndex();
  const linked: PlaylistTrack[] = [];
  const queued = new Set<string>();
  const reusedJobIds: string[] = [];
  const createdJobIds: string[] = [];
  try {
    for (const track of tracks) {
      const referenced = downloadTracker.getJob(track.canonicalJobId);
      const existing =
        isLibraryJob(referenced) && tracksShareMembership(referenced, track)
          ? referenced
          : bestLibraryJob(index, track);
      if (existing) {
        keepFor(existing, startedByPlaylist);
        if (download && existing !== referenced && canRequeue(existing)) queued.add(existing.id);
        reusedJobIds.push(existing.id);
        linked.push({ ...track, canonicalJobId: existing.id });
        continue;
      }
      const created = await createLibraryJob(track, { startedByPlaylist, cause });
      if (!created) {
        linked.push(track);
        continue;
      }
      createdJobIds.push(created.jobId);
      if (created.reused) reusedJobIds.push(created.jobId);
      else if (download) queued.add(created.jobId);
      const job = downloadTracker.getJob(created.jobId);
      if (job) {
        const key = buildCoreTrackIdentity(job);
        index.set(key, [...(index.get(key) ?? []), job]);
      }
      linked.push({ ...track, canonicalJobId: created.jobId });
    }
  } catch (error) {
    await discardLibraryJobs(createdJobIds);
    throw error;
  }
  const queuedJobIds = [...queued];
  return {
    tracks: linked,
    queuedJobIds,
    reusedJobIds,
    createdJobIds,
    commit<T>(save: () => T) {
      try {
        return db.transaction(() => {
          const saved = save();
          if (saved === null) return saved;
          for (const id of queuedJobIds) {
            const job = downloadTracker.getJob(id);
            if (job && requeue(job, cause)) recordTrackJobQueued(downloadTracker.getJob(id));
          }
          return saved;
        })();
      } catch (error) {
        invalidateFlowPlaylistConfigCache();
        downloadTracker.reconcileCommittedJobs();
        throw error;
      }
    },
  };
}

function wantedElsewhere(job: DownloadJob, playlistId: string) {
  if (job.startedByPlaylist !== playlistId) return true;
  return (
    flowPlaylistConfig.getStaticPlaylistIdsUsingJobs([job.id]).length > 0 ||
    Boolean(job.finalPath && starredFileStmt.get(job.finalPath))
  );
}

async function dropTrackFile(job: DownloadJob) {
  const finalPath = job.finalPath;
  if (!finalPath || !jobDownloadedItsFile(job)) return;
  const sharedFile = downloadTracker
    .getAll()
    .some(
      (other) => other.id !== job.id && other.status === "done" && other.finalPath === finalPath,
    );
  if (sharedFile) return;
  const upgrades = downloadTracker.getAll().filter((entry) => entry.upgradeForJobId === job.id);
  if (upgrades.length) {
    const cancelled = await cancelTrackDownloads(upgrades.map((entry) => entry.id));
    if (cancelled.cleanupFailed) throw new Error("Could not stop its quality upgrade");
  }
  await fs.rm(finalPath, { force: true });
  await removeSidecars(finalPath).catch(() => {});
  for (const entry of upgrades) downloadTracker.removeJob(entry.id);
  downloadTracker.removeJob(job.id);
  removeLibraryMediaFiles("aurral", [finalPath]);
}

export async function discardLibraryJobs(jobIds: string[]) {
  for (const jobId of jobIds) {
    const job = downloadTracker.getJob(jobId);
    if (!isLibraryJob(job) || flowPlaylistConfig.getStaticPlaylistIdsUsingJobs([jobId]).length)
      continue;
    if (!["done", "saved"].includes(job.status)) {
      const cancelled = await cancelTrackDownload(job.id);
      if ("cleanupFailed" in cancelled && cancelled.cleanupFailed) continue;
      if (downloadTracker.getJob(job.id)?.status === "done") continue;
    }
    downloadTracker.removeJob(job.id);
  }
}

export async function releaseLibraryJobs(
  playlistId: string,
  jobIds: Iterable<string | null | undefined>,
  { dropFiles = false } = {},
) {
  let released = 0;
  for (const jobId of new Set(jobIds)) {
    const job = downloadTracker.getJob(jobId);
    if (!isLibraryJob(job) || wantedElsewhere(job, playlistId)) continue;
    try {
      if (job.status === "done") {
        if (!dropFiles) continue;
        await dropTrackFile(job);
      } else {
        const cancelled = await cancelTrackDownload(job.id);
        if ("cleanupFailed" in cancelled && cancelled.cleanupFailed) continue;
        if (downloadTracker.getJob(job.id)?.status === "done") continue;
        downloadTracker.removeJob(job.id);
      }
      released += 1;
    } catch (error) {
      logger.warn("playlists", "Kept a Library track a playlist no longer uses", {
        playlistId,
        jobId: job.id,
        reason: asAppError(error)?.message,
      });
    }
  }
  return released;
}

const indexedFileStmt = db.prepare<
  [string],
  Pick<LibraryMediaFilesRow, "path" | "source" | "duration_ms" | "quality_json"> &
    Pick<LibraryTracksRow, "title"> &
    Partial<Pick<LibraryAlbumTracksRow, "track_number" | "disc_number">> & {
      track_mbid: string | null;
      artist_name: string | null;
      artist_mbid: string | null;
      album_title: string | null;
      album_mbid: string | null;
    }
>(`
  SELECT media.path, media.source, media.duration_ms, media.quality_json, track.title, track.mbid AS track_mbid,
    COALESCE(track.artist_name, artist.name) AS artist_name,
    CASE WHEN track.artist_name IS NULL OR track.artist_name = artist.name THEN artist.mbid END AS artist_mbid,
    album.title AS album_title, album.release_group_mbid AS album_mbid,
    link.track_number, link.disc_number
  FROM library_media_files AS media
  JOIN library_tracks AS track ON track.id = media.track_id
  LEFT JOIN library_album_tracks AS link ON link.track_id = media.track_id AND link.album_id = media.album_id
  LEFT JOIN library_albums AS album ON album.id = media.album_id
  LEFT JOIN library_artists AS artist ON artist.id = album.artist_id
  WHERE media.path = ? AND media.available = 1 AND media.source != 'flow'
  LIMIT 1
`);

export const linkIndexedLibraryFiles = async (tracks: unknown, ownerUserId: unknown) => {
  const libraryJobsByPath = new Map(
    downloadTracker
      .getAll()
      .filter((job) => job.playlistType === "library" && job.status === "done")
      .map((job) => [job.finalPath, job] as const),
  );
  const linked: unknown[] = [];
  for (const track of Array.isArray(tracks) ? tracks : []) {
    const file =
      isRecord(track) && typeof track.path === "string" ? indexedFileStmt.get(track.path) : null;
    const input =
      file &&
      normalizePlaylistTrack({
        artistName: file.artist_name,
        trackName: file.title,
        albumName: file.album_title,
        artistMbid: file.artist_mbid,
        albumMbid: file.album_mbid,
        trackMbid: file.track_mbid,
        durationMs: file.duration_ms,
        trackNumber: file.track_number,
        discNumber: file.disc_number,
      });
    if (!file || !input || !filterBlockedPlaylistTracks(ownerUserId, [input]).length) {
      linked.push(track);
      continue;
    }
    const finalPath = file.path;
    const existing = libraryJobsByPath.get(finalPath);
    if (existing) {
      linked.push({ ...input, canonicalJobId: existing.id });
      continue;
    }
    const jobId = (await fileExists(finalPath)) && downloadTracker.addJob(input, "library");
    if (!jobId) {
      linked.push(track);
      continue;
    }
    const external = file.source === "readonly";
    downloadTracker.setDone(jobId, finalPath, input.albumName, external ? file.path : null, {
      reusedLibraryFile: true,
      quality: classifyLibraryFileQuality(file),
    });
    libraryJobsByPath.set(finalPath, downloadTracker.getJob(jobId)!);
    linked.push({ ...input, canonicalJobId: jobId });
  }
  return linked;
};

export const filterBlockedPlaylistTracks = <T extends ArtistMatchFields>(
  ownerUserId: unknown,
  tracks: T[],
) => {
  if (ownerUserId == null) return tracks;
  return filterBlockedArtistsForUser(String(ownerUserId), tracks);
};
