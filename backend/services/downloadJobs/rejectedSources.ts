import { db } from "../../config/db-sqlite.ts";
import type { RejectedDownloadSourcesRow } from "../../db/rows.ts";

export type RejectedSourceEntry = [source: string, key: string];

export type RejectedSourceTarget = {
  artistName?: string | null;
  trackName?: string | null;
  trackMbid?: string | null;
  albumMbid?: string | null;
};

const AUTOMATIC_REJECTION_MS = 30 * 24 * 60 * 60 * 1000;

const selectRejectedByTargetsStmt = db.prepare<
  [string, number],
  Pick<RejectedDownloadSourcesRow, "source" | "candidate_key">
>(`
  SELECT source, candidate_key
  FROM rejected_download_sources
  WHERE target_key IN (SELECT value FROM json_each(?))
    AND (explicit = 1 OR created_at > ?)
  ORDER BY created_at, rowid
`);
// A repeat restarts the expiry, and never turns a user's denial into an automatic one.
const upsertRejectedStmt = db.prepare<[string, string, string, number, number]>(
  `INSERT INTO rejected_download_sources (target_key, source, candidate_key, created_at, explicit)
   VALUES (?, ?, ?, ?, ?)
   ON CONFLICT (target_key, source, candidate_key) DO UPDATE SET
     created_at = excluded.created_at,
     explicit = MAX(explicit, excluded.explicit)`,
);
const deleteAutomaticByTargetsStmt = db.prepare<[string]>(`
  DELETE FROM rejected_download_sources
  WHERE target_key IN (SELECT value FROM json_each(?)) AND explicit = 0
`);
const deleteAllRejectedStmt = db.prepare("DELETE FROM rejected_download_sources");

const normalize = (value: string | null | undefined) =>
  String(value || "")
    .trim()
    .toLowerCase();

function trackNameKey(target: RejectedSourceTarget) {
  const artist = normalize(target.artistName);
  const track = normalize(target.trackName);
  return artist || track ? `track:${artist}\0${track}` : null;
}

function primaryTrackKey(target: RejectedSourceTarget) {
  const trackMbid = normalize(target.trackMbid);
  if (trackMbid) return `recording:${trackMbid}`;
  return trackNameKey(target);
}

function targetKeyForCandidate(target: RejectedSourceTarget, candidateKey: string) {
  const albumMbid = normalize(target.albumMbid);
  if (candidateKey.startsWith("album:") && albumMbid) return `album:${albumMbid}`;
  return primaryTrackKey(target);
}

function targetKeys(target: RejectedSourceTarget) {
  const keys = new Set<string>();
  const primary = primaryTrackKey(target);
  if (primary) keys.add(primary);
  const byName = trackNameKey(target);
  if (byName) keys.add(byName);
  const albumMbid = normalize(target.albumMbid);
  if (albumMbid) keys.add(`album:${albumMbid}`);
  return [...keys];
}

export function getRejectedSourcesForTarget(target: RejectedSourceTarget): RejectedSourceEntry[] {
  const keys = targetKeys(target);
  if (keys.length === 0) return [];

  const results: RejectedSourceEntry[] = [];
  const seen = new Set<string>();
  const rows = selectRejectedByTargetsStmt.all(
    JSON.stringify(keys),
    Date.now() - AUTOMATIC_REJECTION_MS,
  );
  for (const row of rows) {
    const dedupe = `${row.source}\0${row.candidate_key}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    results.push([row.source, row.candidate_key]);
  }
  return results;
}

export function recordRejectedSource(
  target: RejectedSourceTarget,
  source: string | null | undefined,
  candidateKey: string | null | undefined,
  { explicit = false }: { explicit?: boolean } = {},
) {
  const safeSource = String(source || "").trim();
  const safeKey = String(candidateKey || "").trim();
  if (!safeSource || !safeKey) return false;
  const targetKey = targetKeyForCandidate(target, safeKey);
  if (!targetKey) return false;
  upsertRejectedStmt.run(targetKey, safeSource, safeKey, Date.now(), explicit ? 1 : 0);
  return true;
}

export function clearAutomaticRejections(target: RejectedSourceTarget) {
  deleteAutomaticByTargetsStmt.run(JSON.stringify(targetKeys(target)));
}

export function clearRejectedSources() {
  deleteAllRejectedStmt.run();
}
