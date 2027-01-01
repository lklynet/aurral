import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { staticPlaylistJobs } from "../../../services/playlists/playlistJobs.ts";
import { playlistOperationQueue } from "../../../services/playlists/playlistOperationQueue.ts";
import * as v from "valibot";
import path from "path";
import { db } from "../../../config/db-sqlite.ts";
import {
  downloadCause,
  downloadTracker,
  isMissingJobStatus,
  jobStatusSchema,
  linksLibraryFileIntoFlow,
} from "../../../services/downloadJobs/downloadTracker.ts";
import { withCompilationCredit } from "../../../services/downloadJobs/compilationCredit.ts";
import { RETRY_ALL_STATUSES, activityCauseKey } from "../../../../lib/activity.ts";
import { isVariousArtistsCredit } from "../../../../lib/artistCredit.ts";
import {
  flowPlaylistConfig,
  invalidateFlowPlaylistConfigCache,
} from "../../../services/playlists/flowPlaylistConfig.ts";
import {
  pickPinnedLibraryPath,
  pinnedLibraryPaths,
} from "../../../services/playlists/libraryTrackPin.ts";
import { pairJobsWithPlaylistTracks } from "../../../services/playlists/playlistTracks.ts";
import { trackAdders } from "../../../services/playlists/playlistMembers.ts";
import {
  getPlaylistStatusSnapshot,
  getPlaylistsContainingTrack,
} from "../../../services/playlists/playlistStatusSnapshot.ts";
import { indexUnmonitoredJobs } from "../../../services/unmonitoredJobs.ts";
import { stopWatchingMissingTrack } from "../../../services/stopWatching.ts";
import { noCache } from "../../../middleware/cacheHeaders.ts";
import {
  requireAdmin,
  requireAuth,
  requirePermission,
  requireStreamAuth,
} from "../../../middleware/guards.ts";
import { canAccessCollections, hasPermission } from "../../../../lib/permissions.ts";
import {
  ACTIVE_JOB_STATUSES,
  RETRYABLE_JOB_STATUSES,
  cancelTrackDownload,
  cancelTrackDownloads,
  retryTrackDownload,
  retryTrackDownloads,
} from "../../../services/albumJobs.ts";
import {
  LIBRARY_JOB_TYPE,
  canAccessJobType,
  canControlJob,
} from "../../../services/downloadJobs/jobAccess.ts";
import {
  canAccessJob,
  canChangeJobThroughPlaylist,
  filterJobsForUser,
  requireCollectionAccess,
  requireDownload,
} from "./utils.ts";
import {
  approveBlockedJob,
  denyBlockedJob,
} from "../../../services/downloadJobs/blockedJobReview.ts";
import { invalidateRequestsCache } from "../../requests.ts";
import { getLibraryMediaFile } from "../../../services/libraryMediaStore.ts";
import { libraryAlbumCoverUrlsByPath } from "../../../services/libraryArtwork.ts";
import { queueQualityUpgrade } from "../../../services/qualityProfileService.ts";
import {
  decorateJobQuality,
  getJobQuality,
  getQualityProfile,
  isAurralOwnedPath,
} from "../../../services/qualityProfile.ts";
import { getPreferredQualityTiers } from "../../../services/qualityProfileModel.ts";
import { readOnlyFolderPaths } from "../../../services/libraryFolders.ts";
import { resolveDownloadRoot } from "../../../services/downloadPaths.ts";
import { libraryTagsByPath } from "../../../services/libraryTrackLookup.ts";
import { getLibraryTrackOwnershipBatch } from "../../../services/libraryQueryService.ts";
import { playlistTrackFavoriteIds } from "../../../services/subsonicLibraryService.ts";
import { logger, safeLogDiagnostic } from "../../../services/logger.ts";
import {
  isDownloadOwnerProcess,
  requestDownloadOwner,
} from "../../../services/downloadJobs/downloadOwnerClient.ts";
import {
  countSiblingFailedAlbumTracks,
  createManualMissingSearch,
  consumeManualMissingSelection,
  getManualMissingSelection,
  getManualDownloadSources,
} from "../../../services/manualMissingSearchService.ts";
import {
  buildCustomArtworkUrl,
  getCustomArtworkMap,
} from "../../../services/customArtworkService.ts";
import { releaseGroupCoverImageUrl } from "../../../services/releaseGroupCoverService.ts";
import {
  canLinkLibraryFile,
  runLinkLibraryFile,
  searchLibraryFiles,
} from "../../../services/downloadJobs/linkLibraryFile.ts";
import {
  importDiskFileToJob,
  importUploadedFileToJob,
  listDiskFiles,
  resolveManualUploadDir,
  searchDiskFiles,
  validateDiskFilePath,
} from "../../../services/downloadJobs/importDiskFile.ts";
import { AUDIO_EXTENSIONS } from "../../../services/libraryFileScanner.ts";
import { getDeezerPreviewLink } from "../../../services/apiClients/deezer.ts";
import { previewYoutubeUrlStream } from "../../../services/previewStream.ts";
import { streamLibraryAudioPath } from "../../../services/friendLibraries/peerClient.ts";
import { streamQuery } from "../../../services/subsonicTranscodeService.ts";
import { sendViaNode } from "../../shared/sendViaNode.ts";
import { asAppError } from "../../../../lib/errors.ts";
import { enqueueSystemTask } from "../../../services/jobs/systemTasks.ts";
import { validate } from "../../../middleware/validate.ts";
import { isErrorStatus } from "../../shared/errorStatus.ts";
import type { Context } from "hono";
import type { AppEnv, RequestUser } from "../../../middleware/requestUser.ts";
import type { DownloadJob } from "../../../services/downloadJobs/downloadTracker.ts";

const getAccessiblePlaylistIds = (user: RequestUser) => [
  ...(user.role === "admin" ? [LIBRARY_JOB_TYPE] : []),
  ...new Set(
    [
      ...flowPlaylistConfig.getFlowsForUser(user),
      ...flowPlaylistConfig
        .getStaticPlaylistsForUser(user)
        .filter((p) => flowPlaylistConfig.canUserManageStaticPlaylist(user, p)),
    ].map((playlist) => playlist.id),
  ),
];

const BLOCKED_JOB_REVIEW_TIMEOUT_MS = 16 * 60 * 1000;
const reviewBlockedJobLocally = { approveBlockedJob, denyBlockedJob };

const getActorId = (user: RequestUser | undefined) =>
  String(user?.id || user?.username || "").trim();

function getManualSearchMode(value: unknown): "missing" | "replacement" | "review" {
  if (value === "review") return "review";
  return String(value || "").trim() === "replacement" ? "replacement" : "missing";
}

type ManualSearchMode = ReturnType<typeof getManualSearchMode>;

async function isReplacementCandidate(job: DownloadJob) {
  return (
    job.status === "done" &&
    !job.upgradeForJobId &&
    isAurralOwnedPath(job.finalPath) &&
    !linksLibraryFileIntoFlow(job) &&
    !(await downloadTracker.isReplacementActive(job))
  );
}

async function canReplaceJob(user: RequestUser, job: DownloadJob, playlistId: unknown) {
  if (!(await isReplacementCandidate(job))) return false;
  const replacesLibraryFile =
    job.finalPath !== null &&
    hasPermission(user, "addAlbum") &&
    getLibraryMediaFile({ source: "aurral", path: job.finalPath })?.available === 1;
  return replacesLibraryFile || canChangeJobThroughPlaylist(user, job, playlistId);
}

function canPickReviewDownload(user: RequestUser, job: DownloadJob) {
  if (job.status !== "blocked") return false;
  if (job.upgradeForJobId && downloadTracker.getJob(job.upgradeForJobId)?.status !== "done") {
    return false;
  }
  return user.role === "admin" || canControlJob(user, job);
}

const MAX_MANUAL_UPLOAD_BYTES = 250 * 1024 * 1024;
const DEEZER_NUMERIC_ID = /^\d{1,20}$/u;

class UploadSizeLimitError extends Error {}

function readableFromRequestBody(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  let reading = false;
  let cancelled = false;
  const isCancelled = () => cancelled;
  return new Readable({
    read() {
      if (reading) return;
      reading = true;
      const pump = async () => {
        try {
          while (!isCancelled()) {
            const { done, value } = await reader.read();
            if (isCancelled()) return;
            if (done) {
              this.push(null);
              return;
            }
            if (value.byteLength === 0) continue;
            if (!this.push(value)) return;
          }
        } catch (error) {
          if (!isCancelled()) {
            this.destroy(error instanceof Error ? error : new Error(String(error)));
          }
        } finally {
          reading = false;
        }
      };
      void pump();
    },
    destroy(error, callback) {
      cancelled = true;
      void reader.cancel(error ?? undefined).catch(() => {});
      callback(error);
    },
  });
}

async function streamRequestBodyToFile(request: Request, targetPath: string, maxBytes: number) {
  const body = request.body;
  if (!body) return 0;
  const uploadDir = path.dirname(targetPath);
  await fsPromises.mkdir(uploadDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await fsPromises.chmod(uploadDir, 0o700).catch(() => {});
  let total = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.byteLength;
      if (total > maxBytes) {
        callback(new UploadSizeLimitError("File exceeds the 250 MB upload limit."));
        return;
      }
      callback(null, chunk);
    },
  });
  // Keep the staging directory private (0700) while letting the staged file
  // inherit normal process-umask permissions so publishing into the Library
  // remains readable by external media servers (Navidrome/Plex/Jellyfin).
  const writer = fs.createWriteStream(targetPath, { flags: "wx" });
  await pipeline(readableFromRequestBody(body), limiter, writer);
  return total;
}

async function getAccessibleLocalImportJob(
  user: RequestUser,
  jobId: string,
  { mode, playlistId }: { mode: ManualSearchMode; playlistId: unknown },
) {
  const job = downloadTracker.getJob(jobId);
  if (!job) return null;
  if (mode === "review") return canPickReviewDownload(user, job) ? job : null;
  if (mode === "replacement") return (await canReplaceJob(user, job, playlistId)) ? job : null;
  return canChangeJobThroughPlaylist(user, job, playlistId) ? job : null;
}

async function canStreamLibraryCandidate(
  user: RequestUser | undefined,
  job: DownloadJob,
  playlistId: unknown,
  mode: ManualSearchMode,
) {
  if (!user) return true;
  if (canAccessJob(user, job) || canPickReviewDownload(user, job)) return true;
  if (mode === "replacement" && (await canReplaceJob(user, job, playlistId))) return true;
  return canChangeJobThroughPlaylist(user, job, playlistId);
}

function resolveQualityTarget(job: DownloadJob, mode: ManualSearchMode) {
  if (mode === "replacement") return job;
  if (mode === "review" && job.upgradeForJobId) return downloadTracker.getJob(job.upgradeForJobId);
  return null;
}

function getManualSearchContext(
  user: RequestUser,
  job: DownloadJob,
  resolvedJob: DownloadJob,
  mode: ManualSearchMode,
) {
  const targetForQuality = resolveQualityTarget(job, mode);
  const currentQuality = targetForQuality
    ? getJobQuality(
        targetForQuality,
        getQualityProfile(),
        readOnlyFolderPaths(),
        path.resolve(resolveDownloadRoot()),
      ).qualityLabel || null
    : null;
  const durationMs = resolvedJob.durationMs;
  return {
    artistName: resolvedJob.artistName || null,
    trackName: resolvedJob.trackName || null,
    albumName: resolvedJob.albumName || null,
    durationMs: durationMs && durationMs > 0 ? durationMs : null,
    currentQuality,
    albumMissingCount: countSiblingFailedAlbumTracks(resolvedJob, mode),
    canLinkLibrary: canLinkLibraryFile(job, mode),
    canUpload: true,
    canImportDisk: user.role === "admin",
  };
}

async function getAccessibleManualSearchJob(
  user: RequestUser,
  jobId: string,
  { mode, playlistId }: { mode: ManualSearchMode; playlistId: unknown },
) {
  const job = downloadTracker.getJob(jobId);
  if (!job) return null;
  if (mode === "review") return canPickReviewDownload(user, job) ? job : null;
  if (mode === "replacement") return (await canReplaceJob(user, job, playlistId)) ? job : null;
  if (!canChangeJobThroughPlaylist(user, job, playlistId)) return null;
  if (!isMissingJobStatus(job.status) || job.upgradeForJobId) return null;
  return job.requestGroupId && job.status === "cancelled" ? null : job;
}

function toPublicJob(
  job: DownloadJob,
  profile: ReturnType<typeof getQualityProfile>,
  readOnlyRoots: string[],
  downloadRoot?: string,
) {
  const {
    stagingPath: _stagingPath,
    heldForReview: _heldForReview,
    finalPath,
    externalPath: _externalPath,
    cause: _cause,
    unwatched: _unwatched,
    ...publicJob
  } = decorateJobQuality(job, profile, readOnlyRoots, downloadRoot);
  const streamFormat = finalPath ? path.extname(finalPath).slice(1).toLowerCase() : "";
  return { ...publicJob, streamFormat: streamFormat || null };
}

function toPlaylistPublicJob(
  job: DownloadJob,
  profile: ReturnType<typeof getQualityProfile>,
  readOnlyRoots: string[],
  downloadRoot?: string,
  playlistOverride?: string,
) {
  const streamFormat = job.finalPath ? path.extname(job.finalPath).slice(1).toLowerCase() : "";
  const quality = job.upgradeForJobId
    ? null
    : getJobQuality(job, profile, readOnlyRoots, downloadRoot);
  return {
    id: job.id,
    artistName: job.artistName,
    trackName: job.trackName,
    albumName: job.albumName,
    reason: job.reason,
    artistMbid: job.artistMbid,
    albumMbid: job.albumMbid,
    releaseMbid: job.releaseMbid,
    trackMbid: job.trackMbid,
    releaseYear: job.releaseYear,
    durationMs: job.durationMs,
    trackNumber: job.trackNumber,
    discNumber: job.discNumber,
    albumTrackCount: job.albumTrackCount,
    albumTrackTitles: job.albumTrackTitles,
    playlistId: playlistOverride ?? job.playlistId,
    playlistType: playlistOverride ?? job.playlistType,
    requestGroupId: job.requestGroupId,
    requestKind: job.requestKind,
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    reusedLibraryFile: job.reusedLibraryFile,
    error: job.error,
    createdAt: job.createdAt,
    downloadSource: job.downloadSource,
    releaseTitle: job.releaseTitle,
    qualityTier: job.qualityTier,
    qualityFormat: job.qualityFormat,
    qualityBitrateKbps: job.qualityBitrateKbps,
    qualitySampleRate: job.qualitySampleRate,
    qualityBitDepth: job.qualityBitDepth,
    upgradeForJobId: job.upgradeForJobId,
    manualReplacementSearch: job.manualReplacementSearch,
    status: job.status,
    ...quality,
    streamFormat: streamFormat || null,
  };
}

function trackArtworkFor(jobs: DownloadJob[]) {
  const customArtwork = getCustomArtworkMap(
    "playlist-track",
    jobs.map((job) => job.id),
  );
  const libraryCovers = libraryAlbumCoverUrlsByPath(jobs.flatMap((job) => job.finalPath ?? []));
  return (job: DownloadJob, playlistId: string | null) => {
    const defaultArtworkUrl =
      (job.finalPath && libraryCovers.get(job.finalPath)) ||
      (job.albumMbid ? releaseGroupCoverImageUrl(job.albumMbid) : null);
    const custom = customArtwork.get(String(job.id));
    if (!custom) return { artworkUrl: defaultArtworkUrl };
    const customArtworkUrl = buildCustomArtworkUrl("playlist-track", job.id, custom, {
      playlistId,
    });
    return { artworkUrl: customArtworkUrl, customArtworkUrl, defaultArtworkUrl };
  };
}

const reviewBlockedJob = async <E extends AppEnv>(
  c: Context<E>,
  method: "approveBlockedJob" | "denyBlockedJob",
  jobId: string,
) => {
  try {
    const outcome = isDownloadOwnerProcess()
      ? await reviewBlockedJobLocally[method](jobId)
      : await requestDownloadOwner(method, [jobId], {
          timeoutMs: BLOCKED_JOB_REVIEW_TIMEOUT_MS,
        });
    if (outcome.status !== 200) {
      return c.json({ error: outcome.error }, isErrorStatus(outcome.status) ? outcome.status : 500);
    }
    invalidateRequestsCache();
    return c.json(
      { success: true, ...("path" in outcome && Boolean(outcome.path) && { path: outcome.path }) },
      200,
    );
  } catch (error) {
    return c.json(
      {
        error: method === "approveBlockedJob" ? "Import failed" : "Deny failed",
        message: asAppError(error)?.message,
      },
      500,
    );
  }
};

const getControllableJob = <E extends AppEnv>(c: Context<E>, user: RequestUser, jobId: string) => {
  const job = downloadTracker.getJob(jobId);
  if (!job) return { failure: c.json({ error: "Track not found" }, 404) };
  if (!canControlJob(user, job)) {
    return job.playlistType !== LIBRARY_JOB_TYPE && canAccessCollections(user)
      ? { failure: c.json({ error: "Track not found" }, 404) }
      : { failure: c.json({ error: "Forbidden" }, 403) };
  }
  return { job };
};

const queryValue = v.optional(v.union([v.string(), v.array(v.string())]));

const manualSearchQuery = v.object({
  mode: v.optional(v.string()),
  playlistId: v.optional(v.string()),
});

const containingQuery = v.object({
  artistName: v.string(),
  trackName: v.string(),
  albumName: v.optional(v.string()),
  artistMbid: v.optional(v.string()),
  albumMbid: v.optional(v.string()),
  trackMbid: v.optional(v.string()),
  releaseYear: v.optional(v.string()),
});

const wantedPageQuery = v.object({
  view: v.picklist(["missing", "upgrades"]),
  count: v.optional(v.literal("1")),
  q: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(200))),
  offset: v.optional(
    v.pipe(v.string(), v.toNumber(), v.integer(), v.minValue(0), v.maxValue(2147483647)),
  ),
});

function listWantedJobs(
  user: RequestUser | undefined,
  page?: v.InferOutput<typeof wantedPageQuery>,
) {
  const profile = getQualityProfile();
  const downloadRoot = path.resolve(resolveDownloadRoot());
  const readOnlyRoots = readOnlyFolderPaths();
  const q = page?.q?.toLowerCase();
  const candidates = filterJobsForUser(
    user,
    downloadTracker.getWantedCandidates(getPreferredQualityTiers(profile), {
      downloadRoot,
      view: page?.view,
    }),
  );
  const activeUpgradePaths = new Set(
    page?.view === "missing" || !candidates.length
      ? []
      : downloadTracker
          .getActiveUpgradeTargets()
          .flatMap((target) => (target.finalPath ? [target.finalPath] : [])),
  );
  const isUnmonitored = indexUnmonitoredJobs(candidates);
  candidates.sort(
    (a, b) =>
      b.createdAt - a.createdAt ||
      a.trackName.localeCompare(b.trackName) ||
      a.id.localeCompare(b.id),
  );
  const seen = new Set<string>();
  const ids = candidates
    .filter((job) => {
      if (isUnmonitored(job)) return false;
      if (job.status !== "done") return true;
      if (!job.finalPath || !isAurralOwnedPath(job.finalPath, readOnlyRoots, downloadRoot))
        return false;
      if (linksLibraryFileIntoFlow(job, { downloadRoot, readOnlyRoots })) return false;
      const file = path.resolve(job.finalPath);
      if (activeUpgradePaths.has(file) || seen.has(file)) return false;
      seen.add(file);
      return true;
    })
    .filter(
      (job) =>
        !q ||
        [job.trackName, job.artistName, job.albumName].some((value) =>
          value?.toLowerCase().includes(q),
        ),
    )
    .map((job) => job.id);
  const offset = page?.offset ?? 0;
  if (page?.count) return { items: [], total: ids.length };
  const selected = page ? ids.slice(offset, offset + 25) : ids;
  const jobs = downloadTracker.getJobs(selected);
  const wantedJobs = selected.flatMap((id) => {
    const job = jobs.get(id);
    return job ? [{ job, publicJob: toPublicJob(job, profile, readOnlyRoots, downloadRoot) }] : [];
  });
  const trackArtwork = trackArtworkFor(wantedJobs.map(({ job }) => job));
  const items = wantedJobs.map(({ job, publicJob }) => {
    const {
      albumTrackTitles: _albumTrackTitles,
      artistAliases: _artistAliases,
      quickSearchedSources: _quickSearchedSources,
      ...wantedJob
    } = publicJob;
    return {
      ...wantedJob,
      monitored: true,
      upgradeQueued: false,
      ...trackArtwork(job, job.playlistType || job.playlistId),
    };
  });
  return { items, total: ids.length };
}

function parsePositiveLimit(raw: string | string[] | undefined): number | null {
  const text = String(raw ?? "").trim();
  const parsed = Number(text);
  return text && Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
}

function buildPinnedTrackMap(
  staticPlaylist: ReturnType<typeof flowPlaylistConfig.getStaticPlaylist>,
) {
  const map = new Map<string, NonNullable<typeof staticPlaylist>["tracks"][number]>();
  if (!staticPlaylist) return map;
  for (const track of staticPlaylist.tracks) {
    if (track.canonicalJobId && track.libraryTrackId) map.set(track.canonicalJobId, track);
  }
  return map;
}

function refreshPinnedLibraryPaths(
  accessibleJobs: DownloadJob[],
  staticPlaylist: ReturnType<typeof flowPlaylistConfig.getStaticPlaylist>,
  libraryTags: ReturnType<typeof libraryTagsByPath>,
) {
  const trackByJobId = buildPinnedTrackMap(staticPlaylist);
  if (!trackByJobId.size) return accessibleJobs;
  const staleLinkedTracks = accessibleJobs.flatMap((job) => {
    if (job.finalPath && libraryTags.has(job.finalPath)) return [];
    const linked = trackByJobId.get(job.id);
    return linked ? [linked] : [];
  });
  if (!staleLinkedTracks.length) return accessibleJobs;
  const livePathsByTrack = pinnedLibraryPaths(staleLinkedTracks);
  const refreshedPaths: string[] = [];
  const nextJobs = accessibleJobs.map((job) => {
    if (job.finalPath && libraryTags.has(job.finalPath)) return job;
    const linked = trackByJobId.get(job.id);
    const livePath = linked ? pickPinnedLibraryPath(livePathsByTrack, linked) : null;
    if (!livePath || livePath === job.finalPath) return job;
    refreshedPaths.push(livePath);
    return { ...job, finalPath: livePath };
  });
  for (const [filePath, tag] of libraryTagsByPath(refreshedPaths)) {
    libraryTags.set(filePath, tag);
  }
  return nextJobs;
}

function findOwnedUntaggedIndices(
  accessibleJobs: DownloadJob[],
  libraryTags: ReturnType<typeof libraryTagsByPath>,
) {
  const untaggedIndices: number[] = [];
  const untaggedJobs: DownloadJob[] = [];
  accessibleJobs.forEach((job, index) => {
    if (!job.finalPath || !libraryTags.has(job.finalPath)) {
      untaggedIndices.push(index);
      untaggedJobs.push(job);
    }
  });
  const ownedByIndex = new Set<number>();
  if (!untaggedJobs.length) return ownedByIndex;
  // A flow's temporary file under _flows does not count as an owned Library copy,
  // so its row can still offer Add to library while Show in Library is on.
  const untaggedOwnership = getLibraryTrackOwnershipBatch(untaggedJobs, {
    excludeSources: ["flow"],
  });
  untaggedOwnership.forEach((owned, idx) => {
    const index = untaggedIndices[idx];
    if (owned && index !== undefined) ownedByIndex.add(index);
  });
  return ownedByIndex;
}

function listJobsByStatus(status: string | undefined) {
  if (!status) return downloadTracker.getAll();
  return v.is(jobStatusSchema, status) ? downloadTracker.getByStatus(status) : [];
}

async function enqueueManualSelection(
  jobId: string,
  selection: ReturnType<typeof getManualMissingSelection>,
) {
  if (selection.mode === "review") {
    const { blockedAt } = selection;
    if (blockedAt == null) return false;
    return isDownloadOwnerProcess()
      ? downloadTracker.enqueueManualReviewSelection(jobId, selection, blockedAt)
      : requestDownloadOwner("enqueueManualReviewSelection", [jobId, selection, blockedAt], {
          timeoutMs: 30_000,
        });
  }
  const replacement = selection.mode === "replacement";
  if (isDownloadOwnerProcess()) {
    return replacement
      ? downloadTracker.enqueueManualReplacementSelection(jobId, selection)
      : downloadTracker.enqueueManualSelection(jobId, selection);
  }
  return await requestDownloadOwner(
    replacement ? "enqueueManualReplacementSelection" : "enqueueManualMissingSelection",
    [jobId, selection],
    { timeoutMs: 30_000 },
  );
}

export default new Hono<AppEnv>()
  .basePath("/playlists")
  .get("/status", requireCollectionAccess, (c) => {
    return c.json(getPlaylistStatusSnapshot({ user: c.var.user }), 200);
  })
  .get("/wanted", requireCollectionAccess, (c) => {
    return c.json(listWantedJobs(c.var.user).items, 200);
  })
  .get("/wanted/page", requireCollectionAccess, validate("query", wantedPageQuery), (c) =>
    c.json(listWantedJobs(c.var.user, c.req.valid("query")), 200),
  )
  .get("/containing", requireCollectionAccess, validate("query", containingQuery), (c) =>
    c.json({ playlists: getPlaylistsContainingTrack(c.var.user, c.req.valid("query")) }, 200),
  )
  .get(
    "/jobs/:playlistId",
    requireCollectionAccess,
    validate("query", v.object({ limit: queryValue })),
    async (c) => {
      const playlistId = c.req.param("playlistId");
      const user = c.var.user;
      const flow = flowPlaylistConfig.getFlow(playlistId);
      const staticPlaylist = flow
        ? null
        : flowPlaylistConfig.getStaticPlaylistForUser(user, playlistId);
      if (flow ? !flowPlaylistConfig.canUserAccessFlow(user, flow) : !staticPlaylist) {
        return c.json({ error: "Playlist not found" }, 404);
      }
      const limit = parsePositiveLimit(c.req.valid("query").limit);
      const paired = staticPlaylist
        ? pairJobsWithPlaylistTracks(
            staticPlaylistJobs(staticPlaylist),
            staticPlaylist.tracks,
          ).slice(0, limit ?? undefined)
        : null;
      const jobs = paired
        ? paired.map(({ job }) => job)
        : downloadTracker.getByPlaylistType(playlistId, limit);
      const profile = getQualityProfile();
      const readOnlyRoots = readOnlyFolderPaths();
      const downloadRoot = path.resolve(resolveDownloadRoot());
      const libraryTags = libraryTagsByPath(jobs.map((job) => job.finalPath));
      const accessibleJobs = refreshPinnedLibraryPaths(jobs, staticPlaylist, libraryTags);
      const ownedByIndex = findOwnedUntaggedIndices(accessibleJobs, libraryTags);
      const favoriteIds = playlistTrackFavoriteIds(playlistId, accessibleJobs);
      const trackArtwork = trackArtworkFor(accessibleJobs);
      const addedBy = staticPlaylist?.memberUserIds ? trackAdders(staticPlaylist) : null;
      const addedAt = paired?.map(
        ({ trackIndex }) => staticPlaylist?.tracks[trackIndex]?.addedAt ?? null,
      );
      const playlistOverride = staticPlaylist ? playlistId : undefined;
      return c.json(
        accessibleJobs.map((job, index) => {
          const currentTags = job.finalPath ? libraryTags.get(job.finalPath) : undefined;
          const publicJob = toPlaylistPublicJob(
            job,
            profile,
            readOnlyRoots,
            downloadRoot,
            playlistOverride,
          );
          return {
            ...publicJob,
            ...currentTags,
            ...(currentTags &&
              currentTags.artistMbid === undefined &&
              isVariousArtistsCredit(null, publicJob.artistMbid) && { artistMbid: null }),
            libraryOwned: Boolean(currentTags) || ownedByIndex.has(index),
            favoriteId: favoriteIds[index],
            ...(addedBy && { addedBy: addedBy.get(job.id) ?? null }),
            ...(addedAt && { addedAt: addedAt[index] ?? null }),
            ...trackArtwork(job, playlistId),
          };
        }),
        200,
      );
    },
  )
  .get(
    "/jobs",
    requireCollectionAccess,
    noCache,
    validate("query", v.object({ status: queryValue })),
    (c) => {
      const { status } = c.req.valid("query");
      if (status !== undefined && typeof status !== "string") {
        return c.json({ error: "status must be a single value" }, 400);
      }
      const jobs = filterJobsForUser(c.var.user, listJobsByStatus(status));
      const profile = getQualityProfile();
      const readOnlyRoots = readOnlyFolderPaths();
      const downloadRoot = path.resolve(resolveDownloadRoot());
      const isUnmonitored = indexUnmonitoredJobs(jobs);
      const trackArtwork = trackArtworkFor(jobs);
      return c.json(
        jobs.map((job) => ({
          ...toPublicJob(job, profile, readOnlyRoots, downloadRoot),
          monitored: !isUnmonitored(job),
          ...trackArtwork(job, job.playlistType || job.playlistId),
        })),
        200,
      );
    },
  )
  .get("/jobs/:jobId/files", requireCollectionAccess, requireAdmin, noCache, (c) => {
    const job = downloadTracker.getJob(c.req.param("jobId"));
    if (!job) return c.json({ error: "Track not found" }, 404);
    return c.json({ paths: job.finalPath ? [job.finalPath] : [] }, 200);
  })
  .get(
    "/jobs/:jobId/manual-search/sources",
    requireDownload,
    noCache,
    validate("query", manualSearchQuery),
    async (c) => {
      const query = c.req.valid("query");
      const mode = getManualSearchMode(query.mode);
      const job = await getAccessibleManualSearchJob(c.var.user, c.req.param("jobId"), {
        mode,
        playlistId: query.playlistId,
      });
      if (!job) return c.json({ error: "Track is not available for manual search" }, 404);
      const resolvedJob = (await withCompilationCredit(job.id)) ?? job;
      return c.json(
        {
          sources: getManualDownloadSources(resolvedJob, mode),
          context: getManualSearchContext(c.var.user, job, resolvedJob, mode),
        },
        200,
      );
    },
  )
  .get(
    "/jobs/:jobId/manual-search/preview",
    noCache,
    requireStreamAuth,
    validate("query", v.object({ sessionId: v.string(), resultId: v.string() })),
    async (c) => {
      const jobId = c.req.param("jobId");
      const { sessionId, resultId } = c.req.valid("query");
      let selection;
      try {
        selection = getManualMissingSelection({
          sessionId,
          resultId,
          jobId,
          actorId: getActorId(c.get("user")),
        });
      } catch {
        return c.json({ error: "Manual search preview is no longer available" }, 404);
      }
      if (selection.source === "ytdlp") {
        const raw = selection.candidate.raw;
        const videoUrl = "url" in raw ? String(raw.url ?? "").trim() : "";
        const stream = await previewYoutubeUrlStream(videoUrl, c.req.raw).catch(() => null);
        return stream || c.body(null, 404);
      }
      if (selection.source === "deemix") {
        const trackId = String(selection.candidate.raw.id).trim();
        if (!DEEZER_NUMERIC_ID.test(trackId)) return c.json({ error: "Preview not found" }, 404);
        const link = await getDeezerPreviewLink(trackId).catch(() => null);
        return link ? c.redirect(link, 302) : c.json({ error: "Preview not found" }, 404);
      }
      return c.json({ error: "Preview is not available for this source" }, 404);
    },
  )
  .post(
    "/jobs/:jobId/manual-search",
    requireDownload,
    validate(
      "json",
      v.object({
        sourceId: v.string(),
        mode: v.optional(v.string()),
        playlistId: v.nullish(v.string()),
        input: v.optional(v.pipe(v.string(), v.maxLength(2000))),
      }),
    ),
    async (c) => {
      const body = c.req.valid("json");
      const mode = getManualSearchMode(body.mode);
      const job = await getAccessibleManualSearchJob(c.var.user, c.req.param("jobId"), {
        mode,
        playlistId: body.playlistId,
      });
      if (!job) return c.json({ error: "Track is not available for manual search" }, 404);
      try {
        const result = await createManualMissingSearch({
          job,
          sourceId: body.sourceId,
          actorId: getActorId(c.var.user),
          mode,
          playlistId: body.playlistId,
          input: body.input,
        });
        return c.json(result, 200);
      } catch (error) {
        logger.warn("manual-search", "Manual track search failed", {
          jobId: job.id,
          sourceId: body.sourceId,
          reason: safeLogDiagnostic(error),
        });
        return c.json(
          {
            error: "Manual search failed",
            message:
              safeLogDiagnostic(error) || "The selected download client could not be searched",
          },
          502,
        );
      }
    },
  )
  .post(
    "/jobs/:jobId/manual-search/select",
    requireDownload,
    validate("json", v.object({ sessionId: v.string(), resultId: v.string() })),
    async (c) => {
      const jobId = c.req.param("jobId");
      const { sessionId, resultId } = c.req.valid("json");
      try {
        const selection = getManualMissingSelection({
          sessionId,
          resultId,
          jobId,
          actorId: getActorId(c.var.user),
        });
        const job = await getAccessibleManualSearchJob(c.var.user, jobId, {
          mode: selection.mode,
          playlistId: selection.playlistId,
        });
        if (!job) {
          return c.json({ error: "Track is no longer available for manual search" }, 409);
        }
        const queued = await enqueueManualSelection(job.id, selection);
        if (!queued) {
          return c.json({ error: "Track is no longer available for manual search" }, 409);
        }
        consumeManualMissingSelection(sessionId);
        invalidateRequestsCache();
        return c.json({ success: true, jobId: job.id }, 200);
      } catch (error) {
        return c.json(
          {
            error: "Could not queue selected result",
            message: safeLogDiagnostic(error) || "The selected result could not be queued",
          },
          409,
        );
      }
    },
  )
  .get(
    "/jobs/:jobId/library-files",
    requireAuth,
    noCache,
    validate(
      "query",
      v.object({
        q: v.optional(v.string()),
        playlistId: v.optional(v.string()),
        mode: v.optional(v.string()),
      }),
    ),
    async (c) => {
      if (!canAccessCollections(c.var.user) && !hasPermission(c.var.user, "addAlbum")) {
        return c.json({ error: "Forbidden", message: "Permission required: addAlbum" }, 403);
      }
      const { q = "", playlistId, mode: rawMode } = c.req.valid("query");
      const mode = getManualSearchMode(rawMode);
      const job = await getAccessibleLocalImportJob(c.var.user, c.req.param("jobId"), {
        mode,
        playlistId,
      });
      if (!job) return c.json({ error: "Track not found" }, 404);
      if (!canLinkLibraryFile(job, mode)) {
        return c.json({ error: "Track cannot be linked to a Library file right now" }, 409);
      }
      return c.json({ files: searchLibraryFiles(q) }, 200);
    },
  )
  .get(
    "/jobs/:jobId/library-files/:fileId/stream",
    noCache,
    requireStreamAuth,
    validate(
      "query",
      v.object({
        ...streamQuery.entries,
        playlistId: v.optional(v.string()),
        mode: v.optional(v.string()),
      }),
    ),
    async (c) => {
      const fileId = Number(c.req.param("fileId"));
      if (!Number.isSafeInteger(fileId) || fileId <= 0) {
        return c.json({ error: "Library file not found" }, 404);
      }
      const { playlistId, mode: rawMode, ...streamOptions } = c.req.valid("query");
      const mode = getManualSearchMode(rawMode);
      const job = downloadTracker.getJob(c.req.param("jobId"));
      if (!job || !(await canStreamLibraryCandidate(c.get("user"), job, playlistId, mode))) {
        return c.json({ error: "Track not found" }, 404);
      }
      const file = db
        .prepare<[number], { path: string }>(
          `SELECT path FROM library_media_files WHERE id = ? AND available = 1 AND source != 'friend'`,
        )
        .get(fileId);
      if (!file?.path) return c.json({ error: "Library file not found" }, 404);
      const sent = await sendViaNode(c, streamLibraryAudioPath, file.path, streamOptions);
      return sent || c.json({ error: "Library file not found" }, 404);
    },
  )
  .post(
    "/jobs/:jobId/link-file",
    requireDownload,
    validate(
      "json",
      v.object({
        fileId: v.pipe(v.number(), v.integer()),
        playlistId: v.optional(v.string()),
        mode: v.optional(v.string()),
      }),
    ),
    async (c) => {
      const { fileId, playlistId, mode: rawMode } = c.req.valid("json");
      const mode = getManualSearchMode(rawMode);
      const job = await getAccessibleLocalImportJob(c.var.user, c.req.param("jobId"), {
        mode,
        playlistId,
      });
      if (!job) return c.json({ error: "Track not found" }, 404);
      if (!canLinkLibraryFile(job, mode)) {
        return c.json({ error: "Track cannot be linked to a Library file right now" }, 409);
      }
      try {
        const result = isDownloadOwnerProcess()
          ? await runLinkLibraryFile(job.id, fileId, mode)
          : await requestDownloadOwner("linkLibraryFileToJob", [job.id, fileId, mode], {
              timeoutMs: 60_000,
            });
        if (!result.ok) return c.json({ error: result.error }, result.status);
        invalidateFlowPlaylistConfigCache();
        invalidateRequestsCache();
        return c.json({ success: true, jobId: job.id, status: result.status }, 200);
      } catch (error) {
        logger.warn("downloads", "Could not link a Library file to a track", {
          jobId: job.id,
          reason: safeLogDiagnostic(error),
        });
        return c.json(
          { error: "Could not link the file", message: safeLogDiagnostic(error) || undefined },
          500,
        );
      }
    },
  )
  .get(
    "/jobs/:jobId/disk-files",
    requireCollectionAccess,
    requireAdmin,
    noCache,
    validate("query", v.object({ path: v.optional(v.string()) })),
    async (c) => {
      try {
        return c.json(await listDiskFiles(c.req.valid("query").path), 200);
      } catch (error) {
        return c.json(
          { error: asAppError(error)?.message || "Could not browse that folder." },
          400,
        );
      }
    },
  )
  .get(
    "/jobs/:jobId/disk-files/search",
    requireCollectionAccess,
    requireAdmin,
    noCache,
    validate("query", v.object({ q: v.string(), path: v.optional(v.string()) })),
    async (c) => {
      const { q, path: folder } = c.req.valid("query");
      try {
        return c.json(await searchDiskFiles(folder, q, c.req.raw.signal), 200);
      } catch (error) {
        return c.json(
          { error: asAppError(error)?.message || "Could not search that folder." },
          400,
        );
      }
    },
  )
  .get(
    "/jobs/:jobId/disk-files/validate",
    requireCollectionAccess,
    requireAdmin,
    noCache,
    validate("query", v.object({ path: v.string() })),
    async (c) => {
      const result = await validateDiskFilePath(c.req.valid("query").path);
      return result.ok
        ? c.json({ valid: true }, 200)
        : c.json({ error: result.error }, result.status);
    },
  )
  .post(
    "/jobs/:jobId/import-file",
    requireCollectionAccess,
    requireAdmin,
    validate(
      "json",
      v.object({
        path: v.string(),
        playlistId: v.optional(v.string()),
        mode: v.optional(v.string()),
      }),
    ),
    async (c) => {
      const { path: filePath, playlistId, mode: rawMode } = c.req.valid("json");
      const mode = getManualSearchMode(rawMode);
      const job = await getAccessibleLocalImportJob(c.var.user, c.req.param("jobId"), {
        mode,
        playlistId,
      });
      if (!job) return c.json({ error: "Track not found" }, 404);
      const importOptions = { mode, blockedAt: job.completedAt };
      try {
        const result = isDownloadOwnerProcess()
          ? await importDiskFileToJob(job.id, filePath, importOptions)
          : await requestDownloadOwner("importDiskFileToJob", [job.id, filePath, importOptions], {
              timeoutMs: 10 * 60 * 1000,
            });
        if (!result.ok) return c.json({ error: result.error }, result.status);
        invalidateRequestsCache();
        return c.json({ success: true, jobId: job.id }, 200);
      } catch (error) {
        logger.warn("downloads", "Could not import a file from disk for a track", {
          jobId: job.id,
          mode,
          reason: safeLogDiagnostic(error),
        });
        return c.json(
          { error: "Could not import the file", message: safeLogDiagnostic(error) || undefined },
          500,
        );
      }
    },
  )
  .post(
    "/jobs/:jobId/upload-file",
    requireDownload,
    validate(
      "query",
      v.object({
        filename: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(500)),
        mode: v.optional(v.string()),
        playlistId: v.optional(v.string()),
      }),
    ),
    async (c) => {
      const { filename, mode: rawMode, playlistId } = c.req.valid("query");
      const mode = getManualSearchMode(rawMode);
      const job = await getAccessibleLocalImportJob(c.var.user, c.req.param("jobId"), {
        mode,
        playlistId,
      });
      if (!job) return c.json({ error: "Track not found" }, 404);
      const ext = path.extname(filename).toLowerCase();
      if (!AUDIO_EXTENSIONS.has(ext)) {
        return c.json({ error: "Choose an audio file." }, 400);
      }
      const contentLength = Number(c.req.header("content-length") || 0);
      if (Number.isFinite(contentLength) && contentLength > MAX_MANUAL_UPLOAD_BYTES) {
        return c.json({ error: "File exceeds the 250 MB upload limit." }, 413);
      }
      const tempPath = path.join(resolveManualUploadDir(), `${randomUUID()}${ext}`);
      try {
        const bytes = await streamRequestBodyToFile(c.req.raw, tempPath, MAX_MANUAL_UPLOAD_BYTES);
        if (bytes === 0) return c.json({ error: "Choose a non-empty audio file." }, 400);
        const importOptions = { mode, blockedAt: job.completedAt };
        const result = isDownloadOwnerProcess()
          ? await importUploadedFileToJob(job.id, tempPath, importOptions)
          : await requestDownloadOwner(
              "importUploadedFileToJob",
              [job.id, tempPath, importOptions],
              { timeoutMs: 10 * 60 * 1000 },
            );
        if (!result.ok) return c.json({ error: result.error }, result.status);
        invalidateRequestsCache();
        return c.json({ success: true, jobId: job.id }, 200);
      } catch (error) {
        if (error instanceof UploadSizeLimitError) {
          return c.json({ error: error.message }, 413);
        }
        logger.warn("downloads", "Could not import an uploaded file for a track", {
          jobId: job.id,
          mode,
          reason: safeLogDiagnostic(error),
        });
        return c.json(
          { error: "Could not upload the file", message: safeLogDiagnostic(error) || undefined },
          500,
        );
      } finally {
        await fsPromises.rm(tempPath, { force: true }).catch(() => {});
      }
    },
  )
  .post("/research-missing", requireCollectionAccess, requireDownload, async (c) => {
    try {
      const result = await playlistOperationQueue.enqueuePayload(
        {
          kind: "research-missing",
          playlistIds: getAccessiblePlaylistIds(c.var.user),
        },
        { dedupeKey: `research-missing:${getActorId(c.var.user)}` },
      );
      return c.json({ success: true, queued: true, operationId: result.operationId }, 202);
    } catch (error) {
      return c.json(
        { error: "Failed to re-search missing tracks", message: asAppError(error)?.message },
        500,
      );
    }
  })
  .post("/quality-upgrades", requireCollectionAccess, requireDownload, async (c) => {
    const operationId = enqueueSystemTask(
      {
        kind: "quality-upgrade-check",
        force: true,
        playlistIds: getAccessiblePlaylistIds(c.var.user),
        limit: null,
      },
      { dedupeKey: `quality-upgrades:${getActorId(c.var.user)}` },
    );
    return c.json({ success: true, operationId }, 202);
  })
  .post(
    "/quality-upgrades/:playlistId/:jobId",
    requireCollectionAccess,
    requireDownload,
    async (c) => {
      const playlistId = c.req.param("playlistId");
      const jobId = c.req.param("jobId");
      if (!canAccessJobType(c.var.user, playlistId)) {
        return c.json({ error: "Playlist not found" }, 404);
      }
      const job = downloadTracker.getJob(jobId);
      if (!job || job.playlistType !== playlistId) {
        return c.json({ error: "Track not found" }, 404);
      }
      if (!canControlJob(c.var.user, job)) return c.json({ error: "Forbidden" }, 403);
      const result = isDownloadOwnerProcess()
        ? await queueQualityUpgrade(job)
        : await requestDownloadOwner("queueQualityUpgradeForJob", [job.id], {
            timeoutMs: 10 * 60 * 1000,
          });
      if (result === "already-queued") {
        return c.json({ success: true, queued: 0, alreadyQueued: true, jobId }, 200);
      }
      if (result === "unmonitored") {
        return c.json(
          { error: "Watch this track before requesting an upgrade.", code: "unmonitored_track" },
          409,
        );
      }
      if (result !== "queued") {
        return c.json({ error: "Track is not eligible for an upgrade" }, 409);
      }
      invalidateRequestsCache();
      return c.json({ success: true, queued: 1, jobId }, 200);
    },
  )
  .post("/jobs/:jobId/approve", requireDownload, (c) => {
    const jobId = c.req.param("jobId");
    if (c.var.user.role !== "admin") {
      const access = getControllableJob(c, c.var.user, jobId);
      if (access.failure) return access.failure;
    }
    return reviewBlockedJob(c, "approveBlockedJob", jobId);
  })
  .post("/jobs/:jobId/deny", requireDownload, (c) => {
    const jobId = c.req.param("jobId");
    if (c.var.user.role !== "admin") {
      const access = getControllableJob(c, c.var.user, jobId);
      if (access.failure) return access.failure;
    }
    return reviewBlockedJob(c, "denyBlockedJob", jobId);
  })
  .post(
    "/jobs/cancel",
    requireAuth,
    validate("query", v.object({ cause: v.optional(v.string()) })),
    async (c) => {
      const user = c.var.user;
      const { cause } = c.req.valid("query");
      const jobIds = downloadTracker
        .getByStatus(...ACTIVE_JOB_STATUSES)
        .filter(
          (job) =>
            canControlJob(user, job) && (!cause || activityCauseKey(downloadCause(job)) === cause),
        )
        .map((job) => job.id);
      try {
        const result = isDownloadOwnerProcess()
          ? await cancelTrackDownloads(jobIds)
          : await requestDownloadOwner("cancelTrackDownloads", [jobIds], {
              timeoutMs: 2 * 60 * 1000,
            });
        invalidateRequestsCache();
        return c.json(result, 200);
      } catch (error) {
        return c.json(
          { error: "Failed to cancel downloads", message: asAppError(error)?.message },
          500,
        );
      }
    },
  )
  .post(
    "/jobs/retry",
    requireAuth,
    requireDownload,
    validate("query", v.object({ status: v.picklist(RETRY_ALL_STATUSES) })),
    async (c) => {
      const user = c.var.user;
      const { status } = c.req.valid("query");
      const jobIds = downloadTracker
        .getByStatus(status)
        .filter((job) => canControlJob(user, job))
        .map((job) => job.id);
      try {
        const result = isDownloadOwnerProcess()
          ? await retryTrackDownloads(jobIds)
          : await requestDownloadOwner("retryTrackDownloads", [jobIds], {
              timeoutMs: 2 * 60 * 1000,
            });
        invalidateRequestsCache();
        return c.json(result, 200);
      } catch (error) {
        return c.json(
          { error: "Failed to retry downloads", message: asAppError(error)?.message },
          500,
        );
      }
    },
  )
  .post("/jobs/:jobId/cancel", requireAuth, async (c) => {
    const access = getControllableJob(c, c.var.user, c.req.param("jobId"));
    if (access.failure) return access.failure;
    const { job } = access;
    try {
      const result = isDownloadOwnerProcess()
        ? await cancelTrackDownload(job.id)
        : await requestDownloadOwner("cancelTrackDownload", [job.id]);
      if (result.statusCode !== undefined) {
        const { statusCode, ...body } = result;
        return c.json(body, isErrorStatus(statusCode) ? statusCode : 500);
      }
      invalidateRequestsCache();
      return c.json(result, 200);
    } catch (error) {
      return c.json(
        { error: "Failed to cancel track download", message: asAppError(error)?.message },
        500,
      );
    }
  })
  .post(
    "/jobs/:jobId/stop-watching",
    requireAuth,
    requirePermission("changeMonitoring"),
    async (c) => {
      const access = getControllableJob(c, c.var.user, c.req.param("jobId"));
      if (access.failure) return access.failure;
      try {
        const failure = await stopWatchingMissingTrack(access.job);
        if (failure) {
          const { statusCode, error } = failure;
          return c.json({ error }, isErrorStatus(statusCode) ? statusCode : 500);
        }
        invalidateRequestsCache();
        return c.json({ success: true }, 200);
      } catch (error) {
        return c.json(
          { error: "Failed to stop watching the track", message: asAppError(error)?.message },
          500,
        );
      }
    },
  )
  .post("/jobs/:jobId/retry", requireAuth, requireDownload, async (c) => {
    const access = getControllableJob(c, c.var.user, c.req.param("jobId"));
    if (access.failure) return access.failure;
    const { job } = access;
    if (!RETRYABLE_JOB_STATUSES.has(job.status)) {
      return c.json({ error: "Track download cannot be retried", status: job.status }, 409);
    }
    try {
      const result = isDownloadOwnerProcess()
        ? await retryTrackDownload(job.id)
        : await requestDownloadOwner("retryTrackDownload", [job.id]);
      if (result.statusCode !== undefined) {
        const { statusCode, ...body } = result;
        return c.json(body, isErrorStatus(statusCode) ? statusCode : 500);
      }
      invalidateRequestsCache();
      return c.json(result, 200);
    } catch (error) {
      return c.json(
        { error: "Failed to retry track download", message: asAppError(error)?.message },
        500,
      );
    }
  });
