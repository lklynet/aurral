import Database from "better-sqlite3";
import { db } from "../config/db-sqlite.ts";
import { logger } from "./logger.ts";

const MIB = 1024 * 1024;
const MIN_FREE_RATIO = 0.2;
const MIN_FREE_BYTES = 64 * MIB;
const VACUUM_BUSY_TIMEOUT_MS = 60_000;

export interface DatabaseCompactionResult {
  vacuumed: boolean;
  sizeBefore: number;
  sizeAfter: number;
  freeBefore: number;
}

function pageStats(connection: Database.Database) {
  const pageSize = Number(connection.pragma("page_size", { simple: true }));
  const pageCount = Number(connection.pragma("page_count", { simple: true }));
  const freePages = Number(connection.pragma("freelist_count", { simple: true }));
  return { size: pageSize * pageCount, free: pageSize * freePages, pageCount, freePages };
}

export function compactDatabase({
  minFreeRatio = MIN_FREE_RATIO,
  minFreeBytes = MIN_FREE_BYTES,
}: { minFreeRatio?: number; minFreeBytes?: number } = {}): DatabaseCompactionResult {
  db.pragma("optimize");
  const before = pageStats(db);
  const worthIt =
    before.free >= minFreeBytes &&
    before.pageCount > 0 &&
    before.freePages / before.pageCount >= minFreeRatio;
  if (!worthIt) {
    return {
      vacuumed: false,
      sizeBefore: before.size,
      sizeAfter: before.size,
      freeBefore: before.free,
    };
  }

  // The shared connection keeps temp_store in memory, where VACUUM would hold a full copy of
  // the database. A separate connection lets that copy go to a temporary file instead.
  const connection = new Database(db.name);
  try {
    connection.pragma(`busy_timeout = ${VACUUM_BUSY_TIMEOUT_MS}`);
    connection.pragma("temp_store = FILE");
    connection.exec("VACUUM");
    // VACUUM writes the whole database through the WAL. Truncate it so the disk space comes back.
    connection.pragma("wal_checkpoint(TRUNCATE)");
  } finally {
    connection.close();
  }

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
