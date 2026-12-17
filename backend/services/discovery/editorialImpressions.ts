import { db } from "../../config/db-sqlite.ts";
import type { EditorialImpressionsRow } from "../../db/rows.ts";

const SHOWN_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const MAX_RECORDED_PER_VIEW = 12;
const recentShown = new Map<string, number>();

export type EditorialImpression = {
  lastShownAt: number;
  shownCount: number;
  lastOpenedAt: number;
  lastPlayedAt: number;
};

const listStmt = db.prepare<
  [number],
  Pick<
    EditorialImpressionsRow,
    "playlist_id" | "last_shown_at" | "shown_count" | "last_opened_at" | "last_played_at"
  >
>(
  `SELECT playlist_id, last_shown_at, shown_count, last_opened_at, last_played_at
   FROM editorial_impressions
   WHERE user_id = ?`,
);

const upsertShownStmt = db.prepare<[number, string, number]>(`
  INSERT INTO editorial_impressions (user_id, playlist_id, last_shown_at, shown_count)
  VALUES (?, ?, ?, 1)
  ON CONFLICT (user_id, playlist_id) DO UPDATE SET
    last_shown_at = excluded.last_shown_at,
    shown_count = editorial_impressions.shown_count + 1
`);

const upsertOpenedStmt = db.prepare<[number, string, number]>(`
  INSERT INTO editorial_impressions (user_id, playlist_id, last_opened_at)
  VALUES (?, ?, ?)
  ON CONFLICT (user_id, playlist_id) DO UPDATE SET
    last_opened_at = excluded.last_opened_at
`);

const upsertPlayedStmt = db.prepare<[number, string, number]>(`
  INSERT INTO editorial_impressions (user_id, playlist_id, last_played_at)
  VALUES (?, ?, ?)
  ON CONFLICT (user_id, playlist_id) DO UPDATE SET
    last_played_at = excluded.last_played_at
`);

const recordShownBatch = db.transaction((userId: number, ids: string[], now: number) => {
  for (const id of ids) upsertShownStmt.run(userId, id, now);
});

export function clearEditorialImpressionCache() {
  recentShown.clear();
}

export function getUserEditorialImpressions(userId: number): Map<string, EditorialImpression> {
  const map = new Map<string, EditorialImpression>();
  for (const row of listStmt.all(userId)) {
    map.set(row.playlist_id, {
      lastShownAt: row.last_shown_at,
      shownCount: row.shown_count,
      lastOpenedAt: row.last_opened_at,
      lastPlayedAt: row.last_played_at,
    });
  }
  return map;
}

export function recordEditorialShown(
  userId: number,
  playlistIds: readonly string[],
  now = Date.now(),
) {
  const due: string[] = [];
  for (const id of playlistIds.slice(0, MAX_RECORDED_PER_VIEW)) {
    const key = `${userId}:${id}`;
    const last = recentShown.get(key) ?? 0;
    if (now >= last && now - last < SHOWN_COOLDOWN_MS) continue;
    recentShown.set(key, now);
    due.push(id);
  }
  if (!due.length) return;
  if (recentShown.size > 10_000) {
    for (const [k, ts] of recentShown) {
      if (now - ts >= SHOWN_COOLDOWN_MS) recentShown.delete(k);
    }
  }
  recordShownBatch(userId, due, now);
}

export function recordEditorialOpened(userId: number, playlistId: string, now = Date.now()) {
  upsertOpenedStmt.run(userId, playlistId, now);
}

export function recordEditorialPlayed(userId: number, playlistId: string, now = Date.now()) {
  upsertPlayedStmt.run(userId, playlistId, now);
}
