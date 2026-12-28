import { constants } from "fs";
import { randomUUID } from "node:crypto";
import fs from "fs/promises";
import path from "path";
import { resolveAurralDataDir } from "../../config/data-dir.ts";
import { parseFile } from "../musicMetadata.ts";
import { downloadTracker, finalPathForJob, type DownloadJob } from "./downloadTracker.ts";
import { isDownloadJobCancelled, restoreDownloadJobCancellations } from "./downloadCancellation.ts";
import { withDownloadImportLock } from "./downloadLocks.ts";
import { canLinkLibraryFile, whileImportingTrack } from "./linkLibraryFile.ts";
import { discardReviewFile } from "./reviewFiles.ts";
import { isPathInsideRoot, resolveDownloadRoot } from "../downloadPaths.ts";
import { commitDownloadedFile, writeImportedFileMetadata } from "../downloadUtils.ts";
import { recordPipelineJobSuccess, refreshCompletedPipelinePlaylist } from "../pipelineHelpers.ts";
import { classifyQualityJob } from "../qualityProfileService.ts";
import { validateParsedQuality } from "../qualityProfile.ts";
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

function canImportForMode(
  job: DownloadJob | null | undefined,
  mode: ManualImportMode,
  blockedAt: number | null,
): job is DownloadJob {
  if (mode !== "review") return canLinkLibraryFile(job, mode);
  if (job?.status !== "blocked" || (blockedAt != null && job.completedAt !== blockedAt)) {
    return false;
  }
  return !job.upgradeForJobId || downloadTracker.getJob(job.upgradeForJobId)?.status === "done";
}

const INELIGIBLE: Record<ManualImportMode, string> = {
  replacement: "Only a completed Library track can be replaced from a file",
  review: "That track is no longer waiting for review",
  missing: "Only a missing track can be imported from a file",
};

type DiskEntry = { name: string; kind: "folder" | "file" };

const browsableEntries = async (folder: string): Promise<DiskEntry[]> =>
  (await fs.readdir(folder, { withFileTypes: true }))
    .filter((entry) => !entry.name.startsWith("."))
    .filter((entry) => entry.isDirectory() || (entry.isFile() && isAudioFile(entry.name)))
    .map((entry) => ({ name: entry.name, kind: entry.isDirectory() ? "folder" : "file" }));

const foldersFirst = (left: DiskEntry, right: DiskEntry) =>
  Number(left.kind === "file") - Number(right.kind === "file") ||
  left.name.localeCompare(right.name, undefined, { numeric: true });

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
  const entries = (await browsableEntries(current))
    .sort(foldersFirst)
    .map((entry) => ({ ...entry, path: path.resolve(current, entry.name) }));
  return { path: current, displayPath: formatBrowseDisplayPath(current), parent, roots, entries };
}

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
  const entries = await browsableEntries(folder);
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

type DiskSearchMatch = DiskEntry & {
  path: string;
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

function matchDiskEntry(
  { folder, relative, depth }: PendingDiskFolder,
  { name, kind }: DiskEntry,
  terms: string[],
): DiskSearchMatch | null {
  const foldedName = foldText(name);
  const words = foldedName.split(/[^\p{L}\p{N}]+/u);
  const score = terms.reduce((total, term) => total + scoreDiskTerm(words, foldedName, term), 0);
  const foldedPath = foldText(relative ? `${relative}/${name}` : name);
  if (score === 0 || !terms.every((term) => foldedPath.includes(term))) return null;
  return { name, path: path.join(folder, name), kind, location: relative, depth, score };
}

const foldersIn = ({ folder, relative, depth }: PendingDiskFolder, entries: DiskEntry[]) =>
  depth + 1 >= SEARCH_MAX_DEPTH
    ? []
    : entries
        .filter(({ kind }) => kind === "folder")
        .map(({ name }) => ({
          folder: path.join(folder, name),
          relative: relative ? `${relative}/${name}` : name,
          depth: depth + 1,
        }));

// Reads folders from the top down until all are read or the budget is spent.
async function walkDisk(base: string, terms: string[], signal?: AbortSignal) {
  const deadline = Date.now() + SEARCH_BUDGET_MS;
  const matches: DiskSearchMatch[] = [];
  const pending: PendingDiskFolder[] = [{ folder: base, relative: "", depth: 0 }];
  let complete = true;
  while (pending.length > 0) {
    if (signal?.aborted || matches.length >= SEARCH_LIMIT * 4) return { matches, complete: false };
    const batch = pending.splice(0, SEARCH_CONCURRENCY);
    const listings = await waitUntilBudget(
      Promise.all(
        batch.map(async (item) => {
          const entries = await readFolder(item.folder).catch((error: unknown) => {
            if (item.depth === 0) throw error;
            return null;
          });
          return { item, entries };
        }),
      ),
      deadline - Date.now(),
      signal,
    );
    if (listings.timedOut) return { matches, complete: false };
    for (const { item, entries } of listings.value) {
      if (!entries) complete = false;
      matches.push(
        ...(entries ?? [])
          .map((entry) => matchDiskEntry(item, entry, terms))
          .filter((match) => match !== null),
      );
      pending.push(...foldersIn(item, entries ?? []));
    }
  }
  return { matches, complete };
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
  const { matches, complete } = terms.length
    ? await walkDisk(base, terms, signal)
    : { matches: [], complete: true };
  matches.sort(
    (left, right) =>
      right.score - left.score || left.depth - right.depth || foldersFirst(left, right),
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

const refuse = (status: 400 | 404 | 409, error: string) => ({
  ok: false as const,
  status,
  error,
});

export async function validateDiskFilePath(requestedPath: string): Promise<ImportDiskFileResult> {
  const raw = String(requestedPath || "").trim();
  if (!raw || !path.isAbsolute(raw)) return refuse(400, "Enter the full path of the file.");
  // A path as another app sees it is mapped to Aurral's through the path mappings.
  const sourcePath = path.resolve(resolveLocalPath(raw));
  const stat = await fs.stat(sourcePath).catch(() => null);
  if (stat?.isDirectory()) return refuse(400, "That path is a folder. Choose an audio file.");
  if (!stat?.isFile()) {
    return refuse(
      404,
      "Aurral cannot find that file. Check the path, or add a path mapping for it.",
    );
  }
  if (!isAudioFile(sourcePath)) return refuse(400, "Choose an audio file.");
  if (isPathInsideRoot(sourcePath, path.resolve(resolveDownloadRoot()))) {
    return refuse(
      409,
      "That file is already in the Library folder. Choose the file from the Library tab instead.",
    );
  }
  return { ok: true, path: sourcePath };
}

async function validateUploadedFilePath(stagedPath: string): Promise<ImportDiskFileResult> {
  const raw = String(stagedPath || "").trim();
  const sourcePath = path.resolve(raw);
  if (
    !path.isAbsolute(raw) ||
    !isPathInsideRoot(sourcePath, path.resolve(resolveManualUploadDir()))
  )
    return refuse(400, "Invalid uploaded file.");
  const stat = await fs.stat(sourcePath).catch(() => null);
  if (!stat?.isFile()) return refuse(404, "Uploaded file is no longer available.");
  if (!isAudioFile(sourcePath)) return refuse(400, "Choose an audio file.");
  return { ok: true, path: sourcePath };
}

type ImportAudioOptions = {
  mode?: ManualImportMode;
  blockedAt?: number | null;
};

type ManualImport = Required<ImportAudioOptions> & {
  sourcePath: string;
  origin: "disk" | "upload";
  quality: ReturnType<typeof validateParsedQuality>["quality"];
};

const ownerOf = (job: DownloadJob) => job.playlistId || job.playlistType;

// The job that records the new file. A replacement stays out of SQLite, because
// a restart mid-copy would leave a pending row that blocks later replacements.
const recordedJob = (job: DownloadJob, mode: ManualImportMode): DownloadJob =>
  mode === "replacement"
    ? {
        ...job,
        id: randomUUID(),
        upgradeForJobId: job.id,
        manualReplacementSearch: true,
        downloadSource: null,
        downloadClient: null,
      }
    : job;

async function commitImport(job: DownloadJob, options: ManualImport) {
  const { mode, sourcePath, origin, quality } = options;
  const fromDisk = origin === "disk";
  const track = (job.upgradeForJobId && downloadTracker.getJob(job.upgradeForJobId)) || job;
  const recorded = recordedJob(job, mode);
  const committed = await commitDownloadedFile(
    sourcePath,
    finalPathForJob(track, path.extname(sourcePath).toLowerCase()),
    {
      preserveSource: fromDisk,
    },
  );
  try {
    if (fromDisk) await copyAlbumImages(path.dirname(sourcePath), path.dirname(committed));
    await writeImportedFileMetadata(committed, track, {
      source: "manual-import",
      jobId: recorded.id,
    });
    await recordPipelineJobSuccess({
      downloadTracker,
      job: recorded,
      committedFinalPath: committed,
      quality,
    });
  } catch (error) {
    if (mode === "replacement" && path.resolve(committed) !== path.resolve(job.finalPath ?? "")) {
      await fs.rm(committed, { force: true }).catch(() => {});
    }
    throw error;
  }
  if (mode === "review") await discardReviewFile(job);
  return committed;
}

// Imports the file unless the track changed while Aurral read it.
function importUnderLock(job: DownloadJob, options: ManualImport) {
  const { mode, blockedAt } = options;
  return withDownloadImportLock(ownerOf(job), async () => {
    const current = downloadTracker.getJob(job.id);
    if (!canImportForMode(current, mode, blockedAt)) return null;
    if (mode === "missing") {
      if (ownerOf(current) !== ownerOf(job)) return null;
      if (current.status === "cancelled") restoreDownloadJobCancellations([current.id]);
      else if (isDownloadJobCancelled(current.id)) return null;
    }
    const run = () => whileImportingTrack(current.id, () => commitImport(current, options));
    return mode === "replacement"
      ? downloadTracker.withLocalReplacementReservation(current, run)
      : run();
  });
}

async function readImportQuality(sourcePath: string) {
  const parsed = await parseFile(sourcePath, { duration: true }).catch(() => null);
  if (!parsed) return refuse(409, "That file is not readable audio.");
  // A file you choose skips the title and artist checks, like a manual
  // download, but its quality must be known.
  const { valid, quality } = validateParsedQuality(parsed, sourcePath, { manualSelection: true });
  return valid
    ? { ok: true as const, quality }
    : refuse(409, "Aurral cannot tell the quality of that file.");
}

async function importAudioFileToJob(
  jobId: string,
  requestedPath: string,
  { mode = "missing", blockedAt = null }: ImportAudioOptions,
  origin: ManualImport["origin"],
): Promise<ImportDiskFileResult> {
  const requested = downloadTracker.getJob(jobId);
  if (!requested) return refuse(404, "Track not found");
  if (!canImportForMode(requested, mode, blockedAt)) return refuse(409, INELIGIBLE[mode]);
  const validate = origin === "disk" ? validateDiskFilePath : validateUploadedFilePath;
  const validation = await validate(requestedPath);
  if (!validation.ok) return validation;
  const sourcePath = validation.path;
  const read = await readImportQuality(sourcePath);
  if (!read.ok) return read;

  const committed = await importUnderLock(requested, {
    mode,
    blockedAt,
    sourcePath,
    origin,
    quality: read.quality,
  });
  if (!committed) return refuse(409, "The track changed. Reload and try again.");
  if (mode !== "replacement" && !requested.upgradeForJobId) {
    try {
      await classifyQualityJob(downloadTracker.getJob(jobId));
      await refreshCompletedPipelinePlaylist(requested);
    } catch (error) {
      logger.warn("downloads", "Imported a file for a track but its follow-up failed", {
        jobId,
        reason: safeLogDiagnostic(error),
      });
    }
  }
  logger.info("downloads", "Imported a file for a track", {
    jobId,
    origin,
    mode,
    source: sourcePath,
    path: committed,
  });
  return { ok: true, path: committed };
}

export const importDiskFileToJob = (
  jobId: string,
  requestedPath: string,
  options: ImportAudioOptions = {},
) => importAudioFileToJob(jobId, requestedPath, options, "disk");

export const importUploadedFileToJob = (
  jobId: string,
  stagedPath: string,
  options: ImportAudioOptions = {},
) => importAudioFileToJob(jobId, stagedPath, options, "upload");
