import {
  currentStepOf,
  isDownloadJobCancelled,
  isJobCancellationRunning,
  isPipelinePayloadCancelled,
  restoreDownloadJobCancellations,
  withPipelineCommitLock,
} from "./downloadCancellation.ts";
import { withDownloadImportLock } from "./downloadLocks.ts";
import fs from "fs/promises";
import path from "path";
import type { LibraryMediaFilesRow } from "../../db/rows.ts";
import { classifyLibraryFileQuality, isAurralOwnedPath } from "../qualityProfile.ts";
import { db } from "../../config/db-sqlite.ts";
import { hasCompleteTrackSearchIndex, hasLibrarySearchIndex } from "../librarySearchIndex.ts";
import { searchKey } from "../../../lib/searchText.ts";
import { downloadTracker, linksLibraryFileIntoFlow, type DownloadJob } from "./downloadTracker.ts";
import { noPlaylistDownloadedFile, refreshPlaylistAfterReuse } from "./fileReuse.ts";
import { discardReviewFile } from "./reviewFiles.ts";
import {
  flowPlaylistConfig,
  invalidateFlowPlaylistConfigCache,
} from "../playlists/flowPlaylistConfig.ts";
import { recordTrackJobCompleted } from "../aurralHistoryService.ts";
import { recordRequestGroupDownloaded } from "../aurralHistoryRequests.ts";

// A missing track can be linked to a file that is already in the Library, so
// Aurral stops searching for it. The file stays where it is and is treated as
// reused: removing the track or its playlist never deletes it.

class LinkLibraryFileError extends Error {
  readonly status: 404 | 409;
  constructor(message: string, status: 404 | 409) {
    super(message);
    this.status = status;
  }
}

export type LibraryFileMatch = {
  fileId: number;
  title: string;
  artistName: string | null;
  albumTitle: string | null;
  format: string | null;
  durationMs: number | null;
};

const SEARCH_LIMIT = 25;
const MAX_TERMS = 6;

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (match) => `\\${match}`);

const ftsAndMatchForTerms = (terms: string[]): string | null => {
  if (!hasLibrarySearchIndex()) return null;
  const trigrams = new Set<string>();
  const addTrigram = (slice: string) => {
    if (trigrams.size < 32) trigrams.add(`"${slice.replaceAll('"', '""')}"`);
  };
  for (const term of terms) {
    const key = searchKey(term);
    if (key.length < 3) return null;
    for (let index = 0; index <= key.length - 3; index += 3) {
      addTrigram(key.slice(index, index + 3));
    }
    if (key.length % 3 !== 0) addTrigram(key.slice(-3));
  }
  return trigrams.size ? [...trigrams].join(" AND ") : null;
};

const FTS_PROBE_SQL = `SELECT d.entity_id AS id
   FROM library_search_fts
   CROSS JOIN library_search_documents d ON d.id = library_search_fts.rowid
  WHERE library_search_fts MATCH ? AND d.entity_kind = 'track'
  LIMIT ?`;
const FILE_COLUMNS = `f.id AS fileId, t.title AS title,
  COALESCE(f.artist_tag, t.artist_name) AS artistName,
  a.title AS albumTitle, f.format AS format, f.duration_ms AS durationMs`;
const TERM_SQL =
  "(t.title LIKE ? ESCAPE '\\' OR COALESCE(f.artist_tag, t.artist_name, '') LIKE ? ESCAPE '\\' OR COALESCE(a.title, '') LIKE ? ESCAPE '\\')";
const LISTED_SQL = "f.available = 1 AND f.source != 'friend'";
const FTS_PROBE_LIMIT = 500;

// Files matching every term, found through the text index. Null when it can't
// fill the page, so files matching only some terms have to be ranked too.
function searchByEveryTerm(terms: string[], likeParams: string[], limit: number) {
  const match = ftsAndMatchForTerms(terms);
  if (!match || !hasCompleteTrackSearchIndex()) return null;
  const hits = db
    .prepare<[string, number], { id: number }>(FTS_PROBE_SQL)
    .all(match, FTS_PROBE_LIMIT + 1);
  if (hits.length === 0) return null;
  // A common word matches too many tracks to sort, so those are read in title order.
  const tooMany = hits.length > FTS_PROBE_LIMIT;
  const from = tooMany
    ? "library_tracks t INDEXED BY idx_library_tracks_title"
    : "json_each(?) ids CROSS JOIN library_tracks t ON t.id = ids.value";
  const found = db
    .prepare<unknown[], LibraryFileMatch>(
      `SELECT ${FILE_COLUMNS}
         FROM ${from}
         CROSS JOIN library_media_files f ON f.track_id = t.id
         LEFT JOIN library_albums a ON a.id = f.album_id
        WHERE ${LISTED_SQL} AND ${terms.map(() => TERM_SQL).join(" AND ")}
        ORDER BY t.title COLLATE NOCASE, COALESCE(f.artist_tag, t.artist_name) COLLATE NOCASE, f.id
        LIMIT ?`,
    )
    .all(...(tooMany ? [] : [JSON.stringify(hits.map(({ id }) => id))]), ...likeParams, limit);
  return found.length >= limit ? found : null;
}

export function searchLibraryFiles(query: string, limit = SEARCH_LIMIT): LibraryFileMatch[] {
  const words = String(query || "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}']+/u)
    .filter((term) => term.length > 1 || /\p{N}/u.test(term));
  const terms = [...new Set(words)].slice(0, MAX_TERMS);
  if (terms.length === 0) return [];
  const likeParams = terms.flatMap((term) => Array<string>(3).fill(`%${escapeLike(term)}%`));
  const page = Math.max(1, Math.min(limit, 100));
  return (
    searchByEveryTerm(terms, likeParams, page) ??
    db
      .prepare<unknown[], LibraryFileMatch>(
        `SELECT fileId, title, artistName, albumTitle, format, durationMs FROM (
           SELECT ${FILE_COLUMNS},
                  ${terms.map(() => `(CASE WHEN ${TERM_SQL} THEN 1 ELSE 0 END)`).join(" + ")} AS score
             FROM library_media_files f
             JOIN library_tracks t ON t.id = f.track_id
             LEFT JOIN library_albums a ON a.id = f.album_id
            WHERE ${LISTED_SQL})
          WHERE score > 0
          ORDER BY score DESC, title COLLATE NOCASE, artistName COLLATE NOCASE, fileId
          LIMIT ?`,
      )
      .all(...likeParams, page)
  );
}

// A disk import copies its file before it marks the track done, so it marks the
// track here meanwhile and a link leaves that track alone. Both run in the
// download owner process.
const tracksBeingImported = new Set<string>();

export async function whileImportingTrack<T>(jobId: string, operation: () => Promise<T>) {
  tracksBeingImported.add(jobId);
  try {
    return await operation();
  } finally {
    tracksBeingImported.delete(jobId);
  }
}

export type LinkLibraryFileMode = "missing" | "review" | "replacement";

function isReplaceableLibraryLinkJob(job: DownloadJob) {
  return (
    job.status === "done" &&
    isAurralOwnedPath(job.finalPath) &&
    !linksLibraryFileIntoFlow(job) &&
    !downloadTracker.findActiveUpgradeJob(job) &&
    !downloadTracker.hasActiveLocalReplacement(job)
  );
}

// Tracks that can be linked: missing ones in Wanted, saved ones without a
// download, non-upgrade tracks waiting for review, and owned tracks being replaced.
export const canLinkLibraryFile = (
  job: DownloadJob | null | undefined,
  mode: LinkLibraryFileMode = "missing",
): job is DownloadJob => {
  if (!job || job.upgradeForJobId) return false;
  if (mode === "review") return job.status === "blocked";
  if (mode === "replacement") return isReplaceableLibraryLinkJob(job);
  return Boolean(
    !downloadTracker._isCancelledAlbumJob(job) &&
    (job.status === "failed" || job.status === "saved" || job.status === "cancelled"),
  );
};

const UNLINKABLE: Record<LinkLibraryFileMode, string> = {
  review: "That track is no longer waiting for review",
  replacement: "That track cannot be replaced right now",
  missing: "Only a missing track can be linked to a file",
};
const FAILURES = {
  changed: "The track changed. Reload and try again.",
  unchanged: "That track already uses this file.",
  file_gone: "Aurral cannot read that file. Rescan the Library.",
};

type LibraryFileRow = Pick<
  LibraryMediaFilesRow,
  "path" | "source" | "quality_json" | "track_id" | "album_id"
> & { albumTitle: string | null };

const selectAvailableLibraryFileStmt = db.prepare<[number], LibraryFileRow>(
  `SELECT f.path, f.source, f.quality_json, f.track_id, f.album_id, a.title AS albumTitle
     FROM library_media_files f
     LEFT JOIN library_albums a ON a.id = f.album_id
    WHERE f.id = ? AND f.available = 1 AND f.source != 'friend'`,
);

const hasDirectPlaylistPinForPathStmt = db.prepare<[string], { pinned: number }>(
  `SELECT 1 AS pinned
     FROM library_media_files f
     JOIN playlist_tracks pt ON pt.library_track_id = f.track_id
    WHERE f.path = ?
    LIMIT 1`,
);

const markLibraryFileUnavailableStmt = db.prepare<[string]>(
  `UPDATE library_media_files SET available = 0 WHERE path = ?`,
);

// Paths whose old file is committed for deletion and not yet unlinked; prevents
// a concurrent library scan + link from attaching to a file mid-delete.
const retiringLibraryPaths = new Set<string>();

const isReadable = async (filePath: string) =>
  (await fs.stat(filePath).catch(() => null))?.isFile() === true;

const ownerOf = (job: DownloadJob) => job.playlistId || job.playlistType;

function isJobLinkBlocked(current: DownloadJob, owner: string, checkImporting: boolean) {
  return (
    (checkImporting && tracksBeingImported.has(current.id)) ||
    ownerOf(current) !== owner ||
    isPipelinePayloadCancelled({
      playlistId: owner,
      playlistGeneration: current.playlistGeneration,
    }) ||
    (current.status !== "cancelled" && isDownloadJobCancelled(current.id)) ||
    isJobCancellationRunning(current.id)
  );
}

type LinkResult =
  | { status: keyof typeof FAILURES }
  | { status: "ok"; stagingPath: string | null; removeOldPath: string | null };

// The replaced file, unless another job or playlist still uses it. It is marked
// unavailable in SQLite and held in memory until it is gone, so neither a link
// nor a scan running meanwhile can offer it.
function retireReplacedFile(previousPath: string | null, wasReused: boolean) {
  if (
    !previousPath ||
    wasReused ||
    !isAurralOwnedPath(previousPath) ||
    downloadTracker.getDoneByFinalPath(previousPath).length > 0 ||
    hasDirectPlaylistPinForPathStmt.get(previousPath)
  ) {
    return null;
  }
  markLibraryFileUnavailableStmt.run(previousPath);
  retiringLibraryPaths.add(previousPath);
  return previousPath;
}

function completeWithLibraryFile(job: DownloadJob, file: LibraryFileRow, finalPath: string) {
  if (job.status === "cancelled") restoreDownloadJobCancellations([job.id]);
  const albumName = file.albumTitle || job.albumName || null;
  const externalPath = file.source === "aurral" ? null : file.path;
  return downloadTracker.setDone(job.id, finalPath, albumName, externalPath, {
    reusedLibraryFile: noPlaylistDownloadedFile(finalPath, job.id),
    quality: { ...classifyLibraryFileQuality(file), upgradeCheckedAt: null },
  });
}

function applyLink(
  job: DownloadJob,
  mode: LinkLibraryFileMode,
  fileId: number,
  finalPath: string,
): LinkResult {
  let pinsUpdated = 0;
  const link = (): LinkResult => {
    const file = selectAvailableLibraryFileStmt.get(fileId);
    const available = file && path.resolve(file.path) === finalPath;
    if (!available || retiringLibraryPaths.has(finalPath)) return { status: "file_gone" };
    const current = downloadTracker.getJob(job.id);
    const linkable =
      canLinkLibraryFile(current, mode) &&
      !isJobLinkBlocked(current, ownerOf(job), mode === "missing");
    if (!linkable) return { status: "changed" };
    const { reusedLibraryFile, stagingPath } = current;
    const previousPath = current.finalPath ? path.resolve(current.finalPath) : null;
    const replaces = mode === "replacement";
    if (replaces && previousPath === finalPath) return { status: "unchanged" };
    if (!completeWithLibraryFile(current, file, finalPath)) return { status: "changed" };
    pinsUpdated = flowPlaylistConfig.replaceLibraryTrackForJob(
      current.id,
      file.track_id,
      file.album_id ?? null,
      { invalidateCache: false },
    );
    return {
      status: "ok",
      stagingPath,
      removeOldPath: replaces ? retireReplacedFile(previousPath, Boolean(reusedLibraryFile)) : null,
    };
  };
  const result = db.transaction(link).immediate();
  if (pinsUpdated > 0) invalidateFlowPlaylistConfigCache();
  return result;
}

async function removeRetiredFile(filePath: string) {
  try {
    await fs.rm(filePath, { force: true }).catch(() => {});
    if (!(await fs.stat(filePath).catch(() => null))) markLibraryFileUnavailableStmt.run(filePath);
  } finally {
    retiringLibraryPaths.delete(filePath);
  }
}

// Missing tracks take no download lock: linking changes one track in one
// transaction, so it never waits behind another track's import.
async function linkUnderLock(
  job: DownloadJob,
  mode: LinkLibraryFileMode,
  link: () => Promise<LinkResult>,
): Promise<LinkResult> {
  if (mode === "missing") return link();
  if (mode === "replacement")
    return withDownloadImportLock(ownerOf(job), () => whileImportingTrack(job.id, link));
  const committed = await withPipelineCommitLock(currentStepOf(job), link);
  return committed.cancelled ? { status: "changed" } : committed.result;
}

async function linkLibraryFileToJob(
  jobId: string,
  fileId: number,
  mode: LinkLibraryFileMode = "missing",
) {
  const job = downloadTracker.getJob(jobId);
  if (!job) throw new LinkLibraryFileError("Track not found", 404);
  if (!canLinkLibraryFile(job, mode)) throw new LinkLibraryFileError(UNLINKABLE[mode], 409);
  const file = selectAvailableLibraryFileStmt.get(fileId);
  if (!file) throw new LinkLibraryFileError("Library file not found", 404);
  const finalPath = path.resolve(file.path);

  const result = await linkUnderLock(job, mode, async () => {
    if (!(await isReadable(finalPath))) return { status: "file_gone" };
    const linked = applyLink(job, mode, fileId, finalPath);
    if (linked.status !== "ok") return linked;
    if (mode === "review") await discardReviewFile({ id: job.id, stagingPath: linked.stagingPath });
    if (linked.removeOldPath) await removeRetiredFile(linked.removeOldPath);
    return linked;
  });
  if (result.status !== "ok") throw new LinkLibraryFileError(FAILURES[result.status], 409);

  const linkedJob = downloadTracker.getJob(job.id);
  if (linkedJob) {
    recordTrackJobCompleted(linkedJob, mode === "replacement" ? "Replaced" : "Reused");
    if (linkedJob.requestGroupId) {
      await recordRequestGroupDownloaded(linkedJob.requestGroupId, finalPath);
    }
  }
  await refreshPlaylistAfterReuse(
    [job.playlistType, ...flowPlaylistConfig.getStaticPlaylistIdsUsingJobs([job.id])],
    job.playlistType === "library",
    result.removeOldPath ? [result.removeOldPath, finalPath] : [finalPath],
  );
  return linkedJob;
}

export type LinkLibraryFileResult =
  | { ok: true; status: string }
  | { ok: false; status: 404 | 409; error: string };

// The same as linkLibraryFileToJob, as a plain result that can be sent
// between processes.
export async function runLinkLibraryFile(
  jobId: string,
  fileId: number,
  mode: LinkLibraryFileMode = "missing",
): Promise<LinkLibraryFileResult> {
  try {
    const job = await linkLibraryFileToJob(jobId, fileId, mode);
    return { ok: true, status: job?.status ?? "done" };
  } catch (error) {
    if (error instanceof LinkLibraryFileError) {
      return { ok: false, status: error.status, error: error.message };
    }
    throw error;
  }
}
