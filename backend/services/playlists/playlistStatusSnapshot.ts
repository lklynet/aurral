import { audioAnalysisEnabled } from "../../config/constants.ts";
import { hasPermission } from "../../../lib/permissions.ts";
import { getPlaylistArtworkRevisions } from "../playlistArtworkState.ts";
import { staticPlaylistJobs, staticPlaylistStatusCounts } from "./playlistJobs.ts";
import { downloadTracker } from "../downloadJobs/downloadTracker.ts";
import type { DownloadJob } from "../downloadJobs/downloadTracker.ts";
import { downloadWorker } from "../downloadJobs/downloadWorker.ts";
import {
  getDownloadOwnerStatus,
  isDownloadOwnerProcess,
} from "../downloadJobs/downloadOwnerClient.ts";
import type { DownloadOwnerStatus } from "../downloadJobs/downloadOwnerClient.ts";
import { slskdClient } from "../slskdClient.ts";
import { flowPlaylistConfig, invalidateFlowPlaylistConfigCache } from "./flowPlaylistConfig.ts";
import { listPlaylistMembers } from "./playlistMembers.ts";
import { buildPlaylistTrackIdentity } from "./playlistTracks.ts";
import type { FlowConfig, StaticPlaylist } from "./flowPlaylistConfig.ts";
import { playlistOperationQueue } from "./playlistOperationQueue.ts";
import { getPlaylistOperationWorkerStatus } from "./playlistOperationWorker.ts";
import { getDownloadClient } from "../download/downloadClientSettings.ts";
import { userOps } from "../../db/helpers/index.ts";
import { db, getDatabaseRevision } from "../../config/db-sqlite.ts";
import type { RequestUser } from "../../middleware/requestUser.ts";

type MembershipSummary = {
  trackIdentities: Set<string>;
  coreIdentities: Set<string>;
  trackEntries: ReturnType<typeof collectPlaylistTrackEntries>;
};
const membershipCache = new Map<string, MembershipSummary>();
const staticPlaylistStatsCache = new Map<string, ReturnType<typeof aggregateStats>>();
const MEMBERSHIP_CACHE_LIMIT = 128;
let cachedPlaylistRevision: number | null = null;
let cachedJobRevision: ReturnType<typeof downloadTracker.getRevision> | null = null;
let cachedDatabaseRevision: string | null = null;
let cacheCleanupTimer: ReturnType<typeof setTimeout> | null = null;

export function clearPlaylistStatusCache() {
  if (cacheCleanupTimer) clearTimeout(cacheCleanupTimer);
  cacheCleanupTimer = null;
  membershipCache.clear();
  staticPlaylistStatsCache.clear();
  cachedPlaylistRevision = null;
  cachedJobRevision = null;
  cachedDatabaseRevision = null;
}

function refreshMembershipCache() {
  const databaseRevision = getDatabaseRevision();
  if (databaseRevision === cachedDatabaseRevision) return;
  const playlistRevision = flowPlaylistConfig.getRevision();
  const revision = downloadTracker.getRevision();
  if (playlistRevision !== cachedPlaylistRevision) {
    invalidateFlowPlaylistConfigCache();
  }
  if (playlistRevision !== cachedPlaylistRevision || revision !== cachedJobRevision) {
    membershipCache.clear();
    staticPlaylistStatsCache.clear();
  }
  cachedPlaylistRevision = playlistRevision;
  cachedJobRevision = revision;
  cachedDatabaseRevision = databaseRevision;
}

const coreIdentity = (identity: string) => identity.split("\u0001", 2).join("\u0001");

function getMembershipSummary(playlist: StaticPlaylist) {
  let summary = membershipCache.get(playlist.id);
  if (!summary) {
    const jobs = staticPlaylistJobs(playlist);
    const identities = collectPlaylistTrackIdentities(playlist, jobs);
    summary = {
      trackIdentities: new Set(identities),
      coreIdentities: new Set(identities.map(coreIdentity)),
      trackEntries: collectPlaylistTrackEntries(jobs),
    };
  }
  membershipCache.delete(playlist.id);
  membershipCache.set(playlist.id, summary);
  if (membershipCache.size > MEMBERSHIP_CACHE_LIMIT) {
    const oldestKey = membershipCache.keys().next().value;
    if (oldestKey !== undefined) membershipCache.delete(oldestKey);
  }
  return summary;
}

export function getPlaylistsContainingTrack(
  user: RequestUser | null,
  track: Parameters<typeof buildPlaylistTrackIdentity>[0],
) {
  const identity = buildPlaylistTrackIdentity(track);
  const core = coreIdentity(identity);
  if (core.split("\u0001").some((part) => !part)) return [];
  refreshMembershipCache();
  const playlists = user
    ? flowPlaylistConfig.getStaticPlaylistsForUser(user)
    : flowPlaylistConfig.getStaticPlaylists();
  return playlists.flatMap((playlist) => {
    const summary = getMembershipSummary(playlist);
    if (!summary.trackIdentities.has(identity) && !summary.coreIdentities.has(core)) return [];
    const job = summary.trackEntries.find(
      (entry) => entry.identity === identity || coreIdentity(entry.identity) === core,
    );
    return [{ id: playlist.id, jobId: job?.id ?? null }];
  });
}

function getCountdown(nextRunAt: unknown): ["soon" | "minute" | "hour" | "day", number] | null {
  const timestamp = Number(nextRunAt);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
  const diff = timestamp - Date.now();
  if (diff <= 0) return ["soon", 0];
  const minuteMs = 60 * 1000;
  const hourMs = 60 * minuteMs;
  const dayMs = 24 * hourMs;
  if (diff < hourMs) return ["minute", Math.ceil(diff / minuteMs)];
  if (diff < dayMs) return ["hour", Math.ceil(diff / hourMs)];
  return ["day", Math.ceil(diff / dayMs)];
}

function formatNextRunMessage(flows: FlowConfig[]) {
  const nextRunAt = (Array.isArray(flows) ? flows : [])
    .filter((flow) => flow.enabled === true)
    .map((flow) => Number(flow.nextRunAt))
    .filter((value) => Number.isFinite(value) && value > 0)
    .sort((a, b) => a - b)[0];
  const countdown = getCountdown(nextRunAt);
  if (!countdown) return null;
  const [unit, value] = countdown;
  if (unit === "soon") return "Next update soon";
  const rtf = new Intl.RelativeTimeFormat("en", { numeric: "always" });
  return `Next update ${rtf.format(value, unit)}`;
}

export function getPlaylistStatusVersion() {
  return JSON.stringify([
    getDatabaseRevision(),
    isDownloadOwnerProcess() ? downloadWorker.getStatus() : getDownloadOwnerStatus(),
    getPlaylistOperationWorkerStatus(),
    slskdClient.getStatus(),
    flowPlaylistConfig
      .getFlows()
      .filter((flow) => flow.enabled === true)
      .map((flow) => getCountdown(flow.nextRunAt)),
  ]);
}

function aggregateStats(
  statsByType: Partial<Record<string, Partial<Record<string, number>>>>,
  ids: string[],
) {
  const base = {
    total: 0,
    pending: 0,
    downloading: 0,
    blocked: 0,
    done: 0,
    failed: 0,
  };
  for (const id of Array.isArray(ids) ? ids : []) {
    const stats = statsByType[id];
    if (!stats) continue;
    base.pending += Number(stats.pending || 0);
    base.downloading += Number(stats.downloading || 0);
    base.blocked += Number(stats.blocked || 0);
    base.done += Number(stats.done || 0);
    base.failed += Number(stats.failed || 0);
  }
  base.total = base.pending + base.downloading + base.blocked + base.done + base.failed;
  return base;
}

function staticPlaylistsStatsMap(playlists: readonly StaticPlaylist[]) {
  const uncached = playlists.filter((playlist) => !staticPlaylistStatsCache.has(playlist.id));
  const countsById = staticPlaylistStatusCounts(uncached);
  const result = Object.fromEntries(
    playlists.map(({ id }) => {
      const cached = staticPlaylistStatsCache.get(id);
      if (cached) return [id, cached];
      const stats = aggregateStats({ [id]: countsById.get(id) }, [id]);
      staticPlaylistStatsCache.set(id, stats);
      return [id, stats];
    }),
  );
  if (staticPlaylistStatsCache.size > MEMBERSHIP_CACHE_LIMIT) staticPlaylistStatsCache.clear();
  return result;
}

function collectPlaylistTrackIdentities(playlist: StaticPlaylist, jobs: DownloadJob[]) {
  const playlistId = String(playlist.id || "");
  if (!playlistId) return [];
  const seen = new Set<string>();
  const identities: string[] = [];
  const addIdentity = (track: Parameters<typeof buildPlaylistTrackIdentity>[0]) => {
    const identity = buildPlaylistTrackIdentity(track);
    if (!identity || seen.has(identity)) return;
    seen.add(identity);
    identities.push(identity);
  };
  for (const job of jobs) {
    addIdentity(job);
  }
  for (const track of Array.isArray(playlist.tracks) ? playlist.tracks : []) {
    addIdentity(track);
  }
  return identities;
}

function collectPlaylistTrackEntries(jobs: DownloadJob[]) {
  return jobs
    .filter((job) =>
      [
        job.artistName,
        job.trackName,
        job.albumName,
        job.artistMbid,
        job.albumMbid,
        job.trackMbid,
        job.releaseYear,
      ].some((value) => String(value ?? "").trim()),
    )
    .map((job) => ({
      id: job.id,
      identity: buildPlaylistTrackIdentity(job),
    }));
}

function buildOwnerMap(
  flows: Pick<FlowConfig, "ownerUserId">[],
  staticPlaylists: Pick<StaticPlaylist, "ownerUserId">[],
) {
  const ownerIds = new Set<number>();
  for (const item of [
    ...(Array.isArray(flows) ? flows : []),
    ...(Array.isArray(staticPlaylists) ? staticPlaylists : []),
  ]) {
    const ownerUserId = Number(item.ownerUserId);
    if (Number.isFinite(ownerUserId)) {
      ownerIds.add(ownerUserId);
    }
  }
  return userOps.getUsernamesByIds([...ownerIds]);
}

function formatStaticPlaylistImportSource(importSource: StaticPlaylist["importSource"]) {
  if (!importSource) return null;
  return {
    provider: importSource.provider,
    externalId: importSource.externalId,
    ...(importSource.artworkUrl && { artworkUrl: importSource.artworkUrl }),
    syncEnabled: importSource.syncEnabled === true,
    syncIntervalHours: importSource.syncEnabled ? importSource.syncIntervalHours : 0,
    keepRemovedTracks: importSource.keepRemovedTracks !== false,
    ...(!importSource.syncEnabled &&
      importSource.lastSyncError && { lastSyncError: importSource.lastSyncError }),
  };
}

function summarizeStaticPlaylist(
  playlist: StaticPlaylist,
  statsById: Record<string, ReturnType<typeof aggregateStats>>,
) {
  const jobTotal = statsById[playlist.id]?.total ?? 0;
  return {
    id: playlist.id,
    name: playlist.name,
    ...(playlist.description && { description: playlist.description }),
    ownerUserId: playlist.ownerUserId ?? null,
    ...(playlist.memberUserIds && { members: listPlaylistMembers(playlist) }),
    sourceName: playlist.sourceName,
    sourceFlowId: playlist.sourceFlowId,
    importedAt: playlist.importedAt,
    createdAt: playlist.createdAt,
    updatedAt: playlist.updatedAt,
    trackCount: Math.max(jobTotal, Number(playlist.trackCount || 0)),
    recordHistory: playlist.recordHistory !== false,
    showTrackAvailability: playlist.showTrackAvailability === true,
    ...((audioAnalysisEnabled || playlist.smartOrganize) && {
      smartOrganize: playlist.smartOrganize,
    }),
    importSource: formatStaticPlaylistImportSource(playlist.importSource),
  };
}

function resolvePreparingMessage(queueLabel: string) {
  if (queueLabel.startsWith("disable:") || queueLabel.startsWith("delete:")) {
    return "Cleaning existing flow files";
  }
  if (queueLabel.startsWith("reset:")) return "Resetting flow files";
  return "Generating playlist";
}

function hasAccessiblePendingDownloads({
  stats,
  staticStats,
  scopedStats,
  workerPending,
  isAdmin,
  accessibleOwnerIds,
}: {
  stats: ReturnType<typeof aggregateStats>;
  staticStats: ReturnType<typeof aggregateStats>;
  scopedStats: Partial<Record<string, Partial<Record<string, number>>>>;
  workerPending: number;
  isAdmin: boolean;
  accessibleOwnerIds: Set<string>;
}) {
  if (
    Number(stats.pending || 0) > 0 ||
    Number(staticStats.pending || 0) > 0 ||
    Number(scopedStats.library?.pending || 0) > 0
  ) {
    return true;
  }
  if (workerPending <= 0) return false;
  if (isAdmin) return true;
  return downloadTracker
    .getActiveUpgradeTargets()
    .some(
      (target) => target.status === "pending" && accessibleOwnerIds.has(String(target.playlistId)),
    );
}

function computeStatusHint({
  operationProcessing,
  queueLabel,
  workerProcessing,
  hasAccessiblePending,
  stats,
  nextRunMessage,
}: {
  operationProcessing: boolean;
  queueLabel: string;
  workerProcessing: boolean;
  hasAccessiblePending: boolean;
  stats: ReturnType<typeof aggregateStats>;
  nextRunMessage: string | null;
}) {
  if (operationProcessing) {
    return { phase: "preparing", message: resolvePreparingMessage(queueLabel) };
  }
  if (workerProcessing) return { phase: "downloading", message: "Downloading track" };
  if (hasAccessiblePending) return { phase: "queued", message: "Tracks queued and waiting" };
  if (
    Number(stats.total || 0) > 0 &&
    Number(stats.pending || 0) === 0 &&
    Number(stats.downloading || 0) === 0
  ) {
    return { phase: "completed", message: nextRunMessage || "Idle" };
  }
  return { phase: "idle", message: "Idle" };
}

function resolveVisibleCurrentJob(
  rawCurrentJob: ReturnType<typeof downloadWorker.getStatus>["currentJob"] | null,
  isAdmin: boolean,
  accessibleOwnerIds: Set<string>,
) {
  if (!rawCurrentJob || isAdmin) return rawCurrentJob;
  const owner =
    rawCurrentJob.playlistType === "quality-upgrade"
      ? rawCurrentJob.playlistId
      : rawCurrentJob.playlistType;
  return accessibleOwnerIds.has(String(owner)) ? rawCurrentJob : null;
}

function buildOperationQueueSummary(
  operationWorker: NonNullable<DownloadOwnerStatus["operationWorker"]>,
) {
  const queueStatus = playlistOperationQueue.getStatus();
  const queueLabel = String(queueStatus.currentLabel || operationWorker.currentLabel || "");
  return {
    queueLabel,
    operationQueue: {
      ...queueStatus,
      processing: queueStatus.processing || queueLabel !== "",
      currentLabel: queueLabel || null,
    },
  };
}

const libraryReviews = db.prepare<[number], { count: number }>(`
  SELECT count(*) AS count FROM download_jobs j
  JOIN aurral_history h ON h.id='aurral-track_download-'||j.id
  WHERE j.status='blocked' AND j.owner_id='library' AND h.metadata->>'$.userId'=?
`);

function reviewCounts(user: RequestUser | null, blocked: number, library: number) {
  const reviewCount = blocked + library;
  if (user && !hasPermission(user, "addAlbum")) return { reviewCount, reviewableCount: 0 };
  const reviewableCount =
    user && user.role !== "admin" && library
      ? blocked + (libraryReviews.get(user.id)?.count ?? 0)
      : reviewCount;
  return { reviewCount, reviewableCount };
}

export function getPlaylistStatusSnapshot({ user = null }: { user?: RequestUser | null } = {}) {
  refreshMembershipCache();
  if (cacheCleanupTimer) clearTimeout(cacheCleanupTimer);
  cacheCleanupTimer = setTimeout(clearPlaylistStatusCache, 60000);
  cacheCleanupTimer.unref();
  const statsSummary = downloadTracker.getStatsSummary();
  const workerStatus: ReturnType<typeof downloadWorker.getStatus> & {
    operationWorker?: DownloadOwnerStatus["operationWorker"];
  } = downloadWorker.getStatus(statsSummary.totals);
  const flows = user ? flowPlaylistConfig.getFlowsForUser(user) : flowPlaylistConfig.getFlows();
  const rawStaticPlaylists = user
    ? flowPlaylistConfig.getStaticPlaylistsForUser(user)
    : flowPlaylistConfig.getStaticPlaylists();
  const flowIds = flows.map((flow) => flow.id);
  const staticPlaylistIds = rawStaticPlaylists.map((playlist) => playlist.id);
  const scopedStats = Object.fromEntries(
    [...flowIds, "library"].map((playlistType) => [
      playlistType,
      statsSummary.byPlaylist[playlistType] || aggregateStats({}, []),
    ]),
  );
  const staticPlaylistStatsById = staticPlaylistsStatsMap(rawStaticPlaylists);
  const staticPlaylists = rawStaticPlaylists.map((playlist) =>
    summarizeStaticPlaylist(playlist, staticPlaylistStatsById),
  );
  const ownerMap = buildOwnerMap(flows, staticPlaylists);
  const artworkRevisions = getPlaylistArtworkRevisions();
  const flowsWithOwners = flows.map((flow) => ({
    ...flow,
    artworkRevision: artworkRevisions.get(flow.id),
    ownerUsername: ownerMap.get(Number(flow.ownerUserId)) || null,
  }));
  const staticPlaylistsWithOwners = staticPlaylists.map((playlist) => ({
    ...playlist,
    artworkRevision: artworkRevisions.get(playlist.id),
    ownerUsername: ownerMap.get(Number(playlist.ownerUserId)) || null,
  }));
  const stats = aggregateStats(scopedStats, flowIds);
  const staticStats = aggregateStats(staticPlaylistStatsById, staticPlaylistIds);
  const reviews = reviewCounts(user, stats.blocked, Number(scopedStats.library?.blocked || 0));
  const operationWorker = workerStatus.operationWorker || getPlaylistOperationWorkerStatus();
  const { queueLabel, operationQueue } = buildOperationQueueSummary(operationWorker);
  const isAdmin = !user || user.role === "admin";
  const accessibleOwnerIds = new Set([...flowIds, ...staticPlaylistIds, "library"]);
  const hint = computeStatusHint({
    operationProcessing: operationQueue.processing,
    queueLabel,
    workerProcessing: workerStatus.processing,
    hasAccessiblePending: hasAccessiblePendingDownloads({
      stats,
      staticStats,
      scopedStats,
      workerPending: Number(workerStatus.stats.pending || 0),
      isAdmin,
      accessibleOwnerIds,
    }),
    stats,
    nextRunMessage: formatNextRunMessage(flowsWithOwners),
  });
  const flowStats = Object.fromEntries(
    flowIds.map((flowId) => [flowId, scopedStats[flowId] || aggregateStats({}, [])]),
  );
  const currentJob = resolveVisibleCurrentJob(
    workerStatus.currentJob ?? null,
    isAdmin,
    accessibleOwnerIds,
  );
  const { activeJobIds: _activeJobIds, ...publicWorkerStatus } = workerStatus;
  return {
    worker: {
      ...publicWorkerStatus,
      currentJob,
      stats,
    },
    slskd: getDownloadClient("slskd").getStatus(),
    stats,
    ...reviews,
    flowStats,
    staticStats,
    staticPlaylistStats: staticPlaylistStatsById,
    flows: flowsWithOwners,
    staticPlaylists: staticPlaylistsWithOwners,
    retryCyclePausedByPlaylist: downloadWorker.getRetryCyclePausedMap(flowIds),
    operationQueue,
    operationWorker,
    hint,
  };
}
