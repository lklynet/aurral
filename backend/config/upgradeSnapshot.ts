import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { asAppError } from "../../lib/errors.ts";
import { logger } from "../services/logger.ts";
import { resolveAurralDataDir } from "./data-dir.ts";

export const BACKUPS_DIR = path.join(resolveAurralDataDir(), "backups");
// A full disk stops Aurral from saving anything, so a backup never uses the last of it.
export const SPARE_BYTES = 1024 ** 3;
const SNAPSHOT = /^before-upgrade-\d+\.db$/;
const KEEP = 2;

export const databaseBytes = (db: Database.Database) =>
  Number(db.pragma("page_size", { simple: true })) *
  Number(db.pragma("page_count", { simple: true }));

const savedAt = (name: string) => fs.statSync(path.join(BACKUPS_DIR, name)).mtimeMs;

export function saveBeforeUpgrade(db: Database.Database) {
  // Named after the schema it holds, so an upgrade that fails on every restart replaces its own
  // copy instead of pushing out an older one.
  const name = `before-upgrade-${Number(db.pragma("user_version", { simple: true }))}.db`;
  const partial = path.join(BACKUPS_DIR, "before-upgrade.partial");
  try {
    fs.mkdirSync(BACKUPS_DIR, { recursive: true });
    fs.rmSync(partial, { force: true });
    const { bavail, bsize } = fs.statfsSync(BACKUPS_DIR);
    if (bavail * bsize < databaseBytes(db) + SPARE_BYTES) throw new Error("Not enough disk space");
    db.prepare("VACUUM INTO ?").run(partial);
    fs.renameSync(partial, path.join(BACKUPS_DIR, name));
    const snapshots = fs.readdirSync(BACKUPS_DIR).filter((file) => SNAPSHOT.test(file));
    snapshots.sort((a, b) => savedAt(b) - savedAt(a));
    for (const old of snapshots.slice(KEEP)) fs.rmSync(path.join(BACKUPS_DIR, old));
    logger.info("database", `Saved a copy of the database before upgrading it: backups/${name}`);
  } catch (error) {
    try {
      fs.rmSync(partial, { force: true });
    } catch {}
    logger.warn("database", "Upgrading without saving a copy of the database first", {
      message: asAppError(error)?.message,
    });
  }
}
