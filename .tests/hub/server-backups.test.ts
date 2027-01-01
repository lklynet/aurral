import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeEach, test, vi } from "vite-plus/test";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import { approveRestore } from "../../hub/src/backups.ts";
import { registerConnectServer } from "../../hub/src/connect.ts";
import hub, { type Bindings } from "../../hub/src/index.ts";
import { sha256Hex } from "../../hub/src/instances.ts";
import { localHub } from "../../hub/testing.ts";

const HUB = "http://hub.test";
const HOUR = 60 * 60 * 1000;
process.env.AURRAL_SHARE_ORIGIN = HUB;

const local = await localHub();
const hubEnv: Bindings = {
  ...local.env,
  HUB_ORIGIN: HUB,
  AUTH_SECRET: "x".repeat(40),
  BACKUP_KEY: "test-backup-key",
};
const [
  state,
  { db },
  { dbOps, userOps },
  backups,
  { isBackupDue },
  { setConnectConfig },
  store,
  { default: routes },
] = await setupIsolatedBackend(
  "server-backups",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/connect/connectBackup.ts"),
  () => import("../../backend/services/appBackup.ts"),
  () => import("../../backend/services/connect/connectStore.ts"),
  () => import("../../backend/services/shareLinks/store.ts"),
  () => import("../../backend/routes/backup.ts"),
);
afterAll(async () => {
  await local.dispose();
  await cleanupIsolatedState(state);
});

const admin = userOps.createUser("admin", "hash", "admin");
assert.ok(admin);
const link = "l".repeat(43);
let reachable = true;
let beforePart: (() => Promise<unknown>) | null = null;

beforeEach(async () => {
  reachable = true;
  beforePart = null;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(HUB)) throw new Error(`unexpected fetch ${url}`);
    if (!reachable) throw new TypeError("fetch failed");
    if (url.includes("/parts/") && beforePart) {
      const run = beforePart;
      beforePart = null;
      await run();
    }
    const headers = new Headers(init?.headers);
    if (init?.body instanceof Uint8Array)
      headers.set("content-length", String(init.body.byteLength));
    return hub.request(url, { ...init, headers, signal: undefined }, hubEnv);
  });
  for (const table of ["connect_backups", "connect_servers", "connect_slugs", "links", "accounts"])
    await hubEnv.DB.prepare(`DELETE FROM ${table}`).run();
  db.prepare("DELETE FROM hub_links").run();
  db.prepare("DELETE FROM settings WHERE key = 'connectBackup'").run();
  setConnectConfig({ enabled: false });
});

async function turnOnConnect() {
  const now = new Date().toISOString();
  const { id: instanceId } = store.getShareInstance();
  await hubEnv.DB.batch([
    hubEnv.DB.prepare(
      "INSERT INTO accounts (id, name, email, email_verified, created_at, updated_at) VALUES ('ada', '', 'ada@users.aurral.org', 1, ?, ?)",
    ).bind(now, now),
    hubEnv.DB.prepare(
      "INSERT INTO links (id, instance_id, user_name, token_hash, account_id, linked_at) VALUES ('link', ?, 'admin', ?, 'ada', 1)",
    ).bind(instanceId, await sha256Hex(link)),
  ]);
  const registered = await registerConnectServer(hubEnv.DB, {
    instanceId,
    ownerAccountId: "ada",
    slug: "ada-music",
    name: "Home",
    startTrial: true,
    connectDomain: "aurral.dev",
  });
  assert.equal(registered.ok, true);
  db.prepare<[number, string, string]>(
    "INSERT INTO hub_links (user_id, origin, token, handle, account_id, linked_at) VALUES (?, ?, ?, 'ada', 'ada', 1)",
  ).run(admin?.id ?? 0, HUB, link);
  setConnectConfig({ enabled: true, name: "Home" });
}

async function turnOnBackups() {
  await turnOnConnect();
  assert.equal(backups.enableConnectBackup(admin?.id ?? 0).enabled, true);
  await vi.waitUntil(() => {
    const { lastAt, error } = backups.connectBackupStatus();
    return lastAt ?? error;
  });
}

const stored = () =>
  hubEnv.DB.prepare("SELECT COUNT(*) AS count FROM connect_backups WHERE size > 0").first("count");

test("a nightly backup comes back after its owner approves the restore", async () => {
  dbOps.setJSONSetting("backup-test", "before");
  await turnOnBackups();

  const status = backups.connectBackupStatus();
  assert.equal(status.error, null);
  assert.ok(status.lastAt && status.lastSize);
  assert.equal(await stored(), 1);
  assert.deepEqual(
    (await fs.readdir(state.dataDir)).filter((name) => name.includes("snapshot")),
    [],
  );

  dbOps.setJSONSetting("backup-test", "after");
  const { code, url } = await backups.startConnectRestore();
  assert.equal(url, `${HUB}/link/restore?code=${code}`);
  assert.deepEqual(await backups.connectRestoreStatus(), { status: "pending" });
  assert.ok(await approveRestore(hubEnv.DB, code.replace("-", ""), "ada"));
  const ready = await backups.connectRestoreStatus();
  assert.ok(ready.status === "ready" && ready.backups[0]);
  assert.equal(ready.backups[0].serverName, "Home");
  await backups.restoreConnectBackup(ready.backups[0].id);

  const restored = new Database(path.join(state.dataDir, "restore", "aurral.db"), {
    readonly: true,
  });
  try {
    const value = restored.prepare("SELECT value FROM settings WHERE key = 'backup-test'").pluck();
    assert.equal(value.get(), JSON.stringify("before"));
    const config = restored
      .prepare("SELECT value ->> 'restoredAt' FROM settings WHERE key = 'connectBackup'")
      .pluck()
      .get();
    // The backup holds the job that was making it, which runs again after the restore.
    assert.match(
      String(restored.prepare("SELECT group_concat(payload) FROM jobs").pluck().get()),
      /connect-backup/,
    );
    // Waiting for the next night keeps the restored server from replacing today's copy.
    assert.ok(typeof config === "number" && !isBackupDue(config));
  } finally {
    restored.close();
  }
  await fs.rm(path.join(state.dataDir, "restore"), { recursive: true });
});

test("a failed backup keeps the last good one and says why, and the next run recovers", async () => {
  await turnOnBackups();
  const lastAt = Date.now() - 48 * HOUR;
  const runDue = async () => {
    dbOps.setJSONSetting("connectBackup", {
      ...backups.connectBackupStatus(),
      userId: admin.id,
      lastAt,
    });
    await backups.runConnectBackup();
  };

  reachable = false;
  await runDue();
  assert.deepEqual(
    { lastAt: backups.connectBackupStatus().lastAt, error: backups.connectBackupStatus().error },
    { lastAt, error: "Couldn't reach aurral.org. Aurral tries again every hour." },
  );

  reachable = true;
  await hubEnv.DB.prepare("UPDATE connect_entitlements SET current_period_end = 1").run();
  await runDue();
  assert.equal(backups.connectBackupStatus().error, "Your Connect plan has ended.");
  assert.equal(await stored(), 1);

  await hubEnv.DB.prepare("UPDATE connect_entitlements SET current_period_end = ?")
    .bind(Date.now() + 24 * HOUR)
    .run();
  await runDue();
  assert.equal(backups.connectBackupStatus().error, null);
  assert.equal(await stored(), 1);
});

test("turning backups off deletes them, and stays on when aurral.org can't be reached", async () => {
  await turnOnBackups();

  reachable = false;
  await assert.rejects(backups.disableConnectBackup(), { code: "hub_unreachable" });
  assert.equal(backups.connectBackupStatus().enabled, true);

  const twice = await Promise.allSettled([
    backups.disableConnectBackup(),
    backups.disableConnectBackup(),
  ]);
  assert.deepEqual(
    twice.map(({ status }) => status),
    ["rejected", "rejected"],
  );
  assert.equal(backups.connectBackupStatus().enabled, true);

  reachable = true;
  assert.equal((await backups.disableConnectBackup()).enabled, false);
  assert.equal(await stored(), 0);
});

test("a backup in progress leaves nothing behind when backups are turned off or handed over", async () => {
  await turnOnBackups();
  const makeDue = () =>
    dbOps.setJSONSetting("connectBackup", {
      ...backups.connectBackupStatus(),
      userId: admin.id,
      enabledAt: 1,
      lastAt: 1,
    });

  makeDue();
  // Deleting before the part arrives also drops the upload, so skip that to test the app's own check.
  beforePart = async () => dbOps.setJSONSetting("connectBackup", null);
  await backups.runConnectBackup();
  assert.equal(await stored(), 1);
  assert.equal(backups.connectBackupStatus().enabled, false);

  makeDue();
  const handedOver = { ...backups.connectBackupStatus(), userId: admin.id + 1, enabledAt: 2 };
  beforePart = async () => dbOps.setJSONSetting("connectBackup", handedOver);
  await backups.runConnectBackup();
  const owner = db
    .prepare("SELECT value ->> 'userId' FROM settings WHERE key = 'connectBackup'")
    .pluck()
    .get();
  assert.equal(owner, admin.id + 1);

  makeDue();
  beforePart = () => backups.disableConnectBackup();
  await backups.runConnectBackup();
  assert.equal(await stored(), 0);
  assert.equal(backups.connectBackupStatus().enabled, false);

  makeDue();
  beforePart = async () => {
    await backups.disableConnectBackup();
    backups.enableConnectBackup(admin.id);
  };
  await backups.runConnectBackup();
  await backups.runConnectBackup();
  assert.equal(await stored(), 1);
  assert.equal(backups.connectBackupStatus().error, null);
});

test("backups are for admins with Connect on, and turning them on needs a recent sign-in", async () => {
  const member = userOps.createUser("member", "hash");
  assert.ok(member);
  const request = (user: typeof admin, method: string) =>
    signedInAs(user).route("/", routes).request("/backup/connect", { method });
  assert.equal((await request(member, "GET")).status, 403);
  assert.equal((await request(admin, "GET")).status, 200);
  assert.equal((await request(admin, "POST")).status, 401);
  assert.throws(() => backups.enableConnectBackup(admin.id), { code: "connect_not_enabled" });
});

test("backups run at night, or as soon as the server is awake again", () => {
  const at = (hour: number) => new Date(2026, 5, 10, hour);
  const hoursBefore = (date: Date, hours: number) => date.getTime() - hours * HOUR;
  assert.equal(isBackupDue(0, at(15)), true);
  assert.equal(isBackupDue(hoursBefore(at(3), 24), at(3)), true);
  assert.equal(isBackupDue(hoursBefore(at(3), 1), at(3)), false);
  assert.equal(isBackupDue(hoursBefore(at(15), 12), at(15)), false);
  assert.equal(isBackupDue(hoursBefore(at(15), 36), at(15)), true);
});
