import * as v from "valibot";
import { db, dbHelpers } from "../../config/db-sqlite.ts";
import { genreNameSql } from "../../config/library-genre-index.ts";
import type { SettingsRow } from "../../db/rows.ts";
import {
  computeLibraryGenreStats,
  rebuildStoredLibraryGenreStats,
} from "../../config/library-search-index.ts";
import {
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
import { effectivePlayableGenresCteSql } from "./effectiveGenres.ts";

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
  const mediaConditions: string[] = [];
  const parameters: unknown[] = [];
  const sourceClause = mediaSourcePredicate(sourceFilter, "library_media_files");
  if (sourceClause.sql) {
    mediaConditions.push(sourceClause.sql);
    parameters.push(...sourceClause.parameters);
  }
  if (availableOnly === true || availableOnly === LIBRARY_VIEW) {
    mediaConditions.push("library_media_files.available = 1");
  }
  const mediaWhere = mediaConditions.length ? mediaConditions.join(" AND ") : "1 = 1";
  return db
    .prepare<unknown[], { value: string; albumCount: number; songCount: number | null }>(
      `${effectivePlayableGenresCteSql(mediaWhere, { requireAlbum: true })}
       SELECT ${genreNameSql("effective_genres.genre_key")} AS value,
         COUNT(DISTINCT album_id) AS albumCount,
         COUNT(DISTINCT track_id) AS songCount
       FROM effective_genres
       GROUP BY genre_key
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
  if (!db.inTransaction) cache.set(cacheKey, stats);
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
