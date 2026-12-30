import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { asAppError } from "../../lib/errors.ts";
import { resolveAurralDataDir } from "../config/data-dir.ts";
import { db } from "../config/db-sqlite.ts";
import { createBackup, isBackupDue } from "./appBackup.ts";
import { logger } from "./logger.ts";
import { zipStream } from "./zip.ts";

const BACKUPS_DIR = path.join(resolveAurralDataDir(), "backups");
const NIGHTLY = /^nightly-\d{4}-\d{2}-\d{2}\.zip$/;
const KEEP = 3;
// A full disk stops Aurral from saving anything, so a backup never uses the last of it.
const SPARE_BYTES = 1024 ** 3;

async function hasRoom() {
  const { bavail, bsize } = await fs.statfs(BACKUPS_DIR);
  const database =
    Number(db.pragma("page_size", { simple: true })) *
    Number(db.pragma("page_count", { simple: true }));
  // The snapshot and the zip made from it exist at the same time.
  return bavail * bsize >= 2 * database + SPARE_BYTES;
}

async function savedBackups() {
  return (await fs.readdir(BACKUPS_DIR)).filter((name) => NIGHTLY.test(name)).sort();
}

async function save(now: Date) {
  await fs.mkdir(BACKUPS_DIR, { recursive: true });
  const newest = (await savedBackups()).at(-1);
  const savedAt = newest ? (await fs.stat(path.join(BACKUPS_DIR, newest))).mtimeMs : 0;
  if (!isBackupDue(savedAt, now)) return;
  if (!(await hasRoom())) {
    logger.warn("system", "Not enough disk space for a nightly backup", { folder: BACKUPS_DIR });
    return;
  }
  const partial = path.join(BACKUPS_DIR, "nightly.partial");
  const { plan, release } = await createBackup("nightly");
  try {
    await pipeline(zipStream(plan), createWriteStream(partial));
    await fs.rename(partial, path.join(BACKUPS_DIR, `nightly-${now.toLocaleDateString("sv")}.zip`));
  } finally {
    await fs.rm(partial, { force: true });
    await release();
  }
  for (const name of (await savedBackups()).slice(0, -KEEP))
    await fs.rm(path.join(BACKUPS_DIR, name), { force: true });
}

export async function runLocalBackup(now = new Date()) {
  try {
    await save(now);
  } catch (error) {
    logger.warn("system", "Nightly backup failed:", { message: asAppError(error)?.message });
  }
}
