import type Database from "better-sqlite3";
import { searchDocument, searchKey } from "../services/searchText.ts";
import { genreNameSql } from "./library-genre-index.ts";

const SEARCH_INDEX_VERSION = "3";
const GENRE_STATS_SETTING_PREFIX = "libraryGenreStats:";

const genreMediaExists = (kind: string, sourceFilter: string | null, availableOnly: boolean) => {
  const filters: string[] = [];
  const parameters: string[] = [];
  if (sourceFilter === "local") {
    filters.push("page_media.source IN ('aurral', 'readonly')");
  } else if (sourceFilter?.startsWith("friend:")) {
    filters.push("page_media.source = 'friend' AND page_media.friend_library_id = ?");
    parameters.push(sourceFilter.slice("friend:".length));
  } else if (sourceFilter) {
    filters.push("page_media.source = ?");
    parameters.push(sourceFilter);
  }
  if (availableOnly) filters.push("page_media.available = 1");
  const filterSql = filters.length ? filters.join(" AND ") : "1 = 1";
  if (kind === "artists") {
    return {
      sql: `EXISTS (
        SELECT 1 FROM library_albums AS page_album
        JOIN library_album_tracks AS page_album_track ON page_album_track.album_id = page_album.id
        JOIN library_media_files AS page_media
          ON page_media.track_id = page_album_track.track_id
          AND (page_media.album_id = page_album_track.album_id OR page_media.album_id IS NULL)
        WHERE page_album.artist_id = artist.id AND ${filterSql}
      )`,
      parameters,
    };
  }
  if (kind === "albums") {
    return {
      sql: `EXISTS (
        SELECT 1 FROM library_album_tracks AS page_album_track
        JOIN library_media_files AS page_media
          ON page_media.track_id = page_album_track.track_id
          AND (page_media.album_id = page_album_track.album_id OR page_media.album_id IS NULL)
        WHERE page_album_track.album_id = album.id AND ${filterSql}
      )`,
      parameters,
    };
  }
  return {
    sql: `EXISTS (
      SELECT 1 FROM library_media_files AS page_media
      WHERE page_media.track_id = track.id AND ${filterSql}
    )`,
    parameters,
  };
};

export function computeLibraryGenreStats(
  db: Database.Database,
  {
    sourceFilter = null,
    availableOnly = false,
  }: { sourceFilter?: string | null; availableOnly?: boolean } = {},
) {
  const entities = [
    ["artists", "library_artists AS artist", "artist.id"],
    [
      "albums",
      "library_albums AS album JOIN library_artists AS artist ON artist.id = album.artist_id",
      "album.id",
    ],
    ["tracks", "library_tracks AS track", "track.id"],
  ] as const;
  const parameters: string[] = [];
  const rows = entities.map(([kind, from, id]) => {
    const media = genreMediaExists(kind, sourceFilter, availableOnly);
    parameters.push(...media.parameters);
    return `SELECT '${kind}' AS entity_kind, ${id} AS entity_id,
      genres.genre_key
      FROM ${from}
      JOIN library_entity_genres AS genres
        ON genres.entity_kind = '${kind}' AND genres.entity_id = ${id}
      WHERE ${media.sql}`;
  });
  return db
    .prepare<
      string[],
      { name: string; artists: number | null; albums: number | null; tracks: number | null }
    >(
      `WITH genre_entities AS (
       SELECT DISTINCT entity_kind, entity_id, genre_key
       FROM (${rows.join(" UNION ALL ")})
     )
     SELECT ${genreNameSql("genre_entities.genre_key")} AS name,
       SUM(entity_kind = 'artists') AS artists,
       SUM(entity_kind = 'albums') AS albums,
       SUM(entity_kind = 'tracks') AS tracks
     FROM genre_entities
     GROUP BY genre_key
     ORDER BY name COLLATE NOCASE`,
    )
    .all(...parameters)
    .map((row) => ({
      name: row.name,
      artists: Number(row.artists || 0),
      albums: Number(row.albums || 0),
      tracks: Number(row.tracks || 0),
    }));
}

export function rebuildStoredLibraryGenreStats(db: Database.Database) {
  for (const availableOnly of [false, true]) {
    const cacheKey = `all:${availableOnly ? "available" : "all"}`;
    const stats = computeLibraryGenreStats(db, { availableOnly });
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(
      `${GENRE_STATS_SETTING_PREFIX}${cacheKey}`,
      JSON.stringify(stats),
    );
  }
}

const createSearchSchema = (db: Database.Database) => {
  const fts5Enabled = db
    .prepare<[string], { enabled: number }>("SELECT sqlite_compileoption_used(?) AS enabled")
    .get("ENABLE_FTS5")?.enabled;
  if (!fts5Enabled) return false;

  db.exec(`
    CREATE TABLE IF NOT EXISTS library_search_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_kind TEXT NOT NULL,
      entity_id INTEGER NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      artist_name TEXT NOT NULL DEFAULT '',
      album_name TEXT NOT NULL DEFAULT '',
      title_key TEXT NOT NULL DEFAULT '',
      search_text TEXT NOT NULL DEFAULT '',
      UNIQUE (entity_kind, entity_id)
    );

    CREATE INDEX IF NOT EXISTS idx_library_search_documents_title_key
      ON library_search_documents (entity_kind, title_key);

    CREATE VIRTUAL TABLE IF NOT EXISTS library_search_fts USING fts5(
      search_text,
      content='library_search_documents',
      content_rowid='id',
      tokenize='trigram',
      detail='none'
    );

    CREATE TRIGGER IF NOT EXISTS library_search_documents_ai
    AFTER INSERT ON library_search_documents
    BEGIN
      INSERT INTO library_search_fts(rowid, search_text) VALUES (new.id, new.search_text);
    END;

    CREATE TRIGGER IF NOT EXISTS library_search_documents_au
    AFTER UPDATE ON library_search_documents
    BEGIN
      INSERT INTO library_search_fts(library_search_fts, rowid, search_text)
      VALUES ('delete', old.id, old.search_text);
      INSERT INTO library_search_fts(rowid, search_text) VALUES (new.id, new.search_text);
    END;

    CREATE TRIGGER IF NOT EXISTS library_search_documents_ad
    AFTER DELETE ON library_search_documents
    BEGIN
      INSERT INTO library_search_fts(library_search_fts, rowid, search_text)
      VALUES ('delete', old.id, old.search_text);
    END;
  `);
  return true;
};

export const populateLibrarySearchDocuments = (db: Database.Database) => {
  db.function("aurral_search_key", { deterministic: true }, searchKey);
  db.function("aurral_search_document", { deterministic: true, varargs: true }, searchDocument);
  db.exec(`
    INSERT INTO library_search_documents
      (entity_kind, entity_id, title, artist_name, album_name, title_key, search_text)
    SELECT 'artist', artist.id, artist.name, '', '',
      aurral_search_key(artist.name), aurral_search_document(artist.name)
    FROM library_artists AS artist;

    INSERT INTO library_search_documents
      (entity_kind, entity_id, title, artist_name, album_name, title_key, search_text)
    SELECT
      'album',
      album.id,
      album.title,
      trim(coalesce(artist.name, '') || ' ' || coalesce(album.album_artist, '')),
      '',
      aurral_search_key(album.title),
      aurral_search_document(album.title, artist.name, album.album_artist)
    FROM library_albums AS album
    JOIN library_artists AS artist ON artist.id = album.artist_id;

    INSERT INTO library_search_documents
      (entity_kind, entity_id, title, artist_name, album_name, title_key, search_text)
    SELECT
      'track',
      track.id,
      track.title,
      trim(coalesce(track.artist_name, '') || ' ' || coalesce(group_concat(DISTINCT artist.name), '')),
      trim(coalesce(group_concat(DISTINCT album.title), '') || ' ' || coalesce(group_concat(DISTINCT album.album_artist), '')),
      aurral_search_key(track.title),
      aurral_search_document(
        track.title,
        track.artist_name,
        group_concat(DISTINCT artist.name || char(31)),
        group_concat(DISTINCT album.title || char(31)),
        group_concat(DISTINCT album.album_artist || char(31))
      )
    FROM library_tracks AS track
    LEFT JOIN library_album_tracks AS album_track ON album_track.track_id = track.id
    LEFT JOIN library_albums AS album ON album.id = album_track.album_id
    LEFT JOIN library_artists AS artist ON artist.id = album.artist_id
    GROUP BY track.id;
  `);
};

export function initializeLibrarySearchIndex(db: Database.Database) {
  const fts5Enabled = db
    .prepare<[string], { enabled: number }>("SELECT sqlite_compileoption_used(?) AS enabled")
    .get("ENABLE_FTS5")?.enabled;
  const hasCurrentSearchIndex = () => {
    const hasIndex = Boolean(
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get("library_search_fts"),
    );
    const hasTriggers =
      db
        .prepare<[], { count: number }>(`
      SELECT COUNT(*) AS count FROM sqlite_master
      WHERE type = 'trigger' AND name IN (
        'library_search_documents_ai',
        'library_search_documents_au',
        'library_search_documents_ad'
      )
    `)
        .get()!.count === 3;
    const version = db
      .prepare<[string], { value: string }>("SELECT value FROM settings WHERE key = ?")
      .get("librarySearchIndexVersion")?.value;
    return { hasIndex, hasTriggers, version };
  };
  if (!fts5Enabled) return false;
  const current = hasCurrentSearchIndex();
  if (current.hasIndex && current.hasTriggers && current.version === SEARCH_INDEX_VERSION)
    return true;

  return db
    .transaction(() => {
      const { hasIndex, hasTriggers, version } = hasCurrentSearchIndex();
      if (hasIndex && hasTriggers && version === SEARCH_INDEX_VERSION) return true;
      db.exec(`
      DROP TRIGGER IF EXISTS library_search_documents_ai;
      DROP TRIGGER IF EXISTS library_search_documents_au;
      DROP TRIGGER IF EXISTS library_search_documents_ad;
      DROP TABLE IF EXISTS library_search_fts;
      DROP TABLE IF EXISTS library_search_documents;
    `);
      if (!createSearchSchema(db)) return false;
      populateLibrarySearchDocuments(db);
      db.prepare("INSERT INTO library_search_fts(library_search_fts) VALUES ('rebuild')").run();
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(
        "librarySearchIndexVersion",
        SEARCH_INDEX_VERSION,
      );
      rebuildStoredLibraryGenreStats(db);
      return true;
    })
    .immediate();
}
