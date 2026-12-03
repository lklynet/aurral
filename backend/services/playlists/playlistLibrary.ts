import fs from "node:fs/promises";
import { db } from "../../config/db-sqlite.ts";
import { asAppError } from "../../../lib/errors.ts";
import { recordTrackJobQueued } from "../aurralHistoryService.ts";
import { cancelTrackDownload, cancelTrackDownloads } from "../albumJobs.ts";
import {
  downloadTracker,
  type DownloadJob,
  type JobCause,
  type JobSummary,
} from "../downloadJobs/downloadTracker.ts";
import {
  fileExists,
  jobDownloadedItsFile,
  reuseTrackForPlaylist,
} from "../downloadJobs/fileReuse.ts";
import { isPathWithin, readOnlyFolderPaths } from "../libraryFolders.ts";
import { findLibraryCopies } from "../libraryTrackLookup.ts";
import { removeLibraryMediaFiles } from "../libraryMediaStore.ts";
import { removeSidecars } from "../libraryFiles/fileTransfer.ts";
import { logger } from "../logger.ts";
import { coreAlbumTitle, isDifferentSeriesInstallment } from "../trackMatching/titleText.ts";
import { flowPlaylistConfig, invalidateFlowPlaylistConfigCache } from "./flowPlaylistConfig.ts";
import { pickPinnedLibraryPath, pinnedLibraryPaths } from "./libraryTrackPin.ts";
import {
  buildCoreTrackIdentity,
  tracksShareMembership,
  type PlaylistTrack,
  type PlaylistTrackInput,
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

const playlistUsesFileStmt = db.prepare<[string, string], { 1: number }>(`
  SELECT 1
  FROM library_media_files AS media
  JOIN playlist_tracks AS pt ON pt.library_track_id = media.track_id
  WHERE media.path = ? AND pt.playlist_id != ?
  LIMIT 1
`);

const isLibraryJob = (job: DownloadJob | null): job is DownloadJob =>
  job?.playlistType === LIBRARY && !job.upgradeForJobId;

function libraryJobIndex(trackNames?: readonly (string | null | undefined)[]) {
  const index = new Map<string, JobSummary[]>();
  const summaries = trackNames
    ? downloadTracker.getLibrarySummariesByTrackNames(trackNames)
    : downloadTracker.getPlaylistSummaries(LIBRARY);
  for (const job of summaries) {
    if (job.upgradeForJobId || STATUS_RANK[job.status] === undefined) continue;
    const key = buildCoreTrackIdentity(job);
    if (key) index.set(key, [...(index.get(key) ?? []), job]);
  }
  return index;
}

const albumKey = (value: string | null | undefined) => {
  const raw = String(value || "").trim();
  return raw
    ? coreAlbumTitle(raw)
        .toLowerCase()
        .replace(/&/g, " and ")
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
        .replace(/\s+/g, " ")
        .trim()
    : "";
};

const sameRecording = (job: Pick<JobSummary, "trackMbid">, track: PlaylistTrackInput) => {
  const trackMbid = String(
    track.trackMbid ?? track.recordingMbid ?? track.recordingId ?? track.mbid ?? "",
  ).trim();
  return Boolean(trackMbid) && String(job.trackMbid || "").trim() === trackMbid;
};

export const jobAlbumConflicts = (
  job: Pick<JobSummary, "albumName" | "albumMbid" | "trackMbid"> | null | undefined,
  track: PlaylistTrackInput | null | undefined,
) => {
  if (!job || !track || sameRecording(job, track)) return false;
  const trackAlbumName = String(track.albumName ?? track.album ?? "").trim();
  return isDifferentSeriesInstallment(job.albumName, trackAlbumName);
};

export const jobFitsPlaylistTrack = (
  job:
    | Pick<JobSummary, "artistName" | "trackName" | "albumName" | "albumMbid" | "trackMbid">
    | null
    | undefined,
  track: PlaylistTrackInput | null | undefined,
) => {
  if (!job || !track || !tracksShareMembership(job, track)) return false;
  const trackMbid = String(
    track.trackMbid ?? track.recordingMbid ?? track.recordingId ?? track.mbid ?? "",
  ).trim();
  const jobTrackMbid = String(job.trackMbid || "").trim();
  if (trackMbid && jobTrackMbid && trackMbid !== jobTrackMbid) return false;
  return !jobAlbumConflicts(job, track);
};

const jobAlbumMatchRank = (job: JobSummary, track: PlaylistTrack) => {
  if (track.albumMbid) {
    if (job.albumMbid === track.albumMbid) return 2;
    if (job.albumMbid) return 0;
  }
  const wanted = albumKey(track.albumName);
  if (wanted && albumKey(job.albumName) === wanted) return 1;
  return 0;
};

const bestLibraryJob = (index: Map<string, JobSummary[]>, track: PlaylistTrack) =>
  (index.get(buildCoreTrackIdentity(track)) ?? [])
    .filter((job) => jobFitsPlaylistTrack(job, track))
    .sort(
      (a, b) =>
        jobAlbumMatchRank(b, track) - jobAlbumMatchRank(a, track) ||
        (STATUS_RANK[a.status] ?? 9) - (STATUS_RANK[b.status] ?? 9),
    )[0] ?? null;

function keepFor(job: JobSummary, startedByPlaylist: string | null) {
  if (job.startedByPlaylist && job.startedByPlaylist !== startedByPlaylist)
    downloadTracker.setStartedByPlaylist(job.id, null);
}

const canRequeue = (job: JobSummary) => job.status === "saved" || job.status === "failed";

const requeue = (job: DownloadJob, cause: JobCause) =>
  (job.status === "saved" && downloadTracker.setPending(job.id, null, { cause })) ||
  (job.status === "failed" &&
    downloadTracker.setPending(job.id, "Requested again", { asRetryCycle: true, cause }));

async function findLibraryTrackMatch(track: PlaylistTrack, readOnlyFolders: readonly string[]) {
  for (const { trackId, file, album } of findLibraryCopies(track)) {
    if (
      file.source === "readonly" &&
      !readOnlyFolders.some((folder) => isPathWithin(folder, file.path))
    ) {
      continue;
    }
    if (await fileExists(file.path)) {
      return { libraryTrackId: trackId, libraryAlbumId: album.id, albumName: album.title || null };
    }
  }
  return null;
}

export function keepInLibrary(track: Parameters<typeof buildCoreTrackIdentity>[0]) {
  for (const job of libraryJobIndex([
    String(track?.trackName ?? track?.title ?? track?.name ?? track?.track ?? ""),
  ]).get(buildCoreTrackIdentity(track)) ?? []) {
    if (job.startedByPlaylist && tracksShareMembership(job, track))
      downloadTracker.setStartedByPlaylist(job.id, null);
  }
}

export function keepSongsInLibrary(songKeys: string[]) {
  const paths = new Set(songKeys.flatMap((key) => songPathsStmt.all(key).map((row) => row.path)));
  if (!paths.size) return;
  for (const filePath of paths) {
    for (const job of downloadTracker.getDoneByFinalPath(filePath)) {
      if (job.startedByPlaylist) downloadTracker.setStartedByPlaylist(job.id, null);
    }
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
  const pinnedPaths = pinnedLibraryPaths(tracks);
  const directLibraryByIndex = new Map<
    number,
    { libraryTrackId: number; libraryAlbumId?: number; albumName?: string | null }
  >();
  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i]!;
    if (track.canonicalJobId || !track.libraryTrackId) continue;
    const pinned = pickPinnedLibraryPath(pinnedPaths, track);
    if (pinned && (await fileExists(pinned))) {
      directLibraryByIndex.set(i, {
        libraryTrackId: track.libraryTrackId,
        libraryAlbumId: track.libraryAlbumId,
      });
    }
  }
  const referencedByIndex = new Map<number, DownloadJob>();
  const unreferencedNames: string[] = [];
  const referencedIds = [
    ...new Set(
      tracks.map((track) => track.canonicalJobId).filter((id): id is string => Boolean(id)),
    ),
  ];
  const referencedMap = referencedIds.length
    ? downloadTracker.getJobs(referencedIds)
    : new Map<string, DownloadJob>();
  tracks.forEach((track, i) => {
    if (directLibraryByIndex.has(i)) return;
    const ref = track.canonicalJobId ? (referencedMap.get(track.canonicalJobId) ?? null) : null;
    if (isLibraryJob(ref) && jobFitsPlaylistTrack(ref, track)) {
      referencedByIndex.set(i, ref);
    } else {
      unreferencedNames.push(track.trackName);
    }
  });
  const index = unreferencedNames.length
    ? libraryJobIndex(unreferencedNames)
    : new Map<string, JobSummary[]>();
  const readOnlyFolders = readOnlyFolderPaths();
  const promotedByIndex = new Map<number, string>();
  for (let i = 0; i < tracks.length; i += 1) {
    if (directLibraryByIndex.has(i) || referencedByIndex.has(i)) continue;
    const track = tracks[i]!;
    if (bestLibraryJob(index, track)) continue;
    const match = await findLibraryTrackMatch(track, readOnlyFolders);
    if (match) {
      directLibraryByIndex.set(i, match);
      continue;
    }
    const hasFlowCopy = downloadTracker
      .getDoneByTrackName(track.trackName)
      .some((job) => job.playlistType !== LIBRARY && Boolean(job.finalPath));
    if (hasFlowCopy) {
      const reused = await reuseTrackForPlaylist(track, LIBRARY, {
        targetPlaylistType: LIBRARY,
        skipHistory: true,
        isPlaylistRequest: cause.kind === "playlist",
        cause,
      }).catch(() => null);
      if (reused?.reused && reused.jobId) promotedByIndex.set(i, reused.jobId);
    }
  }
  const linked: PlaylistTrack[] = [];
  const queued = new Set<string>();
  const reusedJobIds: string[] = [];
  const createdJobIds: string[] = [];
  let reusedLibraryCount = 0;
  try {
    db.transaction(() => {
      for (let i = 0; i < tracks.length; i += 1) {
        const track = tracks[i]!;
        const directMatch = directLibraryByIndex.get(i);
        if (directMatch) {
          reusedLibraryCount += 1;
          linked.push({
            ...track,
            albumName: track.albumName || (!track.albumMbid ? directMatch.albumName : null) || null,
            canonicalJobId: undefined,
            libraryTrackId: directMatch.libraryTrackId,
            libraryAlbumId: directMatch.libraryAlbumId,
          });
          continue;
        }
        const promotedJobId = promotedByIndex.get(i);
        if (promotedJobId) {
          createdJobIds.push(promotedJobId);
          reusedJobIds.push(promotedJobId);
          const job = downloadTracker.getJob(promotedJobId);
          if (job) {
            const key = buildCoreTrackIdentity(job);
            index.set(key, [...(index.get(key) ?? []), job]);
          }
          linked.push({ ...track, canonicalJobId: promotedJobId });
          continue;
        }
        const referencedJob = track.canonicalJobId
          ? downloadTracker.getJob(track.canonicalJobId)
          : null;
        const referenced =
          isLibraryJob(referencedJob) && jobFitsPlaylistTrack(referencedJob, track)
            ? referencedJob
            : null;
        const existing = referenced ?? bestLibraryJob(index, track);
        if (existing) {
          keepFor(existing, startedByPlaylist);
          if (download && existing !== referenced && canRequeue(existing)) queued.add(existing.id);
          reusedJobIds.push(existing.id);
          linked.push({ ...track, canonicalJobId: existing.id });
          continue;
        }
        const jobId = downloadTracker.addJob(track, LIBRARY, { saved: true, cause });
        if (!jobId) {
          linked.push(track);
          continue;
        }
        if (startedByPlaylist) downloadTracker.setStartedByPlaylist(jobId, startedByPlaylist);
        createdJobIds.push(jobId);
        if (download) queued.add(jobId);
        const job = downloadTracker.getJob(jobId);
        if (job) {
          const key = buildCoreTrackIdentity(job);
          index.set(key, [...(index.get(key) ?? []), job]);
        }
        linked.push({ ...track, canonicalJobId: jobId });
      }
    })();
  } catch (error) {
    await discardLibraryJobs(createdJobIds);
    throw error;
  }
  const queuedJobIds = [...queued];
  return {
    tracks: linked,
    queuedJobIds,
    reusedJobIds,
    reusedCount: reusedJobIds.length + reusedLibraryCount,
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
    Boolean(job.finalPath && playlistUsesFileStmt.get(job.finalPath, playlistId)) ||
    Boolean(job.finalPath && starredFileStmt.get(job.finalPath))
  );
}

async function dropTrackFile(job: DownloadJob) {
  const finalPath = job.finalPath;
  if (!finalPath || !jobDownloadedItsFile(job)) return;
  const sharedFile = downloadTracker
    .getDoneByFinalPath(finalPath)
    .some((other) => other.id !== job.id);
  if (sharedFile) return;
  const upgrades = downloadTracker.getUpgradesForJob(job.id);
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
