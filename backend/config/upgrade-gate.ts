import type Database from "better-sqlite3";

export const SCHEMA_VERSION = 5;

// Aurral 3.0.0 shipped with this many migrations. A database with fewer still
// needs upgrade steps that only 3.0 to 3.5 carry.
const FIRST_SUPPORTED_VERSION = 26;

export function needsOlderAurral(db: Database.Database) {
  if (Number(db.pragma("user_version", { simple: true })) >= FIRST_SUPPORTED_VERSION) return false;
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").get());
}
