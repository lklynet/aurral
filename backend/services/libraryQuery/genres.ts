import * as v from "valibot";
import { db, dbHelpers } from "../../config/db-sqlite.ts";
import { genreNameSql } from "../../config/library-genre-index.ts";
import type { SettingsRow } from "../../db/rows.ts";
import {
  computeLibraryGenreStats,
  rebuildStoredLibraryGenreStats,
} from "../../config/library-search-index.ts";
import {
  albumMediaCondition,
  GENRE_STATS_SETTING_PREFIX,
  genreStatsCache,
  genreStatSchema,
  LIBRARY_VIEW,
  mediaSourcePredicate,
  normalizeSource,
  subsonicGenresCache,
  subsonicGenreSchema,
  type LibraryAvailability,
  type LibraryScope,
} from "./core.ts";

export function getLibraryGenres({ source = null, availableOnly = false }: LibraryScope = {}) {
  const sourceFilter = normalizeSource(source);
  return readGenreStats(
    subsonicGenresCache,
    `subsonic:${genreStatsScope(sourceFilter, availableOnly)}`,
    subsonicGenreSchema,
    () => computeLibraryGenres(sourceFilter, availableOnly),
  );
}

function computeLibraryGenres(sourceFilter: string | null, availableOnly: LibraryAvailability) {
  const mediaConditions = [
    "media.track_id = album_track.track_id",
    albumMediaCondition("media", "album_track"),
  ];
  const parameters: unknown[] = [];
  const sourceClause = mediaSourcePredicate(sourceFilter, "media");
  if (sourceClause.sql) {
    mediaConditions.push(sourceClause.sql);
    parameters.push(...sourceClause.parameters);
  }
  if (availableOnly === true) mediaConditions.push("media.available = 1");
  return db
    .prepare<unknown[], { value: string; albumCount: number; songCount: number | null }>(
      `WITH eligible_tracks AS MATERIALIZED (
       SELECT DISTINCT
         album.id AS album_id,
         track.id AS track_id,
         artist.id AS artist_id
       FROM library_albums AS album
       JOIN library_artists AS artist ON artist.id = album.artist_id
       JOIN library_album_tracks AS album_track ON album_track.album_id = album.id
       JOIN library_tracks AS track ON track.id = album_track.track_id
       WHERE EXISTS (
         SELECT 1
         FROM library_media_files AS media
         WHERE ${mediaConditions.join(" AND ")}
       )
     ),
     eligible_albums AS (
       SELECT DISTINCT album_id, artist_id FROM eligible_tracks
     ),
     direct_genres AS (
       SELECT eligible.album_id, genres.genre_key AS genre
       FROM eligible_albums AS eligible
       JOIN library_entity_genres AS genres
         ON genres.entity_kind = 'artists' AND genres.entity_id = eligible.artist_id
       UNION
       SELECT eligible.album_id, genres.genre_key AS genre
       FROM eligible_albums AS eligible
       JOIN library_entity_genres AS genres
         ON genres.entity_kind = 'albums' AND genres.entity_id = eligible.album_id
     ),
     track_genres AS (
       SELECT DISTINCT eligible.album_id, eligible.track_id, genres.genre_key AS genre
       FROM eligible_tracks AS eligible
       CROSS JOIN library_entity_genres AS genres
       WHERE genres.entity_kind = 'tracks' AND genres.entity_id = eligible.track_id
         AND NOT EXISTS (
           SELECT 1 FROM direct_genres AS direct
           WHERE direct.album_id = eligible.album_id AND direct.genre = genres.genre_key
         )
     ),
     track_counts AS (
       SELECT album_id, COUNT(*) AS song_count
       FROM eligible_tracks
       GROUP BY album_id
     ),
     album_genres AS (
       SELECT direct.album_id, direct.genre, tracks.song_count
       FROM direct_genres AS direct
       JOIN track_counts AS tracks ON tracks.album_id = direct.album_id
       UNION ALL
       SELECT track.album_id, track.genre, COUNT(*) AS song_count
       FROM track_genres AS track
       GROUP BY track.album_id, track.genre
     )
     SELECT ${genreNameSql("album_genres.genre")} AS value, COUNT(*) AS albumCount,
       SUM(song_count) AS songCount
     FROM album_genres
     GROUP BY genre
     ORDER BY value COLLATE NOCASE`,
    )
    .all(...parameters)
    .map((row) => ({
      albumCount: Number(row.albumCount || 0),
      songCount: Number(row.songCount || 0),
      value: row.value,
    }));
}

const genreStatsScope = (sourceFilter: string | null, availableOnly: LibraryAvailability) =>
  `${sourceFilter || "all"}:${availableOnly === true ? "available" : "all"}`;

function readGenreStats<Schema extends v.GenericSchema>(
  cache: Map<string, v.InferOutput<Schema>[]>,
  cacheKey: string,
  schema: Schema,
  compute: () => v.InferOutput<Schema>[],
) {
  const cached = cache.get(cacheKey);
  if (cached) return cached;
  const settingKey = `${GENRE_STATS_SETTING_PREFIX}${cacheKey}`;
  const stored = db
    .prepare<[string], Pick<SettingsRow, "value">>("SELECT value FROM settings WHERE key = ?")
    .get(settingKey)?.value;
  const stats = dbHelpers.readJSON(v.array(schema), stored, settingKey) ?? compute();
  cache.set(cacheKey, stats);
  return stats;
}

export function getLibraryGenreStats({
  sourceFilter,
  availableOnly: requested,
}: {
  sourceFilter: string | null;
  availableOnly: LibraryAvailability;
}) {
  const availableOnly = requested === LIBRARY_VIEW || requested === true;
  return readGenreStats(
    genreStatsCache,
    genreStatsScope(sourceFilter, availableOnly),
    genreStatSchema,
    () => computeLibraryGenreStats(db, { sourceFilter, availableOnly }),
  );
}

export function rebuildLibraryGenreStats() {
  db.prepare("DELETE FROM settings WHERE key LIKE ?").run(`${GENRE_STATS_SETTING_PREFIX}%`);
  genreStatsCache.clear();
  subsonicGenresCache.clear();
  rebuildStoredLibraryGenreStats(db);
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(
    `${GENRE_STATS_SETTING_PREFIX}subsonic:${genreStatsScope(null, true)}`,
    JSON.stringify(computeLibraryGenres(null, true)),
  );
}
