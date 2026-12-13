import { db } from "../../config/db-sqlite.ts";
import type { SharedTrack } from "../../../lib/shareManifest.ts";
import { genreKey } from "../../../lib/genreKey.ts";
import { isKnownGenre } from "../musicGenres.ts";
import { trackGenres } from "./playlistTaste.ts";

const styles = db.prepare<[string], { song: number; genre: string | null; date: string | null }>(`
  SELECT DISTINCT item.key AS song, coalesce(songGenre.name, albumGenre.name, artistGenre.name) AS genre,
    album.release_date AS date FROM json_each(?) AS item
  LEFT JOIN library_tracks AS track ON track.mbid = json_extract(item.value, '$.trackMbid')
  LEFT JOIN library_albums AS album ON album.release_group_mbid = json_extract(item.value, '$.albumMbid')
  ${trackGenres}
`);

function count<T>(counts: Map<T, Set<number>>, key: T, song: number) {
  const songs = counts.get(key);
  if (songs) songs.add(song);
  else counts.set(key, new Set([song]));
}

export function playlistStyle(tracks: SharedTrack[]) {
  const minimum = Math.max(2, Math.ceil(tracks.length / 10));
  const genres = new Map<string, Set<number>>();
  const decades = new Map<number, Set<number>>();
  const eras = new Map<string, { genre: string; decade: number; songs: Set<number> }>();
  const current = new Date().getUTCFullYear();
  for (const { song, genre, date } of styles.all(JSON.stringify(tracks))) {
    const key = isKnownGenre(genre) ? genreKey(genre) : null;
    if (key) count(genres, key, song);
    const year = Number(date?.slice(0, 4));
    if (!(year >= 1900 && year <= current)) continue;
    const decade = Math.floor(year / 10) * 10;
    count(decades, decade, song);
    if (!key) continue;
    const id = decade + "-" + key;
    const era = eras.get(id) ?? { genre: key, decade, songs: new Set<number>() };
    era.songs.add(song);
    eras.set(id, era);
  }
  const top = <T extends string | number>(counts: Map<T, Set<number>>, limit: number) =>
    [...counts]
      .filter(([, songs]) => songs.size >= minimum)
      .sort((a, b) => b[1].size - a[1].size || String(a[0]).localeCompare(String(b[0])))
      .slice(0, limit)
      .map(([key]) => key);
  const style = {
    genres: top(genres, 5),
    decades: top(decades, 3),
    eras: [...eras.values()]
      .filter(({ songs }) => songs.size >= minimum)
      .sort(
        (a, b) =>
          b.songs.size - a.songs.size || b.decade - a.decade || a.genre.localeCompare(b.genre),
      )
      .slice(0, 3)
      .map(({ genre, decade }) => ({ genre, decade })),
  };
  return style.genres.length || style.decades.length ? style : undefined;
}
