import fs from "node:fs/promises";
import { db } from "../../config/db-sqlite.ts";
import { asAppError } from "../../../lib/errors.ts";
import { recordTrackJobQueued, type RequesterUser } from "../aurralHistoryService.ts";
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
import { youtubeVideoCredit } from "../trackMatching/youtubeEvidence.ts";
import { findLibraryCopies } from "../libraryTrackLookup.ts";
import { removeLibraryMediaFiles } from "../libraryMediaStore.ts";
import { removeSidecars } from "../libraryFiles/fileTransfer.ts";
import { logger } from "../logger.ts";
import { isDifferentSeriesInstallment, normalizeAlbumKey } from "../trackMatching/titleText.ts";
import { MATCH_POLICY } from "../trackMatching/nativeMatcher.ts";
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

type PlaylistJobMatchFields = Pick<
  JobSummary,
  "artistName" | "trackName" | "albumName" | "albumMbid" | "trackMbid"
> & { durationMs?: number | null; sourceVideoId?: string | null };

const playlistTrackMbid = (track: PlaylistTrackInput) =>
  String(track.trackMbid ?? track.recordingMbid ?? track.recordingId ?? track.mbid ?? "").trim();

const jobHasPlaylistTrackRecording = (job: PlaylistJobMatchFields, track: PlaylistTrackInput) => {
  const trackMbid = playlistTrackMbid(track);
  const jobTrackMbid = String(job.trackMbid || "").trim();
  if (!trackMbid || !jobTrackMbid || trackMbid === jobTrackMbid) return true;
  // A stale recording ID must not hide the job, but only the album and the
  // length can show the two entries mean the same recording.
  const trackAlbum = normalizeAlbumKey(track.albumName);
  if (!trackAlbum || trackAlbum !== normalizeAlbumKey(job.albumName)) return false;
  const trackDurationMs = Number(track.durationMs);
  return (
    job.durationMs != null &&
    Number.isFinite(trackDurationMs) &&
    trackDurationMs > 0 &&
    Math.abs(job.durationMs - trackDurationMs) <= MATCH_POLICY.maxDurationGapMs
  );
};

export const jobFitsPlaylistTrack = (
  job: PlaylistJobMatchFields | null | undefined,
  track: PlaylistTrackInput | null | undefined,
) => {
  if (!job || !track || !jobHasPlaylistTrackRecording(job, track)) return false;
  const trackMbid = playlistTrackMbid(track);
  const jobTrackMbid = String(job.trackMbid || "").trim();
  const membershipTrack =
    trackMbid && jobTrackMbid && trackMbid !== jobTrackMbid ? { ...track, trackMbid: null } : track;
  if (!tracksShareMembership(job, membershipTrack)) return false;
  return !jobAlbumConflicts(job, track);
};

const jobAlbumMatchRank = (job: JobSummary, track: PlaylistTrack) => {
  if (track.albumMbid) {
    if (job.albumMbid === track.albumMbid) return 2;
    if (job.albumMbid) return 0;
  }
  const wanted = normalizeAlbumKey(track.albumName);
  if (wanted && normalizeAlbumKey(job.albumName) === wanted) return 1;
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

// Video authors can be uploaders. Only trust a title credit when the Library
// independently confirms the performer, full version title and length.
function videoLibraryCopies(track: PlaylistTrack) {
  if (
    !track.sourceIsVideo ||
    !track.durationMs ||
    track.artistMbid ||
    track.trackMbid ||
    track.albumName ||
    track.albumMbid
  )
    return [];
  const credit = youtubeVideoCredit(track.trackName, track.artistName);
  if (!credit) return [];
  const matches = findLibraryCopies({ ...credit, durationMs: track.durationMs }).filter(
    ({ copy, lengthGap }) =>
      copy.artistName.toLowerCase() === credit.artistName.toLowerCase() &&
      copy.trackName.toLowerCase() === credit.trackName.toLowerCase() &&
      lengthGap <= MATCH_POLICY.selectedDurationGapMs,
  );
  const first = matches[0];
  if (!first || matches.some(({ trackId }) => trackId !== first.trackId)) return [];
  const channelCopies = findLibraryCopies({ ...track, trackName: credit.trackName });
  return channelCopies.length ? [] : matches;
}

export function playlistLibraryCopies(track: PlaylistTrack) {
  const copies = findLibraryCopies(track);
  return copies.length ? copies : videoLibraryCopies(track);
}

async function findLibraryTrackMatch(track: PlaylistTrack, readOnlyFolders: readonly string[]) {
  for (const { trackId, file, album } of playlistLibraryCopies(track)) {
    if (
      file.source === "readonly" &&
      !readOnlyFolders.some((folder) => isPathWithin(folder, file.path))
    ) {
      continue;
    }
    if (await fileExists(file.path)) {
      return {
        libraryTrackId: trackId,
        libraryAlbumId: album.id,
        albumName: album.title || null,
        ...(track.sourceIsVideo && { matchedFileId: file.id }),
      };
    }
  }
  return null;
}

export function keepInLibrary(track: Parameters<typeof buildCoreTrackIdentity>[0]) {
  if (!track) return;
  const trackName = String(track.trackName ?? track.title ?? track.name ?? track.track ?? "");
  for (const job of libraryJobIndex([trackName]).get(buildCoreTrackIdentity(track)) ?? []) {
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

type DirectLibraryMatch = {
  matchedFileId?: number;
  libraryTrackId: number;
  libraryAlbumId?: number;
  albumName?: string | null;
};

async function resolvePinnedDirectMatches(tracks: PlaylistTrack[]) {
  const pinnedPaths = pinnedLibraryPaths(tracks);
  const directLibraryByIndex = new Map<number, DirectLibraryMatch>();
  for (const [i, track] of tracks.entries()) {
    if (track.canonicalJobId || !track.libraryTrackId) continue;
    const pinned = pickPinnedLibraryPath(pinnedPaths, track);
    if (pinned && (await fileExists(pinned))) {
      directLibraryByIndex.set(i, {
        libraryTrackId: track.libraryTrackId,
        matchedFileId: track.matchedFileId,
        libraryAlbumId: track.libraryAlbumId,
      });
    }
  }
  return directLibraryByIndex;
}

function indexReferencedLibraryJobs(
  tracks: PlaylistTrack[],
  directLibraryByIndex: Map<number, DirectLibraryMatch>,
) {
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
  return { referencedByIndex, index };
}

async function resolveUnmatchedTracks(
  tracks: PlaylistTrack[],
  directLibraryByIndex: Map<number, DirectLibraryMatch>,
  referencedByIndex: Map<number, DownloadJob>,
  index: Map<string, JobSummary[]>,
  cause: JobCause,
) {
  const readOnlyFolders = readOnlyFolderPaths();
  const promotedByIndex = new Map<number, string>();
  for (const [i, track] of tracks.entries()) {
    if (directLibraryByIndex.has(i) || referencedByIndex.has(i)) continue;
    if (bestLibraryJob(index, track)) continue;
    const match = await findLibraryTrackMatch(track, readOnlyFolders);
    if (match) {
      directLibraryByIndex.set(i, match);
      continue;
    }
    const hasFlowCopy = downloadTracker
      .getDoneByTrackName(track.trackName)
      .some((job) => job.playlistType !== LIBRARY && Boolean(job.finalPath));
    if (!hasFlowCopy) continue;
    const reused = await reuseTrackForPlaylist(track, LIBRARY, {
      targetPlaylistType: LIBRARY,
      skipHistory: true,
      isPlaylistRequest: cause.kind === "playlist",
      cause,
    }).catch(() => null);
    if (reused?.reused && reused.jobId) promotedByIndex.set(i, reused.jobId);
  }
  return promotedByIndex;
}

function indexJobSummary(index: Map<string, JobSummary[]>, jobId: string) {
  const job = downloadTracker.getJob(jobId);
  if (!job) return;
  const key = buildCoreTrackIdentity(job);
  index.set(key, [...(index.get(key) ?? []), job]);
}

function resolveReferencedLibraryJob(track: PlaylistTrack) {
  if (!track.canonicalJobId) return null;
  const referencedJob = downloadTracker.getJob(track.canonicalJobId);
  return isLibraryJob(referencedJob) && jobFitsPlaylistTrack(referencedJob, track)
    ? referencedJob
    : null;
}

function linkTrackToJobInTransaction({
  track,
  index,
  startedByPlaylist,
  download,
  cause,
  queued,
  createdJobIds,
}: {
  track: PlaylistTrack;
  index: Map<string, JobSummary[]>;
  startedByPlaylist: string | null;
  download: boolean;
  cause: JobCause;
  queued: Set<string>;
  createdJobIds: string[];
}): { linkedTrack: PlaylistTrack; reused: boolean } {
  const referenced = resolveReferencedLibraryJob(track);
  const existing = referenced ?? bestLibraryJob(index, track);
  if (existing) {
    keepFor(existing, startedByPlaylist);
    downloadTracker.fillSourceVideoId(existing.id, track.sourceVideoId);
    existing.sourceVideoId ||= track.sourceVideoId ?? null;
    if (download && existing !== referenced && canRequeue(existing)) queued.add(existing.id);
    return { reused: true, linkedTrack: { ...track, canonicalJobId: existing.id } };
  }
  const jobId = downloadTracker.addJob(track, LIBRARY, { saved: true, startedByPlaylist, cause });
  if (!jobId) return { reused: false, linkedTrack: track };
  createdJobIds.push(jobId);
  if (download) queued.add(jobId);
  indexJobSummary(index, jobId);
  return { reused: false, linkedTrack: { ...track, canonicalJobId: jobId } };
}

function linkSingleTrackInTransaction(params: {
  track: PlaylistTrack;
  directMatch: DirectLibraryMatch | undefined;
  promotedJobId: string | undefined;
  index: Map<string, JobSummary[]>;
  startedByPlaylist: string | null;
  download: boolean;
  cause: JobCause;
  queued: Set<string>;
  createdJobIds: string[];
}): { linkedTrack: PlaylistTrack; reused: boolean } {
  const { track, directMatch, promotedJobId, index, createdJobIds } = params;
  if (directMatch) {
    return {
      reused: true,
      linkedTrack: {
        ...track,
        albumName: track.albumName || (!track.albumMbid ? directMatch.albumName : null) || null,
        canonicalJobId: undefined,
        libraryTrackId: directMatch.libraryTrackId,
        libraryAlbumId: directMatch.libraryAlbumId,
        ...(directMatch.matchedFileId && { matchedFileId: directMatch.matchedFileId }),
      },
    };
  }
  if (promotedJobId) {
    createdJobIds.push(promotedJobId);
    indexJobSummary(index, promotedJobId);
    return { reused: true, linkedTrack: { ...track, canonicalJobId: promotedJobId } };
  }
  return linkTrackToJobInTransaction(params);
}

// Downloads start in the same transaction that saves what links them, so an
// attempt that dies first leaves saved jobs a retry reuses.
export async function linkTracksToLibrary(
  tracks: PlaylistTrack[],
  {
    startedByPlaylist,
    download,
    requester,
  }: { startedByPlaylist: string | null; download: boolean; requester?: RequesterUser | null },
) {
  const cause: JobCause = startedByPlaylist
    ? { kind: "playlist", playlistId: startedByPlaylist }
    : { kind: "request", playlistId: null };
  const directLibraryByIndex = await resolvePinnedDirectMatches(tracks);
  const { referencedByIndex, index } = indexReferencedLibraryJobs(tracks, directLibraryByIndex);
  const promotedByIndex = await resolveUnmatchedTracks(
    tracks,
    directLibraryByIndex,
    referencedByIndex,
    index,
    cause,
  );
  const linked: PlaylistTrack[] = [];
  const queued = new Set<string>();
  const createdJobIds: string[] = [];
  let reusedCount = 0;
  let stagedRevision: number | undefined;
  try {
    db.transaction(() => {
      for (const [i, track] of tracks.entries()) {
        const result = linkSingleTrackInTransaction({
          track,
          directMatch: directLibraryByIndex.get(i),
          promotedJobId: promotedByIndex.get(i),
          index,
          startedByPlaylist,
          download,
          cause,
          queued,
          createdJobIds,
        });
        if (result.reused) reusedCount += 1;
        linked.push(result.linkedTrack);
      }
      if (queued.size > 1) stagedRevision = downloadTracker.getRevision();
    })();
  } catch (error) {
    await discardLibraryJobs(createdJobIds);
    throw error;
  }
  const queuedJobIds = [...queued];
  return {
    tracks: linked,
    queuedJobIds,
    reusedCount,
    createdJobIds,
    commit<T>(save: () => T) {
      try {
        // Read the history inputs between the two writes. Other connections can
        // save here, and we check the jobs revision again under the write lock.
        const fresh =
          stagedRevision !== undefined && queuedJobIds.every((id, i) => id === createdJobIds[i])
            ? {
                revision: stagedRevision,
                jobs: queuedJobIds.map((id) => downloadTracker.getJob(id)),
              }
            : null;
        return db.transaction(() => {
          const saved = save();
          if (saved === null) return saved;
          if (fresh && downloadTracker.queueNewLibraryJobs(queuedJobIds, fresh.revision)) {
            for (const job of fresh.jobs) recordTrackJobQueued(job, requester);
            return saved;
          }
          for (const id of queuedJobIds) {
            const job = downloadTracker.getJob(id);
            if (job && requeue(job, cause))
              recordTrackJobQueued(downloadTracker.getJob(id), requester);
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

async function releaseSingleLibraryJob(job: DownloadJob, dropFiles: boolean) {
  if (job.status === "done") {
    if (!dropFiles) return false;
    await dropTrackFile(job);
    return true;
  }
  const cancelled = await cancelTrackDownload(job.id);
  if ("cleanupFailed" in cancelled && cancelled.cleanupFailed) return false;
  if (downloadTracker.getJob(job.id)?.status === "done") return false;
  downloadTracker.removeJob(job.id);
  return true;
}

export async function releaseLibraryJobs(
  playlistId: string,
  jobIds: Iterable<string | null | undefined>,
  {
    dropFiles = false,
    keepFilesFor,
  }: { dropFiles?: boolean; keepFilesFor?: ReadonlySet<string> } = {},
) {
  let released = 0;
  for (const jobId of new Set(jobIds)) {
    const job = downloadTracker.getJob(jobId);
    if (!isLibraryJob(job) || wantedElsewhere(job, playlistId)) continue;
    try {
      if (await releaseSingleLibraryJob(job, dropFiles && !keepFilesFor?.has(job.id)))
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
