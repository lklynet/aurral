import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "vite-plus/test";
import {
  assertReplaceableMacBundle,
  createMacSelfReplaceUpdater,
  resolveMacAppBundle,
  resolveMacZipAsset,
} from "../../desktop/src/macUpdater.ts";
import type { Updater } from "../../desktop/src/updates.ts";

type UpdateInfo = NonNullable<Awaited<ReturnType<Updater["checkForUpdates"]>>>["updateInfo"];

const tempDirs: string[] = [];

const makeTempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aurral-mac-updater-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const makeBundle = (dir: string, name: string, marker: string) => {
  const bundle = path.join(dir, name);
  fs.mkdirSync(path.join(bundle, "Contents", "MacOS"), { recursive: true });
  fs.writeFileSync(path.join(bundle, "Contents", "MacOS", "Aurral"), marker);
  return bundle;
};

const makeUpdateInfo = (
  files: UpdateInfo["files"],
  overrides: Partial<UpdateInfo> & { tag?: string } = {},
): UpdateInfo => ({
  version: "3.3.0",
  files,
  path: files[0]?.url ?? "",
  sha512: files[0]?.sha512 ?? "",
  releaseDate: "2026-12-01T00:00:00.000Z",
  ...overrides,
});

const stubBase = (updateInfo: UpdateInfo | null): Updater => ({
  autoDownload: false,
  allowPrerelease: false,
  channel: null,
  fullChangelog: false,
  setFeedURL: () => {},
  checkForUpdates: async () => (updateInfo ? { isUpdateAvailable: true, updateInfo } : null),
  downloadUpdate: async () => {
    throw new Error("base downloadUpdate should not be called");
  },
  quitAndInstall: () => {
    throw new Error("base quitAndInstall should not be called");
  },
});

const responseFor = (chunks: Buffer[], totalBytes?: number): Response => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  const headers = new Headers();
  if (totalBytes !== undefined) headers.set("content-length", String(totalBytes));
  return new Response(stream, { status: 200, headers });
};

test("resolveMacAppBundle finds the enclosing .app directory and rejects non-replaceable locations", () => {
  assert.equal(
    resolveMacAppBundle("/Applications/Aurral.app/Contents/MacOS/Aurral"),
    "/Applications/Aurral.app",
  );
  assert.equal(resolveMacAppBundle("/usr/local/bin/aurral"), null);

  assert.throws(() => assertReplaceableMacBundle(null));
  assert.throws(() => assertReplaceableMacBundle("/Volumes/Aurral/Aurral.app"));
  assert.throws(() =>
    assertReplaceableMacBundle("/private/var/folders/xx/AppTranslocation/abc/d/Aurral.app"),
  );

  const dir = makeTempDir();
  const bundle = makeBundle(dir, "Aurral.app", "old");
  assert.doesNotThrow(() => assertReplaceableMacBundle(bundle));
});

test("resolveMacZipAsset selects matching arch and builds GitHub or generic URLs", () => {
  const info = makeUpdateInfo(
    [
      { url: "Aurral-3.3.0-mac-arm64.dmg", sha512: "dmg-hash", size: 100 },
      { url: "Aurral-3.3.0-mac-arm64.zip", sha512: "arm-hash", size: 200 },
      { url: "Aurral-3.3.0-mac-x64.zip", sha512: "x64-hash", size: 210 },
    ],
    { tag: "v3.3.0" },
  );

  const stable = resolveMacZipAsset(
    info,
    { provider: "github", owner: "lklynet", repo: "aurral" },
    "arm64",
  );
  assert.deepEqual(stable, {
    url: "https://github.com/lklynet/aurral/releases/download/v3.3.0/Aurral-3.3.0-mac-arm64.zip",
    sha512: "arm-hash",
    size: 200,
  });

  const nightly = resolveMacZipAsset(
    info,
    { provider: "generic", url: "https://github.com/lklynet/aurral/releases/download/nightly" },
    "x64",
  );
  assert.deepEqual(nightly, {
    url: "https://github.com/lklynet/aurral/releases/download/nightly/Aurral-3.3.0-mac-x64.zip",
    sha512: "x64-hash",
    size: 210,
  });

  assert.throws(() =>
    resolveMacZipAsset(
      makeUpdateInfo([{ url: "http://example.com/Aurral-arm64.zip", sha512: "abc" }]),
      { provider: "github", owner: "lklynet", repo: "aurral" },
      "arm64",
    ),
  );
});

test("downloadUpdate verifies sha512, reports progress, and cleans up on mismatch", async () => {
  const root = makeTempDir();
  const appPath = makeBundle(root, "Aurral.app", "v1");
  const stagingRoot = path.join(root, "staging");
  const payload = Buffer.from("zip-archive-bytes-for-aurral");
  const goodHash = createHash("sha512").update(payload).digest("base64");

  const progress: number[] = [];
  const badInfo = makeUpdateInfo([
    { url: "Aurral-3.3.0-mac-arm64.zip", sha512: "wrong-hash", size: payload.length },
  ]);
  const badUpdater = createMacSelfReplaceUpdater({
    base: stubBase(badInfo),
    appPath,
    stagingRoot,
    arch: "arm64",
    onProgress: (percent) => progress.push(percent),
    onError: () => {},
    exitApp: () => {},
    fetchImpl: async () => responseFor([payload], payload.length),
    extractZip: async () => {
      throw new Error("should not extract mismatched zip");
    },
    clearQuarantine: async () => {},
  });
  badUpdater.setFeedURL({ provider: "github", owner: "lklynet", repo: "aurral" });
  await badUpdater.checkForUpdates();
  await assert.rejects(() => badUpdater.downloadUpdate(), /checksum mismatch/i);
  assert.deepEqual(fs.readdirSync(stagingRoot), []);

  progress.length = 0;
  const goodInfo = makeUpdateInfo([
    { url: "Aurral-3.3.0-mac-arm64.zip", sha512: goodHash, size: payload.length },
  ]);
  const goodUpdater = createMacSelfReplaceUpdater({
    base: stubBase(goodInfo),
    appPath,
    stagingRoot,
    arch: "arm64",
    onProgress: (percent) => progress.push(percent),
    onError: () => {},
    exitApp: () => {},
    fetchImpl: async () =>
      responseFor([payload.subarray(0, 10), payload.subarray(10)], payload.length),
    extractZip: async (_zipPath, extractDir) => {
      makeBundle(extractDir, "Aurral.app", "v2");
    },
    clearQuarantine: async () => {},
  });
  goodUpdater.setFeedURL({ provider: "github", owner: "lklynet", repo: "aurral" });
  await goodUpdater.checkForUpdates();
  await goodUpdater.downloadUpdate();
  assert.ok(progress.length >= 2);
  assert.equal(progress.at(-1), 100);
});

test("quitAndInstall waits for the process to exit, swaps the bundle, and runs the launcher", async () => {
  const root = makeTempDir();
  const appPath = makeBundle(root, "Aurral.app", "v1");
  const stagingRoot = path.join(root, "staging");
  const launchedMarker = path.join(root, "launched.txt");
  const launcher = path.join(root, "fake-open.sh");
  fs.writeFileSync(
    launcher,
    `#!/bin/sh\nprintf '%s' "$1" > "${launchedMarker}.tmp"\nmv "${launchedMarker}.tmp" "${launchedMarker}"\n`,
    { mode: 0o755 },
  );

  const payload = Buffer.from("valid-update-zip");
  const hash = createHash("sha512").update(payload).digest("base64");
  const info = makeUpdateInfo([
    { url: "Aurral-3.3.0-mac-arm64.zip", sha512: hash, size: payload.length },
  ]);

  const sleeper = spawn("/bin/sh", ["-c", "sleep 60"], { stdio: "ignore" });
  assert.ok(sleeper.pid);

  let exited = false;
  const updater = createMacSelfReplaceUpdater({
    base: stubBase(info),
    appPath,
    stagingRoot,
    arch: "arm64",
    pid: sleeper.pid,
    launcher,
    onProgress: () => {},
    onError: () => {},
    exitApp: () => {
      exited = true;
      sleeper.kill("SIGTERM");
    },
    fetchImpl: async () => responseFor([payload], payload.length),
    extractZip: async (_zipPath, extractDir) => {
      makeBundle(extractDir, "Aurral.app", "v2");
    },
    clearQuarantine: async () => {},
  });
  updater.setFeedURL({ provider: "github", owner: "lklynet", repo: "aurral" });
  await updater.checkForUpdates();
  await updater.downloadUpdate();
  const swapped = new Promise<void>((resolve) => {
    const watcher = fs.watch(root, (_event, filename) => {
      if (filename === path.basename(launchedMarker) && fs.existsSync(launchedMarker)) {
        watcher.close();
        resolve();
      }
    });
    if (fs.existsSync(launchedMarker)) {
      watcher.close();
      resolve();
    }
  });

  updater.quitAndInstall(false, true);
  assert.equal(exited, true);
  await swapped;

  assert.equal(fs.readFileSync(launchedMarker, "utf8"), appPath);
  assert.equal(fs.readFileSync(path.join(appPath, "Contents", "MacOS", "Aurral"), "utf8"), "v2");
  assert.deepEqual(
    fs.readdirSync(root).filter((entry) => entry.includes(".aurral-old-")),
    [],
  );
});
