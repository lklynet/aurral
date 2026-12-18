import assert from "node:assert/strict";
import { test, beforeEach, afterAll } from "vite-plus/test";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [isolatedState, { db }, { compactDatabase }, { SYSTEM_TASK_SCHEDULES }] =
  await setupIsolatedBackend(
    "database-compaction",
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/services/databaseCompaction.ts"),
    () => import("../../backend/services/jobs/systemTasks.ts"),
  );

beforeEach(() => {
  resetDatabase(db);
  db.exec("DROP TABLE IF EXISTS compaction_filler");
});
afterAll(() => cleanupIsolatedState(isolatedState));

const freePages = () => Number(db.pragma("freelist_count", { simple: true }));

function leaveFreePages() {
  db.exec("CREATE TABLE compaction_filler (blob BLOB)");
  const insert = db.prepare("INSERT INTO compaction_filler (blob) VALUES (randomblob(?))");
  db.transaction(() => {
    for (let i = 0; i < 64; i++) insert.run(64 * 1024);
  })();
  db.exec("DROP TABLE compaction_filler");
  db.pragma("wal_checkpoint(TRUNCATE)");
}

test("compaction reclaims free pages once enough of the file is unused", () => {
  leaveFreePages();
  assert.ok(freePages() > 0);

  const result = compactDatabase({ minFreeRatio: 0, minFreeBytes: 1 });

  assert.equal(result.vacuumed, true);
  assert.ok(result.sizeAfter < result.sizeBefore);
  assert.equal(freePages(), 0);
});

test("compaction leaves the file alone when little of it is free", () => {
  leaveFreePages();
  const before = freePages();

  const result = compactDatabase({ minFreeRatio: 0, minFreeBytes: Number.MAX_SAFE_INTEGER });

  assert.equal(result.vacuumed, false);
  assert.equal(freePages(), before);
});

test("compaction runs once a day", () => {
  const schedule = SYSTEM_TASK_SCHEDULES.find((task) => task.kind === "database-compaction");
  assert.equal(schedule?.everyMs, 24 * 60 * 60 * 1000);
});
