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

test("removeLocalServerData removes only the server directory inside userData", () => {
  const userData = makeTempDir();
  const serverDir = path.join(userData, "server");
  const keepFile = path.join(userData, "desktop.json");
  const musicDir = makeTempDir();
  const musicFile = path.join(musicDir, "track.flac");
  fs.mkdirSync(serverDir, { recursive: true });
  fs.writeFileSync(path.join(serverDir, "aurral.db"), "db");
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
});
