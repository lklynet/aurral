import fs from "fs/promises";
import path from "path";
import { isDeepStrictEqual } from "node:util";
import * as v from "valibot";
import { artistNames } from "../../../lib/artistCredit.ts";
import { asAppError } from "../../../lib/errors.ts";
import { coreAlbumTitle, withoutRemasterLabel } from "../trackMatching/titleText.ts";
import { dbOps } from "../../db/helpers/index.ts";
import {
  downloadTracker,
  type DownloadJob,
  type DownloadTrackInput,
  type JobCause,
} from "./downloadTracker.ts";
import { db } from "../../config/db-sqlite.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import { tracksShareMembership } from "../playlists/playlistTracks.ts";
import {
  buildLibraryReadModel,
  findLibraryArtist,
  findLibraryTracksForAlbum,
} from "../libraryReadModel.ts";
import { getLibraryForArtistReferences, getLibraryTrackTitle } from "../libraryQueryService.ts";
import { findLibraryCopies, year } from "../libraryTrackLookup.ts";
import {
  getIndexedLibraryFile,
  getLibraryMediaFile,
  isSameLibraryName,
} from "../libraryMediaStore.ts";
import { parseFile } from "../musicMetadata.ts";
import type { LibraryMediaFilesRow } from "../../db/rows.ts";
import { classifyLibraryFileQuality } from "../qualityProfile.ts";
import { removeSidecars } from "../libraryFiles/fileTransfer.ts";
import {
  isLibraryScanActive,
  libraryScannedAt,
  scheduleLibraryScan as scheduleLibraryScanJob,
} from "../libraryScanWorker.ts";
import {
  buildTrackFileName,
  commitDownloadedFile,
  joinUnderRoot,
  MAX_PATH_COMPONENT_BYTES,
  MAX_SANITIZED_PART_BYTES,
  MAX_TRACK_FILENAME_BYTES,
  normalizePositiveInteger,
  sanitizePathPart,
} from "../downloadUtils.ts";
import {
  AURRAL_FLOWS_DIR,
  buildTrackDestination,
  isPathInsideRoot,
  resolveDownloadRoot,
} from "../downloadPaths.ts";
import { recordTrackReused } from "../aurralHistoryService.ts";
import { playlistManager } from "../playlists/playlistManager.ts";
import { isPathWithin, readOnlyFolderPaths } from "../libraryFolders.ts";

type FolderSource = keyof typeof FOLDER_SOURCES;
export type ReuseBatchContext = {
  downloadRoot: string;
  readOnlyFolders?: string[];
  activeReuseNames?: ReturnType<typeof downloadTracker.getActiveReuseNameRows>;
  folderModels: Map<
    string,
    {
      library: ReturnType<typeof getLibraryForArtistReferences>;
      model: LibraryReadModel;
    }
  >;
  pendingRefresh: {
    playlistTypes: Set<string>;
    shouldScheduleLibraryScan: boolean;
    changedPaths: Set<string> | null;
  };
};

export function createReuseBatchContext(downloadRoot?: string | null): ReuseBatchContext {
  return {
    downloadRoot: path.resolve(downloadRoot || resolveDownloadRoot()),
    folderModels: new Map(),
    pendingRefresh: {
      playlistTypes: new Set(),
      shouldScheduleLibraryScan: false,
      changedPaths: new Set(),
    },
  };
}

export function flushReuseBatchRefresh(batch: ReuseBatchContext) {
  const { playlistTypes, shouldScheduleLibraryScan, changedPaths } = batch.pendingRefresh;
  if (playlistTypes.size === 0 && !shouldScheduleLibraryScan) return;
  refreshPlaylistAfterReuse(
    [...playlistTypes],
    shouldScheduleLibraryScan,
    changedPaths ? [...changedPaths] : null,
  ).catch((error) => {
    console.warn(`[FileReuse] Failed to refresh playlists: ${asAppError(error)?.message || error}`);
  });
}

type SourceOptions = {
  targetPlaylistType?: string | null;
  downloadRoot?: string | null;
  excludeJobIds?: string[] | null;
  anyAlbum?: boolean;
  batch?: ReuseBatchContext;
};
type ReuseTrackOptions = SourceOptions & {
  existingJobId?: string | null;
  skipHistory?: boolean;
  isPlaylistRequest?: boolean;
};
type RestoreOptions = SourceOptions & {
  requeueOnMissing?: boolean;
  resolveSource?: typeof resolveRepairTrackSource;
};
type ReuseSource = {
  sourceType: string;
  sourcePath: string;
  sourceJob?: DownloadJob | null;
  externalPath?: string;
  albumName: string | null;
  albumMetadata?: DownloadTrackInput;
};
type LibraryReadModel = ReturnType<typeof buildLibraryReadModel>;
type ReadArtist = LibraryReadModel["artists"][number];
type ReadAlbum = LibraryReadModel["albums"][number];
type ReadTrack = LibraryReadModel["tracks"][number];
export type RemovedFolderRequeue = {
  downloadRoot?: string;
  removedFolders?: string[];
  keptFolders?: string[];
  reason?: string;
};

const VALID_AUDIO_EXTENSIONS = new Set([
  ".mp3",
  ".flac",
  ".m4a",
  ".ogg",
  ".opus",
  ".wav",
  ".aac",
  ".ape",
]);

function normalizeWords(value: unknown) {
  return String(value || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeAlbumKey(value: unknown) {
  const raw = String(value || "").trim();
  return raw ? normalizeWords(coreAlbumTitle(raw)) : "";
}

function normalizeTrackTitleKey(value: unknown) {
  const raw = String(value || "").trim();
  return raw ? normalizeWords(withoutRemasterLabel(raw)) : "";
}

async function statFilesystemLocation(targetPath: string | null | undefined) {
  const resolved = path.resolve(String(targetPath || ""));
  if (!resolved) {
    throw new Error("empty path");
  }

  let current = resolved;
  while (true) {
    try {
      const stat = await fs.stat(current);
      if (stat.isFile()) {
        return fs.stat(path.dirname(current));
      }
      return stat;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        throw new Error(`Path not found: ${resolved}`);
      }
      current = parent;
    }
  }
}

export async function pathsShareDevice(
  leftPath: string | null | undefined,
  rightPath: string | null | undefined,
) {
  try {
    const [leftStat, rightStat] = await Promise.all([
      statFilesystemLocation(leftPath),
      statFilesystemLocation(rightPath),
    ]);
    return leftStat.dev === rightStat.dev;
  } catch {
    return false;
  }
}

export async function fileExists(filePath: string) {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

function sortReusableJobs<T extends DownloadJob>(jobs: T[]): T[] {
  return [...jobs].sort((left, right) => {
    const leftCreated = Number(left?.createdAt || 0);
    const rightCreated = Number(right?.createdAt || 0);
    if (leftCreated !== rightCreated) return leftCreated - rightCreated;
    return String(left?.id || "").localeCompare(String(right?.id || ""));
  });
}

function isFlowPlaylistType(playlistType: string) {
  return Boolean(flowPlaylistConfig.getFlow(String(playlistType || "").trim()));
}

// Downloads are named "Title" or, with a known album position, "07 - Title",
// or "2-07 - Title" past the first disc. An album can repeat a title, so a
// known position must match too.
function isTrackFileBaseName(
  baseName: string,
  title: string,
  trackNumber: number | null,
  discNumber: number | null,
) {
  if (baseName === title) return true;
  const position =
    baseName.endsWith(` - ${title}`) &&
    /^(?:(\d+)-)?(\d{2,3}) - $/.exec(baseName.slice(0, -title.length));
  return (
    Boolean(position) &&
    (!trackNumber || Number((position as RegExpExecArray)[2]) === trackNumber) &&
    Number((position as RegExpExecArray)[1] || 1) === (discNumber || 1)
  );
}

const TRUNCATED_HASH_MARKER = /~[0-9a-f]{6}$/;

const couldHaveBeenTruncated = (value: string, limit: number) => {
  if (TRUNCATED_HASH_MARKER.test(value)) return true;
  const bytes = Buffer.byteLength(value, "utf8");
  return bytes >= limit - 3 && bytes <= limit;
};

const legacySanitizedPart = (value: unknown, fallback: string) =>
  String(value || "")
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/^[\s.]+|[\s.]+$/g, "") || fallback;

async function truncatedFileMatchesTrack(
  filePath: string,
  track: DownloadTrackInput,
  {
    titleTruncated,
    artistTruncated,
    albumTruncated,
    requireRecordingMbid = false,
  }: {
    titleTruncated: boolean;
    artistTruncated: boolean;
    albumTruncated: boolean;
    requireRecordingMbid?: boolean;
  },
) {
  try {
    const { common } = await parseFile(filePath, { skipCovers: true, duration: false });
    const fileRecordingMbid = String(common.mbRecordingId || "")
      .trim()
      .toLowerCase();
    const wantedRecordingMbids = new Set(
      [
        track?.trackMbid,
        ...(Array.isArray(track?.recordingMbidAliases) ? track.recordingMbidAliases : []),
      ]
        .map((id) =>
          String(id || "")
            .trim()
            .toLowerCase(),
        )
        .filter(Boolean),
    );
    const recordingMatches = Boolean(
      fileRecordingMbid && wantedRecordingMbids.has(fileRecordingMbid),
    );
    if (requireRecordingMbid && !recordingMatches) return false;
    if (fileRecordingMbid && wantedRecordingMbids.size > 0 && !recordingMatches) return false;
    const fileTitle = String(common.title || "").trim();
    const wantedTitle = String(track?.trackName || "").trim();
    if (!recordingMatches) {
      if (titleTruncated) {
        if (!fileTitle || !wantedTitle || !isSameLibraryName(fileTitle, wantedTitle)) return false;
      } else if (fileTitle && wantedTitle && !isSameLibraryName(fileTitle, wantedTitle)) {
        return false;
      }
    }
    const fileArtist = String(common.albumArtist || common.artist || "").trim();
    const wantedArtist = String(track?.artistName || "").trim();
    if (artistTruncated) {
      if (!fileArtist || !wantedArtist || !isSameLibraryName(fileArtist, wantedArtist)) {
        return false;
      }
    } else if (fileArtist && wantedArtist && !isSameLibraryName(fileArtist, wantedArtist)) {
      return false;
    }
    const fileAlbum = String(common.album || "").trim();
    const wantedAlbum = String(track?.albumName || "").trim();
    const fileAlbumMbid = String(common.mbReleaseGroupId || "")
      .trim()
      .toLowerCase();
    const wantedAlbumMbid = String(track?.albumMbid || "")
      .trim()
      .toLowerCase();
    const albumMbidMatches = Boolean(
      fileAlbumMbid && wantedAlbumMbid && fileAlbumMbid === wantedAlbumMbid,
    );
    if (fileAlbumMbid && wantedAlbumMbid && !albumMbidMatches) return false;
    if (!albumMbidMatches) {
      if (albumTruncated) {
        if (!fileAlbum || !wantedAlbum || !isSameLibraryName(fileAlbum, wantedAlbum)) return false;
      } else if (fileAlbum && wantedAlbum && !isSameLibraryName(fileAlbum, wantedAlbum)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

async function findLocalExistingSource(
  track: DownloadTrackInput,
  options: SourceOptions = {},
): Promise<ReuseSource | null> {
  const targetPlaylistType = sanitizePathPart(options.targetPlaylistType, "");
  if (!targetPlaylistType) return null;

  const root = path.resolve(options.downloadRoot || resolveDownloadRoot());
  const ephemeral = isFlowPlaylistType(targetPlaylistType);

  const artistDir = sanitizePathPart(track?.artistName, "Unknown Artist");
  const albumDir = sanitizePathPart(track?.albumName, "Unknown Album");
  const legacyArtistDir = legacySanitizedPart(track?.artistName, "Unknown Artist");
  const legacyAlbumDir = legacySanitizedPart(track?.albumName, "Unknown Album");
  const legacyBaseName = legacySanitizedPart(track?.trackName, "Unknown Track");
  const hasTruncatedArtist = legacyArtistDir !== artistDir;
  const hasTruncatedAlbum = legacyAlbumDir !== albumDir;
  const legacyArtistUsable =
    hasTruncatedArtist && Buffer.byteLength(legacyArtistDir, "utf8") <= MAX_PATH_COMPONENT_BYTES;
  const legacyAlbumUsable =
    hasTruncatedAlbum && Buffer.byteLength(legacyAlbumDir, "utf8") <= MAX_PATH_COMPONENT_BYTES;
  const trackNumber = normalizePositiveInteger(track?.trackNumber);
  const discNumber = normalizePositiveInteger(track?.discNumber);

  const dirFor = (artist: string, album: string) =>
    ephemeral
      ? path.resolve(root, AURRAL_FLOWS_DIR, targetPlaylistType, artist, album)
      : path.resolve(root, artist, album);
  const seenDirs = new Set<string>();
  const candidateDirs: { dir: string; artistTruncated: boolean; albumTruncated: boolean }[] = [];
  const pushDir = (
    artist: string,
    album: string,
    artistTruncated: boolean,
    albumTruncated: boolean,
  ) => {
    const dir = dirFor(artist, album);
    if (seenDirs.has(dir)) return;
    seenDirs.add(dir);
    candidateDirs.push({ dir, artistTruncated, albumTruncated });
  };
  pushDir(artistDir, albumDir, hasTruncatedArtist, hasTruncatedAlbum);
  if (legacyArtistUsable && legacyAlbumUsable) {
    pushDir(legacyArtistDir, legacyAlbumDir, false, false);
  }
  if (legacyArtistUsable) {
    pushDir(legacyArtistDir, albumDir, false, hasTruncatedAlbum);
  }
  if (legacyAlbumUsable) {
    pushDir(artistDir, legacyAlbumDir, hasTruncatedArtist, false);
  }

  for (const { dir: destinationDir, artistTruncated, albumTruncated } of candidateDirs) {
    if (!isPathInsideRoot(destinationDir, root)) continue;
    try {
      const files = await fs.readdir(destinationDir);
      for (const file of files) {
        const ext = path.extname(file).toLowerCase();
        const baseName = path.basename(file, ext);
        const expectedFileBaseName = path.basename(buildTrackFileName(track, ext), ext);
        const posMatch = !trackNumber ? /^(?:(\d+)-)?(\d{2,3}) - /.exec(baseName) : null;
        const fileTrackNumber = posMatch?.[2] ? Number(posMatch[2]) : null;
        const fileDiscNumber = posMatch?.[1] ? Number(posMatch[1]) : null;
        const hasRecordingMbid = Boolean(
          String(track?.trackMbid || "").trim() ||
          (Array.isArray(track?.recordingMbidAliases) && track.recordingMbidAliases.length > 0),
        );
        const requireRecordingMbid = Boolean(
          !discNumber && fileDiscNumber !== null && fileDiscNumber > 1,
        );
        const discMatches = discNumber
          ? (fileDiscNumber ?? 1) === discNumber
          : !requireRecordingMbid || hasRecordingMbid;
        const expectedAtFilePosition =
          fileTrackNumber && discMatches
            ? path.basename(
                buildTrackFileName(
                  {
                    ...track,
                    trackNumber: fileTrackNumber,
                    discNumber: fileDiscNumber ?? discNumber,
                  },
                  ext,
                ),
                ext,
              )
            : null;
        const legacyMatch = isTrackFileBaseName(baseName, legacyBaseName, trackNumber, discNumber);
        const canonicalMatch =
          baseName === expectedFileBaseName ||
          (expectedAtFilePosition !== null && baseName === expectedAtFilePosition);
        if ((canonicalMatch || legacyMatch) && VALID_AUDIO_EXTENSIONS.has(ext)) {
          const filePath = path.join(destinationDir, file);
          const resolvedFilePath = path.resolve(filePath);
          if (!isPathInsideRoot(resolvedFilePath, root)) continue;
          const stat = await fs.stat(resolvedFilePath);
          if (!stat.isFile() || stat.size === 0) continue;
          const bareBaseName = baseName.replace(/^(?:\d+-)?\d{2,3} - /, "");
          const titleAmbiguous =
            (canonicalMatch && !legacyMatch) ||
            couldHaveBeenTruncated(bareBaseName, MAX_SANITIZED_PART_BYTES) ||
            couldHaveBeenTruncated(`${baseName}${ext}`, MAX_TRACK_FILENAME_BYTES);
          const artistAmbiguous =
            artistTruncated ||
            couldHaveBeenTruncated(
              path.basename(path.dirname(destinationDir)),
              MAX_SANITIZED_PART_BYTES,
            );
          const albumAmbiguous =
            albumTruncated ||
            couldHaveBeenTruncated(path.basename(destinationDir), MAX_SANITIZED_PART_BYTES);
          if (
            (titleAmbiguous || artistAmbiguous || albumAmbiguous || requireRecordingMbid) &&
            !(await truncatedFileMatchesTrack(resolvedFilePath, track, {
              titleTruncated: titleAmbiguous,
              artistTruncated: artistAmbiguous,
              albumTruncated: albumAmbiguous,
              requireRecordingMbid,
            }))
          ) {
            continue;
          }
          return {
            sourceType: "aurral",
            sourcePath: resolvedFilePath,
            sourceJob: null,
            albumName: track?.albumName || null,
          };
        }
      }
    } catch (error) {
      const failure = asAppError(error);
      if (failure?.code !== "ENOENT") {
        console.warn(
          `[FileReuse] Failed to check local existing source at ${destinationDir}: ${failure?.message}`,
        );
      }
    }
  }
  return null;
}

function tracksShareLibraryMembership(left: DownloadTrackInput, right: DownloadTrackInput) {
  const leftTrackMbid = String(left?.trackMbid || "").trim();
  const rightTrackMbid = String(right?.trackMbid || "").trim();
  if (leftTrackMbid && rightTrackMbid && leftTrackMbid !== rightTrackMbid) return false;

  const leftAlbumMbid = String(left?.albumMbid || "").trim();
  const rightAlbumMbid = String(right?.albumMbid || "").trim();
  if (leftAlbumMbid && rightAlbumMbid && leftAlbumMbid !== rightAlbumMbid) return false;

  const leftAlbumName = normalizeAlbumKey(left?.albumName);
  const rightAlbumName = normalizeAlbumKey(right?.albumName);
  if (leftAlbumName && rightAlbumName && leftAlbumName !== rightAlbumName) return false;

  return tracksShareMembership(left, right);
}

const requiresSameAlbum = (options: SourceOptions) =>
  options.anyAlbum === false ||
  (String(options.targetPlaylistType || "").trim() === "library" && !options.anyAlbum);

function jobAlbumMatchRank(job: DownloadJob, track: DownloadTrackInput) {
  const wantedMbid = String(track?.albumMbid || "").trim();
  const jobMbid = String(job.albumMbid || "").trim();
  if (wantedMbid) {
    if (jobMbid === wantedMbid) return 2;
    if (jobMbid) return 0;
  }
  const wantedAlbum = normalizeAlbumKey(track?.albumName);
  if (wantedAlbum && normalizeAlbumKey(job.albumName) === wantedAlbum) return 1;
  return 0;
}

async function findAurralSource(
  track: DownloadTrackInput,
  options: SourceOptions = {},
): Promise<ReuseSource | null> {
  const targetPlaylistType = String(options.targetPlaylistType || "").trim();
  const strictAlbum = targetPlaylistType === "library" || options.anyAlbum === false;
  const excludeJobIds = new Set(
    (Array.isArray(options.excludeJobIds) ? options.excludeJobIds : [])
      .map((id) => String(id || "").trim())
      .filter(Boolean),
  );
  const wantedTrackMbid = String(track?.trackMbid || "").trim();
  const candidates = [];
  for (const job of downloadTracker.getDoneByTrackName(track.trackName)) {
    if (excludeJobIds.has(String(job.id || ""))) continue;
    if (!job.finalPath || typeof job.finalPath !== "string") continue;
    const sameRecording =
      Boolean(wantedTrackMbid) && String(job.trackMbid || "").trim() === wantedTrackMbid;
    const matches =
      strictAlbum || !sameRecording
        ? tracksShareLibraryMembership(track, job)
        : tracksShareMembership(track, job);
    if (!matches) continue;
    if (targetPlaylistType && String(job.playlistType || "") === targetPlaylistType) {
      continue;
    }
    if (!(await fileExists(job.finalPath))) continue;
    candidates.push(job);
  }
  const bestRank = candidates.reduce(
    (best, job) => Math.max(best, jobAlbumMatchRank(job, track)),
    0,
  );
  const pool =
    bestRank > 0
      ? candidates.filter((job) => jobAlbumMatchRank(job, track) === bestRank)
      : candidates;
  const staticJobs = pool.filter((job) => !isFlowPlaylistType(job.playlistType));
  const flowJobs = pool.filter((job) => isFlowPlaylistType(job.playlistType));
  const sourceJob = sortReusableJobs(staticJobs)[0] || sortReusableJobs(flowJobs)[0];
  if (!sourceJob) return null;
  return {
    sourceType: "aurral",
    sourcePath: path.resolve(sourceJob.finalPath!),
    sourceJob,
    albumName: sourceJob.albumName || track.albumName || null,
  };
}

export function jobDownloadedItsFile(job: DownloadJob | null | undefined) {
  return job?.status === "done" && !job.externalPath && !job.reusedLibraryFile;
}

export function noPlaylistDownloadedFile(filePath: string, jobId: string) {
  return !downloadTracker
    .getDoneByFinalPath(filePath)
    .some((job) => job.id !== jobId && job.playlistType !== "library" && jobDownloadedItsFile(job));
}

function retargetJobsToPath(oldPath: string, newPath: string, albumName: string | null = null) {
  const resolvedOld = path.resolve(oldPath);
  const resolvedNew = path.resolve(newPath);
  if (resolvedOld === resolvedNew) return;
  for (const job of downloadTracker.getDoneByFinalPath(resolvedOld)) {
    downloadTracker.setDone(
      job.id,
      resolvedNew,
      albumName || job.albumName || null,
      job.externalPath || null,
    );
  }
}

async function adoptFileIntoPlaylist(
  sourcePath: string,
  targetPlaylistType: string,
  downloadRoot: string,
  options: { track?: DownloadTrackInput } = {},
) {
  const safeTarget = String(targetPlaylistType || "").trim();
  const root = path.resolve(downloadRoot || resolveDownloadRoot());
  const resolvedSource = path.resolve(sourcePath);
  if (!safeTarget || !(await fileExists(resolvedSource))) return null;

  const flowsRoot = path.resolve(root, AURRAL_FLOWS_DIR);
  const targetRoot = isFlowPlaylistType(safeTarget) ? path.resolve(flowsRoot, safeTarget) : root;
  const inFlow = isPathInsideRoot(resolvedSource, flowsRoot);
  if (targetRoot === root ? !inFlow : isPathInsideRoot(resolvedSource, targetRoot)) {
    return resolvedSource;
  }

  const sourcePlaylistId = parsePlaylistIdFromFinalPath(resolvedSource);
  const sourceRoot = sourcePlaylistId ? path.resolve(flowsRoot, sourcePlaylistId) : null;
  const relative =
    sourceRoot && isPathInsideRoot(resolvedSource, sourceRoot)
      ? path.relative(sourceRoot, resolvedSource)
      : path.basename(resolvedSource);
  const segments = relative.split(path.sep).filter(Boolean);
  const artistDir = sanitizePathPart(
    options.track?.artistName || segments.at(-3),
    "Unknown Artist",
  );
  const albumDir = sanitizePathPart(options.track?.albumName || segments.at(-2), "Unknown Album");
  const destPath = joinUnderRoot(
    targetRoot,
    targetRoot === root
      ? buildTrackDestination(null, artistDir, albumDir, {
          root,
          album: options.track,
        })
      : path.join(artistDir, albumDir),
    path.basename(resolvedSource),
  );
  const committed = await commitDownloadedFile(resolvedSource, destPath);
  retargetJobsToPath(resolvedSource, committed);
  return path.resolve(committed);
}

export async function relocateSharedFilesBeforePlaylistRemoval(
  playlistType: string,
  options: { downloadRoot?: string | null } = {},
) {
  const downloadRoot = path.resolve(options.downloadRoot || resolveDownloadRoot());
  const safePlaylistType = String(playlistType || "").trim();
  if (!safePlaylistType) return { relocated: 0 };

  const removedDir = path.resolve(downloadRoot, AURRAL_FLOWS_DIR, safePlaylistType);
  const byPath = new Map<string, DownloadJob[]>();
  for (const job of downloadTracker.getDoneInFolder(removedDir)) {
    if (job.status !== "done") continue;
    if (String(job.playlistType || "") === safePlaylistType) continue;
    const finalPath = path.resolve(job.finalPath);
    if (!(await fileExists(finalPath))) continue;
    const list = byPath.get(finalPath) || [];
    list.push(job);
    byPath.set(finalPath, list);
  }

  let relocated = 0;
  for (const [oldPath, jobs] of byPath) {
    const [survivor] = sortReusableJobs(jobs);
    if (!survivor) continue;
    const nextPath = await adoptFileIntoPlaylist(oldPath, survivor.playlistType, downloadRoot, {
      track: survivor,
    });
    if (nextPath) relocated += 1;
  }
  return { relocated };
}

export async function removePlaylistFileIfUnshared(
  finalPath: string | null | undefined,
  playlistId: string,
  options: { downloadRoot?: string | null; excludeJobIds?: string[] | null } = {},
) {
  const downloadRoot = path.resolve(options.downloadRoot || resolveDownloadRoot());
  const safePlaylistId = String(playlistId || "").trim();
  if (!safePlaylistId || typeof finalPath !== "string" || !isFlowPlaylistType(safePlaylistId)) {
    return { action: "skipped" };
  }
  const resolved = path.resolve(finalPath);
  if (!isPathInsideRoot(resolved, path.resolve(downloadRoot, AURRAL_FLOWS_DIR, safePlaylistId))) {
    return { action: "skipped" };
  }

  const excludeJobIds = new Set(
    (Array.isArray(options.excludeJobIds) ? options.excludeJobIds : [])
      .map((id) => String(id || "").trim())
      .filter(Boolean),
  );
  const matchingJobs = downloadTracker.getDoneByFinalPath(resolved);
  if (matchingJobs.some((job) => job.externalPath)) return { action: "skipped" };
  const others = matchingJobs.filter((job) => !excludeJobIds.has(String(job.id || "")));
  const [survivor] = sortReusableJobs(others);
  if (survivor) {
    const nextPath = await adoptFileIntoPlaylist(resolved, survivor.playlistType, downloadRoot, {
      track: survivor,
    });
    return { action: nextPath ? "relocated" : "skipped" };
  }
  await fs.rm(resolved, { force: true });
  await removeSidecars(resolved).catch(() => {});
  return { action: "deleted" };
}

// A multi-artist credit like "Artist A, Artist B" belongs to the Library
// artist of any name in it, but a name with a comma in it comes first.
const creditedNames = (credit: unknown) => {
  const whole = String(credit || "").trim();
  return whole ? [...new Set([whole, ...artistNames(whole.split(","))])] : [];
};

function findMatchingArtist(artists: ReadArtist[], track: DownloadTrackInput) {
  const artistMbid = String(track?.artistMbid || "").trim();
  if (artistMbid) {
    const match = artists.find((artist) => String(artist?.mbid || "").trim() === artistMbid);
    if (match) return match;
  }
  for (const name of creditedNames(track?.artistName)) {
    const artistKey = normalizeWords(name);
    const match = artists.find(
      (artist) => normalizeWords(artist?.artistName || artist?.name) === artistKey,
    );
    if (match) return match;
  }
  return null;
}

const albumHasMbid = (album: ReadAlbum, albumMbid: string) =>
  [album.mbid, album.releaseGroupMbid].some((value) => String(value || "").trim() === albumMbid);

function rankAlbums(albums: ReadAlbum[], track: DownloadTrackInput) {
  const albumMbid = String(track?.albumMbid || "").trim();
  const albumKey = normalizeAlbumKey(track?.albumName);
  return [...albums].sort((left, right) => {
    const score = (album: ReadAlbum) => {
      let total = 0;
      if (albumMbid && albumHasMbid(album, albumMbid)) total += 100;
      if (albumKey && normalizeAlbumKey(album?.albumName || album?.title) === albumKey) {
        total += 50;
      }
      if (album?.statistics?.sizeOnDisk > 0) total += 5;
      return total;
    };
    return score(right) - score(left);
  });
}

function findMatchingTrack(
  tracks: ReadTrack[],
  track: DownloadTrackInput,
  strictAlbum = false,
  requireRecordingMbid = false,
) {
  const trackMbid = String(track?.trackMbid || "").trim();
  if (trackMbid) {
    const match = tracks.find((entry) => String(entry?.mbid || "").trim() === trackMbid);
    if (match) return match;
    if (strictAlbum || requireRecordingMbid) return null;
  } else if (requireRecordingMbid) {
    return null;
  }
  const trackKey = normalizeTrackTitleKey(track?.trackName);
  if (!trackKey) return null;
  const trackNumber = track?.requestGroupId ? normalizePositiveInteger(track.trackNumber) : null;
  const atPlace = (entry: ReadTrack) =>
    !trackNumber ||
    !entry.trackNumber ||
    (entry.trackNumber === trackNumber &&
      (entry.discNumber || 1) === (normalizePositiveInteger(track.discNumber) || 1));
  return (
    tracks.find(
      (entry) =>
        normalizeTrackTitleKey(entry?.trackName || entry?.title) === trackKey && atPlace(entry),
    ) || null
  );
}

const FOLDER_SOURCES = {
  aurral: { label: "Library", external: false },
  readonly: { label: "Read-only folder", external: true },
};

// Indexed files stay where they are, so a playlist uses the file in place.
async function findLibraryFolderSource(
  track: DownloadTrackInput,
  options: SourceOptions = {},
  source: FolderSource,
): Promise<ReuseSource | null> {
  const { label, external } = FOLDER_SOURCES[source];
  const readOnlyFolders = external
    ? (options.batch?.readOnlyFolders ??
      (() => {
        const folders = readOnlyFolderPaths();
        if (options.batch) options.batch.readOnlyFolders = folders;
        return folders;
      })())
    : [];
  const strictAlbum =
    String(options.targetPlaylistType || "").trim() === "library" || options.anyAlbum === false;
  const references = [track?.artistMbid, ...creditedNames(track?.artistName)];
  const cacheKey = options.batch ? `${source}\0${JSON.stringify(references)}` : null;
  const cached = cacheKey ? options.batch!.folderModels.get(cacheKey) : undefined;
  const library =
    cached?.library ??
    getLibraryForArtistReferences({
      source,
      availableOnly: false,
      references,
    });
  const model = cached?.model ?? buildLibraryReadModel(library);
  if (cacheKey && !cached) {
    options.batch!.folderModels.set(cacheKey, { library, model });
  }
  const { artists, albums, tracks } = model;
  const artist =
    findLibraryArtist(artists, track?.artistMbid) || findMatchingArtist(artists, track);
  if (!artist) {
    console.log(
      `[FileReuse] ${label}: no artist match for "${track?.artistName}" (mbid ${track?.artistMbid || "none"}, ${artists.length} artists checked)`,
    );
    return null;
  }
  const artistId = artist.id;
  if (!artistId) return null;

  const artistAlbums = albums.filter((album) => String(album.artistId) === String(artist.id));
  if (!artistAlbums.length) {
    console.log(
      `[FileReuse] ${label}: artist "${artist.artistName}" (id ${artistId}) matched but has 0 albums`,
    );
    return null;
  }

  const credit = normalizeWords(track?.artistName);
  const splitCredit =
    normalizeWords(artist.artistName || artist.name) !== credit &&
    !(track?.artistMbid && artist.mbid === track.artistMbid);
  const creditFits = (matched: ReadTrack) =>
    !splitCredit ||
    Boolean(track?.trackMbid && matched.mbid === track.trackMbid) ||
    normalizeWords(library.tracks.find((entry) => entry.id === matched.id)?.artistName) === credit;

  const albumConflicts = (album: ReadAlbum) => {
    const albumMbid = String(track?.albumMbid || "").trim();
    if (albumMbid && albumHasMbid(album, albumMbid)) return false;
    const candidateMbids = [album.mbid, album.releaseGroupMbid]
      .map((value) => String(value || "").trim())
      .filter(Boolean);
    if (albumMbid && candidateMbids.length > 0) return true;
    const wantedAlbum = normalizeAlbumKey(track?.albumName);
    const candidateAlbum = normalizeAlbumKey(album?.albumName || album?.title);
    return Boolean(wantedAlbum && candidateAlbum && wantedAlbum !== candidateAlbum);
  };
  let foundTitleOnAnyAlbum = false;
  const rankedAlbums = rankAlbums(artistAlbums, track);
  const albumsToCheck = strictAlbum
    ? rankedAlbums.filter((album) => {
        const albumMbid = String(track?.albumMbid || "").trim();
        if (albumMbid) return albumHasMbid(album, albumMbid);
        const albumName = normalizeAlbumKey(track?.albumName);
        return !albumName || normalizeAlbumKey(album?.albumName || album?.title) === albumName;
      })
    : rankedAlbums;
  for (const album of albumsToCheck) {
    const albumTracks = findLibraryTracksForAlbum(tracks, album.id);
    const matchedTrack = findMatchingTrack(
      albumTracks.filter(creditFits),
      track,
      strictAlbum,
      !strictAlbum && albumConflicts(album),
    );
    if (!matchedTrack) continue;
    foundTitleOnAnyAlbum = true;
    if (matchedTrack.hasFile !== true || !matchedTrack.path) {
      console.log(
        `[FileReuse] ${label}: "${track.trackName}" found on album "${album.albumName}" (id ${album.id}) but hasFile=${matchedTrack.hasFile} path=${matchedTrack.path || "none"}`,
      );
      continue;
    }
    const sourcePath = path.resolve(matchedTrack.path);
    if (external && !readOnlyFolders.some((folder) => isPathWithin(folder, sourcePath))) continue;
    if (!(await fileExists(sourcePath))) {
      console.warn(
        `[FileReuse] ${label} track exists but file is not accessible from Aurral: ${matchedTrack.path} (resolved to ${sourcePath})`,
      );
      continue;
    }
    return {
      sourceType: source,
      sourcePath,
      ...(external && { externalPath: matchedTrack.path }),
      albumName: album.albumName || track.albumName || null,
    };
  }
  if (!foundTitleOnAnyAlbum) {
    console.log(
      `[FileReuse] ${label}: artist "${artist.artistName}" matched (${artistAlbums.length} albums checked) but no album's tracklist contained "${track.trackName}"`,
    );
  }
  return null;
}

function albumMatchesRequested(
  album: { mbid: string | null; releaseGroupMbid: string | null; title: string },
  track: DownloadTrackInput,
) {
  const albumMbid = String(track?.albumMbid || "").trim();
  if (albumMbid) {
    return [album.mbid, album.releaseGroupMbid].some(
      (value) => String(value || "").trim() === albumMbid,
    );
  }
  const albumName = normalizeAlbumKey(track?.albumName);
  return !albumName || normalizeAlbumKey(album.title) === albumName;
}

async function findCopySource(
  track: DownloadTrackInput,
  {
    sameAlbumOnly = false,
    crossAlbumMetadata = false,
  }: { sameAlbumOnly?: boolean; crossAlbumMetadata?: boolean } = {},
): Promise<ReuseSource | null> {
  const readOnlyFolders = readOnlyFolderPaths();
  const albumSpecified = Boolean(
    String(track?.albumMbid || "").trim() || normalizeAlbumKey(track?.albumName),
  );
  const requestedTrackMbid = sameAlbumOnly ? String(track?.trackMbid || "").trim() : "";
  const requestedTrackNumber =
    sameAlbumOnly && track?.requestGroupId ? normalizePositiveInteger(track.trackNumber) : null;
  const requestedDiscNumber = normalizePositiveInteger(track?.discNumber) || 1;
  for (const { file, album, place, sameRecording } of findLibraryCopies(track)) {
    const matchesAlbum = albumMatchesRequested(album, track);
    if (sameAlbumOnly && !matchesAlbum) continue;
    if (requestedTrackMbid && !sameRecording) continue;
    if (
      requestedTrackNumber &&
      !sameRecording &&
      place.trackNumber &&
      (place.trackNumber !== requestedTrackNumber ||
        (place.discNumber || 1) !== requestedDiscNumber)
    ) {
      continue;
    }
    const sourcePath = path.resolve(file.path);
    const external = file.source === "readonly";
    if (external && !readOnlyFolders.some((folder) => isPathWithin(folder, sourcePath))) continue;
    if (!(await fileExists(sourcePath))) continue;
    const needsAlbumMetadata = crossAlbumMetadata && !(albumSpecified && matchesAlbum);
    const library = needsAlbumMetadata ? getIndexedLibraryFile(file.path) : null;
    return {
      sourceType: file.source,
      sourcePath,
      ...(external && { externalPath: file.path }),
      albumName: album.title,
      ...(needsAlbumMetadata && {
        albumMetadata: {
          albumName: album.title,
          artistMbid: library?.artistMbid ?? null,
          albumMbid: library?.albumMbid ?? null,
          trackMbid: library?.trackMbid ?? null,
          releaseMbid: null,
          releaseYear: year(album.releaseDate),
          trackNumber: place.trackNumber,
          discNumber: place.discNumber,
          albumTrackCount: null,
          albumTrackTitles: [],
        },
      }),
    };
  }
  return null;
}

async function findFolderSource(
  track: DownloadTrackInput,
  options: SourceOptions,
): Promise<ReuseSource | null> {
  return (
    (await findLibraryFolderSource(track, options, "aurral")) ||
    findLibraryFolderSource(track, options, "readonly")
  );
}

export async function resolveReusableTrackSource(
  track: DownloadTrackInput,
  options: SourceOptions = {},
) {
  const localSource = await findLocalExistingSource(track, options);
  if (localSource) return { source: localSource, reason: null };

  const aurralSource = await findAurralSource(track, options);
  if (aurralSource) return { source: aurralSource, reason: null };
  const folderSource = await findFolderSource(track, options);
  if (folderSource) return { source: folderSource, reason: null };
  const copySource = await findCopySource(track, {
    sameAlbumOnly: requiresSameAlbum(options),
    crossAlbumMetadata: Boolean(options.anyAlbum),
  });
  if (copySource) return { source: copySource, reason: null };
  return { source: null, reason: "No reusable Library or read-only folder file found" };
}

export async function resolveRepairTrackSource(
  track: DownloadTrackInput,
  options: SourceOptions = {},
) {
  const localSource = await findLocalExistingSource(track, options);
  if (localSource) return { source: localSource, reason: null };

  const folderSource = await findFolderSource(track, options);
  if (folderSource) return { source: folderSource, reason: null };
  const aurralSource = await findAurralSource(track, options);
  if (aurralSource) return { source: aurralSource, reason: null };
  const copySource = await findCopySource(track, {
    sameAlbumOnly: requiresSameAlbum(options),
    crossAlbumMetadata: false,
  });
  if (copySource) return { source: copySource, reason: null };
  return { source: null, reason: "No reusable Library or read-only folder file found" };
}

// Playlists also play tracks whose jobs belong to the Library.
function syncPlaylistsUsing(jobs: Pick<DownloadJob, "id" | "playlistType">[]) {
  if (jobs.length === 0) return;
  playlistManager.requestPlaylistSync([
    ...new Set([
      ...jobs.map((job) => job.playlistType),
      ...flowPlaylistConfig.getStaticPlaylistIdsUsingJobs(jobs.map((job) => job.id)),
    ]),
  ]);
}

export async function restoreCompletedTrack(job: DownloadJob, options: RestoreOptions = {}) {
  if (job?.status !== "done") {
    return { action: "skipped", reason: "Track is not completed" };
  }

  const finalPath = path.resolve(job.finalPath);
  if (await fileExists(finalPath)) {
    return { action: "ok", reason: "Playlist file exists" };
  }

  const resolveSource = options.resolveSource || resolveRepairTrackSource;
  const { source, reason } = await resolveSource(job, {
    ...options,
    targetPlaylistType: job.playlistType,
    excludeJobIds: [job.id],
  });
  if (source) {
    const sourcePath = path.resolve(source.sourcePath);
    if (await fileExists(sourcePath)) {
      if (finalPath === sourcePath) {
        return { action: "ok", reason: "Already using source path" };
      }
      downloadTracker.setDone(
        job.id,
        sourcePath,
        source.albumName || job.albumName || null,
        source.externalPath || null,
        {
          reusedLibraryFile: noPlaylistDownloadedFile(sourcePath, job.id),
          quality: availableQuality(indexedFile(sourcePath)),
        },
      );
      console.log(
        `[FileReuse] Repaired ${job.playlistType} path from ${source.sourceType}: ${job.artistName} - ${job.trackName}`,
      );
      return {
        action: "repaired",
        sourceType: source.sourceType,
        sourcePath,
        finalPath: sourcePath,
      };
    }
  }

  if (getLibraryMediaFile({ source: "readonly", path: finalPath })?.available === 0) {
    return { action: "skipped", reason: "Its read-only folder is not connected" };
  }

  if (options.requeueOnMissing === false) {
    return {
      action: "missing",
      reason: reason || "No reusable source found",
    };
  }

  const requeued = downloadTracker.setPending(job.id, "Track file is missing");
  if (!requeued) {
    return { action: "skipped", reason: "Failed to requeue track" };
  }
  console.log(
    `[FileReuse] Requeued missing track for ${job.playlistType}: ${job.artistName} - ${job.trackName}`,
  );
  return {
    action: "requeued",
    reason: reason || "No reusable source found",
  };
}

const indexedFile = (filePath: string) =>
  ["aurral", "readonly", "flow"]
    .map((source) => getLibraryMediaFile({ source, path: filePath }))
    .find(Boolean);

const availableQuality = (
  media: Pick<LibraryMediaFilesRow, "path" | "quality_json" | "available"> | null | undefined,
) => (media?.available === 1 ? classifyLibraryFileQuality(media) : undefined);

const sameQuality = (job: DownloadJob, quality: ReturnType<typeof classifyLibraryFileQuality>) =>
  (job.qualityTier ?? null) === quality.tier &&
  (job.qualityFormat ?? null) === quality.format &&
  (job.qualityBitrateKbps ?? null) === quality.bitrateKbps &&
  (job.qualitySampleRate ?? null) === quality.sampleRate &&
  (job.qualityBitDepth ?? null) === quality.bitDepth;

const resolveReplacedFileSource: typeof resolveRepairTrackSource = async (track, options) => {
  const source = await findLibraryFolderSource(track, options, "aurral");
  return source ? { source, reason: null } : resolveRepairTrackSource(track, options);
};

// Jobs whose file left the Library, for the tracks of the files a scan indexed.
function jobsMissingIndexedTrack(changed: Set<string>) {
  const titles = new Set<string>();
  for (const filePath of changed) {
    const media = indexedFile(filePath);
    const title = media?.available === 1 ? getLibraryTrackTitle(media.track_id) : null;
    if (title) titles.add(title);
  }
  return new Set(
    [...titles].flatMap((title) =>
      downloadTracker
        .getDoneByTrackName(title)
        .filter((job) => job.finalPath && !indexedFile(path.resolve(job.finalPath)))
        .map((job) => job.id),
    ),
  );
}

// Jobs follow the files a scan changed: a job whose file the scan removed
// moves to the Library's copy of its track. So does a job whose file left the
// Library before the scan that indexed its track's new file. Every job takes
// the quality the scan read. A file that is only unavailable, like one on a
// drive that is not connected, keeps its jobs as they are.
export async function followChangedLibraryFiles(changedPaths: string[]) {
  const changed = new Set(changedPaths.map((filePath) => path.resolve(filePath)));
  const repairedJobs: DownloadJob[] = [];
  const followed = new Map<string, string[]>();
  const missingTrackJobIds = jobsMissingIndexedTrack(changed);
  const jobIds = downloadTracker.getDoneByFinalPaths([...changed]).map((job) => job.id);
  for (const job of downloadTracker.getJobs([...jobIds, ...missingTrackJobIds]).values()) {
    if (job.status !== "done" || job.upgradeForJobId) continue;
    if (!changed.has(path.resolve(job.finalPath)) && !missingTrackJobIds.has(job.id)) continue;
    if (!indexedFile(path.resolve(job.finalPath))) {
      const result = await restoreCompletedTrack(job, {
        requeueOnMissing: false,
        resolveSource: resolveReplacedFileSource,
      });
      if (result.action === "repaired") repairedJobs.push(job);
    }
    const finalPath = downloadTracker.getJob(job.id)?.finalPath;
    if (!finalPath) continue;
    const filePath = path.resolve(finalPath);
    followed.set(filePath, [...(followed.get(filePath) || []), job.id]);
  }
  for (const [filePath, jobIds] of followed) {
    const media = indexedFile(filePath);
    if (media?.available !== 1) continue;
    const quality = classifyLibraryFileQuality(media);
    for (const jobId of jobIds) {
      const job = downloadTracker.getJob(jobId);
      if (job && !sameQuality(job, quality)) downloadTracker.updateQuality(jobId, quality);
    }
  }
  syncPlaylistsUsing(repairedJobs);
}

const isWithinFolder = (folder: string, filePath: string) =>
  filePath === path.resolve(folder) || isPathInsideRoot(filePath, path.resolve(folder));

// A download that reused a file outside the Library folder needs Aurral's
// own copy once that file's folder leaves the Library.
export function requeueJobsUsingRemovedFolders({
  downloadRoot = resolveDownloadRoot(),
  removedFolders = [],
  keptFolders = [],
  reason,
}: RemovedFolderRequeue = {}) {
  const root = path.resolve(downloadRoot);
  let requeued = 0;
  for (const job of downloadTracker.getDoneSummaries()) {
    const finalPath = path.resolve(job.finalPath);
    if (isPathInsideRoot(finalPath, root)) continue;
    if (keptFolders.some((folder) => isWithinFolder(folder, finalPath))) continue;
    const removed = removedFolders.some((folder) => isWithinFolder(folder, finalPath));
    if (removed && downloadTracker.setPending(job.id, reason)) requeued += 1;
  }
  return requeued;
}

export async function repairJobsUnderRemovedPlaylistDir(
  playlistType: string,
  options: RestoreOptions = {},
) {
  const downloadRoot = path.resolve(options.downloadRoot || resolveDownloadRoot());
  const safePlaylistType = String(playlistType || "").trim();
  if (!safePlaylistType) {
    return { repaired: 0, requeued: 0, skipped: 0 };
  }

  const removedDir = path.resolve(downloadRoot, AURRAL_FLOWS_DIR, safePlaylistType);
  let repaired = 0;
  let requeued = 0;
  let skipped = 0;
  const changedJobs: DownloadJob[] = [];

  for (const job of downloadTracker.getDoneInFolder(removedDir)) {
    if (job.status !== "done") continue;
    const finalPath = path.resolve(job.finalPath);
    if (await fileExists(finalPath)) continue;

    const result = await restoreCompletedTrack(job, {
      ...options,
      downloadRoot,
      requeueOnMissing: true,
    });
    if (result.action === "repaired") {
      repaired += 1;
      changedJobs.push(job);
    } else if (result.action === "requeued") {
      requeued += 1;
      changedJobs.push(job);
    } else if (downloadTracker.setPending(job.id, "Source playlist was removed")) {
      requeued += 1;
      changedJobs.push(job);
    } else {
      skipped += 1;
    }
  }

  if (repaired > 0 || requeued > 0) {
    syncPlaylistsUsing(changedJobs);
    if (changedJobs.some((job) => job.playlistType === "library"))
      playlistManager.scheduleScanLibrary();
  }

  return { repaired, requeued, skipped };
}

function parsePlaylistIdFromFinalPath(finalPath: string) {
  const marker = `${path.sep}${AURRAL_FLOWS_DIR}${path.sep}`;
  const markerIndex = finalPath.indexOf(marker);
  if (markerIndex < 0) return null;
  return finalPath.slice(markerIndex + marker.length).split(path.sep)[0] || null;
}

export async function repairOrphanedPlaylistTrackPaths(options: RestoreOptions = {}) {
  const downloadRoot = path.resolve(options.downloadRoot || resolveDownloadRoot());
  const activeIds = new Set([
    ...flowPlaylistConfig.getFlows().map((flow: { id: string }) => String(flow.id)),
    ...flowPlaylistConfig
      .getStaticPlaylists()
      .map((playlist: { id: string }) => String(playlist.id)),
  ]);

  const removedIds = new Set<string>();
  for (const job of downloadTracker.getDoneSummaries()) {
    const finalPath = path.resolve(job.finalPath);
    const ownerId = parsePlaylistIdFromFinalPath(finalPath);
    if (!ownerId || activeIds.has(ownerId) || removedIds.has(ownerId)) continue;
    if (!(await fileExists(finalPath))) removedIds.add(ownerId);
  }

  let repaired = 0;
  let requeued = 0;
  let skipped = 0;
  for (const removedId of removedIds) {
    const result = await repairJobsUnderRemovedPlaylistDir(removedId, {
      ...options,
      downloadRoot,
    });
    repaired += result.repaired;
    requeued += result.requeued;
    skipped += result.skipped;
  }

  return { repaired, requeued, skipped, removedIds: [...removedIds] };
}

const REUSE_REPAIR_BATCH_SIZE = 50;

// When the sweep first found each file missing. The downloads process exits
// between sweeps, so this is stored.
const MISSING_SINCE_KEY = "missingDownloadsSince";
const missingSinceSchema = v.record(v.string(), v.number());
const readMissingSince = () => dbOps.getJSONSetting(MISSING_SINCE_KEY, missingSinceSchema) ?? {};

// A file someone moved looks deleted until a scan finds it, and the folder it
// moved to may not report changes, as on a network drive. So a missing file is
// downloaded again only once a scan of every folder has not found it. Scans
// do not look for flow files, so those are downloaded again right away.
export async function repairReusableTrackLinks(
  options: RestoreOptions & { batchSize?: number; cursor?: number } = {},
) {
  const downloadRoot = path.resolve(options.downloadRoot || resolveDownloadRoot());
  const doneIds = downloadTracker.getDoneIds();
  const batchSize = Math.max(1, Math.floor(Number(options.batchSize) || REUSE_REPAIR_BATCH_SIZE));
  const cursor = Math.max(0, Math.floor(Number(options.cursor) || 0));
  const start = doneIds.length ? cursor % doneIds.length : 0;
  const batchIds = [...doneIds.slice(start), ...doneIds.slice(0, start)].slice(0, batchSize);
  const missingSince = readMissingSince();
  const jobIds = [...new Set([...Object.keys(missingSince), ...batchIds])];
  const jobs = downloadTracker.getJobs(jobIds);
  const batch = jobIds.flatMap((id) => jobs.get(id) ?? []);
  const flowsRoot = path.join(downloadRoot, AURRAL_FLOWS_DIR);
  const scannedAt = libraryScannedAt();
  const stillMissing: Record<string, number> = {};

  let repaired = 0;
  let requeued = 0;
  let skipped = 0;
  let failures = 0;
  const changedJobs: DownloadJob[] = [];
  for (const job of batch) {
    try {
      const result = await restoreCompletedTrack(job, {
        ...options,
        downloadRoot,
        requeueOnMissing:
          isPathInsideRoot(path.resolve(job.finalPath ?? ""), flowsRoot) ||
          scannedAt > (missingSince[job.id] ?? Infinity),
      });
      if (result.action === "repaired") {
        repaired += 1;
        changedJobs.push(job);
      } else if (result.action === "requeued") {
        requeued += 1;
        changedJobs.push(job);
      } else {
        if (result.action === "missing") stillMissing[job.id] = missingSince[job.id] ?? Date.now();
        skipped += 1;
      }
    } catch (error) {
      failures += 1;
      console.warn(
        `[FileReuse] Failed to repair ${job?.id || "unknown"}: ${asAppError(error)?.message || error}`,
      );
    }
  }

  if (!isDeepStrictEqual(stillMissing, missingSince)) {
    dbOps.setJSONSetting(MISSING_SINCE_KEY, stillMissing);
  }
  const missingIds = Object.keys(stillMissing);
  if (
    missingIds.some((id) => !(id in missingSince)) ||
    (missingIds.length > 0 && !isLibraryScanActive())
  ) {
    scheduleLibraryScanJob();
  }

  const nextCursor = doneIds.length ? (start + batchIds.length) % doneIds.length : 0;
  if (repaired > 0 || requeued > 0) {
    console.log(
      `[FileReuse] Track health sweep repaired ${repaired}, requeued ${requeued} of ${batch.length} checked tracks`,
    );
    syncPlaylistsUsing(changedJobs);
    if (changedJobs.some((job) => job.playlistType === "library"))
      playlistManager.scheduleScanLibrary();
  }
  return {
    scanned: batch.length,
    repaired,
    requeued,
    skipped,
    failures,
    nextCursor,
    total: doneIds.length,
  };
}

export async function refreshPlaylistAfterReuse(
  playlistTypes: string[],
  shouldScheduleLibraryScan = false,
  changedPaths: string[] | null = null,
) {
  playlistManager.requestPlaylistSync([...new Set(playlistTypes)]);
  if (!shouldScheduleLibraryScan) return;
  if (Array.isArray(changedPaths)) {
    scheduleLibraryScanJob({ includeReadOnly: false, changedPaths });
  } else {
    playlistManager.scheduleScanLibrary();
  }
}

const ID_KEYS = ["artistMbid", "albumMbid", "trackMbid"] as const;

// A reused file's IDs are already known, to the Library or to the download it
// came from, so they are not looked up again.
function knownIds(
  track: DownloadTrackInput,
  source: ReuseSource,
  library: ReturnType<typeof getIndexedLibraryFile>,
) {
  return Object.fromEntries(
    ID_KEYS.flatMap((key) => {
      const known = library?.[key] || source.sourceJob?.[key];
      return track[key] || !known ? [] : [[key, known]];
    }),
  );
}

const isPlaylistRequest = (job: DownloadJob | null) =>
  !job?.requestGroupId &&
  job?.requestKind === "track" &&
  Boolean(job.startedByPlaylist || job.cause?.kind === "playlist");

export type PreparedTrackReuse = {
  source: ReuseSource;
  library: ReturnType<typeof getIndexedLibraryFile>;
  finalPath: string;
  targetPlaylistType: string;
};

export type ReuseTrackResult = {
  reused: boolean;
  deferred?: boolean;
  sourceJobId?: string;
  reason?: string | null;
  jobId?: string;
  sourceType?: string;
  sourcePath?: string;
  finalPath?: string;
  albumName?: string | null;
};

export async function prepareReuseTrackForPlaylist(
  track: DownloadTrackInput,
  playlistType: string,
  options: ReuseTrackOptions = {},
): Promise<{ prepared: PreparedTrackReuse } | { prepared: null; result: ReuseTrackResult }> {
  const batch = options.batch;
  const downloadRoot =
    batch?.downloadRoot ?? path.resolve(options.downloadRoot || resolveDownloadRoot());
  const targetPlaylistType = String(options.targetPlaylistType || playlistType || "").trim();
  if (targetPlaylistType === "library") {
    const excluded = new Set(
      (Array.isArray(options.excludeJobIds) ? options.excludeJobIds : [])
        .map((id) => String(id || "").trim())
        .filter(Boolean),
    );
    const activeRows =
      batch?.activeReuseNames ??
      (() => {
        const rows = downloadTracker.getActiveReuseNameRows();
        if (batch) batch.activeReuseNames = rows;
        return rows;
      })();
    const activeSource = activeRows.length
      ? sortReusableJobs(
          downloadTracker.getActiveReuseJobsByTrackName(track.trackName, activeRows),
        ).find((job) => !excluded.has(job.id) && tracksShareLibraryMembership(track, job))
      : undefined;
    if (activeSource) {
      return {
        prepared: null,
        result: {
          reused: false,
          deferred: true,
          sourceJobId: activeSource.id,
          reason: "Waiting for an existing acquisition",
        },
      };
    }
  }
  const { source, reason } = await resolveReusableTrackSource(track, {
    ...options,
    downloadRoot,
    targetPlaylistType,
    anyAlbum:
      options.anyAlbum !== false &&
      targetPlaylistType === "library" &&
      (options.isPlaylistRequest ??
        isPlaylistRequest(downloadTracker.getJob(options.existingJobId))),
  });
  if (!source) return { prepared: null, result: { reused: false, reason } };

  const library = getIndexedLibraryFile(source.sourcePath);
  const finalPath =
    source.sourceType === "aurral" && targetPlaylistType === "library"
      ? (await adoptFileIntoPlaylist(source.sourcePath, targetPlaylistType, downloadRoot, {
          track,
        }))!
      : path.resolve(source.sourcePath);
  if (!(await fileExists(finalPath))) {
    return { prepared: null, result: { reused: false, reason: "Source file is missing" } };
  }
  return { prepared: { source, library, finalPath, targetPlaylistType } };
}

export function commitPreparedReuse(
  prepared: PreparedTrackReuse,
  track: DownloadTrackInput,
  playlistType: string,
  options: ReuseTrackOptions & { cause?: JobCause } = {},
): ReuseTrackResult {
  const { source, library, finalPath, targetPlaylistType } = prepared;
  const batch = options.batch;
  const jobId =
    options.existingJobId ||
    downloadTracker.addJob(track, playlistType, {
      saved: true,
      ...(options.cause && { cause: options.cause }),
    });
  if (!jobId) {
    return { reused: false, reason: "Failed to create reuse job" };
  }
  const metadataPatch = source.albumMetadata ?? knownIds(track, source, library);
  const hasMetadataPatch = Object.keys(metadataPatch).length > 0;
  // A scan in another process fills a file's missing tags from its done job,
  // so the job describes the file before it is done.
  const complete = () => {
    if (hasMetadataPatch) downloadTracker.updateMetadata(jobId, metadataPatch);
    downloadTracker.setDone(
      jobId,
      finalPath,
      source.albumName || track.albumName || null,
      source.externalPath || null,
      {
        reusedLibraryFile: noPlaylistDownloadedFile(finalPath, jobId),
        quality: availableQuality(library),
      },
    );
  };
  if (!source.albumMetadata || !options.existingJobId) {
    if (db.inTransaction) complete();
    else db.transaction(complete)();
  } else if (
    // An album request in another process can take the job over while the
    // file checks above run.
    !db
      .transaction(() => {
        const current = isPlaylistRequest(downloadTracker.getJob(jobId));
        if (current) complete();
        return current;
      })
      .immediate()
  ) {
    return {
      reused: false as const,
      reason: "The request changed while the Library was checked",
    };
  }
  console.log(
    `[FileReuse] Reused ${source.sourceType} track for ${playlistType}: ${track.artistName} - ${track.trackName}`,
  );
  if (!options.skipHistory) {
    recordTrackReused({
      track,
      playlistId: playlistType,
      sourceType: source.sourceType,
    });
  }
  const movedFrom =
    finalPath === path.resolve(source.sourcePath)
      ? []
      : downloadTracker.getDoneByFinalPath(finalPath);
  const refreshTypes = [
    playlistType,
    ...movedFrom.map((job) => job.playlistType),
    ...flowPlaylistConfig.getStaticPlaylistIdsUsingJobs([jobId]),
  ];
  if (batch) {
    for (const type of refreshTypes) batch.pendingRefresh.playlistTypes.add(type);
    if (targetPlaylistType === "library") {
      batch.pendingRefresh.shouldScheduleLibraryScan = true;
      if (track.requestGroupId) {
        batch.pendingRefresh.changedPaths?.add(finalPath);
      } else {
        batch.pendingRefresh.changedPaths = null;
      }
    }
  } else {
    refreshPlaylistAfterReuse(
      refreshTypes,
      targetPlaylistType === "library",
      track.requestGroupId ? [finalPath] : null,
    ).catch((error) => {
      console.warn(
        `[FileReuse] Failed to refresh playlist ${playlistType}: ${asAppError(error)?.message || error}`,
      );
    });
  }
  return {
    reused: true as const,
    jobId,
    sourceType: source.sourceType,
    sourcePath: finalPath,
    finalPath,
    albumName: source.albumName || track.albumName || null,
  };
}

export async function reuseTrackForPlaylist(
  track: DownloadTrackInput,
  playlistType: string,
  options: ReuseTrackOptions = {},
): Promise<ReuseTrackResult> {
  const outcome = await prepareReuseTrackForPlaylist(track, playlistType, options);
  if (!outcome.prepared) return outcome.result;
  return commitPreparedReuse(outcome.prepared, track, playlistType, options);
}
