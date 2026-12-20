import assert from "node:assert/strict";
import { test, beforeEach, afterAll } from "vite-plus/test";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { compactDatabase, hasRoomToVacuum },
  { SYSTEM_TASK_SCHEDULES },
  { setPlaybackActive },
] = await setupIsolatedBackend(
  "database-compaction",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/databaseCompaction.ts"),
  () => import("../../backend/services/jobs/systemTasks.ts"),
  () => import("../../backend/services/playbackActivity.ts"),
);

const MIB = 1024 * 1024;
const roomToVacuum = () => true;
const due = { minFreeRatio: 0, minFreeBytes: 1, roomToVacuum };

beforeEach(() => {
  resetDatabase(db);
  setPlaybackActive(false);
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

test("compaction reclaims free pages once enough of the file is unused", async () => {
  leaveFreePages();
  assert.ok(freePages() > 0);

  const result = await compactDatabase(due);

  assert.equal(result.vacuumed, true);
  assert.ok(result.sizeAfter < result.sizeBefore);
  assert.equal(freePages(), 0);
});

test("compaction leaves the file alone when little of it is free", async () => {
  leaveFreePages();
  const before = freePages();

  const result = await compactDatabase({ ...due, minFreeBytes: Number.MAX_SAFE_INTEGER });

  assert.equal(result.vacuumed, false);
  assert.equal(result.deferred, undefined);
  assert.equal(freePages(), before);
});

test("compaction waits while someone is listening", async () => {
  leaveFreePages();
  const before = freePages();
  setPlaybackActive(true);

  const result = await compactDatabase(due);

  assert.equal(result.deferred, "playback");
  assert.equal(freePages(), before);
});

test("compaction waits while a scan or download is running", async () => {
  leaveFreePages();
  const before = freePages();
  db.prepare(
    `INSERT INTO jobs (queue, kind, payload, state, run_at, max_attempts, created_at)
     VALUES ('library-scan', 'scan', '{}', 'running', 0, 1, 0)`,
  ).run();

  const result = await compactDatabase(due);

  assert.equal(result.deferred, "busy");
  assert.equal(freePages(), before);
});

test("compaction skips when the disk can't hold the copies", async () => {
  leaveFreePages();
  const before = freePages();

  const result = await compactDatabase({ ...due, roomToVacuum: () => false });

  assert.equal(result.deferred, "disk-space");
  assert.equal(freePages(), before);
});

test("VACUUM needs room for two copies, counted once per disk", () => {
  const used = 100 * MIB;
  const disk = (dev: number, availableMib: number) => ({
    dir: "/",
    dev,
    available: availableMib * MIB,
  });
  assert.equal(hasRoomToVacuum(used, disk(1, 400), disk(1, 400)), true);
  assert.equal(hasRoomToVacuum(used, disk(1, 300), disk(1, 300)), false);
  assert.equal(hasRoomToVacuum(used, disk(1, 200), disk(2, 200)), true);
  assert.equal(hasRoomToVacuum(used, disk(1, 200), disk(2, 100)), false);
});

test("compaction runs once a day", () => {
  const schedule = SYSTEM_TASK_SCHEDULES.find((task) => task.kind === "database-compaction");
  assert.equal(schedule?.everyMs, 24 * 60 * 60 * 1000);
});
