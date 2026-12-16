import { test, beforeEach, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";
import { hasPermission } from "../../lib/permissions.ts";

import { setupIsolatedBackend, cleanupIsolatedState } from "../helpers/backendTestHarness.ts";

const [isolatedState, { db }, { userOps, dbOps }, { createSystemProvisionedUser }] =
  await setupIsolatedBackend(
    "default-permissions",
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/db/helpers/index.ts"),
    () => import("../../backend/services/auth.ts"),
  );

const setDefaults = (defaultPermissions: Record<string, boolean>) =>
  dbOps.updateSettings({
    security: { localNetworkBypass: { enabled: false }, defaultPermissions },
  });

beforeEach(() => {
  db.prepare("DELETE FROM users").run();
  dbOps.updateSettings({ security: { localNetworkBypass: { enabled: false } } });
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("new accounts start from the admin's default permissions", () => {
  setDefaults({ accessPlaylists: true, addAlbum: false });

  const sso = createSystemProvisionedUser("sso-user", "user");
  assert.equal(sso?.permissions.accessPlaylists, true);
  assert.equal(sso?.permissions.addAlbum, false);
  assert.equal(sso?.permissions.addArtist, true);

  const chosen = userOps.createUser("chosen", "hash", "user", { accessPlaylists: false });
  assert.equal(chosen?.permissions.accessPlaylists, false);
  assert.equal(chosen?.permissions.addAlbum, false);
});

test("changing the defaults leaves existing users alone", () => {
  const existing = userOps.createUser("existing", "hash");
  assert.ok(existing);

  setDefaults({ accessPlaylists: false, deleteTrack: true });

  const stored = userOps.getUserById(existing.id);
  assert.equal(stored?.permissions.accessPlaylists, true);
  assert.equal(stored?.permissions.deleteTrack, false);
});

test("listeners can collect music without changing the shared Library", () => {
  const user = userOps.createUser("listener", "hash");
  assert.ok(user);
  assert.equal(user.permissions.accessPlaylists, true);
  assert.equal(user.permissions.accessFlows, true);
  assert.equal(user.permissions.addAlbum, true);
  assert.equal(user.permissions.editAlbumMetadata, false);
  assert.equal(user.permissions.editArtistMetadata, false);
  assert.equal(user.permissions.changeMonitoring, false);
  assert.equal(user.permissions.shareFiles, false);
});

test("a partial update preserves explicit restrictions and grants", () => {
  const user = userOps.createUser("restricted", "hash", "user", {
    addAlbum: false,
    addArtist: false,
    deleteTrack: true,
  });
  assert.ok(user);
  const updated = userOps.updateUser(user.id, { permissions: { accessPlaylists: true } });
  assert.equal(updated?.permissions.addAlbum, false);
  assert.equal(updated?.permissions.addArtist, false);
  assert.equal(updated?.permissions.deleteTrack, true);
});

test("device downloads default on and respect default and individual restrictions", () => {
  assert.equal(hasPermission({ permissions: {} }, "downloadFiles"), true);
  assert.equal(userOps.createUser("listener", "hash")?.permissions.downloadFiles, true);
  const denied = userOps.createUser("denied", "hash", "user", { downloadFiles: false });
  assert.equal(hasPermission(denied, "downloadFiles"), false);
  setDefaults({ downloadFiles: false });
  const user = userOps.createUser("restricted", "hash");
  assert.ok(user);
  assert.equal(user.permissions.downloadFiles, false);
  const updated = userOps.updateUser(user.id, { permissions: { downloadFiles: true } });
  assert.equal(updated?.permissions.downloadFiles, true);
});
