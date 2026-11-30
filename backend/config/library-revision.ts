import type Database from "better-sqlite3";

// Library page totals stay cached until a table they count changes. Every
// write to one of these tables, from any process, bumps library_revision, so
// the downloads, the job queue, and settings writing all the time keep them.
const COUNTED_TABLES = [
  "library_artists",
  "library_albums",
  "library_tracks",
  "library_album_tracks",
  "library_album_credits",
  "library_media_files",
  "library_management",
  "library_entity_genres",
  "library_search_documents",
  "play_events",
  "play_album_stats",
];

export function initializeLibraryRevision(db: Database.Database) {
  const exists = db.prepare<[string]>(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
  );
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS library_revision (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        revision INTEGER NOT NULL DEFAULT 0
      );
      INSERT OR IGNORE INTO library_revision (id, revision) VALUES (1, 0);
    `);
    for (const table of COUNTED_TABLES) {
      if (!exists.get(table)) continue;
      for (const event of ["INSERT", "UPDATE", "DELETE"]) {
        db.exec(`
          CREATE TRIGGER IF NOT EXISTS library_revision_${table}_${event.toLowerCase()}
            AFTER ${event} ON ${table} BEGIN
              UPDATE library_revision SET revision = revision + 1 WHERE id = 1;
            END;
        `);
      }
    }
  })();
}
