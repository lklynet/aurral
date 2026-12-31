import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeEach, test } from "vite-plus/test";
import { cleanupIsolatedState, setupIsolatedBackend } from "./helpers/backendTestHarness.ts";
import { signedInAs } from "./helpers/honoApp.ts";

const [state, dir, { db }, { dbOps }, { default: updates }] = await setupIsolatedBackend(
  "self-update",
  async () => {
    process.env.APP_VERSION = "3.6.0";
    const folder = String(process.env.AURRAL_DATA_DIR);
    process.env.AURRAL_UPDATER = path.join(folder, "updater");
    process.env.AURRAL_UPDATE_LOG = path.join(folder, "update.log");
    return folder;
  },
  () => import("../backend/config/db-sqlite.ts"),
  () => import("../backend/db/helpers/index.ts"),
  () => import("../backend/routes/updates.ts"),
);
const log = path.join(dir, "update.log");
const asAdmin = signedInAs({ id: 1, username: "admin", role: "admin", permissions: {} }).route(
  "/",
  updates,
);
const asListener = signedInAs({ id: 2, username: "listener", role: "user", permissions: {} }).route(
  "/",
  updates,
);

const offer = (version: string) =>
  dbOps.setJSONSetting("updates:feed", {
    stable: { version, url: "https://example.com", notes: [] },
    nightly: null,
  });
const updater = (body: string) =>
  fs.writeFileSync(path.join(dir, "updater"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
const status = async (app = asAdmin) => (await (await app.request("/updates")).json()).selfUpdate;
const install = async (app = asAdmin) =>
  (await app.request("/updates/install", { method: "POST" })).status;

beforeEach(() => {
  fs.rmSync(log, { force: true });
  updater(`echo "Updating to $3" > "${log}"`);
  offer("3.7.0");
});

afterAll(async () => {
  db.close();
  await cleanupIsolatedState(state);
});

test.skipIf(process.platform === "win32")("an admin installs the version on offer", async () => {
  assert.equal(await status(asListener), null);
  assert.equal(await install(asListener), 403);

  assert.deepEqual(await status(), { state: "available" });
  assert.equal(await install(), 202);
  assert.equal(fs.readFileSync(log, "utf8"), "Updating to 3.7.0\n");
  assert.deepEqual(await status(), { state: "updating" });
  assert.equal(await install(), 409);

  fs.appendFileSync(log, "Downloading\n\nThe download is damaged. Try again.\nexit 1\n");
  assert.deepEqual(await status(), {
    state: "failed",
    message: "The download is damaged. Try again.",
  });
  offer("3.8.0");
  assert.deepEqual(await status(), { state: "available" });
  offer("3.6.0");
  assert.equal(await status(), null);
  assert.equal(await install(), 409);
});

test("an update cut off by a power failure can be tried again", async () => {
  fs.writeFileSync(log, "Updating to 3.7.0\nDownloading\n");
  fs.utimesSync(log, 1, 1);
  assert.equal((await status()).state, "failed");
});
