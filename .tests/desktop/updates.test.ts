import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import type { UpdateState } from "../../lib/desktop.ts";
import { createUpdates, type Updater } from "../../desktop/src/updates.ts";

const release = (version: string, releaseName?: string) => ({
  isUpdateAvailable: true,
  updateInfo: { version, releaseName, files: [], path: "", sha512: "", releaseDate: "" },
});

const setup = (overrides: Partial<Updater>, stopServer: () => Promise<void> = async () => {}) => {
  const seen: UpdateState[] = [];
  const calls: string[] = [];
  const updater: Updater = {
    autoDownload: true,
    allowPrerelease: true,
    setFeedURL: () => {},
    checkForUpdates: async () => null,
    downloadUpdate: async () => [],
    quitAndInstall: (isSilent, isForceRunAfter) =>
      calls.push(`quitAndInstall:${isSilent}:${isForceRunAfter}`),
    ...overrides,
  };
  const updates = createUpdates({
    updater,
    enabled: true,
    channel: "stable",
    onChange: (state) => seen.push(state),
    beforeInstall: async () => {
      calls.push("beforeInstall");
      await stopServer();
    },
    afterFailedInstall: () => calls.push("afterFailedInstall"),
  });
  return { updates, updater, seen, calls };
};

test("checks report a release without desktop builds yet as up to date", async () => {
  const missing = Object.assign(new Error("Cannot find latest-mac.yml"), {
    code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND",
  });
  let failure: Error = missing;
  const { updates, seen } = setup({
    checkForUpdates: async () => {
      throw failure;
    },
  });
  await updates.check();
  assert.deepEqual(updates.state(), { status: "current" });
  failure = new Error("offline");
  await updates.check();
  assert.deepEqual(updates.state(), { status: "failed", version: null });
  assert.deepEqual(
    seen.map(({ status }) => status),
    ["checking", "current", "checking", "failed"],
  );
});

test("background checks stay quiet unless they find an update", async () => {
  const nothing = setup({
    checkForUpdates: async () => {
      throw new Error("offline");
    },
  });
  await nothing.updates.start();
  assert.equal(nothing.updater.autoDownload, false);
  assert.equal(nothing.updater.allowPrerelease, false);
  assert.deepEqual(nothing.seen, []);

  const found = setup({
    checkForUpdates: async () => release("2.1.1-nightly.40", "nightly.40+abc1234"),
  });
  await found.updates.start();
  assert.deepEqual(found.seen, [{ status: "available", version: "nightly.40+abc1234" }]);
});

test("update and restart installs once downloaded, and recovers when installing fails", async () => {
  const { updates, calls, seen } = setup({ checkForUpdates: async () => release("2.2.0") });
  await updates.check();
  await updates.download(true);
  assert.deepEqual(calls, ["beforeInstall", "quitAndInstall:false:true"]);
  updates.onError();
  await Promise.resolve();
  assert.deepEqual(updates.state(), { status: "failed", version: "2.2.0" });
  assert.deepEqual(calls, ["beforeInstall", "quitAndInstall:false:true", "afterFailedInstall"]);
  assert.deepEqual(
    seen.map(({ status }) => status),
    ["checking", "available", "downloading", "ready", "failed"],
  );
});

test("a failure while the server stops skips the install and restarts the server after", async () => {
  let stopped = () => {};
  const { updates, calls } = setup(
    { checkForUpdates: async () => release("2.2.0") },
    () => new Promise((resolve) => (stopped = resolve)),
  );
  await updates.check();
  await updates.download(false);
  const installing = updates.install();
  updates.onError();
  await Promise.resolve();
  assert.deepEqual(calls, ["beforeInstall"]);
  stopped();
  await installing;
  assert.deepEqual(calls, ["beforeInstall", "afterFailedInstall"]);
});
