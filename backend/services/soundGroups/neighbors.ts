import { matchesArtistKeys } from "../../../lib/artistMatch.ts";
import { db } from "../../config/db-sqlite.ts";
import type { AudioProfilesRow, LibraryMediaFilesRow, LibraryTracksRow } from "../../db/rows.ts";
import { readFeatures } from "../audioProfiles/profile.ts";
import { mediaSourceLiteral } from "../libraryQuery/core.ts";
import type { Profile } from "./profile.ts";
import { tagsSql } from "./store.ts";

type Sample = Pick<AudioProfilesRow, "bpm" | "features"> & Pick<LibraryMediaFilesRow, "track_id">;
const sample = db.prepare<[number, number, number], Sample>(`
  SELECT f.track_id,a.bpm,a.features FROM (
    SELECT file_id,bpm,features FROM audio_profiles INDEXED BY audio_sample
    WHERE bpm>0 AND sample>=? AND sample<? ORDER BY sample LIMIT ?
  ) a CROSS JOIN library_media_files f ON f.id=a.file_id
  WHERE f.available=1 AND ${mediaSourceLiteral("local", "f")}`);

export function addLibrarySample(profiles: Map<number, Profile>, random: () => number) {
  const end = 2 ** 31;
  const start = Math.floor(random() * end);
  const rows = sample.all(start, end, 256);
  if (rows.length < 256) rows.push(...sample.all(0, start, 256 - rows.length));
  for (const row of rows) {
    if (!row.bpm || !row.features || profiles.has(row.track_id)) continue;
    const features = readFeatures(row.features);
    if (features) profiles.set(row.track_id, { bpm: row.bpm, features });
  }
}

type Match = Pick<LibraryTracksRow, "id" | "title" | "mbid" | "identity_key"> & {
  artistId: number;
  artistName: string;
  artistMbid: string | null;
  artistKey: string;
  albumId: number;
  albumName: string;
  albumMbid: string | null;
  durationMs: number | null;
  genres: string | null;
};

const matches = db.prepare<[number, string], Match>(`
  SELECT t.id,t.title,t.mbid,t.identity_key,ar.id AS artistId,ar.identity_key AS artistKey,
    coalesce(t.artist_name,f.artist_tag,ar.name) AS artistName,coalesce(t.artist_mbid,ar.mbid) AS artistMbid,
    a.id AS albumId,a.title AS albumName,coalesce(a.release_group_mbid,a.mbid) AS albumMbid,
    f.duration_ms AS durationMs,
    CASE WHEN ? THEN concat_ws('|',${tagsSql("tracks", "t.id")},${tagsSql("albums", "a.id")},${tagsSql("artists", "ar.id")}) END AS genres
  FROM json_each(?) ids CROSS JOIN library_tracks t ON t.id=ids.value
  CROSS JOIN library_media_files f ON f.id=(
    SELECT min(m.id) FROM library_media_files m
    WHERE m.track_id=t.id AND m.available=1 AND ${mediaSourceLiteral("local", "m")}
  )
  CROSS JOIN library_albums a ON a.id=f.album_id CROSS JOIN library_artists ar ON ar.id=a.artist_id
  ORDER BY ids.key`);

export function soundMatches(
  ids: number[],
  blocked: ReadonlySet<string>,
  tags: ReadonlySet<string>,
) {
  if (!ids.length) return [];
  return matches
    .all(Number(tags.size > 0), JSON.stringify(ids))
    .filter(
      (row) =>
        !matchesArtistKeys(
          { id: row.artistId, name: row.artistName, mbid: row.artistMbid },
          blocked,
        ) && !row.genres?.split("|").some((tag) => tags.has(tag)),
    );
}
