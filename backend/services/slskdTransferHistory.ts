import { randomUUID } from "crypto";
import { db, getDatabaseDataVersion } from "../config/db-sqlite.ts";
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
type RecentPeerStats = {
  successes: number;
  failures: number;
  validationFailures: number;
  banned: boolean;
};

const RECENT_HISTORY_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const CLEANUP_HISTORY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const PEER_STATS_CACHE_TTL_MS = 30_000;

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
    OutcomeRow["cleaned_at"],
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
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
    COUNT(*) FILTER (WHERE status IN (
      'batch_empty', 'enqueue_failed', 'missing_file', 'transfer_failed', 'transfer_timeout', 'validation_failed'
    )) AS failures,
    COUNT(*) FILTER (WHERE status = 'validation_failed') AS validation_failures,
    MAX(CASE WHEN LOWER(reason) LIKE '%banned%' THEN created_at END) AS latest_ban_at,
    MAX(CASE WHEN status = 'success' THEN created_at END) AS latest_success_at,
    MAX(created_at) AS latest_at
  FROM slskd_transfer_history
  WHERE created_at >= ?
    AND (status != 'validation_failed'
      OR reason LIKE 'downloaded file is not readable audio%'
      OR reason LIKE 'downloaded file does not decode cleanly%'
      OR reason LIKE 'downloaded file is % kbit/s, too small%')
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

const markRowCleanedStmt = db.prepare<[number, string]>(`
  UPDATE slskd_transfer_history
  SET cleaned_at = ?
  WHERE id = ?
    AND cleaned_at IS NULL
`);

const latestHistoryRowStmt = db.prepare<[], { id: string }>(
  "SELECT id FROM slskd_transfer_history ORDER BY rowid DESC LIMIT 1",
);

let recentPeerStatsCache: {
  data: Map<string, RecentPeerStats>;
  cachedAt: number;
  latestRowId: string | null;
  dataVersion: number;
} | null = null;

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
  cleaned?: boolean;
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
  const now = Date.now();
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
    now,
    options.cleaned === true ? now : null,
  );
  recentPeerStatsCache = null;
  return rowId;
}

export function markSlskdHistoryRowCleaned(rowId: string | null | undefined) {
  const id = normalizeText(rowId);
  if (!id) return;
  markRowCleanedStmt.run(Date.now(), id);
}

const numberOrZero = (value: number | null | undefined) => Number(value || 0);

function loadRecentPeerStats() {
  const now = Date.now();
  const dataVersion = getDatabaseDataVersion();
  const latestRowId = latestHistoryRowStmt.get()?.id ?? null;
  if (
    recentPeerStatsCache &&
    recentPeerStatsCache.dataVersion === dataVersion &&
    recentPeerStatsCache.latestRowId === latestRowId &&
    now >= recentPeerStatsCache.cachedAt &&
    now - recentPeerStatsCache.cachedAt < PEER_STATS_CACHE_TTL_MS
  ) {
    return recentPeerStatsCache.data;
  }
  const cutoff = now - RECENT_HISTORY_WINDOW_MS;
  const peerStats = new Map<string, RecentPeerStats>();
  for (const row of recentPeerRowsStmt.all(cutoff)) {
    const key = normalizeUsername(row.user_key || row.username);
    if (!key) continue;
    peerStats.set(key, {
      successes: numberOrZero(row.successes),
      failures: numberOrZero(row.failures),
      validationFailures: numberOrZero(row.validation_failures),
      banned: numberOrZero(row.latest_ban_at) > numberOrZero(row.latest_success_at),
    });
  }
  recentPeerStatsCache = {
    data: peerStats,
    cachedAt: now,
    latestRowId,
    dataVersion,
  };
  return peerStats;
}

function loadActivePeerCounts() {
  const counts = new Map<string, number>();
  for (const row of activePeerRowsStmt.all()) {
    const key = normalizeUsername(row.user_key || row.username);
    if (!key) continue;
    counts.set(key, numberOrZero(row.active));
  }
  return counts;
}

export function buildSlskdRankingHistoryOptions() {
  let recentStats: Map<string, RecentPeerStats> | null = null;
  let activeCounts: Map<string, number> | null = null;
  const recentFor = (key: string) => (recentStats ??= loadRecentPeerStats()).get(key);
  const activeFor = (key: string) => (activeCounts ??= loadActivePeerCounts()).get(key) ?? 0;
  return {
    isUserBlacklisted: (username: unknown) => {
      const key = normalizeUsername(username);
      if (!key) return false;
      const stats = recentFor(key);
      if (!stats) return false;
      if (stats.banned) return true;
      if (stats.successes > 0) return false;
      return stats.failures >= 5 || stats.validationFailures >= 3;
    },
    getUserQueuePenalty: (username: unknown) => {
      const key = normalizeUsername(username);
      if (!key) return 0;
      const stats = recentFor(key);
      const active = activeFor(key);
      if (!stats && active === 0) return 0;
      const penalty =
        active * 80 +
        (stats?.failures ?? 0) * 25 +
        (stats?.validationFailures ?? 0) * 20 -
        (stats?.successes ?? 0) * 8;
      return Math.max(0, Math.min(220, penalty));
    },
  };
}

export function getSlskdCleanupTargets() {
  const cutoff = Date.now() - CLEANUP_HISTORY_WINDOW_MS;
  const rows = cleanupRowsStmt.all(cutoff);
  const searchIds = new Set<string>();
  const transfers = new Map<
    string,
    { username: string; transferId: string; remoteFilename: string | null }
  >();
  const targets = rows.map((row) => {
    const searches = deserializeSearchIds(row.search_id);
    for (const id of searches) searchIds.add(id);
    const username = normalizeText(row.username);
    const transferId = normalizeText(row.transfer_id);
    const key = username && transferId ? transferKey(username, transferId) : null;
    if (key)
      transfers.set(key, {
        username,
        transferId,
        remoteFilename: optionalText(row.remote_filename),
      });
    return { id: row.id, searches, key };
  });
  return {
    searchIds: [...searchIds],
    transfers: [...transfers.values()],
    markCleaned: db.transaction((removedSearches: Set<string>, removedTransfers: Set<string>) => {
      for (const { id, searches, key } of targets) {
        if (key && !removedTransfers.has(key)) continue;
        if (searches.every((search) => removedSearches.has(search))) markSlskdHistoryRowCleaned(id);
      }
    }),
  };
}

export function transferKey(username: string, transferId: string) {
  return username + "\0" + transferId;
}
