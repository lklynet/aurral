import assert from "node:assert/strict";
import { createWriteStream, openAsBlob } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import Database from "better-sqlite3";
import { afterAll, test, vi } from "vite-plus/test";
import { cleanupIsolatedState, setupIsolatedBackend } from "./helpers/backendTestHarness.ts";

const [
  state,
  { db },
  { userOps },
  { createSession },
  backup,
  { applyStagedRestore },
  zip,
  { runLocalBackup },
] = await setupIsolatedBackend(
  "app-backup",
  () => import("../backend/config/db-sqlite.ts"),
  () => import("../backend/db/helpers/index.ts"),
  () => import("../backend/config/session-helpers.ts"),
  () => import("../backend/services/appBackup.ts"),
  () => import("../backend/config/stagedRestore.ts"),
  () => import("../backend/services/zip.ts"),
  () => import("../backend/services/localBackup.ts"),
);

const artworkDir = path.join(state.dataDir, "custom-artwork");
const restoreDir = path.join(state.dataDir, "restore");

afterAll(async () => {
  await cleanupIsolatedState(state);
});

async function saveBackup() {
  const { plan, release } = await backup.createBackup();
  const file = path.join(state.baseDir, "backup.zip");
  try {
    await pipeline(zip.zipStream(plan), createWriteStream(file));
  } finally {
    await release();
  }
  return file;
}

async function writeZip(name: string, files: { name: string; path: string }[]) {
  const file = path.join(state.baseDir, name);
  await pipeline(zip.zipStream(await zip.planZip(files)), createWriteStream(file));
  return file;
}

const upload = async (file: string) => (await openAsBlob(file)).stream();

const exists = (file: string) =>
  fs.access(file).then(
    () => true,
    () => false,
  );

test("a restored backup brings back the database and custom artwork without sessions", async () => {
  const admin = userOps.createUser("backup-admin", "hash", "admin");
  assert.ok(admin);
  createSession(admin.id);
  db.prepare("INSERT INTO settings (key, value) VALUES ('backup-test', 'before')").run();
  await fs.mkdir(artworkDir, { recursive: true });
  await fs.writeFile(path.join(artworkDir, "cover.image"), "original artwork");

  const file = await saveBackup();

  db.prepare("UPDATE settings SET value = 'after' WHERE key = 'backup-test'").run();
  await fs.writeFile(path.join(artworkDir, "cover.image"), "changed artwork");
  await fs.mkdir(path.join(state.dataDir, "library-artwork", "album-1"), { recursive: true });

  await backup.stageRestore(await upload(file));
  const previous = applyStagedRestore(state.dataDir, state.dbPath);

  const restored = new Database(state.dbPath, { readonly: true });
  try {
    const value = restored.prepare("SELECT value FROM settings WHERE key = 'backup-test'");
    assert.equal(value.pluck().get(), "before");
    assert.equal(restored.prepare("SELECT username FROM users").pluck().get(), "backup-admin");
    assert.equal(restored.prepare("SELECT COUNT(*) FROM sessions").pluck().get(), 0);
  } finally {
    restored.close();
  }
  assert.equal(await fs.readFile(path.join(artworkDir, "cover.image"), "utf8"), "original artwork");
  assert.ok(previous);
  assert.equal(
    await fs.readFile(path.join(previous, "custom-artwork", "cover.image"), "utf8"),
    "changed artwork",
  );
  assert.ok(await exists(path.join(previous, path.basename(state.dbPath))));
  assert.equal(await exists(path.join(state.dataDir, "library-artwork")), false);
  assert.equal(await exists(restoreDir), false);
});

test("restore extracts only the database and custom artwork", async () => {
  const database = path.join(state.baseDir, "snapshot.db");
  await db.backup(database);
  const payload = path.join(state.baseDir, "payload");
  await fs.writeFile(payload, "payload");
  const file = await writeZip("crafted.zip", [
    { name: "aurral.db", path: database },
    { name: "custom-artwork/kept.image", path: payload },
    { name: "custom-artwork/../escape", path: payload },
    { name: "../escape", path: payload },
    { name: "image-proxy/cached.jpg", path: payload },
  ]);

  await backup.stageRestore(await upload(file));

  assert.deepEqual(await fs.readdir(path.join(restoreDir, "custom-artwork")), ["kept.image"]);
  assert.deepEqual((await fs.readdir(restoreDir)).sort(), ["aurral.db", "custom-artwork"]);
  assert.equal(await exists(path.join(state.dataDir, "escape")), false);
  assert.equal(await exists(path.join(state.baseDir, "escape")), false);
  await fs.rm(restoreDir, { recursive: true });
});

test("restore rejects files that are not Aurral backups and stages nothing", async () => {
  const text = path.join(state.baseDir, "notes.txt");
  await fs.writeFile(text, "not a backup");
  const textAsDatabase = await writeZip("text-database.zip", [{ name: "aurral.db", path: text }]);
  const withoutDatabase = await writeZip("no-database.zip", [
    { name: "custom-artwork/cover.image", path: text },
  ]);
  const otherApp = path.join(state.baseDir, "other-app.db");
  const other = new Database(otherApp);
  other.exec("CREATE TABLE settings (name TEXT); CREATE TABLE users (id INTEGER)");
  other.close();
  const otherAppDatabase = await writeZip("other-app.zip", [{ name: "aurral.db", path: otherApp }]);

  await assert.rejects(backup.stageRestore(await upload(text)), backup.BackupError);
  for (const file of [textAsDatabase, withoutDatabase, otherAppDatabase]) {
    await assert.rejects(backup.stageRestore(await upload(file)), {
      message: "This file is not an Aurral backup.",
    });
  }
  assert.equal(await exists(restoreDir), false);
});

test("boot ignores a restore that never finished staging", async () => {
  await fs.mkdir(path.join(restoreDir, "custom-artwork"), { recursive: true });
  await fs.writeFile(path.join(restoreDir, "aurral.db.partial"), "partial");
  const live = await fs.readFile(state.dbPath);

  assert.equal(applyStagedRestore(state.dataDir, state.dbPath), null);

  assert.equal(await exists(restoreDir), false);
  assert.deepEqual(await fs.readFile(state.dbPath), live);
});

test("staged restore preserves a symlinked database and backs up WAL/SHM from its target", async () => {
  const linkDataDir = path.join(state.baseDir, "symlink-data");
  const realDbDir = path.join(state.baseDir, "real-db-volume");
  await fs.mkdir(path.join(linkDataDir, "restore"), { recursive: true });
  await fs.mkdir(realDbDir, { recursive: true });

  const realDbPath = path.join(realDbDir, "aurral.db");
  const symlinkDbPath = path.join(linkDataDir, "aurral.db");
  await fs.writeFile(realDbPath, "old-db");
  await fs.writeFile(`${realDbPath}-wal`, "old-wal");
  await fs.writeFile(`${realDbPath}-shm`, "old-shm");
  await fs.symlink(realDbPath, symlinkDbPath);
  await fs.writeFile(path.join(linkDataDir, "restore", "aurral.db"), "new-db");

  const previous = applyStagedRestore(linkDataDir, symlinkDbPath);

  assert.ok(previous);
  assert.equal((await fs.lstat(symlinkDbPath)).isSymbolicLink(), true);
  assert.equal(await fs.readlink(symlinkDbPath), realDbPath);
  assert.equal(await fs.readFile(realDbPath, "utf8"), "new-db");
  assert.equal(await exists(`${realDbPath}-wal`), false);
  assert.equal(await exists(`${realDbPath}-shm`), false);
  assert.equal(await fs.readFile(path.join(previous, "aurral.db"), "utf8"), "old-db");
  assert.equal(await fs.readFile(path.join(previous, "aurral.db-wal"), "utf8"), "old-wal");
  assert.equal(await fs.readFile(path.join(previous, "aurral.db-shm"), "utf8"), "old-shm");
});

test("a nightly backup can be restored, and only the last three nights stay", async () => {
  const folder = path.join(state.dataDir, "backups");
  const night = (day: number, hour = 3) => new Date(2026, 5, day, hour);
  const run = async (now: Date) => {
    const before = await fs.readdir(folder).catch((): string[] => []);
    await runLocalBackup(now);
    for (const name of await fs.readdir(folder))
      if (!before.includes(name)) await fs.utimes(path.join(folder, name), now, now);
    return (await fs.readdir(folder)).sort();
  };

  assert.deepEqual(await run(night(9, 15)), ["nightly-2026-06-09.zip"]);
  assert.deepEqual(await run(night(9, 16)), ["nightly-2026-06-09.zip"]);
  await fs.writeFile(path.join(folder, "aurral-backup-2026-01-01.zip"), "my own copy");
  for (const day of [11, 12]) await run(night(day));
  assert.deepEqual(await run(night(13)), [
    "aurral-backup-2026-01-01.zip",
    "nightly-2026-06-11.zip",
    "nightly-2026-06-12.zip",
    "nightly-2026-06-13.zip",
  ]);
  assert.deepEqual(
    (await fs.readdir(state.dataDir)).filter((name) => name.includes("snapshot")),
    [],
  );

  await backup.stageRestore(await upload(path.join(folder, "nightly-2026-06-13.zip")));
  assert.ok(await exists(path.join(restoreDir, "aurral.db")));
  await fs.rm(restoreDir, { recursive: true });
});

test("a nightly backup is skipped when it could fill the disk", async () => {
  const folder = path.join(state.dataDir, "backups");
  await fs.rm(folder, { recursive: true, force: true });
  const stats = await fs.statfs(state.dataDir);
  const MB = 1024 ** 2;
  const artwork = path.join(artworkDir, "large.image");
  await fs.mkdir(artworkDir, { recursive: true });
  await fs.writeFile(artwork, Buffer.alloc(4 * MB));
  const database = Number(db.pragma("page_count", { simple: true })) * 4096;
  const statfs = vi.spyOn(fs, "statfs");
  for (const free of [0, 1024 * MB + database + MB]) {
    statfs.mockResolvedValue({ ...stats, bsize: 1, bavail: free });
    await runLocalBackup();
    assert.deepEqual(await fs.readdir(folder), []);
  }
  statfs.mockRestore();
  await runLocalBackup();
  assert.equal((await fs.readdir(folder)).length, 1);
});
