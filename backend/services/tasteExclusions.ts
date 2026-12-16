import { isSameArtist } from "../../lib/artistMatch.ts";
import type { ListenHistoryProvider } from "./listeningHistory.ts";
import { db } from "../config/db-sqlite.ts";
import type { TasteExclusionsRow } from "../db/rows.ts";
import { trackTasteKey } from "../../lib/tasteProfile.ts";

const list = db.prepare<[number], Pick<TasteExclusionsRow, "item_key">>(
  "SELECT item_key FROM taste_exclusions WHERE user_id = ?",
);
const exclude = db.prepare<[number, string]>(
  "INSERT OR IGNORE INTO taste_exclusions (user_id, item_key) VALUES (?, ?)",
);
const include = db.prepare<[number, string]>(
  "DELETE FROM taste_exclusions WHERE user_id = ? AND item_key = ?",
);
const excluded = db.prepare<[number, string | null, string | null], { found: number }>(
  "SELECT 1 AS found FROM taste_exclusions WHERE user_id = ? AND item_key IN (?, ?) LIMIT 1",
);

export const tasteExclusions = (userId: number) => list.all(userId).map((row) => row.item_key);

export function setTasteExclusion(userId: number, key: string, enabled: boolean) {
  (enabled ? exclude : include).run(userId, key);
}

export function countsForTaste(
  userId: number,
  artist: string,
  title: string,
  playlistKey?: string,
) {
  return !excluded.get(userId, trackTasteKey(artist, title) ?? null, playlistKey ?? null);
}

const rememberDelivery = db.prepare<[string, string, number]>(`
  INSERT OR IGNORE INTO excluded_scrobbles (event_id, provider, account)
  SELECT id, ?, ? FROM play_events WHERE id = ? AND include_in_taste = 0
`);

export function rememberExcludedScrobble(
  eventId: number,
  provider: ListenHistoryProvider,
  account: string,
) {
  rememberDelivery.run(provider, account, eventId);
}

type ArtistCount = { artistName: string; mbid: string | null; playcount: number };

const monthlyExclusions = db.prepare<[number, number, string, string], ArtistCount>(`
  SELECT p.artist AS artistName, p.artist_mbid AS mbid, count(*) AS playcount
  FROM play_events p JOIN excluded_scrobbles s ON s.event_id = p.id
  WHERE p.user_id = ? AND p.played_at >= ? AND s.provider = ? AND s.account = ?
  GROUP BY p.artist, p.artist_mbid
`);

export function adjustScrobbleCounts(
  userId: number,
  provider: ListenHistoryProvider,
  account: string,
  artists: ArtistCount[],
) {
  const since = Date.now() - 30 * 24 * 60 * 60 * 1000;
  const ignored = monthlyExclusions.all(userId, since, provider, account);
  if (!ignored.length) return artists;
  return artists.flatMap((artist) => {
    const count = ignored.reduce(
      (total, row) => total + (isSameArtist(artist, row) ? row.playcount : 0),
      0,
    );
    if (!count) return [artist];
    return artist.playcount > count ? [{ ...artist, playcount: artist.playcount - count }] : [];
  });
}
