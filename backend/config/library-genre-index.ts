import type Database from "better-sqlite3";
import { genreKey } from "../../lib/genreKey.ts";
import {
  extractStructuredGenres,
  extractTrackFileGenres,
  isPlaceholderArtist,
  normalizeCatalogGenres,
} from "../services/genrePolicy.ts";
import {
  attachGenreRollupTriggers,
  dropGenreRollupTriggers,
  rebuildLibraryRollups,
} from "./library-rollups.ts";

export const GENRE_INDEX_VERSION = "6";
const entities = ["artists", "albums", "tracks"] as const;

type GenreSource = "catalog" | "file";
type CatalogEntry = { genres: string[]; status: string };

export const genreKeySql = (value: string) =>
  `lower(${["' '", "'-'", "'_'", "char(9)", "char(10)", "char(13)"].reduce(
    (sql, separator) => `replace(${sql}, ${separator}, '')`,
    value,
  )})`;

export const genreNameSql = (key: string) =>
  `(SELECT spelling.name FROM library_entity_genres AS spelling WHERE spelling.genre_key = ${key}
    GROUP BY spelling.name
    ORDER BY MAX(spelling.source = 'catalog') DESC, COUNT(*) DESC, spelling.name
    LIMIT 1)`;

function parseJsonSafe(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function normalizeMbidKey(mbid: string | null | undefined): string | null {
  const cleaned = String(mbid || "")
    .trim()
    .toLowerCase();
  return cleaned || null;
}

type GenreStatements = {
  hasCatalogGenres: boolean;
  selectCatalogGenre?: Database.Statement<
    [string, string],
    { genres_json: string; status: string }
  >;
  selectEntityGenres?: Database.Statement<
    [string, number],
    { name: string; genre_key: string; rank: number; source: string }
  >;
  deleteEntityGenres?: Database.Statement<[string, number]>;
  insertEntityGenre?: Database.Statement<[string, number, string, string, number, GenreSource]>;
};

const genreStatementsByDb = new WeakMap<Database.Database, GenreStatements>();

function getGenreStatements(db: Database.Database): GenreStatements {
  let entry = genreStatementsByDb.get(db);
  if (!entry) {
    entry = { hasCatalogGenres: false };
    genreStatementsByDb.set(db, entry);
  }
  return entry;
}

function hasCatalogGenresTable(db: Database.Database) {
  const stmts = getGenreStatements(db);
  if (stmts.hasCatalogGenres) return true;
  const exists = Boolean(
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'library_catalog_genres'",
      )
      .get(),
  );
  if (exists) stmts.hasCatalogGenres = true;
  return exists;
}

function readCatalogEntry(
  db: Database.Database,
  kind: "artist" | "album",
  mbid: string | null,
  cache?: Map<string, CatalogEntry>,
): CatalogEntry | null {
  if (!mbid) return null;
  if (cache) return cache.get(`${kind}:${mbid}`) ?? null;
  if (!hasCatalogGenresTable(db)) return null;
  const stmts = getGenreStatements(db);
  stmts.selectCatalogGenre ??= db.prepare<
    [string, string],
    { genres_json: string; status: string }
  >("SELECT genres_json, status FROM library_catalog_genres WHERE entity_kind = ? AND mbid = ?");
  const row = stmts.selectCatalogGenre.get(kind, mbid);
  if (!row) return null;
  return {
    status: row.status,
    genres: row.status === "ok" ? normalizeCatalogGenres(parseJsonSafe(row.genres_json)) : [],
  };
}

function insertEntityGenreRows(
  db: Database.Database,
  stmts: GenreStatements,
  rows: readonly [string, number, string, string, number, GenreSource][],
) {
  if (!rows.length) return;
  stmts.insertEntityGenre ??= db.prepare<[string, number, string, string, number, GenreSource]>(
    `INSERT OR IGNORE INTO library_entity_genres
      (entity_kind, entity_id, name, genre_key, rank, source)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  for (const row of rows) stmts.insertEntityGenre.run(...row);
}

function entityGenresMatch(
  existing: readonly { name: string; genre_key: string; rank: number; source: string }[],
  nextRows: readonly [string, number, string, string, number, GenreSource][],
) {
  if (existing.length !== nextRows.length) return false;
  const sortedNext = [...nextRows].sort(
    (left, right) =>
      left[5].localeCompare(right[5]) || left[4] - right[4] || left[3].localeCompare(right[3]),
  );
  return existing.every((row, index) => {
    const next = sortedNext[index];
    return (
      next !== undefined &&
      row.name === next[2] &&
      row.genre_key === next[3] &&
      row.rank === next[4] &&
      row.source === next[5]
    );
  });
}

function replaceEntityGenres(
  db: Database.Database,
  kind: (typeof entities)[number],
  entityId: number,
  entries: { source: GenreSource; genres: string[] }[],
  isNew = false,
) {
  const rows: [string, number, string, string, number, GenreSource][] = [];
  for (const entry of entries) {
    entry.genres.forEach((name, rank) => {
      const key = genreKey(name);
      if (name && key) rows.push([kind, entityId, name, key, rank, entry.source]);
    });
  }
  const stmts = getGenreStatements(db);
  if (isNew) {
    insertEntityGenreRows(db, stmts, rows);
    return rows.length > 0;
  }
  stmts.selectEntityGenres ??= db.prepare<
    [string, number],
    { name: string; genre_key: string; rank: number; source: string }
  >(
    `SELECT name, genre_key, rank, source FROM library_entity_genres
     WHERE entity_kind = ? AND entity_id = ?
     ORDER BY source, rank, genre_key`,
  );
  if (entityGenresMatch(stmts.selectEntityGenres.all(kind, entityId), rows)) return false;
  stmts.deleteEntityGenres ??= db.prepare<[string, number]>(
    "DELETE FROM library_entity_genres WHERE entity_kind = ? AND entity_id = ?",
  );
  stmts.deleteEntityGenres.run(kind, entityId);
  insertEntityGenreRows(db, stmts, rows);
  return true;
}

export function syncArtistGenreIndex(
  db: Database.Database,
  artist: { id: number; name?: string | null; mbid?: string | null; metadata_json?: string | null },
  catalogCache?: Map<string, CatalogEntry>,
  isNew = false,
) {
  if (isPlaceholderArtist(artist.name, artist.mbid)) {
    return replaceEntityGenres(db, "artists", artist.id, [], isNew);
  }
  const mbid = normalizeMbidKey(artist.mbid);
  const catalog = readCatalogEntry(db, "artist", mbid, catalogCache);
  if (catalog) {
    return replaceEntityGenres(
      db,
      "artists",
      artist.id,
      catalog.genres.length ? [{ source: "catalog", genres: catalog.genres }] : [],
      isNew,
    );
  }
  const structured = extractStructuredGenres(parseJsonSafe(artist.metadata_json));
  return replaceEntityGenres(
    db,
    "artists",
    artist.id,
    structured.length ? [{ source: "catalog", genres: structured }] : [],
    isNew,
  );
}

export function syncAlbumGenreIndex(
  db: Database.Database,
  album: { id: number; release_group_mbid?: string | null; metadata_json?: string | null },
  catalogCache?: Map<string, CatalogEntry>,
  isNew = false,
) {
  const mbid = normalizeMbidKey(album.release_group_mbid);
  const catalog = readCatalogEntry(db, "album", mbid, catalogCache);
  if (catalog) {
    return replaceEntityGenres(
      db,
      "albums",
      album.id,
      catalog.genres.length ? [{ source: "catalog", genres: catalog.genres }] : [],
      isNew,
    );
  }
  const structured = extractStructuredGenres(parseJsonSafe(album.metadata_json));
  return replaceEntityGenres(
    db,
    "albums",
    album.id,
    structured.length ? [{ source: "catalog", genres: structured }] : [],
    isNew,
  );
}

export function syncTrackGenreIndex(
  db: Database.Database,
  track: { id: number; artist_mbid?: string | null; metadata_json?: string | null },
  catalogCache?: Map<string, CatalogEntry>,
  isNew = false,
) {
  const entries: { source: GenreSource; genres: string[] }[] = [];
  const artistMbid = normalizeMbidKey(track.artist_mbid);
  if (artistMbid && !isPlaceholderArtist(null, artistMbid)) {
    const catalog = readCatalogEntry(db, "artist", artistMbid, catalogCache);
    if (catalog?.genres.length) {
      entries.push({ source: "catalog", genres: catalog.genres });
    }
  }
  const fileGenres = extractTrackFileGenres(parseJsonSafe(track.metadata_json));
  if (fileGenres.length) {
    entries.push({ source: "file", genres: fileGenres });
  }
  return replaceEntityGenres(db, "tracks", track.id, entries, isNew);
}

export function syncCatalogMbidGenreIndex(
  db: Database.Database,
  kind: "artist" | "album",
  mbid: string,
) {
  const normalized = normalizeMbidKey(mbid);
  if (!normalized) return false;
  let changed = false;
  if (kind === "album") {
    const albums = db
      .prepare<
        [string],
        { id: number; release_group_mbid: string | null; metadata_json: string | null }
      >(
        "SELECT id, release_group_mbid, metadata_json FROM library_albums WHERE release_group_mbid IS NOT NULL AND lower(release_group_mbid) = ?",
      )
      .all(normalized);
    for (const album of albums) {
      if (syncAlbumGenreIndex(db, album)) changed = true;
    }
    return changed;
  }
  const artists = db
    .prepare<
      [string],
      { id: number; name: string; mbid: string | null; metadata_json: string | null }
    >(
      "SELECT id, name, mbid, metadata_json FROM library_artists WHERE mbid IS NOT NULL AND lower(mbid) = ?",
    )
    .all(normalized);
  for (const artist of artists) {
    if (syncArtistGenreIndex(db, artist)) changed = true;
  }
  const tracks = db
    .prepare<[string], { id: number; artist_mbid: string | null; metadata_json: string | null }>(
      "SELECT id, artist_mbid, metadata_json FROM library_tracks WHERE artist_mbid IS NOT NULL AND lower(artist_mbid) = ?",
    )
    .all(normalized);
  for (const track of tracks) {
    if (syncTrackGenreIndex(db, track)) changed = true;
  }
  return changed;
}

type GenreRowWriter = (
  kind: (typeof entities)[number],
  entityId: number,
  source: GenreSource,
  genres: string[],
) => void;

const tableExists = (db: Database.Database, table: string) =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));

function loadCatalogGenreCache(db: Database.Database) {
  const catalogCache = new Map<string, CatalogEntry>();
  if (!hasCatalogGenresTable(db)) return catalogCache;
  for (const row of db
    .prepare<[], { entity_kind: string; mbid: string; genres_json: string; status: string }>(
      "SELECT entity_kind, mbid, genres_json, status FROM library_catalog_genres",
    )
    .all()) {
    catalogCache.set(`${row.entity_kind}:${row.mbid.toLowerCase()}`, {
      status: row.status,
      genres: row.status === "ok" ? normalizeCatalogGenres(parseJsonSafe(row.genres_json)) : [],
    });
  }
  return catalogCache;
}

function rebuildArtistGenreRows(
  db: Database.Database,
  catalogCache: Map<string, CatalogEntry>,
  writeList: GenreRowWriter,
) {
  if (!tableExists(db, "library_artists")) return;
  for (const artist of db
    .prepare<[], { id: number; name: string; mbid: string | null; metadata_json: string | null }>(
      "SELECT id, name, mbid, metadata_json FROM library_artists",
    )
    .all()) {
    if (isPlaceholderArtist(artist.name, artist.mbid)) continue;
    const catalog = readCatalogEntry(db, "artist", normalizeMbidKey(artist.mbid), catalogCache);
    const genres = catalog
      ? catalog.genres
      : extractStructuredGenres(parseJsonSafe(artist.metadata_json));
    if (genres.length) writeList("artists", artist.id, "catalog", genres);
  }
}

function rebuildAlbumGenreRows(
  db: Database.Database,
  catalogCache: Map<string, CatalogEntry>,
  writeList: GenreRowWriter,
) {
  if (!tableExists(db, "library_albums")) return;
  for (const album of db
    .prepare<[], { id: number; release_group_mbid: string | null; metadata_json: string | null }>(
      "SELECT id, release_group_mbid, metadata_json FROM library_albums",
    )
    .all()) {
    const catalog = readCatalogEntry(
      db,
      "album",
      normalizeMbidKey(album.release_group_mbid),
      catalogCache,
    );
    const genres = catalog
      ? catalog.genres
      : extractStructuredGenres(parseJsonSafe(album.metadata_json));
    if (genres.length) writeList("albums", album.id, "catalog", genres);
  }
}

function rebuildTrackGenreRows(
  db: Database.Database,
  catalogCache: Map<string, CatalogEntry>,
  writeList: GenreRowWriter,
) {
  if (!tableExists(db, "library_tracks")) return;
  const trackCols = new Set(
    db
      .prepare<[], { name: string }>("PRAGMA table_info(library_tracks)")
      .all()
      .map((column) => column.name),
  );
  const query = trackCols.has("artist_mbid")
    ? "SELECT id, artist_mbid, metadata_json FROM library_tracks"
    : "SELECT id, NULL AS artist_mbid, metadata_json FROM library_tracks";
  for (const track of db
    .prepare<[], { id: number; artist_mbid?: string | null; metadata_json: string | null }>(query)
    .all()) {
    const artistMbid = normalizeMbidKey(track.artist_mbid);
    if (artistMbid && !isPlaceholderArtist(null, artistMbid)) {
      const catalog = readCatalogEntry(db, "artist", artistMbid, catalogCache);
      if (catalog?.genres.length) writeList("tracks", track.id, "catalog", catalog.genres);
    }
    const fileGenres = extractTrackFileGenres(parseJsonSafe(track.metadata_json));
    if (fileGenres.length) writeList("tracks", track.id, "file", fileGenres);
  }
}

export function rebuildLibraryGenreIndex(db: Database.Database) {
  const run = () => {
    const catalogCache = loadCatalogGenreCache(db);
    dropGenreRollupTriggers(db);
    db.prepare("DELETE FROM library_entity_genres").run();
    const insert = db.prepare(
      `INSERT OR IGNORE INTO library_entity_genres
        (entity_kind, entity_id, name, genre_key, rank, source)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const writeList: GenreRowWriter = (kind, entityId, source, genres) => {
      genres.forEach((name, rank) => {
        const key = genreKey(name);
        if (name && key) insert.run(kind, entityId, name, key, rank, source);
      });
    };
    rebuildArtistGenreRows(db, catalogCache, writeList);
    rebuildAlbumGenreRows(db, catalogCache, writeList);
    rebuildTrackGenreRows(db, catalogCache, writeList);
    attachGenreRollupTriggers(db);
    rebuildLibraryRollups(db);
  };
  if (db.inTransaction) run();
  else db.transaction(run).immediate();
}

export function initializeLibraryGenreIndex(db: Database.Database) {
  const current = () =>
    Boolean(
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'library_entity_genres'",
        )
        .get(),
    ) &&
    db
      .prepare<[], { count: number }>(
        "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'trigger' AND name GLOB 'library_genres_*'",
      )
      .get()?.count === 3 &&
    db
      .prepare<[], { value: string }>(
        "SELECT value FROM settings WHERE key = 'libraryGenreIndexVersion'",
      )
      .get()?.value === GENRE_INDEX_VERSION;
  if (current()) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_library_genres_kind_key_entity
        ON library_entity_genres (entity_kind, genre_key, entity_id);
      CREATE INDEX IF NOT EXISTS idx_library_genres_entity_rank
        ON library_entity_genres (entity_kind, entity_id, source, rank);
    `);
    attachGenreRollupTriggers(db);
    return;
  }
  db.transaction(() => {
    if (current()) return;
    for (const { name } of db
      .prepare<[], { name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name GLOB 'library_genres_*'",
      )
      .all()) {
      db.exec(`DROP TRIGGER "${name}"`);
    }
    db.exec(`
      DROP TABLE IF EXISTS library_entity_genres;
      CREATE TABLE library_entity_genres (
        entity_kind TEXT NOT NULL,
        entity_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        genre_key TEXT NOT NULL,
        rank INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'file',
        PRIMARY KEY (entity_kind, entity_id, source, genre_key)
      ) WITHOUT ROWID;
      CREATE INDEX idx_library_genres_key ON library_entity_genres (genre_key, name);
      CREATE INDEX idx_library_genres_kind_key_entity ON library_entity_genres (entity_kind, genre_key, entity_id);
      CREATE INDEX idx_library_genres_entity_rank ON library_entity_genres (entity_kind, entity_id, source, rank);
      DELETE FROM settings WHERE key LIKE 'libraryGenreStats:%';
    `);
    for (const kind of entities) {
      const table = `library_${kind}`;
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) {
        continue;
      }
      db.exec(`
        CREATE TRIGGER library_genres_${kind}_delete
        AFTER DELETE ON ${table} BEGIN
          DELETE FROM library_entity_genres WHERE entity_kind = '${kind}' AND entity_id = OLD.id;
        END;
      `);
    }
    rebuildLibraryGenreIndex(db);
    db.prepare(
      "INSERT OR REPLACE INTO settings (key, value) VALUES ('libraryGenreIndexVersion', ?)",
    ).run(GENRE_INDEX_VERSION);
  })();
}
