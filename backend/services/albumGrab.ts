import { finalizeQualityUpgradeFailure } from "./qualityUpgradeOutcome.ts";
import { isRecord } from "../../lib/isRecord.ts";
import type { PipelinePayload } from "./downloadPipeline.ts";
import path from "node:path";
import {
  recordAlbumGrabQueued,
  recordAlbumGrabPhase,
  recordAlbumTrackState,
} from "./albumGrabActivity.ts";
import {
  downloadTracker,
  type HeldForReviewDraft,
  NO_RELEASE_REASON,
  type DownloadJob,
  type JobFields,
} from "./downloadJobs/downloadTracker.ts";
import { assignDownloadedAlbumFiles } from "./albumReleaseAssignment.ts";
import { scheduleLibraryScan } from "./libraryScanWorker.ts";
import { logger, safeLogDiagnostic } from "./logger.ts";
import { resolveDownloadRoot } from "./downloadPaths.ts";
import {
  buildResolvedJobTrack,
  commitDownloadedFile,
  joinUnderRoot,
  buildTrackFileName,
  writeImportedFileMetadata,
} from "./downloadUtils.ts";
import {
  buildNextCandidatePayload,
  finalizePipelineJobSuccess,
  getPayloadCandidate,
  hasNextCandidate,
} from "./pipelineHelpers.ts";
import {
  getActiveDownloadAttemptId,
  isDownloadJobCancelled,
  isPipelinePayloadActive,
  withPipelineCommitLock,
} from "./downloadJobs/downloadCancellation.ts";
import { downloadDestinationForJob } from "./downloadJobs/downloadOwnership.ts";
import { exclusiveAlbumSource } from "./downloadSourceService.ts";
import { attemptRelease } from "./releaseResolver.ts";
import type { ReleaseManifest } from "./releaseManifest.ts";
import { selectVerifiedDownloadedFile } from "./trackMatching/postDownloadValidator.ts";

type AlbumGrabCandidate = { raw?: unknown; releaseVerified?: unknown };

type AlbumGrabPayload = Parameters<typeof recordAlbumGrabPhase>[0] & {
  downloadAttemptId?: string | null;
  albumResearch?: boolean;
  manualSelection?: boolean;
  heldForReview?: HeldForReviewDraft | null;
  candidate?: AlbumGrabCandidate | null;
  candidates?: AlbumGrabCandidate[];
  candidateIndex?: number;
};

const NOT_IN_ALBUM_REASON = "Track was not in the album download";
const NO_RELEASE_FILLED_REASON = "No release from this source filled the missing tracks";

const albumGroupJobIds = (payload: AlbumGrabPayload) => payload.albumGroupJobIds || [payload.jobId];

const sameRequest = (job: DownloadJob, leader: DownloadJob) =>
  leader.upgradeForJobId
    ? Boolean(job.upgradeForJobId)
    : (job.requestGroupId || null) === (leader.requestGroupId || null);

export function albumGrabJobs(payload: AlbumGrabPayload): DownloadJob[] {
  const leader = downloadTracker.getJob(payload.jobId);
  if (!leader || payload.albumGrab !== true) return [];
  return albumGroupJobIds(payload)
    .map((id) => downloadTracker.getJob(id))
    .filter((job): job is DownloadJob =>
      Boolean(
        job &&
        sameRequest(job, leader) &&
        job.albumMbid === leader.albumMbid &&
        ["pending", "downloading"].includes(job.status),
      ),
    );
}

// The tracks an attempt still holds, its leading track included: live, and
// not given back or claimed by another attempt since.
export function heldAlbumGrabJobs(payload: AlbumGrabPayload): DownloadJob[] {
  return albumGroupJobIds(payload)
    .map((id) => downloadTracker.getJob(id))
    .filter((job): job is DownloadJob =>
      Boolean(
        job &&
        ["pending", "downloading"].includes(job.status) &&
        !isDownloadJobCancelled(job.id) &&
        getActiveDownloadAttemptId(job.id) === payload.downloadAttemptId,
      ),
    );
}

// The union of every album job's blocked sources, so one album attempt
// never offers a file or release that failed for any of its tracks.
export function deniedAlbumSources(jobs: JobFields<"deniedRemoteSources">[], source: string) {
  return new Set(
    jobs.flatMap((job) =>
      (job.deniedRemoteSources || [])
        .filter((entry) => Array.isArray(entry) && entry[0] === source)
        .map((entry) =>
          String(entry[1] || "")
            .trim()
            .toLowerCase(),
        ),
    ),
  );
}

// Blocks the attempted release for every track it did not fill. Each source
// decides whether the exclusion also applies to individual track downloads.
export function blockAlbumGrabSource(payload: AlbumGrabPayload, jobs: DownloadJob[]) {
  const candidate = getPayloadCandidate(payload);
  const raw = isRecord(candidate?.raw) ? candidate.raw : null;
  const files = Array.isArray(raw?.files) ? raw.files.filter(isRecord) : [];
  for (const job of jobs) {
    if (payload.source === "slskd") {
      const file = files.find((entry) => entry.jobId === job.id);
      if (file) {
        downloadTracker.recordDeniedSource(job.id, "slskd", `${raw?.user}\0${file.file}`);
      }
    } else if (typeof raw?.id === "string") {
      downloadTracker.recordDeniedSource(job.id, payload.source, `album:${raw.id}`);
    }
  }
}

// When the leading track was filled, another unfilled track leads, with the
// file it holds for review instead of the filled track's.
function regroupAlbumGrab<Payload extends AlbumGrabPayload>(
  payload: Payload,
  remaining: DownloadJob[],
) {
  const leaderId = remaining.some((job) => job.id === payload.jobId)
    ? payload.jobId
    : (remaining[0]?.id ?? payload.jobId);
  downloadTracker.markSlskdDispatched(leaderId);
  return {
    ...payload,
    jobId: leaderId,
    albumGroupJobIds: [leaderId, ...remaining.map((job) => job.id).filter((id) => id !== leaderId)],
    heldForReview:
      leaderId === payload.jobId
        ? payload.heldForReview
        : downloadTracker.getJob(leaderId)?.heldForReview || null,
  };
}

// Tries the next ranked folder or release for the tracks an attempt left
// unfilled.
export function continueAlbumGrab<Payload extends AlbumGrabPayload>(
  payload: Payload,
  resetFields = {},
) {
  const remaining = albumGrabJobs(payload);
  if (remaining.length === 0 || !hasNextCandidate(payload)) return null;
  return buildNextCandidatePayload(regroupAlbumGrab(payload, remaining), resetFields);
}

// After the last release of a source, the next album source in configured
// order searches for the tracks still unfilled before any track search.
export async function nextAlbumSource(payload: PipelinePayload, reason = NO_RELEASE_FILLED_REASON) {
  const remaining = albumGrabJobs(payload);
  if (remaining.length === 0) return null;
  const { buildNextSourcePayload } = await import("./downloadPipeline.ts");
  const next = buildNextSourcePayload(payload, payload.source, reason);
  return next ? regroupAlbumGrab(next, remaining) : null;
}

async function failAlbumGrabJobs(
  jobs: DownloadJob[],
  reason: string,
  reasons = new Map<string, string>(),
) {
  const { failJob } = await import("./downloadPipeline.ts");
  for (const job of jobs) await failJob(job, reasons.get(job.id) || reason);
}

async function giveBack(
  payload: AlbumGrabPayload,
  jobs: DownloadJob[],
  reason: string | null,
  reasons = new Map<string, string>(),
  options: { asRetryCycle?: boolean } = {},
) {
  if (payload.albumResearch) {
    for (const job of jobs) await finalizeQualityUpgradeFailure(job, reasons.get(job.id) || reason);
    return;
  }
  let released = false;
  for (const job of jobs) {
    released =
      downloadTracker.releaseFromAlbumGrab(job.id, reasons.get(job.id) || reason, options) ||
      released;
  }
  if (!released) return;
  recordAlbumGrabPhase(payload, reason || "Album attempt ended; searching for missing tracks");
}

// The attempt tried its release for these tracks, so each searches for
// itself from now on.
export async function releaseAlbumGrabJobs(
  payload: AlbumGrabPayload,
  reason: string | null = null,
  reasons = new Map<string, string>(),
) {
  await giveBack(
    payload,
    heldAlbumGrabJobs(payload).filter((job) => job.id !== payload.jobId),
    reason,
    reasons,
  );
}

// The attempt ended before its source judged the release, so these tracks
// can still start another attempt.
export async function returnUntriedAlbumGrabJobs(
  payload: AlbumGrabPayload,
  jobs: DownloadJob[],
  reason: string,
  { retry = false } = {},
) {
  if (payload.manualSelection === true) return failAlbumGrabJobs(jobs, reason);
  for (const job of jobs) downloadTracker.setAlbumGrabAttempted(job.id, false);
  await giveBack(payload, jobs, reason, new Map(), { asRetryCycle: retry });
}

export async function fallbackAlbumGrabToTracks<Payload extends AlbumGrabPayload>(
  payload: Payload,
  reason: string,
  reasons = new Map<string, string>(),
) {
  downloadTracker.endUpgradeReleaseDownload(payload.downloadAttemptId);
  if (payload.albumResearch) {
    await giveBack(payload, heldAlbumGrabJobs(payload), reason, reasons);
    return null;
  }
  const leader = downloadTracker.getJob(payload.jobId);
  if (!leader) return null;
  if (
    payload.manualSelection === true ||
    (leader.requestKind === "album" && exclusiveAlbumSource())
  ) {
    await failAlbumGrabJobs(heldAlbumGrabJobs(payload), reason, reasons);
    return null;
  }
  await releaseAlbumGrabJobs(payload, reason, reasons);
  if (leader.status === "done") return null;
  recordAlbumGrabPhase(payload, reason);
  return {
    ...payload,
    albumGrab: false,
    albumGroupJobIds: null,
    source: null,
    phase: "search",
    candidates: [],
    candidate: null,
    candidateIndex: 0,
    triedSources: [...leader.quickSearchedSources],
    sourceErrors: [],
    queueUuid: null,
    queueUuids: null,
    nzbId: null,
    batchId: null,
    downloadedPath: null,
    downloadedPaths: null,
    albumTransfers: null,
    searchId: null,
    searchIds: null,
    searchQueries: null,
    searchQueryIndex: 0,
    activeSearch: null,
    history: null,
    workerExits: 0,
  };
}

type AssignedAlbumMatch = Awaited<
  ReturnType<typeof assignDownloadedAlbumFiles>
>["accepted"][number];

const orNull = <T>(value: T | null | undefined) => value ?? null;

function buildAlbumGrabMetadata(payloadJobId: string, importedSource: string) {
  const grabLeader = downloadTracker.getJob(payloadJobId);
  return {
    downloadSource: grabLeader?.downloadSource || importedSource,
    downloadClient: grabLeader?.downloadClient || importedSource,
    releaseGuid: orNull(grabLeader?.releaseGuid),
    releaseTitle: orNull(grabLeader?.releaseTitle),
    indexerId: orNull(grabLeader?.indexerId),
    indexerName: orNull(grabLeader?.indexerName),
    remoteUsername: orNull(grabLeader?.remoteUsername),
  };
}

async function commitAcceptedAlbumTrack({
  payloadJobId,
  peerPayload,
  job,
  match,
  playlistRoot,
  source,
  albumMetadata,
  inPlace,
  preserveSource,
  album,
}: {
  payloadJobId: string;
  peerPayload: PipelinePayload & { destination: string };
  job: DownloadJob;
  match: AssignedAlbumMatch;
  playlistRoot: string;
  source: string;
  albumMetadata: ReturnType<typeof buildAlbumGrabMetadata>;
  inPlace: boolean;
  preserveSource: boolean;
  album: string | null;
}) {
  const ext = path.extname(match.filePath).toLowerCase() || ".flac";
  const destination = joinUnderRoot(playlistRoot, peerPayload.destination);
  const placed = match.trackNumber
    ? { ...job, trackNumber: match.trackNumber, discNumber: match.discNumber }
    : job;
  const finalPath = path.join(destination, buildTrackFileName(placed, ext));
  return withPipelineCommitLock(peerPayload, async () => {
    const committedFinalPath = inPlace
      ? match.filePath
      : await commitDownloadedFile(match.filePath, finalPath, { preserveSource, resumedBy: job });
    if (!inPlace) {
      await writeImportedFileMetadata(committedFinalPath, buildResolvedJobTrack(placed), {
        source,
        jobId: job.id,
      });
    }
    if (job.id !== payloadJobId || !job.downloadSource) {
      downloadTracker.updateDownloadMetadata(job.id, albumMetadata);
    }
    const currentJob = downloadTracker.getJob(job.id) ?? job;
    await finalizePipelineJobSuccess({
      downloadTracker,
      job: currentJob,
      committedFinalPath,
      inPlace,
      album,
      quality: match.validation.quality,
      scanLibrary: false,
    });
    return committedFinalPath;
  });
}

async function importAcceptedAlbumTrack({
  payload,
  match,
  playlistRoot,
  source,
  importedSource,
  albumMetadata,
  inPlace,
  preserveSource,
  album,
  onImported,
  reasons,
}: {
  payload: PipelinePayload;
  match: AssignedAlbumMatch;
  playlistRoot: string;
  source: string;
  importedSource: string;
  albumMetadata: ReturnType<typeof buildAlbumGrabMetadata>;
  inPlace: boolean;
  preserveSource: boolean;
  album: string | null;
  onImported?: () => void;
  reasons: Map<string, string>;
}): Promise<string | null> {
  const job = downloadTracker.getJob(match.jobId);
  if (!job || (job.status !== "pending" && job.status !== "downloading")) return null;
  const peerPayload = {
    ...payload,
    jobId: job.id,
    playlistId: job.playlistId || job.playlistType,
    playlistGeneration: job.playlistGeneration,
    destination: downloadDestinationForJob(job),
  };
  if (!isPipelinePayloadActive(peerPayload)) return null;
  try {
    const committed = await commitAcceptedAlbumTrack({
      payloadJobId: payload.jobId,
      peerPayload,
      job,
      match,
      playlistRoot,
      source,
      albumMetadata,
      inPlace,
      preserveSource,
      album,
    });
    if (committed.cancelled) return null;
    onImported?.();
    const updatedJob = downloadTracker.getJob(job.id);
    if (updatedJob?.status === "done") {
      recordAlbumTrackState(updatedJob, importedSource);
      return committed.result;
    }
  } catch (error) {
    reasons.set(job.id, "Album file import failed");
    logger.warn(source, "Album file import failed", {
      jobId: job.id,
      reason: safeLogDiagnostic(error),
    });
  }
  return null;
}

// The track picked by hand takes its file as a pick of one track does,
// whatever the release judge makes of the rest of the album.
async function pickedTrackMatch(
  payload: PipelinePayload,
  jobs: DownloadJob[],
  filePaths: string[] | undefined,
  manifest: ReleaseManifest | null,
  source: string,
): Promise<AssignedAlbumMatch | null> {
  const job =
    payload.manualSelection === true ? jobs.find((entry) => entry.id === payload.jobId) : null;
  if (!job) return null;
  const found = await selectVerifiedDownloadedFile({
    request: buildResolvedJobTrack(job, payload.track),
    filePaths: filePaths ?? [],
    source,
    options: { release: manifest, manualSelection: true },
  });
  if (!found.filePath) return null;
  return {
    jobId: job.id,
    filePath: found.filePath,
    trackNumber: job.trackNumber ?? null,
    discNumber: job.discNumber ?? 1,
    validation: found.validation,
  };
}

// Only a listing the release judge accepted proves the release. A Usenet
// title never does, and a candidate queued before candidates said so is
// judged by its files like one.
async function assignAlbumFiles(
  payload: PipelinePayload,
  jobs: DownloadJob[],
  picked: AssignedAlbumMatch | null,
  manifest: ReleaseManifest | null,
  filePaths: string[] | undefined,
  source: string,
) {
  const assigned = manifest
    ? await assignDownloadedAlbumFiles({
        jobs: jobs.filter((job) => job.id !== picked?.jobId),
        filePaths,
        source,
        manifest,
        verified: getPayloadCandidate<AlbumGrabCandidate>(payload)?.releaseVerified === true,
        manualSelection: payload.manualSelection === true,
      })
    : { accepted: [], rejected: [], unreadableCount: 0 };
  const joined = picked
    ? assigned.accepted.filter((match) => match.filePath !== picked.filePath)
    : assigned.accepted;
  return { ...assigned, accepted: picked ? [picked, ...joined] : joined };
}

async function finalizeAlbumGrabOutcome<Payload extends PipelinePayload>(
  payload: Payload,
  resetFields: Record<string, unknown>,
  reasons: Map<string, string>,
) {
  const next = continueAlbumGrab(payload, resetFields) || (await nextAlbumSource(payload));
  if (next) return next;
  return fallbackAlbumGrabToTracks(payload, NOT_IN_ALBUM_REASON, reasons);
}

async function importAcceptedAlbumTracks({
  payload,
  accepted,
  playlistRoot,
  source,
  importedSource,
  albumMetadata,
  inPlace,
  preserveSource,
  album,
  onImported,
  reasons,
}: {
  payload: PipelinePayload;
  accepted: AssignedAlbumMatch[];
  playlistRoot: string;
  source: string;
  importedSource: string;
  albumMetadata: ReturnType<typeof buildAlbumGrabMetadata>;
  inPlace: boolean;
  preserveSource: boolean;
  album: string | null;
  onImported?: () => void;
  reasons: Map<string, string>;
}) {
  const importedPaths: string[] = [];
  try {
    for (const match of accepted) {
      const importedPath = await importAcceptedAlbumTrack({
        payload,
        match,
        playlistRoot,
        source,
        importedSource,
        albumMetadata,
        inPlace,
        preserveSource,
        album,
        onImported,
        reasons,
      });
      if (importedPath) importedPaths.push(importedPath);
    }
  } finally {
    if (importedPaths.length > 0) {
      scheduleLibraryScan({ includeReadOnly: false, changedPaths: importedPaths });
    }
  }
}

export async function finishAlbumGrab<Payload extends PipelinePayload>(
  payload: Payload,
  options: {
    filePaths?: string[];
    inPlace?: boolean;
    preserveSource?: boolean;
    source: string;
    album?: string | null;
    resetFields?: Record<string, unknown>;
    onImported?: () => void;
  },
) {
  const { filePaths, source, onImported } = options;
  const inPlace = Boolean(options.inPlace);
  const preserveSource = Boolean(options.preserveSource);
  const album = orNull(options.album);
  const resetFields = options.resetFields ?? {};
  const jobs = albumGrabJobs(payload);
  if (jobs.length === 0) return null;
  recordAlbumGrabQueued(payload, jobs);
  const manifest = await attemptRelease(payload, downloadTracker.getJob(payload.jobId));
  const picked = await pickedTrackMatch(payload, jobs, filePaths, manifest, source);
  if (!manifest && !picked) return fallbackAlbumGrabToTracks(payload, NO_RELEASE_REASON);
  const assigned = await assignAlbumFiles(payload, jobs, picked, manifest, filePaths, source);
  if (assigned.rejected.length > 0) {
    logger.info(source, "Album files failed verification", {
      jobId: payload.jobId,
      album,
      rejected: assigned.rejected,
    });
  }
  const reasons = new Map(
    assigned.rejected.map(({ jobId, reason }) => [
      jobId,
      `Album file failed verification: ${reason}`,
    ]),
  );
  const playlistRoot = resolveDownloadRoot();
  const importedSource = source === "soulseek" ? "slskd" : source;
  const albumMetadata = buildAlbumGrabMetadata(payload.jobId, importedSource);
  await importAcceptedAlbumTracks({
    payload,
    accepted: assigned.accepted,
    playlistRoot,
    source,
    importedSource,
    albumMetadata,
    inPlace,
    preserveSource,
    album,
    onImported,
    reasons,
  });
  if (!manifest) return fallbackAlbumGrabToTracks(payload, NO_RELEASE_REASON);
  if (assigned.accepted.length === 0 || (filePaths || []).length > assigned.unreadableCount) {
    blockAlbumGrabSource(payload, albumGrabJobs(payload));
  }
  return finalizeAlbumGrabOutcome(payload, resetFields, reasons);
}
