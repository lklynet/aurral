import Database from "better-sqlite3";
import path from "path";
import fs from "fs";
import { SCHEMA_VERSION, needsOlderAurral } from "./upgrade-gate.ts";
import { migrate, migrationStatus } from "./migrations.ts";
import { saveBeforeUpgrade } from "./upgradeSnapshot.ts";
import { initializeLibrarySearchIndex } from "./library-search-index.ts";
import { initializeLibraryGenreIndex } from "./library-genre-index.ts";
import { initializeLibraryRevision } from "./library-revision.ts";
import { initializeLibraryRollups } from "./library-rollups.ts";
import { syncDownloadFolderPath } from "../services/downloadFolderConfig.ts";
import { databaseOnlyInLegacyDataDir, ensureDataDir, resolveAurralDbPath } from "./data-dir.ts";
import { asAppError } from "../../lib/errors.ts";
import * as v from "valibot";
import type { LibraryRevisionRow } from "../db/rows.ts";
import { logger } from "../services/logger.ts";

if (databaseOnlyInLegacyDataDir()) {
  console.error(
    "Aurral's database is in /app/backend/data, but Aurral 3 only reads /config. Mount that folder at /config instead, then start Aurral again.",
  );
  process.exit(1);
}

ensureDataDir();

const DB_PATH = resolveAurralDbPath();

if (!fs.existsSync(path.dirname(DB_PATH))) {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
}

const db = new Database(DB_PATH);

const BUSY_TIMEOUT_MS = 5000;

export const isDatabaseBusy = (error: unknown) =>
  String(asAppError(error)?.code ?? "").startsWith("SQLITE_BUSY");

db.pragma("foreign_keys = ON");
db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
db.pragma("synchronous = NORMAL");
db.pragma("cache_size = -8000");
db.pragma("mmap_size = 0");
db.pragma("temp_store = MEMORY");

// Worker processes share this file. A deferred transaction that reads before it writes
// fails with SQLITE_BUSY without waiting when another process writes first.
const createTransaction = db.transaction.bind(db);
db.transaction = (fn) => {
  const tx = createTransaction(fn);
  return Object.assign((...args: Parameters<typeof tx.immediate>) => tx.immediate(...args), {
    default: tx.immediate,
    deferred: tx.deferred,
    immediate: tx.immediate,
    exclusive: tx.exclusive,
  });
};

function prepareDatabase() {
  if (needsOlderAurral(db)) {
    console.error(
      [
        "This version of Aurral can't open this database yet. It was last used by a version from before 3.0.",
        "Start Aurral 3.5 (ghcr.io/lklynet/aurral:3.5) with this data folder, wait a few minutes for it to finish starting up, then start this version again.",
        "Aurral didn't change anything.",
      ].join("\n"),
    );
    process.exit(1);
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      if (db.pragma("journal_mode", { simple: true }) !== "wal") {
        db.pragma("journal_mode = WAL");
      }
      break;
    } catch (error) {
      if (!isDatabaseBusy(error) || attempt === 4) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }

  const { applied, pending, unknown } = migrationStatus(db);
  if (unknown.length)
    logger.warn(
      "database",
      "A newer or preview version of Aurral changed this database. If something doesn't work, go back to that version.",
      { changes: unknown },
    );
  if (applied.length && pending.length) saveBeforeUpgrade(db);

  // One transaction, so a first start that is cut off leaves an empty database, not one that
  // looks older than 3.0.
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    db.prepare(
      "INSERT INTO settings (key, value) VALUES ('schemaVersion', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(String(SCHEMA_VERSION));
    migrate(db);
  })();
  initializeLibraryGenreIndex(db);
  initializeLibrarySearchIndex(db);
  initializeLibraryRevision(db);
  initializeLibraryRollups(db);
}

// The web process prepares the database before it starts any background worker, and a
// worker that wrote here on startup would fail whenever another process held a long write.
if (!process.env.AURRAL_BACKGROUND_WORKER_GROUP) prepareDatabase();

export const dbHelpers = {
  parseJSON: (text: string | null | undefined): unknown => {
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  },

  readJSON<Schema extends v.GenericSchema>(
    schema: Schema,
    text: string | null | undefined,
    source: string,
  ): v.InferOutput<Schema> | null {
    const value: unknown = dbHelpers.parseJSON(text);
    if (value == null) return null;
    const result = v.safeParse(schema, value);
    if (result.success) return result.output;
    logger.warn("database", "Ignored stored data Aurral can't read", {
      source,
      issue: v.summarize(result.issues),
    });
    return null;
  },

  stringifyJSON: (obj: unknown) => {
    if (obj === undefined) return null;
    try {
      return JSON.stringify(obj);
    } catch {
      return null;
    }
  },
};

const downloadFolderStmt = db.prepare<[], { value: string }>(
  "SELECT value FROM settings WHERE key = 'downloadFolderPath'",
);

export function loadDownloadFolderPath() {
  syncDownloadFolderPath(downloadFolderStmt.get()?.value || null);
}

loadDownloadFolderPath();

const databaseRevisionStmt = db.prepare<[], { data_version: number; changes: number }>(
  "SELECT data_version, total_changes() AS changes FROM pragma_data_version",
);

const dataVersionStmt = db.prepare<[], { data_version: number }>(
  "SELECT data_version FROM pragma_data_version",
);

export function getDatabaseDataVersion() {
  return dataVersionStmt.get()?.data_version ?? 0;
}

export function getDatabaseRevision() {
  const row = databaseRevisionStmt.get();
  return `${row?.data_version ?? 0}:${row?.changes ?? 0}`;
}

let libraryRevisionStmt: Database.Statement<[], Pick<LibraryRevisionRow, "revision">> | undefined;
let libraryExportRevisionStmt:
  | Database.Statement<[], Pick<LibraryRevisionRow, "revision">>
  | undefined;

export function getLibraryRevision() {
  libraryRevisionStmt ??= db.prepare<[], Pick<LibraryRevisionRow, "revision">>(
    "SELECT revision FROM library_revision WHERE id = 1",
  );
  return libraryRevisionStmt.get()?.revision ?? 0;
}

export function getLibraryExportRevision() {
  libraryExportRevisionStmt ??= db.prepare<[], Pick<LibraryRevisionRow, "revision">>(
    "SELECT revision FROM library_export_revision WHERE id = 1",
  );
  return libraryExportRevisionStmt.get()?.revision ?? 0;
}

export { db };
