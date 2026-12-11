import fs from "fs/promises";
import path from "path";
import { isDeepStrictEqual } from "node:util";
import * as v from "valibot";
import { asAppError } from "../../../lib/errors.ts";
import { normalizeAlbumKey } from "../trackMatching/titleText.ts";
import { dbOps } from "../../db/helpers/index.ts";
import {
  type DownloadJob,
  downloadTracker,
  type DownloadTrackInput,
  type JobCause,
} from "./downloadTracker.ts";
import { db } from "../../config/db-sqlite.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import { tracksShareMembership } from "../playlists/playlistTracks.ts";
import { getLibraryTrackTitle } from "../libraryQueryService.ts";
import { findLibraryCopies, year } from "../libraryTrackLookup.ts";
import {
  getIndexedLibraryFile,
  getLibraryMediaFile,
  isSameLibraryName,
} from "../libraryMediaStore.ts";
import { parseFile } from "../musicMetadata.ts";
import type { LibraryMediaFilesRow } from "../../db/rows.ts";
import { classifyLibraryFileQuality, getQualityProfile } from "../qualityProfile.ts";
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
  writeImportedFileMetadata,
} from "../downloadUtils.ts";
import {
  AURRAL_FLOWS_DIR,
  buildTrackDestination,
  isPathInsideRoot,
  resolveDownloadRoot,
} from "../downloadPaths.ts";
import { recordTrackJobCompleted, recordTrackReused } from "../aurralHistoryService.ts";
import { recordRequestGroupDownloaded } from "../aurralHistoryRequests.ts";
import { playlistManager } from "../playlists/playlistManager.ts";
import { isPathWithin, readOnlyFolderPaths } from "../libraryFolders.ts";

type SourceOptions = {
  targetPlaylistType?: string | null;
  downloadRoot?: string | null;
  excludeJobIds?: string[] | null;
  anyAlbum?: boolean;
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
  crossReleaseCopy?: boolean;
  albumName: string | null;
  albumMetadata?: DownloadTrackInput;
};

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

async function statFilesystemLocation(targetPath: string | null | undefined) {
  const resolved = path.resolve(String(targetPath || ""));
  if (!resolved) {
    throw new Error("empty path");
  }

  let current = resolved;
  for (;;) {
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
    const leftCreated = Number(left.createdAt || 0);
    const rightCreated = Number(right.createdAt || 0);
    if (leftCreated !== rightCreated) return leftCreated - rightCreated;
    return String(left.id || "").localeCompare(String(right.id || ""));
  });
}

function selectPreferredJob<T extends DownloadJob>(jobs: T[]): T | undefined {
  const staticJobs = jobs.filter((job) => !isFlowPlaylistType(job.playlistType));
  const flowJobs = jobs.filter((job) => isFlowPlaylistType(job.playlistType));
  return sortReusableJobs(staticJobs)[0] || sortReusableJobs(flowJobs)[0];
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
  if (!baseName.endsWith(` - ${title}`)) return false;
  const position = /^(?:(\d+)-)?(\d{2,3}) - $/.exec(baseName.slice(0, -title.length));
  if (!position) return false;
  return (
    (!trackNumber || Number(position[2]) === trackNumber) &&
    Number(position[1] || 1) === (discNumber || 1)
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

function matchesTagName(fileValue: string, wantedValue: string, requiredByTruncation: boolean) {
  if (requiredByTruncation) {
    return Boolean(fileValue && wantedValue && isSameLibraryName(fileValue, wantedValue));
  }
  return !fileValue || !wantedValue || isSameLibraryName(fileValue, wantedValue);
}

function matchesRecordingTag(
  fileRecordingMbid: string,
  track: DownloadTrackInput,
  requireRecordingMbid: boolean,
): { ok: boolean; recordingMatches: boolean } {
  const wantedRecordingMbids = new Set(
    [
      track.trackMbid,
      ...(Array.isArray(track.recordingMbidAliases) ? track.recordingMbidAliases : []),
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
  if (requireRecordingMbid && !recordingMatches) {
    return { ok: false, recordingMatches };
  }
  if (fileRecordingMbid && wantedRecordingMbids.size > 0 && !recordingMatches) {
    return { ok: false, recordingMatches };
  }
  return { ok: true, recordingMatches };
}

function matchesAlbumTag(
  common: Awaited<ReturnType<typeof parseFile>>["common"],
  track: DownloadTrackInput,
  albumTruncated: boolean,
) {
  const fileAlbumMbid = String(common.mbReleaseGroupId || "")
    .trim()
    .toLowerCase();
  const wantedAlbumMbid = String(track.albumMbid || "")
    .trim()
    .toLowerCase();
  const albumMbidMatches = Boolean(
    fileAlbumMbid && wantedAlbumMbid && fileAlbumMbid === wantedAlbumMbid,
  );
  if (fileAlbumMbid && wantedAlbumMbid && !albumMbidMatches) return false;
  if (albumMbidMatches) return true;
  return matchesTagName(
    String(common.album || "").trim(),
    String(track.albumName || "").trim(),
    albumTruncated,
  );
}

const trimmedString = (value: unknown) => String(value || "").trim();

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
    const { common } = await parseFile(filePath, {
      skipCovers: true,
      duration: false,
    });
    const fileRecordingMbid = trimmedString(common.mbRecordingId).toLowerCase();
    const recording = matchesRecordingTag(fileRecordingMbid, track, requireRecordingMbid);
    if (!recording.ok) return false;
    const titleOk =
      recording.recordingMatches ||
      matchesTagName(trimmedString(common.title), trimmedString(track.trackName), titleTruncated);
    const artistOk = matchesTagName(
      trimmedString(common.albumArtist || common.artist),
      trimmedString(track.artistName),
      artistTruncated,
    );
    return titleOk && artistOk && matchesAlbumTag(common, track, albumTruncated);
  } catch {
    return false;
  }
}

type LocalCandidateDir = {
  dir: string;
  artistTruncated: boolean;
  albumTruncated: boolean;
};

function buildLocalCandidateDirs(
  track: DownloadTrackInput,
  root: string,
  targetPlaylistType: string,
): LocalCandidateDir[] {
  const ephemeral = isFlowPlaylistType(targetPlaylistType);
  const artistDir = sanitizePathPart(track.artistName, "Unknown Artist");
  const albumDir = sanitizePathPart(track.albumName, "Unknown Album");
  const legacyArtistDir = legacySanitizedPart(track.artistName, "Unknown Artist");
  const legacyAlbumDir = legacySanitizedPart(track.albumName, "Unknown Album");
  const hasTruncatedArtist = legacyArtistDir !== artistDir;
  const hasTruncatedAlbum = legacyAlbumDir !== albumDir;
  const legacyArtistUsable =
    hasTruncatedArtist && Buffer.byteLength(legacyArtistDir, "utf8") <= MAX_PATH_COMPONENT_BYTES;
  const legacyAlbumUsable =
    hasTruncatedAlbum && Buffer.byteLength(legacyAlbumDir, "utf8") <= MAX_PATH_COMPONENT_BYTES;

  const dirFor = (artist: string, album: string) =>
    ephemeral
      ? path.resolve(root, AURRAL_FLOWS_DIR, targetPlaylistType, artist, album)
      : path.resolve(root, artist, album);
  const seenDirs = new Set<string>();
  const candidateDirs: LocalCandidateDir[] = [];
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
  return candidateDirs;
}

function hasAnyRecordingMbid(track: DownloadTrackInput) {
  return Boolean(
    trimmedString(track.trackMbid) ||
    (Array.isArray(track.recordingMbidAliases) && track.recordingMbidAliases.length > 0),
  );
}

function parseLeadingTrackPosition(baseName: string, trackNumber: number | null) {
  const posMatch = !trackNumber ? /^(?:(\d+)-)?(\d{2,3}) - /.exec(baseName) : null;
  return {
    fileTrackNumber: posMatch?.[2] ? Number(posMatch[2]) : null,
    fileDiscNumber: posMatch?.[1] ? Number(posMatch[1]) : null,
  };
}

function resolveExpectedAtFilePosition(
  baseName: string,
  ext: string,
  track: DownloadTrackInput,
  trackNumber: number | null,
  discNumber: number | null,
) {
  const { fileTrackNumber, fileDiscNumber } = parseLeadingTrackPosition(baseName, trackNumber);
  const requireRecordingMbid = Boolean(
    !discNumber && fileDiscNumber !== null && fileDiscNumber > 1,
  );
  const discMatches = discNumber
    ? (fileDiscNumber ?? 1) === discNumber
    : !requireRecordingMbid || hasAnyRecordingMbid(track);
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
  return { expectedAtFilePosition, requireRecordingMbid };
}

function matchLocalFilenameForTrack(
  file: string,
  track: DownloadTrackInput,
  legacyBaseName: string,
  trackNumber: number | null,
  discNumber: number | null,
) {
  const rawExt = path.extname(file);
  const ext = rawExt.toLowerCase();
  if (!VALID_AUDIO_EXTENSIONS.has(ext)) return null;
  const baseName = path.basename(file, rawExt);
  const expectedFileBaseName = path.basename(buildTrackFileName(track, ext), ext);
  const { expectedAtFilePosition, requireRecordingMbid } = resolveExpectedAtFilePosition(
    baseName,
    ext,
    track,
    trackNumber,
    discNumber,
  );
  const legacyMatch = isTrackFileBaseName(baseName, legacyBaseName, trackNumber, discNumber);
  const canonicalMatch =
    baseName === expectedFileBaseName ||
    (expectedAtFilePosition !== null && baseName === expectedAtFilePosition);
  if (!canonicalMatch && !legacyMatch) return null;
  return { ext, baseName, canonicalMatch, legacyMatch, requireRecordingMbid };
}

function resolveLocalTruncationAmbiguity(
  destinationDir: string,
  artistTruncated: boolean,
  albumTruncated: boolean,
  matched: NonNullable<ReturnType<typeof matchLocalFilenameForTrack>>,
) {
  const bareBaseName = matched.baseName.replace(/^(?:\d+-)?\d{2,3} - /, "");
  const titleTruncated =
    (matched.canonicalMatch && !matched.legacyMatch) ||
    couldHaveBeenTruncated(bareBaseName, MAX_SANITIZED_PART_BYTES) ||
    couldHaveBeenTruncated(`${matched.baseName}${matched.ext}`, MAX_TRACK_FILENAME_BYTES);
  const isArtistAmbiguous =
    artistTruncated ||
    couldHaveBeenTruncated(path.basename(path.dirname(destinationDir)), MAX_SANITIZED_PART_BYTES);
  const isAlbumAmbiguous =
    albumTruncated ||
    couldHaveBeenTruncated(path.basename(destinationDir), MAX_SANITIZED_PART_BYTES);
  return {
    needsCheck:
      titleTruncated || isArtistAmbiguous || isAlbumAmbiguous || matched.requireRecordingMbid,
    titleTruncated,
    artistTruncated: isArtistAmbiguous,
    albumTruncated: isAlbumAmbiguous,
    requireRecordingMbid: matched.requireRecordingMbid,
  };
}

async function verifyLocalMatchedFile(params: {
  destinationDir: string;
  file: string;
  root: string;
  track: DownloadTrackInput;
  artistTruncated: boolean;
  albumTruncated: boolean;
  matched: NonNullable<ReturnType<typeof matchLocalFilenameForTrack>>;
}) {
  const { destinationDir, file, root, track, artistTruncated, albumTruncated, matched } = params;
  const resolvedFilePath = path.resolve(path.join(destinationDir, file));
  if (!isPathInsideRoot(resolvedFilePath, root)) return null;
  const stat = await fs.stat(resolvedFilePath);
  if (!stat.isFile() || stat.size === 0) return null;
  const ambiguity = resolveLocalTruncationAmbiguity(
    destinationDir,
    artistTruncated,
    albumTruncated,
    matched,
  );
  if (
    ambiguity.needsCheck &&
    !(await truncatedFileMatchesTrack(resolvedFilePath, track, ambiguity))
  ) {
    return null;
  }
  return resolvedFilePath;
}

async function searchLocalCandidateDirectory(params: {
  candidate: LocalCandidateDir;
  root: string;
  track: DownloadTrackInput;
  legacyBaseName: string;
  trackNumber: number | null;
  discNumber: number | null;
}) {
  const { candidate, root, track, legacyBaseName, trackNumber, discNumber } = params;
  const { dir: destinationDir, artistTruncated, albumTruncated } = candidate;
  if (!isPathInsideRoot(destinationDir, root)) return null;
  try {
    for (const file of await fs.readdir(destinationDir)) {
      const matched = matchLocalFilenameForTrack(
        file,
        track,
        legacyBaseName,
        trackNumber,
        discNumber,
      );
      if (!matched) continue;
      const resolvedFilePath = await verifyLocalMatchedFile({
        destinationDir,
        file,
        root,
        track,
        artistTruncated,
        albumTruncated,
        matched,
      });
      if (resolvedFilePath) return resolvedFilePath;
    }
  } catch (error) {
    const failure = asAppError(error);
    if (failure?.code !== "ENOENT") {
      console.warn(
        `[FileReuse] Failed to check local existing source at ${destinationDir}: ${failure?.message}`,
      );
    }
  }
  return null;
}

async function findLocalExistingSource(
  track: DownloadTrackInput,
  options: SourceOptions = {},
): Promise<ReuseSource | null> {
  const targetPlaylistType = sanitizePathPart(options.targetPlaylistType, "");
  if (!targetPlaylistType) return null;
  const root = path.resolve(options.downloadRoot || resolveDownloadRoot());
  const legacyBaseName = legacySanitizedPart(track.trackName, "Unknown Track");
  const trackNumber = normalizePositiveInteger(track.trackNumber);
  const discNumber = normalizePositiveInteger(track.discNumber);

  for (const candidate of buildLocalCandidateDirs(track, root, targetPlaylistType)) {
    const resolvedFilePath = await searchLocalCandidateDirectory({
      candidate,
      root,
      track,
      legacyBaseName,
      trackNumber,
      discNumber,
    });
    if (resolvedFilePath) {
      return {
        sourceType: "aurral",
        sourcePath: resolvedFilePath,
        sourceJob: null,
        albumName: track.albumName || null,
      };
    }
  }
  return null;
}

function valuesConflict(left: string, right: string) {
  return Boolean(left && right && left !== right);
}

function tracksShareLibraryMembership(left: DownloadTrackInput, right: DownloadTrackInput) {
  if (valuesConflict(String(left.trackMbid || "").trim(), String(right.trackMbid || "").trim())) {
    return false;
  }
  if (valuesConflict(String(left.albumMbid || "").trim(), String(right.albumMbid || "").trim())) {
    return false;
  }
  if (valuesConflict(normalizeAlbumKey(left.albumName), normalizeAlbumKey(right.albumName))) {
    return false;
  }
  return tracksShareMembership(left, right);
}

const requiresSameAlbum = (options: SourceOptions) =>
  options.anyAlbum === false ||
  (String(options.targetPlaylistType || "").trim() === "library" && !options.anyAlbum);

function jobAlbumMatchRank(job: DownloadJob, track: DownloadTrackInput) {
  const wantedMbid = String(track.albumMbid || "").trim();
  const jobMbid = String(job.albumMbid || "").trim();
  if (wantedMbid) {
    if (jobMbid === wantedMbid) return 2;
    if (jobMbid) return 0;
  }
  const wantedAlbum = normalizeAlbumKey(track.albumName);
  if (wantedAlbum && normalizeAlbumKey(job.albumName) === wantedAlbum) {
    return 1;
  }
  return 0;
}

function isReusableAurralCandidate(
  job: DownloadJob,
  track: DownloadTrackInput,
  excludeJobIds: Set<string>,
  targetPlaylistType: string,
  strictAlbum: boolean,
  wantedTrackMbid: string,
) {
  if (excludeJobIds.has(String(job.id || ""))) return false;
  if (!job.finalPath || typeof job.finalPath !== "string") return false;
  if (targetPlaylistType && String(job.playlistType || "") === targetPlaylistType) return false;
  const sameRecording =
    Boolean(wantedTrackMbid) && String(job.trackMbid || "").trim() === wantedTrackMbid;
  return strictAlbum || !sameRecording
    ? tracksShareLibraryMembership(track, job)
    : tracksShareMembership(track, job);
}

function pickBestAurralJob(candidates: DownloadJob[], track: DownloadTrackInput) {
  const bestRank = candidates.reduce(
    (best, job) => Math.max(best, jobAlbumMatchRank(job, track)),
    0,
  );
  const pool =
    bestRank > 0
      ? candidates.filter((job) => jobAlbumMatchRank(job, track) === bestRank)
      : candidates;
  return selectPreferredJob(pool);
}

function toExcludedJobIdSet(excludeJobIds: string[] | null | undefined) {
  return new Set(
    (Array.isArray(excludeJobIds) ? excludeJobIds : []).map(trimmedString).filter(Boolean),
  );
}

async function findAurralSource(
  track: DownloadTrackInput,
  options: SourceOptions = {},
): Promise<ReuseSource | null> {
  const targetPlaylistType = trimmedString(options.targetPlaylistType);
  const strictAlbum = targetPlaylistType === "library" || options.anyAlbum === false;
  const excludeJobIds = toExcludedJobIdSet(options.excludeJobIds);
  const wantedTrackMbid = trimmedString(track.trackMbid);
  const candidates: DownloadJob[] = [];
  for (const job of downloadTracker.getDoneByTrackName(track.trackName)) {
    if (
      !isReusableAurralCandidate(
        job,
        track,
        excludeJobIds,
        targetPlaylistType,
        strictAlbum,
        wantedTrackMbid,
      )
    ) {
      continue;
    }
    if (!job.finalPath || !(await fileExists(job.finalPath))) continue;
    candidates.push(job);
  }
  const sourceJob = pickBestAurralJob(candidates, track);
  if (!sourceJob?.finalPath) return null;
  return {
    sourceType: "aurral",
    sourcePath: path.resolve(sourceJob.finalPath),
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
    const existingQuality =
      job.qualityCheckedAt != null
        ? {
            tier: job.qualityTier,
            format: job.qualityFormat,
            bitrateKbps: job.qualityBitrateKbps,
            sampleRate: job.qualitySampleRate,
            bitDepth: job.qualityBitDepth,
            checkedAt: job.qualityCheckedAt,
          }
        : undefined;
    downloadTracker.setDone(
      job.id,
      resolvedNew,
      albumName || job.albumName || null,
      job.externalPath || null,
      existingQuality ? { quality: existingQuality } : undefined,
    );
  }
}

function buildAdoptedDestinationPath(
  resolvedSource: string,
  root: string,
  flowsRoot: string,
  targetRoot: string,
  track: DownloadTrackInput | undefined,
) {
  const sourcePlaylistId = parsePlaylistIdFromFinalPath(resolvedSource);
  const sourceRoot = sourcePlaylistId ? path.resolve(flowsRoot, sourcePlaylistId) : null;
  const relative =
    sourceRoot && isPathInsideRoot(resolvedSource, sourceRoot)
      ? path.relative(sourceRoot, resolvedSource)
      : path.basename(resolvedSource);
  const segments = relative.split(path.sep).filter(Boolean);
  const artistDir = sanitizePathPart(track?.artistName || segments.at(-3), "Unknown Artist");
  const albumDir = sanitizePathPart(track?.albumName || segments.at(-2), "Unknown Album");
  return joinUnderRoot(
    targetRoot,
    targetRoot === root
      ? buildTrackDestination(null, artistDir, albumDir, {
          root,
          album: track,
        })
      : path.join(artistDir, albumDir),
    path.basename(resolvedSource),
  );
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

  const destPath = buildAdoptedDestinationPath(
    resolvedSource,
    root,
    flowsRoot,
    targetRoot,
    options.track,
  );
  const committed = await commitDownloadedFile(resolvedSource, destPath);
  retargetJobsToPath(resolvedSource, committed);
  return path.resolve(committed);
}

async function collectSharedJobsInRemovedDir(removedDir: string, safePlaylistType: string) {
  const byPath = new Map<string, DownloadJob[]>();
  for (const job of downloadTracker.getDoneInFolder(removedDir)) {
    if (job.status !== "done" || String(job.playlistType || "") === safePlaylistType) continue;
    const finalPath = path.resolve(job.finalPath);
    if (!(await fileExists(finalPath))) continue;
    const list = byPath.get(finalPath) || [];
    list.push(job);
    byPath.set(finalPath, list);
  }
  return byPath;
}

export async function relocateSharedFilesBeforePlaylistRemoval(
  playlistType: string,
  options: { downloadRoot?: string | null } = {},
) {
  const downloadRoot = path.resolve(options.downloadRoot || resolveDownloadRoot());
  const safePlaylistType = String(playlistType || "").trim();
  if (!safePlaylistType) return { relocated: 0 };

  const removedDir = path.resolve(downloadRoot, AURRAL_FLOWS_DIR, safePlaylistType);
  const byPath = await collectSharedJobsInRemovedDir(removedDir, safePlaylistType);

  let relocated = 0;
  for (const [oldPath, jobs] of byPath) {
    const survivor = selectPreferredJob(jobs);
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
  if (matchingJobs.some((job) => job.externalPath)) {
    return { action: "skipped" };
  }
  const others = matchingJobs.filter((job) => !excludeJobIds.has(String(job.id || "")));
  const survivor = selectPreferredJob(others);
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

function albumMatchesRequested(
  album: {
    mbid: string | null;
    releaseGroupMbid: string | null;
    title: string;
  },
  track: DownloadTrackInput,
) {
  const albumMbid = String(track.albumMbid || "").trim();
  if (albumMbid) {
    return [album.mbid, album.releaseGroupMbid].some(
      (value) => String(value || "").trim() === albumMbid,
    );
  }
  const albumName = normalizeAlbumKey(track.albumName);
  return !albumName || normalizeAlbumKey(album.title) === albumName;
}

type LibraryCopyCandidate = ReturnType<typeof findLibraryCopies>[number];

const CROSS_RELEASE_DURATION_TOLERANCE_MS = 10_000;

function matchesCrossReleaseRecording(
  candidate: LibraryCopyCandidate,
  requestedTrackMbid: string,
  allowCrossReleaseCopy: boolean,
) {
  return (
    allowCrossReleaseCopy &&
    Boolean(requestedTrackMbid) &&
    candidate.sameRecording &&
    Number.isFinite(candidate.lengthGap) &&
    candidate.lengthGap <= CROSS_RELEASE_DURATION_TOLERANCE_MS
  );
}

function matchesCopyPositionConstraint(
  candidate: LibraryCopyCandidate,
  sameAlbumOnly: boolean,
  matchesAlbum: boolean,
  requestedTrackMbid: string,
  requestedTrackNumber: number | null,
  requestedDiscNumber: number,
  allowCrossReleaseCopy: boolean,
) {
  if (
    sameAlbumOnly &&
    !matchesAlbum &&
    !matchesCrossReleaseRecording(candidate, requestedTrackMbid, allowCrossReleaseCopy)
  ) {
    return false;
  }
  if (requestedTrackMbid && !candidate.sameRecording) return false;
  if (
    requestedTrackNumber &&
    !candidate.sameRecording &&
    candidate.place.trackNumber &&
    (candidate.place.trackNumber !== requestedTrackNumber ||
      (candidate.place.discNumber || 1) !== requestedDiscNumber)
  ) {
    return false;
  }
  return true;
}

function resolveCopyQueryContext(
  track: DownloadTrackInput,
  sameAlbumOnly: boolean,
  cachedReadOnlyFolders?: string[],
) {
  return {
    readOnlyFolders: cachedReadOnlyFolders ?? readOnlyFolderPaths(),
    albumSpecified: Boolean(
      String(track.albumMbid || "").trim() || normalizeAlbumKey(track.albumName),
    ),
    requestedTrackMbid: sameAlbumOnly ? String(track.trackMbid || "").trim() : "",
    requestedTrackNumber:
      sameAlbumOnly && track.requestGroupId ? normalizePositiveInteger(track.trackNumber) : null,
    requestedDiscNumber: normalizePositiveInteger(track.discNumber) || 1,
  };
}

function buildCrossAlbumMetadata(candidate: LibraryCopyCandidate, sourcePath: string) {
  const { album, place } = candidate;
  const library = getIndexedLibraryFile(sourcePath);
  return {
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
  };
}

function buildCopyReuseSource(
  candidate: LibraryCopyCandidate,
  sourcePath: string,
  external: boolean,
  needsAlbumMetadata: boolean,
  crossReleaseCopy = false,
): ReuseSource {
  const { file, album } = candidate;
  return {
    sourceType: file.source,
    sourcePath,
    ...(external && !crossReleaseCopy && { externalPath: file.path }),
    ...(crossReleaseCopy && { crossReleaseCopy: true }),
    albumName: crossReleaseCopy ? null : album.title,
    ...(needsAlbumMetadata && {
      albumMetadata: buildCrossAlbumMetadata(candidate, sourcePath),
    }),
  };
}

function meetsQualityProfileForCopy(sourcePath: string) {
  const quality = availableQuality(getIndexedLibraryFile(sourcePath));
  if (!quality?.tier) return true;
  return getQualityProfile().enabled.includes(quality.tier);
}

async function evaluateCopyCandidate(
  candidate: LibraryCopyCandidate,
  track: DownloadTrackInput,
  ctx: ReturnType<typeof resolveCopyQueryContext>,
  sameAlbumOnly: boolean,
  crossAlbumMetadata: boolean,
  allowCrossReleaseCopy: boolean,
): Promise<ReuseSource | null> {
  const matchesAlbum = albumMatchesRequested(candidate.album, track);
  if (
    !matchesCopyPositionConstraint(
      candidate,
      sameAlbumOnly,
      matchesAlbum,
      ctx.requestedTrackMbid,
      ctx.requestedTrackNumber,
      ctx.requestedDiscNumber,
      allowCrossReleaseCopy,
    )
  ) {
    return null;
  }
  const sourcePath = path.resolve(candidate.file.path);
  const external = candidate.file.source === "readonly";
  if (external && !ctx.readOnlyFolders.some((folder) => isPathWithin(folder, sourcePath))) {
    return null;
  }
  const crossReleaseCopy = sameAlbumOnly && !matchesAlbum;
  if (crossReleaseCopy && !meetsQualityProfileForCopy(sourcePath)) {
    return null;
  }
  if (!(await fileExists(sourcePath))) return null;
  const needsAlbumMetadata =
    crossAlbumMetadata && !crossReleaseCopy && !(ctx.albumSpecified && matchesAlbum);
  return buildCopyReuseSource(
    candidate,
    sourcePath,
    external,
    needsAlbumMetadata,
    crossReleaseCopy,
  );
}

async function findCopySource(
  track: DownloadTrackInput,
  {
    sameAlbumOnly = false,
    crossAlbumMetadata = false,
    allowCrossReleaseCopy = false,
    readOnlyFolders: cachedReadOnlyFolders,
  }: {
    sameAlbumOnly?: boolean;
    crossAlbumMetadata?: boolean;
    allowCrossReleaseCopy?: boolean;
    readOnlyFolders?: string[];
  } = {},
): Promise<ReuseSource | null> {
  const ctx = resolveCopyQueryContext(track, sameAlbumOnly, cachedReadOnlyFolders);
  for (const candidate of findLibraryCopies(track)) {
    const source = await evaluateCopyCandidate(
      candidate,
      track,
      ctx,
      sameAlbumOnly,
      crossAlbumMetadata,
      allowCrossReleaseCopy,
    );
    if (source) return source;
  }
  return null;
}

export async function resolveReusableTrackSource(
  track: DownloadTrackInput,
  options: SourceOptions = {},
) {
  const localSource = await findLocalExistingSource(track, options);
  if (localSource) return { source: localSource, reason: null };

  const aurralSource = await findAurralSource(track, options);
  if (aurralSource) return { source: aurralSource, reason: null };
  const copySource = await findCopySource(track, {
    sameAlbumOnly: requiresSameAlbum(options),
    crossAlbumMetadata: Boolean(options.anyAlbum),
    allowCrossReleaseCopy: true,
  });
  if (copySource) return { source: copySource, reason: null };
  return {
    source: null,
    reason: "No reusable Library or read-only folder file found",
  };
}

export async function resolveRepairTrackSource(
  track: DownloadTrackInput,
  options: SourceOptions = {},
) {
  const localSource = await findLocalExistingSource(track, options);
  if (localSource) return { source: localSource, reason: null };

  const copySource = await findCopySource(track, {
    sameAlbumOnly: requiresSameAlbum(options),
    crossAlbumMetadata: false,
  });
  if (copySource) return { source: copySource, reason: null };
  const aurralSource = await findAurralSource(track, options);
  if (aurralSource) return { source: aurralSource, reason: null };
  return {
    source: null,
    reason: "No reusable Library or read-only folder file found",
  };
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

async function applyResolvedRepairSource(job: DownloadJob, finalPath: string, source: ReuseSource) {
  const sourcePath = path.resolve(source.sourcePath);
  if (!(await fileExists(sourcePath))) return null;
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

function handleUnrepairedMissingTrack(
  job: DownloadJob,
  finalPath: string,
  reason: string | null,
  requeueOnMissing: boolean | undefined,
) {
  if (getLibraryMediaFile({ source: "readonly", path: finalPath })?.available === 0) {
    return {
      action: "skipped",
      reason: "Its read-only folder is not connected",
    };
  }
  if (requeueOnMissing === false) {
    return {
      action: "missing",
      reason: reason || "No reusable source found",
    };
  }
  if (!downloadTracker.setPending(job.id, "Track file is missing")) {
    return { action: "skipped", reason: "Failed to requeue track" };
  }
  console.log(
    `[FileReuse] Requeued missing track for ${job.playlistType}: ${job.artistName} - ${job.trackName}`,
  );
  return { action: "requeued", reason: reason || "No reusable source found" };
}

export async function restoreCompletedTrack(job: DownloadJob, options: RestoreOptions = {}) {
  if (job.status !== "done") {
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
    const repaired = await applyResolvedRepairSource(job, finalPath, source);
    if (repaired) return repaired;
  }
  return handleUnrepairedMissingTrack(job, finalPath, reason, options.requeueOnMissing);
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

const resolveReplacedFileSource: typeof resolveRepairTrackSource = (track, options) =>
  resolveRepairTrackSource(track, options);

function indexedTitles(changed: Set<string>) {
  const titles = new Set<string>();
  for (const filePath of changed) {
    const media = indexedFile(filePath);
    const title = media?.available === 1 ? getLibraryTrackTitle(media.track_id) : null;
    if (title) titles.add(title);
  }
  return titles;
}

// Jobs whose file left the Library, for the tracks of the files a scan indexed.
function jobsMissingIndexedTrack(titles: Set<string>) {
  return new Set(
    [...titles].flatMap((title) =>
      downloadTracker
        .getDoneByTrackName(title)
        .filter((job) => job.finalPath && !indexedFile(path.resolve(job.finalPath)))
        .map((job) => job.id),
    ),
  );
}

function syncFollowedJobQualities(followed: Map<string, string[]>) {
  for (const [filePath, jobIds] of followed) {
    const media = indexedFile(filePath);
    if (media?.available !== 1) continue;
    const quality = classifyLibraryFileQuality(media);
    for (const jobId of jobIds) {
      const job = downloadTracker.getJob(jobId);
      if (job && !sameQuality(job, quality)) {
        downloadTracker.updateQuality(jobId, quality);
      }
    }
  }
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
  const titles = indexedTitles(changed);
  const missingTrackJobIds = jobsMissingIndexedTrack(titles);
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
  syncFollowedJobQualities(followed);
  syncPlaylistsUsing(repairedJobs);
  await fillFailedLibraryJobs(titles);
}

// A failed Library job whose track a scan indexed gets the reuse check a
// retry would run, so a file that arrives after the failure fills it.
async function fillFailedLibraryJobs(titles: Set<string>) {
  const failedIds = downloadTracker
    .getLibrarySummariesByTrackNames([...titles])
    .flatMap((job) => (job.status === "failed" ? [job.id] : []));
  if (failedIds.length === 0) return;
  const filled: DownloadJob[] = [];
  for (const job of downloadTracker.getJobs(failedIds).values()) {
    if (job.status !== "failed" || job.upgradeForJobId) continue;
    if (await fillJobFromLibrary(job)) filled.push(job);
  }
  syncPlaylistsUsing(filled);
}

// A job the Library fills after its search started completes like a linked
// Library file: its Activity entry and its album request follow.
export async function fillJobFromLibrary(job: DownloadJob) {
  const reuse = await reuseTrackForPlaylist(job, job.playlistType, {
    existingJobId: job.id,
    excludeJobIds: [job.id],
  });
  if (!reuse.reused) return false;
  const filled = downloadTracker.getJob(job.id);
  if (filled) recordTrackJobCompleted(filled, "Reused");
  if (job.requestGroupId && reuse.finalPath) {
    await recordRequestGroupDownloaded(job.requestGroupId, reuse.finalPath);
  }
  return true;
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
    if (keptFolders.some((folder) => isWithinFolder(folder, finalPath))) {
      continue;
    }
    const removed = removedFolders.some((folder) => isWithinFolder(folder, finalPath));
    if (removed && downloadTracker.setPending(job.id, reason)) {
      requeued += 1;
    }
  }
  return requeued;
}

async function repairSingleRemovedDirJob(
  job: DownloadJob,
  downloadRoot: string,
  options: RestoreOptions,
): Promise<"repaired" | "requeued" | "skipped" | "unchanged"> {
  if (job.status !== "done") return "unchanged";
  if (await fileExists(path.resolve(job.finalPath))) return "unchanged";
  const result = await restoreCompletedTrack(job, {
    ...options,
    downloadRoot,
    requeueOnMissing: true,
  });
  if (result.action === "repaired") return "repaired";
  if (result.action === "requeued") return "requeued";
  return downloadTracker.setPending(job.id, "Source playlist was removed") ? "requeued" : "skipped";
}

export async function repairJobsUnderRemovedPlaylistDir(
  playlistType: string,
  options: RestoreOptions = {},
) {
  const downloadRoot = path.resolve(options.downloadRoot || resolveDownloadRoot());
  const safePlaylistType = String(playlistType || "").trim();
  if (!safePlaylistType) return { repaired: 0, requeued: 0, skipped: 0 };

  const removedDir = path.resolve(downloadRoot, AURRAL_FLOWS_DIR, safePlaylistType);
  let repaired = 0;
  let requeued = 0;
  let skipped = 0;
  const changedJobs: DownloadJob[] = [];

  for (const job of downloadTracker.getDoneInFolder(removedDir)) {
    const outcome = await repairSingleRemovedDirJob(job, downloadRoot, options);
    if (outcome === "repaired") {
      repaired += 1;
      changedJobs.push(job);
    } else if (outcome === "requeued") {
      requeued += 1;
      changedJobs.push(job);
    } else if (outcome === "skipped") {
      skipped += 1;
    }
  }

  if (repaired > 0 || requeued > 0) {
    syncPlaylistsUsing(changedJobs);
    if (changedJobs.some((job) => job.playlistType === "library")) {
      playlistManager.scheduleScanLibrary();
    }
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
    if (!ownerId || activeIds.has(ownerId) || removedIds.has(ownerId)) {
      continue;
    }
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

function selectRepairTrackBatch(
  doneIds: string[],
  missingSince: Record<string, number>,
  options: { batchSize?: number; cursor?: number },
) {
  const batchSize = Math.max(1, Math.floor(Number(options.batchSize) || REUSE_REPAIR_BATCH_SIZE));
  const cursor = Math.max(0, Math.floor(Number(options.cursor) || 0));
  const start = doneIds.length ? cursor % doneIds.length : 0;
  const batchIds = [...doneIds.slice(start), ...doneIds.slice(0, start)].slice(0, batchSize);
  const jobIds = [...new Set([...Object.keys(missingSince), ...batchIds])];
  const jobs = downloadTracker.getJobs(jobIds);
  const batch = jobIds.flatMap((id) => jobs.get(id) ?? []);
  const nextCursor = doneIds.length ? (start + batchIds.length) % doneIds.length : 0;
  return { batch, nextCursor };
}

function updateMissingDownloadsTracking(
  stillMissing: Record<string, number>,
  missingSince: Record<string, number>,
) {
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
}

async function runSingleRepairSweepJob(params: {
  job: DownloadJob;
  options: RestoreOptions;
  downloadRoot: string;
  flowsRoot: string;
  scannedAt: number;
  missingSince: Record<string, number>;
  stillMissing: Record<string, number>;
}): Promise<"repaired" | "requeued" | "skipped" | "failed"> {
  const { job, options, downloadRoot, flowsRoot, scannedAt, missingSince, stillMissing } = params;
  try {
    const result = await restoreCompletedTrack(job, {
      ...options,
      downloadRoot,
      requeueOnMissing:
        isPathInsideRoot(path.resolve(job.finalPath ?? ""), flowsRoot) ||
        scannedAt > (missingSince[job.id] ?? Infinity),
    });
    if (result.action === "repaired") return "repaired";
    if (result.action === "requeued") return "requeued";
    if (result.action === "missing") {
      stillMissing[job.id] = missingSince[job.id] ?? Date.now();
    }
    return "skipped";
  } catch (error) {
    console.warn(
      `[FileReuse] Failed to repair ${job.id || "unknown"}: ${asAppError(error)?.message || error}`,
    );
    return "failed";
  }
}

// A file someone moved looks deleted until a scan finds it, and the folder it
// moved to may not report changes, as on a network drive. So a missing file is
// downloaded again only once a scan of every folder has not found it. Scans
// do not look for flow files, so those are downloaded again right away.
export async function repairReusableTrackLinks(
  options: RestoreOptions & { batchSize?: number; cursor?: number } = {},
) {
  const downloadRoot = path.resolve(options.downloadRoot || resolveDownloadRoot());
  const doneIds = downloadTracker.getDoneIds();
  const missingSince = readMissingSince();
  const { batch, nextCursor } = selectRepairTrackBatch(doneIds, missingSince, options);
  const flowsRoot = path.join(downloadRoot, AURRAL_FLOWS_DIR);
  const scannedAt = libraryScannedAt();
  const stillMissing: Record<string, number> = {};

  let repaired = 0;
  let requeued = 0;
  let skipped = 0;
  let failures = 0;
  const changedJobs: DownloadJob[] = [];
  for (const job of batch) {
    const outcome = await runSingleRepairSweepJob({
      job,
      options,
      downloadRoot,
      flowsRoot,
      scannedAt,
      missingSince,
      stillMissing,
    });
    if (outcome === "repaired") {
      repaired += 1;
      changedJobs.push(job);
    } else if (outcome === "requeued") {
      requeued += 1;
      changedJobs.push(job);
    } else if (outcome === "failed") {
      failures += 1;
    } else {
      skipped += 1;
    }
  }

  updateMissingDownloadsTracking(stillMissing, missingSince);

  if (repaired > 0 || requeued > 0) {
    console.log(
      `[FileReuse] Track health sweep repaired ${repaired}, requeued ${requeued} of ${batch.length} checked tracks`,
    );
    syncPlaylistsUsing(changedJobs);
    if (changedJobs.some((job) => job.playlistType === "library")) {
      playlistManager.scheduleScanLibrary();
    }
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
      if (source.crossReleaseCopy && key === "albumMbid") return [];
      const known = library?.[key] || source.sourceJob?.[key];
      return track[key] || !known ? [] : [[key, known]];
    }),
  );
}

const isPlaylistRequest = (job: DownloadJob | null) =>
  !job?.requestGroupId &&
  job?.requestKind === "track" &&
  Boolean(job.startedByPlaylist || job.cause?.kind === "playlist");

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

function findActiveLibraryAcquisitionConflict(
  track: DownloadTrackInput,
  excludeJobIds: string[] | null | undefined,
) {
  const excluded = new Set(
    (Array.isArray(excludeJobIds) ? excludeJobIds : [])
      .map((id) => String(id || "").trim())
      .filter(Boolean),
  );
  const activeRows = downloadTracker.getActiveReuseNameRows();
  if (!activeRows.length) return undefined;
  return sortReusableJobs(
    downloadTracker.getActiveReuseJobsByTrackName(track.trackName, activeRows),
  ).find((job) => !excluded.has(job.id) && tracksShareLibraryMembership(track, job));
}

async function copyCrossReleaseTrack(
  sourcePath: string,
  downloadRoot: string,
  track: DownloadTrackInput,
) {
  const root = path.resolve(downloadRoot || resolveDownloadRoot());
  const resolvedSource = path.resolve(sourcePath);
  if (!(await fileExists(resolvedSource))) return null;
  const artistDir = sanitizePathPart(track.artistName, "Unknown Artist");
  const albumDir = sanitizePathPart(track.albumName, "Unknown Album");
  const ext = path.extname(resolvedSource) || ".mp3";
  const destPath = joinUnderRoot(
    root,
    buildTrackDestination(null, artistDir, albumDir, {
      root,
      album: track,
    }),
    buildTrackFileName(track, ext),
  );
  const committed = await commitDownloadedFile(resolvedSource, destPath, {
    preserveSource: true,
  });
  return path.resolve(committed);
}

async function resolveAdoptedReusePath(
  source: ReuseSource,
  targetPlaylistType: string,
  downloadRoot: string,
  track: DownloadTrackInput,
) {
  if (source.crossReleaseCopy && targetPlaylistType === "library") {
    return copyCrossReleaseTrack(source.sourcePath, downloadRoot, track);
  }
  if (source.sourceType === "aurral" && targetPlaylistType === "library") {
    return adoptFileIntoPlaylist(source.sourcePath, targetPlaylistType, downloadRoot, { track });
  }
  return path.resolve(source.sourcePath);
}

function commitReusedJobCompletion(params: {
  jobId: string;
  finalPath: string;
  source: ReuseSource;
  track: DownloadTrackInput;
  library: ReturnType<typeof getIndexedLibraryFile>;
  existingJobId?: string | null;
}) {
  const { jobId, finalPath, source, track, library, existingJobId } = params;
  const metadataPatch = source.albumMetadata ?? knownIds(track, source, library);
  const hasMetadataPatch = Object.keys(metadataPatch).length > 0;
  // A scan in another process fills a file's missing tags from its done job,
  // so the job describes the file before it is done.
  const complete = () => {
    if (hasMetadataPatch) {
      downloadTracker.updateMetadata(jobId, metadataPatch);
    }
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
  if (!source.albumMetadata || !existingJobId) {
    if (db.inTransaction) complete();
    else db.transaction(complete)();
    return true;
  }
  // An album request in another process can take the job over while the
  // file checks above run.
  return db
    .transaction(() => {
      const current = isPlaylistRequest(downloadTracker.getJob(jobId));
      if (current) complete();
      return current;
    })
    .immediate();
}

function finalizeReuseSideEffects(params: {
  jobId: string;
  track: DownloadTrackInput;
  source: ReuseSource;
  playlistType: string;
  targetPlaylistType: string;
  finalPath: string;
  skipHistory?: boolean;
}) {
  const { jobId, track, source, playlistType, targetPlaylistType, finalPath, skipHistory } = params;
  console.log(
    `[FileReuse] Reused ${source.sourceType} track for ${playlistType}: ${track.artistName} - ${track.trackName}`,
  );
  if (!skipHistory) {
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
  refreshPlaylistAfterReuse(
    refreshTypes,
    targetPlaylistType === "library",
    track.requestGroupId ? [finalPath] : null,
  ).catch((error) => {
    console.warn(
      `[FileReuse] Failed to refresh playlist ${playlistType}: ${
        asAppError(error)?.message || error
      }`,
    );
  });
}

function resolveReuseAnyAlbumFlag(targetPlaylistType: string, options: ReuseTrackOptions) {
  return (
    options.anyAlbum !== false &&
    targetPlaylistType === "library" &&
    (options.isPlaylistRequest ?? isPlaylistRequest(downloadTracker.getJob(options.existingJobId)))
  );
}

function ensureReuseJobId(
  track: DownloadTrackInput,
  playlistType: string,
  options: ReuseTrackOptions & { cause?: JobCause },
) {
  return (
    options.existingJobId ||
    downloadTracker.addJob(track, playlistType, {
      saved: true,
      ...(options.cause && { cause: options.cause }),
    })
  );
}

function checkLibraryReuseDeferral(
  targetPlaylistType: string,
  track: DownloadTrackInput,
  excludeJobIds: string[] | null | undefined,
): ReuseTrackResult | null {
  if (targetPlaylistType !== "library") return null;
  const activeSource = findActiveLibraryAcquisitionConflict(track, excludeJobIds);
  if (!activeSource) return null;
  return {
    reused: false,
    deferred: true,
    sourceJobId: activeSource.id,
    reason: "Waiting for an existing acquisition",
  };
}

async function writeCrossReleaseTagsIfNeeded(
  source: ReuseSource,
  finalPath: string,
  track: DownloadTrackInput,
  jobId: string,
) {
  if (source.crossReleaseCopy) {
    await writeImportedFileMetadata(finalPath, track, {
      source: "fileReuse",
      jobId,
    });
  }
}

export async function reuseTrackForPlaylist(
  track: DownloadTrackInput,
  playlistType: string,
  options: ReuseTrackOptions & { cause?: JobCause } = {},
): Promise<ReuseTrackResult> {
  const downloadRoot = path.resolve(options.downloadRoot || resolveDownloadRoot());
  const targetPlaylistType = trimmedString(options.targetPlaylistType || playlistType);
  const deferred = checkLibraryReuseDeferral(targetPlaylistType, track, options.excludeJobIds);
  if (deferred) return deferred;
  const { source, reason } = await resolveReusableTrackSource(track, {
    ...options,
    downloadRoot,
    targetPlaylistType,
    anyAlbum: resolveReuseAnyAlbumFlag(targetPlaylistType, options),
  });
  if (!source) return { reused: false, reason };

  const library = getIndexedLibraryFile(source.sourcePath);
  const finalPath = await resolveAdoptedReusePath(source, targetPlaylistType, downloadRoot, track);
  if (!finalPath || !(await fileExists(finalPath))) {
    return { reused: false, reason: "Source file is missing" };
  }
  const jobId = ensureReuseJobId(track, playlistType, options);
  if (!jobId) return { reused: false, reason: "Failed to create reuse job" };
  await writeCrossReleaseTagsIfNeeded(source, finalPath, track, jobId);
  if (
    !commitReusedJobCompletion({
      jobId,
      finalPath,
      source,
      track,
      library,
      existingJobId: options.existingJobId,
    })
  ) {
    return {
      reused: false as const,
      reason: "The request changed while the Library was checked",
    };
  }
  finalizeReuseSideEffects({
    jobId,
    track,
    source,
    playlistType,
    targetPlaylistType,
    finalPath,
    skipHistory: options.skipHistory,
  });
  return {
    reused: true as const,
    jobId,
    sourceType: source.sourceType,
    sourcePath: finalPath,
    finalPath,
    albumName: source.albumName || track.albumName || null,
  };
}
