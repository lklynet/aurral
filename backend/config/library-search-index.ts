import type Database from "better-sqlite3";
import { searchDocument, searchKey } from "../services/searchText.ts";
import { genreNameSql } from "./library-genre-index.ts";

const SEARCH_INDEX_VERSION = "3";
const GENRE_STATS_SETTING_PREFIX = "libraryGenreStats:";

const genreMediaFilter = (sourceFilter: string | null, availableOnly: boolean) => {
  const filters: string[] = [];
  const parameters: string[] = [];
  if (sourceFilter === "local") {
    filters.push("source IN ('aurral', 'readonly')");
  } else if (sourceFilter?.startsWith("friend:")) {
    filters.push("source = 'friend' AND friend_library_id = ?");
    parameters.push(sourceFilter.slice("friend:".length));
  } else if (sourceFilter) {
    filters.push("source = ?");
    parameters.push(sourceFilter);
  }
  if (availableOnly) filters.push("available = 1");
  return {
    sql: filters.length ? filters.join(" AND ") : "1 = 1",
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
  const media = genreMediaFilter(sourceFilter, availableOnly);
  return db
    .prepare<
      string[],
      { name: string; artists: number | null; albums: number | null; tracks: number | null }
    >(
      `WITH eligible_media AS MATERIALIZED (
         SELECT track_id, album_id
         FROM library_media_files
         WHERE ${media.sql}
       ),
       eligible_tracks AS MATERIALIZED (
         SELECT DISTINCT track_id AS id
         FROM eligible_media
       ),
       eligible_albums AS MATERIALIZED (
         SELECT DISTINCT media.album_id AS id
         FROM eligible_media AS media
         JOIN library_album_tracks AS album_track
           ON album_track.album_id = media.album_id
           AND album_track.track_id = media.track_id
         WHERE media.album_id IS NOT NULL
         UNION
         SELECT DISTINCT album_track.album_id AS id
         FROM eligible_media AS media
         JOIN library_album_tracks AS album_track
           ON album_track.track_id = media.track_id
         WHERE media.album_id IS NULL
       ),
       eligible_artists AS MATERIALIZED (
         SELECT DISTINCT album.artist_id AS id
         FROM eligible_albums AS eligible
         JOIN library_albums AS album ON album.id = eligible.id
       ),
       genre_entities AS (
         SELECT DISTINCT 'artists' AS entity_kind, eligible.id AS entity_id, genres.genre_key
         FROM eligible_artists AS eligible
         JOIN library_entity_genres AS genres
           ON genres.entity_kind = 'artists' AND genres.entity_id = eligible.id
         UNION ALL
         SELECT DISTINCT 'albums' AS entity_kind, eligible.id AS entity_id, genres.genre_key
         FROM eligible_albums AS eligible
         JOIN library_entity_genres AS genres
           ON genres.entity_kind = 'albums' AND genres.entity_id = eligible.id
         UNION ALL
         SELECT DISTINCT 'tracks' AS entity_kind, eligible.id AS entity_id, genres.genre_key
         FROM eligible_tracks AS eligible
         JOIN library_entity_genres AS genres
           ON genres.entity_kind = 'tracks' AND genres.entity_id = eligible.id
       )
       SELECT ${genreNameSql("genre_entities.genre_key")} AS name,
         SUM(entity_kind = 'artists') AS artists,
         SUM(entity_kind = 'albums') AS albums,
         SUM(entity_kind = 'tracks') AS tracks
       FROM genre_entities
       GROUP BY genre_key
       ORDER BY name COLLATE NOCASE`,
    )
    .all(...media.parameters)
    .map((row) => ({
      name: row.name,
      artists: Number(row.artists || 0),
      albums: Number(row.albums || 0),
      tracks: Number(row.tracks || 0),
    }));
}

export function rebuildStoredLibraryGenreStats(db: Database.Database) {
  const upsert = db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)");
  for (const availableOnly of [false, true]) {
    const cacheKey = `all:${availableOnly ? "available" : "all"}`;
    const stats = computeLibraryGenreStats(db, { availableOnly });
    upsert.run(`${GENRE_STATS_SETTING_PREFIX}${cacheKey}`, JSON.stringify(stats));
  }
  const hasFriendLibrariesTable = Boolean(
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'connected_friend_libraries'",
      )
      .get(),
  );
  if (!hasFriendLibrariesTable) return;
  const friendIds = db
    .prepare<[], string>("SELECT id FROM connected_friend_libraries")
    .pluck()
    .all();
  if (!friendIds.length) return;
  upsert.run(
    `${GENRE_STATS_SETTING_PREFIX}local:available`,
    JSON.stringify(computeLibraryGenreStats(db, { sourceFilter: "local", availableOnly: true })),
  );
  for (const friendId of friendIds) {
    const sourceFilter = `friend:${friendId}`;
    upsert.run(
      `${GENRE_STATS_SETTING_PREFIX}${sourceFilter}:available`,
      JSON.stringify(computeLibraryGenreStats(db, { sourceFilter, availableOnly: true })),
    );
  }
}

export const dropLibrarySearchTriggers = (db: Database.Database) => {
  db.exec(`
    DROP TRIGGER IF EXISTS library_search_documents_ai;
    DROP TRIGGER IF EXISTS library_search_documents_au;
    DROP TRIGGER IF EXISTS library_search_documents_ad;
  `);
};

export const createLibrarySearchTriggers = (db: Database.Database) => {
  db.exec(`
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
};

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
  `);
  createLibrarySearchTriggers(db);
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
