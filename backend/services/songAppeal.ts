import { db } from "../config/db-sqlite.ts";
import { getCachedArtistsByMbid } from "./providers/metadataProvider.ts";
import { songKey } from "./trackMatching/nativeMatcher.ts";

const PLAYS_WEIGHT = 2;

type Song = { trackId: number; title: string; artistId: number; artistMbid: string | null };

const playsStmt = db.prepare<[string, number], { trackId: number; plays: number }>(`
  SELECT track.id AS trackId, count(*) AS plays
  FROM json_each(?) AS ids
  CROSS JOIN library_tracks AS track ON track.id = ids.value
  CROSS JOIN taste_plays AS play ON play.user_id = ?
    AND play.artist = track.artist_name COLLATE NOCASE
    AND play.title = track.title COLLATE NOCASE
  GROUP BY track.id`);

function popularity(songs: Song[], topTracks: { title: string }[]) {
  const place = new Map<string, number>();
  for (const { title } of topTracks) {
    const key = songKey(title);
    if (key && !place.has(key)) place.set(key, place.size + 1);
  }
  return songs.map(({ title }) => 1 / Math.sqrt(place.get(songKey(title)) ?? place.size + 1));
}

/** How much more someone wants to hear each song than a typical one, from stored data only. */
export async function songAppeal(songs: Song[], userId: number | null) {
  const appeal = new Map<number, number>();
  const byArtist = Map.groupBy(songs, ({ artistId }) => artistId);
  const mbids = new Set(songs.flatMap(({ artistMbid }) => artistMbid ?? []));
  const records = await getCachedArtistsByMbid([...mbids]);
  for (const own of byArtist.values()) {
    const topTracks = records.get(own[0]?.artistMbid ?? "")?.topTracks;
    if (!topTracks?.length) continue;
    const popular = popularity(own, topTracks);
    // Dividing by the artist's average keeps a well-documented artist from gaining on the rest.
    const average = popular.reduce((sum, value) => sum + value, 0) / own.length;
    for (const [index, { trackId }] of own.entries()) {
      appeal.set(trackId, (popular[index] ?? average) / average);
    }
  }
  if (userId == null) return appeal;
  for (const { trackId, plays } of playsStmt.all(
    JSON.stringify(songs.map((song) => song.trackId)),
    userId,
  )) {
    appeal.set(trackId, (appeal.get(trackId) ?? 1) * (1 + PLAYS_WEIGHT * Math.log1p(plays)));
  }
  return appeal;
}
