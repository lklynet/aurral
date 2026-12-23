import { constants } from "fs";
import { randomUUID } from "node:crypto";
import fs from "fs/promises";
import path from "path";
import { resolveAurralDataDir } from "../../config/data-dir.ts";
import { parseFile } from "../musicMetadata.ts";
import { downloadTracker, linksLibraryFileIntoFlow, type DownloadJob } from "./downloadTracker.ts";
import { isDownloadJobCancelled, restoreDownloadJobCancellations } from "./downloadCancellation.ts";
import { withDownloadImportLock } from "./downloadLocks.ts";
import { canLinkLibraryFile, whileImportingTrack } from "./linkLibraryFile.ts";
import { discardReviewFile } from "./reviewFiles.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import { buildTrackDestination, isPathInsideRoot, resolveDownloadRoot } from "../downloadPaths.ts";
import {
  buildTrackFileName,
  commitDownloadedFile,
  joinUnderRoot,
  sanitizePathPart,
  writeImportedFileMetadata,
} from "../downloadUtils.ts";
import { recordPipelineJobSuccess, refreshCompletedPipelinePlaylist } from "../pipelineHelpers.ts";
import { classifyQualityJob } from "../qualityProfileService.ts";
import { isAurralOwnedPath, validateParsedQuality } from "../qualityProfile.ts";
import { finalizeQualityUpgradeSuccess } from "../qualityUpgradeOutcome.ts";
import {
  formatBrowseDisplayPath,
  getFilesystemBrowseRoots,
  resolveBrowseParent,
  resolveExistingBrowsePath,
} from "../downloadFolderConfig.ts";
import { AUDIO_EXTENSIONS } from "../libraryFileScanner.ts";
import { ALBUM_IMAGE_EXTENSIONS } from "../libraryFiles/fileTransfer.ts";
import { resolveLocalPath } from "../pathMappings.ts";
import { asAppError } from "../../../lib/errors.ts";
import { logger, safeLogDiagnostic } from "../logger.ts";

// A missing track can be filled with an audio file from anywhere Aurral can
// read, such as a folder another app also uses. Aurral copies the file into the
// Library like a download, tags it, and leaves the original where it is. The
// album art beside it, such as cover.jpg, comes along the same way.

export type ManualImportMode = "missing" | "replacement" | "review";

export type ImportDiskFileResult =
  | { ok: true; path: string }
  | { ok: false; status: 400 | 404 | 409; error: string };

export const resolveManualUploadDir = () =>
  path.join(resolveAurralDataDir(), "_staging", "manual-uploads");

const isAudioFile = (filePath: string) =>
  AUDIO_EXTENSIONS.has(path.extname(filePath).toLowerCase());

function isReplaceableDoneJob(job: DownloadJob | null | undefined): job is DownloadJob {
  return Boolean(
    job &&
    job.status === "done" &&
    !job.upgradeForJobId &&
    isAurralOwnedPath(job.finalPath) &&
    !linksLibraryFileIntoFlow(job) &&
    !downloadTracker.findActiveUpgradeJob(job) &&
    !downloadTracker.hasActiveLocalReplacement(job),
  );
}

function isReviewImportableJob(
  job: DownloadJob | null | undefined,
  blockedAt: number | null,
): job is DownloadJob {
  if (!job || job.status !== "blocked") return false;
  if (blockedAt != null && job.completedAt !== blockedAt) return false;
  if (job.upgradeForJobId && downloadTracker.getJob(job.upgradeForJobId)?.status !== "done") {
    return false;
  }
  return true;
}

function canImportForMode(
  job: DownloadJob | null | undefined,
  mode: ManualImportMode,
  blockedAt: number | null,
): job is DownloadJob {
  if (mode === "replacement") return isReplaceableDoneJob(job);
  if (mode === "review") return isReviewImportableJob(job, blockedAt);
  return canLinkLibraryFile(job);
}

function modeIneligibleError(mode: ManualImportMode) {
  if (mode === "replacement") return "Only a completed Library track can be replaced from a file";
  if (mode === "review") return "That track is no longer waiting for review";
  return "Only a missing track can be imported from a file";
}

// The folders and audio files in one folder under the storage paths Aurral may
// browse, for picking a file to import.
export async function listDiskFiles(requestedPath: unknown) {
  const roots = getFilesystemBrowseRoots();
  if (!roots.length) {
    throw new Error("No browsable storage path is available. Mount a shared folder into Aurral.");
  }
  const current = resolveExistingBrowsePath(requestedPath, roots);
  if (!current) throw new Error("No browsable storage path is available.");
  const parent = resolveBrowseParent(current, roots);
  const entries = (await fs.readdir(current, { withFileTypes: true }))
    .filter((entry) => !entry.name.startsWith("."))
    .filter((entry) => entry.isDirectory() || (entry.isFile() && isAudioFile(entry.name)))
    .map((entry) => ({
      name: entry.name,
      path: path.resolve(current, entry.name),
      kind: entry.isDirectory() ? ("folder" as const) : ("file" as const),
    }))
    .sort(
      (left, right) =>
        Number(left.kind === "file") - Number(right.kind === "file") ||
        left.name.localeCompare(right.name, undefined, { numeric: true }),
    );
  return { path: current, displayPath: formatBrowseDisplayPath(current), parent, roots, entries };
}

type DiskEntry = { name: string; kind: "folder" | "file" };

const SEARCH_LIMIT = 50;
const SEARCH_MAX_TERMS = 6;
const SEARCH_MAX_DEPTH = 5;
const SEARCH_BUDGET_MS = 2_000;
const SEARCH_CONCURRENCY = 8;
const FOLDER_CACHE_MS = 60_000;
const FOLDER_CACHE_MAX = 20_000;

// Typing a search reads the same folders again for each word, and network
// storage makes every read slow, so recent reads are kept for a minute.
const folderCache = new Map<string, { readAt: number; entries: DiskEntry[] }>();

async function readFolder(folder: string): Promise<DiskEntry[]> {
  const cached = folderCache.get(folder);
  if (cached && Date.now() - cached.readAt < FOLDER_CACHE_MS) return cached.entries;
  const entries = (await fs.readdir(folder, { withFileTypes: true }))
    .filter((entry) => !entry.name.startsWith("."))
    .filter((entry) => entry.isDirectory() || (entry.isFile() && isAudioFile(entry.name)))
    .map((entry) => ({
      name: entry.name,
      kind: entry.isDirectory() ? ("folder" as const) : ("file" as const),
    }));
  folderCache.delete(folder);
  folderCache.set(folder, { readAt: Date.now(), entries });
  if (folderCache.size > FOLDER_CACHE_MAX) {
    const oldestKey = folderCache.keys().next().value;
    if (oldestKey !== undefined) folderCache.delete(oldestKey);
  }
  return entries;
}

async function waitUntilBudget<T>(
  operation: Promise<T>,
  remainingMs: number,
  signal?: AbortSignal,
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  if (signal?.aborted || remainingMs <= 0) return { timedOut: true };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      operation.then((value) => ({ timedOut: false as const, value })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), remainingMs);
        if (signal) {
          onAbort = () => resolve({ timedOut: true });
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

const foldText = (value: string) => value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

type DiskSearchMatch = {
  name: string;
  path: string;
  kind: DiskEntry["kind"];
  location: string;
  depth: number;
  score: number;
};

type PendingDiskFolder = { folder: string; relative: string; depth: number };

function scoreDiskTerm(words: string[], foldedName: string, term: string) {
  if (words.includes(term)) return 3;
  if (words.some((word) => word.startsWith(term))) return 2;
  return foldedName.includes(term) ? 1 : 0;
}

function collectSearchFolderMatches(
  item: PendingDiskFolder,
  entries: DiskEntry[],
  terms: string[],
  matches: DiskSearchMatch[],
  next: PendingDiskFolder[],
) {
  const { folder, relative, depth } = item;
  for (const entry of entries) {
    const entryRelative = relative ? `${relative}/${entry.name}` : entry.name;
    const foldedName = foldText(entry.name);
    const foldedPath = foldText(entryRelative);
    const words = foldedName.split(/[^\p{L}\p{N}]+/u);
    const score = terms.reduce((total, term) => total + scoreDiskTerm(words, foldedName, term), 0);
    if (score > 0 && terms.every((term) => foldedPath.includes(term))) {
      matches.push({
        name: entry.name,
        path: path.join(folder, entry.name),
        kind: entry.kind,
        location: relative,
        depth,
        score,
      });
    }
    if (entry.kind === "folder" && depth + 1 < SEARCH_MAX_DEPTH) {
      next.push({
        folder: path.join(folder, entry.name),
        relative: entryRelative,
        depth: depth + 1,
      });
    }
  }
}

function applySettledDiskSearchBatch(
  batch: PendingDiskFolder[],
  listings: PromiseSettledResult<DiskEntry[]>[],
  terms: string[],
  matches: DiskSearchMatch[],
  next: PendingDiskFolder[],
) {
  let complete = true;
  for (const [batchIndex, item] of batch.entries()) {
    const listing = listings[batchIndex];
    if (!listing) continue;
    if (listing.status === "rejected" && item.depth === 0) throw listing.reason;
    if (listing.status === "rejected") {
      complete = false;
      continue;
    }
    collectSearchFolderMatches(item, listing.value, terms, matches, next);
  }
  return complete;
}

async function runDiskSearchLevel(
  pending: PendingDiskFolder[],
  terms: string[],
  matches: DiskSearchMatch[],
  deadline: number,
  signal?: AbortSignal,
) {
  const next: PendingDiskFolder[] = [];
  let complete = true;
  for (let index = 0; index < pending.length; index += SEARCH_CONCURRENCY) {
    if (signal?.aborted || Date.now() >= deadline || matches.length >= SEARCH_LIMIT * 4) {
      return { next: [] as PendingDiskFolder[], complete: false };
    }
    const batch = pending.slice(index, index + SEARCH_CONCURRENCY);
    const settled = await waitUntilBudget(
      Promise.allSettled(batch.map(({ folder }) => readFolder(folder))),
      deadline - Date.now(),
      signal,
    );
    if (settled.timedOut) {
      return { next: [] as PendingDiskFolder[], complete: false };
    }
    if (!applySettledDiskSearchBatch(batch, settled.value, terms, matches, next)) {
      complete = false;
    }
  }
  return { next, complete };
}

// Finds folders and audio files under a folder by name, best match first.
// Every word must appear in the path below the folder, and at least one in the
// entry's own name, so "lanterns night drive" finds the album folder
// "The Lanterns/Night Drive" but not every track inside it. A whole word in the
// name ranks above the start of a word, which ranks above any part of one, so
// "pow" finds "Pow Pow" before "Power". The search stops at
// a time budget, so a huge or slow folder still answers quickly.
export async function searchDiskFiles(requestedPath: unknown, query: string, signal?: AbortSignal) {
  const roots = getFilesystemBrowseRoots();
  const base = roots.length ? resolveExistingBrowsePath(requestedPath, roots) : null;
  if (!base) throw new Error("No browsable storage path is available.");
  const terms = [...new Set(foldText(query).split(/\s+/).filter(Boolean))].slice(
    0,
    SEARCH_MAX_TERMS,
  );
  const deadline = Date.now() + SEARCH_BUDGET_MS;
  const matches: DiskSearchMatch[] = [];
  let pending: PendingDiskFolder[] = terms.length ? [{ folder: base, relative: "", depth: 0 }] : [];
  let complete = true;
  while (pending.length) {
    const level = await runDiskSearchLevel(pending, terms, matches, deadline, signal);
    if (!level.complete) complete = false;
    pending = level.next;
  }
  matches.sort(
    (left, right) =>
      right.score - left.score ||
      left.depth - right.depth ||
      Number(left.kind === "file") - Number(right.kind === "file") ||
      left.name.localeCompare(right.name, undefined, { numeric: true }),
  );
  return {
    path: base,
    displayPath: formatBrowseDisplayPath(base),
    complete: complete && matches.length <= SEARCH_LIMIT,
    entries: matches.slice(0, SEARCH_LIMIT).map(({ name, path: entryPath, kind, location }) => ({
      name,
      path: entryPath,
      kind,
      location,
    })),
  };
}

// More images than this in the source folder means it is not one album's
// folder, so none are copied.
const MAX_ALBUM_IMAGES = 10;

// Copies the album art in a track's source folder into its Library folder,
// like a Library ingest does. Images already in the Library folder are kept.
export async function copyAlbumImages(sourceDir: string, targetDir: string) {
  const entries = await fs.readdir(sourceDir, { withFileTypes: true }).catch(() => []);
  const images = entries.filter(
    (entry) =>
      entry.isFile() &&
      !entry.name.startsWith(".") &&
      ALBUM_IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase()),
  );
  if (images.length > MAX_ALBUM_IMAGES) return [];
  const copied: string[] = [];
  for (const image of images) {
    try {
      await fs.copyFile(
        path.join(sourceDir, image.name),
        path.join(targetDir, image.name),
        constants.COPYFILE_EXCL,
      );
      copied.push(image.name);
    } catch (error) {
      if (asAppError(error)?.code === "EEXIST") continue;
      logger.warn("downloads", "Could not copy album art for an imported file", {
        file: path.join(sourceDir, image.name),
        reason: safeLogDiagnostic(error),
      });
    }
  }
  return copied;
}

export async function validateDiskFilePath(requestedPath: string): Promise<ImportDiskFileResult> {
  const raw = String(requestedPath || "").trim();
  if (!raw || !path.isAbsolute(raw)) {
    return { ok: false, status: 400, error: "Enter the full path of the file." };
  }
  // A path as another app sees it is mapped to Aurral's through the path mappings.
  const sourcePath = path.resolve(resolveLocalPath(raw));
  const stat = await fs.stat(sourcePath).catch(() => null);
  if (stat?.isDirectory()) {
    return { ok: false, status: 400, error: "That path is a folder. Choose an audio file." };
  }
  if (!stat?.isFile()) {
    return {
      ok: false,
      status: 404,
      error: "Aurral cannot find that file. Check the path, or add a path mapping for it.",
    };
  }
  if (!isAudioFile(sourcePath)) {
    return { ok: false, status: 400, error: "Choose an audio file." };
  }
  const downloadRoot = path.resolve(resolveDownloadRoot());
  if (isPathInsideRoot(sourcePath, downloadRoot)) {
    return {
      ok: false,
      status: 409,
      error:
        "That file is already in the Library folder. Choose the file from the Library tab instead.",
    };
  }
  return { ok: true, path: sourcePath };
}

async function validateUploadedFilePath(stagedPath: string): Promise<ImportDiskFileResult> {
  const raw = String(stagedPath || "").trim();
  if (!raw || !path.isAbsolute(raw)) {
    return { ok: false, status: 400, error: "Invalid uploaded file." };
  }
  const sourcePath = path.resolve(raw);
  const uploadDir = path.resolve(resolveManualUploadDir());
  if (!isPathInsideRoot(sourcePath, uploadDir)) {
    return { ok: false, status: 400, error: "Invalid uploaded file." };
  }
  const stat = await fs.stat(sourcePath).catch(() => null);
  if (!stat?.isFile()) {
    return { ok: false, status: 404, error: "Uploaded file is no longer available." };
  }
  if (!isAudioFile(sourcePath)) {
    return { ok: false, status: 400, error: "Choose an audio file." };
  }
  return { ok: true, path: sourcePath };
}

type ImportAudioOptions = {
  mode?: ManualImportMode;
  blockedAt?: number | null;
};

async function commitMissingImport(params: {
  job: DownloadJob;
  sourcePath: string;
  finalPath: string;
  playlistId: string;
  preserveSource: boolean;
  copyAdjacentArt: boolean;
  quality: ReturnType<typeof validateParsedQuality>["quality"];
}) {
  const { job, sourcePath, finalPath, playlistId, preserveSource, copyAdjacentArt, quality } =
    params;
  return withDownloadImportLock(playlistId, async () => {
    const current = downloadTracker.getJob(job.id);
    if (
      !canLinkLibraryFile(current) ||
      (current.playlistId || current.playlistType) !== playlistId ||
      (current.status !== "cancelled" && isDownloadJobCancelled(current.id))
    ) {
      return null;
    }
    if (current.status === "cancelled") restoreDownloadJobCancellations([current.id]);
    return whileImportingTrack(current.id, async () => {
      const committed = await commitDownloadedFile(sourcePath, finalPath, { preserveSource });
      if (copyAdjacentArt) await copyAlbumImages(path.dirname(sourcePath), path.dirname(committed));
      await writeImportedFileMetadata(committed, current, {
        source: "manual-import",
        jobId: job.id,
      });
      await recordPipelineJobSuccess({
        downloadTracker,
        job: current,
        committedFinalPath: committed,
        quality,
      });
      return committed;
    });
  });
}

async function commitReplacementImport(params: {
  job: DownloadJob;
  sourcePath: string;
  finalPath: string;
  playlistId: string;
  preserveSource: boolean;
  copyAdjacentArt: boolean;
  quality: ReturnType<typeof validateParsedQuality>["quality"];
}) {
  const { job, sourcePath, finalPath, playlistId, preserveSource, copyAdjacentArt, quality } =
    params;
  return withDownloadImportLock(playlistId, async () => {
    const current = downloadTracker.getJob(job.id);
    if (!isReplaceableDoneJob(current)) return null;
    // Do not insert a pending replacement row in SQLite for a synchronous local
    // import: a restart mid-copy would otherwise leave an undispatched row that
    // permanently blocks future replacements.
    const replacementJob = {
      ...current,
      id: randomUUID(),
      upgradeForJobId: current.id,
      manualReplacementSearch: true,
      downloadSource: null,
      downloadClient: null,
    };
    return downloadTracker.withLocalReplacementReservation(current, () =>
      whileImportingTrack(current.id, async () => {
        let committed: string | null = null;
        try {
          committed = await commitDownloadedFile(sourcePath, finalPath, { preserveSource });
          if (copyAdjacentArt) {
            await copyAlbumImages(path.dirname(sourcePath), path.dirname(committed));
          }
          await writeImportedFileMetadata(committed, current, {
            source: "manual-import",
            jobId: replacementJob.id,
          });
          await finalizeQualityUpgradeSuccess(replacementJob, committed, quality);
          return committed;
        } catch (error) {
          if (committed && path.resolve(committed) !== path.resolve(current.finalPath ?? "")) {
            await fs.rm(committed, { force: true }).catch(() => {});
          }
          throw error;
        }
      }),
    );
  });
}

async function commitReviewImport(params: {
  job: DownloadJob;
  blockedAt: number | null;
  sourcePath: string;
  downloadRoot: string;
  preserveSource: boolean;
  copyAdjacentArt: boolean;
  quality: ReturnType<typeof validateParsedQuality>["quality"];
}) {
  const { job, blockedAt, sourcePath, downloadRoot, preserveSource, copyAdjacentArt, quality } =
    params;
  const playlistId = job.playlistId || job.playlistType;
  return withDownloadImportLock(playlistId, async () => {
    const current = downloadTracker.getJob(job.id);
    if (!isReviewImportableJob(current, blockedAt)) return null;
    const target = current.upgradeForJobId
      ? downloadTracker.getJob(current.upgradeForJobId)
      : current;
    if (!target) return null;
    const targetPlaylistId = target.playlistId || target.playlistType;
    const destination = buildTrackDestination(
      targetPlaylistId,
      sanitizePathPart(target.artistName, "Unknown Artist"),
      sanitizePathPart(target.albumName, "Unknown Album"),
      {
        ephemeral: Boolean(flowPlaylistConfig.getFlow(targetPlaylistId)),
        root: downloadRoot,
        album: target,
      },
    );
    const finalPath = path.join(
      joinUnderRoot(downloadRoot, destination),
      buildTrackFileName(target, path.extname(sourcePath).toLowerCase()),
    );
    return whileImportingTrack(current.id, async () => {
      const committed = await commitDownloadedFile(sourcePath, finalPath, { preserveSource });
      if (copyAdjacentArt) await copyAlbumImages(path.dirname(sourcePath), path.dirname(committed));
      await writeImportedFileMetadata(committed, target, {
        source: "manual-import",
        jobId: current.id,
      });
      if (current.upgradeForJobId) {
        await finalizeQualityUpgradeSuccess(current, committed, quality);
      } else {
        await recordPipelineJobSuccess({
          downloadTracker,
          job: current,
          committedFinalPath: committed,
          quality,
        });
      }
      await discardReviewFile(current);
      return { committed, upgraded: Boolean(current.upgradeForJobId) };
    });
  });
}

async function commitImportedFileByMode(params: {
  mode: ManualImportMode;
  job: DownloadJob;
  blockedAt: number | null;
  sourcePath: string;
  finalPath: string;
  downloadRoot: string;
  playlistId: string;
  preserveSource: boolean;
  copyAdjacentArt: boolean;
  quality: ReturnType<typeof validateParsedQuality>["quality"];
}) {
  if (params.mode === "replacement") {
    return { committedPath: await commitReplacementImport(params), needsFollowUp: false };
  }
  if (params.mode === "review") {
    const result = await commitReviewImport(params);
    return {
      committedPath: result?.committed ?? null,
      needsFollowUp: Boolean(result && !result.upgraded),
    };
  }
  return { committedPath: await commitMissingImport(params), needsFollowUp: true };
}

async function importAudioFileToJob(
  jobId: string,
  sourcePath: string,
  {
    mode = "missing",
    blockedAt = null,
    preserveSource,
    copyAdjacentArt,
    origin,
  }: ImportAudioOptions & {
    preserveSource: boolean;
    copyAdjacentArt: boolean;
    origin: "disk" | "upload";
  },
): Promise<ImportDiskFileResult> {
  const job = downloadTracker.getJob(jobId);
  if (!job) return { ok: false, status: 404, error: "Track not found" };
  if (!canImportForMode(job, mode, blockedAt)) {
    return { ok: false, status: 409, error: modeIneligibleError(mode) };
  }
  const downloadRoot = path.resolve(resolveDownloadRoot());

  let parsed;
  try {
    parsed = await parseFile(sourcePath, { duration: true });
  } catch {
    return { ok: false, status: 409, error: "That file is not readable audio." };
  }
  // A file you choose skips the title and artist checks, like a manual
  // download, but its quality must be known.
  const quality = validateParsedQuality(parsed, sourcePath, { manualSelection: true });
  if (!quality.valid) {
    return { ok: false, status: 409, error: "Aurral cannot tell the quality of that file." };
  }

  const playlistId = job.playlistId || job.playlistType;
  const destination = buildTrackDestination(
    playlistId,
    sanitizePathPart(job.artistName, "Unknown Artist"),
    sanitizePathPart(job.albumName, "Unknown Album"),
    { ephemeral: Boolean(flowPlaylistConfig.getFlow(playlistId)), root: downloadRoot, album: job },
  );
  const finalPath = path.join(
    joinUnderRoot(downloadRoot, destination),
    buildTrackFileName(job, path.extname(sourcePath).toLowerCase()),
  );

  const { committedPath, needsFollowUp } = await commitImportedFileByMode({
    mode,
    job,
    blockedAt,
    sourcePath,
    finalPath,
    downloadRoot,
    playlistId,
    preserveSource,
    copyAdjacentArt,
    quality: quality.quality,
  });

  if (!committedPath) {
    return { ok: false, status: 409, error: "The track changed. Reload and try again." };
  }
  if (needsFollowUp) {
    try {
      await classifyQualityJob(downloadTracker.getJob(job.id));
      await refreshCompletedPipelinePlaylist(job);
    } catch (error) {
      logger.warn("downloads", "Imported a file for a track but its follow-up failed", {
        jobId: job.id,
        reason: safeLogDiagnostic(error),
      });
    }
  }
  logger.info(
    "downloads",
    origin === "upload"
      ? "Imported an uploaded file for a track"
      : "Imported a file from disk for a track",
    {
      jobId: job.id,
      mode,
      source: sourcePath,
      path: committedPath,
    },
  );
  return { ok: true, path: committedPath };
}

export async function importDiskFileToJob(
  jobId: string,
  requestedPath: string,
  options: ImportAudioOptions = {},
): Promise<ImportDiskFileResult> {
  const mode = options.mode ?? "missing";
  const blockedAt = options.blockedAt ?? null;
  const job = downloadTracker.getJob(jobId);
  if (!job) return { ok: false, status: 404, error: "Track not found" };
  if (!canImportForMode(job, mode, blockedAt)) {
    return { ok: false, status: 409, error: modeIneligibleError(mode) };
  }
  const validation = await validateDiskFilePath(requestedPath);
  if (!validation.ok) return validation;
  return importAudioFileToJob(jobId, validation.path, {
    mode,
    blockedAt,
    preserveSource: true,
    copyAdjacentArt: true,
    origin: "disk",
  });
}

export async function importUploadedFileToJob(
  jobId: string,
  stagedPath: string,
  options: ImportAudioOptions = {},
): Promise<ImportDiskFileResult> {
  const mode = options.mode ?? "missing";
  const blockedAt = options.blockedAt ?? null;
  const job = downloadTracker.getJob(jobId);
  if (!job) return { ok: false, status: 404, error: "Track not found" };
  if (!canImportForMode(job, mode, blockedAt)) {
    return { ok: false, status: 409, error: modeIneligibleError(mode) };
  }
  const validation = await validateUploadedFilePath(stagedPath);
  if (!validation.ok) return validation;
  return importAudioFileToJob(jobId, validation.path, {
    mode,
    blockedAt,
    preserveSource: false,
    copyAdjacentArt: false,
    origin: "upload",
  });
}
