import {
  getActiveDownloadAttemptId,
  isDownloadJobCancelled,
  isJobCancellationRunning,
  isPipelinePayloadCancelled,
  restoreDownloadJobCancellations,
  withPipelineCommitLock,
} from "./downloadCancellation.ts";
import { withDownloadImportLock } from "./downloadLocks.ts";
import type { Statement } from "better-sqlite3";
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

let ftsProbeStmt: Statement<[string, number], { id: number }> | null = null;
function probeLinkSearchFts(match: string, limit: number) {
  if (!hasLibrarySearchIndex()) return null;
  ftsProbeStmt ??= db.prepare<[string, number], { id: number }>(
    `SELECT d.entity_id AS id
       FROM library_search_fts
       CROSS JOIN library_search_documents d ON d.id = library_search_fts.rowid
      WHERE library_search_fts MATCH ?
        AND d.entity_kind = 'track'
      LIMIT ?`,
  );
  return ftsProbeStmt.all(match, limit);
}

function searchExactLibraryFilesByTitle(
  allTermFilter: string,
  likeParams: string[],
  limit: number,
): LibraryFileMatch[] {
  return db
    .prepare<unknown[], LibraryFileMatch>(
      `SELECT f.id AS fileId, t.title AS title,
              COALESCE(f.artist_tag, t.artist_name) AS artistName,
              a.title AS albumTitle, f.format AS format, f.duration_ms AS durationMs
         FROM library_tracks t INDEXED BY idx_library_tracks_title
         CROSS JOIN library_media_files f ON f.track_id = t.id
         LEFT JOIN library_albums a ON a.id = f.album_id
        WHERE f.available = 1 AND f.source != 'friend'
          AND ${allTermFilter}
        ORDER BY t.title COLLATE NOCASE, COALESCE(f.artist_tag, t.artist_name) COLLATE NOCASE, f.id
        LIMIT ?`,
    )
    .all(...likeParams, limit);
}

export function searchLibraryFiles(query: string, limit = SEARCH_LIMIT): LibraryFileMatch[] {
  const terms = [
    ...new Set(
      String(query || "")
        .toLowerCase()
        .split(/[^\p{L}\p{N}']+/u)
        .filter((term) => term.length > 1 || /\p{N}/u.test(term)),
    ),
  ].slice(0, MAX_TERMS);
  if (terms.length === 0) return [];
  const termMatchSql =
    "(t.title LIKE ? ESCAPE '\\' OR COALESCE(f.artist_tag, t.artist_name, '') LIKE ? ESCAPE '\\' OR COALESCE(a.title, '') LIKE ? ESCAPE '\\')";
  const likeParams = terms.flatMap((term) => {
    const pattern = `%${escapeLike(term)}%`;
    return [pattern, pattern, pattern];
  });
  const clampedLimit = Math.max(1, Math.min(limit, 100));
  const ftsAndMatch = ftsAndMatchForTerms(terms);
  if (ftsAndMatch && hasCompleteTrackSearchIndex()) {
    const hits = probeLinkSearchFts(ftsAndMatch, 501);
    const allTermFilter = terms.map(() => termMatchSql).join(" AND ");
    if (hits && hits.length > 500) {
      const streamed = searchExactLibraryFilesByTitle(allTermFilter, likeParams, clampedLimit);
      if (streamed.length >= clampedLimit) return streamed;
    } else if (hits && hits.length > 0) {
      const exactAll = db
        .prepare<unknown[], LibraryFileMatch>(
          `SELECT f.id AS fileId, t.title AS title,
                  COALESCE(f.artist_tag, t.artist_name) AS artistName,
                  a.title AS albumTitle, f.format AS format, f.duration_ms AS durationMs
             FROM json_each(?) ids
             CROSS JOIN library_tracks t ON t.id = ids.value
             CROSS JOIN library_media_files f ON f.track_id = t.id
             LEFT JOIN library_albums a ON a.id = f.album_id
            WHERE f.available = 1 AND f.source != 'friend'
              AND ${allTermFilter}
            ORDER BY t.title COLLATE NOCASE, COALESCE(f.artist_tag, t.artist_name) COLLATE NOCASE, f.id
            LIMIT ?`,
        )
        .all(JSON.stringify(hits.map((hit) => hit.id)), ...likeParams, clampedLimit);
      if (exactAll.length >= clampedLimit) return exactAll;
    }
  }
  const matches = terms.map(() => `(CASE WHEN ${termMatchSql} THEN 1 ELSE 0 END)`);
  return db
    .prepare<unknown[], LibraryFileMatch>(
      `SELECT fileId, title, artistName, albumTitle, format, durationMs FROM (
         SELECT f.id AS fileId, t.title AS title,
                COALESCE(f.artist_tag, t.artist_name) AS artistName,
                a.title AS albumTitle, f.format AS format, f.duration_ms AS durationMs,
                ${matches.join(" + ")} AS score
           FROM library_media_files f
           JOIN library_tracks t ON t.id = f.track_id
           LEFT JOIN library_albums a ON a.id = f.album_id
          WHERE f.available = 1 AND f.source != 'friend')
        WHERE score > 0
        ORDER BY score DESC, title COLLATE NOCASE, artistName COLLATE NOCASE, fileId
        LIMIT ?`,
    )
    .all(...likeParams, clampedLimit);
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

function unlinkableMessage(mode: LinkLibraryFileMode) {
  if (mode === "review") return "That track is no longer waiting for review";
  if (mode === "replacement") return "That track cannot be replaced right now";
  return "Only a missing track can be linked to a file";
}

function requireLinkableJob(jobId: string, mode: LinkLibraryFileMode) {
  const job = downloadTracker.getJob(jobId);
  if (!job) throw new LinkLibraryFileError("Track not found", 404);
  if (!canLinkLibraryFile(job, mode)) {
    throw new LinkLibraryFileError(unlinkableMessage(mode), 409);
  }
  return job;
}

type LibraryFileRow = Pick<
  LibraryMediaFilesRow,
  "path" | "source" | "quality_json" | "track_id" | "album_id"
> & { albumTitle: string | null };

type ReadableLibraryFile = {
  fileId: number;
  file: LibraryFileRow;
  finalPath: string;
};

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

async function resolveReadableLibraryFile(fileId: number): Promise<ReadableLibraryFile> {
  const file = selectAvailableLibraryFileStmt.get(fileId);
  if (!file) throw new LinkLibraryFileError("Library file not found", 404);
  const finalPath = path.resolve(file.path);
  const stat = await fs.stat(finalPath).catch(() => null);
  if (!stat?.isFile()) {
    throw new LinkLibraryFileError("Aurral cannot read that file. Rescan the Library.", 409);
  }
  return { fileId, file, finalPath };
}

function isJobLinkBlocked(current: DownloadJob, owner: string, checkImporting: boolean) {
  return (
    (checkImporting && tracksBeingImported.has(current.id)) ||
    (current.playlistId || current.playlistType) !== owner ||
    isPipelinePayloadCancelled({
      playlistId: owner,
      playlistGeneration: current.playlistGeneration,
    }) ||
    (current.status !== "cancelled" && isDownloadJobCancelled(current.id)) ||
    isJobCancellationRunning(current.id)
  );
}

function canRemoveReplacedPath(
  previousPath: string | null,
  finalPath: string,
  wasReused: boolean,
): previousPath is string {
  return Boolean(
    previousPath &&
    previousPath !== finalPath &&
    !wasReused &&
    isAurralOwnedPath(previousPath) &&
    downloadTracker.getDoneByFinalPath(previousPath).length === 0 &&
    !hasDirectPlaylistPinForPathStmt.get(previousPath),
  );
}

type LinkTransactionResult =
  | { status: "changed" | "unchanged" | "file_gone" }
  | {
      status: "ok";
      reviewStaging: string | null;
      removeOldPath: string | null;
      pinsUpdated: boolean;
    };

function markSupersededPathForRemoval(
  mode: LinkLibraryFileMode,
  previousPath: string | null,
  finalPath: string,
  wasReused: boolean,
) {
  if (mode !== "replacement" || !canRemoveReplacedPath(previousPath, finalPath, wasReused)) {
    return null;
  }
  // Mark unavailable in SQLite and hold an in-memory retirement marker until
  // unlink completes so neither a concurrent link nor a scan upsert can expose it.
  markLibraryFileUnavailableStmt.run(previousPath);
  retiringLibraryPaths.add(previousPath);
  return previousPath;
}

function commitLinkedJobRow(current: DownloadJob, file: LibraryFileRow, finalPath: string) {
  if (current.status === "cancelled") restoreDownloadJobCancellations([current.id]);
  const ok = downloadTracker.setDone(
    current.id,
    finalPath,
    file.albumTitle || current.albumName || null,
    file.source === "aurral" ? null : file.path,
    {
      reusedLibraryFile: noPlaylistDownloadedFile(finalPath, current.id),
      quality: { ...classifyLibraryFileQuality(file), upgradeCheckedAt: null },
    },
  );
  if (!ok) return null;
  const changes = flowPlaylistConfig.replaceLibraryTrackForJob(
    current.id,
    file.track_id,
    file.album_id ?? null,
    { invalidateCache: false },
  );
  return { pinsUpdated: changes > 0 };
}

function applyLibraryLinkTransaction(
  jobId: string,
  owner: string,
  mode: LinkLibraryFileMode,
  { fileId, finalPath }: ReadableLibraryFile,
): LinkTransactionResult {
  const result = db
    .transaction((): LinkTransactionResult => {
      if (retiringLibraryPaths.has(finalPath)) return { status: "file_gone" };
      const liveFile = selectAvailableLibraryFileStmt.get(fileId);
      if (!liveFile || path.resolve(liveFile.path) !== finalPath) return { status: "file_gone" };
      const current = downloadTracker.getJob(jobId);
      if (
        !canLinkLibraryFile(current, mode) ||
        isJobLinkBlocked(current, owner, mode === "missing")
      ) {
        return { status: "changed" };
      }
      const previousPath = current.finalPath ? path.resolve(current.finalPath) : null;
      if (mode === "replacement" && previousPath === finalPath) return { status: "unchanged" };
      const wasReused = Boolean(current.reusedLibraryFile);
      const reviewStaging = mode === "review" ? current.stagingPath : null;
      const committed = commitLinkedJobRow(current, liveFile, finalPath);
      if (!committed) return { status: "changed" };
      const removeOldPath = markSupersededPathForRemoval(mode, previousPath, finalPath, wasReused);
      return { status: "ok", reviewStaging, removeOldPath, pinsUpdated: committed.pinsUpdated };
    })
    .immediate();
  if (result.status === "ok" && result.pinsUpdated) {
    invalidateFlowPlaylistConfigCache();
  }
  return result;
}

function throwForLinkFailure(status: "changed" | "unchanged" | "file_gone"): never {
  if (status === "unchanged") {
    throw new LinkLibraryFileError("That track already uses this file.", 409);
  }
  if (status === "file_gone") {
    throw new LinkLibraryFileError("Aurral cannot read that file. Rescan the Library.", 409);
  }
  throw new LinkLibraryFileError("The track changed. Reload and try again.", 409);
}

async function commitReviewLibraryLink(
  job: DownloadJob,
  owner: string,
  resolved: ReadableLibraryFile,
) {
  const committed = await withPipelineCommitLock(
    {
      jobId: job.id,
      playlistId: owner,
      playlistGeneration: job.playlistGeneration,
      downloadAttemptId: getActiveDownloadAttemptId(job.id),
    },
    async (): Promise<LinkTransactionResult> => {
      if (!(await fs.stat(resolved.finalPath).catch(() => null))?.isFile()) {
        return { status: "file_gone" };
      }
      const result = applyLibraryLinkTransaction(job.id, owner, "review", resolved);
      if (result.status !== "ok") return result;
      if (result.reviewStaging) {
        await discardReviewFile({ id: job.id, stagingPath: result.reviewStaging });
      }
      return result;
    },
  );
  if (committed.cancelled) {
    throw new LinkLibraryFileError("The track changed. Reload and try again.", 409);
  }
  if (committed.result.status !== "ok") throwForLinkFailure(committed.result.status);
  return [resolved.finalPath];
}

async function commitReplacementLibraryLink(
  job: DownloadJob,
  owner: string,
  resolved: ReadableLibraryFile,
) {
  if (job.finalPath && path.resolve(job.finalPath) === resolved.finalPath) {
    throw new LinkLibraryFileError("That track already uses this file.", 409);
  }
  const outcome = await withDownloadImportLock(owner, () =>
    whileImportingTrack(job.id, async () => {
      if (!(await fs.stat(resolved.finalPath).catch(() => null))?.isFile()) {
        return { status: "file_gone" as const };
      }
      const result = applyLibraryLinkTransaction(job.id, owner, "replacement", resolved);
      if (result.status !== "ok") return result;
      if (result.removeOldPath) {
        try {
          await fs.rm(result.removeOldPath, { force: true }).catch(() => {});
          if (!(await fs.stat(result.removeOldPath).catch(() => null))) {
            markLibraryFileUnavailableStmt.run(result.removeOldPath);
          }
        } finally {
          retiringLibraryPaths.delete(result.removeOldPath);
        }
        return { status: "ok" as const, changedPaths: [result.removeOldPath, resolved.finalPath] };
      }
      return { status: "ok" as const, changedPaths: [resolved.finalPath] };
    }),
  );
  if (outcome.status !== "ok") throwForLinkFailure(outcome.status);
  return outcome.changedPaths;
}

async function linkLibraryFileToJob(
  jobId: string,
  fileId: number,
  mode: LinkLibraryFileMode = "missing",
) {
  const job = requireLinkableJob(jobId, mode);
  const resolved = await resolveReadableLibraryFile(fileId);
  const owner = job.playlistId || job.playlistType;
  let changedPaths: string[];
  if (mode === "review") {
    changedPaths = await commitReviewLibraryLink(job, owner, resolved);
  } else if (mode === "replacement") {
    changedPaths = await commitReplacementLibraryLink(job, owner, resolved);
  } else {
    // Missing tracks take no download lock: linking changes one track in one
    // transaction, so it never waits behind another track's import.
    const result = applyLibraryLinkTransaction(job.id, owner, "missing", resolved);
    if (result.status !== "ok") throwForLinkFailure(result.status);
    changedPaths = [resolved.finalPath];
  }
  const linkedJob = downloadTracker.getJob(job.id);
  if (linkedJob) {
    recordTrackJobCompleted(linkedJob, mode === "replacement" ? "Replaced" : "Reused");
    if (linkedJob.requestGroupId) {
      await recordRequestGroupDownloaded(linkedJob.requestGroupId, resolved.finalPath);
    }
  }
  await refreshPlaylistAfterReuse(
    [job.playlistType, ...flowPlaylistConfig.getStaticPlaylistIdsUsingJobs([job.id])],
    job.playlistType === "library",
    changedPaths,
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
