import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { getSourceLabel } from "../downloadSourceService.ts";
import * as v from "valibot";
import { trackSearchArtist } from "../downloadJobs/trackSearchQueries.ts";
import { resolveAurralDataDir } from "../../config/data-dir.ts";
import type { PipelinePayload } from "../downloadPipeline.ts";
import {
  isPipelinePayloadActive,
  isPipelinePayloadCancelled,
  withPipelineCommitLock,
} from "../downloadJobs/downloadCancellation.ts";
import {
  downloadTracker,
  type DownloadJob,
  type PipelineStep,
} from "../downloadJobs/downloadTracker.ts";
import { deferForInactiveOwner } from "../downloadJobs/playlistOwnerStatus.ts";
import { AURRAL_FLOWS_DIR, resolveDownloadRoot } from "../downloadPaths.ts";
import { readOnlyFolderPaths } from "../libraryFolders.ts";
import { isLibraryScanActive, scheduleLibraryScan } from "../libraryScanWorker.ts";
import { writeAudioCover } from "../audioTags.ts";
import {
  buildResolvedJobTrack as buildResolvedTrack,
  buildTrackFileName,
  commitDownloadedFile,
  joinUnderRoot,
  writeAudioMetadata,
} from "../downloadUtils.ts";
import { logger } from "../logger.ts";
import {
  albumGrabJobs,
  blockAlbumGrabSource,
  deniedAlbumSources,
  finishAlbumGrab,
} from "../albumGrab.ts";
import { selectPartialAlbumFolder, selectSoulseekAlbumFolder } from "../albumReleaseSearch.ts";
import { getQualityProfile } from "../qualityProfile.ts";
import { isAudioFile } from "../downloadJobs/usenetReleaseSearch.ts";
import { attemptRelease } from "../releaseResolver.ts";
import type { ReleaseManifest } from "../releaseManifest.ts";
import {
  buildNextCandidatePayload,
  finalizePipelineJobSuccess,
  getPayloadCandidate,
  hasNextCandidate,
  holdForReview,
} from "../pipelineHelpers.ts";
import {
  buildSourceCandidates,
  formatNoSuitableResultsReason,
  selectVerifiedDownloadedFile,
  toPipelineCandidate,
  usableEvaluationEntries,
  validateDownloadedTrackFile,
} from "../trackMatching/index.ts";
import type { SourceAudioMetadata } from "../trackMatching/postDownloadValidator.ts";
import {
  normalizeMatchText,
  parseListingTitle,
  titleMatchText,
} from "../trackMatching/nativeMatcher.ts";
import { coreAlbumTitle, inOtherScript } from "../trackMatching/titleText.ts";
import {
  DownloadFailedError,
  DownloadUnlistedError,
  DownloadSourceError,
  NATIVE_SOURCE_IDS,
  statusResult,
  trackResult,
  type AlbumResult,
  type DownloadSource,
  type ResolvedTrack,
  type TrackResult,
  type Upgrade,
} from "./downloadSource.ts";
import { isSameCoreAlbum } from "../downloadJobs/deemixSearch.ts";
import { getLibraryForArtistReferences } from "../libraryQueryService.ts";
import { pluginIdFromSource } from "../plugins/pluginStore.ts";
import {
  recordTrackJobSearching,
  recordTrackJobDownloading,
  recordTrackJobMoving,
} from "../aurralHistoryService.ts";

export const POLL_SECONDS = 15;
const QUICK_POLL_SECONDS = [3, 6, 12];
const POLL_LIMIT_MS = 24 * 60 * 60 * 1000;
const MAX_ALBUM_CANDIDATES = 5;
const FILED_FALLBACK_SCAN = 8;
const FILED_GIVE_UP = 16;
const CANCEL_CHECK_MS = 1000;
const MAX_UNREAD_POLLS = (30 * 60) / POLL_SECONDS;
const MAX_TRACK_ALBUM_DOWNLOADS = 2;
const HANDED_OVER = ".aurral-handed-over.json";

type SourceCandidate =
  | ReturnType<typeof toPipelineCandidate<TrackResult>>
  | { raw: TrackResult; resolvedAlbumName?: string | null; candidate?: never; evaluation?: never }
  | {
      raw: AlbumResult;
      resolvedAlbumName: string;
      releaseVerified: boolean;
      candidate?: never;
      evaluation?: never;
    };
const nativeIds: readonly string[] = NATIVE_SOURCE_IDS;
export const isSourceContractId = (source: unknown): source is DownloadSource["id"] =>
  typeof source === "string" && (nativeIds.includes(source) || Boolean(pluginIdFromSource(source)));

export const isSourceContractStep = (
  payload: PipelinePayload,
): payload is Extract<PipelinePayload, { source: SourcePayload["source"] }> =>
  isSourceContractId(payload.source);

export type SourcePayload = PipelineStep & {
  source: DownloadSource["id"];
  candidates?: SourceCandidate[];
  candidate?: SourceCandidate | null;
  downloadedPath?: string | null;
  pendingId?: string | null;
  importedFiles?: string[] | null;
  filedCount?: number | null;
  filedPolls?: number;
  fallbackScanned?: boolean;
  pollingSince?: number | null;
  pollAttempts?: number;
  unreadPolls?: number;
  albumDownloads?: number;
  filesChecked?: boolean;
  isrcRecordingMbid?: string | null;
  sourceMetadata?: SourceAudioMetadata | null;
  review?: string | null;
};
export type SourceHelpers = {
  failOrTryNextSource: (
    payload: SourcePayload,
    job: DownloadJob,
    message: string,
    logDetails?: Record<string, number>,
  ) => Promise<PipelinePayload | null>;
};

export const stagingDir = (source: DownloadSource, jobId: string) =>
  path.resolve(resolveAurralDataDir(), "_staging", source.staging, jobId);
const handoverDir = (source: DownloadSource, pendingId: string) =>
  stagingDir(
    source,
    `pending-${createHash("sha256").update(pendingId).digest("hex").slice(0, 32)}`,
  );
const filesDir = (payload: Pick<SourcePayload, "jobId" | "pendingId">, source: DownloadSource) =>
  payload.pendingId ? handoverDir(source, payload.pendingId) : stagingDir(source, payload.jobId);
const cleanup = (directory: string) =>
  fs.rm(directory, { recursive: true, force: true }).catch(() => {});

const fromAlbum = (payload: SourcePayload, source: DownloadSource) =>
  payload.albumGrab !== true && !source.tracks;

// A track job takes at most two albums from a source before it moves on, so
// one track never spends an indexer's grabs on a whole search.
const hasNextTry = (payload: SourcePayload, source: DownloadSource) =>
  hasNextCandidate(payload) &&
  (!fromAlbum(payload, source) || Number(payload.albumDownloads || 0) < MAX_TRACK_ALBUM_DOWNLOADS);
const NEXT_TRY = {
  downloadedPath: null,
  pendingId: null,
  pollingSince: null,
  unreadPolls: 0,
  filesChecked: false,
  isrcRecordingMbid: null,
  sourceMetadata: null,
  review: null,
};

const usesDownload = (job: DownloadJob, sourceId: string, pendingId: string) =>
  job.downloadSource === sourceId &&
  String(job.downloadClientId ?? "") === pendingId &&
  downloadTracker.hasPersistedJob(job.id) &&
  (job.status === "done"
    ? downloadTracker.leadsQueuedAlbumGrab(job.id)
    : job.status === "downloading" && !downloadTracker.isAlbumGrabFollower(job.id));

const otherUsers = (sourceId: string, pendingId: string, except: ReadonlySet<string>) =>
  downloadTracker
    .getByDownloadClientId(pendingId)
    .some((job) => !except.has(job.id) && usesDownload(job, sourceId, pendingId));

const deniedKey = (payload: SourcePayload, source: DownloadSource, id: string | undefined) =>
  id && fromAlbum(payload, source) ? `album:${id}` : id;

const searchUpgrade = (payload: SourcePayload): Upgrade =>
  payload.upgrade === true
    ? { currentTier: downloadTracker.getJob(payload.upgradeForJobId)?.qualityTier ?? null }
    : null;

export const resolveTrack = (
  payload: Pick<SourcePayload, "track" | "upgradeForJobId">,
  job: DownloadJob,
) => ({
  ...buildResolvedTrack(job, payload.track),
  upgradeForJobId: payload.upgradeForJobId || null,
});

function trackQueryIds(track: ResolvedTrack) {
  return {
    artistMbid: track.artistMbid ?? null,
    albumMbid: track.albumMbid ?? null,
    releaseMbid: track.releaseMbid ?? null,
    trackMbid: track.trackMbid ?? null,
  };
}

export function trackQuery(track: ResolvedTrack) {
  return {
    artist: trackSearchArtist(track) || track.artistName || null,
    title: track.trackName ?? null,
    album: track.albumName ?? null,
    durationMs: track.durationMs ?? null,
    ...trackQueryIds(track),
    releaseYear: track.releaseYear ?? null,
    trackNumber: track.trackNumber ?? null,
    discNumber: track.discNumber ?? null,
  };
}

export const albumQuery = async (payload: Parameters<typeof attemptRelease>[0], job: DownloadJob) =>
  albumOf(await attemptRelease(payload, job), job);

export function albumOf(release: ReleaseManifest | null, job: DownloadJob) {
  const tracks = (release?.tracks ?? []).map((track) => ({
    title: track.title,
    trackNumber: track.trackNumber,
    discNumber: track.discNumber,
    durationMs: track.durationMs ?? null,
  }));
  return {
    artist: release?.artistNames[0] ?? job.artistName,
    title: release?.title || job.albumName || null,
    releaseMbid: release?.releaseMbid || null,
    releaseGroupMbid: release?.releaseGroupMbid ?? null,
    tracks,
  };
}

async function resolveDownloadedFile(directory: string, returned: string) {
  const root = await fs.realpath(directory);
  const filePath = await fs.realpath(path.resolve(directory, returned)).catch(() => null);
  const relative = filePath ? path.relative(root, filePath) : "";
  if (!filePath || !relative || relative.startsWith("..") || path.isAbsolute(relative))
    throw new DownloadSourceError("returned a file outside the folder Aurral gave it");
  if (!(await fs.stat(filePath)).isFile())
    throw new DownloadSourceError("returned a path that isn't a file");
  return filePath;
}

// A job is done with what its step started: the folder Aurral gave it, and
// the source's own download once no other job takes a track from it. A
// download Aurral imported from stays with the source, so a torrent seeds.
// Synchronous from releasing the job to checking for others, so the last of
// two jobs finishing at once removes the download.
export async function discardSourceWork(
  payload: Pick<SourcePayload, "jobId" | "pendingId">,
  source: DownloadSource,
  {
    imported = false,
    except = new Set([payload.jobId]),
    onDiscardError = (error: unknown) =>
      logger.warn(source.id, "Could not remove a download", {
        jobId: payload.jobId,
        pendingId: payload.pendingId,
        error: error instanceof Error ? error.message : String(error),
      }),
  }: {
    imported?: boolean;
    except?: ReadonlySet<string>;
    onDiscardError?: (error: unknown) => void;
  } = {},
) {
  const { pendingId } = payload;
  for (const jobId of except) downloadTracker.releaseDownloadClient(jobId);
  const last = !pendingId || !otherUsers(source.id, pendingId, except);
  await cleanup(stagingDir(source, payload.jobId));
  if (!pendingId || !last) return;
  if (!imported && source.discard) await source.discard(pendingId).catch(onDiscardError);
  await cleanup(handoverDir(source, pendingId));
}

function startSearch(job: DownloadJob, source: DownloadSource) {
  downloadTracker.setDownloading(job.id);
  downloadTracker.updateDownloadMetadata(job.id, {
    downloadSource: source.id,
    downloadClient: source.id,
  });
  recordTrackJobSearching(downloadTracker.getJob(job.id));
}

async function handleAlbumSearch(
  payload: SourcePayload,
  source: DownloadSource,
  albums: NonNullable<DownloadSource["albums"]>,
  helpers: SourceHelpers,
) {
  const job = downloadTracker.getJob(payload.jobId);
  if (!job || job.status === "failed" || job.status === "done") return null;
  startSearch(job, source);
  const release = await attemptRelease(payload, job);
  const denied = deniedAlbumSources([job, ...albumGrabJobs(payload)], source.id);
  let results: AlbumResult[];
  try {
    results = await albums.search(albumOf(release, job), {
      upgrade: searchUpgrade(payload),
      track: fromAlbum(payload, source) ? resolveTrack(payload, job) : null,
      denied: new Set([...denied].map((key) => key.replace(/^album:/, ""))),
      release,
    });
  } catch (error) {
    if (!(error instanceof DownloadSourceError)) throw error;
    return helpers.failOrTryNextSource(payload, job, `album search failed: ${error.message}`);
  }
  const candidates = results
    .filter((result) => !denied.has(`album:${result.id}`.toLowerCase()))
    .slice(0, MAX_ALBUM_CANDIDATES)
    .map((result) => ({ raw: result, resolvedAlbumName: result.title, releaseVerified: false }));
  if (candidates.length === 0)
    return helpers.failOrTryNextSource(payload, job, "No matching album in the search results");
  return { ...payload, phase: "download", source: source.id, candidates, candidateIndex: 0 };
}

async function handleSearch(
  payload: SourcePayload,
  source: DownloadSource,
  tracks: NonNullable<DownloadSource["tracks"]>,
  helpers: SourceHelpers,
) {
  const job = downloadTracker.getJob(payload.jobId);
  if (!job || job.status === "failed" || job.status === "done") return null;
  startSearch(job, source);
  const resolvedTrack = resolveTrack(payload, job);
  const denied = new Set(
    (job.deniedRemoteSources ?? [])
      .filter((entry) => Array.isArray(entry) && entry[0] === source.id)
      .map((entry) => String(entry[1])),
  );
  let results: TrackResult[];
  try {
    results = await tracks.search(resolvedTrack, {
      upgrade: searchUpgrade(payload),
      denied,
      ephemeral: String(payload.destination || "").startsWith(`${AURRAL_FLOWS_DIR}/`),
    });
  } catch (error) {
    if (!(error instanceof DownloadSourceError)) throw error;
    return helpers.failOrTryNextSource(payload, job, `search failed: ${error.message}`);
  }
  const evaluation = await buildSourceCandidates({
    source: source.id,
    results: results.filter((result) => !denied.has(result.id)),
    request: resolvedTrack,
  });
  const candidates = usableEvaluationEntries(evaluation).map(toPipelineCandidate);
  if (candidates.length === 0)
    return helpers.failOrTryNextSource(
      payload,
      job,
      formatNoSuitableResultsReason(
        "No suitable search results",
        evaluation,
        resolvedTrack.durationMs,
      ),
      {
        rawResultCount: results.length,
        rankedCount: evaluation.evaluations.length,
      },
    );
  return {
    ...payload,
    phase: "download",
    source: source.id,
    candidates,
    candidateIndex: 0,
    resolvedTrack,
  };
}

function trackDownloaded(
  payload: SourcePayload,
  source: DownloadSource,
  filePath: string,
  extra?: {
    isrcRecordingMbid?: string | null;
    sourceMetadata?: SourceAudioMetadata | null;
    review?: string | null;
  },
) {
  const job = downloadTracker.getJob(payload.jobId);
  const candidate = payload.candidates?.[Number(payload.candidateIndex || 0)];
  if (job && candidate)
    downloadTracker.updateDownloadMetadata(job.id, {
      downloadSource: source.id,
      downloadClient: source.id,
      releaseGuid: deniedKey(payload, source, candidate.raw.id),
      releaseTitle: candidate.raw.title,
      remoteFilename: fromAlbum(payload, source) ? path.basename(filePath) : candidate.raw.title,
    });
  return {
    ...payload,
    phase: "finalize",
    source: source.id,
    candidate,
    downloadedPath: filePath,
    // A retry can reach finalize without ISRC or source metadata; the previous
    // attempt's identity must not carry over to the new file.
    isrcRecordingMbid: extra?.isrcRecordingMbid ?? null,
    sourceMetadata: extra?.sourceMetadata ?? null,
    review: extra?.review ?? null,
  };
}

async function stagedAudioFiles(directory: string) {
  const entries = (await fs.readdir(directory, { recursive: true }).catch(() => [])).filter(
    isAudioFile,
  );
  const resolved = await Promise.all(
    entries.map((entry) => resolveDownloadedFile(directory, entry).catch(() => null)),
  );
  return resolved.filter((file) => file !== null);
}

const downloadedFiles = (payload: SourcePayload, source: DownloadSource) =>
  payload.importedFiles ?? stagedAudioFiles(filesDir(payload, source));

// Aurral judges the files themselves, as it does for a Usenet release, so a
// track still imports when the file names didn't show which one it is.
async function albumTrackDownloaded(
  payload: SourcePayload,
  source: DownloadSource,
  job: DownloadJob,
) {
  const found = await selectVerifiedDownloadedFile({
    request: resolveTrack(payload, job),
    filePaths: await downloadedFiles(payload, source),
    source: source.id,
    options: {
      release: await attemptRelease(payload, job),
      manualSelection: payload.manualSelection === true,
    },
  });
  if (!found.filePath) {
    const candidate = payload.candidates?.[Number(payload.candidateIndex || 0)];
    downloadTracker.recordDeniedSource(
      job.id,
      source.id,
      deniedKey(payload, source, candidate?.raw.id),
    );
    throw new DownloadSourceError("downloaded an album without the track");
  }
  return trackDownloaded(payload, source, found.filePath, {
    isrcRecordingMbid: found.isrcRecordingMbid,
  });
}

const PLACEHOLDER_TRACK_TITLE = /^(?:(?:audio\s*)?track|disc|cd|side|part)\s*[a-z0-9]{1,3}$/iu;
const HASH_FILENAME = /^[0-9a-f]{12,}$/iu;
const isTorrentPreflight = (source: DownloadSource) => source.id === "qbittorrent";

function isOpaqueAudioFilename(
  filePath: string,
  requestedTitles: string[],
  albumName: string | null | undefined,
) {
  const parsed = parseListingTitle(filePath, { album: albumName });
  const rawTitle = parsed.title?.trim() ?? "";
  if (!rawTitle) return true;
  const normalized = titleMatchText(rawTitle);
  const stem = normalized.replace(/^(?:\d{1,2}\s+)?\d{1,3}\s+/u, "");
  if (
    !stem ||
    PLACEHOLDER_TRACK_TITLE.test(stem) ||
    /^\d{1,3}$/u.test(stem) ||
    HASH_FILENAME.test(stem)
  ) {
    return true;
  }
  return requestedTitles.some((title) => Boolean(title) && inOtherScript(rawTitle, title));
}

function hasOpaqueAudioFilenames(
  audioFiles: { path: string }[],
  requestedTitles: string[],
  albumName: string | null | undefined,
) {
  return audioFiles.some((file) => isOpaqueAudioFilename(file.path, requestedTitles, albumName));
}

async function matchRequestedListingFiles(
  payload: SourcePayload,
  jobs: DownloadJob[],
  results: { user: string; file: string; size?: number }[],
) {
  const matched = new Set<string>();
  const unmatchedTitles: string[] = [];
  for (const target of jobs) {
    const request =
      target.id === payload.jobId ? resolveTrack(payload, target) : buildResolvedTrack(target);
    const evaluation = await buildSourceCandidates({ source: "soulseek", results, request });
    const file = usableEvaluationEntries(evaluation)[0]?.candidate.raw.file;
    if (typeof file === "string") matched.add(file);
    else if (request.trackName) unmatchedTitles.push(request.trackName);
  }
  return { matched: [...matched], unmatchedTitles };
}

function assertTorrentHasAudio(audioFiles: { path: string }[], manual: boolean) {
  if (audioFiles.length === 0 && !manual) {
    throw new DownloadFailedError("The torrent has no audio files");
  }
}

async function selectTorrentTrackPaths(
  payload: SourcePayload,
  job: DownloadJob,
  listed: { path: string; size?: number }[],
  results: { user: string; file: string; size?: number }[],
) {
  const allPaths = listed.map((file) => file.path);
  const audioFiles = listed.filter((file) => isAudioFile(file.path));
  const manual = payload.manualSelection === true;
  assertTorrentHasAudio(audioFiles, manual);
  if (audioFiles.length === 0) return allPaths;
  const { matched, unmatchedTitles } = await matchRequestedListingFiles(payload, [job], results);
  if (matched.length > 0) return matched;
  if (!manual && !hasOpaqueAudioFilenames(audioFiles, unmatchedTitles, job.albumName)) {
    throw new DownloadFailedError("torrent doesn't contain the requested track");
  }
  return allPaths;
}

async function rejectEmptyTorrentAlbum(
  payload: SourcePayload,
  jobs: DownloadJob[],
  listed: { path: string; size?: number }[],
  results: { user: string; file: string; size?: number }[],
  albumName: string | null | undefined,
) {
  if (jobs.length === 0) return;
  const audioFiles = listed.filter((file) => isAudioFile(file.path));
  const manual = payload.manualSelection === true;
  assertTorrentHasAudio(audioFiles, manual);
  if (audioFiles.length === 0 || manual) return;
  const { matched, unmatchedTitles } = await matchRequestedListingFiles(payload, jobs, results);
  if (matched.length === 0 && !hasOpaqueAudioFilenames(audioFiles, unmatchedTitles, albumName)) {
    throw new DownloadFailedError("torrent doesn't contain the requested tracks");
  }
}

function folderContextPrefix(audioFiles: { path: string }[], manifest: ReleaseManifest | null) {
  const artist = manifest?.artistNames[0]?.trim();
  const album = manifest?.title.trim();
  if (!artist || !album || audioFiles.length === 0) return null;
  if (audioFiles.every((file) => !/[\\/]/u.test(file.path))) return `${artist} - ${album}`;
  if (!audioFiles.every((file) => /[\\/]/u.test(file.path))) return null;
  const roots = new Set(
    audioFiles.map((file) => file.path.split(/[\\/]/u)[0]?.trim() ?? "").filter(Boolean),
  );
  if (roots.size !== 1) return null;
  const [root] = roots;
  const rootAlbum = normalizeMatchText(coreAlbumTitle(root));
  const expectedAlbum = normalizeMatchText(coreAlbumTitle(album));
  return rootAlbum && rootAlbum === expectedAlbum ? artist : null;
}

function matchTorrentFolderOption(
  results: { user: string; file: string; size?: number }[],
  jobs: DownloadJob[],
  manifest: ReleaseManifest | null,
  audioFiles: { path: string }[],
  albumName: string | null | undefined,
) {
  const profile = getQualityProfile();
  const exact = selectSoulseekAlbumFolder(results, jobs, { manifest, profile }).candidates[0];
  if (exact) return exact;
  const partial = selectPartialAlbumFolder(results, jobs, { manifest, profile });
  if (!partial) return null;
  const matchedIds = new Set(partial.files.map((file) => file.jobId));
  const unmatchedTitles = jobs
    .filter((entry) => !matchedIds.has(entry.id))
    .map((entry) => entry.trackName)
    .filter(Boolean);
  if (
    unmatchedTitles.length > 0 &&
    hasOpaqueAudioFilenames(audioFiles, unmatchedTitles, albumName)
  ) {
    return null;
  }
  return partial;
}

function selectTorrentAlbumFolder(
  listed: { path: string; size?: number }[],
  results: { user: string; file: string; size?: number }[],
  jobs: DownloadJob[],
  manifest: ReleaseManifest | null,
  sourceId: string,
  albumName: string | null | undefined,
) {
  const audioFiles = listed.filter((file) => isAudioFile(file.path));
  const direct = matchTorrentFolderOption(results, jobs, manifest, audioFiles, albumName);
  if (direct) return direct.files.flatMap(({ file }) => file ?? []);
  const prefix = folderContextPrefix(audioFiles, manifest);
  if (!prefix) return null;
  const unwrap = new Map<string, string>();
  const wrapped = listed.map((file) => {
    const virtual = `${prefix}/${file.path}`;
    unwrap.set(virtual, file.path);
    return { user: sourceId, file: virtual, size: file.size };
  });
  const matched = matchTorrentFolderOption(wrapped, jobs, manifest, audioFiles, albumName);
  return matched
    ? matched.files.flatMap(({ file }) => (file ? (unwrap.get(file) ?? file) : []))
    : null;
}

async function keepAlbumFolderFiles(
  payload: SourcePayload,
  checked: SourcePayload,
  source: DownloadSource,
  job: DownloadJob,
  id: string,
  files: NonNullable<NonNullable<DownloadSource["albums"]>["files"]>,
  listed: { path: string; size?: number }[],
  results: { user: string; file: string; size?: number }[],
  alone: boolean,
) {
  const jobs = albumGrabJobs(payload);
  const manifest = await attemptRelease(payload, job);
  const albumName = manifest?.title || job.albumName;
  const pickedFolder = isTorrentPreflight(source)
    ? selectTorrentAlbumFolder(listed, results, jobs, manifest, source.id, albumName)
    : (selectSoulseekAlbumFolder(results, jobs, {
        manifest,
        profile: getQualityProfile(),
      }).candidates[0]?.files.flatMap(({ file }) => file ?? []) ?? null);
  if (pickedFolder) {
    await files.keep(
      isTorrentPreflight(source)
        ? { id, paths: pickedFolder, shared: !alone }
        : { id, paths: alone ? pickedFolder : listed.map((file) => file.path) },
    );
    const index = Number(payload.candidateIndex || 0);
    return {
      ...checked,
      candidates: payload.candidates?.map((candidate, at) =>
        at === index ? { ...candidate, releaseVerified: true } : candidate,
      ),
    };
  }
  if (isTorrentPreflight(source)) {
    await rejectEmptyTorrentAlbum(payload, jobs, listed, results, albumName);
  }
  await files.keep({ id, paths: listed.map((file) => file.path) });
  return checked;
}

const needsFileCheck = (payload: SourcePayload, source: DownloadSource) =>
  Boolean(source.albums?.files) &&
  (payload.albumGrab === true || fromAlbum(payload, source)) &&
  !payload.filesChecked;

// A download of a source that lists its downloads waits parked until it
// leaves them or its day is up.
export function pollDeadline(payload: SourcePayload, source: DownloadSource) {
  if (payload.phase !== "poll" || !source.inFlight || !payload.pendingId || payload.filedCount)
    return null;
  return (Number(payload.pollingSince) || Date.now()) + POLL_LIMIT_MS;
}

// A poll queued before polls carried `pollingSince` has only counted its polls.
const pollStartedAt = (payload: SourcePayload) =>
  Number(payload.pollingSince) ||
  Date.now() - Number(payload.pollAttempts || 0) * POLL_SECONDS * 1000;

const secondsPolling = (payload: SourcePayload) => (Date.now() - pollStartedAt(payload)) / 1000;

// Small downloads finish in seconds, so a new one is checked a few times before
// its first regular poll.
const isQuickPoll = (payload: SourcePayload) => secondsPolling(payload) < POLL_SECONDS;
export const hasQuickPollsLeft = (payload: SourcePayload) =>
  secondsPolling(payload) < Math.max(...QUICK_POLL_SECONDS);

function nextPollSeconds(payload: SourcePayload) {
  const waited = secondsPolling(payload);
  const next = [...QUICK_POLL_SECONDS, POLL_SECONDS].find((at) => at > waited);
  return next === undefined ? POLL_SECONDS : Math.ceil(next - waited);
}

// Once an album download lists its files, the source keeps only the ones
// Aurral wants, matched by name like a Soulseek listing. For qBittorrent,
// when every audio file is clearly named and none matches any requested track,
// the release is rejected before downloading; opaque names keep every file so
// post-download tag checks can decide.
async function keepSingleTrackFiles(
  payload: SourcePayload,
  checked: SourcePayload,
  source: DownloadSource,
  job: DownloadJob,
  id: string,
  files: NonNullable<NonNullable<DownloadSource["albums"]>["files"]>,
  listed: { path: string; size?: number }[],
  results: { user: string; file: string; size?: number }[],
  alone: boolean,
) {
  const allPaths = listed.map((entry) => entry.path);
  if (isTorrentPreflight(source)) {
    const picked = await selectTorrentTrackPaths(payload, job, listed, results);
    await files.keep({ id, paths: picked, shared: !alone });
    return checked;
  }
  const evaluation = await buildSourceCandidates({
    source: "soulseek",
    results,
    request: resolveTrack(payload, job),
  });
  const file = usableEvaluationEntries(evaluation)[0]?.candidate.raw.file;
  await files.keep({ id, paths: typeof file === "string" && alone ? [file] : allPaths });
  return checked;
}

async function keepFiles(payload: SourcePayload, source: DownloadSource, job: DownloadJob) {
  const files = source.albums?.files;
  if (!files || !needsFileCheck(payload, source)) return payload;
  const id = payload.pendingId;
  const listed = id ? await files.list(id) : null;
  if (!id || !listed) return payload;
  const results = listed.map((file) => ({ user: source.id, file: file.path, size: file.size }));
  const checked: SourcePayload = {
    ...payload,
    filesChecked: true,
    ...(isTorrentPreflight(source) && { albumDownloads: Number(payload.albumDownloads || 0) + 1 }),
  };
  const alone = !otherUsers(source.id, id, new Set([job.id]));
  const kept =
    payload.albumGrab === true
      ? await keepAlbumFolderFiles(payload, checked, source, job, id, files, listed, results, alone)
      : await keepSingleTrackFiles(
          payload,
          checked,
          source,
          job,
          id,
          files,
          listed,
          results,
          alone,
        );
  if (isTorrentPreflight(source)) await reopenHandover(handoverDir(source, id));
  return kept;
}

function denyFailedRelease(payload: SourcePayload, source: DownloadSource, job: DownloadJob) {
  if (payload.albumGrab === true) return blockAlbumGrabSource(payload, albumGrabJobs(payload));
  downloadTracker.recordDeniedSource(
    job.id,
    source.id,
    deniedKey(payload, source, getPayloadCandidate(payload)?.raw.id),
  );
}

async function downloadFailed(
  payload: SourcePayload,
  source: DownloadSource,
  job: DownloadJob,
  error: DownloadSourceError,
  helpers: SourceHelpers,
) {
  await discardSourceWork(payload, source);
  if (!isPipelinePayloadActive(payload)) return null;
  if (error instanceof DownloadFailedError) denyFailedRelease(payload, source, job);
  logger.warn(source.id, "Download failed", {
    jobId: job.id,
    result: payload.candidates?.[Number(payload.candidateIndex || 0)]?.raw.id ?? null,
    error: error.message,
  });
  if (hasNextTry(payload, source)) return buildNextCandidatePayload(payload, NEXT_TRY);
  return helpers.failOrTryNextSource(payload, job, `download failed: ${error.message}`);
}

// A download that runs in Aurral stops once its step is cancelled.
async function whileActive<T>(payload: SourcePayload, run: (signal: AbortSignal) => Promise<T>) {
  const stop = new AbortController();
  const check = setInterval(() => {
    if (!isPipelinePayloadActive(payload))
      stop.abort(new DownloadSourceError("the download was cancelled"));
  }, CANCEL_CHECK_MS);
  try {
    return await run(stop.signal);
  } finally {
    clearInterval(check);
  }
}

async function startDownload(
  payload: SourcePayload,
  source: DownloadSource,
  job: DownloadJob,
  result: TrackResult,
) {
  const directory = stagingDir(source, job.id);
  await cleanup(directory);
  await fs.mkdir(directory, { recursive: true });
  const { tracks, albums } = source;
  if (payload.albumGrab !== true && tracks)
    return whileActive(payload, (signal) => tracks.download({ result, directory, signal }));
  if (!albums)
    throw new DownloadSourceError(
      payload.albumGrab === true ? "can't download albums" : "can't download tracks",
    );
  const album = await albumQuery(payload, job);
  return whileActive(payload, (signal) => albums.download({ result, album, directory, signal }));
}

// Jobs that take the same release from a source share its download. An album
// attempt joins only until the release is handed over, since attempts then
// move its files. Finding the download and claiming its start happen in one
// synchronous step, so after a start fails, one waiting job starts it for the
// others.
const starting = new Map<string, Promise<void>>();

async function joinDownload(
  payload: SourcePayload,
  source: DownloadSource,
  job: DownloadJob,
  result: TrackResult,
) {
  const releaseGuid = deniedKey(payload, source, result.id);
  const key = `${source.id}\0${releaseGuid}`;
  const joinable = (entry: DownloadJob) => {
    const pendingId = String(entry.downloadClientId ?? "");
    return (
      entry.id !== job.id &&
      usesDownload(entry, source.id, pendingId) &&
      !(
        payload.albumGrab === true &&
        existsSync(path.join(handoverDir(source, pendingId), HANDED_OVER))
      )
    );
  };
  for (;;) {
    const running = releaseGuid
      ? downloadTracker.getByReleaseGuid(releaseGuid).find(joinable)
      : undefined;
    if (running?.downloadClientId) return { pendingId: String(running.downloadClientId) };
    const waiting = starting.get(key);
    if (!waiting) {
      let settle = () => {};
      const claim = new Promise<void>((resolve) => {
        settle = resolve;
      });
      starting.set(key, claim);
      return {
        settle: () => {
          if (starting.get(key) === claim) starting.delete(key);
          settle();
        },
      };
    }
    await waiting;
  }
}

function useDownload(
  payload: SourcePayload,
  source: DownloadSource,
  result: TrackResult,
  pendingId: string,
) {
  downloadTracker.updateDownloadMetadata(payload.jobId, {
    downloadSource: source.id,
    downloadClient: source.id,
    downloadClientId: pendingId,
    releaseGuid: deniedKey(payload, source, result.id),
    releaseTitle: result.title,
  });
}

const polling = (payload: SourcePayload, pendingId: string) => ({
  ...payload,
  phase: "poll",
  pendingId,
  pollingSince: Date.now(),
  unreadPolls: 0,
  progress: null,
  filesChecked: false,
  delaySeconds: QUICK_POLL_SECONDS[0],
});

async function finishImmediateDownload(
  payload: SourcePayload,
  counted: SourcePayload,
  source: DownloadSource,
  job: DownloadJob,
  candidate: NonNullable<SourcePayload["candidates"]>[number] | undefined,
  started: Awaited<ReturnType<typeof startDownload>>,
) {
  if (payload.albumGrab === true) {
    return { ...payload, phase: "finalize", candidate, pendingId: null };
  }
  if (fromAlbum(payload, source)) return albumTrackDownloaded(counted, source, job);
  if (!("path" in started) || !started.path) {
    throw new DownloadSourceError("returned neither a path nor a pending download");
  }
  return trackDownloaded(
    payload,
    source,
    await resolveDownloadedFile(stagingDir(source, job.id), started.path),
    { sourceMetadata: started.sourceMetadata, review: started.review },
  );
}

async function launchSourceDownload(
  payload: SourcePayload,
  counted: SourcePayload,
  source: DownloadSource,
  job: DownloadJob,
  result: TrackResult,
) {
  const start = async () => {
    const started = await startDownload(payload, source, job, result);
    const pendingId = "pending" in started && started.pending ? started.pending : null;
    if (pendingId) useDownload(counted, source, result, pendingId);
    return { started, pendingId };
  };
  // A cancellation waits while a download is handed to its client, so it
  // finds the download and removes it, or fails and can run again. A track
  // source without a client downloads the file itself, which isn't waited on.
  const locked = !source.tracks || Boolean(source.status) || payload.albumGrab === true;
  const handed = locked
    ? await withPipelineCommitLock(payload, start)
    : { cancelled: false as const, result: await start() };
  return { locked, handed };
}

async function handleInactiveDownloadStart(
  payload: SourcePayload,
  source: DownloadSource,
  locked: boolean,
  pendingId: string | null,
) {
  if (!locked || !pendingId || !isPipelinePayloadCancelled(payload)) {
    await discardSourceWork({ ...payload, pendingId }, source);
  }
  return null;
}

async function keepInitialFiles(next: SourcePayload, source: DownloadSource, job: DownloadJob) {
  try {
    return await keepFiles(next, source, job);
  } catch (error) {
    if (isTorrentPreflight(source) && error instanceof DownloadFailedError) throw error;
    return next;
  }
}

const countAlbumDownload = (payload: SourcePayload, source: DownloadSource): SourcePayload =>
  isTorrentPreflight(source)
    ? payload
    : { ...payload, albumDownloads: Number(payload.albumDownloads || 0) + 1 };

async function executeSourceDownload(
  payload: SourcePayload,
  source: DownloadSource,
  job: DownloadJob,
  candidate: NonNullable<SourcePayload["candidates"]>[number],
  result: TrackResult,
  joined: Awaited<ReturnType<typeof joinDownload>> | null,
  helpers: SourceHelpers,
) {
  let tried = payload;
  try {
    const counted = countAlbumDownload(payload, source);
    const { locked, handed } = await launchSourceDownload(payload, counted, source, job, result);
    if (handed.cancelled) return null;
    const { started, pendingId } = handed.result;
    tried = { ...counted, pendingId };
    if (!isPipelinePayloadActive(payload)) {
      return await handleInactiveDownloadStart(payload, source, locked, pendingId);
    }
    if (pendingId) {
      joined?.settle?.();
      return await keepInitialFiles(polling(counted, pendingId), source, job);
    }
    return await finishImmediateDownload(payload, counted, source, job, candidate, started);
  } catch (error) {
    if (!(error instanceof DownloadSourceError)) throw error;
    return downloadFailed(tried, source, job, error, helpers);
  } finally {
    joined?.settle?.();
  }
}

async function joinExistingSourceDownload(
  payload: SourcePayload,
  source: DownloadSource,
  job: DownloadJob,
  result: TrackResult,
) {
  const joined = source.tracks ? null : await joinDownload(payload, source, job, result);
  if (!joined?.pendingId) return { joined, next: null };
  if (!isPipelinePayloadActive(payload)) return { joined, next: null, stopped: true as const };
  useDownload(payload, source, result, joined.pendingId);
  return { joined, next: polling(payload, joined.pendingId) };
}

async function handleDownload(
  attempt: SourcePayload,
  source: DownloadSource,
  helpers: SourceHelpers,
) {
  const payload = {
    ...attempt,
    importedFiles: null,
    filedCount: null,
    filedPolls: 0,
    fallbackScanned: false,
  };
  const job = downloadTracker.getJob(payload.jobId);
  if (!job || job.status === "failed" || job.status === "done") return null;
  const candidate = payload.candidates?.[Number(payload.candidateIndex || 0)];
  const result = candidate?.raw;
  if (!candidate || !v.is(trackResult, result)) {
    return helpers.failOrTryNextSource(payload, job, "No search result to download");
  }
  recordTrackJobDownloading(job);
  const joinOutcome = await joinExistingSourceDownload(payload, source, job, result);
  if (joinOutcome.stopped) return null;
  if (joinOutcome.next) return joinOutcome.next;
  return executeSourceDownload(
    payload,
    source,
    job,
    candidate,
    result,
    joinOutcome.joined,
    helpers,
  );
}

const FILED_NOT_FOUND =
  "finished, but Aurral didn't find the album in a read-only folder. Check that the folder it saves to is in Settings > Library and its files are tagged";

async function finishFiledAlbum(
  payload: SourcePayload,
  source: DownloadSource,
  job: DownloadJob,
  files: string[],
) {
  if (files.length === 0) throw new DownloadSourceError(FILED_NOT_FOUND);
  const finished = { ...payload, importedFiles: files };
  if (finished.albumGrab === true) {
    return {
      ...finished,
      phase: "finalize",
      candidate: getPayloadCandidate(finished),
      pendingId: null,
    };
  }
  return albumTrackDownloaded(finished, source, job);
}

function nextFiledAlbumPoll(
  payload: SourcePayload,
  roots: string[],
  scanning: boolean,
  filedPolls: number,
) {
  if (Date.now() - Number(payload.pollingSince) >= POLL_LIMIT_MS) {
    throw new DownloadSourceError(FILED_NOT_FOUND);
  }
  const counted = scanning ? filedPolls : filedPolls + 1;
  const scan = !payload.fallbackScanned && counted >= FILED_FALLBACK_SCAN;
  if (scan) scheduleLibraryScan({ changedPaths: roots });
  return {
    ...payload,
    phase: "poll",
    filedPolls: counted,
    fallbackScanned: payload.fallbackScanned === true || scan,
    delaySeconds: POLL_SECONDS,
  };
}

// A client that files its own downloads names no files, so Aurral waits until
// its Library index holds the album. A fallback scan covers shares that send
// no file events, and polls during a scan don't count toward giving up.
async function waitForFiledAlbum(payload: SourcePayload, source: DownloadSource, job: DownloadJob) {
  if (!isPipelinePayloadActive(payload)) {
    await discardSourceWork(payload, source);
    return null;
  }
  const roots = readOnlyFolderPaths();
  if (roots.length === 0) throw new DownloadSourceError(FILED_NOT_FOUND);
  const scanning = isLibraryScanActive();
  const filedPolls = Number(payload.filedPolls || 0);
  const files = scanning ? [] : filedAlbumFiles(job);
  if (!scanning && (files.length >= Number(payload.filedCount) || filedPolls >= FILED_GIVE_UP)) {
    return finishFiledAlbum(payload, source, job, files);
  }
  return nextFiledAlbumPoll(payload, roots, scanning, filedPolls);
}

// Every job sharing a download reads it, but the source hands it over once,
// and a mark in its folder outlasts a restart.
const handing = new Map<string, Promise<v.InferOutput<typeof statusResult>>>();

// A job that turned on more files needs the source to hand them over too.
async function reopenHandover(directory: string) {
  await handing.get(directory)?.catch(() => null);
  await fs.rm(path.join(directory, HANDED_OVER), { force: true });
}

async function pendingStatus(
  status: NonNullable<DownloadSource["status"]>,
  id: string,
  directory: string,
  since: number,
) {
  const mark = path.join(directory, HANDED_OVER);
  const handed = await fs
    .readFile(mark, "utf8")
    .then((text) => v.parse(statusResult, JSON.parse(text)))
    .catch(() => null);
  if (handed) return handed;
  const running = handing.get(directory);
  if (running) return running;
  const check = (async () => {
    await fs.mkdir(directory, { recursive: true });
    const read = await status({ id, directory, since });
    if (read.done) await fs.writeFile(mark, JSON.stringify(read));
    return read;
  })().finally(() => handing.delete(directory));
  handing.set(directory, check);
  return check;
}

// A client Aurral can't reach keeps downloading, so the download waits for
// it to answer again instead of ending.
async function readStatus(
  payload: SourcePayload,
  source: DownloadSource,
  status: NonNullable<DownloadSource["status"]>,
  directory: string,
) {
  try {
    return await pendingStatus(
      status,
      String(payload.pendingId),
      directory,
      pollStartedAt(payload),
    );
  } catch (error) {
    if (error instanceof DownloadSourceError) throw error;
    const unreadPolls = Number(payload.unreadPolls || 0) + 1;
    if (unreadPolls > MAX_UNREAD_POLLS) throw error;
    if (unreadPolls === 1)
      logger.warn(source.id, "Could not read a download; waiting", {
        jobId: payload.jobId,
        pendingId: payload.pendingId,
        error: error instanceof Error ? error.message : String(error),
      });
    return { unreadPolls };
  }
}

async function handleCompletedPollStatus(
  current: SourcePayload,
  source: DownloadSource,
  job: DownloadJob,
  status: v.InferOutput<typeof statusResult>,
  directory: string,
  pollingSince: number,
) {
  if (status.filed) {
    if (job.upgradeForJobId) {
      throw new DownloadSourceError("filed an upgrade itself, and Aurral files its own upgrades");
    }
    if (current.albumGrab !== true && !fromAlbum(current, source)) {
      throw new DownloadSourceError("finished a download without its path");
    }
    return waitForFiledAlbum(
      {
        ...current,
        pollingSince,
        filedCount: status.filed,
        filedPolls: 0,
        fallbackScanned: false,
      },
      source,
      job,
    );
  }
  const candidate = current.candidates?.[Number(current.candidateIndex || 0)];
  if (current.albumGrab === true) return { ...current, phase: "finalize", candidate };
  if (status.path) {
    return trackDownloaded(current, source, await resolveDownloadedFile(directory, status.path), {
      review: status.review,
    });
  }
  if (fromAlbum(current, source)) return albumTrackDownloaded(current, source, job);
  throw new DownloadSourceError("finished a download without its path");
}

async function pollPendingSource(
  checked: SourcePayload,
  source: DownloadSource,
  job: DownloadJob,
  directory: string,
  pollingSince: number,
) {
  if (!source.status) throw new DownloadSourceError("can't report a pending download");
  const status = await readStatus(checked, source, source.status, directory);
  const expired = Date.now() - pollingSince >= POLL_LIMIT_MS;
  if ("unreadPolls" in status) {
    if (expired) throw new DownloadSourceError("didn't finish the download within a day");
    return { ...checked, phase: "poll", pollingSince, ...status, delaySeconds: POLL_SECONDS };
  }
  const current = { ...checked, unreadPolls: 0 };
  if (!isPipelinePayloadActive(current)) {
    await discardSourceWork(current, source);
    return null;
  }
  if (!status.done) {
    if (expired) throw new DownloadSourceError("didn't finish the download within a day");
    return { ...current, phase: "poll", pollingSince, delaySeconds: nextPollSeconds(current) };
  }
  return handleCompletedPollStatus(current, source, job, status, directory, pollingSince);
}

async function handlePoll(payload: SourcePayload, source: DownloadSource, helpers: SourceHelpers) {
  const job = downloadTracker.getJob(payload.jobId);
  if (!job || job.status === "failed" || job.status === "done") return null;
  const directory = filesDir(payload, source);
  const pollingSince = pollStartedAt(payload);
  let latest = payload;
  try {
    if (payload.filedCount) {
      return await waitForFiledAlbum({ ...payload, pollingSince }, source, job);
    }
    latest = await keepFiles(payload, source, job);
    return await pollPendingSource(latest, source, job, directory, pollingSince);
  } catch (error) {
    if (!(error instanceof DownloadSourceError)) throw error;
    if (error instanceof DownloadUnlistedError && isQuickPoll(payload))
      return { ...latest, pollingSince, delaySeconds: nextPollSeconds(payload) };
    return downloadFailed(latest, source, job, error, helpers);
  }
}

// The source keeps a download Aurral imported from, so a torrent seeds, and
// removes one Aurral didn't use.
async function handleAlbumFinalize(payload: SourcePayload, source: DownloadSource) {
  const job = downloadTracker.getJob(payload.jobId);
  if (!job || job.status === "failed" || job.status === "done") return null;
  let imported = false;
  const settled = { ...payload, pendingId: null };
  const next = await finishAlbumGrab(settled, {
    filePaths: await downloadedFiles(payload, source),
    inPlace: Boolean(payload.importedFiles),
    preserveSource:
      Boolean(payload.pendingId) &&
      otherUsers(source.id, String(payload.pendingId), new Set([job.id])),
    source: source.id,
    album: getPayloadCandidate(payload)?.resolvedAlbumName ?? null,
    resetFields: {
      pollingSince: null,
      downloadedPath: null,
      filedCount: null,
      filedPolls: 0,
      fallbackScanned: false,
      isrcRecordingMbid: null,
    },
    onImported: () => {
      imported = true;
    },
  });
  await discardSourceWork(payload, source, { imported });
  return next;
}

// Lidarr doesn't write MusicBrainz tags by default, so untagged albums match by title.
function filedAlbumFiles(job: DownloadJob) {
  const library = getLibraryForArtistReferences({
    source: "readonly",
    availableOnly: true,
    references: [job.artistMbid, job.artistName],
  });
  const mbids = new Set([job.albumMbid, job.releaseMbid].filter(Boolean));
  const albumIds = new Set(
    library.albums
      .filter((album) =>
        album.mbid || album.releaseGroupMbid
          ? mbids.has(album.mbid) || mbids.has(album.releaseGroupMbid)
          : isSameCoreAlbum(album.title, job.albumName),
      )
      .map((album) => album.id),
  );
  const files = library.tracks.flatMap((track) =>
    track.files.filter(
      (file) =>
        file.source === "readonly" &&
        file.available &&
        (file.albumId === null
          ? track.albums.some((entry) => albumIds.has(entry.albumId))
          : albumIds.has(file.albumId)),
    ),
  );
  return [...new Set(files.map((file) => file.path))];
}

function resolveTrackCover(
  source: DownloadSource,
  candidate: NonNullable<SourcePayload["candidates"]>[number] | null,
) {
  if (!source.tracks?.cover || !candidate || !v.is(trackResult, candidate.raw)) {
    return Promise.resolve(null);
  }
  return source.tracks.cover(candidate.raw);
}

type FileRejection = { blocked: boolean; reason: string | null };

// A file that passes Aurral's own checks still waits for review when its source asks for one.
function fileRejection(
  validation: FileRejection & { valid: boolean },
  source: DownloadSource,
  review: string | null | undefined,
): FileRejection | null {
  if (!validation.valid) return validation;
  return review ? { blocked: true, reason: `${getSourceLabel(source.id)}: ${review}` } : null;
}

async function handleRejectedFinalizedFile({
  payload,
  source,
  job,
  helpers,
  candidate,
  directory,
  filePath,
  inPlace,
  shared,
  validation,
}: {
  payload: SourcePayload;
  source: DownloadSource;
  job: DownloadJob;
  helpers: SourceHelpers;
  candidate: NonNullable<SourcePayload["candidates"]>[number] | null;
  directory: string;
  filePath: string;
  inPlace: boolean;
  shared: () => boolean;
  validation: FileRejection;
}) {
  if (validation.blocked && !payload.heldForReview && !inPlace) {
    const heldPath = path.join(path.dirname(directory), `${job.id}-held${path.extname(filePath)}`);
    if (shared()) await fs.link(filePath, heldPath).catch(() => fs.copyFile(filePath, heldPath));
    else await fs.rename(filePath, heldPath);
    const cover = await resolveTrackCover(source, candidate);
    if (cover) {
      await writeAudioCover(heldPath, cover.data, cover.format).catch((error: unknown) => {
        logger.info(source.id, "Could not add the cover to a held file", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    await discardSourceWork(payload, source);
    const heldPayload = {
      ...payload,
      pendingId: null,
      downloadedPath: null,
      heldForReview: holdForReview(job, {
        source: source.id,
        sourcePath: heldPath,
        reason: validation.reason,
      }),
    };
    return hasNextTry(payload, source)
      ? buildNextCandidatePayload(heldPayload, NEXT_TRY)
      : helpers.failOrTryNextSource(heldPayload, job, heldPayload.heldForReview.reason);
  }
  downloadTracker.recordDeniedSource(
    job.id,
    source.id,
    deniedKey(payload, source, candidate?.raw.id),
  );
  await discardSourceWork(payload, source);
  const reason = validation.reason || "download failed track validation";
  if (hasNextTry(payload, source)) return buildNextCandidatePayload(payload, NEXT_TRY);
  return helpers.failOrTryNextSource(payload, job, reason);
}

// A deemix track search can fill a request from another Deezer album when the
// requested release is not on Deezer. That file belongs to the album it came
// from, so keep the tags deemix wrote for it instead of the requested album's.
function keepsDeliveredAlbum(
  source: DownloadSource,
  candidate: NonNullable<SourcePayload["candidates"]>[number] | null,
  job: DownloadJob,
) {
  if (source.id !== "deemix") return false;
  const requested = String(job.albumName || "").trim();
  const delivered = String(candidate?.resolvedAlbumName || "").trim();
  return Boolean(requested && delivered) && !isSameCoreAlbum(delivered, requested);
}

async function commitValidatedDownload({
  payload,
  source,
  job,
  candidate,
  resolvedTrack,
  filePath,
  inPlace,
  shared,
  quality,
}: {
  payload: SourcePayload;
  source: DownloadSource;
  job: DownloadJob;
  candidate: NonNullable<SourcePayload["candidates"]>[number] | null;
  resolvedTrack: ResolvedTrack;
  filePath: string;
  inPlace: boolean;
  shared: () => boolean;
  quality: Awaited<ReturnType<typeof validateDownloadedTrackFile>>["quality"];
}) {
  const finalDir = joinUnderRoot(resolveDownloadRoot(), String(payload.destination || "").trim());
  const finalPath = path.join(
    finalDir,
    buildTrackFileName(job, path.extname(filePath).toLowerCase() || ".flac"),
  );
  const cover = inPlace ? null : await resolveTrackCover(source, candidate);
  const keepSourceAlbum = keepsDeliveredAlbum(source, candidate, job);
  const committed = await withPipelineCommitLock(payload, async () => {
    if (!inPlace) {
      await writeAudioMetadata(filePath, resolvedTrack, { cover, keepSourceAlbum });
      recordTrackJobMoving(job);
    }
    const committedFinalPath = inPlace
      ? filePath
      : await commitDownloadedFile(filePath, finalPath, {
          preserveSource: shared(),
          resumedBy: job,
        });
    await discardSourceWork(payload, source, { imported: true });
    return finalizePipelineJobSuccess({
      downloadTracker,
      job,
      committedFinalPath,
      inPlace,
      album: candidate?.resolvedAlbumName,
      quality,
    });
  });
  if (committed.cancelled) {
    await discardSourceWork(payload, source);
    return null;
  }
  return committed.result;
}

function validateSourceDownloadFile(
  payload: SourcePayload,
  source: DownloadSource,
  resolvedTrack: ResolvedTrack,
  candidate: NonNullable<SourcePayload["candidates"]>[number] | null,
  filePath: string,
) {
  return validateDownloadedTrackFile({
    request: resolvedTrack,
    candidate: candidate?.candidate ?? candidate,
    filePath,
    source: source.id,
    options: {
      strict: candidate?.evaluation?.decision !== "accept",
      manualSelection: payload.manualSelection === true,
      isrcRecordingMbid: payload.isrcRecordingMbid ?? null,
      sourceMetadata: payload.sourceMetadata ?? null,
    },
  });
}

async function handleFinalize(
  payload: SourcePayload,
  source: DownloadSource,
  helpers: SourceHelpers,
) {
  const job = downloadTracker.getJob(payload.jobId);
  if (!job || job.status === "failed" || job.status === "done") return null;
  const directory = stagingDir(source, job.id);
  const candidate = getPayloadCandidate(payload) ?? null;
  const resolvedTrack = resolveTrack(payload, job);
  const filePath = String(payload.downloadedPath || "").trim();
  if (!filePath) {
    await discardSourceWork(payload, source);
    if (hasNextTry(payload, source)) return buildNextCandidatePayload(payload, NEXT_TRY);
    return helpers.failOrTryNextSource(payload, job, "download is missing its file");
  }
  const shared = () =>
    Boolean(payload.pendingId) &&
    otherUsers(source.id, String(payload.pendingId), new Set([job.id]));
  const validation = await validateSourceDownloadFile(
    payload,
    source,
    resolvedTrack,
    candidate,
    filePath,
  );
  if (!isPipelinePayloadActive(payload)) {
    await discardSourceWork(payload, source);
    return null;
  }
  const inPlace = Boolean(payload.importedFiles);
  const rejection = fileRejection(validation, source, payload.review);
  if (rejection) {
    return handleRejectedFinalizedFile({
      payload,
      source,
      job,
      helpers,
      candidate,
      directory,
      filePath,
      inPlace,
      shared,
      validation: rejection,
    });
  }
  const inactiveOwner = deferForInactiveOwner(payload, job);
  if (inactiveOwner) return inactiveOwner;
  return commitValidatedDownload({
    payload,
    source,
    job,
    candidate,
    resolvedTrack,
    filePath,
    inPlace,
    shared,
    quality: validation.quality,
  });
}

function handleSearchPhase(
  payload: SourcePayload,
  source: DownloadSource,
  helpers: SourceHelpers,
  job: DownloadJob | null | undefined,
  album: boolean,
) {
  if (!album && source.tracks) return handleSearch(payload, source, source.tracks, helpers);
  if (source.albums) return handleAlbumSearch(payload, source, source.albums, helpers);
  return job
    ? helpers.failOrTryNextSource(
        payload,
        job,
        album ? "can't download albums" : "can't download tracks",
      )
    : null;
}

function dispatchSourcePhase(
  payload: SourcePayload,
  source: DownloadSource,
  helpers: SourceHelpers,
  job: DownloadJob | null | undefined,
  album: boolean,
) {
  if (payload.phase === "search") return handleSearchPhase(payload, source, helpers, job, album);
  if (payload.phase === "download") return handleDownload(payload, source, helpers);
  if (payload.phase === "poll") return handlePoll(payload, source, helpers);
  if (payload.phase === "finalize") {
    return album ? handleAlbumFinalize(payload, source) : handleFinalize(payload, source, helpers);
  }
  throw new Error(`Unknown download source phase: ${payload.phase}`);
}

export async function processSourcePipelinePayload(
  payload: SourcePayload,
  source: DownloadSource,
  helpers: SourceHelpers,
) {
  if (!isPipelinePayloadActive(payload)) {
    await discardSourceWork(payload, source);
    return null;
  }
  const album = payload.albumGrab === true;
  const job = downloadTracker.getJob(payload.jobId);
  const finished = !job || job.status === "failed" || job.status === "done";
  if (finished && !album && payload.phase !== "search") {
    await discardSourceWork(payload, source, {
      imported: job?.status === "done" && payload.phase === "finalize",
    });
    return null;
  }
  return dispatchSourcePhase(payload, source, helpers, job, album);
}
