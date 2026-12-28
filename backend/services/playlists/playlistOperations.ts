import { browseCoverSchema } from "../discovery/browseCoverSchema.ts";
import { researchLibraryAlbum } from "../libraryAlbumResearchService.ts";
import { db } from "../../config/db-sqlite.ts";
import { DEFAULT_FLOW_SIZE } from "../../../lib/flows.ts";
import { randomUUID } from "crypto";
import * as v from "valibot";
import { asAppError } from "../../../lib/errors.ts";
import { ownerCan, playlistDownload } from "../downloadJobs/playlistOwnerStatus.ts";
import { dbOps } from "../../db/helpers/index.ts";
import {
  recordFlowGenerationStarted,
  recordFlowTracksGenerated,
  recordPlaylistTracksAdded,
  recordTrackJobQueued,
  recordTrackJobSearching,
} from "../aurralHistoryService.ts";
import { withCompilationCredit } from "../downloadJobs/compilationCredit.ts";
import {
  flowPlaylistConfig,
  isSyncedStaticPlaylist,
  normalizeImportSource,
} from "./flowPlaylistConfig.ts";
import {
  buildCoreTrackIdentity,
  buildImportTrackIdentity,
  buildPlaylistTrackIdentity,
  filterMissingPlaylistTracks,
  normalizePlaylistTrack,
  recordingsConflict,
} from "./playlistTracks.ts";
import {
  fileExists,
  removePlaylistFileIfUnshared,
  reuseTrackForPlaylist,
} from "../downloadJobs/fileReuse.ts";
import { downloadTracker } from "../downloadJobs/downloadTracker.ts";
import { resolveAurralOwnedTrackJob } from "../libraryTrackResearchService.ts";
import { isAurralOwnedPath } from "../qualityProfile.ts";
import { playlistManager } from "./playlistManager.ts";
import { isAnyDownloadSourceConfigured } from "../downloadSourceService.ts";
import { downloadWorker } from "../downloadJobs/downloadWorker.ts";
import { withPlaylistMutationLock } from "../downloadJobs/downloadLocks.ts";
import { withPlaylistMutation } from "../downloadJobs/mutationGuards.ts";
import { withLock } from "../jobs/queue.ts";
import { flowRunSpec } from "../flows/flowTrackSource.ts";
import type { DownloadJob } from "../downloadJobs/downloadTracker.ts";
import type { ArtistMatchFields } from "../../../lib/artistMatch.ts";
import type { FlowConfig, StaticPlaylist } from "./flowPlaylistConfig.ts";
import type { PlaylistTrack, PlaylistTrackInput } from "./playlistTracks.ts";
import { schedulePlaylistMbidEnrichment } from "../playlistMbidEnrichmentService.ts";
import { filterBlockedArtistsForUser } from "../discovery/feedback.ts";
import {
  activatePlaylistDownloadGeneration,
  restoreDownloadJobCancellations,
} from "../downloadJobs/downloadCancellation.ts";
import { cancelPlaylistDownloadWork } from "../downloadJobs/downloadCancellationService.ts";
import type {
  LibraryAlbumTracksRow,
  LibraryMediaFilesRow,
  LibraryTracksRow,
} from "../../db/rows.ts";
import {
  discardLibraryJobs,
  jobAlbumConflicts,
  jobFitsPlaylistTrack,
  linkTracksToLibrary,
  releaseLibraryJobs,
} from "./playlistLibrary.ts";
import { unknownList } from "../../../lib/unknownList.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import { reorderInPlace } from "../../../lib/reorderInPlace.ts";
import { finalizeQualityUpgradeFailure } from "../qualityUpgradeOutcome.ts";

const operationTokenKey = (scope: string) => `playlistOperationTokens:${encodeURIComponent(scope)}`;

export function createPlaylistOperationToken() {
  return `${Date.now()}-${randomUUID()}`;
}

export function markLatestPlaylistOperationToken(scope: string, token: string) {
  const safeScope = String(scope || "").trim();
  const safeToken = String(token || "").trim();
  if (!safeScope || !safeToken) return;
  dbOps.setJSONSetting(operationTokenKey(safeScope), safeToken);
}

export function getLatestPlaylistOperationToken(scope: string) {
  const safeScope = String(scope || "").trim();
  if (!safeScope) return null;
  return dbOps.getJSONSetting(operationTokenKey(safeScope), v.string());
}

export function restorePlaylistOperationToken({
  scope,
  token,
  previousToken,
}: { scope?: string; token?: string; previousToken?: string | null } = {}) {
  const safeScope = String(scope || "").trim();
  const safeToken = String(token || "").trim();
  if (!safeScope || !safeToken || getLatestPlaylistOperationToken(safeScope) !== safeToken) {
    return false;
  }
  dbOps.setJSONSetting(operationTokenKey(safeScope), previousToken ?? null);
  return true;
}

function isLatestPlaylistOperationToken(scope: unknown, token: unknown) {
  const safeScope = String(scope || "").trim();
  const safeToken = String(token || "").trim();
  if (!safeScope || !safeToken) return true;
  return getLatestPlaylistOperationToken(safeScope) === safeToken;
}

function normalizeTrackList(value: unknown): PlaylistTrack[] {
  return unknownList(value)
    .map((track) => normalizePlaylistTrack(track && typeof track === "object" ? track : null))
    .filter((track): track is NonNullable<typeof track> => Boolean(track));
}

const filterBlockedPlaylistTracks = <T extends ArtistMatchFields>(
  ownerUserId: unknown,
  tracks: T[],
) => {
  if (ownerUserId == null) return tracks;
  return filterBlockedArtistsForUser(String(ownerUserId), tracks);
};

type OperationPayload = Record<string, unknown>;

interface FlowOutcome {
  cancelled?: boolean;
  missing?: boolean;
  skipped?: boolean;
  inactiveOwner?: boolean;
  jobIds?: string[];
  tracksQueued?: number;
  empty?: boolean;
  flowName?: string;
}

const withPlaylistOperationLock = <T>(operation: () => T) =>
  withLock("playlist-operation", operation, {
    ttlMs: 180_000,
    waitTimeoutMs: 30 * 60 * 1000,
    retryDelayMs: 250,
  });

const flowSeedingWorker = () => {
  if (!("seedFlowRun" in downloadWorker)) {
    throw new TypeError("Flows are seeded by the download worker process");
  }
  return downloadWorker;
};

const removePlaylistLocalTrackFile = async (
  job: Partial<Pick<DownloadJob, "id" | "finalPath">> | null | undefined,
  playlistId: string,
) => {
  if (!job || typeof job.finalPath !== "string") return;
  await removePlaylistFileIfUnshared(job.finalPath, playlistId, {
    downloadRoot: downloadWorker.downloadRoot,
    excludeJobIds: job.id ? [job.id] : [],
  });
};

async function reuseSavedFlowTracks(flowId: string, jobIds: string[]) {
  for (const jobId of jobIds) {
    const job = downloadTracker.getJob(jobId);
    if (job?.status !== "saved") continue;
    await reuseTrackForPlaylist(job, flowId, {
      downloadRoot: downloadWorker.downloadRoot,
      existingJobId: jobId,
      excludeJobIds: [jobId],
      skipHistory: true,
    }).catch((error: unknown) => {
      console.warn(
        `[Flows] Reuse failed for ${job.artistName} - ${job.trackName}: ${asAppError(error)?.message || error}`,
      );
    });
  }
}

const indexedFileStmt = db.prepare<
  [string],
  Pick<
    LibraryMediaFilesRow,
    "track_id" | "album_id" | "path" | "source" | "duration_ms" | "quality_json"
  > &
    Pick<LibraryTracksRow, "title"> &
    Partial<Pick<LibraryAlbumTracksRow, "track_number" | "disc_number">> & {
      track_mbid: string | null;
      artist_name: string | null;
      artist_mbid: string | null;
      album_title: string | null;
      album_mbid: string | null;
    }
>(`
  SELECT media.track_id, media.album_id, media.path, media.source, media.duration_ms, media.quality_json, track.title, track.mbid AS track_mbid,
    COALESCE(track.artist_name, artist.name) AS artist_name,
    COALESCE(
      track.artist_mbid,
      CASE WHEN track.artist_name IS NULL OR track.artist_name = artist.name THEN artist.mbid END
    ) AS artist_mbid,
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

const linkIndexedFiles = async (tracks: unknown, ownerUserId: unknown) => {
  const entries: unknown[] = Array.isArray(tracks) ? tracks : [];
  const linked: unknown[] = [];
  for (const track of entries) {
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
        libraryTrackId: file.track_id,
        libraryAlbumId: file.album_id,
      });
    if (!file || !input || !filterBlockedPlaylistTracks(ownerUserId, [input]).length) {
      linked.push(track);
      continue;
    }
    if (!(await fileExists(file.path))) {
      linked.push(track);
      continue;
    }
    linked.push(input);
  }
  return linked;
};

const recordPlaylistHistory = (playlistId: string, { tracksQueued = 0, tracksReused = 0 } = {}) => {
  if (tracksQueued + tracksReused <= 0) return;
  recordPlaylistTracksAdded({
    playlistId,
    tracksQueued,
    tracksReused,
  });
};

function validateFlowRunState(
  safeFlowId: string,
  tokenScope: unknown,
  token: unknown,
  requireEnabled: unknown,
): { outcome: FlowOutcome } | { flow: FlowConfig } {
  if (!isLatestPlaylistOperationToken(tokenScope, token)) return { outcome: { cancelled: true } };
  const flow = flowPlaylistConfig.getFlow(safeFlowId);
  if (!flow) return { outcome: { missing: true } };
  if (Boolean(requireEnabled) && flow.enabled !== true) return { outcome: { skipped: true } };
  if (!ownerCan(flow.ownerUserId, "accessFlows"))
    return { outcome: { skipped: true, inactiveOwner: true } };
  return { flow };
}

function resolveFlowRunSize(size: unknown, flowSize: number) {
  const parsed = Number(size);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : flowSize || DEFAULT_FLOW_SIZE;
}

function recordFlowSeedOutcome(safeFlowId: string, result: FlowOutcome) {
  if (Array.isArray(result.jobIds)) rescanLibraryForFlows([safeFlowId]);
  if (result.tracksQueued && result.tracksQueued > 0) {
    recordFlowTracksGenerated({ flowId: safeFlowId, tracksQueued: result.tracksQueued });
  } else {
    recordFlowTracksGenerated({ flowId: safeFlowId, tracksFound: result.jobIds?.length });
  }
}

async function runFlowSeed({
  flowId,
  size = null,
  tokenScope = null,
  token = null,
  requireEnabled = false,
  scheduleNext = false,
}: OperationPayload = {}) {
  const safeFlowId = String(flowId || "").trim();
  if (!safeFlowId) return { missing: true };
  const initial = validateFlowRunState(safeFlowId, tokenScope, token, requireEnabled);
  if ("outcome" in initial) return initial.outcome;
  const effectiveSize = resolveFlowRunSize(size, initial.flow.size);
  const spec = flowRunSpec(initial.flow);
  const recipe = JSON.stringify(spec);
  const assertRecipeUnchanged = (current: FlowConfig) => {
    if (JSON.stringify(flowRunSpec(current)) !== recipe) {
      throw new Error("Flow settings changed while planning; retrying");
    }
  };
  const preparedPlan = await flowSeedingWorker().prepareFlowRunPlan(spec, {
    size: effectiveSize,
    lastRunArtists: downloadTracker.getByPlaylistType(safeFlowId),
  });

  const result = await withPlaylistOperationLock(() =>
    withPlaylistMutation(
      safeFlowId,
      async (): Promise<FlowOutcome> => {
        const checked = validateFlowRunState(safeFlowId, tokenScope, token, requireEnabled);
        if ("outcome" in checked) return checked.outcome;
        assertRecipeUnchanged(checked.flow);

        activatePlaylistDownloadGeneration(safeFlowId);
        recordFlowGenerationStarted({ flowId: safeFlowId });
        await playlistManager.weeklyReset([safeFlowId]);
        downloadTracker.clearByPlaylistId(safeFlowId);

        if (!isLatestPlaylistOperationToken(tokenScope, token)) {
          return { cancelled: true };
        }
        const autoDownload =
          checked.flow.autoDownload &&
          ownerCan(checked.flow.ownerUserId, "accessFlows", true) &&
          isAnyDownloadSourceConfigured();
        const seeded = await flowSeedingWorker().seedFlowRun(safeFlowId, checked.flow, {
          size: effectiveSize,
          plan: preparedPlan,
          saved: !autoDownload,
        });
        if (!autoDownload) await reuseSavedFlowTracks(safeFlowId, seeded.jobIds);
        playlistManager.requestPlaylistSync([safeFlowId]);
        if (scheduleNext) flowPlaylistConfig.scheduleNextRun(safeFlowId);
        return {
          jobIds: seeded.jobIds,
          tracksQueued: autoDownload ? seeded.tracksQueued : 0,
          empty: seeded.jobIds.length === 0,
          flowName: checked.flow.name,
        };
      },
      {
        clearPending: false,
        async beforeMutation(): Promise<FlowOutcome | undefined> {
          const checked = validateFlowRunState(safeFlowId, tokenScope, token, requireEnabled);
          if ("outcome" in checked) return checked.outcome;
          assertRecipeUnchanged(checked.flow);
          const existingFlowJobs = downloadTracker.getByPlaylistId(safeFlowId);
          await cancelPlaylistDownloadWork(safeFlowId, existingFlowJobs, { lock: false });
          if (!isLatestPlaylistOperationToken(tokenScope, token)) {
            return { cancelled: true };
          }
          return undefined;
        },
      },
    ),
  );

  recordFlowSeedOutcome(safeFlowId, result);
  return result;
}

async function downloadSavedFlowTracks({ flowId }: OperationPayload = {}) {
  const safeFlowId = String(flowId || "").trim();
  const flow = flowPlaylistConfig.getFlow(safeFlowId);
  if (!flow) return { missing: true };
  if (!ownerCan(flow.ownerUserId, "accessFlows", true)) return { skipped: true };
  let queued = 0;
  for (const job of downloadTracker.getByPlaylistType(safeFlowId)) {
    if (job.status !== "saved" || !downloadTracker.setPending(job.id, null)) continue;
    recordTrackJobQueued(downloadTracker.getJob(job.id));
    queued += 1;
  }
  playlistManager.requestPlaylistSync([safeFlowId]);
  return { queued };
}

function rescanLibraryForFlows(flowIds: string[]) {
  const shownInLibrary = flowIds.some(
    (flowId) => flowPlaylistConfig.getFlow(flowId)?.showInLibrary === true,
  );
  if (shownInLibrary) playlistManager.scheduleScanLibrary();
}

async function runFlowCleanup({ flowId, tokenScope = null, token = null }: OperationPayload = {}) {
  const safeFlowId = String(flowId || "").trim();
  if (!safeFlowId) return { missing: true };
  if (!isLatestPlaylistOperationToken(tokenScope, token)) {
    return { cancelled: true };
  }
  await cancelPlaylistDownloadWork(safeFlowId, downloadTracker.getByPlaylistId(safeFlowId));
  await withPlaylistMutation(safeFlowId, async () => {
    if (!isLatestPlaylistOperationToken(tokenScope, token)) {
      return;
    }
    await playlistManager.weeklyReset([safeFlowId]);
    downloadTracker.clearByPlaylistId(safeFlowId);
  });
  rescanLibraryForFlows([safeFlowId]);
  return { success: true, flowId: safeFlowId };
}

async function deleteFlow({ flowId, tokenScope = null, token = null }: OperationPayload = {}) {
  const safeFlowId = String(flowId || "").trim();
  if (!safeFlowId) return false;
  const flow = flowPlaylistConfig.getFlow(safeFlowId);
  if (!flow) return false;
  if (!isLatestPlaylistOperationToken(tokenScope, token)) {
    return { cancelled: true };
  }
  await cancelPlaylistDownloadWork(safeFlowId, downloadTracker.getByPlaylistId(safeFlowId));
  const didDelete = await withPlaylistMutation(safeFlowId, async () => {
    if (!isLatestPlaylistOperationToken(tokenScope, token)) {
      return false;
    }
    void downloadWorker.setRetryCyclePaused(safeFlowId, false);
    await playlistManager.weeklyReset([safeFlowId]);
    downloadTracker.clearByPlaylistId(safeFlowId);
    return flowPlaylistConfig.deleteFlow(safeFlowId);
  });
  if (didDelete) {
    playlistManager.requestPlaylistSync([safeFlowId]);
    playlistManager.scheduleScanLibrary();
  }
  return didDelete;
}

async function resetPlaylists({ playlistTypes = [] }: OperationPayload = {}) {
  const types = (Array.isArray(playlistTypes) ? playlistTypes : [playlistTypes])
    .map((entry) => String(entry || "").trim())
    .filter(Boolean);
  await Promise.all(
    types.map((playlistType) =>
      cancelPlaylistDownloadWork(playlistType, downloadTracker.getByPlaylistId(playlistType)),
    ),
  );
  await withPlaylistMutation(types, async () => {
    await playlistManager.weeklyReset(types);
  });
  rescanLibraryForFlows(types);
  return { success: true, playlistTypes: types };
}

function afterTracksLinked(
  playlistId: string,
  {
    queuedJobIds,
    reusedCount,
  }: Pick<Awaited<ReturnType<typeof linkTracksToLibrary>>, "queuedJobIds" | "reusedCount">,
  reason: string,
) {
  playlistManager.requestPlaylistSync([playlistId]);
  recordPlaylistHistory(playlistId, {
    tracksQueued: queuedJobIds.length,
    tracksReused: reusedCount,
  });
  schedulePlaylistMbidEnrichment(playlistId, { reason, priority: 5 });
}

async function createStaticPlaylist(payload: OperationPayload = {}) {
  const safePlaylistId = String(payload.playlistId || "").trim() || randomUUID();
  const existing = flowPlaylistConfig.getStaticPlaylist(safePlaylistId);
  if (existing) {
    return { success: true, playlist: existing, tracksQueued: 0, tracksReused: 0, jobIds: [] };
  }
  const ownerUserId = payload.ownerUserId ?? null;
  const allowedTracks = filterBlockedPlaylistTracks(
    ownerUserId,
    normalizeTrackList(await linkIndexedFiles(payload.tracks ?? [], ownerUserId)),
  );
  const linked = await linkTracksToLibrary(allowedTracks, {
    startedByPlaylist: safePlaylistId,
    ...playlistDownload(ownerUserId, payload.downloadMissing !== false),
  });
  let playlist;
  try {
    playlist = linked.commit(() =>
      flowPlaylistConfig.createStaticPlaylist({
        id: safePlaylistId,
        name: payload.name,
        sourceName: payload.sourceName ?? null,
        sourceFlowId: payload.sourceFlowId ?? null,
        discoverPresetId: payload.discoverPresetId ?? null,
        tracks: linked.tracks,
        ownerUserId,
        importSource: isRecord(payload.importSource) ? payload.importSource : null,
        description: payload.description ?? null,
      }),
    );
  } catch (error) {
    await discardLibraryJobs(linked.createdJobIds);
    throw error;
  }
  await playlistManager.ensurePlaylistArtwork(safePlaylistId, {
    artworkUrl: typeof payload.artworkUrl === "string" ? payload.artworkUrl : null,
    browseCover: v.is(browseCoverSchema, payload.browseCover) ? payload.browseCover : undefined,
  });
  if (linked.tracks.length > 0) afterTracksLinked(safePlaylistId, linked, "static-playlist-create");
  else playlistManager.requestPlaylistSync([safePlaylistId]);
  return {
    success: true,
    playlist,
    tracksQueued: linked.queuedJobIds.length,
    tracksReused: linked.reusedCount,
    jobIds: linked.createdJobIds,
  };
}

async function appendStaticPlaylistTracks({
  playlistId,
  tracks = [],
  actorUserId = null,
}: OperationPayload = {}) {
  const safePlaylistId = String(playlistId || "").trim();
  const playlist = flowPlaylistConfig.getStaticPlaylist(safePlaylistId);
  if (!playlist) return { missing: true };
  if (isSyncedStaticPlaylist(playlist)) {
    throw new Error("This playlist is synced. Stop syncing to edit its tracks.");
  }
  const tracksToAdd = filterMissingPlaylistTracks(
    playlist.tracks,
    filterBlockedPlaylistTracks(
      playlist.ownerUserId,
      normalizeTrackList(await linkIndexedFiles(tracks, playlist.ownerUserId)),
    ),
  );
  if (tracksToAdd.length === 0) {
    return { success: true, playlist, tracksQueued: 0, tracksReused: 0, jobIds: [] };
  }
  const linked = await linkTracksToLibrary(tracksToAdd, {
    startedByPlaylist: safePlaylistId,
    ...playlistDownload(actorUserId ?? playlist.ownerUserId),
  });
  const updatedPlaylist = await withPlaylistMutationLock(safePlaylistId, () =>
    linked.commit(() =>
      flowPlaylistConfig.appendStaticPlaylistTracks(
        safePlaylistId,
        linked.tracks,
        Number(actorUserId) || null,
      ),
    ),
  ).catch(async (error: unknown) => {
    await discardLibraryJobs(linked.createdJobIds);
    throw error;
  });
  if (!updatedPlaylist) {
    await discardLibraryJobs(linked.createdJobIds);
    return { missing: true };
  }
  afterTracksLinked(safePlaylistId, linked, "static-playlist-append");
  return {
    success: true,
    playlist: updatedPlaylist,
    tracksQueued: linked.queuedJobIds.length,
    tracksReused: linked.reusedCount,
    jobIds: linked.createdJobIds,
  };
}

function sourceIdentityChanged(current: StaticPlaylist["tracks"][number], track: PlaylistTrack) {
  return Boolean(
    track.sourceVideoId && current.sourceVideoId && track.sourceVideoId !== current.sourceVideoId,
  );
}

function preservedSourceFields(current: StaticPlaylist["tracks"][number], track: PlaylistTrack) {
  if (sourceIdentityChanged(current, track)) {
    return { sourceVideoId: track.sourceVideoId, sourceMetadata: track.sourceMetadata };
  }
  return {
    sourceVideoId: track.sourceVideoId ?? current.sourceVideoId,
    sourceMetadata: track.sourceMetadata ?? current.sourceMetadata,
  };
}

function preservedTrackMatches(current: StaticPlaylist["tracks"][number], track: PlaylistTrack) {
  if (sourceIdentityChanged(current, track)) return false;
  if (buildImportTrackIdentity(track) === buildImportTrackIdentity(current)) return true;
  return (
    !track.albumName &&
    !track.albumMbid &&
    buildCoreTrackIdentity(track) === buildCoreTrackIdentity(current)
  );
}

function mergePreservedPlaylistTrack(
  current: StaticPlaylist["tracks"][number],
  track: PlaylistTrack,
) {
  return {
    ...track,
    ...preservedSourceFields(current, track),
    ...(preservedTrackMatches(current, track) && {
      albumName: track.albumName || current.albumName,
      artistMbid: track.artistMbid || current.artistMbid,
      albumMbid: track.albumMbid || current.albumMbid,
      trackMbid: track.trackMbid || current.trackMbid,
      releaseYear: track.releaseYear || current.releaseYear,
    }),
  };
}

type TrackMatchContext = {
  incomingCounts: Map<string, number>;
  candidates: Map<string, number[]>;
};

function legacyLibraryLinkAllowed(
  current: StaticPlaylist["tracks"][number],
  track: PlaylistTrack,
  identity: string,
  context: TrackMatchContext,
) {
  if (!track.sourceVideoId || current.sourceVideoId) return true;
  // Legacy rows have no source video ID. Only carry their Library link to a
  // synced source entry when the identity is unambiguous and the length agrees;
  // ambiguous remixes become fresh exact-source entries.
  if ((context.incomingCounts.get(identity) ?? 0) !== 1) return false;
  if ((context.candidates.get(identity)?.length ?? 0) !== 1) return false;
  const currentDuration = Number(current.durationMs);
  const trackDuration = Number(track.durationMs);
  if (!Number.isFinite(currentDuration) || !Number.isFinite(trackDuration)) return true;
  if (currentDuration <= 0 || trackDuration <= 0) return true;
  return Math.abs(currentDuration - trackDuration) <= 2000;
}

function currentTrackCanMatch(
  current: StaticPlaylist["tracks"][number],
  track: PlaylistTrack,
  identity: string,
  context: TrackMatchContext,
) {
  if (recordingsConflict(current, track)) return false;
  if (
    track.sourceVideoId &&
    current.sourceVideoId &&
    track.sourceVideoId !== current.sourceVideoId
  ) {
    return false;
  }
  if (!legacyLibraryLinkAllowed(current, track, identity, context)) return false;
  const merged = mergePreservedPlaylistTrack(current, track);
  const job = downloadTracker.getJob(current.canonicalJobId);
  if (!job) return false;
  if (track.sourceVideoId && job.sourceVideoId && job.sourceVideoId !== track.sourceVideoId) {
    return false;
  }
  return !recordingsConflict(job, merged) && !jobAlbumConflicts(job, merged);
}

function matchCurrentTracks(
  current: StaticPlaylist["tracks"],
  incoming: PlaylistTrack[],
  matchKeys: ((track: PlaylistTrackInput) => string)[],
) {
  const unused = new Map(
    current
      .filter((track) => downloadTracker.getJob(track.canonicalJobId)?.playlistType === "library")
      .map((track, index) => [index, track] as const),
  );
  const assigned = new Map<number, StaticPlaylist["tracks"][number]>();
  const referencedJob = (track: PlaylistTrackInput) => {
    const job = downloadTracker.getJob(String(track.canonicalJobId || ""));
    return job && jobFitsPlaylistTrack(job, track) ? job.id : "";
  };
  for (const key of [referencedJob, ...matchKeys]) {
    const byKey = new Map<string, number[]>();
    for (const [index, track] of unused) {
      const value = key(track);
      if (value) byKey.set(value, [...(byKey.get(value) ?? []), index]);
    }
    const incomingCounts = new Map<string, number>();
    for (const track of incoming) {
      const value = key(track);
      if (value) incomingCounts.set(value, (incomingCounts.get(value) ?? 0) + 1);
    }
    incoming.forEach((track, index) => {
      if (assigned.has(index)) return;
      const identity = key(track);
      const match = identity
        ? byKey.get(identity)?.find((candidate) => {
            const current = unused.get(candidate);
            return (
              current !== undefined &&
              currentTrackCanMatch(current, track, identity, { incomingCounts, candidates: byKey })
            );
          })
        : undefined;
      if (match === undefined) return;
      const matchedTrack = unused.get(match);
      if (!matchedTrack) return;
      assigned.set(index, matchedTrack);
      unused.delete(match);
    });
  }
  return {
    assigned,
    unusedJobIds: [...unused.values()].flatMap((track) =>
      track.canonicalJobId ? [track.canonicalJobId] : [],
    ),
  };
}

function buildStaticPlaylistMetadataPatch(
  lockedImportSource: StaticPlaylist["importSource"],
  safeName: string,
  payload: {
    hasNameUpdate: boolean;
    hasImportSourceUpdate: boolean;
    mergeImportSource: boolean;
    importSourcePatch: Record<string, unknown> | null;
  },
) {
  const nextImportSource = () => {
    if (!payload.mergeImportSource) {
      const normalized = normalizeImportSource(payload.importSourcePatch);
      return normalized?.syncEnabled ? normalized : null;
    }
    const next = { ...lockedImportSource, ...payload.importSourcePatch };
    return lockedImportSource && next.syncEnabled !== lockedImportSource.syncEnabled
      ? { ...next, lastSyncError: null }
      : next;
  };
  return {
    ...(payload.hasNameUpdate && { name: safeName }),
    ...(payload.hasImportSourceUpdate && { importSource: nextImportSource() }),
  };
}

function combineAssignedAndLinkedTracks(
  normalizedTracks: PlaylistTrack[],
  assigned: Map<number, StaticPlaylist["tracks"][number]>,
  linkedTracks: PlaylistTrack[],
) {
  const remainingLinked = [...linkedTracks];
  return normalizedTracks.map((track, index) => {
    const current = assigned.get(index);
    if (!current) return remainingLinked.shift() ?? track;
    return {
      ...mergePreservedPlaylistTrack(current, track),
      canonicalJobId: current.canonicalJobId,
    };
  });
}

function assertStaticPlaylistUpdateAllowed(
  lockedPlaylist: StaticPlaylist,
  metadata: ReturnType<typeof buildStaticPlaylistMetadataPatch>,
  options: {
    hasTracksUpdate: boolean;
    hasImportSourceUpdate: boolean;
    mergeImportSource: boolean;
    importSourcePatch: Record<string, unknown> | null;
  },
) {
  const enablesSync =
    metadata.importSource?.syncEnabled === true ||
    (options.hasImportSourceUpdate && options.importSourcePatch?.syncEnabled === true);
  if (lockedPlaylist.memberUserIds && (options.hasTracksUpdate || enablesSync)) {
    throw new Error("A playlist with collaborators can't sync or be replaced");
  }
  if (
    options.hasTracksUpdate &&
    !options.mergeImportSource &&
    isSyncedStaticPlaylist(lockedPlaylist)
  ) {
    throw new Error("This playlist is synced. Stop syncing to edit its tracks.");
  }
}

async function applyStaticPlaylistUpdateInsideLock({
  safePlaylistId,
  safeName,
  description,
  recordHistory,
  normalizedTracks,
  hasNameUpdate,
  hasTracksUpdate,
  hasImportSourceUpdate,
  mergeImportSource,
  importSourcePatch,
  onCreatedJobIds,
}: {
  safePlaylistId: string;
  safeName: string;
  description?: string | null;
  recordHistory?: boolean;
  normalizedTracks: PlaylistTrack[];
  hasNameUpdate: boolean;
  hasTracksUpdate: boolean;
  hasImportSourceUpdate: boolean;
  mergeImportSource: boolean;
  importSourcePatch: Record<string, unknown> | null;
  onCreatedJobIds: (ids: string[]) => void;
}) {
  const lockedPlaylist = flowPlaylistConfig.getStaticPlaylist(safePlaylistId);
  if (!lockedPlaylist) return null;
  if (mergeImportSource && !isSyncedStaticPlaylist(lockedPlaylist)) return null;
  const lockedImportSource = lockedPlaylist.importSource;
  const metadata = {
    ...buildStaticPlaylistMetadataPatch(lockedImportSource, safeName, {
      hasNameUpdate,
      hasImportSourceUpdate,
      mergeImportSource,
      importSourcePatch,
    }),
    ...(mergeImportSource ? { sourceDescription: description } : { description, recordHistory }),
  };
  assertStaticPlaylistUpdateAllowed(lockedPlaylist, metadata, {
    hasTracksUpdate,
    hasImportSourceUpdate,
    mergeImportSource,
    importSourcePatch,
  });
  if (!hasTracksUpdate) {
    return { playlist: flowPlaylistConfig.updateStaticPlaylist(safePlaylistId, metadata) };
  }
  const { assigned, unusedJobIds } = matchCurrentTracks(
    lockedPlaylist.tracks,
    normalizedTracks,
    mergeImportSource
      ? [buildPlaylistTrackIdentity, buildImportTrackIdentity, buildCoreTrackIdentity]
      : [buildPlaylistTrackIdentity],
  );
  const linked = await linkTracksToLibrary(
    normalizedTracks.filter((_, index) => !assigned.has(index)),
    {
      startedByPlaylist: safePlaylistId,
      ...playlistDownload(lockedPlaylist.ownerUserId),
    },
  );
  onCreatedJobIds(linked.createdJobIds);
  const nextTracks = combineAssignedAndLinkedTracks(normalizedTracks, assigned, linked.tracks);
  const keptJobIds = new Set(nextTracks.map((track) => track.canonicalJobId));
  return {
    playlist: linked.commit(() => {
      for (const [index, current] of assigned) {
        const sourceVideoId = normalizedTracks[index]?.sourceVideoId;
        const jobId = current.canonicalJobId;
        if (!sourceVideoId || !jobId) continue;
        const job = downloadTracker.getJob(jobId);
        if (job && job.sourceVideoId == null)
          downloadTracker.setSourceVideoId(job.id, sourceVideoId);
      }
      return flowPlaylistConfig.updateStaticPlaylist(safePlaylistId, {
        ...metadata,
        tracks: nextTracks,
      });
    }),
    linked,
    tracksReused: assigned.size + linked.reusedCount,
    removedJobIds: unusedJobIds.filter((jobId) => !keptJobIds.has(jobId)),
    dropFiles: Boolean(mergeImportSource && lockedImportSource?.keepRemovedTracks === false),
  };
}

async function finalizeStaticPlaylistUpdate(
  safePlaylistId: string,
  hasTracksUpdate: boolean,
  result: NonNullable<Awaited<ReturnType<typeof applyStaticPlaylistUpdateInsideLock>>> & {
    playlist: NonNullable<
      NonNullable<Awaited<ReturnType<typeof applyStaticPlaylistUpdateInsideLock>>>["playlist"]
    >;
  },
) {
  const { playlist, linked, tracksReused = 0, removedJobIds = [], dropFiles } = result;
  await releaseLibraryJobs(safePlaylistId, removedJobIds, { dropFiles });
  const tracksQueued = linked?.queuedJobIds.length ?? 0;
  playlistManager.requestPlaylistSync([safePlaylistId]);
  if (tracksQueued > 0) recordPlaylistHistory(safePlaylistId, { tracksQueued });
  schedulePlaylistMbidEnrichment(safePlaylistId, {
    reason: hasTracksUpdate ? "static-playlist-track-update" : "static-playlist-update",
    priority: 5,
  });
  return { playlist, tracksQueued, tracksReused };
}

async function updateStaticPlaylistLocked(payload: OperationPayload = {}) {
  const safePlaylistId = String(payload.playlistId || "").trim();
  const currentPlaylist = flowPlaylistConfig.getStaticPlaylist(safePlaylistId);
  if (!currentPlaylist) return { missing: true };
  const hasNameUpdate = Boolean(payload.hasNameUpdate);
  const hasTracksUpdate = Boolean(payload.hasTracksUpdate);
  const safeName = String((hasNameUpdate ? payload.name : currentPlaylist.name) || "").trim();
  const normalizedTracks = hasTracksUpdate
    ? filterBlockedPlaylistTracks(
        currentPlaylist.ownerUserId,
        normalizeTrackList(payload.tracks ?? []),
      )
    : [];
  let createdJobIds: string[] = [];
  const result = await withPlaylistMutationLock(safePlaylistId, () =>
    applyStaticPlaylistUpdateInsideLock({
      safePlaylistId,
      safeName,
      description: v.parse(v.nullish(v.string()), payload.description),
      recordHistory: v.parse(v.optional(v.boolean()), payload.recordHistory),
      normalizedTracks,
      hasNameUpdate,
      hasTracksUpdate,
      hasImportSourceUpdate: Boolean(payload.hasImportSourceUpdate),
      mergeImportSource: Boolean(payload.mergeImportSource),
      importSourcePatch: isRecord(payload.importSource) ? payload.importSource : null,
      onCreatedJobIds: (ids) => {
        createdJobIds = ids;
      },
    }),
  ).catch(async (error: unknown) => {
    await discardLibraryJobs(createdJobIds);
    throw error;
  });
  if (!result?.playlist) return { missing: true };
  const finalized = await finalizeStaticPlaylistUpdate(safePlaylistId, hasTracksUpdate, {
    ...result,
    playlist: result.playlist,
  });
  return {
    success: true,
    playlist: finalized.playlist,
    tracksQueued: finalized.tracksQueued,
    tracksReused: finalized.tracksReused,
  };
}

export const updateStaticPlaylist = (payload: OperationPayload) =>
  withPlaylistOperationLock(() => updateStaticPlaylistLocked(payload));

async function deleteStaticPlaylistTrack({ playlistId, jobId }: OperationPayload = {}) {
  const safePlaylistId = String(playlistId || "").trim();
  const safeJobId = String(jobId || "").trim();
  const existing = flowPlaylistConfig.getStaticPlaylist(safePlaylistId);
  if (!existing) return { missingPlaylist: true };
  if (isSyncedStaticPlaylist(existing)) {
    throw new Error("This playlist is synced. Stop syncing to edit its tracks.");
  }
  const playlist = await withPlaylistMutationLock(safePlaylistId, () => {
    const current = flowPlaylistConfig.getStaticPlaylist(safePlaylistId);
    if (isSyncedStaticPlaylist(current)) {
      throw new Error("This playlist is synced. Stop syncing to edit its tracks.");
    }
    const tracks = current?.tracks.filter(
      (track) => (track.canonicalJobId || track.membershipId) !== safeJobId,
    );
    if (!current || !tracks || tracks.length === current.tracks.length) return null;
    return flowPlaylistConfig.updateStaticPlaylist(safePlaylistId, { tracks });
  });
  if (!playlist) return { missingJob: true };
  await releaseLibraryJobs(safePlaylistId, [safeJobId]);
  playlistManager.requestPlaylistSync([safePlaylistId]);
  return { success: true, playlist, removedJobId: safeJobId };
}

export async function setSmartOrganize(
  playlistId: string,
  enabled: boolean,
  undo?: { updatedAt: number; membershipIds: string[] },
) {
  return withPlaylistMutationLock(playlistId, () => {
    const current = flowPlaylistConfig.getStaticPlaylist(playlistId, true);
    if (!current) return null;
    if (
      isSyncedStaticPlaylist(current) ||
      (undo && (enabled || !current.smartOrganize || current.updatedAt !== undo.updatedAt))
    ) {
      return { conflict: true } as const;
    }
    if (current.smartOrganize === enabled) return { success: true } as const;
    const tracks = undo
      ? reorderInPlace(current.tracks, (track) => track.membershipId, undo.membershipIds)
      : current.tracks;
    const saved = flowPlaylistConfig.savePlaylistOrder(current, enabled, tracks);
    playlistManager.requestPlaylistSync([playlistId]);
    return {
      success: true,
      ...(enabled && {
        undo: {
          updatedAt: saved.updatedAt,
          membershipIds: current.tracks.map((track) => track.membershipId),
        },
      }),
    } as const;
  });
}

export async function reorderStaticPlaylistTracks(playlistId: string, jobIds: string[]) {
  const playlist = await withPlaylistMutationLock(playlistId, () => {
    const current = flowPlaylistConfig.getStaticPlaylist(playlistId, true);
    if (!current) return null;
    if (isSyncedStaticPlaylist(current)) {
      throw new Error("This playlist is synced. Stop syncing to edit its tracks.");
    }
    const tracks = reorderInPlace(
      current.tracks,
      (track) => track.canonicalJobId || track.membershipId || "",
      jobIds,
    );
    if (tracks.every((track, index) => track === current.tracks[index])) return current;
    return flowPlaylistConfig.savePlaylistOrder(current, current.smartOrganize, tracks);
  });
  if (playlist) playlistManager.requestPlaylistSync([playlistId]);
  return playlist;
}

async function enqueueReplacementSearch(jobId: string) {
  const replacementJobId = downloadTracker.addReplacementSearchJob(
    await withCompilationCredit(jobId),
  );
  if (!replacementJobId) return { alreadyProcessing: true as const };
  if (!downloadTracker.enqueueDownloadPipeline(replacementJobId)) {
    const replacementJob = downloadTracker.getJob(replacementJobId);
    if (replacementJob) {
      await finalizeQualityUpgradeFailure(replacementJob, "Could not queue a replacement search");
    }
    return { success: false as const, queueFailed: true as const };
  }
  const replacementJob = downloadTracker.getJob(replacementJobId);
  recordTrackJobQueued(replacementJob);
  return { success: true as const, replacementSearch: true as const, jobId: replacementJobId };
}

function requeueResearchJob(
  job: NonNullable<ReturnType<typeof downloadTracker.getJob>>,
  safeJobId: string,
) {
  if (job.status === "cancelled" && !job.requestGroupId) {
    restoreDownloadJobCancellations([safeJobId]);
  }
  if (!downloadTracker.setPending(safeJobId, null)) {
    throw new Error("Failed to requeue track");
  }
  recordTrackJobSearching(downloadTracker.getJob(safeJobId));
}

async function researchFlowTrackInMutation(
  job: NonNullable<ReturnType<typeof downloadTracker.getJob>>,
  safePlaylistId: string,
  safeJobId: string,
) {
  const previousFinalPath = job.finalPath;
  let reused = false;
  await withPlaylistMutation(
    safePlaylistId,
    async () => {
      if (job.status === "done" || job.status === "failed") {
        const reuse = await reuseTrackForPlaylist(job, safePlaylistId, {
          downloadRoot: downloadWorker.downloadRoot,
          existingJobId: safeJobId,
          excludeJobIds: [safeJobId],
        });
        if (reuse.reused) {
          reused = true;
          const updatedJob = downloadTracker.getJob(safeJobId);
          if (
            previousFinalPath &&
            updatedJob?.finalPath &&
            updatedJob.finalPath !== previousFinalPath
          ) {
            await removePlaylistLocalTrackFile({ finalPath: previousFinalPath }, safePlaylistId);
          }
          return;
        }
      }
      await removePlaylistLocalTrackFile(job, safePlaylistId);
      requeueResearchJob(job, safeJobId);
    },
    { clearPending: false },
  );
  playlistManager.requestPlaylistSync([safePlaylistId]);
  playlistManager.scheduleScanLibrary();
  return { success: true, reused, jobId: safeJobId, playlistId: safePlaylistId };
}

function findStaticDirectLibraryTrack(staticPlaylist: StaticPlaylist | null, safeJobId: string) {
  if (!staticPlaylist) return null;
  const libraryTrack = staticPlaylist.tracks.find(
    (track) => track.membershipId === safeJobId && track.libraryTrackId,
  );
  if (!libraryTrack?.libraryTrackId) return null;
  return {
    kind: "libraryTrack" as const,
    trackId: libraryTrack.libraryTrackId,
    albumId: libraryTrack.libraryAlbumId,
  };
}

function resolveResearchTarget(safePlaylistId: string, safeJobId: string) {
  const staticPlaylist = flowPlaylistConfig.getStaticPlaylist(safePlaylistId);
  const flow = flowPlaylistConfig.getFlow(safePlaylistId);
  if (safePlaylistId !== "library" && !staticPlaylist && !flow) {
    return { kind: "outcome" as const, outcome: { missingPlaylist: true } };
  }
  const job = downloadTracker.getJob(safeJobId);
  if (!job) {
    const directTarget = findStaticDirectLibraryTrack(staticPlaylist, safeJobId);
    return directTarget ?? { kind: "outcome" as const, outcome: { missingJob: true } };
  }
  const isLibraryJob =
    job.playlistType === "library" &&
    (!staticPlaylist || staticPlaylist.tracks.some((track) => track.canonicalJobId === job.id));
  if (!isLibraryJob && job.playlistType !== safePlaylistId) {
    return { kind: "outcome" as const, outcome: { missingJob: true } };
  }
  if (job.status === "pending" || job.status === "downloading") {
    return { kind: "outcome" as const, outcome: { alreadyProcessing: true } };
  }
  return { kind: "job" as const, job, isLibraryJob };
}

async function researchPlaylistTrack({ playlistId, jobId }: OperationPayload = {}) {
  const safePlaylistId = String(playlistId || "").trim();
  const safeJobId = String(jobId || "").trim();
  const target = resolveResearchTarget(safePlaylistId, safeJobId);
  if (target.kind === "outcome") return target.outcome;
  if (target.kind === "libraryTrack") {
    return researchLibraryTrack({ trackId: target.trackId, albumId: target.albumId });
  }
  const { job, isLibraryJob } = target;
  if (job.status === "done" && isAurralOwnedPath(job.finalPath)) {
    const outcome = await enqueueReplacementSearch(job.id);
    return "replacementSearch" in outcome ? { ...outcome, playlistId: safePlaylistId } : outcome;
  }
  if (isLibraryJob) {
    requeueResearchJob(job, safeJobId);
    return { success: true, reused: false, jobId: safeJobId, playlistId: safePlaylistId };
  }
  return researchFlowTrackInMutation(job, safePlaylistId, safeJobId);
}

async function researchLibraryTrack({ trackId, albumId }: OperationPayload = {}) {
  const sourceJob = resolveAurralOwnedTrackJob({ trackId, albumId });
  if (!sourceJob) return { missingAurralOwnedTrack: true };
  if (downloadTracker.findActiveUpgradeJob(sourceJob)) {
    return { alreadyProcessing: true };
  }
  const outcome = await enqueueReplacementSearch(sourceJob.id);
  return "replacementSearch" in outcome ? { ...outcome, trackId: Number(trackId) } : outcome;
}

async function deleteStaticPlaylist({ playlistId, dropFiles }: OperationPayload = {}) {
  const safePlaylistId = String(playlistId || "").trim();
  const playlist = flowPlaylistConfig.getStaticPlaylist(safePlaylistId);
  if (!playlist) return false;
  const jobIds = playlist.tracks.map((track) => track.canonicalJobId);
  await playlistManager.weeklyReset([safePlaylistId]);
  const deleted = await withPlaylistMutationLock(safePlaylistId, () =>
    flowPlaylistConfig.deleteStaticPlaylist(safePlaylistId),
  );
  if (deleted) {
    await releaseLibraryJobs(safePlaylistId, jobIds, { dropFiles: dropFiles === true });
    const { unpublishDeletedPlaylist } = await import("../publicPlaylists.ts");
    await unpublishDeletedPlaylist(safePlaylistId);
  }
  playlistManager.requestPlaylistSync([safePlaylistId]);
  return deleted;
}

export const playlistOperationSchema = v.looseObject({ kind: v.string() });

const lockedPlaylistOperationHandlers = {
  "share-import": async (payload: v.InferOutput<typeof playlistOperationSchema>) =>
    (await import("../shareLinks/import.ts")).importShare(payload),
  "disable-flow-cleanup": (payload: v.InferOutput<typeof playlistOperationSchema>) =>
    runFlowCleanup(payload),
  "flow-download-saved": (payload: v.InferOutput<typeof playlistOperationSchema>) =>
    downloadSavedFlowTracks(payload),
  "delete-flow": (payload: v.InferOutput<typeof playlistOperationSchema>) => deleteFlow(payload),
  "reset-playlists": (payload: v.InferOutput<typeof playlistOperationSchema>) =>
    resetPlaylists(payload),
  "static-playlist-create": (payload: v.InferOutput<typeof playlistOperationSchema>) =>
    createStaticPlaylist(payload),
  "static-playlist-append-tracks": (payload: v.InferOutput<typeof playlistOperationSchema>) =>
    appendStaticPlaylistTracks(payload),
  "static-playlist-update": (payload: v.InferOutput<typeof playlistOperationSchema>) =>
    updateStaticPlaylistLocked(payload),
  "static-playlist-bulk": async (payload: v.InferOutput<typeof playlistOperationSchema>) => {
    const { processStaticPlaylistBulkOperation } = await import("./bulkOperations.ts");
    return processStaticPlaylistBulkOperation(payload.operationId);
  },
  "static-playlist-delete-track": (payload: v.InferOutput<typeof playlistOperationSchema>) =>
    deleteStaticPlaylistTrack(payload),
  "static-playlist-research-track": (payload: v.InferOutput<typeof playlistOperationSchema>) =>
    researchPlaylistTrack(payload),
  "library-album-research": (payload: v.InferOutput<typeof playlistOperationSchema>) =>
    researchLibraryAlbum(payload.albumId),
  "library-track-research": (payload: v.InferOutput<typeof playlistOperationSchema>) =>
    researchLibraryTrack(payload),
  "research-missing": (payload: v.InferOutput<typeof playlistOperationSchema>) =>
    downloadWorker.researchMissingTracks(unknownList(payload.playlistIds).map(String)),
  "static-playlist-delete": (payload: v.InferOutput<typeof playlistOperationSchema>) =>
    deleteStaticPlaylist(payload),
};

function isLockedPlaylistOperationKind(
  kind: string,
): kind is keyof typeof lockedPlaylistOperationHandlers {
  return Object.hasOwn(lockedPlaylistOperationHandlers, kind);
}

export async function processPlaylistOperation(
  payload: v.InferOutput<typeof playlistOperationSchema>,
) {
  const { kind } = payload;
  if (kind === "manual-start-flow") return runFlowSeed(payload);
  if (kind === "scheduled-flow-refresh") {
    return runFlowSeed({ ...payload, requireEnabled: true, scheduleNext: true });
  }
  if (kind === "enable-flow-refresh") return runFlowSeed({ ...payload, requireEnabled: true });
  return withPlaylistOperationLock(async () => {
    if (!isLockedPlaylistOperationKind(kind)) {
      throw new Error(`Unknown playlist operation: ${kind || "unknown"}`);
    }
    return lockedPlaylistOperationHandlers[kind](payload);
  });
}
