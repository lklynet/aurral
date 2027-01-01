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

const hasNonLocalMediaStmt = db.prepare<[], { present: number }>(
  `SELECT (
    EXISTS(SELECT 1 FROM library_media_files WHERE source < 'aurral')
    OR EXISTS(SELECT 1 FROM library_media_files WHERE source > 'aurral' AND source < 'readonly')
    OR EXISTS(SELECT 1 FROM library_media_files WHERE source > 'readonly')
  ) AS present`,
);

function resolveGenreScope(
  cache: Map<string, unknown>,
  prefix: string,
  sourceFilter: string | null,
  availableOnly: LibraryAvailability,
) {
  const directKey = `${prefix}${genreStatsScope(sourceFilter, availableOnly)}`;
  if (cache.has(directKey) || sourceFilter !== "local") {
    return { sourceFilter, cacheKey: directKey };
  }
  const effectiveSource = hasNonLocalMediaStmt.get()?.present ? "local" : null;
  return {
    sourceFilter: effectiveSource,
    cacheKey: `${prefix}${genreStatsScope(effectiveSource, availableOnly)}`,
  };
}

export function getLibraryGenres({ source = null, availableOnly = false }: LibraryScope = {}) {
  const normalized = normalizeSource(source);
  const { sourceFilter, cacheKey } = resolveGenreScope(
    subsonicGenresCache,
    "subsonic:",
    normalized,
    availableOnly,
  );
  const result = readGenreStats(subsonicGenresCache, cacheKey, subsonicGenreSchema, () =>
    computeLibraryGenres(sourceFilter, availableOnly),
  );
  if (!db.inTransaction && normalized === "local") {
    subsonicGenresCache.set(`subsonic:${genreStatsScope("local", availableOnly)}`, result);
  }
  return result;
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
  const resolved = resolveGenreScope(genreStatsCache, "", sourceFilter, availableOnly);
  const result = readGenreStats(genreStatsCache, resolved.cacheKey, genreStatSchema, () =>
    computeLibraryGenreStats(db, { sourceFilter: resolved.sourceFilter, availableOnly }),
  );
  if (!db.inTransaction && sourceFilter === "local") {
    genreStatsCache.set(genreStatsScope("local", availableOnly), result);
  }
  return result;
}

// Counting genres reads the whole Library, and each finished download clears the
// count. Pages of other kinds carry the list without needing an exact one.
const PAGE_GENRES_MAX_AGE_MS = 60 * 60_000;
const pageGenres = new Map<
  string,
  { countedAt: number; genres: ReturnType<typeof getLibraryGenreStats> }
>();

export function getLibraryPageGenres(scope: Parameters<typeof getLibraryGenreStats>[0]) {
  const key = genreStatsScope(scope.sourceFilter, Boolean(scope.availableOnly));
  const last = pageGenres.get(key);
  if (last && Date.now() - last.countedAt < PAGE_GENRES_MAX_AGE_MS) return last.genres;
  const genres = getLibraryGenreStats(scope);
  if (!db.inTransaction) pageGenres.set(key, { countedAt: Date.now(), genres });
  return genres;
}

export function rebuildLibraryGenreStats() {
  db.prepare("DELETE FROM settings WHERE key LIKE ?").run(`${GENRE_STATS_SETTING_PREFIX}%`);
  genreStatsCache.clear();
  pageGenres.clear();
  subsonicGenresCache.clear();
  rebuildStoredLibraryGenreStats(db);
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(
    `${GENRE_STATS_SETTING_PREFIX}subsonic:${genreStatsScope(null, true)}`,
    JSON.stringify(computeLibraryGenres(null, true)),
  );
}
