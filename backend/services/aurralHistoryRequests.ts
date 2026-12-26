import path from "node:path";
import { db } from "../config/db-sqlite.ts";
import { expandAlbumGrabHistory, queuedAlbumGrabs } from "./albumGrabActivity.ts";
import { dbOps } from "../db/helpers/index.ts";
import { resolveBlockedJobReleaseTitle, resolveBlockedJobSourceFilename } from "./downloadUtils.ts";
import type { PlaylistsRow } from "../db/rows.ts";
import { flowPlaylistConfig, parseImportSource } from "./playlists/flowPlaylistConfig.ts";
import { getLibraryAlbumIdsByReference } from "./libraryQueryService.ts";
import type { AurralHistoryEntry, TrackUpgrade } from "../db/helpers/history.ts";
import type { AnyQueue, JsonObject } from "./jobs/queue.ts";
import {
  discoveryRefreshQueue,
  downloadPipelineQueue,
  flowRunQueue,
  playlistOperationQueue,
} from "./jobs/queues.ts";
import {
  downloadCause,
  isFailedTrackRequest,
  downloadTracker,
  type DownloadCause,
} from "./downloadJobs/downloadTracker.ts";
import { IMPORT_PROVIDER_LABELS, isNativeImportProvider } from "../../lib/importProviders.ts";
import { isOwnKey } from "../../lib/ownKey.ts";
import { canAccessJobType, jobActionsFor } from "./downloadJobs/jobAccess.ts";
import { pluginIdFromSource, pluginSourceLabels } from "./plugins/pluginStore.ts";
import type { RequestUser } from "../middleware/requestUser.ts";
import {
  MAX_AGE_MS,
  albumRequestReferenceId,
  buildPlaylistHref,
  buildTrackJobHref,
  downloadClientSuffix,
  getLibraryAlbumHrefsByPath,
  recordAlbumAdded,
  recordAlbumSearchCompleted,
  recordDiscoveryRefreshFailed,
  recordTrackJobBlocked,
  recordTrackJobCancelled,
  recordTrackJobCompleted,
  recordTrackJobFailed,
  reportRecordFailure,
  requesterFromMetadata,
  resolvePlaylistName,
  resolveTrackDownloadHistorySource,
  stableId,
  upsertAurralHistory,
  type HistoryJob,
  type RequesterUser,
} from "./aurralHistoryService.ts";

const STALE_TRACK_JOB_MS = 15 * 60 * 1000;

const STALE_AURRAL_JOB_MS = 60 * 60 * 1000;

const KIND_SOURCE_MAP = {
  album_requested: "lidarr",
  artist_added: "lidarr",
  track_reused_lidarr: "lidarr",
  track_reused_aurral: "aurral",
  discovery_refresh: "aurral",
  flow_generating: "aurral",
  playlist_tracks_added: "aurral",
};

export const ACTIVITY_HIDDEN_KINDS = new Set([
  "album_added",
  "album_grab",
  "discovery_refresh",
  "flow_generating",
  "playlist_tracks_added",
  "track_reused_aurral",
]);

const toIso = (createdAt: number) => {
  const value = Number(createdAt);
  if (!Number.isFinite(value) || value <= 0) {
    return new Date().toISOString();
  }
  return new Date(value).toISOString();
};

const resolveHistorySource = (
  kind: string | null,
  metadata: Record<string, unknown> | null = null,
) => {
  if (kind === "track_download") {
    return resolveTrackDownloadHistorySource(metadata?.downloadSource, metadata?.downloadClient);
  }
  if (metadata?.managedBy === "aurral") return "aurral";
  return kind !== null && isOwnKey(KIND_SOURCE_MAP, kind) ? KIND_SOURCE_MAP[kind] : "aurral";
};

const activityPluginSourceSummary = (
  metadata: AurralHistoryEntry["metadata"],
  labels: ReadonlyMap<string, string>,
) => {
  for (const source of [metadata?.downloadSource, metadata?.downloadClient]) {
    const id = pluginIdFromSource(source);
    if (id) return labels.get(id) ?? null;
  }
  return null;
};

export const recordRequestGroupDownloaded = async (requestGroupId: string, filePath: string) => {
  try {
    if (!downloadTracker.isRequestGroupDone(requestGroupId)) return null;
    const request = dbOps.getAlbumRequestByGroup(requestGroupId);
    const album = downloadTracker.getAlbumForRequestGroup(requestGroupId);
    if (album) {
      recordAlbumAdded({
        requestGroupId,
        ...album,
        albumPath: path.dirname(filePath),
        requester: requesterFromMetadata(request?.metadata),
      });
    }
    if (!request || request.statusLabel === "Downloaded") return null;
    return recordAlbumSearchCompleted({
      albumId: request.metadata?.albumId,
      albumName: request.metadata?.albumName,
      artistName: request.metadata?.artistName,
      artistMbid: request.metadata?.artistMbid,
      albumPath: path.dirname(filePath),
      referenceId: albumRequestReferenceId(request),
    });
  } catch (error) {
    return reportRecordFailure(error);
  }
};

const isQueueActive = (queue: AnyQueue, predicate: (payload: JsonObject) => boolean) =>
  queue.list().some(({ payload }) => payload !== null && predicate(payload));

function activityAccess(user: RequestUser | null) {
  const access = new Map<string, boolean>();
  const canAccess = (id: string) => {
    const cached = access.get(id);
    if (cached !== undefined) return cached;
    const allowed = canAccessJobType(user ?? undefined, id);
    access.set(id, allowed);
    return allowed;
  };
  const visible = (playlistId: unknown, ownerUserId?: unknown) => {
    if (!user || user.role === "admin") return true;
    if (ownerUserId !== undefined)
      return ownerUserId != null && Number(ownerUserId) === Number(user.id);
    const id = String(playlistId || "").trim();
    return !id || canAccess(id);
  };
  const actions = (entry: AurralHistoryEntry, job: TrackedJob | null) => {
    if (!user || !job || entry.kind !== "track_download") return {};
    const actions = jobActionsFor(
      user,
      job,
      () => requesterFromMetadata(entry.metadata)?.userId,
      canAccess,
    );
    return { ...actions, canStopWatching: actions.canControl && isFailedTrackRequest(job) };
  };
  return { visible, actions };
}

type PlaylistOperationRow = ReturnType<typeof playlistOperationQueue.list>[number];

const canUserViewPendingPlaylistImport = (
  user: RequesterUser | null | undefined,
  ownerUserId: unknown,
) => {
  if (!user || user.role === "admin") return true;
  return ownerUserId != null && Number(ownerUserId) === Number(user.id);
};

const formatPendingPlaylistSubtitle = (payload: JsonObject, trackCount: number) => {
  const sourceName = String(payload.sourceName || "Playlist import").trim();
  const countLabel = `${trackCount} track${trackCount === 1 ? "" : "s"}`;
  const waitingLabel =
    payload.downloadMissing === false ? "waiting to match" : "waiting for download";
  return `${sourceName} · ${countLabel} ${waitingLabel}`;
};

const pendingImportStateFields = (processing: boolean, playlistName: string) =>
  processing
    ? { title: `Preparing ${playlistName}`, status: "processing", statusLabel: "Preparing" }
    : { title: `Queued ${playlistName}`, status: "pending", statusLabel: "Queued" };

const toPendingPlaylistImportEntry = (
  row: PlaylistOperationRow,
  user: RequesterUser | null | undefined,
): AurralHistoryEntry | null => {
  const { payload } = row;
  if (payload?.kind !== "static-playlist-create") return null;
  if (!canUserViewPendingPlaylistImport(user, payload.ownerUserId)) return null;
  const playlistId = String(payload.playlistId || "").trim();
  const playlistName = String(payload.name || "").trim() || "Playlist";
  const trackCount = Array.isArray(payload.tracks) ? payload.tracks.length : 0;
  return {
    id: stableId("playlist_import", row.id),
    kind: "playlist_import",
    ...pendingImportStateFields(row.state === "running", playlistName),
    subtitle: formatPendingPlaylistSubtitle(payload, trackCount),
    href: flowPlaylistConfig.getStaticPlaylistDetails(playlistId)
      ? buildPlaylistHref(playlistId)
      : null,
    metadata: {
      operationId: row.id,
      playlistId,
      playlistName,
      ownerUserId: typeof payload.ownerUserId === "number" ? payload.ownerUserId : null,
      trackCount,
    },
    createdAt: row.created_at,
  };
};

const loadPendingPlaylistImportHistory = (user: RequesterUser | null | undefined) => {
  try {
    return playlistOperationQueue
      .list()
      .map((row) => toPendingPlaylistImportEntry(row, user))
      .filter((entry): entry is AurralHistoryEntry => entry !== null);
  } catch {
    return [];
  }
};

// A release attempt downloads for every track of its album, so a track it
// holds is active while the attempt is.
const isPipelineActiveForJob = (jobId: string) =>
  isQueueActive(
    downloadPipelineQueue,
    (payload) =>
      payload.jobId === jobId ||
      (Array.isArray(payload.albumGroupJobIds) && payload.albumGroupJobIds.includes(jobId)),
  );

const buildHistoryJobFromEntry = (entry: AurralHistoryEntry): HistoryJob => {
  const metadata = entry.metadata;
  const playlistId = metadata?.playlistId ?? null;
  return {
    id: metadata?.jobId ?? entry.id,
    trackName: metadata?.trackName ?? null,
    artistName: metadata?.artistName ?? null,
    playlistId,
    playlistType: playlistId,
    downloadSource: metadata?.downloadSource ?? null,
  };
};

const loadRecentHistory = () =>
  dbOps.getAurralHistory({ since: Date.now() - MAX_AGE_MS, limit: 300 });

type TrackedJob = NonNullable<ReturnType<typeof downloadTracker.getJob>>;

const reconcileFinishedJobStatus = (entry: AurralHistoryEntry, job: TrackedJob) => {
  if (job.status === "done") {
    const isReused = entry.statusLabel === "Queued";
    recordTrackJobCompleted(job, isReused ? "Reused" : "Downloaded");
    return true;
  }
  if (job.status === "failed") {
    recordTrackJobFailed(job, job.error || "Download failed");
    return true;
  }
  if (job.status === "blocked") {
    recordTrackJobBlocked(job, job.error || "Blocked for review");
    return true;
  }
  if (job.status === "cancelled") {
    recordTrackJobCancelled(job);
    return true;
  }
  return false;
};

const reconcileTerminalOrBlockedJob = (
  entry: AurralHistoryEntry,
  job: TrackedJob,
  isBlocked: boolean,
) => {
  if (reconcileFinishedJobStatus(entry, job)) return true;
  if (job.status === "cancel_requested") return true;
  if (isBlocked && (job.status === "pending" || job.status === "downloading")) {
    recordTrackJobFailed(job, "Denied by user — will retry");
    return true;
  }
  return isBlocked || job.status === "pending";
};

const isStaleTrackJob = (entry: AurralHistoryEntry, job: TrackedJob) => {
  const anchorTime = Math.max(
    Number(job.startedAt || 0),
    Number(job.createdAt || 0),
    Number(entry.createdAt || 0),
  );
  return anchorTime > 0 && Date.now() - anchorTime >= STALE_TRACK_JOB_MS;
};

const reconcileTrackHistoryEntry = (entry: AurralHistoryEntry) => {
  const jobId = String(entry.metadata?.jobId || "").trim();
  const isBlocked = entry.status === "blocked";
  const fakeJob = buildHistoryJobFromEntry(entry);

  if (!jobId) {
    if (Date.now() - Number(entry.createdAt || 0) >= STALE_TRACK_JOB_MS) {
      recordTrackJobFailed(fakeJob, "Download no longer active");
    }
    return;
  }

  const job = downloadTracker.getJob(jobId);
  if (!job) {
    if (isBlocked) recordTrackJobFailed(fakeJob, "Download no longer active");
    else recordTrackJobCancelled(fakeJob);
    return;
  }

  if (reconcileTerminalOrBlockedJob(entry, job, isBlocked)) return;
  if (!isStaleTrackJob(entry, job) || isPipelineActiveForJob(jobId)) return;

  const message = "Download timed out";
  downloadTracker.setFailed(jobId, message);
  recordTrackJobFailed(job, message);
};

export const syncTrackDownloadHistory = async (
  historyEntries: AurralHistoryEntry[] | null = null,
) => {
  const trackEntries = (historyEntries || loadRecentHistory()).filter(
    (entry) =>
      entry.kind === "track_download" &&
      (entry.status === "processing" || entry.status === "pending" || entry.status === "blocked"),
  );

  for (const entry of trackEntries) {
    reconcileTrackHistoryEntry(entry);
  }
};

const syncDiscoveryRefreshHistory = async (historyEntries: AurralHistoryEntry[] | null = null) => {
  const pendingEntries = (historyEntries || loadRecentHistory()).filter(
    (entry) => entry.kind === "discovery_refresh" && entry.status === "processing",
  );
  if (!pendingEntries.length) return;

  const discoveryActive = isQueueActive(discoveryRefreshQueue, () => true);
  if (discoveryActive) return;

  for (const entry of pendingEntries) {
    if (Date.now() - Number(entry.createdAt || 0) < STALE_AURRAL_JOB_MS) continue;
    recordDiscoveryRefreshFailed("Discovery refresh timed out");
  }
};

const syncFlowGenerationHistory = async (historyEntries: AurralHistoryEntry[] | null = null) => {
  const pendingEntries = (historyEntries || loadRecentHistory()).filter(
    (entry) => entry.kind === "flow_generating" && entry.status === "processing",
  );
  if (!pendingEntries.length) return;

  for (const entry of pendingEntries) {
    const flowId = String(entry.metadata?.flowId || "").trim();
    if (!flowId) continue;
    if (Date.now() - Number(entry.createdAt || 0) < STALE_AURRAL_JOB_MS) continue;
    const flowActive = isQueueActive(
      flowRunQueue,
      (payload) => String(payload.flowId || payload.playlistId || "").trim() === flowId,
    );
    if (flowActive) continue;
    upsertAurralHistory({
      referenceId: flowId,
      kind: "flow_generating",
      title: `Failed to generate playlist for ${resolvePlaylistName(flowId)}`,
      subtitle: entry.subtitle || null,
      status: "failed",
      statusLabel: "Failed",
      href: buildPlaylistHref(flowId),
      metadata: entry.metadata,
    });
  }
};

// An album row loads the track rows of all of its tracks, and those rows can
// be older than the recent history window. Sync them too, or a held track
// whose job is gone keeps its album row in Queue as Needs review.
const loadActivityHistory = () =>
  expandAlbumGrabHistory(loadRecentHistory(), Date.now() - MAX_AGE_MS, () => true).entries;

const syncActivityFeedHistory = async () => {
  await syncTrackDownloadHistory(loadActivityHistory());
};

export const syncProcessingActivityHistory = async () => {
  const entries = loadRecentHistory();
  await syncTrackDownloadHistory(entries);
  await syncDiscoveryRefreshHistory(entries);
  await syncFlowGenerationHistory(entries);
};

export interface AlbumGrab {
  id: string;
  memberJobIds: string[];
  phase: string;
  source: string | null;
  fallbackReason: string | null;
  requestedAt: string;
  completedAt?: string | null;
  libraryAlbumId?: string | null;
}

export type ActivityCause = DownloadCause & { name: string | null; syncedFrom: string | null };

const resolvePlaylistSyncedFrom = (
  source: ReturnType<typeof parseImportSource> | undefined,
  sourceName: string | null | undefined,
) => {
  if (!source?.syncEnabled) return null;
  if (isNativeImportProvider(source.provider)) return IMPORT_PROVIDER_LABELS[source.provider];
  return sourceName || null;
};

export function playlistSyncSources(ids: string[]) {
  const sources = new Map<string, string>();
  if (!ids.length) return sources;
  const rows = db
    .prepare<[string], Pick<PlaylistsRow, "id" | "source_name" | "import_source_json">>(
      "SELECT id,source_name,import_source_json FROM playlists WHERE id IN (SELECT value FROM json_each(?)) AND import_source_json IS NOT NULL",
    )
    .all(JSON.stringify(ids));
  for (const row of rows) {
    const label = resolvePlaylistSyncedFrom(
      parseImportSource(row.import_source_json),
      row.source_name,
    );
    if (row.id && label) sources.set(row.id, label);
  }
  return sources;
}

const playlistDescriptions = () => {
  const playlists = new Map<string, Pick<ActivityCause, "name" | "syncedFrom">>();
  const describePlaylist = (id: string) => {
    const playlist = flowPlaylistConfig.getStaticPlaylistDetails(id);
    return {
      name: playlist?.name ?? flowPlaylistConfig.getFlow(id)?.name ?? null,
      syncedFrom: resolvePlaylistSyncedFrom(playlist?.importSource, playlist?.sourceName),
    };
  };
  const lookup = (id: string) => {
    const described = playlists.get(id) ?? describePlaylist(id);
    playlists.set(id, described);
    return described;
  };
  const describeCause = (cause: DownloadCause | null): ActivityCause | null => {
    if (!cause) return null;
    const id = cause.playlistId;
    if (!id) return { ...cause, name: null, syncedFrom: null };
    return { ...cause, ...lookup(id) };
  };
  const name = (id: string | null | undefined) => (id ? lookup(id).name || id : "Playlist");
  return { name, describeCause };
};

export interface RequestItem {
  id: string;
  source: string;
  type: "activity";
  title: string;
  subtitle: string | null;
  status: string;
  statusLabel: string | null;
  requestedAt: string;
  albumGrab?: AlbumGrab | null;
  completedAt?: string | null;
  actualDownloadSource?: string | null;
  downloadMethod?: string | null;
  sourceSummary?: string | null;
  previousErrors?: string[];
  trackNumber?: number | null;
  discNumber?: number | null;
  href: string | null;
  kind: string | null;
  playlistId: string | null;
  playlistName: string | null;
  jobId: string | null;
  trackName: string | null;
  artistName: string | null;
  albumName: string | null;
  albumMbid: string | null;
  albumId: string | null;
  libraryAlbumId: string | null;
  requestGroupId: string | null;
  requestedBy: { id: string | number; username: string | null } | null;
  sourceFilename: string | null;
  releaseTitle: string | null;
  upgrade: TrackUpgrade | null;
  cause: ActivityCause | null;
  progress: number | null;
  inQueue: boolean;
  jobRemoved: boolean;
  canControl: boolean;
  canReview: boolean;
  canStopWatching?: boolean;
}

type HistoryRequestOptions = {
  href?: string | null;
  sourceFilename?: string | null;
  trackName?: string | null;
  releaseTitle?: string | null;
  albumName?: string | null;
  albumGrab?: AlbumGrab | null;
  libraryAlbumId?: string | null;
  requestGroupId?: string | null;
  cause?: ActivityCause | null;
  progress?: number | null;
  sourceSummary?: string | null;
  jobRemoved?: boolean;
  canControl?: boolean;
  canReview?: boolean;
  canStopWatching?: boolean;
};

const firstTrimmedText = (primary: unknown, fallback: unknown) =>
  String(primary || fallback || "").trim() || null;

const resolveHistoryItemHref = (
  entry: AurralHistoryEntry,
  kind: string | null,
  optionsHref: string | null | undefined,
) => {
  if (optionsHref !== undefined) return optionsHref;
  if (kind === "track_download") {
    return (
      buildTrackJobHref({
        playlistId: entry.metadata?.playlistId,
        albumMbid: entry.metadata?.albumMbid,
      }) ||
      entry.href ||
      null
    );
  }
  return entry.href || null;
};

const buildAlbumGrabItemFields = (
  entry: AurralHistoryEntry,
  albumGrab: AlbumGrab | null | undefined,
) => {
  if (!albumGrab) return {};
  const metadata = entry.metadata ?? {};
  return {
    albumGrab,
    completedAt: metadata.completedAt || null,
    actualDownloadSource: metadata.actualDownloadSource || null,
    downloadMethod: metadata.downloadMethod || null,
    previousErrors: metadata.previousErrors || [],
    trackNumber: metadata.trackNumber || null,
    discNumber: metadata.discNumber || null,
  };
};

const buildHistoryIdentityFields = (
  metadata: NonNullable<AurralHistoryEntry["metadata"]>,
  options: HistoryRequestOptions,
) => ({
  playlistId: metadata.playlistId || null,
  playlistName: metadata.playlistName || null,
  jobId: metadata.jobId || null,
  trackName: firstTrimmedText(options.trackName, metadata.trackName),
  artistName: metadata.artistName || null,
  albumName: firstTrimmedText(options.albumName, metadata.albumName),
  albumMbid: metadata.albumMbid || null,
  albumId: metadata.albumId ? String(metadata.albumId) : null,
});

const buildHistoryMetadataFields = (entry: AurralHistoryEntry, options: HistoryRequestOptions) => {
  const metadata = entry.metadata ?? {};
  const requester = requesterFromMetadata(metadata);
  return {
    ...buildHistoryIdentityFields(metadata, options),
    libraryAlbumId: options.libraryAlbumId || metadata.canonicalAlbumId || null,
    requestGroupId: options.requestGroupId || metadata.requestGroupId || null,
    requestedBy: requester ? { id: requester.userId, username: requester.username || null } : null,
    sourceFilename: firstTrimmedText(options.sourceFilename, metadata.sourceFilename),
    releaseTitle: firstTrimmedText(options.releaseTitle, metadata.releaseTitle),
    upgrade: metadata.upgrade || null,
  };
};

const buildHistoryControlFields = (entry: AurralHistoryEntry, options: HistoryRequestOptions) => ({
  cause: options.cause ?? null,
  progress: options.progress ?? null,
  jobRemoved: options.jobRemoved ?? false,
  canControl: options.canControl ?? false,
  canReview: options.canReview ?? false,
  ...(options.canStopWatching && { canStopWatching: true }),
  inQueue:
    entry.status === "processing" || entry.status === "pending" || entry.status === "blocked",
});

export const toHistoryRequestItem = (
  entry: AurralHistoryEntry,
  options: HistoryRequestOptions = {},
): RequestItem => {
  const kind = entry.kind || null;
  const source = resolveHistorySource(kind, entry.metadata);
  return {
    id: entry.id,
    source,
    type: "activity",
    title: entry.title,
    subtitle: entry.subtitle || null,
    status: entry.status || "completed",
    statusLabel: entry.statusLabel || null,
    requestedAt: entry.metadata?.requestedAt || toIso(entry.createdAt),
    ...(options.sourceSummary && { sourceSummary: options.sourceSummary }),
    ...buildAlbumGrabItemFields(entry, options.albumGrab),
    href: resolveHistoryItemHref(entry, kind, options.href),
    kind,
    ...buildHistoryMetadataFields(entry, options),
    ...buildHistoryControlFields(entry, options),
  };
};

export const FAILED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

// A poll parked on its source's listing carries the percent the source last
// reported, for its track and every track of the album it downloads.
const progressStatement = db.prepare<[string], { jobId: string; progress: number }>(`
  WITH polls AS (
    SELECT payload, payload->>'$.progress' AS progress FROM jobs
    WHERE queue = ? AND state IN ('pending', 'running')
      AND payload->>'$.parked' = 1 AND payload->>'$.progress' IS NOT NULL
  )
  SELECT payload->>'$.jobId' AS jobId, progress FROM polls
  UNION ALL
  SELECT member.value, progress FROM polls, json_each(polls.payload, '$.albumGroupJobIds') member
`);

const downloadProgress = () =>
  new Map(
    progressStatement
      .all(downloadPipelineQueue.name)
      .map(({ jobId, progress }) => [jobId, progress] as const),
  );

const entryJobId = (entry: AurralHistoryEntry) => String(entry.metadata?.jobId || "").trim();

const resolveActiveJobDisplay = (job: HistoryJob | null | undefined) => {
  const trackName = job?.trackName || "track";
  if (job?.status === "cancel_requested") {
    return {
      status: "processing",
      statusLabel: "Cancelling",
      title: `Cancelling ${trackName}`,
    };
  }
  if (job?.status === "blocked") {
    return {
      status: "blocked",
      statusLabel: "Review",
      title: `Review needed for ${trackName}`,
    };
  }
  if (job?.status === "downloading") {
    return {
      status: "processing",
      statusLabel: "Downloading",
      title: `Downloading ${trackName}${downloadClientSuffix(job)}`,
    };
  }
  return {
    status: "pending",
    statusLabel: "Queued",
    title: `Queued ${trackName}`,
  };
};

const buildActiveTrackHistoryMetadata = (
  job: HistoryJob | null | undefined,
  playlistId: string | null | undefined,
) => ({
  jobId: job?.id,
  trackName: job?.trackName,
  artistName: job?.artistName,
  ...(job?.albumName && { albumName: job.albumName }),
  ...(job?.albumMbid && { albumMbid: job.albumMbid }),
  playlistId,
  downloadSource: job?.downloadSource || null,
  downloadClient: job?.downloadClient || null,
});

const buildActiveTrackHistory = (job: TrackedJob, name: string): AurralHistoryEntry => {
  const playlistId = job.playlistId || job.playlistType;
  const display = resolveActiveJobDisplay(job);
  const subtitle =
    display.status === "blocked"
      ? job.error || "Blocked for review"
      : `${job.artistName || "Artist"} · ${name}`;
  return {
    id: stableId("track_download", job.id),
    kind: "track_download",
    title: display.title,
    subtitle,
    status: display.status,
    statusLabel: display.statusLabel,
    href: buildTrackJobHref(job),
    metadata: buildActiveTrackHistoryMetadata(job, playlistId),
    createdAt: Number(job.createdAt) || Date.now(),
  };
};

type ExpandedHistory = ReturnType<typeof expandAlbumGrabHistory>;
type GrabManifest =
  ReturnType<typeof expandAlbumGrabHistory>["manifests"] extends Map<string, infer V> ? V : never;

type VisibleHistoryRecord = {
  entry: AurralHistoryEntry;
  job: TrackedJob | null;
  jobId: string;
  manifest: GrabManifest | undefined;
  albumMbid: string | null;
};

const isHiddenHistoryEntry = (
  entry: AurralHistoryEntry,
  now: number,
  canViewEntry: (entry: AurralHistoryEntry) => boolean,
) => {
  if (ACTIVITY_HIDDEN_KINDS.has(entry.kind) || !canViewEntry(entry)) return true;
  return entry.status === "failed" && now - entry.createdAt >= FAILED_RETENTION_MS;
};

function historyAlbumMbid(
  entry: AurralHistoryEntry,
  job: TrackedJob | null,
  manifest?: GrabManifest,
) {
  return job?.albumMbid || entry.metadata?.albumMbid || manifest?.albumMbid || null;
}
const toVisibleHistoryRecord = (
  entry: AurralHistoryEntry,
  now: number,
  canViewEntry: (entry: AurralHistoryEntry) => boolean,
  activeJobs: Map<string, TrackedJob>,
  otherJobs: Map<string, TrackedJob>,
  manifests: ExpandedHistory["manifests"],
): VisibleHistoryRecord | null => {
  if (isHiddenHistoryEntry(entry, now, canViewEntry)) return null;
  const jobId = entryJobId(entry);
  const job = activeJobs.get(jobId) ?? otherJobs.get(jobId) ?? null;
  const albumGrabId = entry.metadata?.albumGrabId;
  const manifest = albumGrabId ? manifests.get(albumGrabId) : undefined;
  const albumMbid = historyAlbumMbid(entry, job, manifest);
  return { entry, job, jobId, manifest, albumMbid };
};

const mergeTrackDownloadMetadata = (entry: AurralHistoryEntry, job: TrackedJob | null) => {
  if (entry.kind !== "track_download" || !job) return;
  const metadata = entry.metadata ?? {};
  entry.metadata = {
    ...metadata,
    downloadSource: job.downloadSource || null,
    downloadClient: job.downloadClient || null,
    trackNumber: metadata.trackNumber ?? job.trackNumber ?? null,
    discNumber: metadata.discNumber ?? job.discNumber ?? null,
  };
};

const resolveVisibleEntryPlaylistId = (entry: AurralHistoryEntry, job: TrackedJob | null) =>
  entry.metadata?.playlistId || job?.playlistId || job?.playlistType;

const resolveVisibleEntryFallbackHref = (
  playlistId: string | null | undefined,
  job: TrackedJob | null,
) => {
  if (!job) return null;
  return (
    buildTrackJobHref({
      playlistId,
      artistMbid: job.artistMbid,
      startedByPlaylist: job.startedByPlaylist,
      cause: job.cause,
    }) || null
  );
};

const resolveVisibleEntryHref = (
  entry: AurralHistoryEntry,
  job: TrackedJob | null,
  albumMbid: string | null,
  libraryAlbumHrefsByPath: Map<string, string>,
) => {
  if (entry.kind !== "track_download") return entry.href || null;
  const playlistId = resolveVisibleEntryPlaylistId(entry, job);
  const albumHref = buildTrackJobHref({ playlistId, albumMbid: albumMbid ?? undefined });
  if (albumHref) return albumHref;
  const pathHref = job?.finalPath ? libraryAlbumHrefsByPath.get(job.finalPath) : null;
  if (pathHref) return pathHref;
  return entry.href || resolveVisibleEntryFallbackHref(playlistId, job);
};

const applyLiveTrackStatusOverrides = (entry: AurralHistoryEntry, job: TrackedJob | null) => {
  if (entry.kind !== "track_download" || !job) return;
  if (job.status === "cancel_requested") {
    entry.status = "processing";
    entry.statusLabel = "Cancelling";
    entry.title = `Cancelling ${job.trackName || entry.metadata?.trackName || "track"}`;
    return;
  }
  if (job.status === "done" && (entry.status === "pending" || entry.status === "processing")) {
    const isReused = entry.statusLabel === "Queued";
    entry.status = "completed";
    entry.statusLabel = isReused ? "Reused" : "Downloaded";
  }
};

const resolveBlockedEntryFields = (entry: AurralHistoryEntry, job: TrackedJob | null) => {
  const metadata = entry.metadata ?? {};
  if (entry.status !== "blocked" || !job) {
    return {
      sourceFilename: metadata.sourceFilename,
      releaseTitle: metadata.releaseTitle,
      albumName: metadata.albumName || null,
      trackName: metadata.trackName || null,
    };
  }
  return {
    sourceFilename: resolveBlockedJobSourceFilename(job) || metadata.sourceFilename,
    releaseTitle: resolveBlockedJobReleaseTitle(job) || metadata.releaseTitle,
    albumName: metadata.albumName || job.albumName || null,
    trackName: metadata.trackName || job.trackName || null,
  };
};

const resolveVisibleLibraryAlbumId = (
  entry: AurralHistoryEntry,
  albumMbid: string | null,
  libraryAlbumIds: Map<string, string>,
) =>
  entry.metadata?.canonicalAlbumId || (albumMbid ? (libraryAlbumIds.get(albumMbid) ?? null) : null);

const downloadingProgress = (
  entry: AurralHistoryEntry,
  job: TrackedJob | null,
  progress: ReadonlyMap<string, number>,
) =>
  entry.kind === "track_download" && job?.status === "downloading"
    ? (progress.get(job.id) ?? null)
    : null;

const toVisibleHistoryRequestItem = (
  record: VisibleHistoryRecord,
  context: {
    actions: ReturnType<typeof activityAccess>["actions"];
    queuedAlbums: ReturnType<typeof queuedAlbumGrabs>;
    libraryAlbumIds: Map<string, string>;
    libraryAlbumHrefsByPath: Map<string, string>;
    describeCause: ReturnType<typeof playlistDescriptions>["describeCause"];
    pluginLabels: ReadonlyMap<string, string> | null;
    progress: ReadonlyMap<string, number>;
  },
) => {
  const { entry, job, jobId, manifest: grab, albumMbid } = record;
  const manifest = grab ?? (job ? context.queuedAlbums.get(job.id) : undefined);
  mergeTrackDownloadMetadata(entry, job);
  const libraryAlbumId = resolveVisibleLibraryAlbumId(entry, albumMbid, context.libraryAlbumIds);
  const href = resolveVisibleEntryHref(entry, job, albumMbid, context.libraryAlbumHrefsByPath);
  const blockedFields = resolveBlockedEntryFields(entry, job);
  applyLiveTrackStatusOverrides(entry, job);
  const isTrackDownload = entry.kind === "track_download";
  return toHistoryRequestItem(entry, {
    href,
    ...blockedFields,
    libraryAlbumId,
    requestGroupId: job?.requestGroupId || manifest?.requestGroupId,
    albumGrab: manifest ? { ...manifest, libraryAlbumId } : null,
    cause: isTrackDownload && job ? context.describeCause(downloadCause(job)) : null,
    progress: downloadingProgress(entry, job, context.progress),
    sourceSummary: context.pluginLabels
      ? activityPluginSourceSummary(entry.metadata, context.pluginLabels)
      : null,
    jobRemoved: isTrackDownload && Boolean(jobId) && !job,
    ...context.actions(entry, job),
  });
};

export const getAurralHistoryRequests = async (user: RequestUser | null = null) => {
  await syncActivityFeedHistory();
  const entries: AurralHistoryEntry[] = [
    ...loadPendingPlaylistImportHistory(user),
    ...loadRecentHistory(),
  ];
  const access = activityAccess(user);
  const playlists = playlistDescriptions();
  const entryIds = new Set(entries.map((e) => e.id));

  const activeJobs = new Map(
    downloadTracker
      .getByStatus("blocked", "pending", "downloading", "cancel_requested")
      .map((job) => [job.id, job]),
  );
  const unlisted = [...activeJobs.values()].flatMap((job) => {
    const historyId = stableId("track_download", job.id);
    return entryIds.has(historyId) ? [] : [{ job, historyId }];
  });
  const storedEntries = dbOps.getAurralHistoryByIds(unlisted.map(({ historyId }) => historyId));
  for (const { job, historyId } of unlisted) {
    const entry =
      storedEntries.get(historyId) ||
      buildActiveTrackHistory(job, playlists.name(job.playlistId || job.playlistType));
    if (!access.visible(entry.metadata?.playlistId || entry.metadata?.playlistType)) {
      continue;
    }
    entries.push(entry);
    entryIds.add(historyId);
  }

  const now = Date.now();
  const canViewEntry = (entry: AurralHistoryEntry) =>
    access.visible(
      entry.metadata?.playlistId || entry.metadata?.playlistType,
      entry.metadata?.ownerUserId,
    );
  const expanded = expandAlbumGrabHistory(entries, now - MAX_AGE_MS, canViewEntry);
  const otherJobs = downloadTracker.getJobs(
    expanded.entries.map(entryJobId).filter((jobId) => jobId && !activeJobs.has(jobId)),
  );
  const visible = expanded.entries
    .map((entry) =>
      toVisibleHistoryRecord(entry, now, canViewEntry, activeJobs, otherJobs, expanded.manifests),
    )
    .filter((record): record is VisibleHistoryRecord => record !== null);
  const queuedAlbums = queuedAlbumGrabs(
    visible.flatMap(({ entry, job, manifest }) =>
      entry.kind === "track_download" && job && !manifest ? [job] : [],
    ),
  );
  return presentHistory(visible, access.actions, queuedAlbums, playlists.describeCause);
};

function presentHistory(
  visible: VisibleHistoryRecord[],
  actions: ReturnType<typeof activityAccess>["actions"],
  queuedAlbums: ReturnType<typeof queuedAlbumGrabs>,
  describeCause: ReturnType<typeof playlistDescriptions>["describeCause"],
) {
  const libraryAlbumIds = getLibraryAlbumIdsByReference(
    visible.flatMap(({ entry, albumMbid }) =>
      entry.metadata?.canonicalAlbumId || !albumMbid ? [] : [albumMbid],
    ),
  );
  const libraryAlbumHrefsByPath = getLibraryAlbumHrefsByPath(
    visible.flatMap(({ entry, job, albumMbid }) => {
      if (entry.kind !== "track_download" || albumMbid || !job?.finalPath) return [];
      const playlistId = entry.metadata?.playlistId || job.playlistId || job.playlistType;
      if (playlistId !== "library") return [];
      if (entry.href?.startsWith("/album/")) return [];
      return [job.finalPath];
    }),
  );
  const hasPluginSource = visible.some(({ entry, job }) =>
    [
      job?.downloadSource ?? entry.metadata?.downloadSource,
      job?.downloadClient ?? entry.metadata?.downloadClient,
    ].some((source) => pluginIdFromSource(source)),
  );
  const downloading = visible.some(
    ({ entry, job }) => entry.kind === "track_download" && job?.status === "downloading",
  );
  const context = {
    actions,
    queuedAlbums,
    libraryAlbumIds,
    libraryAlbumHrefsByPath,
    describeCause,
    pluginLabels: hasPluginSource ? pluginSourceLabels() : null,
    progress: downloading ? downloadProgress() : new Map<string, number>(),
  };
  return visible.map((record) => toVisibleHistoryRequestItem(record, context));
}

function currentTrackEntry(job: TrackedJob, name: string | null, stored?: AurralHistoryEntry) {
  const active = ["pending", "downloading", "cancel_requested"].includes(job.status);
  if (stored && job.status !== "blocked") {
    const pending = ["processing", "pending"].includes(stored.status);
    if (active === pending && stored.status !== "blocked") return stored;
  }
  const live = buildActiveTrackHistory(job, name || "Library");
  const entry = { ...live, metadata: { ...stored?.metadata, ...live.metadata } };
  if (active || job.status === "blocked") return entry;
  entry.status = job.status === "done" ? "completed" : job.status;
  entry.statusLabel = job.status === "done" ? "Downloaded" : job.status;
  entry.subtitle = job.error ?? null;
  entry.title = job.trackName;
  return entry;
}

export function activityRows(
  user: RequestUser,
  rows: { id: string; jobId: string | null; name: string | null }[],
) {
  const entries = dbOps.getAurralHistoryByIds(rows.map((row) => row.id));
  const jobs = downloadTracker.getJobs(rows.flatMap((row) => (row.jobId ? [row.jobId] : [])));
  const names = new Map<string, string>();
  const visible: VisibleHistoryRecord[] = rows.flatMap(({ id, jobId, name }) => {
    const job = jobId ? (jobs.get(jobId) ?? null) : null;
    const stored = entries.get(id);
    const entry = job ? currentTrackEntry(job, name, stored) : stored;
    if (!entry) return [];
    const playlist = job && downloadCause(job)?.playlistId;
    if (playlist && name) names.set(playlist, name);
    const albumMbid = historyAlbumMbid(entry, job);
    return [{ entry, job, jobId: jobId ?? "", manifest: undefined, albumMbid }];
  });
  const sources = playlistSyncSources([...names.keys()]);
  return presentHistory(visible, activityAccess(user).actions, new Map(), (cause) => {
    if (!cause) return null;
    const name = cause.playlistId ? names.get(cause.playlistId) : null;
    const syncedFrom = cause.playlistId ? (sources.get(cause.playlistId) ?? null) : null;
    return name === undefined ? null : { ...cause, name, syncedFrom };
  });
}
