import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import type Database from "better-sqlite3";
import { db } from "../config/db-sqlite.ts";
import { logger } from "./logger.ts";
import { playbackSignal } from "./playbackActivity.ts";
import { resolveRuntimeEntry } from "./runtimeEntry.ts";

const MIB = 1024 * 1024;
const MIN_FREE_RATIO = 0.2;
const MIN_FREE_BYTES = 64 * MIB;
const SPACE_MARGIN_BYTES = 64 * MIB;
const VACUUM_BUSY_TIMEOUT_MS = 60_000;
// Run every table's statistics, not only those this connection has queried.
const OPTIMIZE_ALL_TABLES = 0x10002;

export const refreshQueryStatistics = () => db.pragma(`optimize(${OPTIMIZE_ALL_TABLES})`);

const compactorPath = resolveRuntimeEntry(import.meta.url, "./databaseCompactor.ts");

const busy = db.prepare(`SELECT 1 FROM jobs WHERE state='running'
  AND queue IN ('library-scan','library-files','download-pipeline','audio-analysis') LIMIT 1`);

export type DatabaseCompactionResult = {
  vacuumed: boolean;
  deferred?: "playback" | "busy" | "disk-space";
  sizeBefore: number;
  sizeAfter: number;
  freeBefore: number;
};

type Space = { dir: string; dev: number; available: number };

function pageStats(connection: Database.Database) {
  const pageSize = Number(connection.pragma("page_size", { simple: true }));
  const pageCount = Number(connection.pragma("page_count", { simple: true }));
  const freePages = Number(connection.pragma("freelist_count", { simple: true }));
  return { size: pageSize * pageCount, free: pageSize * freePages, pageCount, freePages };
}

function spaceIn(dir: string): Space {
  const stats = fs.statfsSync(dir);
  return { dir, dev: fs.statSync(dir).dev, available: stats.bavail * stats.bsize };
}

// SQLite looks at SQLITE_TMPDIR before TMPDIR, which os.tmpdir() reads.
const sqliteTempDir = () => process.env.SQLITE_TMPDIR || os.tmpdir();

// VACUUM writes a copy of the live pages to a temporary file, then writes them again through the
// WAL beside the database. Both copies exist at once, on one disk or two.
export function hasRoomToVacuum(
  usedBytes: number,
  database: Space = spaceIn(path.dirname(db.name)),
  temp: Space = spaceIn(sqliteTempDir()),
) {
  const need = usedBytes + SPACE_MARGIN_BYTES;
  if (database.dev === temp.dev) return database.available >= 2 * need;
  return database.available >= need && temp.available >= need;
}

async function vacuumInThread() {
  const worker = new Worker(compactorPath, {
    workerData: { path: db.name, busyTimeoutMs: VACUUM_BUSY_TIMEOUT_MS },
    env: { ...process.env, WATCH_REPORT_DEPENDENCIES: "" },
  });
  const code = await new Promise<number>((resolve, reject) => {
    worker.once("error", reject);
    worker.once("exit", resolve);
  });
  if (code !== 0) throw new Error(`Database compaction exited with code ${code}`);
}

export async function compactDatabase({
  minFreeRatio = MIN_FREE_RATIO,
  minFreeBytes = MIN_FREE_BYTES,
  roomToVacuum = hasRoomToVacuum,
}: {
  minFreeRatio?: number;
  minFreeBytes?: number;
  roomToVacuum?: (usedBytes: number) => boolean;
} = {}): Promise<DatabaseCompactionResult> {
  refreshQueryStatistics();
  const before = pageStats(db);
  const skip = (deferred?: DatabaseCompactionResult["deferred"]) => ({
    vacuumed: false,
    ...(deferred && { deferred }),
    sizeBefore: before.size,
    sizeAfter: before.size,
    freeBefore: before.free,
  });
  const worthIt =
    before.free >= minFreeBytes &&
    before.pageCount > 0 &&
    before.freePages / before.pageCount >= minFreeRatio;
  if (!worthIt) return skip();
  // VACUUM blocks writers until it finishes. Wait for a quiet moment.
  if (playbackSignal().aborted) return skip("playback");
  if (busy.get()) return skip("busy");
  if (!roomToVacuum(before.size - before.free)) {
    logger.warn("database", "Not enough disk space to compact the database", {
      sizeBefore: before.size,
      freeBefore: before.free,
    });
    return skip("disk-space");
  }

  await vacuumInThread();

  const after = pageStats(db);
  logger.info("database", "Compacted the database", {
    sizeBefore: before.size,
    sizeAfter: after.size,
  });
  return {
    vacuumed: true,
    sizeBefore: before.size,
    sizeAfter: after.size,
    freeBefore: before.free,
  };
}
