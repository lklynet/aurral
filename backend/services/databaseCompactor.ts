import Database from "better-sqlite3";
import { parentPort, workerData } from "node:worker_threads";
import * as v from "valibot";

const { path, busyTimeoutMs } = v.parse(
  v.object({ path: v.string(), busyTimeoutMs: v.number() }),
  workerData,
);

// The app's connection keeps temp_store in memory, where VACUUM would hold a full copy of the
// database. This connection lets that copy go to a temporary file instead.
const connection = new Database(path);
try {
  connection.pragma(`busy_timeout = ${busyTimeoutMs}`);
  connection.pragma("temp_store = FILE");
  connection.exec("VACUUM");
  // VACUUM writes the whole database through the WAL. Truncate it so the disk space comes back.
  connection.pragma("wal_checkpoint(TRUNCATE)");
} finally {
  connection.close();
}
parentPort?.postMessage("done");
