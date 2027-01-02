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
  writeImportedFileMetadata,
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
  albumMatchText,
  parseListingTitle,
  titleMatchText,
  isSameCoreAlbum,
} from "../trackMatching/nativeMatcher.ts";
import { buildTrackRequest } from "../trackMatching/trackIdentity.ts";
import { inOtherScript } from "../trackMatching/titleText.ts";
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
  delaySeconds?: number;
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
const cleanup = (directory: string) =>
  fs.rm(directory, { recursive: true, force: true }).catch(() => {});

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
  downloadTracker.getJob(job.id) &&
  (job.status === "done"
    ? downloadTracker.leadsQueuedAlbumGrab(job.id)
    : job.status === "downloading" && !downloadTracker.isAlbumGrabFollower(job.id));

const otherUsers = (sourceId: string, pendingId: string, except: ReadonlySet<string>) =>
  downloadTracker
    .getByDownloadClientId(pendingId)
    .some((job) => !except.has(job.id) && usesDownload(job, sourceId, pendingId));

// One queued step of a download, with the job and source it belongs to.
class Step {
  readonly payload: SourcePayload;
  readonly source: DownloadSource;
  readonly job: DownloadJob;
  readonly helpers: SourceHelpers;

  constructor(
    payload: SourcePayload,
    source: DownloadSource,
    job: DownloadJob,
    helpers: SourceHelpers,
  ) {
    this.payload = payload;
    this.source = source;
    this.job = job;
    this.helpers = helpers;
  }

  with(fields: Partial<SourcePayload>) {
    return new Step({ ...this.payload, ...fields }, this.source, this.job, this.helpers);
  }

  get isAlbum() {
    return this.payload.albumGrab === true;
  }

  get takesAlbum() {
    return this.isAlbum || !this.source.tracks;
  }

  // One track taken from an album download.
  get fromAlbum() {
    return !this.isAlbum && this.takesAlbum;
  }

  get candidate() {
    return getPayloadCandidate(this.payload) ?? null;
  }

  get track() {
    return resolveTrack(this.payload, this.job);
  }

  get upgrade(): Upgrade {
    if (this.payload.upgrade !== true) return null;
    return {
      currentTier: downloadTracker.getJob(this.payload.upgradeForJobId)?.qualityTier ?? null,
    };
  }

  get isActive() {
    return isPipelinePayloadActive(this.payload);
  }

  // Whether another job still takes files from this step's download.
  get isShared() {
    const { pendingId } = this.payload;
    return (
      Boolean(pendingId) && otherUsers(this.source.id, pendingId ?? "", new Set([this.job.id]))
    );
  }

  get filesDir() {
    const { pendingId } = this.payload;
    return pendingId ? handoverDir(this.source, pendingId) : stagingDir(this.source, this.job.id);
  }

  get counted() {
    return this.with({ albumDownloads: Number(this.payload.albumDownloads || 0) + 1 });
  }

  deniedKey(id = this.candidate?.raw.id) {
    return id && this.fromAlbum ? `album:${id}` : id;
  }

  deny() {
    downloadTracker.recordDeniedSource(this.job.id, this.source.id, this.deniedKey());
  }

  describe(fields: Parameters<typeof downloadTracker.updateDownloadMetadata>[1]) {
    const { id } = this.source;
    downloadTracker.updateDownloadMetadata(this.job.id, {
      downloadSource: id,
      downloadClient: id,
      ...fields,
    });
  }

  discard(options?: Parameters<typeof discardSourceWork>[2]) {
    return discardSourceWork(this.payload, this.source, options);
  }

  fail(reason: string, details?: Record<string, number>) {
    return this.helpers.failOrTryNextSource(this.payload, this.job, reason, details);
  }

  async reject(reason: string) {
    this.deny();
    await this.discard();
    return this.nextOrFail(reason);
  }

  // A track job takes at most two albums from a source before it moves on, so
  // one track never spends an indexer's grabs on a whole search.
  nextOrFail(reason: string) {
    const spent =
      this.fromAlbum && Number(this.payload.albumDownloads || 0) >= MAX_TRACK_ALBUM_DOWNLOADS;
    return hasNextCandidate(this.payload) && !spent
      ? buildNextCandidatePayload(this.payload, NEXT_TRY)
      : this.fail(reason);
  }
}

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

function startSearch(step: Step) {
  downloadTracker.setDownloading(step.job.id);
  step.describe({});
  recordTrackJobSearching(downloadTracker.getJob(step.job.id));
}

// The results of a search, or why it failed.
async function searched<T>(search: () => T[] | Promise<T[]>) {
  try {
    return await search();
  } catch (error) {
    if (error instanceof DownloadSourceError) return error.message;
    throw error;
  }
}

const withCandidates = (payload: SourcePayload, candidates: SourceCandidate[]) => ({
  ...payload,
  phase: "download",
  candidates,
  candidateIndex: 0,
});

async function handleAlbumSearch(step: Step, albums: NonNullable<DownloadSource["albums"]>) {
  const { payload, source, job } = step;
  startSearch(step);
  const release = await attemptRelease(payload, job);
  const denied = deniedAlbumSources([job, ...albumGrabJobs(payload)], source.id);
  const results = await searched(() =>
    albums.search(albumOf(release, job), {
      upgrade: step.upgrade,
      track: step.fromAlbum ? step.track : null,
      denied: new Set([...denied].map((key) => key.replace(/^album:/, ""))),
      release,
    }),
  );
  if (typeof results === "string") return step.fail(`album search failed: ${results}`);
  const candidates = results
    .filter((result) => !denied.has(`album:${result.id}`.toLowerCase()))
    .slice(0, MAX_ALBUM_CANDIDATES)
    .map((result) => ({ raw: result, resolvedAlbumName: result.title, releaseVerified: false }));
  return candidates.length === 0
    ? step.fail("No matching album in the search results")
    : withCandidates(payload, candidates);
}

function exactSourceSearchRequest(track: Step["track"], exact: TrackResult) {
  return buildTrackRequest({
    artistName: exact.artist || track.artistName,
    trackName: exact.title || track.trackName,
    albumName: exact.album || null,
    durationMs: track.durationMs,
  });
}

async function handleSearch(step: Step, tracks: NonNullable<DownloadSource["tracks"]>) {
  const { payload, source, job, track } = step;
  startSearch(step);
  const denied = new Set(
    (job.deniedRemoteSources ?? []).filter(([id]) => id === source.id).map(([, id]) => id),
  );
  const results = await searched(() =>
    tracks.search(track, {
      upgrade: step.upgrade,
      denied,
      ephemeral: String(payload.destination || "").startsWith(`${AURRAL_FLOWS_DIR}/`),
    }),
  );
  if (typeof results === "string") return step.fail(`search failed: ${results}`);
  const exactResult = track.sourceVideoId
    ? results.find((result) => result.id === track.sourceVideoId)
    : undefined;
  const evaluation = await buildSourceCandidates({
    source: source.id,
    results: (exactResult ? [exactResult] : results).filter((result) => !denied.has(result.id)),
    request: exactResult ? exactSourceSearchRequest(track, exactResult) : track,
  });
  const candidates = usableEvaluationEntries(evaluation).map(toPipelineCandidate);
  if (candidates.length > 0)
    return { ...withCandidates(payload, candidates), resolvedTrack: track };
  return step.fail(
    formatNoSuitableResultsReason("No suitable search results", evaluation, track.durationMs),
    { rawResultCount: results.length, rankedCount: evaluation.evaluations.length },
  );
}

function trackDownloaded(
  step: Step,
  filePath: string,
  {
    isrcRecordingMbid = null,
    sourceMetadata = null,
    review = null,
  }: Pick<SourcePayload, "isrcRecordingMbid" | "sourceMetadata" | "review">,
) {
  const { candidate, payload } = step;
  if (candidate)
    step.describe({
      releaseGuid: step.deniedKey(),
      releaseTitle: candidate.raw.title,
      remoteFilename: step.fromAlbum ? path.basename(filePath) : candidate.raw.title,
    });
  // A retry can reach finalize without ISRC or source metadata; the previous
  // attempt's identity must not carry over to the new file.
  const identity = { isrcRecordingMbid, sourceMetadata, review };
  return { ...payload, phase: "finalize", candidate, downloadedPath: filePath, ...identity };
}

async function stagedAudioFiles(directory: string) {
  const entries = await fs.readdir(directory, { recursive: true }).catch(() => []);
  const resolved = await Promise.all(
    entries
      .filter(isAudioFile)
      .map((entry) => resolveDownloadedFile(directory, entry).catch(() => null)),
  );
  return resolved.filter((file) => file !== null);
}

const downloadedFiles = (step: Step) =>
  step.payload.importedFiles ?? stagedAudioFiles(step.filesDir);

// Aurral judges the files themselves, as it does for a Usenet release, so a
// track still imports when the file names didn't show which one it is.
async function albumTrackDownloaded(step: Step) {
  const { filePath, isrcRecordingMbid } = await selectVerifiedDownloadedFile({
    request: step.track,
    filePaths: await downloadedFiles(step),
    source: step.source.id,
    options: {
      release: await attemptRelease(step.payload, step.job),
      manualSelection: step.payload.manualSelection === true,
    },
  });
  if (filePath) return trackDownloaded(step, filePath, { isrcRecordingMbid });
  step.deny();
  throw new DownloadSourceError("downloaded an album without the track");
}

const PLACEHOLDER_TRACK_TITLE = /^(?:(?:audio\s*)?track|disc|cd|side|part)\s*[a-z0-9]{1,3}$/iu;
const HASH_FILENAME = /^[0-9a-f]{12,}$/iu;
const isTorrentPreflight = (source: DownloadSource) => source.id === "qbittorrent";

type ListedFile = { path: string; size?: number };
type Listing = {
  audio: ListedFile[];
  results: { user: string; file: string; size?: number }[];
  jobs: DownloadJob[];
  manifest: ReleaseManifest | null;
  albumName: string | null | undefined;
};

function isOpaqueAudioFilename(
  filePath: string,
  requestedTitles: string[],
  album: string | null | undefined,
) {
  const parsed = parseListingTitle(filePath, { album });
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

const hasOpaqueAudioFilenames = ({ audio, albumName }: Listing, requestedTitles: string[]) =>
  audio.some((file) => isOpaqueAudioFilename(file.path, requestedTitles, albumName));

// The listed files that carry the requested tracks. When every audio file is
// clearly named and none matches, the release is rejected before downloading;
// opaque names keep every file so post-download tag checks can decide.
async function matchTorrentFiles({ payload, isAlbum, track }: Step, listing: Listing) {
  const manual = payload.manualSelection === true;
  if (listing.audio.length === 0) {
    if (manual) return [];
    throw new DownloadFailedError("The torrent has no audio files");
  }
  const matched = new Set<string>();
  const unmatchedTitles: string[] = [];
  for (const target of listing.jobs) {
    const request = target.id === payload.jobId ? track : buildResolvedTrack(target);
    const { results } = listing;
    const evaluation = await buildSourceCandidates({ source: "soulseek", results, request });
    const file = usableEvaluationEntries(evaluation)[0]?.candidate.raw.file;
    if (typeof file === "string") matched.add(file);
    else if (request.trackName) unmatchedTitles.push(request.trackName);
  }
  if (matched.size === 0 && !manual && !hasOpaqueAudioFilenames(listing, unmatchedTitles))
    throw new DownloadFailedError(
      `torrent doesn't contain the requested track${isAlbum ? "s" : ""}`,
    );
  return [...matched];
}

function folderContextPrefix({ audio: audioFiles, manifest }: Listing) {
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
  const rootAlbum = albumMatchText(root);
  const expectedAlbum = albumMatchText(album);
  return rootAlbum && rootAlbum === expectedAlbum ? artist : null;
}

function matchTorrentFolder(listing: Listing) {
  const { results, jobs, manifest } = listing;
  const options = { manifest, profile: getQualityProfile() };
  const exact = selectSoulseekAlbumFolder(results, jobs, options).candidates[0];
  if (exact) return exact;
  const partial = selectPartialAlbumFolder(results, jobs, options);
  if (!partial) return null;
  const matchedIds = new Set(partial.files.map((file) => file.jobId));
  const unmatchedTitles = jobs
    .filter((entry) => !matchedIds.has(entry.id))
    .map((entry) => entry.trackName)
    .filter(Boolean);
  const unclear = unmatchedTitles.length > 0 && hasOpaqueAudioFilenames(listing, unmatchedTitles);
  return unclear ? null : partial;
}

function selectTorrentAlbumFolder(listing: Listing) {
  const direct = matchTorrentFolder(listing);
  if (direct) return direct.files.flatMap(({ file }) => file ?? []);
  const prefix = folderContextPrefix(listing);
  if (!prefix) return [];
  const results = listing.results.map((entry) => ({ ...entry, file: `${prefix}/${entry.file}` }));
  const matched = matchTorrentFolder({ ...listing, results });
  return matched?.files.flatMap(({ file }) => file?.slice(prefix.length + 1) ?? []) ?? [];
}

async function pickAlbumFiles(step: Step, listing: Listing) {
  if (isTorrentPreflight(step.source)) {
    const picked = selectTorrentAlbumFolder(listing);
    if (picked.length === 0 && listing.jobs.length > 0 && step.payload.manualSelection !== true)
      await matchTorrentFiles(step, listing);
    return picked;
  }
  const { candidates } = selectSoulseekAlbumFolder(listing.results, listing.jobs, {
    manifest: listing.manifest,
    profile: getQualityProfile(),
  });
  return candidates[0]?.files.flatMap(({ file }) => file ?? []) ?? [];
}

async function pickTrackFiles(step: Step, listing: Listing) {
  if (isTorrentPreflight(step.source)) return matchTorrentFiles(step, listing);
  const evaluation = await buildSourceCandidates({
    source: "soulseek",
    results: listing.results,
    request: step.track,
  });
  const file = usableEvaluationEntries(evaluation)[0]?.candidate.raw.file;
  return typeof file === "string" ? [file] : [];
}

const pickFiles = (step: Step, listing: Listing) =>
  step.isAlbum ? pickAlbumFiles(step, listing) : pickTrackFiles(step, listing);

async function readListing({ payload, source, job, isAlbum }: Step, files: ListedFile[]) {
  const manifest = isAlbum ? await attemptRelease(payload, job) : null;
  return {
    audio: files.filter((file) => isAudioFile(file.path)),
    results: files.map((file) => ({ user: source.id, file: file.path, size: file.size })),
    jobs: isAlbum ? albumGrabJobs(payload) : [job],
    manifest,
    albumName: manifest?.title || job.albumName,
  };
}

const verified = ({ candidates, candidateIndex }: SourcePayload) =>
  candidates?.map((candidate, at) =>
    at === Number(candidateIndex || 0) ? { ...candidate, releaseVerified: true } : candidate,
  );

// Once an album download lists its files, the source keeps only the ones
// Aurral wants, matched by name like a Soulseek listing. A qBittorrent release
// without them is rejected before downloading.
async function keepFiles(step: Step): Promise<SourcePayload> {
  const { payload, source, isAlbum } = step;
  const files = source.albums?.files;
  const id = payload.pendingId;
  if (!files || !id || payload.filesChecked || !step.takesAlbum) return payload;
  const listed = await files.list(id);
  if (!listed) return payload;
  const shared = step.isShared;
  const listing = await readListing(step, listed);
  const picked = await pickFiles(step, listing);
  const all = listed.map((file) => file.path);
  const candidates = isAlbum && picked.length > 0 ? verified(payload) : payload.candidates;
  const wanted = picked.length > 0 ? picked : all;
  if (!isTorrentPreflight(source)) {
    await files.keep({ id, paths: shared ? all : wanted });
    return { ...payload, candidates, filesChecked: true };
  }
  await files.keep({ id, paths: wanted, shared });
  await reopenHandover(handoverDir(source, id));
  return { ...step.counted.payload, candidates, filesChecked: true };
}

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

async function downloadFailed(step: Step, error: DownloadSourceError) {
  const { payload, source, job } = step;
  await step.discard();
  if (!step.isActive) return null;
  if (error instanceof DownloadFailedError) {
    if (step.isAlbum) blockAlbumGrabSource(payload, albumGrabJobs(payload));
    else step.deny();
  }
  logger.warn(source.id, "Download failed", {
    jobId: job.id,
    result: step.candidate?.raw.id ?? null,
    error: error.message,
  });
  return step.nextOrFail(`download failed: ${error.message}`);
}

// A download that runs in Aurral stops once its step is cancelled.
async function whileActive<T>(step: Step, run: (signal: AbortSignal) => Promise<T>) {
  const stop = new AbortController();
  const check = setInterval(() => {
    if (!step.isActive) stop.abort(new DownloadSourceError("the download was cancelled"));
  }, CANCEL_CHECK_MS);
  try {
    return await run(stop.signal);
  } finally {
    clearInterval(check);
  }
}

async function startDownload(step: Step, result: TrackResult) {
  const { payload, job, source, isAlbum } = step;
  const { tracks, albums } = source;
  const directory = stagingDir(source, job.id);
  await cleanup(directory);
  await fs.mkdir(directory, { recursive: true });
  if (!isAlbum && tracks)
    return whileActive(step, (signal) => tracks.download({ result, directory, signal }));
  if (!albums) throw new DownloadSourceError(`can't download ${isAlbum ? "albums" : "tracks"}`);
  const album = await albumQuery(payload, job);
  return whileActive(step, (signal) => albums.download({ result, album, directory, signal }));
}

// Jobs that take the same release from a source share its download. An album
// attempt joins only until the release is handed over, since attempts then
// move its files. Finding the download and claiming its start happen in one
// synchronous step, so after a start fails, one waiting job starts it for the
// others.
const starting = new Map<string, Promise<void>>();

async function joinDownload(step: Step, result: TrackResult) {
  const { source, job } = step;
  const releaseGuid = step.deniedKey(result.id);
  const key = `${source.id}\0${releaseGuid}`;
  const joinable = (entry: DownloadJob) => {
    const pendingId = String(entry.downloadClientId ?? "");
    const handedOver = () => existsSync(path.join(handoverDir(source, pendingId), HANDED_OVER));
    return (
      entry.id !== job.id &&
      usesDownload(entry, source.id, pendingId) &&
      !(step.isAlbum && handedOver())
    );
  };
  for (;;) {
    const running = releaseGuid
      ? downloadTracker.getByReleaseGuid(releaseGuid).find(joinable)
      : undefined;
    if (running?.downloadClientId) return { pendingId: String(running.downloadClientId) };
    const waiting = starting.get(key);
    if (!waiting) {
      const claim = Promise.withResolvers<void>();
      starting.set(key, claim.promise);
      return {
        settle() {
          if (starting.get(key) === claim.promise) starting.delete(key);
          claim.resolve();
        },
      };
    }
    await waiting;
  }
}

const useDownload = (step: Step, { id, title }: TrackResult, pendingId: string) =>
  step.describe({
    downloadClientId: pendingId,
    releaseGuid: step.deniedKey(id),
    releaseTitle: title,
  });

const polling = (step: Step, pendingId: string) =>
  step.with({
    phase: "poll",
    pendingId,
    pollingSince: Date.now(),
    unreadPolls: 0,
    progress: null,
    filesChecked: false,
    delaySeconds: QUICK_POLL_SECONDS[0],
  });

async function finishImmediateDownload(
  step: Step,
  started: Awaited<ReturnType<typeof startDownload>>,
) {
  const { payload, source, job, candidate } = step;
  if (step.isAlbum) return { ...payload, phase: "finalize", candidate, pendingId: null };
  if (step.fromAlbum) return albumTrackDownloaded(step);
  if (!("path" in started) || !started.path)
    throw new DownloadSourceError("returned neither a path nor a pending download");
  const filePath = await resolveDownloadedFile(stagingDir(source, job.id), started.path);
  return trackDownloaded(step, filePath, started);
}

async function keepInitialFiles(step: Step) {
  try {
    return await keepFiles(step);
  } catch (error) {
    if (isTorrentPreflight(step.source) && error instanceof DownloadFailedError) throw error;
    return step.payload;
  }
}

// A cancellation waits while a download is handed to its client, so it finds
// the download and removes it, or fails and can run again. A track source
// without a client downloads the file itself, which isn't waited on.
const waitsForCancellation = ({ source, takesAlbum }: Step) => takesAlbum || Boolean(source.status);

async function runDownload(step: Step, result: TrackResult, onPending?: () => void) {
  const { payload } = step;
  const start = async () => {
    const started = await startDownload(step, result);
    const pendingId = "pending" in started && started.pending ? started.pending : null;
    if (pendingId) useDownload(step, result, pendingId);
    return { started, pendingId };
  };
  let tried = step;
  try {
    const locked = waitsForCancellation(step);
    const handed = locked
      ? await withPipelineCommitLock(payload, start)
      : { cancelled: false as const, result: await start() };
    if (handed.cancelled) return null;
    const { started, pendingId } = handed.result;
    const counted = isTorrentPreflight(step.source) ? step : step.counted;
    tried = counted.with({ pendingId });
    if (!step.isActive) {
      if (!locked || !pendingId || !isPipelinePayloadCancelled(payload)) await tried.discard();
      return null;
    }
    if (!pendingId) return await finishImmediateDownload(counted, started);
    onPending?.();
    return await keepInitialFiles(polling(counted, pendingId));
  } catch (error) {
    if (!(error instanceof DownloadSourceError)) throw error;
    return downloadFailed(tried, error);
  }
}

async function handleDownload(attempt: Step) {
  const step = attempt.with({
    importedFiles: null,
    filedCount: null,
    filedPolls: 0,
    fallbackScanned: false,
  });
  const { source, candidate } = step;
  const result = candidate?.raw;
  if (!v.is(trackResult, result)) return step.fail("No search result to download");
  recordTrackJobDownloading(step.job);
  const joined = source.tracks ? null : await joinDownload(step, result);
  if (joined?.pendingId) {
    if (!step.isActive) return null;
    useDownload(step, result, joined.pendingId);
    return polling(step, joined.pendingId).payload;
  }
  try {
    return await runDownload(step, result, joined?.settle);
  } finally {
    joined?.settle?.();
  }
}

const FILED_NOT_FOUND =
  "finished, but Aurral didn't find the album in a read-only folder. Check that the folder it saves to is in Settings > Library and its files are tagged";

async function finishFiledAlbum(step: Step, importedFiles: string[]) {
  if (importedFiles.length === 0) throw new DownloadSourceError(FILED_NOT_FOUND);
  const { candidate } = step;
  return step.isAlbum
    ? { ...step.payload, importedFiles, phase: "finalize", candidate, pendingId: null }
    : albumTrackDownloaded(step.with({ importedFiles }));
}

// A client that files its own downloads names no files, so Aurral waits until
// its Library index holds the album. A fallback scan covers shares that send
// no file events. A scan can spend a long time on another read-only folder
// after this album is indexed, so the index is checked during a scan too;
// only the fallback scan and give-up poll count wait for the scan to end.
async function waitForFiledAlbum(step: Step) {
  const { payload } = step;
  if (!step.isActive) {
    await step.discard();
    return null;
  }
  const changedPaths = readOnlyFolderPaths();
  if (changedPaths.length === 0) throw new DownloadSourceError(FILED_NOT_FOUND);
  const scanning = isLibraryScanActive();
  let filedPolls = Number(payload.filedPolls || 0);
  const files = filedAlbumFiles(step.job);
  if (files.length >= Number(payload.filedCount) || (!scanning && filedPolls >= FILED_GIVE_UP))
    return finishFiledAlbum(step, files);
  if (!scanning) filedPolls += 1;
  if (Date.now() - Number(payload.pollingSince) >= POLL_LIMIT_MS)
    throw new DownloadSourceError(FILED_NOT_FOUND);
  const scan = !payload.fallbackScanned && filedPolls >= FILED_FALLBACK_SCAN;
  if (scan) scheduleLibraryScan({ changedPaths });
  const fallbackScanned = payload.fallbackScanned === true || scan;
  return { ...payload, phase: "poll", filedPolls, fallbackScanned, delaySeconds: POLL_SECONDS };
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
async function readStatus({ payload, source, filesDir }: Step) {
  if (!source.status) throw new DownloadSourceError("can't report a pending download");
  const { jobId, pendingId } = payload;
  try {
    const since = pollStartedAt(payload);
    return await pendingStatus(source.status, String(pendingId), filesDir, since);
  } catch (error) {
    if (error instanceof DownloadSourceError) throw error;
    const unreadPolls = Number(payload.unreadPolls || 0) + 1;
    if (unreadPolls > MAX_UNREAD_POLLS) throw error;
    if (unreadPolls === 1)
      logger.warn(source.id, "Could not read a download; waiting", {
        jobId,
        pendingId,
        error: error instanceof Error ? error.message : String(error),
      });
    return { unreadPolls };
  }
}

async function downloadFinished(step: Step, status: v.InferOutput<typeof statusResult>) {
  const { payload, candidate, isAlbum, fromAlbum } = step;
  if (status.filed) {
    if (step.job.upgradeForJobId)
      throw new DownloadSourceError("filed an upgrade itself, and Aurral files its own upgrades");
    if (isAlbum || fromAlbum)
      return waitForFiledAlbum(
        step.with({ filedCount: status.filed, filedPolls: 0, fallbackScanned: false }),
      );
  } else if (isAlbum) {
    return { ...payload, phase: "finalize", candidate };
  } else if (status.path) {
    const filePath = await resolveDownloadedFile(step.filesDir, status.path);
    return trackDownloaded(step, filePath, { review: status.review });
  } else if (fromAlbum) {
    return albumTrackDownloaded(step);
  }
  throw new DownloadSourceError("finished a download without its path");
}

async function pollPendingSource(step: Step) {
  const status = await readStatus(step);
  const unread = "unreadPolls" in status;
  const current = step.with({ unreadPolls: unread ? status.unreadPolls : 0 });
  if (!unread && !step.isActive) {
    await step.discard();
    return null;
  }
  if (!unread && status.done) return downloadFinished(current, status);
  if (Date.now() - Number(step.payload.pollingSince) >= POLL_LIMIT_MS)
    throw new DownloadSourceError("didn't finish the download within a day");
  const delaySeconds = unread ? POLL_SECONDS : nextPollSeconds(step.payload);
  return { ...current.payload, phase: "poll", delaySeconds };
}

async function handlePoll(queued: Step) {
  let step = queued.with({ pollingSince: pollStartedAt(queued.payload) });
  try {
    if (step.payload.filedCount) return await waitForFiledAlbum(step);
    step = step.with(await keepFiles(step));
    return await pollPendingSource(step);
  } catch (error) {
    if (!(error instanceof DownloadSourceError)) throw error;
    if (error instanceof DownloadUnlistedError && isQuickPoll(step.payload))
      return { ...step.payload, delaySeconds: nextPollSeconds(step.payload) };
    return downloadFailed(step, error);
  }
}

// The source keeps a download Aurral imported from, so a torrent seeds, and
// removes one Aurral didn't use.
async function handleAlbumFinalize(step: Step) {
  const { payload, source } = step;
  let imported = false;
  const next = await finishAlbumGrab(
    { ...payload, pendingId: null },
    {
      filePaths: await downloadedFiles(step),
      inPlace: Boolean(payload.importedFiles),
      preserveSource: step.isShared,
      source: source.id,
      album: step.candidate?.resolvedAlbumName ?? null,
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
    },
  );
  await step.discard({ imported });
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

const resolveTrackCover = async ({ source, candidate }: Step) =>
  source.tracks?.cover && v.is(trackResult, candidate?.raw)
    ? source.tracks.cover(candidate.raw)
    : null;

// Keeps a file Aurral isn't sure about beside the staging folders until
// someone reviews it.
async function holdFile(step: Step, filePath: string, reason: string | null) {
  const { source, job } = step;
  const heldPath = `${stagingDir(source, job.id)}-held${path.extname(filePath)}`;
  if (step.isShared) await fs.link(filePath, heldPath).catch(() => fs.copyFile(filePath, heldPath));
  else await fs.rename(filePath, heldPath);
  const cover = await resolveTrackCover(step);
  if (cover)
    await writeAudioCover(heldPath, cover.data, cover.format).catch((error: unknown) => {
      logger.info(source.id, "Could not add the cover to a held file", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  await step.discard();
  const heldForReview = holdForReview(job, { source: source.id, sourcePath: heldPath, reason });
  return step
    .with({ pendingId: null, downloadedPath: null, heldForReview })
    .nextOrFail(heldForReview.reason);
}

// A plugin like deemix can fill a track request from another album when its
// service doesn't have the requested release. That file belongs to the album it
// came from, so keep the tags it was delivered with instead of the requested album's.
function keepsDeliveredAlbum({ source, candidate, job }: Step) {
  if (!pluginIdFromSource(source.id)) return false;
  const requested = String(job.albumName || "").trim();
  const delivered = String(candidate?.resolvedAlbumName || "").trim();
  return Boolean(requested && delivered) && !isSameCoreAlbum(delivered, requested);
}

async function importFile(step: Step, filePath: string, quality: Validation["quality"]) {
  const { payload, job, candidate } = step;
  const inPlace = Boolean(payload.importedFiles);
  const cover = inPlace ? null : await resolveTrackCover(step);
  const committed = await withPipelineCommitLock(payload, async () => {
    let committedFinalPath = filePath;
    if (!inPlace) {
      const keepSourceAlbum = keepsDeliveredAlbum(step);
      recordTrackJobMoving(job);
      const finalPath = path.join(
        joinUnderRoot(resolveDownloadRoot(), String(payload.destination || "").trim()),
        buildTrackFileName(job, path.extname(filePath).toLowerCase() || ".flac"),
      );
      const preserveSource = step.isShared;
      committedFinalPath = await commitDownloadedFile(filePath, finalPath, {
        preserveSource,
        job,
      });
      await writeImportedFileMetadata(committedFinalPath, step.track, {
        source: step.source.id,
        jobId: job.id,
        cover,
        keepSourceAlbum,
      });
    }
    await step.discard({ imported: true });
    const album = candidate?.resolvedAlbumName;
    return finalizePipelineJobSuccess({
      downloadTracker,
      job,
      committedFinalPath,
      inPlace,
      album,
      quality,
    });
  });
  if (committed.cancelled) await step.discard();
  return committed.result;
}

type Validation = Awaited<ReturnType<typeof validateDownloadedTrackFile>>;

function validateFile({ payload, source, candidate, track }: Step, filePath: string) {
  return validateDownloadedTrackFile({
    request: track,
    candidate: candidate?.candidate ?? candidate,
    filePath,
    source: source.id,
    options: {
      strict: candidate?.evaluation?.decision !== "accept",
      manualSelection: payload.manualSelection === true,
      exactSource: Boolean(track.sourceVideoId && candidate?.raw.id === track.sourceVideoId),
      isrcRecordingMbid: payload.isrcRecordingMbid ?? null,
      sourceMetadata: payload.sourceMetadata ?? null,
    },
  });
}

async function handleFinalize(step: Step) {
  const { payload, source } = step;
  const filePath = payload.downloadedPath;
  if (!filePath) {
    await step.discard();
    return step.nextOrFail("download is missing its file");
  }
  const { valid, blocked, reason, quality } = await validateFile(step, filePath);
  if (!step.isActive) {
    await step.discard();
    return null;
  }
  // A file that passes Aurral's own checks still waits for review when its source asks for one.
  if (valid && !payload.review)
    return deferForInactiveOwner(payload, step.job) ?? importFile(step, filePath, quality);
  const problem = valid ? `${getSourceLabel(source.id)}: ${payload.review}` : reason;
  if ((valid || blocked) && !payload.heldForReview && !payload.importedFiles)
    return holdFile(step, filePath, problem);
  return step.reject(problem || "download failed track validation");
}

function handleStep(step: Step) {
  const { payload, source, isAlbum } = step;
  switch (payload.phase) {
    case "search":
      if (!isAlbum && source.tracks) return handleSearch(step, source.tracks);
      if (source.albums) return handleAlbumSearch(step, source.albums);
      return step.fail(`can't download ${isAlbum ? "albums" : "tracks"}`);
    case "download":
      return handleDownload(step);
    case "poll":
      return handlePoll(step);
    case "finalize":
      return isAlbum ? handleAlbumFinalize(step) : handleFinalize(step);
    default:
      throw new Error(`Unknown download source phase: ${payload.phase}`);
  }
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
  const job = downloadTracker.getJob(payload.jobId);
  if (job && job.status !== "failed" && job.status !== "done")
    return handleStep(new Step(payload, source, job, helpers));
  if (payload.albumGrab !== true && payload.phase !== "search")
    await discardSourceWork(payload, source, {
      imported: job?.status === "done" && payload.phase === "finalize",
    });
  return null;
}
