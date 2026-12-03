import type Database from "better-sqlite3";

const GENRE_INDEX_VERSION = "5";
const entities = ["artists", "albums", "tracks"];

export const genreKeySql = (value: string) =>
  `lower(${["' '", "'-'", "'_'", "char(9)", "char(10)", "char(13)"].reduce(
    (sql, separator) => `replace(${sql}, ${separator}, '')`,
    value,
  )})`;

export const genreNameSql = (key: string) =>
  `(SELECT spelling.name FROM library_entity_genres AS spelling WHERE spelling.genre_key = ${key}
    GROUP BY spelling.name ORDER BY COUNT(*) DESC, spelling.name LIMIT 1)`;

function genreValues(kind: string, id: string, metadata: string, entityFrom = "") {
  const valid = `CASE WHEN json_valid(${metadata}) THEN ${metadata} ELSE '{}' END`;
  const parts = "'[' || replace(json_quote(CAST(genre_value.value AS TEXT)), ';', '\",\"') || ']'";
  const names = [
    "$.genres",
    "$.genre",
    "$.common.genres",
    "$.common.genre",
    "$.tags.genres",
    "$.tags.genre",
  ]
    .map(
      (path) =>
        `SELECT '${kind}' AS kind, ${id} AS id, TRIM(genre_part.value) AS name
     FROM ${entityFrom ? `${entityFrom}, ` : ""}json_each(${valid}, '${path}') AS genre_value,
       json_each(${parts}) AS genre_part`,
    )
    .join(" UNION ");
  return `SELECT kind, id, name, ${genreKeySql("name")} AS genre_key FROM (${names})
    WHERE genre_key <> ''`;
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
      .get()!.count === 9 &&
    db
      .prepare<[], { value: string }>(
        "SELECT value FROM settings WHERE key = 'libraryGenreIndexVersion'",
      )
      .get()?.value === GENRE_INDEX_VERSION;
  if (current()) {
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_library_genres_kind_key_entity ON library_entity_genres (entity_kind, genre_key, entity_id)",
    );
    return;
  }
  db.transaction(() => {
    if (current()) return;
    for (const { name } of db
      .prepare<[], { name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name GLOB 'library_genres_*'",
      )
      .all())
      db.exec(`DROP TRIGGER "${name}"`);
    db.exec(`
      DROP TABLE IF EXISTS library_entity_genres;
      CREATE TABLE library_entity_genres (
        entity_kind TEXT NOT NULL,
        entity_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        genre_key TEXT NOT NULL,
        PRIMARY KEY (entity_kind, entity_id, name)
      ) WITHOUT ROWID;
      CREATE INDEX idx_library_genres_key ON library_entity_genres (genre_key, name);
      CREATE INDEX idx_library_genres_kind_key_entity ON library_entity_genres (entity_kind, genre_key, entity_id);
      DELETE FROM settings WHERE key LIKE 'libraryGenreStats:%';
    `);
    for (const kind of entities) {
      const insert = `INSERT OR IGNORE INTO library_entity_genres (entity_kind, entity_id, name, genre_key)
        ${genreValues(kind, "NEW.id", "NEW.metadata_json")};`;
      db.exec(`
        CREATE TRIGGER library_genres_${kind}_insert
        AFTER INSERT ON library_${kind} BEGIN ${insert} END;
        CREATE TRIGGER library_genres_${kind}_update
        AFTER UPDATE OF metadata_json ON library_${kind}
        WHEN OLD.metadata_json IS NOT NEW.metadata_json BEGIN
          DELETE FROM library_entity_genres WHERE entity_kind = '${kind}' AND entity_id = OLD.id;
          ${insert}
        END;
        CREATE TRIGGER library_genres_${kind}_delete
        AFTER DELETE ON library_${kind} BEGIN
          DELETE FROM library_entity_genres WHERE entity_kind = '${kind}' AND entity_id = OLD.id;
        END;
        INSERT OR IGNORE INTO library_entity_genres (entity_kind, entity_id, name, genre_key)
        ${genreValues(kind, "entity.id", "entity.metadata_json", `library_${kind} AS entity`)};
      `);
    }
    db.prepare(
      "INSERT OR REPLACE INTO settings (key, value) VALUES ('libraryGenreIndexVersion', ?)",
    ).run(GENRE_INDEX_VERSION);
  })();
}
