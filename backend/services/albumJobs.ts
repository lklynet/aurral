import {
  downloadTracker,
  isFailedTrackRequest,
  type DownloadJob,
  type JobFields,
} from "./downloadJobs/downloadTracker.ts";
import {
  cancelDownloadJobs,
  restoreDownloadJobCancellations,
  setActiveDownloadAttemptId,
} from "./downloadJobs/downloadCancellation.ts";
import { cancelDownloadWorkForJobs } from "./downloadJobs/downloadCancellationService.ts";
import { withPlaylistMutationLock } from "./downloadJobs/downloadLocks.ts";
import { logger } from "./logger.ts";
import type { LibraryTrack } from "./libraryQueryService.ts";
import type { JsonObject } from "./jobs/queue.ts";
import { asAppError } from "../../lib/errors.ts";
import { downloadPipelineQueue } from "./jobs/queues.ts";
import { db } from "../config/db-sqlite.ts";
import { replaceAlbumDownloadLeaderInTransaction } from "./downloadJobs/downloadOwnership.ts";
import type { RequestUser } from "../middleware/requestUser.ts";
import { canControlJob } from "./downloadJobs/jobAccess.ts";
import { dbOps } from "../db/helpers/index.ts";
import {
  recordTrackJobCancelled,
  recordTrackJobSearching,
  stableId,
  requesterFromMetadata,
} from "./aurralHistoryService.ts";
import { clearAutomaticRejections } from "./downloadJobs/rejectedSources.ts";
import { discardReviewFile } from "./downloadJobs/reviewFiles.ts";

export const ACTIVE_JOB_STATUSES = new Set<DownloadJob["status"]>([
  "pending",
  "downloading",
  "cancel_requested",
]);
export const RETRYABLE_JOB_STATUSES = new Set<DownloadJob["status"]>([
  ...ACTIVE_JOB_STATUSES,
  "failed",
  "cancelled",
]);

type AlbumMbids = (string | null | undefined)[];
type AlbumTrackRef = Pick<LibraryTrack, "mbid" | "title">;

const payloadGroupJobIds = (payload: JsonObject | null) => {
  const ids = payload?.albumGroupJobIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
};

const normalizeKey = (value: unknown) =>
  String(value || "")
    .trim()
    .toLowerCase();

export const isAlbumJob = (job: JobFields<"playlistType">) => job.playlistType === "library";

// An album's jobs carry its release group or, from older versions, the
// release ID that a scan stored as the album's mbid.
const albumKeys = (albumMbids: AlbumMbids) =>
  new Set([albumMbids].flat().map(normalizeKey).filter(Boolean));

export function indexAlbumJobs(albumMbids: AlbumMbids) {
  const requested = albumKeys(albumMbids);
  const jobsByAlbum = new Map<string, DownloadJob[]>();
  const position = new Map<DownloadJob, number>();
  if (requested.size > 0) {
    for (const job of downloadTracker.getByAlbumMbids(requested)) {
      if (!isAlbumJob(job)) continue;
      const albumKey = normalizeKey(job.albumMbid);
      const jobs = jobsByAlbum.get(albumKey) || [];
      jobs.push(job);
      jobsByAlbum.set(albumKey, jobs);
      position.set(job, position.size);
    }
  }
  return (mbids: AlbumMbids) =>
    [...albumKeys(mbids)]
      .flatMap((key) => jobsByAlbum.get(key) || [])
      .sort((left, right) => (position.get(left) ?? 0) - (position.get(right) ?? 0));
}

export function findAlbumJobs(albumMbids: AlbumMbids) {
  return indexAlbumJobs(albumMbids)(albumMbids);
}

export function jobMatchesTrack(job: JobFields<"trackMbid" | "trackName">, track: AlbumTrackRef) {
  if (job.trackMbid && track.mbid) {
    return normalizeKey(job.trackMbid) === normalizeKey(track.mbid);
  }
  if (job.trackMbid) return false;
  return normalizeKey(job.trackName) === normalizeKey(track.title);
}

type AlbumStatus =
  | "complete"
  | "downloading"
  | "queued"
  | "blocked"
  | "cancelled"
  | "failed"
  | "partial"
  | "unreleased"
  | "missing";

type AlbumRecovery = {
  code: "review_required" | "download_source_missing" | "source_failed";
  message: string;
  action: string;
};

type AlbumCounts = Record<DownloadJob["status"] | "total" | "available" | "missing", number>;

function selectMissingOrFailedStatus(
  counts: AlbumCounts,
  {
    sourceConfigured,
    sourceMessage,
    failedError,
    unavailable,
  }: {
    sourceConfigured: boolean;
    sourceMessage: string | null;
    failedError: string | null;
    unavailable: number;
  },
): { status: AlbumStatus; recovery?: AlbumRecovery | null } {
  if (!sourceConfigured && unavailable > 0) {
    return {
      status: "blocked",
      recovery: {
        code: "download_source_missing",
        message: sourceMessage || "No download source is configured.",
        action: "configure-download-source",
      },
    };
  }
  const sourceFailed: AlbumRecovery | null =
    counts.failed > 0
      ? {
          code: "source_failed",
          message: failedError || "No download source could provide the missing tracks.",
          action: "retry-album",
        }
      : null;
  if (counts.failed > 0 && counts.available === 0) {
    return { status: "failed", recovery: sourceFailed };
  }
  if (counts.available > 0) return { status: "partial", recovery: sourceFailed };
  return { status: "missing" };
}

function selectStatus(
  counts: AlbumCounts,
  {
    sourceConfigured,
    sourceMessage,
    failedError,
    unreleased,
  }: {
    sourceConfigured: boolean;
    sourceMessage: string | null;
    failedError: string | null;
    unreleased: boolean;
  },
): { status: AlbumStatus; recovery?: AlbumRecovery | null } {
  const unavailable = counts.total - counts.available;
  if (counts.total > 0 && unavailable === 0) return { status: "complete" };
  if (counts.downloading + counts.cancel_requested + counts.done > 0) {
    return { status: "downloading" };
  }
  if (counts.pending > 0) return { status: "queued" };
  if (unreleased) return { status: "unreleased" };
  if (counts.blocked > 0) {
    return {
      status: "blocked",
      recovery: {
        code: "review_required",
        message: "Some tracks need review before they can be added to the library.",
        action: "review-blocked-tracks",
      },
    };
  }
  if (counts.cancelled > 0) return { status: "cancelled" };
  return selectMissingOrFailedStatus(counts, {
    sourceConfigured,
    sourceMessage,
    failedError,
    unavailable,
  });
}

function countAlbumTrackStatuses(
  tracks: Pick<LibraryTrack, "mbid" | "title" | "available" | "monitored">[],
  jobs: DownloadJob[],
) {
  const counts = {
    total: tracks.length,
    available: 0,
    missing: 0,
    pending: 0,
    downloading: 0,
    done: 0,
    cancel_requested: 0,
    cancelled: 0,
    saved: 0,
    blocked: 0,
    failed: 0,
  };
  let latestJob: DownloadJob | null = null;
  let failedError: string | null = null;
  for (const track of tracks) {
    if (track.available === true) {
      counts.available += 1;
      continue;
    }
    if (track.monitored === false) {
      counts.total -= 1;
      continue;
    }
    const job = jobs.filter((entry) => jobMatchesTrack(entry, track)).at(-1);
    if (!job || !(job.status in counts)) {
      counts.missing += 1;
      continue;
    }
    counts[job.status] += 1;
    if (job.status === "failed" && !failedError) failedError = job.error || null;
    if (!latestJob || Number(job.createdAt) >= Number(latestJob.createdAt)) latestJob = job;
  }
  return { counts, latestJob, failedError };
}

export function summarizeAlbum({
  tracks = [],
  jobs = [],
  sourceConfigured,
  sourceMessage,
  unreleased = false,
}: {
  tracks?: Pick<LibraryTrack, "mbid" | "title" | "available" | "monitored">[];
  jobs?: DownloadJob[];
  sourceConfigured: boolean;
  sourceMessage: string | null;
  unreleased?: boolean;
}) {
  const { counts, latestJob, failedError } = countAlbumTrackStatuses(tracks, jobs);
  const { status, recovery = null } = selectStatus(counts, {
    sourceConfigured,
    sourceMessage,
    failedError,
    unreleased,
  });
  return {
    status,
    counts,
    recovery,
    requestGroupId: latestJob?.requestGroupId || null,
  };
}

async function cancelActiveJobs(
  activeJobs: DownloadJob[],
  albumMbid: AlbumMbids | null,
  { lock = true } = {},
) {
  if (activeJobs.length === 0) {
    return { cancelledJobIds: [], cleanupFailed: false };
  }

  const jobIds = activeJobs.map((job) => job.id);
  await Promise.all(
    activeJobs.filter((job) => job.status === "blocked").map((job) => discardReviewFile(job)),
  );
  cancelDownloadJobs(jobIds);
  for (const job of activeJobs) {
    if (job.status === "pending" || job.status === "blocked") {
      downloadTracker.setCancelled(job.id);
    } else {
      downloadTracker.setCancelRequested(job.id);
    }
  }

  try {
    await cancelDownloadWorkForJobs(activeJobs, { lock });
  } catch (error) {
    logger.warn("library", "Aurral album cancellation is waiting on download provider cleanup", {
      albumMbid,
      jobCount: jobIds.length,
      message: asAppError(error)?.message || String(error),
    });
    return { cancelledJobIds: jobIds, cleanupFailed: true };
  }

  for (const jobId of jobIds) {
    downloadTracker.setCancelled(jobId);
  }
  return { cancelledJobIds: jobIds, cleanupFailed: false };
}

// A track held for review still belongs to its album's download, so stopping
// the album cancels it and discards the file it holds.
const ALBUM_CANCELLATION_STATUSES = new Set<DownloadJob["status"]>([
  ...ACTIVE_JOB_STATUSES,
  "blocked",
]);

export function cancellableAlbumJobs(jobs: DownloadJob[], user?: RequestUser) {
  const active = jobs.filter((job) => ALBUM_CANCELLATION_STATUSES.has(job.status));
  if (!active.length || !user || user.role === "admin") return active;
  const history = dbOps.getAurralHistoryByIds(
    active.map((job) => stableId("track_download", job.id)),
  );
  return active.filter((job) =>
    canControlJob(
      user,
      job,
      () =>
        requesterFromMetadata(history.get(stableId("track_download", job.id))?.metadata)?.userId,
    ),
  );
}

export function cancelAlbumJobs(albumMbid: AlbumMbids): ReturnType<typeof cancelActiveJobs>;
export function cancelAlbumJobs(
  albumMbid: AlbumMbids,
  user: RequestUser,
): ReturnType<typeof cancelActiveJobs> | null;
export function cancelAlbumJobs(albumMbid: AlbumMbids, user?: RequestUser) {
  const own = cancellableAlbumJobs(findAlbumJobs(albumMbid), user);
  if (user && user.role !== "admin" && !own.length) return null;
  return cancelActiveJobs(own, albumMbid);
}

export async function cancelTrackDownload(jobId: string) {
  const job = downloadTracker.getJob(jobId);
  if (!job) return { statusCode: 404, error: "Track not found" };
  return withPlaylistMutationLock(job.playlistId || job.playlistType, async () => {
    const current = downloadTracker.getJob(jobId);
    if (!current) return { statusCode: 404, error: "Track not found" };
    if (isFailedTrackRequest(current) && downloadTracker.stopWatching(jobId)) {
      recordTrackJobCancelled(downloadTracker.getJob(jobId));
      return { jobId, status: "cancelled", cleanupFailed: false };
    }
    if (!ACTIVE_JOB_STATUSES.has(current.status)) {
      return {
        statusCode: 409,
        error: "Track download is already finished",
        status: current.status,
      };
    }
    const grab = downloadPipelineQueue
      .list()
      .map(({ payload }) => payload)
      .find(
        (payload): payload is JsonObject =>
          payload?.albumGrab === true && payloadGroupJobIds(payload).includes(jobId),
      );
    const peers = payloadGroupJobIds(grab ?? null)
      .filter((id) => id !== jobId)
      .map((id) => downloadTracker.getJob(id))
      .filter(
        (peer): peer is DownloadJob =>
          peer?.status === "downloading" && !downloadTracker.isSlskdDispatched(peer.id),
      );
    const [peer] = peers;
    if (grab && peer) {
      if (grab.jobId === jobId) {
        const redirect = db.transaction(() =>
          replaceAlbumDownloadLeaderInTransaction(jobId, peer.id, { retainCancelled: true }),
        )();
        downloadTracker.reconcileCommittedJobs([redirect]);
      }
      cancelDownloadJobs([jobId]);
      downloadTracker.setCancelled(jobId);
      downloadTracker.clearSlskdPipelineState(jobId);
      return { jobId, status: "cancelled", cleanupFailed: false };
    }
    const { cleanupFailed } = await cancelActiveJobs([current], null, { lock: false });
    const cancelled = downloadTracker.getJob(jobId);
    if (!cancelled) return { statusCode: 404, error: "Track not found" };
    return { jobId, status: cancelled.status, cleanupFailed };
  });
}

export async function stopWatchingTrack(jobId: string) {
  const job = downloadTracker.getJob(jobId);
  if (!job) return { statusCode: 404, error: "Track not found" };
  return withPlaylistMutationLock(job.playlistId || job.playlistType, async () => {
    if (!downloadTracker.stopWatching(jobId)) {
      return { statusCode: 409, error: "This track is no longer missing" };
    }
    recordTrackJobCancelled(downloadTracker.getJob(jobId));
    return { jobId, status: "cancelled" };
  });
}

export async function cancelTrackDownloads(jobIds: string[]) {
  const activeJobs = () =>
    jobIds
      .map((jobId) => downloadTracker.getJob(jobId))
      .filter((job): job is DownloadJob => !!job && ACTIVE_JOB_STATUSES.has(job.status));
  const owners = activeJobs().map((job) => job.playlistId || job.playlistType);
  return withPlaylistMutationLock(owners, async () => {
    const { cancelledJobIds, cleanupFailed } = await cancelActiveJobs(activeJobs(), null, {
      lock: false,
    });
    return { cancelled: cancelledJobIds.length, cleanupFailed };
  });
}

export async function retryTrackDownload(jobId: string) {
  let job = downloadTracker.getJob(jobId);
  if (!job) return { statusCode: 404, error: "Track not found" };
  if (!RETRYABLE_JOB_STATUSES.has(job.status)) {
    return { statusCode: 409, error: "Track download cannot be retried", status: job.status };
  }

  if (ACTIVE_JOB_STATUSES.has(job.status)) {
    const cancellation = await cancelTrackDownload(jobId);
    if (cancellation.statusCode) return cancellation;
    if (cancellation.cleanupFailed) {
      return {
        statusCode: 409,
        error: "The current download attempt could not be stopped",
        message:
          "Aurral kept the job in cancellation until its existing provider work can be cleaned up.",
        status: cancellation.status,
        cleanupFailed: true,
      };
    }
  }

  job = downloadTracker.getJob(jobId);
  const result = await withPlaylistMutationLock(job?.playlistId || job?.playlistType, async () => {
    const current = downloadTracker.getJob(jobId);
    if (!current) return { statusCode: 404, error: "Track not found" };
    if (current.status !== "failed" && current.status !== "cancelled") {
      return { statusCode: 409, error: "Track download cannot be retried", status: current.status };
    }

    try {
      await cancelDownloadWorkForJobs([current], { lock: false });
    } catch {
      return {
        statusCode: 409,
        error: "The previous download attempt could not be stopped",
        message:
          "Aurral kept the job cancelled until its existing provider work can be cleaned up.",
        status: current.status,
        cleanupFailed: true,
      };
    }

    setActiveDownloadAttemptId(jobId, null);
    restoreDownloadJobCancellations([jobId]);
    clearAutomaticRejections(current);
    if (!downloadTracker.setPending(jobId, "Retry requested", { asRetryCycle: true })) {
      cancelDownloadJobs([jobId]);
      return { statusCode: 500, error: "Failed to queue track download" };
    }
    return { jobId, status: "pending", retried: true };
  });

  if (result.statusCode) return result;
  recordTrackJobSearching(downloadTracker.getJob(jobId));
  return result;
}

export async function retryTrackDownloads(jobIds: string[]) {
  let retried = 0;
  for (const jobId of jobIds) {
    const result = await retryTrackDownload(jobId);
    if (!result.statusCode) retried += 1;
  }
  return { retried, skipped: jobIds.length - retried };
}

export async function cancelLibraryTrackJobs(
  track: Pick<LibraryTrack, "mbid" | "title" | "artistName">,
  ownerNames: string[] = [],
) {
  const artistNames = new Set([track.artistName, ...ownerNames].map(normalizeKey));
  const matches = downloadTracker
    .getPlaylistSummaries("library", [...ACTIVE_JOB_STATUSES])
    .filter(
      (job) =>
        jobMatchesTrack(job, track) &&
        (Boolean(job.trackMbid) || artistNames.has(normalizeKey(job.artistName))),
    );
  return cancelActiveJobs(
    [...downloadTracker.getJobs(matches.map((job) => job.id)).values()],
    null,
  );
}

export async function cancelFileUpgradeJobs(filePaths: string[]) {
  return cancelActiveJobs(
    downloadTracker
      .getUpgradesForFiles(filePaths)
      .filter((job) => !job.manualReplacementSearch && ACTIVE_JOB_STATUSES.has(job.status)),
    null,
  );
}

export async function cancelTrackJobs(albumMbid: AlbumMbids, track: AlbumTrackRef) {
  return cancelActiveJobs(
    findAlbumJobs(albumMbid).filter(
      (job) => ACTIVE_JOB_STATUSES.has(job.status) && jobMatchesTrack(job, track),
    ),
    albumMbid,
  );
}
