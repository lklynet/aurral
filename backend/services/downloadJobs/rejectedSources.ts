import { db } from "../../config/db-sqlite.ts";
import type { RejectedDownloadSourcesRow } from "../../db/rows.ts";

export type RejectedSourceEntry = [source: string, key: string];

export type RejectedSourceTarget = {
  artistName?: string | null;
  trackName?: string | null;
  trackMbid?: string | null;
  albumMbid?: string | null;
};

const selectRejectedByTargetsStmt = db.prepare<
  [string],
  Pick<RejectedDownloadSourcesRow, "source" | "candidate_key">
>(`
  SELECT source, candidate_key
  FROM rejected_download_sources
  WHERE target_key IN (SELECT value FROM json_each(?))
  ORDER BY created_at, rowid
`);
const insertRejectedStmt = db.prepare<[string, string, string, number]>(
  `INSERT OR IGNORE INTO rejected_download_sources (target_key, source, candidate_key, created_at)
   VALUES (?, ?, ?, ?)`,
);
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

export function getRejectedSourcesForTarget(target: RejectedSourceTarget): RejectedSourceEntry[] {
  const keys = new Set<string>();
  const primary = primaryTrackKey(target);
  if (primary) keys.add(primary);
  const byName = trackNameKey(target);
  if (byName) keys.add(byName);
  const albumMbid = normalize(target.albumMbid);
  if (albumMbid) keys.add(`album:${albumMbid}`);
  if (keys.size === 0) return [];

  const results: RejectedSourceEntry[] = [];
  const seen = new Set<string>();
  for (const row of selectRejectedByTargetsStmt.all(JSON.stringify([...keys]))) {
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
) {
  const safeSource = String(source || "").trim();
  const safeKey = String(candidateKey || "").trim();
  if (!safeSource || !safeKey) return false;
  const targetKey = targetKeyForCandidate(target, safeKey);
  if (!targetKey) return false;
  return insertRejectedStmt.run(targetKey, safeSource, safeKey, Date.now()).changes > 0;
}

export function clearRejectedSources() {
  deleteAllRejectedStmt.run();
}
