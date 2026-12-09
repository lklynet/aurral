import { randomUUID } from "crypto";
import { db } from "../config/db-sqlite.ts";
import type { SlskdTransferHistoryRow } from "../db/rows.ts";

type OutcomeRow = SlskdTransferHistoryRow;
type TransferJob = {
  id?: string | null;
  remoteUsername?: string | null;
  remoteFilename?: string | null;
  slskdBatchId?: string | null;
  artistName?: string | null;
  trackName?: string | null;
  albumName?: string | null;
} | null;
type TransferCandidate = {
  raw?: { user?: unknown; file?: unknown };
  username?: unknown;
  file?: unknown;
  score?: unknown;
  resolvedAlbumName?: unknown;
} | null;
type TransferLike = { id?: unknown } | null;
type PeerStats = {
  successes: number;
  failures: number;
  validationFailures: number;
  banned?: boolean;
  active: number;
};

const RECENT_HISTORY_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const CLEANUP_HISTORY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const insertOutcomeStmt = db.prepare<
  [
    OutcomeRow["id"],
    OutcomeRow["job_id"],
    OutcomeRow["username"],
    OutcomeRow["remote_filename"],
    OutcomeRow["transfer_id"],
    OutcomeRow["search_id"],
    OutcomeRow["batch_id"],
    OutcomeRow["status"],
    OutcomeRow["reason"],
    OutcomeRow["score"],
    OutcomeRow["artist_name"],
    OutcomeRow["track_name"],
    OutcomeRow["album_name"],
    OutcomeRow["source_path"],
    OutcomeRow["final_path"],
    OutcomeRow["actual_duration_ms"],
    OutcomeRow["created_at"],
  ]
>(`
  INSERT INTO slskd_transfer_history (
    id,
    job_id,
    username,
    remote_filename,
    transfer_id,
    search_id,
    batch_id,
    status,
    reason,
    score,
    artist_name,
    track_name,
    album_name,
    source_path,
    final_path,
    actual_duration_ms,
    created_at,
    cleaned_at
  )
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
`);

const recentPeerRowsStmt = db.prepare<
  [number],
  {
    user_key: string;
    username: string;
    successes: number;
    failures: number;
    validation_failures: number;
    latest_ban_at: number | null;
    latest_success_at: number | null;
    latest_at: number | null;
  }
>(`
  SELECT
    LOWER(username) AS user_key,
    username,
    SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS successes,
    SUM(CASE
      WHEN status IN (
        'batch_empty',
        'enqueue_failed',
        'missing_file',
        'transfer_failed',
        'transfer_timeout',
        'validation_failed'
      )
      AND NOT (
        status = 'validation_failed'
        AND (
          LOWER(COALESCE(reason, '')) LIKE 'quality-below-floor%'
          OR LOWER(COALESCE(reason, '')) LIKE 'quality-not-an-upgrade%'
          OR LOWER(COALESCE(reason, '')) LIKE 'edition-mismatch%'
        )
      )
      THEN 1 ELSE 0 END) AS failures,
    SUM(CASE
      WHEN status = 'validation_failed'
        AND LOWER(COALESCE(reason, '')) NOT LIKE 'quality-below-floor%'
        AND LOWER(COALESCE(reason, '')) NOT LIKE 'quality-not-an-upgrade%'
        AND LOWER(COALESCE(reason, '')) NOT LIKE 'edition-mismatch%'
      THEN 1 ELSE 0 END) AS validation_failures,
    MAX(CASE WHEN LOWER(reason) LIKE '%banned%' THEN created_at END) AS latest_ban_at,
    MAX(CASE WHEN status = 'success' THEN created_at END) AS latest_success_at,
    MAX(created_at) AS latest_at
  FROM slskd_transfer_history
  WHERE created_at >= ?
  GROUP BY LOWER(username)
`);

const activePeerRowsStmt = db.prepare<[], { user_key: string; username: string; active: number }>(`
  SELECT LOWER(remote_username) AS user_key, remote_username AS username, COUNT(*) AS active
  FROM download_jobs
  WHERE status = 'downloading'
    AND remote_username IS NOT NULL
    AND TRIM(remote_username) != ''
  GROUP BY LOWER(remote_username)
`);

const cleanupRowsStmt = db.prepare<
  [number],
  Pick<OutcomeRow, "id" | "username" | "remote_filename" | "transfer_id" | "search_id">
>(`
  SELECT id, username, remote_filename, transfer_id, search_id
  FROM slskd_transfer_history
  WHERE cleaned_at IS NULL
    AND created_at >= ?
    AND status IN (
      'batch_empty',
      'enqueue_failed',
      'missing_file',
      'success',
      'transfer_failed',
      'transfer_timeout',
      'validation_failed'
    )
  ORDER BY created_at ASC
`);

const markCleanedStmt = db.prepare<[number, number]>(`
  UPDATE slskd_transfer_history
  SET cleaned_at = ?
  WHERE cleaned_at IS NULL
    AND created_at >= ?
`);

function normalizeText(value: unknown) {
  return String(value || "").trim();
}

function normalizeUsername(value: unknown) {
  return normalizeText(value).toLowerCase();
}

function normalizeSearchIds(value: unknown) {
  const values = Array.isArray(value) ? value : [value];
  const ids = values.map((entry) => normalizeText(entry)).filter(Boolean);
  return [...new Set(ids)];
}

function serializeSearchIds(value: unknown) {
  const ids = normalizeSearchIds(value);
  if (ids.length === 0) return null;
  if (ids.length === 1) return ids[0] ?? null;
  return JSON.stringify(ids);
}

function deserializeSearchIds(value: unknown) {
  const text = normalizeText(value);
  if (!text) return [];
  if (text.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text);
      return normalizeSearchIds(parsed);
    } catch {}
  }
  return [text];
}

function readCandidateRaw(candidate: TransferCandidate) {
  return candidate?.raw && typeof candidate.raw === "object" ? candidate.raw : {};
}

const optionalText = (value: unknown) => normalizeText(value) || null;

function finiteNumberOrNull(value: unknown, round = false) {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return round ? Math.round(num) : num;
}

type RecordSlskdTransferOutcomeOptions = {
  job?: TransferJob;
  candidate?: TransferCandidate;
  status?: unknown;
  reason?: unknown;
  transfer?: TransferLike;
  transferId?: unknown;
  searchIds?: unknown;
  batchId?: unknown;
  sourcePath?: unknown;
  finalPath?: unknown;
  validation?: { actualDurationMs?: unknown } | null;
};

const firstOptionalText = (...values: unknown[]) => {
  for (const value of values) {
    const normalized = normalizeText(value);
    if (normalized) return normalized;
  }
  return null;
};

function buildSlskdJobFields(job: TransferJob, candidate: TransferCandidate) {
  return {
    jobId: firstOptionalText(job?.id),
    artistName: optionalText(job?.artistName),
    trackName: optionalText(job?.trackName),
    albumName: firstOptionalText(job?.albumName, candidate?.resolvedAlbumName),
    score: finiteNumberOrNull(candidate?.score),
  };
}

function buildSlskdOutcomeRow(options: RecordSlskdTransferOutcomeOptions) {
  const job = options.job ?? null;
  const candidate = options.candidate ?? null;
  const raw = readCandidateRaw(candidate);
  const username = firstOptionalText(raw.user, candidate?.username, job?.remoteUsername);
  if (!username) return null;
  return {
    ...buildSlskdJobFields(job, candidate),
    username,
    remoteFilename: firstOptionalText(raw.file, candidate?.file, job?.remoteFilename),
    transferId: firstOptionalText(options.transferId, options.transfer?.id),
    searchIds: serializeSearchIds(options.searchIds),
    batchId: firstOptionalText(options.batchId, job?.slskdBatchId),
    status: firstOptionalText(options.status) ?? "unknown",
    reason: optionalText(options.reason),
    sourcePath: optionalText(options.sourcePath),
    finalPath: optionalText(options.finalPath),
    actualDurationMs: finiteNumberOrNull(options.validation?.actualDurationMs, true),
  };
}

export function recordSlskdTransferOutcome(options: RecordSlskdTransferOutcomeOptions = {}) {
  const row = buildSlskdOutcomeRow(options);
  if (!row) return null;
  const rowId = randomUUID();
  insertOutcomeStmt.run(
    rowId,
    row.jobId,
    row.username,
    row.remoteFilename,
    row.transferId,
    row.searchIds,
    row.batchId,
    row.status,
    row.reason,
    row.score,
    row.artistName,
    row.trackName,
    row.albumName,
    row.sourcePath,
    row.finalPath,
    row.actualDurationMs,
    Date.now(),
  );
  return rowId;
}

const numberOrZero = (value: number | null | undefined) => Number(value || 0);

function loadPeerStats() {
  const cutoff = Date.now() - RECENT_HISTORY_WINDOW_MS;
  const peerStats = new Map<string, PeerStats>();
  for (const row of recentPeerRowsStmt.all(cutoff)) {
    const key = normalizeUsername(row.user_key || row.username);
    if (!key) continue;
    peerStats.set(key, {
      successes: numberOrZero(row.successes),
      failures: numberOrZero(row.failures),
      validationFailures: numberOrZero(row.validation_failures),
      banned: numberOrZero(row.latest_ban_at) > numberOrZero(row.latest_success_at),
      active: 0,
    });
  }
  for (const row of activePeerRowsStmt.all()) {
    const key = normalizeUsername(row.user_key || row.username);
    if (!key) continue;
    const stats = peerStats.get(key) || {
      successes: 0,
      failures: 0,
      validationFailures: 0,
      active: 0,
    };
    stats.active = numberOrZero(row.active);
    peerStats.set(key, stats);
  }
  return peerStats;
}

export function buildSlskdRankingHistoryOptions() {
  let peerStats: Map<string, PeerStats> | null = null;
  const statsFor = (username: unknown) =>
    (peerStats ??= loadPeerStats()).get(normalizeUsername(username));
  return {
    isUserBlacklisted: (username: unknown) => {
      const stats = statsFor(username);
      if (!stats) return false;
      // A user who banned Aurral rejects every transfer until it lifts the ban.
      if (stats.banned) return true;
      if (stats.successes > 0) return false;
      return stats.failures >= 5 || stats.validationFailures >= 3;
    },
    getUserQueuePenalty: (username: unknown) => {
      const stats = statsFor(username);
      if (!stats) return 0;
      const penalty =
        stats.active * 80 +
        stats.failures * 25 +
        stats.validationFailures * 20 -
        stats.successes * 8;
      return Math.max(0, Math.min(220, penalty));
    },
  };
}

export function getSlskdCleanupTargets() {
  const cutoff = Date.now() - CLEANUP_HISTORY_WINDOW_MS;
  const rows = cleanupRowsStmt.all(cutoff);
  const searchIds = new Set<string>();
  const transfers = [];
  const seenTransfers = new Set<string>();

  for (const row of rows) {
    for (const searchId of deserializeSearchIds(row.search_id)) {
      searchIds.add(searchId);
    }
    const username = normalizeText(row.username);
    const transferId = normalizeText(row.transfer_id);
    if (username && transferId) {
      const key = `${username}\0${transferId}`;
      if (!seenTransfers.has(key)) {
        seenTransfers.add(key);
        transfers.push({
          username,
          transferId,
          remoteFilename: normalizeText(row.remote_filename) || null,
        });
      }
    }
  }

  return {
    searchIds: [...searchIds],
    transfers,
  };
}

export function markSlskdCleanupTargetsCleaned() {
  const cutoff = Date.now() - CLEANUP_HISTORY_WINDOW_MS;
  markCleanedStmt.run(Date.now(), cutoff);
}
