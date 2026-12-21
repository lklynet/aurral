import fsp from "fs/promises";
import { randomUUID } from "node:crypto";
import { VARIOUS_ARTISTS_MBID, isVariousArtistsCredit } from "../../../lib/artistCredit.ts";
import { asAppError } from "../../../lib/errors.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import { isNewRelease, isUnreleased, releasedSince } from "../../../lib/releaseDate.ts";
import { db } from "../../config/db-sqlite.ts";
import {
  cancelAlbumJobs,
  cancellableAlbumJobs,
  cancelFileUpgradeJobs,
  cancelLibraryTrackJobs,
  cancelTrackJobs,
  findAlbumJobs,
  indexAlbumJobs,
  jobMatchesTrack,
  summarizeAlbum,
} from "../albumJobs.ts";
import { hasPermission } from "../auth.ts";
import { recordTrackJobQueued } from "../aurralHistoryService.ts";
import { restoreDownloadJobCancellations } from "../downloadJobs/downloadCancellation.ts";
import {
  downloadTracker,
  type DownloadJob,
  type JobCause,
} from "../downloadJobs/downloadTracker.ts";
import { clearAutomaticRejections } from "../downloadJobs/rejectedSources.ts";
import {
  getDownloadSourceNotConfiguredMessage,
  isAnyDownloadSourceConfigured,
} from "../downloadSourceService.ts";
import { retagLibraryAlbum } from "../libraryFiles/editionRetag.ts";
import { getLibraryManagementEntry, setLibraryManagement } from "../libraryManagementStore.ts";
import {
  buildIdentityKey,
  chooseLibraryAlbumEdition,
  LIBRARY_TRACK_LIST_RULE,
  linkLibraryAlbumTrack,
  storeLibraryAlbumTrackList,
  upsertLibraryAlbum,
  upsertLibraryArtist,
  upsertLibraryTrack,
} from "../libraryMediaStore.ts";
import { getLibraryForTrackIds, invalidateLibraryQueryCache } from "../libraryQueryService.ts";
import { recordCatalogGenres } from "../libraryCatalogGenres.ts";
import { scheduleLibraryScan } from "../libraryScanWorker.ts";
import { logger } from "../logger.ts";
import { clearAlbumMonitoringExclusion } from "../monitoringStore.ts";
import type { NormalizedAlbum, NormalizedRelease } from "../providers/metadataMappers.ts";
import {
  getAlbumByMbid as getMetadataAlbumByMbid,
  getArtistByMbid as getMetadataArtistByMbid,
} from "../providers/metadataProvider.ts";
import { listsEveryTrack } from "../providers/metadataRanking.ts";
import { scheduleReleaseMetadataRefresh } from "../releaseMetadataSync.ts";
import { chooseLibraryRelease, chooseRequestedRelease } from "../releaseResolver.ts";
import { isSilenceTrack, isUnknownTitle } from "../trackMatching/titleText.ts";
import {
  albumEditionForArtist,
  canAcquireMonitoredAlbum,
  libraryAlbumForReference,
  libraryArtistFallback,
  libraryForAlbum,
  mapLibraryAlbum,
  resolveManagedAlbum,
  type LibraryArtistProjection,
  type MappedLibraryAlbum,
} from "./read.ts";
import {
  ALBUM_OWNED_BY_DIFFERENT_ARTIST_ERROR,
  albumConflict,
  albumJobKeys,
  albumMonitoringUpdates,
  isLibraryFailure,
  isMonitoredAlbum,
  isMonitoredTrack,
  isOwnedAlbum,
  listsPlaceholders,
  metadataLookups,
  parsePositiveIntId,
  resolveMonitoringRequest,
  serializeMonitoringUpdate,
  setAlbumTracksMonitoredStmt,
  setMissingAlbumTrackMonitoredStmt,
  setTrackMonitoredOnAlbumStmt,
  setTrackMonitoredStmt,
  storedStringList,
  throwLibraryError,
  trackAlbumOwnerNames,
  trackIdByMbidOnAlbumStmt,
  trackIdByMbidOnAlbumTitleStmt,
  trackIdByMbidStmt,
  trackMonitoringUpdates,
  type AlbumAddOptions,
  type ArtistAddOptions,
  type CodedError,
  type LibraryAlbumRecord,
  type LibraryArtistRecord,
  type LibraryFailure,
  type LibraryTrackRecord,
  type LibraryUser,
  type MonitoredAcquireGuard,
} from "./shared.ts";

type AlbumSummary = ReturnType<typeof summarizeAlbumRecord>;
type SkippedAlbumAdd = { status: "skipped" };
type FinishedAlbum = MappedLibraryAlbum & {
  jobIds: string[];
  requestGroupId: string | null;
  missingTrackCount: number;
  queuedTrackCount: number;
  blockedTrackCount: number;
  albumStatus: AlbumSummary;
  status: "available" | "queued" | "blocked" | "inLibrary";
};
export type AlbumAddResult = FinishedAlbum | LibraryFailure;
export type MonitoredAlbumAddResult = FinishedAlbum | SkippedAlbumAdd | LibraryFailure;

const albumAddInflight = new Map<string, Promise<AlbumAddResult>>();

const existingTrackMetaStmt = db.prepare<[string | null], { metadata_json: string | null }>(
  "SELECT metadata_json FROM library_tracks WHERE identity_key = ?",
);
const liveAlbumMetaStmt = db.prepare<[string | null], { metadata_json: string | null }>(
  "SELECT metadata_json FROM library_albums WHERE identity_key = ?",
);

const normId = (value: string | null | undefined) => (value || "").trim().toLowerCase();

const throwCodedError = (message: string, statusCode: number): never => {
  const error: CodedError = new Error(message);
  error.statusCode = statusCode;
  throw error;
};

function readJsonRecord(json: string | null | undefined): Record<string, unknown> | null {
  if (!json) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const announceArtistAdded = (artistName: string, { albumOnly, user }: ArtistAddOptions) => {
  if (albumOnly) return;
  import("../notificationService.ts")
    .then(({ notifyArtistAdded }) => notifyArtistAdded({ artistName, user }))
    .catch((error) =>
      logger.warn("library", "Could not announce an added artist", {
        reason: error instanceof Error ? error.message : String(error),
      }),
    );
};

function summarizeAlbumRecord(
  album: LibraryAlbumRecord,
  tracks: LibraryTrackRecord[],
  jobsForAlbum: typeof findAlbumJobs = findAlbumJobs,
  user?: LibraryUser,
) {
  const jobs = jobsForAlbum(albumJobKeys(album));
  const sourceConfigured = isAnyDownloadSourceConfigured();
  return {
    releaseDate: album.releaseDate || null,
    ...(user && { canCancel: cancellableAlbumJobs(jobs, user).length > 0 }),
    ...summarizeAlbum({
      tracks: tracks
        .filter((track) => album.trackIds.includes(track.id))
        .map((track) => {
          const relation = track.albums.find((entry) => entry.albumId === album.id);
          return relation && relation.monitored !== undefined
            ? { ...track, monitored: relation.monitored }
            : track;
        }),
      jobs,
      unreleased: isUnreleased(album.releaseDate),
      sourceConfigured,
      sourceMessage: sourceConfigured ? null : getDownloadSourceNotConfiguredMessage(),
    }),
  };
}

export function getAlbumStatuses(albumIds: (string | number)[], user?: LibraryUser) {
  const resolved = albumIds.map((albumId) => resolveManagedAlbum(albumId));
  const jobsForAlbum = indexAlbumJobs(
    resolved.flatMap((entry) => (isLibraryFailure(entry) ? [] : albumJobKeys(entry.album))),
  );
  return resolved.map((entry) =>
    isLibraryFailure(entry)
      ? entry
      : {
          libraryId: entry.mappedAlbum.id,
          ...summarizeAlbumRecord(entry.album, entry.library.tracks, jobsForAlbum, user),
        },
  );
}

export function getAlbumStatus(albumId: string | number, user?: LibraryUser) {
  const [status] = getAlbumStatuses([albumId], user);
  return status ?? { error: "Album was not found in the library", statusCode: 404 };
}

function saveNewArtist(
  mbid: string,
  requestedName: string,
  metadata: Awaited<ReturnType<typeof getMetadataArtistByMbid>> | null,
  options: ArtistAddOptions,
): LibraryArtistProjection | LibraryFailure {
  if (metadata?.id && normId(metadata.id) !== mbid.toLowerCase()) {
    return {
      error: "Artist metadata does not unambiguously identify the requested artist",
      statusCode: 422,
      code: "ambiguous_identity",
    };
  }
  const name = (metadata?.name || requestedName).trim();
  const artist = upsertLibraryArtist({
    identityKey: buildIdentityKey("mbid", mbid),
    mbid,
    name,
    sortName: metadata?.sortName || name,
    overwriteName: Boolean(metadata?.name),
    metadata: {
      ...(metadata || {}),
      id: mbid,
      foreignArtistId: mbid,
      librarySource: "aurral",
      added: new Date().toISOString(),
      monitored: false,
    },
  });
  setLibraryManagement({ entityKind: "artist", entityId: artist.id, monitorMode: "none" });
  if (metadata) recordCatalogGenres("artist", mbid, metadata.genres);
  scheduleReleaseMetadataRefresh();
  announceArtistAdded(name, options);
  return (
    libraryArtistFallback(artist.id) ?? {
      error: "Artist was added but could not be read back",
      statusCode: 500,
    }
  );
}

export async function addArtistCore(
  mbid: string,
  artistName: string,
  options: ArtistAddOptions = {},
): Promise<LibraryArtistProjection | LibraryFailure> {
  const normalizedMbid = mbid.trim();
  const requestedName = artistName.trim();
  if (!normalizedMbid || !requestedName) {
    return { error: "artist MBID and name are required", statusCode: 400 };
  }
  const resolvedMonitoring = resolveMonitoringRequest(options.monitoring);
  if (isLibraryFailure(resolvedMonitoring)) return resolvedMonitoring;

  const existing = libraryArtistFallback(normalizedMbid);
  if (existing) {
    if (!existing.managed) {
      setLibraryManagement({ entityKind: "artist", entityId: existing.id, monitorMode: "none" });
    }
    scheduleReleaseMetadataRefresh();
    return libraryArtistFallback(existing.id) ?? existing;
  }

  const metadata = await metadataLookups
    .add(() => getMetadataArtistByMbid(normalizedMbid))
    .catch((error: unknown) => {
      logger.warn("library", "Aurral artist metadata lookup failed", {
        mbid: normalizedMbid,
        message: asAppError(error)?.message || String(error),
      });
      return null;
    });
  return saveNewArtist(normalizedMbid, requestedName, metadata, options);
}

function resolveAlbumCredit(album: LibraryAlbumRecord, artist: LibraryArtistRecord | undefined) {
  // A compilation track's job keeps the album's "Various Artists" credit,
  // whichever artist the album is filed under, since tags and media servers
  // group the album by it. It matches files by the track's own artist under
  // any of its names, such as "The Jackson 5" for "The Jacksons".
  const credit = isVariousArtistsCredit(album.albumArtist)
    ? { name: album.albumArtist ?? "Various Artists", mbid: VARIOUS_ARTISTS_MBID }
    : { name: artist?.name || album.albumArtist || "Unknown Artist", mbid: artist?.mbid || null };
  const compilation = isVariousArtistsCredit(credit.name, credit.mbid);
  const albumAliases = storedStringList(artist?.metadata?.aliases);
  const creditNames = new Set(
    [credit.name, ...albumAliases]
      .filter((name): name is string => Boolean(name))
      .map((name) => name.trim().toLowerCase()),
  );
  // An album filed under one artist can hold tracks by others, such as a tribute or a
  // composer's collection. Such a track is matched by its own performer too.
  const hasOwnPerformer = (track: LibraryTrackRecord) =>
    Boolean(track.artistName && !creditNames.has(track.artistName.trim().toLowerCase()));
  const artistAliasesFor = (track: LibraryTrackRecord) => {
    if (compilation) {
      return [...new Set([track.artistName, ...(track.metadata?.artistAliases || [])])].filter(
        (name): name is string => Boolean(name && !isVariousArtistsCredit(name)),
      );
    }
    if (!hasOwnPerformer(track)) return albumAliases;
    return [
      ...new Set([track.artistName, ...(track.metadata?.artistAliases || []), ...albumAliases]),
    ].filter((name): name is string => Boolean(name));
  };
  return { credit, artistAliasesFor };
}

type JobChangeResult<Value> =
  | { kind: "skipped" }
  | { kind: "trackSkipped" }
  | { kind: "applied"; value: Value };

type TrackProcessOutcome =
  | { kind: "skipped" }
  | { kind: "tracked"; jobId: string }
  | { kind: "queued"; jobId: string }
  | { kind: "blocked" }
  | { kind: "noop" };

type FinishContext = {
  album: LibraryAlbumRecord;
  albumMbid: string | null;
  albumTracks: LibraryTrackRecord[];
  albumTrackTitles: string[];
  releaseMbid: string | null;
  requestGroupId: string | null;
  requestKind: "track" | "album";
  cause: JobCause;
  sourceConfigured: boolean;
  skipCancelledTracks: boolean;
  credit: { name: string; mbid: string | null };
  artistAliasesFor: (track: LibraryTrackRecord) => string[];
  canChangeJobs: () => boolean;
  getAlbumJobs: () => DownloadJob[];
  applyJobChange: <Value>(change: () => Value, trackId: number) => JobChangeResult<Value>;
};

// A job kept from an earlier request asks for the edition asked for now.
// One it restarts is the kind of request asked for now, and a queued job
// a whole-album request covers becomes part of it.
function askJobForEdition(
  job: DownloadJob,
  ctx: Pick<FinishContext, "releaseMbid" | "requestKind" | "requestGroupId">,
  restarted: boolean,
) {
  if (ctx.releaseMbid && job.releaseMbid !== ctx.releaseMbid) {
    downloadTracker.updateMetadata(job.id, { releaseMbid: ctx.releaseMbid });
  }
  if (
    restarted &&
    (ctx.requestGroupId === null || job.requestGroupId === null) &&
    job.requestGroupId !== ctx.requestGroupId
  ) {
    downloadTracker.setRequestGroupId(job.id, ctx.requestGroupId);
  }
  if (restarted || ctx.requestKind === "album") {
    downloadTracker.setRequestKind(job.id, ctx.requestKind);
  }
}

async function handleCompletedTrackJob(
  completedJob: DownloadJob,
  track: LibraryTrackRecord,
  ctx: FinishContext,
): Promise<TrackProcessOutcome> {
  const finalPath = completedJob.finalPath;
  const stat = finalPath ? await fsp.stat(finalPath).catch(() => null) : null;
  if (finalPath && stat?.isFile()) {
    scheduleLibraryScan({ includeReadOnly: false, changedPaths: [finalPath] });
    return { kind: "tracked", jobId: completedJob.id };
  }
  if (!ctx.canChangeJobs()) return { kind: "skipped" };
  if (!ctx.sourceConfigured) {
    const failedJob = ctx.applyJobChange(
      () => downloadTracker.setFailed(completedJob.id, "Completed file is missing"),
      track.id,
    );
    return failedJob.kind === "skipped" ? { kind: "skipped" } : { kind: "noop" };
  }
  const retried = ctx.applyJobChange(() => {
    askJobForEdition(completedJob, ctx, true);
    return downloadTracker.setPending(completedJob.id, "Completed file is missing", {
      asRetryCycle: true,
      cause: ctx.cause,
    });
  }, track.id);
  if (retried.kind === "skipped") return { kind: "skipped" };
  return retried.kind === "applied" && retried.value
    ? { kind: "queued", jobId: completedJob.id }
    : { kind: "noop" };
}

function enqueueNewTrackJob(track: LibraryTrackRecord, ctx: FinishContext): TrackProcessOutcome {
  const relation = track.albums.find((entry) => entry.albumId === ctx.album.id);
  const queued = ctx.applyJobChange(
    () =>
      downloadTracker.addJob(
        {
          artistName: ctx.credit.name,
          trackName: track.title,
          albumName: ctx.album.title,
          artistMbid: ctx.credit.mbid,
          albumMbid: ctx.albumMbid,
          releaseMbid: ctx.releaseMbid,
          trackMbid: track.mbid || null,
          releaseYear: ctx.album.releaseDate ? String(ctx.album.releaseDate).slice(0, 4) : null,
          durationMs: track.metadata?.durationMs,
          trackNumber: relation?.trackNumber ?? 0,
          discNumber: relation?.discNumber ?? null,
          albumTrackCount: ctx.albumTracks.length,
          albumTrackTitles: ctx.albumTrackTitles,
          artistAliases: ctx.artistAliasesFor(track),
          requestGroupId: ctx.requestGroupId,
          reason: "Aurral album request",
        },
        "library",
        { requestKind: ctx.requestKind, cause: ctx.cause },
      ),
    track.id,
  );
  if (queued.kind === "skipped") return { kind: "skipped" };
  return queued.kind === "applied" && queued.value
    ? { kind: "queued", jobId: queued.value }
    : { kind: "noop" };
}

const isActiveJob = (job: DownloadJob) =>
  job.status === "pending" || job.status === "downloading" || job.status === "cancel_requested";

function retryTrackJob(
  retryJob: DownloadJob,
  trackId: number,
  ctx: FinishContext,
): TrackProcessOutcome {
  const retried = ctx.applyJobChange(() => {
    restoreDownloadJobCancellations([retryJob.id]);
    askJobForEdition(retryJob, ctx, true);
    if (ctx.cause.kind === "request") clearAutomaticRejections(retryJob);
    return downloadTracker.setPending(retryJob.id, "Retrying missing Aurral album track", {
      asRetryCycle: true,
      cause: ctx.cause,
    });
  }, trackId);
  if (retried.kind === "skipped") return { kind: "skipped" };
  return retried.kind === "applied" && retried.value
    ? { kind: "queued", jobId: retryJob.id }
    : { kind: "noop" };
}

async function processMissingTrack(
  track: LibraryTrackRecord,
  ctx: FinishContext,
): Promise<TrackProcessOutcome> {
  if (!ctx.canChangeJobs()) return { kind: "skipped" };
  const matchingJobs = ctx.getAlbumJobs().filter((job) => jobMatchesTrack(job, track));
  const activeJob = matchingJobs.find(isActiveJob);
  if (activeJob) {
    askJobForEdition(activeJob, ctx, false);
    return { kind: "tracked", jobId: activeJob.id };
  }
  if (ctx.skipCancelledTracks && matchingJobs.at(-1)?.status === "cancelled") {
    return { kind: "noop" };
  }
  const completedJob = matchingJobs.find((job) => job.status === "done");
  if (completedJob) return handleCompletedTrackJob(completedJob, track, ctx);
  if (!ctx.sourceConfigured) return { kind: "noop" };

  const retryJob = matchingJobs.find(
    (job) => job.status === "failed" || (!ctx.skipCancelledTracks && job.status === "cancelled"),
  );
  if (retryJob) return retryTrackJob(retryJob, track.id, ctx);
  if (matchingJobs.some((job) => job.status === "blocked")) return { kind: "blocked" };
  return enqueueNewTrackJob(track, ctx);
}

function resolveAlbumFinishStatus(
  percentOfTracks: number,
  trackedCount: number,
  blockedCount: number,
  sourceConfigured: boolean,
  missingCount: number,
): FinishedAlbum["status"] {
  if (percentOfTracks >= 100) return "available";
  if (trackedCount > 0) return "queued";
  if (blockedCount > 0 || (!sourceConfigured && missingCount > 0)) return "blocked";
  return "inLibrary";
}

function finalizeAlbumJobs(
  albumJobs: DownloadJob[],
  albumTracks: LibraryTrackRecord[],
  requestedTrackIds: Set<number> | null,
  uniqueTrackedJobIds: string[],
  queuedJobIds: string[],
  user: LibraryUser | undefined,
) {
  for (const job of albumJobs) {
    if (!job.startedByPlaylist) continue;
    const covered = albumTracks.some(
      (track) =>
        (!requestedTrackIds || requestedTrackIds.has(track.id)) && jobMatchesTrack(job, track),
    );
    if (covered) downloadTracker.setStartedByPlaylist(job.id, null);
  }
  const hasActive = uniqueTrackedJobIds.some((jobId) => {
    const status = downloadTracker.getJob(jobId)?.status;
    return status === "pending" || status === "downloading";
  });
  if (!hasActive) return;
  for (const jobId of queuedJobIds) {
    const job = downloadTracker.getJob(jobId);
    if (job) recordTrackJobQueued(job, user);
  }
}

async function queueMissingTracks(
  album: LibraryAlbumRecord,
  missingTracks: LibraryTrackRecord[],
  ctx: FinishContext,
) {
  const jobIds: string[] = [];
  const trackedJobIds: string[] = [];
  let blockedTracks = 0;
  for (const track of isUnreleased(album.releaseDate) ? [] : missingTracks) {
    const outcome = await processMissingTrack(track, ctx);
    if (outcome.kind === "skipped") return null;
    if (outcome.kind === "queued") {
      jobIds.push(outcome.jobId);
      trackedJobIds.push(outcome.jobId);
    } else if (outcome.kind === "tracked") {
      trackedJobIds.push(outcome.jobId);
    } else if (outcome.kind === "blocked") {
      blockedTracks += 1;
    }
  }
  return { jobIds, trackedJobIds, blockedTracks };
}

function resolveRequestGroupId(
  albumId: number,
  options: AlbumAddOptions,
  requestedTrackIds: Set<number> | null,
  getAlbumJobs: () => DownloadJob[],
) {
  if (options.requestGroupId) return options.requestGroupId;
  if (requestedTrackIds && !isOwnedAlbum(albumId)) return null;
  return getAlbumJobs().find((job) => job.requestGroupId)?.requestGroupId || randomUUID();
}

function createFinishContext(
  album: LibraryAlbumRecord,
  artist: LibraryArtistRecord | undefined,
  albumTracks: LibraryTrackRecord[],
  options: AlbumAddOptions,
  guard: MonitoredAcquireGuard | null,
  requestedTrackIds: Set<number> | null,
  sourceConfigured: boolean,
  getAlbumJobs: () => DownloadJob[],
  refreshAlbumJobs: () => void,
): FinishContext {
  const albumMbid = album.releaseGroupMbid || album.mbid || null;
  const canChangeJobs = () =>
    !guard?.monitoringToken ||
    canAcquireMonitoredAlbum(guard.artistMbid, albumMbid, guard.monitoringToken);
  const requestGroupId = resolveRequestGroupId(album.id, options, requestedTrackIds, getAlbumJobs);
  const { credit, artistAliasesFor } = resolveAlbumCredit(album, artist);
  return {
    album,
    albumMbid,
    albumTracks,
    albumTrackTitles: albumTracks.map((track) => track.title).filter(Boolean),
    releaseMbid: album.metadata?.requestedRelease || null,
    requestGroupId,
    requestKind: requestedTrackIds ? "track" : "album",
    cause:
      options.cause ??
      ({ kind: guard?.monitoringToken ? "monitoring" : "request", playlistId: null } as const),
    sourceConfigured,
    skipCancelledTracks: options.skipCancelledTracks === true,
    credit,
    artistAliasesFor,
    canChangeJobs,
    getAlbumJobs,
    applyJobChange: <Value>(change: () => Value, trackId: number): JobChangeResult<Value> => {
      const result = db
        .transaction((): JobChangeResult<Value> => {
          if (!canChangeJobs()) return { kind: "skipped" };
          return isMonitoredTrack(trackId, album.id)
            ? { kind: "applied", value: change() }
            : { kind: "trackSkipped" };
        })
        .immediate();
      refreshAlbumJobs();
      return result;
    },
  };
}

async function finishAlbumInternal(
  albumReference: string | number,
  options: AlbumAddOptions,
  guard: MonitoredAcquireGuard | null,
): Promise<MonitoredAlbumAddResult> {
  const library = libraryForAlbum(albumReference);
  const album = library.albums[0];
  if (!album) return { error: "Album was not found in the library", statusCode: 404 };

  const artist = library.artists.find((entry) => entry.id === album.artistId);
  const mappedAlbum = mapLibraryAlbum(album, artist, library.tracks);
  const albumTracks = library.tracks.filter((track) => album.trackIds.includes(track.id));
  let albumJobs = findAlbumJobs(albumJobKeys(album));
  const requestedTrackIds = options.trackIds ? new Set(options.trackIds.map(Number)) : null;
  const missingTracks = albumTracks.filter(
    (track) =>
      !track.available &&
      track.monitored &&
      !isUnknownTitle(track.title) &&
      (!requestedTrackIds || requestedTrackIds.has(track.id)),
  );
  const sourceConfigured = isAnyDownloadSourceConfigured();
  const ctx = createFinishContext(
    album,
    artist,
    albumTracks,
    options,
    guard,
    requestedTrackIds,
    sourceConfigured,
    () => albumJobs,
    () => {
      albumJobs = findAlbumJobs(albumJobKeys(album));
    },
  );
  if (!ctx.canChangeJobs()) return { status: "skipped" };

  const queued = await queueMissingTracks(album, missingTracks, ctx);
  if (!queued) return { status: "skipped" };

  const uniqueTrackedJobIds = [...new Set(queued.trackedJobIds)];
  finalizeAlbumJobs(
    albumJobs,
    albumTracks,
    requestedTrackIds,
    uniqueTrackedJobIds,
    queued.jobIds,
    options.user,
  );
  return {
    ...mappedAlbum,
    jobIds: uniqueTrackedJobIds,
    requestGroupId: uniqueTrackedJobIds.length > 0 ? ctx.requestGroupId : null,
    missingTrackCount: missingTracks.length,
    queuedTrackCount: queued.jobIds.length,
    blockedTrackCount: queued.blockedTracks,
    albumStatus: summarizeAlbumRecord(album, library.tracks),
    status: resolveAlbumFinishStatus(
      mappedAlbum.statistics.percentOfTracks,
      uniqueTrackedJobIds.length,
      queued.blockedTracks,
      sourceConfigured,
      missingTracks.length,
    ),
  };
}

const expectNotSkipped = (result: MonitoredAlbumAddResult): AlbumAddResult =>
  !("error" in result) && result.status === "skipped"
    ? { error: "Album acquisition was unexpectedly skipped", statusCode: 500 }
    : result;

const finishAlbum = async (
  albumReference: string | number,
  options: AlbumAddOptions = {},
): Promise<AlbumAddResult> =>
  expectNotSkipped(await finishAlbumInternal(albumReference, options, null));

function setAlbumMonitored(album: LibraryAlbumRecord, monitored: boolean) {
  db.transaction(() => {
    setLibraryManagement({
      entityKind: "album",
      entityId: album.id,
      monitorMode: monitored ? "monitored" : "unmonitored",
    });
    upsertLibraryAlbum({
      identityKey: album.identityKey,
      artistId: album.artistId,
      title: album.title,
      metadata: { ...album.metadata, monitored },
    });
    setAlbumTracksMonitoredStmt.run(monitored ? 1 : 0, album.id);
  }).immediate();
  invalidateLibraryQueryCache({ persistedGenres: false });
}

function albumTrackArtistNameFor(group: NormalizedAlbum) {
  const artists = new Map<string | null | undefined, string>(
    group.artists.map((artist) => [artist.id, artist.name]),
  );
  const compilation = isVariousArtistsCredit(artists.get(group.artistId), group.artistId);
  return (track: { artistId?: string | null }) =>
    (compilation && artists.get(track.artistId)) || null;
}

function listAlbumRelease(
  album: LibraryAlbumRecord,
  group: NormalizedAlbum,
  release: NormalizedRelease,
  edition: string,
) {
  return chooseLibraryAlbumEdition(
    album.id,
    { ...release, title: release.title || group.title },
    edition,
    albumTrackArtistNameFor(group),
  );
}

function canRelistPlaceholders(
  album: LibraryAlbumRecord | undefined,
  tracks: LibraryTrackRecord[],
  automatic: boolean,
): album is LibraryAlbumRecord & { releaseGroupMbid: string } {
  const meta = album?.metadata;
  const added = Date.parse(meta?.added || "");
  return Boolean(
    album?.releaseGroupMbid &&
    meta?.trackListComplete === true &&
    Number.isFinite(added) &&
    releasedSince(album.releaseDate, added) &&
    (!automatic || isNewRelease(album.releaseDate)) &&
    listsPlaceholders(album, tracks),
  );
}

const isCompleteNamedRelease = (release: NormalizedRelease | null): release is NormalizedRelease =>
  Boolean(
    release &&
    listsEveryTrack(release) &&
    release.tracks.every((track) => Boolean(track.title) && Boolean(track.recordingId || track.id)),
  );

async function relistPlaceholderTracks(albumId: number, { automatic = false } = {}) {
  const library = libraryForAlbum(albumId);
  const album = library.albums[0];
  if (!canRelistPlaceholders(album, library.tracks, automatic)) return;
  const group = await metadataLookups
    .add(() =>
      getMetadataAlbumByMbid(album.releaseGroupMbid, {
        withFallbackReleases: true,
        forceRefresh: true,
      }),
    )
    .catch((error: unknown) => {
      logger.info("library", "Could not read an album's track list again", {
        albumId,
        message: asAppError(error)?.message || String(error),
      });
      return null;
    });
  if (!group) return;
  const meta = album.metadata;
  const edition = meta?.edition || "standard";
  const release = chooseRequestedRelease(group, {
    requestedRelease: meta?.requestedRelease,
    listedRelease: meta?.trackList?.release,
    edition,
  });
  if (isCompleteNamedRelease(release)) listAlbumRelease(album, group, release, edition);
}

type ValidatedReleaseTrack = NormalizedRelease["tracks"][number] & {
  trackMbid: string;
  title: string;
};

type ValidatedAlbumPayload = {
  metadata: NormalizedAlbum;
  selectedRelease: NormalizedRelease;
  tracks: ValidatedReleaseTrack[];
  resolvedAlbumName: string;
  albumArtist: string;
  providerArtist: NormalizedAlbum["artists"][number] | null;
  compilation: boolean;
  trackArtists: Map<string, NormalizedAlbum["artists"][number]>;
  albumArtistId: string;
};

function selectReleaseAndTracks(
  metadata: NormalizedAlbum,
  edition: string,
  existingAlbum: LibraryAlbumRecord | null,
  requestedReleaseMbid: string | null | undefined,
): { selectedRelease: NormalizedRelease; tracks: ValidatedReleaseTrack[] } | LibraryFailure {
  // The edition an album was asked for stays its edition when it is asked
  // for again, whatever release its files later turn out to be.
  const previousRequested =
    existingAlbum?.metadata?.edition === edition ? existingAlbum.metadata.requestedRelease : null;
  const selectedRelease = chooseRequestedRelease(metadata, {
    requestedRelease: requestedReleaseMbid || previousRequested,
    listedRelease: existingAlbum?.metadata?.trackList?.release,
    edition,
  });
  const tracks = (selectedRelease?.tracks ?? [])
    .map((track) => ({
      ...track,
      trackMbid: String(track.recordingId || track.id || "").trim(),
      title: String(track.title || "").trim(),
    }))
    .filter(
      (track) => Boolean(track.trackMbid) && Boolean(track.title) && !isSilenceTrack(track.title),
    );
  if (!selectedRelease || tracks.length === 0) {
    return {
      error: "Album metadata does not contain an unambiguous track list",
      statusCode: 422,
      code: "ambiguous_identity",
    };
  }
  return { selectedRelease, tracks };
}

function verifyAlbumIdentity(
  metadata: NormalizedAlbum,
  normalizedAlbumMbid: string,
  artistMbid: string,
): LibraryFailure | null {
  if (metadata.id && normId(metadata.id) !== normalizedAlbumMbid.toLowerCase()) {
    return {
      error: "Album metadata does not unambiguously identify the requested album",
      statusCode: 422,
      code: "ambiguous_identity",
    };
  }
  const providerArtistIds = [metadata.artistId, ...metadata.artists.map((entry) => entry.id)]
    .map(normId)
    .filter(Boolean);
  if (artistMbid && providerArtistIds.length > 0 && !providerArtistIds.includes(artistMbid)) {
    return {
      error: "Album metadata does not unambiguously identify the requested artist",
      statusCode: 422,
      code: "ambiguous_identity",
    };
  }
  return null;
}

function validateAlbumMetadata(
  metadata: NormalizedAlbum,
  normalizedAlbumMbid: string,
  artist: LibraryArtistProjection,
  albumName: string,
  edition: string,
  existingAlbum: LibraryAlbumRecord | null,
  requestedReleaseMbid: string | null | undefined,
): ValidatedAlbumPayload | LibraryFailure {
  const artistMbid = normId(artist.mbid);
  const identityError = verifyAlbumIdentity(metadata, normalizedAlbumMbid, artistMbid);
  if (identityError) return identityError;

  const selected = selectReleaseAndTracks(metadata, edition, existingAlbum, requestedReleaseMbid);
  if (isLibraryFailure(selected)) return selected;
  const resolvedAlbumName = (metadata.title || albumName).trim();
  if (!resolvedAlbumName) {
    return {
      error: "Album metadata does not contain an unambiguous album name",
      statusCode: 422,
      code: "ambiguous_identity",
    };
  }
  const providerArtist =
    metadata.artists.find((entry) => normId(entry.id) === artistMbid) ??
    metadata.artists[0] ??
    null;
  // A compilation keeps "Various Artists" on the album, whichever of its
  // artists it was requested from, and names each track's own artist.
  const albumArtist = isVariousArtistsCredit(null, metadata.artistId)
    ? "Various Artists"
    : artist.name || (providerArtist ? providerArtist.name : "");
  const compilation =
    isVariousArtistsCredit(artist.name, artist.mbid) || isVariousArtistsCredit(albumArtist);
  return {
    metadata,
    ...selected,
    resolvedAlbumName,
    albumArtist,
    providerArtist,
    compilation,
    trackArtists: new Map(metadata.artists.map((entry) => [normId(entry.id), entry])),
    albumArtistId: normId(providerArtist ? providerArtist.id : null),
  };
}

function extractCreditName(credit: unknown) {
  if (typeof credit === "string") return credit.trim();
  return isRecord(credit) && typeof credit.name === "string" ? credit.name.trim() : "";
}

function prepareTrackForSave(track: ValidatedReleaseTrack) {
  const identityKey = buildIdentityKey("recording", track.trackMbid);
  const parsed = readJsonRecord(existingTrackMetaStmt.get(identityKey)?.metadata_json);
  const storedMs = Number(parsed?.durationMs);
  const storedDurationMs = Number.isFinite(storedMs) && storedMs > 0 ? storedMs : null;
  const storedCredits = Array.isArray(parsed?.credits)
    ? parsed.credits
        .map(extractCreditName)
        .filter((name) => Boolean(name) && !isVariousArtistsCredit(name))
    : [];
  const incomingCredits = (track.credits ?? [])
    .map((credit) => credit.name.trim())
    .filter((name) => Boolean(name) && !isVariousArtistsCredit(name));
  const incomingDuration =
    track.durationMs != null && track.durationMs > 0 ? track.durationMs : null;
  return {
    track,
    identityKey,
    durationMs: incomingDuration ?? storedDurationMs,
    credits: incomingCredits.length > 0 ? incomingCredits : storedCredits,
  };
}

const creditedArtistForTrack = (track: ValidatedReleaseTrack, payload: ValidatedAlbumPayload) => {
  const credited = payload.trackArtists.get(normId(track.artistId)) ?? null;
  if (!credited) return null;
  return payload.compilation || normId(credited.id) !== payload.albumArtistId ? credited : null;
};

function resolveTrackCredits(
  track: ValidatedReleaseTrack,
  artist: LibraryArtistProjection,
  payload: ValidatedAlbumPayload,
) {
  const trackCredit = creditedArtistForTrack(track, payload);
  const defaultArtistId = payload.compilation ? null : artist.mbid;
  const fallbackName = artist.name || payload.providerArtist?.name || null;
  return {
    artistName: trackCredit?.name.trim() || fallbackName,
    artistMbids: track.credits?.length
      ? track.credits.map((credit) => credit.mbid)
      : [track.artistId || defaultArtistId],
    aliases: payload.compilation ? trackCredit?.aliases : undefined,
  };
}

function persistAlbumTrack(
  albumId: number,
  prepared: ReturnType<typeof prepareTrackForSave>,
  artist: LibraryArtistProjection,
  payload: ValidatedAlbumPayload,
  monitored: boolean,
) {
  const { track, identityKey, durationMs, credits } = prepared;
  const credit = resolveTrackCredits(track, artist, payload);
  const trackNumber = track.trackPosition || track.trackNumber || 0;
  const trackRecord = upsertLibraryTrack({
    identityKey,
    mbid: track.trackMbid,
    title: track.title,
    artistName: credit.artistName,
    artistMbids: credit.artistMbids,
    metadata: {
      id: track.trackMbid,
      foreignRecordingId: track.trackMbid,
      foreignTrackId: track.id || track.trackMbid,
      librarySource: "aurral",
      ...(durationMs != null && { durationMs }),
      ...(credits.length > 0 && { credits }),
      mediumNumber: track.mediumNumber,
      trackNumber,
      ...(credit.aliases?.length && { artistAliases: credit.aliases }),
    },
  });
  linkLibraryAlbumTrack({
    albumId,
    trackId: trackRecord.id,
    discNumber: track.mediumNumber || 1,
    trackNumber,
    monitored,
  });
  return trackRecord.id;
}

function parseTrackListField(record: Record<string, unknown> | null) {
  if (!isRecord(record?.trackList)) return null;
  const { release, rule } = record.trackList;
  return {
    release: typeof release === "string" ? release : null,
    rule: typeof rule === "number" ? rule : null,
  };
}

function resolveTrackListRule(
  normalizedAlbumMbid: string,
  preparedTracks: ReturnType<typeof prepareTrackForSave>[],
  existingAlbum: LibraryAlbumRecord | null,
) {
  const row = liveAlbumMetaStmt.get(buildIdentityKey("release-group", normalizedAlbumMbid));
  const trackList =
    parseTrackListField(readJsonRecord(row?.metadata_json)) ??
    existingAlbum?.metadata?.trackList ??
    null;
  if (!trackList?.release) return LIBRARY_TRACK_LIST_RULE;
  const rule = trackList.rule ?? 0;
  if (rule < LIBRARY_TRACK_LIST_RULE && preparedTracks.some((entry) => entry.durationMs == null)) {
    return trackList.rule ?? 2;
  }
  return LIBRARY_TRACK_LIST_RULE;
}

const resolveAlbumMonitorMode = (
  options: AlbumAddOptions,
  userRequest: boolean,
  existingId: string | undefined,
) =>
  options.monitorMode ||
  (userRequest ? "monitored" : getLibraryManagementEntry("album", existingId)?.monitorMode) ||
  null;

const textOrNull = (value: string | null | undefined) => value || null;

function saveValidatedAlbum(
  normalizedAlbumMbid: string,
  artist: LibraryArtistProjection,
  payload: ValidatedAlbumPayload,
  edition: string,
  existing: MappedLibraryAlbum | null,
  existingAlbum: LibraryAlbumRecord | null,
  options: AlbumAddOptions,
  userRequest: boolean,
  wasMonitored: boolean,
) {
  const { metadata, selectedRelease, tracks, resolvedAlbumName, albumArtist } = payload;
  const preparedTracks = tracks.map(prepareTrackForSave);
  const trackListRule = resolveTrackListRule(normalizedAlbumMbid, preparedTracks, existingAlbum);
  const releaseId = textOrNull(selectedRelease.id);
  const releaseDate = textOrNull(metadata.releaseDate) ?? textOrNull(selectedRelease.releaseDate);

  const albumRecord = upsertLibraryAlbum({
    identityKey: buildIdentityKey("release-group", normalizedAlbumMbid),
    releaseGroupMbid: normalizedAlbumMbid,
    artistId: artist.id,
    title: resolvedAlbumName,
    albumArtist: textOrNull(albumArtist),
    releaseDate,
    metadata: {
      id: normalizedAlbumMbid,
      foreignAlbumId: normalizedAlbumMbid,
      librarySource: "aurral",
      added: existing?.addedAt || new Date().toISOString(),
      monitored: options.monitored !== false,
      trackListComplete: true,
      edition,
      requestedRelease: releaseId,
      trackList: {
        release: releaseId,
        rule: trackListRule,
        recordings: tracks.map((track) => track.trackMbid),
      },
      albumType: metadata.type || "Album",
      disambiguation: textOrNull(metadata.disambiguation),
      secondaryTypes: metadata.secondaryTypes,
      genres: metadata.genres,
      images: metadata.images,
    },
  });

  const trackIds = preparedTracks.map((prepared) =>
    persistAlbumTrack(albumRecord.id, prepared, artist, payload, options.monitored !== false),
  );
  if (userRequest && !wasMonitored) setAlbumTracksMonitoredStmt.run(1, albumRecord.id);
  else if (!wasMonitored && options.monitored !== false) {
    for (const trackId of trackIds) setMissingAlbumTrackMonitoredStmt.run(albumRecord.id, trackId);
  }
  setLibraryManagement({
    entityKind: "album",
    entityId: albumRecord.id,
    monitorMode: resolveAlbumMonitorMode(options, userRequest, existing?.id),
  });
  recordCatalogGenres("album", normalizedAlbumMbid, metadata.genres);
  return albumRecord;
}

async function fetchAndValidateAlbum(
  normalizedAlbumMbid: string,
  artist: LibraryArtistProjection,
  albumName: string,
  edition: string,
  existingAlbum: LibraryAlbumRecord | null,
  releaseMbid: string | null | undefined,
  monitoringAllowed: () => boolean,
): Promise<{ kind: "skipped" } | { kind: "ok"; payload: ValidatedAlbumPayload } | LibraryFailure> {
  let metadata: NormalizedAlbum;
  try {
    metadata = await metadataLookups.add(() =>
      getMetadataAlbumByMbid(normalizedAlbumMbid, { withFallbackReleases: true }),
    );
  } catch (error) {
    logger.warn("library", "Aurral album metadata lookup failed", {
      mbid: normalizedAlbumMbid,
      message: asAppError(error)?.message || String(error),
    });
    return {
      error: "Album metadata is unavailable; the request can be retried",
      statusCode: 503,
      code: "metadata_unavailable",
    };
  }
  if (!monitoringAllowed()) return { kind: "skipped" };
  const payload = validateAlbumMetadata(
    metadata,
    normalizedAlbumMbid,
    artist,
    albumName,
    edition,
    existingAlbum,
    releaseMbid,
  );
  return isLibraryFailure(payload) ? payload : { kind: "ok", payload };
}

function loadExistingAlbum(normalizedAlbumMbid: string, artistId: string) {
  const existing = libraryAlbumForReference(normalizedAlbumMbid);
  if (existing && String(existing.artistId) !== String(artistId)) {
    return albumConflict(ALBUM_OWNED_BY_DIFFERENT_ARTIST_ERROR);
  }
  const wasMonitored = existing !== null && isMonitoredAlbum(existing.id);
  const existingAlbum = existing ? (libraryForAlbum(existing.id).albums[0] ?? null) : null;
  const tracked =
    existing && existingAlbum && existingAlbum.trackIds.length > 0
      ? { existing, existingAlbum }
      : null;
  return { existing, existingAlbum, tracked, wasMonitored };
}

function isTrackedComplete(
  tracked: { existing: MappedLibraryAlbum; existingAlbum: LibraryAlbumRecord },
  edition: string,
  monitorMode: string | null | undefined,
) {
  if (!tracked.existing.managed) {
    setLibraryManagement({
      entityKind: "album",
      entityId: tracked.existing.id,
      monitorMode: monitorMode || null,
    });
  }
  return (
    tracked.existingAlbum.metadata?.trackListComplete === true &&
    (edition !== "expanded" || tracked.existingAlbum.metadata.edition === "expanded")
  );
}

async function finishTrackedAlbum(
  tracked: { existing: MappedLibraryAlbum; existingAlbum: LibraryAlbumRecord },
  userRequest: boolean,
  wasMonitored: boolean,
  options: AlbumAddOptions,
  guard: MonitoredAcquireGuard | null,
) {
  if (userRequest && !wasMonitored) setAlbumMonitored(tracked.existingAlbum, true);
  if (userRequest) await relistPlaceholderTracks(tracked.existingAlbum.id);
  return finishAlbumInternal(tracked.existing.id, options, guard);
}

const makeMonitoringGuard = (guard: MonitoredAcquireGuard | null, albumMbid: string) => {
  const token = guard?.monitoringToken ?? null;
  return () => !token || canAcquireMonitoredAlbum(guard?.artistMbid, albumMbid, token);
};

function resolveAlbumAddTarget(
  artistId: string | number | undefined,
  releaseGroupMbid: string,
  guard: MonitoredAcquireGuard | null,
) {
  const normalizedAlbumMbid = releaseGroupMbid.trim();
  const artist = libraryArtistFallback(artistId);
  if (!artist) return { error: "Artist not found in the library", statusCode: 404 };
  if (!normalizedAlbumMbid) return { error: "releaseGroupMbid is required", statusCode: 400 };
  const monitoringAllowed = makeMonitoringGuard(guard, normalizedAlbumMbid);
  if (!monitoringAllowed()) return { kind: "skipped" as const };
  const loaded = loadExistingAlbum(normalizedAlbumMbid, artist.id);
  if (isLibraryFailure(loaded)) return loaded;
  return { kind: "ready" as const, normalizedAlbumMbid, artist, monitoringAllowed, ...loaded };
}

async function addAlbumInternal(
  artistId: string | number | undefined,
  releaseGroupMbid: string,
  albumName: string,
  options: AlbumAddOptions,
  guard: MonitoredAcquireGuard | null,
): Promise<MonitoredAlbumAddResult> {
  const target = resolveAlbumAddTarget(artistId, releaseGroupMbid, guard);
  if (isLibraryFailure(target)) return target;
  if (target.kind === "skipped") return { status: "skipped" };
  const {
    normalizedAlbumMbid,
    artist,
    monitoringAllowed,
    existing,
    existingAlbum,
    tracked,
    wasMonitored,
  } = target;
  const userRequest = !guard?.monitoringToken;
  if (userRequest) clearAlbumMonitoringExclusion(normalizedAlbumMbid);

  const edition = options.edition || albumEditionForArtist(artist);
  if (tracked && isTrackedComplete(tracked, edition, options.monitorMode)) {
    return finishTrackedAlbum(tracked, userRequest, wasMonitored, options, guard);
  }

  const validated = await fetchAndValidateAlbum(
    normalizedAlbumMbid,
    artist,
    albumName,
    edition,
    existingAlbum,
    options.releaseMbid,
    monitoringAllowed,
  );
  if (isLibraryFailure(validated)) {
    return tracked
      ? finishTrackedAlbum(tracked, userRequest, wasMonitored, options, guard)
      : validated;
  }
  if (validated.kind === "skipped") return { status: "skipped" };

  const albumRecord = db
    .transaction(() =>
      monitoringAllowed()
        ? saveValidatedAlbum(
            normalizedAlbumMbid,
            artist,
            validated.payload,
            edition,
            existing,
            existingAlbum,
            options,
            userRequest,
            wasMonitored,
          )
        : null,
    )
    .immediate();
  return albumRecord ? finishAlbumInternal(albumRecord.id, options, guard) : { status: "skipped" };
}

export const addMonitoredAlbum = (
  artistId: string | number | undefined,
  releaseGroupMbid: string,
  albumName: string,
  guard: MonitoredAcquireGuard,
  options: AlbumAddOptions = {},
): Promise<MonitoredAlbumAddResult> =>
  addAlbumInternal(artistId, releaseGroupMbid, albumName, options, guard);

const addAlbumUnmonitored = async (
  artistId: string | number | undefined,
  releaseGroupMbid: string,
  albumName: string,
  options: AlbumAddOptions = {},
): Promise<AlbumAddResult> =>
  expectNotSkipped(await addAlbumInternal(artistId, releaseGroupMbid, albumName, options, null));

export async function addAlbum(
  artistId: string | number,
  releaseGroupMbid: string,
  albumName: string,
  options: AlbumAddOptions = {},
): Promise<AlbumAddResult> {
  const albumKey = releaseGroupMbid.trim().toLowerCase();
  if (!albumKey) return addAlbumUnmonitored(artistId, releaseGroupMbid, albumName, options);

  const existingRequest = albumAddInflight.get(albumKey);
  if (existingRequest) {
    const result = await existingRequest;
    if ("artistId" in result && String(result.artistId) !== String(artistId)) {
      return albumConflict(ALBUM_OWNED_BY_DIFFERENT_ARTIST_ERROR);
    }
    return result;
  }

  const request = addAlbumUnmonitored(artistId, releaseGroupMbid, albumName, options).finally(
    () => {
      if (albumAddInflight.get(albumKey) === request) albumAddInflight.delete(albumKey);
    },
  );
  albumAddInflight.set(albumKey, request);
  return request;
}

export type RequestAlbumFromSearchInput = {
  albumMbid?: string | null;
  albumName?: string | null;
  artistMbid?: string | null;
  artistName?: string | null;
  releaseMbid?: string | null;
  user?: LibraryUser;
};

type RequestAlbumDeps = {
  getArtist: (reference: unknown) => LibraryArtistProjection | null;
  addArtist: (
    mbid: string,
    artistName: string,
    options?: ArtistAddOptions,
  ) => Promise<LibraryArtistProjection | LibraryFailure>;
  addAlbum: (
    artistId: string | number,
    releaseGroupMbid: string,
    albumName: string,
    options?: AlbumAddOptions,
  ) => Promise<AlbumAddResult>;
};

async function resolveArtistForAlbumRequest(
  artistMbid: string,
  artistName: string,
  existingAlbum: MappedLibraryAlbum | null,
  user: LibraryUser,
  deps: RequestAlbumDeps,
) {
  const existingArtist = deps.getArtist(artistMbid);
  if (
    existingAlbum &&
    existingArtist &&
    String(existingAlbum.artistId) !== String(existingArtist.id)
  ) {
    throwLibraryError(albumConflict(ALBUM_OWNED_BY_DIFFERENT_ARTIST_ERROR));
  }
  if (existingArtist) return { artist: existingArtist, createdArtist: false };
  if (!hasPermission(user, "addArtist")) {
    throwCodedError("Permission required: addArtist to create the album artist", 403);
  }
  const created = await deps.addArtist(artistMbid, artistName, { user, albumOnly: true });
  throwLibraryError(created);
  return { artist: created, createdArtist: true };
}

function requirePair(
  first: string | null | undefined,
  second: string | null | undefined,
  message: string,
): [string, string] {
  const a = (first || "").trim();
  const b = (second || "").trim();
  if (!a || !b) throwCodedError(message, 400);
  return [a, b];
}

export async function requestAlbumFromSearch(
  input: RequestAlbumFromSearchInput = {},
  deps: RequestAlbumDeps = {
    getArtist: libraryArtistFallback,
    addArtist: addArtistCore,
    addAlbum,
  },
) {
  const [albumMbid, albumName] = requirePair(
    input.albumMbid,
    input.albumName,
    "albumMbid and albumName are required",
  );
  const [artistMbid, artistName] = requirePair(
    input.artistMbid,
    input.artistName,
    "artistMbid and artistName are required",
  );
  const user = input.user ?? null;

  const existingAlbum = libraryAlbumForReference(albumMbid);
  const { artist, createdArtist } = await resolveArtistForAlbumRequest(
    artistMbid,
    artistName,
    existingAlbum,
    user,
    deps,
  );
  if (!artist.id) throwCodedError("Failed to resolve artist in the library", 503);

  const album = await deps.addAlbum(artist.id, albumMbid, albumName, {
    user,
    releaseMbid: input.releaseMbid ?? null,
  });
  throwLibraryError(album);
  return {
    success: true as const,
    artist,
    album,
    createdArtist,
    createdAlbum: !existingAlbum,
    triggeredSearch: album.jobIds.length > 0,
    status: album.status,
    jobIds: album.jobIds,
    requestGroupId: album.requestGroupId,
    albumStatus: album.albumStatus,
  };
}

export async function setAlbumMonitoring(
  albumId: unknown,
  { monitored }: { monitored?: unknown } = {},
) {
  if (typeof monitored !== "boolean") {
    return {
      error: "monitored must be true or false",
      statusCode: 400,
      code: "invalid_monitored" as const,
    };
  }
  return serializeMonitoringUpdate(albumMonitoringUpdates, Number(albumId), async () => {
    const resolved = resolveManagedAlbum(albumId);
    if (isLibraryFailure(resolved)) return resolved;
    const { album, mappedAlbum } = resolved;
    setAlbumMonitored(album, monitored);
    if (monitored) {
      const albumMbid = album.releaseGroupMbid || album.mbid;
      clearAlbumMonitoringExclusion(albumMbid);
      await relistPlaceholderTracks(album.id);
      const result =
        albumMbid && album.metadata?.trackListComplete !== true
          ? await addAlbumUnmonitored(album.artistId, albumMbid, album.title)
          : await finishAlbum(album.id);
      return isLibraryFailure(result) ? result : { ...result, monitored: true as const };
    }
    const cancellation = await cancelAlbumJobs(albumJobKeys(album));
    return {
      ...mappedAlbum,
      monitored: false as const,
      ...cancellation,
      albumStatus: getAlbumStatus(album.id),
    };
  });
}

function pickManagedAlbumForTrack(
  managedAlbums: readonly LibraryAlbumRecord[],
  albumMbid: string | null,
  albumName: string | null = null,
  ownedAlbumIds?: ReadonlySet<number>,
) {
  const group = normId(albumMbid);
  if (group) {
    return (
      managedAlbums.find((entry) => albumJobKeys(entry).some((key) => normId(key) === group)) ??
      null
    );
  }
  const title = (albumName || "").trim().toLocaleLowerCase();
  if (title) {
    return managedAlbums.find((entry) => entry.title.trim().toLocaleLowerCase() === title) ?? null;
  }
  const missing = ownedAlbumIds?.size
    ? managedAlbums.filter((entry) => !ownedAlbumIds.has(entry.id))
    : managedAlbums;
  const pool = missing.length ? missing : managedAlbums;
  return pool.find((entry) => isMonitoredAlbum(entry.id)) ?? pool[0] ?? null;
}

async function cancelUnmonitoredTrackJobs(
  library: ReturnType<typeof getLibraryForTrackIds>,
  track: LibraryTrackRecord,
  managedAlbums: LibraryAlbumRecord[],
  scopedAlbum: LibraryAlbumRecord | null = null,
) {
  const filesToCancel = scopedAlbum
    ? track.files.filter(
        (file) =>
          file.albumId === scopedAlbum.id || (file.albumId == null && library.albums.length === 1),
      )
    : track.files;
  const upgrades = await cancelFileUpgradeJobs(
    filesToCancel.map((file) => file.path).filter(Boolean),
  );
  const cancelledJobIds = [...upgrades.cancelledJobIds];
  let cleanupFailed = upgrades.cleanupFailed;
  if (scopedAlbum) {
    const albumCancellation = await cancelTrackJobs(albumJobKeys(scopedAlbum), track);
    cancelledJobIds.push(...albumCancellation.cancelledJobIds);
    cleanupFailed ||= albumCancellation.cleanupFailed;
    if (!scopedAlbum.managed && library.albums.length === 1) {
      const fallback = await cancelLibraryTrackJobs(track, trackAlbumOwnerNames(library, track));
      cancelledJobIds.push(...fallback.cancelledJobIds);
      cleanupFailed ||= fallback.cleanupFailed;
    }
    return { cancelledJobIds, cleanupFailed };
  }
  if (managedAlbums.length === 0) {
    const cancellation = await cancelLibraryTrackJobs(track, trackAlbumOwnerNames(library, track));
    cancelledJobIds.push(...cancellation.cancelledJobIds);
    return { cancelledJobIds, cleanupFailed: cleanupFailed || cancellation.cleanupFailed };
  }
  for (const album of managedAlbums) {
    const cancellation = await cancelTrackJobs(albumJobKeys(album), track);
    cancelledJobIds.push(...cancellation.cancelledJobIds);
    cleanupFailed ||= cancellation.cleanupFailed;
  }
  return { cancelledJobIds, cleanupFailed };
}

function resolveScopedTrackAlbum(
  albums: readonly LibraryAlbumRecord[],
  albumId: number | null,
  albumMbid: string | null,
  albumName: string | null,
): LibraryAlbumRecord | null | LibraryFailure {
  if (albumId != null) {
    return (
      albums.find((entry) => entry.id === albumId) ?? {
        error: "Track was not found on that album",
        statusCode: 404,
        code: "not_found" as const,
      }
    );
  }
  if (albumMbid || albumName) {
    return pickManagedAlbumForTrack(albums, albumMbid, albumName);
  }
  return null;
}

function resolveTargetAlbumForMonitoring(
  scopedAlbum: LibraryAlbumRecord | null,
  managedAlbums: readonly LibraryAlbumRecord[],
  track: LibraryTrackRecord,
  albumMbid: string | null,
  albumName: string | null,
) {
  if (scopedAlbum) return scopedAlbum.managed ? scopedAlbum : null;
  const ownedAlbumIds = new Set(
    track.files.flatMap((file) => (file.available && file.albumId != null ? [file.albumId] : [])),
  );
  return pickManagedAlbumForTrack(managedAlbums, albumMbid, albumName, ownedAlbumIds);
}

async function applyTrackMonitoringUpdate(
  trackId: number,
  monitored: boolean,
  parsedAlbumId: number | null,
  albumMbid: string | null,
  albumName: string | null,
) {
  const library = getLibraryForTrackIds({ ids: [trackId] });
  const track = library.tracks.find((entry) => entry.id === trackId);
  if (!track) {
    return {
      error: "Track was not found in the library",
      statusCode: 404,
      code: "not_found" as const,
    };
  }
  const scopedAlbum = resolveScopedTrackAlbum(library.albums, parsedAlbumId, albumMbid, albumName);
  if (scopedAlbum && isLibraryFailure(scopedAlbum)) return scopedAlbum;

  const managedAlbums = library.albums.filter((album) => album.managed);
  if (scopedAlbum) setTrackMonitoredOnAlbumStmt.run(Number(monitored), scopedAlbum.id, trackId);
  else setTrackMonitoredStmt.run(Number(monitored), trackId);
  invalidateLibraryQueryCache({ persistedGenres: false });

  const targetAlbum = resolveTargetAlbumForMonitoring(
    scopedAlbum,
    managedAlbums,
    track,
    albumMbid,
    albumName,
  );
  let cancelledJobIds: string[] = [];
  let queuedJobIds: string[] = [];
  let cleanupFailed = false;
  if (!monitored) {
    ({ cancelledJobIds, cleanupFailed } = await cancelUnmonitoredTrackJobs(
      library,
      track,
      managedAlbums,
      scopedAlbum,
    ));
  } else if (targetAlbum) {
    const result = await serializeMonitoringUpdate(albumMonitoringUpdates, targetAlbum.id, () =>
      finishAlbum(targetAlbum.id, { trackIds: [trackId] }),
    );
    if (!isLibraryFailure(result)) queuedJobIds = result.jobIds;
  }
  return {
    libraryId: String(trackId),
    ...(scopedAlbum && { albumId: String(scopedAlbum.id) }),
    monitored,
    cancelledJobIds,
    queuedJobIds,
    cleanupFailed,
    ...(!targetAlbum && { albumManaged: false as const }),
  };
}

export async function setTrackMonitoring(
  libraryTrackId: unknown,
  {
    monitored,
    albumId = null,
    albumMbid = null,
    albumName = null,
  }: {
    monitored?: unknown;
    albumId?: unknown;
    albumMbid?: string | null;
    albumName?: string | null;
  } = {},
) {
  if (typeof monitored !== "boolean") {
    return {
      error: "monitored must be true or false",
      statusCode: 400,
      code: "invalid_monitored" as const,
    };
  }
  const parsed = parsePositiveIntId(libraryTrackId, "Track ID");
  if (isLibraryFailure(parsed)) return parsed;
  const trackId = parsed.id;
  let parsedAlbumId: number | null = null;
  if (albumId != null && String(albumId).trim() !== "") {
    const resolvedAlbumId = parsePositiveIntId(albumId, "Album ID");
    if (isLibraryFailure(resolvedAlbumId)) return resolvedAlbumId;
    parsedAlbumId = resolvedAlbumId.id;
  }

  return serializeMonitoringUpdate(trackMonitoringUpdates, trackId, () =>
    applyTrackMonitoringUpdate(trackId, monitored, parsedAlbumId, albumMbid, albumName),
  );
}

function resolveTrackIdByMbid(mbid: string, albumMbid: string | null, albumName: string | null) {
  const group = normId(albumMbid);
  if (group) return trackIdByMbidOnAlbumStmt.get(mbid, group, group)?.id ?? null;
  const title = (albumName || "").trim();
  if (title) return trackIdByMbidOnAlbumTitleStmt.get(mbid, title)?.id ?? null;
  return trackIdByMbidStmt.get(mbid)?.id ?? null;
}

function resolveTrackIdForMonitoring(
  libraryTrackId: unknown,
  trackMbid: string | null,
  albumMbid: string | null,
  albumName: string | null,
) {
  const rawId = String(libraryTrackId ?? "").trim();
  if (/^\d+$/.test(rawId)) return Number(rawId);
  const mbid = (trackMbid || "").trim();
  return mbid ? resolveTrackIdByMbid(mbid, albumMbid, albumName) : null;
}

// A track asked for from an album's page goes to that album when the
// Library holds it there.
export async function monitorTrack({
  libraryTrackId = null,
  trackMbid = null,
  albumMbid = null,
  albumName = null,
}: {
  libraryTrackId?: unknown;
  trackMbid?: string | null;
  albumMbid?: string | null;
  albumName?: string | null;
} = {}) {
  const trackId = resolveTrackIdForMonitoring(libraryTrackId, trackMbid, albumMbid, albumName);
  if (!trackId) return null;
  const result = await setTrackMonitoring(trackId, { monitored: true, albumMbid, albumName });
  if (isLibraryFailure(result)) return null;
  return "albumManaged" in result && result.albumManaged === false ? null : result;
}

export async function searchAlbumMissingTracks(albumId: string | number) {
  const id = Number(albumId);
  return serializeMonitoringUpdate(albumMonitoringUpdates, id, async () => {
    await relistPlaceholderTracks(id, { automatic: true });
    return finishAlbum(id, {
      skipCancelledTracks: true,
      cause: { kind: "missing", playlistId: null },
    });
  });
}

export async function cancelAlbum(albumId: unknown, user: NonNullable<LibraryUser>) {
  const resolved = resolveManagedAlbum(albumId);
  if (isLibraryFailure(resolved)) return resolved;
  const result = await cancelAlbumJobs(albumJobKeys(resolved.album), user);
  if (!result) return { error: "You can only cancel your own downloads", statusCode: 403 };
  return { libraryId: resolved.mappedAlbum.id, ...result };
}

export async function setAlbumEdition(albumId: string, releaseMbid: string) {
  const id = Number(albumId);
  const library = Number.isSafeInteger(id) ? libraryForAlbum(id) : null;
  const album = library?.albums.find((entry) => entry.id === id);
  const releaseGroupMbid = album?.releaseGroupMbid;
  if (!album || !releaseGroupMbid) {
    return { error: "Album was not found in the library", statusCode: 404 };
  }
  let group: NormalizedAlbum;
  try {
    group = await metadataLookups.add(() =>
      getMetadataAlbumByMbid(releaseGroupMbid, {
        withFallbackReleases: true,
        forceRefresh: listsPlaceholders(album, library?.tracks ?? []),
      }),
    );
  } catch {
    return {
      error: "Album metadata is unavailable; try again",
      statusCode: 503,
      code: "metadata_unavailable" as const,
    };
  }
  const wanted = normId(releaseMbid);
  const release = group.releases.find((entry) => entry.id.toLowerCase() === wanted);
  if (!release || !listsEveryTrack(release)) {
    return { error: "The album has no such edition", statusCode: 422 };
  }
  return serializeMonitoringUpdate(albumMonitoringUpdates, album.id, async () => {
    const current = libraryForAlbum(album.id);
    const currentAlbum = current.albums.find((entry) => entry.id === album.id);
    if (!currentAlbum?.releaseGroupMbid) {
      return { error: "Album was not found in the library", statusCode: 404 };
    }
    const artist = current.artists.find((entry) => entry.id === currentAlbum.artistId) ?? null;
    listAlbumRelease(currentAlbum, group, release, albumEditionForArtist(artist));
    const retag = await retagLibraryAlbum(currentAlbum.id, group, release);
    return { success: true as const, releaseMbid: release.id, retag };
  });
}

function syncRefreshedArtistName(artist: { mbid: string | null } | null, group: NormalizedAlbum) {
  const primary = group.artists.find((entry) => entry.id === group.artistId) ?? group.artists[0];
  if (!artist || !primary?.name) return;
  if (artist.mbid && artist.mbid.toLowerCase() !== primary.id.toLowerCase()) return;
  const targetMbid = artist.mbid || primary.id;
  upsertLibraryArtist({
    identityKey: buildIdentityKey("mbid", targetMbid),
    mbid: targetMbid,
    name: primary.name,
    sortName: primary.sortName || primary.name,
    overwriteName: true,
  });
}

export async function refreshAlbumTags(albumId: string) {
  const id = Number(albumId);
  const library = Number.isSafeInteger(id) ? libraryForAlbum(id) : null;
  const album = library?.albums.find((entry) => entry.id === id);
  if (!album) {
    return { error: "Album was not found in the library", statusCode: 404 };
  }
  const releaseGroupMbid = album.releaseGroupMbid;
  if (!releaseGroupMbid) {
    return { error: "Match the album to MusicBrainz first", statusCode: 422 };
  }
  let group: NormalizedAlbum;
  try {
    group = await metadataLookups.add(() =>
      getMetadataAlbumByMbid(releaseGroupMbid, {
        withFallbackReleases: true,
        forceRefresh: true,
      }),
    );
  } catch {
    return {
      error: "Album metadata is unavailable; try again",
      statusCode: 503,
      code: "metadata_unavailable" as const,
    };
  }
  const release = chooseLibraryRelease(group);
  if (!release || !listsEveryTrack(release)) {
    return { error: "Album metadata has no complete tracklist to apply", statusCode: 422 };
  }
  return serializeMonitoringUpdate(albumMonitoringUpdates, album.id, async () => {
    const current = libraryForAlbum(album.id);
    const currentAlbum = current.albums.find((entry) => entry.id === album.id);
    if (!currentAlbum?.releaseGroupMbid) {
      return { error: "Album was not found in the library", statusCode: 404 };
    }
    const artist = current.artists.find((entry) => entry.id === currentAlbum.artistId) ?? null;
    recordCatalogGenres("album", currentAlbum.releaseGroupMbid, group.genres);
    if (
      currentAlbum.metadata?.trackListComplete === true ||
      currentAlbum.metadata?.requestedRelease
    ) {
      listAlbumRelease(currentAlbum, group, release, albumEditionForArtist(artist));
    } else {
      storeLibraryAlbumTrackList(currentAlbum.id, {
        release: { ...release, title: release.title || group.title },
        artistNameFor: albumTrackArtistNameFor(group),
        adopt: true,
      });
    }
    const retag = await retagLibraryAlbum(currentAlbum.id, group, release);
    if (retag.updated > 0) {
      syncRefreshedArtistName(artist, group);
      invalidateLibraryQueryCache({ persistedGenres: false });
    }
    return { success: true as const, releaseMbid: release.id, retag };
  });
}

export async function refreshArtistTags(artistRef: string) {
  const numericId = Number(artistRef);
  const artist =
    Number.isSafeInteger(numericId) && numericId > 0
      ? db
          .prepare<[number], { id: number }>("SELECT id FROM library_artists WHERE id = ?")
          .get(numericId)
      : db
          .prepare<[string], { id: number }>(
            "SELECT id FROM library_artists WHERE lower(mbid) = lower(?) ORDER BY id LIMIT 1",
          )
          .get(artistRef.trim());
  if (!artist) {
    return { error: "Artist was not found in the library", statusCode: 404 };
  }
  const albums = db
    .prepare<[number], { id: number }>(
      `SELECT DISTINCT album.id
       FROM library_albums AS album
       JOIN library_media_files AS file
         ON file.album_id = album.id
        AND file.source = 'aurral'
        AND file.available = 1
       WHERE album.artist_id = ?
         AND album.release_group_mbid IS NOT NULL
       ORDER BY album.id`,
    )
    .all(artist.id);
  let refreshedAlbums = 0;
  let updated = 0;
  let unavailable = 0;
  const unchanged: string[] = [];
  const failed: string[] = [];
  for (const album of albums) {
    const result = await refreshAlbumTags(String(album.id));
    if ("error" in result) {
      if ("code" in result) unavailable += 1;
      continue;
    }
    refreshedAlbums += 1;
    updated += result.retag.updated;
    unchanged.push(...result.retag.unchanged);
    failed.push(...result.retag.failed);
  }
  if (albums.length > 0 && refreshedAlbums === 0 && unavailable > 0) {
    return {
      error: "Album metadata is unavailable; try again",
      statusCode: 503,
      code: "metadata_unavailable" as const,
    };
  }
  return {
    success: true as const,
    albums: refreshedAlbums,
    retag: { updated, unchanged, failed },
  };
}
