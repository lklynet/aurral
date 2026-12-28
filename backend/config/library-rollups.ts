import type Database from "better-sqlite3";
import { logger } from "../services/logger.ts";

const ROLLUP_VERSION = "2";
const ROLLUP_VERSION_KEY = "libraryRollupVersion";

/** Returned by `ensureLibraryRollups` when another connection holds the write lock. */
export const ROLLUPS_BUSY = -2;

type TriggerSpec = readonly [name: string, spec: string, body: string];

const EVENTS = [
  ["ai", "INSERT", "NEW"],
  ["au", "UPDATE", "NEW"],
  ["ad", "DELETE", "OLD"],
] as const;

const hasTable = (db: Database.Database, name: string) =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));

const dirtyInsert = (kind: "artist" | "album", expr: string) =>
  `INSERT INTO library_rollup_dirty (kind, entity_id) VALUES ('${kind}', ${expr}) ON CONFLICT (kind, entity_id) DO NOTHING;`;

const dirtySelect = (kind: "artist" | "album", selectSql: string) =>
  `INSERT INTO library_rollup_dirty (kind, entity_id) SELECT '${kind}', ${selectSql} ON CONFLICT (kind, entity_id) DO NOTHING;`;

const createTriggerSql = ([name, spec, body]: TriggerSpec) =>
  `CREATE TRIGGER ${name} ${spec} BEGIN ${body} END`;

const normalizeSql = (sql: string) => sql.replace(/\s+/g, " ").trim();

const eventTriggerSpecs = (
  prefix: string,
  table: string,
  bodyFor: (row: "NEW" | "OLD") => string,
): TriggerSpec[] =>
  EVENTS.map(([ev, action, row]) => [
    `${prefix}_${ev}`,
    `AFTER ${action} ON ${table}`,
    ev === "au" ? `${bodyFor("OLD")} ${bodyFor("NEW")}` : bodyFor(row),
  ]);

const playTitleDecrement = (guardNulls: boolean) => {
  const nullGuard = guardNulls ? "OLD.title IS NOT NULL AND OLD.artist IS NOT NULL AND " : "";
  return `DELETE FROM play_track_title_stats
   WHERE ${nullGuard}user_id = OLD.user_id
     AND title = OLD.title COLLATE NOCASE
     AND artist = OLD.artist COLLATE NOCASE
     AND play_count <= 1;
   UPDATE play_track_title_stats
   SET play_count = play_count - 1,
       last_played_at = CASE
         WHEN last_played_at <= OLD.played_at THEN COALESCE((
           SELECT played_at FROM play_events
           WHERE user_id = OLD.user_id
             AND artist = OLD.artist COLLATE NOCASE
             AND title = OLD.title COLLATE NOCASE
           ORDER BY played_at DESC
           LIMIT 1
         ), 0)
         ELSE last_played_at
       END
   WHERE ${nullGuard}user_id = OLD.user_id
     AND title = OLD.title COLLATE NOCASE
     AND artist = OLD.artist COLLATE NOCASE;`;
};

const playTitleIncrement = `INSERT INTO play_track_title_stats (user_id, title, artist, play_count, last_played_at)
   SELECT NEW.user_id, NEW.title, NEW.artist, 1, NEW.played_at
   WHERE NEW.title IS NOT NULL AND NEW.artist IS NOT NULL
   ON CONFLICT (user_id, title, artist) DO UPDATE SET
     play_count = play_track_title_stats.play_count + 1,
     last_played_at = MAX(play_track_title_stats.last_played_at, excluded.last_played_at);`;

const CORE_TRIGGERS: readonly TriggerSpec[] = [
  ["library_rollup_artists_ai", "AFTER INSERT ON library_artists", dirtyInsert("artist", "NEW.id")],
  [
    "library_rollup_artists_au",
    "AFTER UPDATE OF identity_key, mbid, metadata_json ON library_artists",
    dirtyInsert("artist", "NEW.id"),
  ],
  [
    "library_rollup_artists_ad",
    "AFTER DELETE ON library_artists",
    "DELETE FROM library_rollup_dirty WHERE kind = 'artist' AND entity_id = OLD.id;",
  ],
  [
    "library_rollup_albums_ai",
    "AFTER INSERT ON library_albums",
    `${dirtyInsert("album", "NEW.id")} ${dirtyInsert("artist", "NEW.artist_id")}`,
  ],
  [
    "library_rollup_albums_au",
    "AFTER UPDATE OF artist_id, release_date ON library_albums",
    `${dirtyInsert("album", "NEW.id")}
     ${dirtyInsert("artist", "NEW.artist_id")}
     ${dirtySelect("artist", "OLD.artist_id WHERE OLD.artist_id IS NOT NEW.artist_id")}`,
  ],
  [
    "library_rollup_albums_ad",
    "AFTER DELETE ON library_albums",
    `DELETE FROM library_rollup_dirty WHERE kind = 'album' AND entity_id = OLD.id;
     ${dirtyInsert("artist", "OLD.artist_id")}`,
  ],
  [
    "library_rollup_tracks_bd",
    "BEFORE DELETE ON library_tracks",
    dirtySelect("album", "album_id FROM library_album_tracks WHERE track_id = OLD.id"),
  ],
  [
    "library_rollup_album_tracks_ai",
    "AFTER INSERT ON library_album_tracks",
    dirtyInsert("album", "NEW.album_id"),
  ],
  [
    "library_rollup_album_tracks_au",
    "AFTER UPDATE OF album_id, track_id ON library_album_tracks",
    `${dirtyInsert("album", "OLD.album_id")} ${dirtyInsert("album", "NEW.album_id")}`,
  ],
  [
    "library_rollup_album_tracks_ad",
    "AFTER DELETE ON library_album_tracks",
    dirtyInsert("album", "OLD.album_id"),
  ],
  [
    "library_rollup_media_ai",
    "AFTER INSERT ON library_media_files WHEN NEW.album_id IS NOT NULL",
    dirtyInsert("album", "NEW.album_id"),
  ],
  [
    "library_rollup_media_null_ai",
    "AFTER INSERT ON library_media_files WHEN NEW.album_id IS NULL",
    dirtySelect(
      "album",
      "link.album_id FROM library_album_tracks AS link WHERE link.track_id = NEW.track_id",
    ),
  ],
  [
    "library_rollup_media_au",
    "AFTER UPDATE OF track_id, album_id, source, path, size, duration_ms, available, friend_library_id, created_at ON library_media_files",
    `${dirtySelect("album", "OLD.album_id WHERE OLD.album_id IS NOT NULL")}
     ${dirtySelect("album", "NEW.album_id WHERE NEW.album_id IS NOT NULL")}
     ${dirtySelect("album", "link.album_id FROM library_album_tracks AS link WHERE (OLD.album_id IS NULL AND link.track_id = OLD.track_id) OR (NEW.album_id IS NULL AND link.track_id = NEW.track_id)")}`,
  ],
  [
    "library_rollup_media_ad",
    "AFTER DELETE ON library_media_files WHEN OLD.album_id IS NOT NULL",
    dirtyInsert("album", "OLD.album_id"),
  ],
  [
    "library_rollup_media_null_ad",
    "AFTER DELETE ON library_media_files WHEN OLD.album_id IS NULL",
    dirtySelect(
      "album",
      "link.album_id FROM library_album_tracks AS link WHERE link.track_id = OLD.track_id",
    ),
  ],
  [
    "play_events_track_title_stats_ai",
    "AFTER INSERT ON play_events WHEN NEW.title IS NOT NULL AND NEW.artist IS NOT NULL",
    `INSERT INTO play_track_title_stats (user_id, title, artist, play_count, last_played_at)
     VALUES (NEW.user_id, NEW.title, NEW.artist, 1, NEW.played_at)
     ON CONFLICT (user_id, title, artist) DO UPDATE SET
       play_count = play_track_title_stats.play_count + 1,
       last_played_at = MAX(play_track_title_stats.last_played_at, excluded.last_played_at);`,
  ],
  [
    "play_events_track_title_stats_ad",
    "AFTER DELETE ON play_events WHEN OLD.title IS NOT NULL AND OLD.artist IS NOT NULL",
    playTitleDecrement(false),
  ],
  [
    "play_events_track_title_stats_au",
    "AFTER UPDATE OF user_id, title, artist, played_at ON play_events",
    `${playTitleDecrement(true)} ${playTitleIncrement}`,
  ],
  ...eventTriggerSpecs(
    "library_rollup_mgmt",
    "library_management",
    (row) =>
      `INSERT INTO library_rollup_dirty (kind, entity_id)
       SELECT ${row}.entity_kind, ${row}.entity_id WHERE ${row}.entity_kind IN ('artist', 'album')
       ON CONFLICT (kind, entity_id) DO NOTHING;`,
  ),
];

const genreDirtyBody = (row: "OLD" | "NEW") =>
  `INSERT INTO library_rollup_dirty (kind, entity_id)
   SELECT CASE ${row}.entity_kind WHEN 'artists' THEN 'artist' ELSE 'album' END, ${row}.entity_id
   WHERE ${row}.entity_kind IN ('artists', 'albums')
   ON CONFLICT (kind, entity_id) DO NOTHING;`;

const GENRE_TRIGGERS: readonly TriggerSpec[] = [
  [
    "library_rollup_genres_ai",
    "AFTER INSERT ON library_entity_genres WHEN NEW.entity_kind IN ('artists', 'albums')",
    genreDirtyBody("NEW"),
  ],
  [
    "library_rollup_genres_au",
    "AFTER UPDATE ON library_entity_genres WHEN OLD.entity_kind IN ('artists', 'albums') OR NEW.entity_kind IN ('artists', 'albums')",
    `${genreDirtyBody("OLD")} ${genreDirtyBody("NEW")}`,
  ],
  [
    "library_rollup_genres_ad",
    "AFTER DELETE ON library_entity_genres WHEN OLD.entity_kind IN ('artists', 'albums')",
    genreDirtyBody("OLD"),
  ],
];

const execTriggers = (db: Database.Database, specs: readonly TriggerSpec[]) => {
  db.exec(specs.map((spec) => `${createTriggerSql(spec)};`).join("\n"));
};

export function dropGenreRollupTriggers(db: Database.Database) {
  db.exec(GENRE_TRIGGERS.map(([name]) => `DROP TRIGGER IF EXISTS ${name};`).join(" "));
}

export function attachGenreRollupTriggers(db: Database.Database) {
  if (!hasTable(db, "library_entity_genres") || !hasTable(db, "library_rollup_dirty")) return;
  dropGenreRollupTriggers(db);
  execTriggers(db, GENRE_TRIGGERS);
}

function recreateRollupTriggers(db: Database.Database) {
  const existing = db
    .prepare<[], { name: string }>(
      `SELECT name FROM sqlite_master
       WHERE type = 'trigger'
         AND (name GLOB 'library_rollup_*'
           OR name GLOB 'play_events_track_title_stats_*'
           OR name GLOB 'library_revision_play_events_*')`,
    )
    .all();
  if (existing.length) {
    db.exec(existing.map(({ name }) => `DROP TRIGGER IF EXISTS "${name}";`).join("\n"));
  }
  execTriggers(db, CORE_TRIGGERS);
  attachGenreRollupTriggers(db);
}

const genreSubquery = (
  hasGenres: boolean,
  kind: "artists" | "albums",
  idExpr: string,
  source: "catalog" | "file",
) =>
  hasGenres
    ? `(SELECT group_concat(name, char(31) ORDER BY rank, name) FROM library_entity_genres
        WHERE entity_kind = '${kind}' AND entity_id = ${idExpr} AND source = '${source}')`
    : "NULL";

const ALBUM_STAT_COLUMNS = `
  album_id, artist_id, release_date, managed,
  track_count, available_track_count, available, has_missing,
  duration_sec, size_on_disk, sources,
  latest_media_created_at, latest_available_media_created_at,
  catalog_genres, file_genres
`;

function selectAlbumStatsSql(hasGenres: boolean, filterSql: string) {
  return `
    WITH target AS (
      SELECT album.id, album.artist_id, album.release_date,
        EXISTS (
          SELECT 1 FROM library_management AS m
          WHERE m.entity_kind = 'album' AND m.entity_id = album.id
        ) AS managed
      FROM library_albums AS album ${filterSql}
    ),
    link_media AS (
      SELECT t.id AS album_id, link.track_id, media.source, media.size, media.duration_ms,
        media.available, media.created_at,
        ROW_NUMBER() OVER (
          PARTITION BY t.id, link.track_id
          ORDER BY COALESCE(media.available, 0) DESC, (media.album_id IS NULL) ASC,
            CASE WHEN media.source = 'friend' THEN 2 WHEN t.managed = 1 AND media.source = 'aurral' THEN 0 ELSE 1 END ASC,
            COALESCE(media.path, '') ASC
        ) AS rn
      FROM target AS t
      LEFT JOIN library_album_tracks AS link ON link.album_id = t.id
      LEFT JOIN library_media_files AS media
        ON media.track_id = link.track_id AND (media.album_id = link.album_id OR media.album_id IS NULL)
    ),
    agg AS (
      SELECT album_id,
        COUNT(DISTINCT track_id) AS track_count,
        COUNT(DISTINCT CASE WHEN available = 1 THEN track_id END) AS available_track_count,
        COALESCE(SUM(CASE WHEN rn = 1 AND available = 1 AND duration_ms > 0
          THEN CAST(ROUND(duration_ms / 1000.0) AS INTEGER) ELSE 0 END), 0) AS duration_sec,
        COALESCE(SUM(CASE WHEN available = 1 AND source != 'friend' THEN size ELSE 0 END), 0) AS size_on_disk,
        GROUP_CONCAT(DISTINCT source ORDER BY source) AS sources,
        COALESCE(MAX(created_at), 0) AS latest_media_created_at,
        COALESCE(MAX(CASE WHEN available = 1 THEN created_at END), 0) AS latest_available_media_created_at
      FROM link_media GROUP BY album_id
    )
    SELECT t.id AS album_id, t.artist_id, t.release_date, t.managed,
      COALESCE(a.track_count, 0) AS track_count,
      COALESCE(a.available_track_count, 0) AS available_track_count,
      CASE WHEN COALESCE(a.available_track_count, 0) > 0 THEN 1 ELSE 0 END AS available,
      CASE WHEN COALESCE(a.track_count, 0) > COALESCE(a.available_track_count, 0) THEN 1 ELSE 0 END AS has_missing,
      COALESCE(a.duration_sec, 0) AS duration_sec,
      COALESCE(a.size_on_disk, 0) AS size_on_disk,
      a.sources,
      COALESCE(a.latest_media_created_at, 0) AS latest_media_created_at,
      COALESCE(a.latest_available_media_created_at, 0) AS latest_available_media_created_at,
      ${genreSubquery(hasGenres, "albums", "t.id", "catalog")} AS catalog_genres,
      ${genreSubquery(hasGenres, "albums", "t.id", "file")} AS file_genres
    FROM target AS t
    LEFT JOIN agg AS a ON a.album_id = t.id`;
}

const upsertAlbumStatsSql = (hasGenres: boolean, filterSql: string) =>
  `INSERT OR REPLACE INTO library_album_stats (${ALBUM_STAT_COLUMNS})
   ${selectAlbumStatsSql(hasGenres, filterSql)}`;

const ARTIST_CANONICAL_KEY_SQL = `CASE
  WHEN NULLIF(trim(t.mbid), '') IS NOT NULL THEN 'id:' || lower(trim(t.mbid))
  WHEN json_valid(t.metadata_json) AND NULLIF(trim(CAST(json_extract(t.metadata_json, '$.foreignArtistId') AS TEXT)), '') IS NOT NULL
    THEN 'id:' || lower(trim(CAST(json_extract(t.metadata_json, '$.foreignArtistId') AS TEXT)))
  WHEN json_valid(t.metadata_json) AND NULLIF(trim(CAST(json_extract(t.metadata_json, '$.id') AS TEXT)), '') IS NOT NULL
    THEN 'provider:' || lower(COALESCE(NULLIF(trim(CAST(json_extract(t.metadata_json, '$.librarySource') AS TEXT)), ''), 'unknown'))
      || ':' || lower(trim(CAST(json_extract(t.metadata_json, '$.id') AS TEXT)))
  ELSE 'identity:' || lower(trim(t.identity_key))
END`;

const ARTIST_STAT_COLUMNS = `
  artist_id, album_count, tracked_album_count, available_album_count,
  track_count, visible_track_count, available_track_count,
  size_on_disk, visible_size_on_disk, all_size_on_disk,
  sources, visible_sources, available_sources, friend_library_ids,
  available, library_visible,
  has_unconditional_missing_album, min_managed_missing_release_day,
  latest_media_created_at, latest_available_media_created_at, latest_release_date,
  catalog_genres, file_genres, canonical_key
`;

function selectArtistStatsSql(hasGenres: boolean, filterSql: string) {
  return `
    WITH target AS (
      SELECT artist.id, artist.identity_key, artist.mbid, artist.metadata_json
      FROM library_artists AS artist ${filterSql}
    ),
    album_agg AS (
      SELECT t.id AS artist_id,
        COUNT(a.album_id) AS album_count,
        COALESCE(SUM(CASE WHEN a.track_count > 0 THEN 1 ELSE 0 END), 0) AS tracked_album_count,
        COALESCE(SUM(a.available), 0) AS available_album_count,
        COALESCE(MAX(CASE WHEN a.available = 1 AND a.has_missing = 1
          AND NOT (a.managed = 1 AND substr(trim(coalesce(a.release_date, '')), 1, 10) GLOB '[0-9][0-9][0-9][0-9]*')
          THEN 1 ELSE 0 END), 0) AS has_unconditional_missing_album,
        MIN(CASE WHEN a.available = 1 AND a.has_missing = 1 AND a.managed = 1
          AND substr(trim(coalesce(a.release_date, '')), 1, 10) GLOB '[0-9][0-9][0-9][0-9]*'
          THEN substr(trim(a.release_date), 1, 10) END) AS min_managed_missing_release_day,
        COALESCE(MAX(a.latest_media_created_at), 0) AS latest_media_created_at,
        COALESCE(MAX(a.latest_available_media_created_at), 0) AS latest_available_media_created_at,
        MAX(CASE WHEN a.release_date GLOB '[0-9][0-9][0-9][0-9]*' THEN a.release_date END) AS latest_release_date
      FROM target AS t LEFT JOIN library_album_stats AS a ON a.artist_id = t.id GROUP BY t.id
    ),
    media_agg AS (
      SELECT t.id AS artist_id,
        COUNT(DISTINCT link.track_id) AS track_count,
        COUNT(DISTINCT CASE WHEN a.available = 1 THEN link.track_id END) AS visible_track_count,
        COUNT(DISTINCT CASE WHEN m.available = 1 THEN link.track_id END) AS available_track_count,
        COALESCE(SUM(CASE WHEN m.available = 1 AND m.source != 'friend' THEN m.size ELSE 0 END), 0) AS size_on_disk,
        COALESCE(SUM(CASE WHEN a.available = 1 AND m.source != 'friend' THEN m.size ELSE 0 END), 0) AS visible_size_on_disk,
        COALESCE(SUM(CASE WHEN m.source != 'friend' THEN m.size ELSE 0 END), 0) AS all_size_on_disk,
        GROUP_CONCAT(DISTINCT m.source ORDER BY m.source) AS sources,
        GROUP_CONCAT(DISTINCT CASE WHEN a.available = 1 THEN m.source END ORDER BY m.source) AS visible_sources,
        GROUP_CONCAT(DISTINCT CASE WHEN m.available = 1 THEN m.source END ORDER BY m.source) AS available_sources,
        GROUP_CONCAT(DISTINCT CASE WHEN m.available = 1 THEN m.friend_library_id END ORDER BY m.friend_library_id) AS friend_library_ids
      FROM target AS t
      LEFT JOIN library_album_stats AS a ON a.artist_id = t.id
      LEFT JOIN library_album_tracks AS link ON link.album_id = a.album_id
      LEFT JOIN library_media_files AS m
        ON m.track_id = link.track_id AND (m.album_id = link.album_id OR m.album_id IS NULL)
      GROUP BY t.id
    )
    SELECT t.id AS artist_id,
      COALESCE(aa.album_count, 0) AS album_count,
      COALESCE(aa.tracked_album_count, 0) AS tracked_album_count,
      COALESCE(aa.available_album_count, 0) AS available_album_count,
      COALESCE(ma.track_count, 0) AS track_count,
      COALESCE(ma.visible_track_count, 0) AS visible_track_count,
      COALESCE(ma.available_track_count, 0) AS available_track_count,
      COALESCE(ma.size_on_disk, 0) AS size_on_disk,
      COALESCE(ma.visible_size_on_disk, 0) AS visible_size_on_disk,
      COALESCE(ma.all_size_on_disk, 0) AS all_size_on_disk,
      ma.sources, ma.visible_sources, ma.available_sources, ma.friend_library_ids,
      CASE WHEN COALESCE(aa.available_album_count, 0) > 0 THEN 1 ELSE 0 END AS available,
      CASE WHEN COALESCE(aa.available_album_count, 0) > 0 OR EXISTS (
        SELECT 1 FROM library_management AS mgmt
        WHERE mgmt.entity_kind = 'artist' AND mgmt.entity_id = t.id AND mgmt.monitor_rules IS NOT NULL
      ) THEN 1 ELSE 0 END AS library_visible,
      COALESCE(aa.has_unconditional_missing_album, 0) AS has_unconditional_missing_album,
      aa.min_managed_missing_release_day,
      COALESCE(aa.latest_media_created_at, 0) AS latest_media_created_at,
      COALESCE(aa.latest_available_media_created_at, 0) AS latest_available_media_created_at,
      aa.latest_release_date,
      ${genreSubquery(hasGenres, "artists", "t.id", "catalog")} AS catalog_genres,
      ${genreSubquery(hasGenres, "artists", "t.id", "file")} AS file_genres,
      ${ARTIST_CANONICAL_KEY_SQL} AS canonical_key
    FROM target AS t
    LEFT JOIN album_agg AS aa ON aa.artist_id = t.id
    LEFT JOIN media_agg AS ma ON ma.artist_id = t.id`;
}

const upsertArtistStatsSql = (hasGenres: boolean, filterSql: string) =>
  `INSERT OR REPLACE INTO library_artist_stats (${ARTIST_STAT_COLUMNS})
   ${selectArtistStatsSql(hasGenres, filterSql)}`;

function makeDbStmtCache<P extends unknown[] = unknown[], R = unknown>() {
  const byDb = new WeakMap<Database.Database, Map<string, Database.Statement<P, R>>>();
  return (db: Database.Database, sql: string) => {
    let cache = byDb.get(db);
    if (!cache) {
      cache = new Map();
      byDb.set(db, cache);
    }
    let stmt = cache.get(sql);
    if (!stmt) {
      stmt = db.prepare<P, R>(sql);
      cache.set(sql, stmt);
    }
    return stmt;
  };
}

const runStmt = makeDbStmtCache<unknown[], unknown>();
const foundStmt = makeDbStmtCache<[], { found: number }>();
const dirtyRowsStmt = makeDbStmtCache<[], { kind: string; entity_id: number }>();
const idRowsStmt = makeDbStmtCache<[string], { id: number }>();

type RollupState = {
  hasRollupTable?: boolean;
  hasGenreTable?: boolean;
  hasRevisionTable?: boolean;
  revStmt?: Database.Statement<[], { revision: number }>;
  statusStmt?: Database.Statement<[], { revision: number | null; dirty: number }>;
  syncedRevision: number;
};

const dbStates = new WeakMap<Database.Database, RollupState>();
const getState = (db: Database.Database) => {
  let state = dbStates.get(db);
  if (!state) {
    state = { syncedRevision: -1 };
    dbStates.set(db, state);
  }
  return state;
};

export function getSyncedRollupRevision(db: Database.Database) {
  return getState(db).syncedRevision;
}

const readRevision = (db: Database.Database, state: RollupState) => {
  if (state.hasRevisionTable === undefined) {
    state.hasRevisionTable = hasTable(db, "library_revision");
  }
  if (!state.hasRevisionTable) return -1;
  state.revStmt ??= db.prepare<[], { revision: number }>(
    "SELECT revision FROM library_revision WHERE id = 1",
  );
  return state.revStmt.get()?.revision ?? 0;
};

const readRollupStatus = (db: Database.Database, state: RollupState) => {
  if (state.hasRevisionTable === undefined) {
    state.hasRevisionTable = hasTable(db, "library_revision");
  }
  if (state.hasRevisionTable) {
    state.statusStmt ??= db.prepare<[], { revision: number | null; dirty: number }>(
      `SELECT
         (SELECT revision FROM library_revision WHERE id = 1) AS revision,
         EXISTS (SELECT 1 FROM library_rollup_dirty LIMIT 1) AS dirty`,
    );
    const row = state.statusStmt.get();
    return { revision: row?.revision ?? 0, dirty: Boolean(row?.dirty) };
  }
  const dirty = Boolean(
    foundStmt(db, "SELECT 1 AS found FROM library_rollup_dirty LIMIT 1").get()?.found,
  );
  return { revision: -1, dirty };
};

const isSqliteBusy = (error: unknown) => {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  return code.startsWith("SQLITE_BUSY");
};

const readBusyTimeout = (db: Database.Database) => {
  const raw = db.pragma("busy_timeout", { simple: true });
  return typeof raw === "number" && Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : 5000;
};

const runImmediate = <T>(db: Database.Database, fn: () => T): T =>
  db.inTransaction ? fn() : db.transaction(fn).immediate();

const runReadSnapshot = <T>(db: Database.Database, fn: () => T): T =>
  db.inTransaction ? fn() : db.transaction(fn).deferred();

export function rebuildPlayTrackTitleStats(db: Database.Database) {
  if (!hasTable(db, "play_track_title_stats") || !hasTable(db, "play_events")) return;
  runImmediate(db, () => {
    db.exec(`
      DELETE FROM play_track_title_stats;
      INSERT INTO play_track_title_stats (user_id, title, artist, play_count, last_played_at)
      SELECT user_id, title, artist, COUNT(*), MAX(played_at) FROM play_events
      WHERE title IS NOT NULL AND artist IS NOT NULL
      GROUP BY user_id, title COLLATE NOCASE, artist COLLATE NOCASE;
    `);
  });
}

export function rebuildLibraryRollups(db: Database.Database) {
  const state = getState(db);
  if (!(state.hasRollupTable ??= hasTable(db, "library_album_stats"))) return;
  const wasInTx = db.inTransaction;
  const committedRevision = runImmediate(db, () => {
    const hasGenres = hasTable(db, "library_entity_genres");
    state.hasGenreTable = hasGenres;
    db.exec(`
      DELETE FROM library_album_stats;
      DELETE FROM library_artist_stats;
      DELETE FROM library_rollup_dirty;
    `);
    db.exec(upsertAlbumStatsSql(hasGenres, ""));
    db.exec(upsertArtistStatsSql(hasGenres, ""));
    return wasInTx ? -1 : readRevision(db, state);
  });
  if (!wasInTx && committedRevision >= 0) state.syncedRevision = committedRevision;
}

function flushDirtyRollups(db: Database.Database, state: RollupState) {
  const rows = dirtyRowsStmt(db, "SELECT kind, entity_id FROM library_rollup_dirty").all();
  if (!rows.length) return;
  const albums = new Set<number>();
  const artists = new Set<number>();
  for (const row of rows) {
    if (row.kind === "album") albums.add(row.entity_id);
    else if (row.kind === "artist") artists.add(row.entity_id);
  }
  const albumList = [...albums];
  if (albumList.length) {
    for (const row of idRowsStmt(
      db,
      "SELECT DISTINCT artist_id AS id FROM library_albums WHERE id IN (SELECT value FROM json_each(?))",
    ).all(JSON.stringify(albumList))) {
      artists.add(row.id);
    }
  }
  const hasGenres = (state.hasGenreTable ??= hasTable(db, "library_entity_genres"));
  if (albumList.length) {
    runStmt(
      db,
      upsertAlbumStatsSql(hasGenres, "WHERE album.id IN (SELECT value FROM json_each(?))"),
    ).run(JSON.stringify(albumList));
  }
  const artistList = [...artists];
  if (artistList.length) {
    runStmt(
      db,
      upsertArtistStatsSql(hasGenres, "WHERE artist.id IN (SELECT value FROM json_each(?))"),
    ).run(JSON.stringify(artistList));
  }
  runStmt(db, "DELETE FROM library_rollup_dirty").run();
}

export function syncLibraryRollups(db: Database.Database): number {
  const state = getState(db);
  if (!(state.hasRollupTable ??= hasTable(db, "library_rollup_dirty"))) return -1;
  if (!db.inTransaction) {
    const { revision, dirty } = readRollupStatus(db, state);
    if (!dirty) {
      if (revision >= 0) state.syncedRevision = revision;
      return revision;
    }
  }
  const wasInTx = db.inTransaction;
  const committedRevision = runImmediate(db, () => {
    flushDirtyRollups(db, state);
    return wasInTx ? -1 : readRevision(db, state);
  });
  if (!wasInTx && committedRevision >= 0) state.syncedRevision = committedRevision;
  return committedRevision;
}

function trySyncLibraryRollups(db: Database.Database, state: RollupState): number {
  const previousTimeout = readBusyTimeout(db);
  const wasInTx = db.inTransaction;
  let committedRevision = -1;
  try {
    db.pragma("busy_timeout = 0");
    committedRevision = runImmediate(db, () => {
      flushDirtyRollups(db, state);
      return wasInTx ? -1 : readRevision(db, state);
    });
  } catch (error) {
    if (isSqliteBusy(error)) return ROLLUPS_BUSY;
    throw error;
  } finally {
    db.pragma(`busy_timeout = ${previousTimeout}`);
  }
  if (!wasInTx && committedRevision >= 0) state.syncedRevision = committedRevision;
  return committedRevision;
}

export function ensureLibraryRollups(db: Database.Database): number {
  const state = getState(db);
  if (!(state.hasRollupTable ??= hasTable(db, "library_rollup_dirty"))) return -1;
  const { revision, dirty } = readRollupStatus(db, state);
  if (!dirty) {
    if (!db.inTransaction && revision >= 0) state.syncedRevision = revision;
    return revision;
  }
  return trySyncLibraryRollups(db, state);
}

const STARTUP_DRIFT_CHECKS: readonly [reason: string, actualSql: string, expectedSql: string][] = [
  [
    "artist_count_mismatch",
    "SELECT COUNT(*) FROM library_artist_stats",
    "SELECT COUNT(*) FROM library_artists",
  ],
  [
    "album_count_mismatch",
    "SELECT COUNT(*) FROM library_album_stats",
    "SELECT COUNT(*) FROM library_albums",
  ],
  [
    "album_track_count_mismatch",
    "SELECT COALESCE(SUM(track_count), 0) FROM library_album_stats",
    "SELECT COUNT(*) FROM (SELECT DISTINCT album_id, track_id FROM library_album_tracks)",
  ],
  [
    "album_managed_mismatch",
    "SELECT COALESCE(SUM(managed), 0) FROM library_album_stats",
    "SELECT COUNT(*) FROM library_management AS m JOIN library_albums AS a ON a.id = m.entity_id WHERE m.entity_kind = 'album'",
  ],
  [
    "artist_album_count_mismatch",
    "SELECT COALESCE(SUM(album_count), 0) FROM library_artist_stats",
    "SELECT COUNT(*) FROM library_albums",
  ],
  [
    "artist_tracked_album_count_mismatch",
    "SELECT COALESCE(SUM(tracked_album_count), 0) FROM library_artist_stats",
    "SELECT COUNT(*) FROM library_album_stats WHERE track_count > 0",
  ],
  [
    "artist_available_album_mismatch",
    "SELECT COALESCE(SUM(available_album_count), 0) FROM library_artist_stats",
    "SELECT COALESCE(SUM(available), 0) FROM library_album_stats",
  ],
  [
    "artist_disk_size_mismatch",
    "SELECT COALESCE(SUM(size_on_disk), 0) FROM library_artist_stats",
    "SELECT COALESCE(SUM(size_on_disk), 0) FROM library_album_stats",
  ],
  [
    "play_count_mismatch",
    "SELECT COALESCE(SUM(play_count), 0) FROM play_track_title_stats",
    "SELECT COUNT(*) FROM play_events WHERE title IS NOT NULL AND artist IS NOT NULL",
  ],
  [
    "play_timestamp_mismatch",
    "SELECT COALESCE(MAX(last_played_at), 0) FROM play_track_title_stats",
    "SELECT COALESCE(MAX(played_at), 0) FROM play_events WHERE title IS NOT NULL AND artist IS NOT NULL",
  ],
];

function detectTriggerDrift(db: Database.Database, hasGenres: boolean): string | null {
  const expected = hasGenres ? [...CORE_TRIGGERS, ...GENRE_TRIGGERS] : CORE_TRIGGERS;
  const rows = db
    .prepare<[], { name: string; sql: string | null }>(
      `SELECT name, sql FROM sqlite_master
       WHERE type = 'trigger'
         AND (name GLOB 'library_rollup_*' OR name GLOB 'play_events_track_title_stats_*')`,
    )
    .all();
  if (rows.length !== expected.length) return "trigger_mismatch";
  const present = new Map(rows.map((row) => [row.name, row.sql]));
  for (const spec of expected) {
    const actualSql = present.get(spec[0]);
    if (!actualSql || normalizeSql(actualSql) !== normalizeSql(createTriggerSql(spec))) {
      return "trigger_mismatch";
    }
  }
  return null;
}

function hasSymmetricDiff(db: Database.Database, expectedSql: string, actualSql: string) {
  return Boolean(
    db
      .prepare<[], { diff: number }>(
        `WITH expected AS (${expectedSql}), actual AS (${actualSql})
         SELECT 1 AS diff
         WHERE EXISTS (SELECT * FROM expected EXCEPT SELECT * FROM actual)
            OR EXISTS (SELECT * FROM actual EXCEPT SELECT * FROM expected)
         LIMIT 1`,
      )
      .get()?.diff,
  );
}

function detectFullRowDrift(db: Database.Database, hasGenres: boolean): string | null {
  if (
    hasSymmetricDiff(
      db,
      selectAlbumStatsSql(hasGenres, ""),
      `SELECT ${ALBUM_STAT_COLUMNS} FROM library_album_stats`,
    )
  ) {
    return "album_stats_drift";
  }
  if (
    hasSymmetricDiff(
      db,
      selectArtistStatsSql(hasGenres, ""),
      `SELECT ${ARTIST_STAT_COLUMNS} FROM library_artist_stats`,
    )
  ) {
    return "artist_stats_drift";
  }
  if (
    hasTable(db, "play_track_title_stats") &&
    hasTable(db, "play_events") &&
    hasSymmetricDiff(
      db,
      `SELECT user_id, lower(title) AS title, lower(artist) AS artist,
              COUNT(*) AS play_count, MAX(played_at) AS last_played_at
       FROM play_events
       WHERE title IS NOT NULL AND artist IS NOT NULL
       GROUP BY user_id, title COLLATE NOCASE, artist COLLATE NOCASE`,
      `SELECT user_id, lower(title) AS title, lower(artist) AS artist,
              play_count, last_played_at
       FROM play_track_title_stats`,
    )
  ) {
    return "play_title_stats_drift";
  }
  return null;
}

function detectCheapDrift(db: Database.Database): string | null {
  for (const [reason, actualSql, expectedSql] of STARTUP_DRIFT_CHECKS) {
    const mismatch = db
      .prepare<[], { diff: number }>(`SELECT ((${actualSql}) != (${expectedSql})) AS diff`)
      .get()?.diff;
    if (mismatch) return reason;
  }
  return null;
}

export function checkLibraryRollupsDrift(
  db: Database.Database,
  { full = false }: { full?: boolean } = {},
): string | null {
  if (!hasTable(db, "library_album_stats") || !hasTable(db, "library_rollup_dirty")) return null;
  return runReadSnapshot(db, () => {
    const hasGenres = hasTable(db, "library_entity_genres");
    const triggerReason = detectTriggerDrift(db, hasGenres);
    if (triggerReason) return triggerReason;
    if (foundStmt(db, "SELECT 1 AS found FROM library_rollup_dirty LIMIT 1").get()?.found) {
      return null;
    }
    return full ? detectFullRowDrift(db, hasGenres) : detectCheapDrift(db);
  });
}

function applyFullRollupRebuild(db: Database.Database) {
  recreateRollupTriggers(db);
  rebuildPlayTrackTitleStats(db);
  rebuildLibraryRollups(db);
  if (hasTable(db, "settings")) {
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(
      ROLLUP_VERSION_KEY,
      ROLLUP_VERSION,
    );
  }
}

function rebuildAllRollupsAndVersion(db: Database.Database, state: RollupState) {
  const wasInTx = db.inTransaction;
  const committedRevision = runImmediate(db, () => {
    applyFullRollupRebuild(db);
    return wasInTx ? -1 : readRevision(db, state);
  });
  if (!wasInTx && committedRevision >= 0) state.syncedRevision = committedRevision;
}

export function verifyAndRepairLibraryRollups(
  db: Database.Database,
  { full = false }: { full?: boolean } = {},
): { repaired: boolean; reason: string | null } {
  const state = getState(db);
  if (!(state.hasRollupTable ??= hasTable(db, "library_album_stats"))) {
    return { repaired: false, reason: null };
  }
  if (!hasTable(db, "library_rollup_dirty")) return { repaired: false, reason: null };

  if (full) {
    if (trySyncLibraryRollups(db, state) === ROLLUPS_BUSY) {
      return { repaired: false, reason: null };
    }
  } else {
    syncLibraryRollups(db);
  }

  // Compute drift on a read-only WAL snapshot without holding the write lock.
  const reason = checkLibraryRollupsDrift(db, { full });
  if (!reason) return { repaired: false, reason: null };

  const wasInTx = db.inTransaction;
  const { repairedReason, committedRevision } = runImmediate(db, () => {
    flushDirtyRollups(db, state);
    const hasGenres = hasTable(db, "library_entity_genres");
    const confirmed =
      detectTriggerDrift(db, hasGenres) ??
      (full ? detectFullRowDrift(db, hasGenres) : detectCheapDrift(db));
    if (!confirmed) {
      return {
        repairedReason: null as string | null,
        committedRevision: wasInTx ? -1 : readRevision(db, state),
      };
    }
    logger.warn("database", "Library read rollups drifted; rebuilding automatically", {
      reason: confirmed,
      full,
    });
    applyFullRollupRebuild(db);
    return {
      repairedReason: confirmed,
      committedRevision: wasInTx ? -1 : readRevision(db, state),
    };
  });
  if (!wasInTx && committedRevision >= 0) state.syncedRevision = committedRevision;
  return { repaired: repairedReason !== null, reason: repairedReason };
}

export function initializeLibraryRollups(db: Database.Database) {
  const state = getState(db);
  if (!hasTable(db, "library_album_stats") || !hasTable(db, "library_rollup_dirty")) return;
  state.hasRollupTable = true;
  const storedVersion = hasTable(db, "settings")
    ? db
        .prepare<[string], { value: string }>("SELECT value FROM settings WHERE key = ?")
        .get(ROLLUP_VERSION_KEY)?.value
    : ROLLUP_VERSION;
  if (storedVersion !== ROLLUP_VERSION) {
    rebuildAllRollupsAndVersion(db, state);
    return;
  }
  verifyAndRepairLibraryRollups(db, { full: false });
}
