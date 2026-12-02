import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "vite-plus/test";
import { nextRendererReloadDelay } from "../../desktop/src/desktopLifecycle.ts";
import { createDesktopSettings } from "../../desktop/src/desktopSettings.ts";
import { removeLocalServerData } from "../../desktop/src/desktopTeardown.ts";

const tempDirs: string[] = [];

const makeTempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aurral-desktop-lifecycle-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("nextRendererReloadDelay reloads quickly up to 3 times per minute then backs off", () => {
  let timestamps: number[] = [];

  for (const now of [1_000, 2_000, 3_000]) {
    const next = nextRendererReloadDelay(timestamps, now);
    assert.equal(next.delayMs, 500);
    timestamps = next.nextTimestamps;
  }

  const throttled = nextRendererReloadDelay(timestamps, 4_000);
  assert.equal(throttled.delayMs, 1_500 + 60_000 - 4_000);

  const recovered = nextRendererReloadDelay(timestamps, 70_000);
  assert.equal(recovered.delayMs, 500);
});

test("desktopSettings persists windowMaximized alongside windowBounds", () => {
  const dir = makeTempDir();
  const initial = createDesktopSettings(dir, "stable");
  assert.equal(initial.windowMaximized(), false);

  initial.update({
    windowBounds: { x: 10, y: 20, width: 1200, height: 800 },
    windowMaximized: true,
  });

  const reloaded = createDesktopSettings(dir, "stable");
  assert.equal(reloaded.windowMaximized(), true);
  assert.deepEqual(reloaded.windowBounds(), { x: 10, y: 20, width: 1200, height: 800 });
});

test("removeLocalServerData removes only server state inside userData/server and preserves music folders", () => {
  const userData = makeTempDir();
  const serverDir = path.join(userData, "server");
  const keepFile = path.join(userData, "desktop.json");
  const musicDir = makeTempDir();
  const musicFile = path.join(musicDir, "track.flac");
  fs.mkdirSync(path.join(serverDir, "logs"), { recursive: true });
  fs.mkdirSync(path.join(serverDir, "slskd"), { recursive: true });
  fs.writeFileSync(path.join(serverDir, "aurral.db"), "db");
  fs.writeFileSync(path.join(serverDir, "aurral.db-wal"), "wal");
  fs.writeFileSync(path.join(serverDir, "logs", "server.log"), "log");
  fs.writeFileSync(path.join(serverDir, "slskd", "slskd"), "bin");
  fs.writeFileSync(keepFile, "{}");
  fs.writeFileSync(musicFile, "audio");

  assert.throws(() => removeLocalServerData(userData, userData));
  assert.throws(() => removeLocalServerData(userData, musicDir));
  assert.throws(() => removeLocalServerData(userData, path.join(userData, "other")));
  assert.equal(fs.existsSync(musicFile), true);

  removeLocalServerData(userData, serverDir);
  assert.equal(fs.existsSync(serverDir), false);
  assert.equal(fs.existsSync(keepFile), true);
  assert.equal(fs.existsSync(musicFile), true);

  const fallbackLibrary = path.join(serverDir, "downloads", "aurral");
  const customInsideState = path.join(serverDir, "plugins", "..records");
  const logsDir = path.join(serverDir, "logs");
  fs.mkdirSync(fallbackLibrary, { recursive: true });
  fs.mkdirSync(customInsideState, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(path.join(serverDir, "aurral.db"), "db");
  fs.writeFileSync(path.join(serverDir, "aurral.pre-job-queue.db"), "old1");
  fs.writeFileSync(path.join(serverDir, "aurral.pre-lidarr-conversion.db"), "old2");
  fs.writeFileSync(path.join(fallbackLibrary, "song.flac"), "audio");
  fs.writeFileSync(path.join(customInsideState, "other.flac"), "audio");
  fs.writeFileSync(path.join(logsDir, "nested.flac"), "audio");

  removeLocalServerData(userData, serverDir, [customInsideState]);
  assert.equal(fs.existsSync(path.join(serverDir, "aurral.db")), false);
  assert.equal(fs.existsSync(path.join(serverDir, "aurral.pre-job-queue.db")), false);
  assert.equal(fs.existsSync(path.join(serverDir, "aurral.pre-lidarr-conversion.db")), false);
  assert.equal(fs.existsSync(path.join(fallbackLibrary, "song.flac")), true);
  assert.equal(fs.existsSync(path.join(customInsideState, "other.flac")), true);

  fs.mkdirSync(logsDir, { recursive: true });
  const deceptiveDir = path.join(serverDir, "aurral.db.music");
  fs.mkdirSync(deceptiveDir, { recursive: true });
  fs.writeFileSync(path.join(serverDir, "aurral.db"), "db");
  fs.writeFileSync(path.join(logsDir, "nested.flac"), "audio");
  fs.writeFileSync(path.join(deceptiveDir, "album.flac"), "audio");
  removeLocalServerData(userData, serverDir, [serverDir]);
  assert.equal(fs.existsSync(path.join(serverDir, "aurral.db")), false);
  assert.equal(fs.existsSync(path.join(logsDir, "nested.flac")), true);
  assert.equal(fs.existsSync(path.join(deceptiveDir, "album.flac")), true);

  const symlinkRoot = makeTempDir();
  const externalTarget = makeTempDir();
  fs.writeFileSync(path.join(externalTarget, "aurral.db"), "keep");
  fs.symlinkSync(externalTarget, path.join(symlinkRoot, "server"));
  assert.throws(() => removeLocalServerData(symlinkRoot, path.join(symlinkRoot, "server")));
  assert.equal(fs.existsSync(path.join(externalTarget, "aurral.db")), true);
});
