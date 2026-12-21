import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "vite-plus/test";
import { nextRendererReloadDelay } from "../../desktop/src/desktopLifecycle.ts";
import { createDesktopSettings } from "../../desktop/src/desktopSettings.ts";
import { removeLocalServerData } from "../../desktop/src/desktopTeardown.ts";
import {
  resolveLinuxDisableFeaturesSwitch,
  restoreLinuxDeviceScaleFactor,
} from "../../desktop/src/linuxEarlyStartup.ts";
import { createRotatingLogWriter } from "../../desktop/src/rotatingLog.ts";
import {
  reapOrphanedLocalServer,
  readRecoveryRecord,
  writeRecoveryRecord,
  type ProcessProbe,
} from "../../desktop/src/serverRecovery.ts";
import {
  parseRecoveryAction,
  readLastStartedVersion,
  recordSuccessfulStart,
  RECOVERY_ACTION_ORIGIN,
  renderStartupRecoveryHtml,
} from "../../desktop/src/startupRecovery.ts";
import { handleStdioError, isIgnorableStdioError } from "../../desktop/src/stdioErrors.ts";
import { clearStaleGpuCaches, GPU_CACHE_DIRECTORIES } from "../../desktop/src/userDataCache.ts";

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

test("desktopSettings closes to the tray until that is turned off", () => {
  const dir = makeTempDir();
  const initial = createDesktopSettings(dir, "stable");
  assert.equal(initial.get().closeToTray, true);

  initial.update({ closeToTray: false });
  assert.equal(createDesktopSettings(dir, "stable").get().closeToTray, false);

  // Settings saved before the option existed, or with a bad value, keep closing to the tray.
  fs.writeFileSync(path.join(dir, "desktop-settings.json"), JSON.stringify({ closeToTray: "no" }));
  assert.equal(createDesktopSettings(dir, "stable").get().closeToTray, true);
  fs.writeFileSync(path.join(dir, "desktop-settings.json"), JSON.stringify({ openAtLogin: true }));
  assert.equal(createDesktopSettings(dir, "stable").get().closeToTray, true);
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

test("clearStaleGpuCaches wipes GPU caches when Electron version changes and skips when unchanged", () => {
  const userData = makeTempDir();
  for (const dir of GPU_CACHE_DIRECTORIES) {
    fs.mkdirSync(path.join(userData, dir), { recursive: true });
    fs.writeFileSync(path.join(userData, dir, "entry"), "stale");
  }
  const keepFile = path.join(userData, "desktop.json");
  fs.writeFileSync(keepFile, "{}");

  assert.equal(clearStaleGpuCaches(userData, "45.6.1"), true);
  for (const dir of GPU_CACHE_DIRECTORIES) {
    assert.equal(fs.existsSync(path.join(userData, dir)), false);
  }
  assert.equal(fs.existsSync(keepFile), true);

  fs.mkdirSync(path.join(userData, "GPUCache"), { recursive: true });
  assert.equal(clearStaleGpuCaches(userData, "45.6.1"), false);
  assert.equal(fs.existsSync(path.join(userData, "GPUCache")), true);

  assert.equal(clearStaleGpuCaches(userData, "45.6.2"), true);
  assert.equal(fs.existsSync(path.join(userData, "GPUCache")), false);
});

test("startupRecovery parses actions, tracks last started version, and renders update offers", () => {
  const userData = makeTempDir();
  assert.equal(readLastStartedVersion(userData), null);
  recordSuccessfulStart(userData, "3.4.0");
  assert.equal(readLastStartedVersion(userData), "3.4.0");

  assert.equal(parseRecoveryAction(`${RECOVERY_ACTION_ORIGIN}/retry`), "retry");
  assert.equal(parseRecoveryAction(`${RECOVERY_ACTION_ORIGIN}/update`), "update");
  assert.equal(parseRecoveryAction(`${RECOVERY_ACTION_ORIGIN}/unknown`), null);
  assert.equal(parseRecoveryAction("https://aurral.org/retry"), null);

  const html = renderStartupRecoveryHtml({
    version: "3.5.0-nightly.1",
    lastStartedVersion: "3.4.0",
    reason: "Interface failed <script>",
    detail: "ERR_FAILED (-2)",
    update: {
      status: "available",
      version: "3.5.0-nightly.2",
      releaseNotes: [],
      omittedReleaseCount: 0,
    },
    hasLogFile: true,
  });
  assert.equal(html.includes("&lt;script&gt;"), true);
  assert.equal(html.includes("last working: 3.4.0"), true);
  assert.equal(html.includes(`${RECOVERY_ACTION_ORIGIN}/update`), true);
  assert.equal(html.includes(`${RECOVERY_ACTION_ORIGIN}/logs`), true);
});

test("reapOrphanedLocalServer respects active launchers, guards PID reuse, and reaps orphaned servers", async () => {
  const dir = makeTempDir();
  const recordPath = path.join(dir, "local-server-owner.json");

  writeRecoveryRecord(recordPath, {
    launcherPid: 1111,
    serverPid: 2222,
    port: 2875,
    dataDir: dir,
    startedAt: 1000,
  });

  const signals: Array<[number, NodeJS.Signals]> = [];
  let alivePids = new Set([1111, 2222]);
  let aurralPids = new Set([2222]);
  const probe: ProcessProbe = {
    isAlive: (pid) => alivePids.has(pid),
    isAurralServer: (pid) => aurralPids.has(pid),
    signal: (pid, sig) => {
      signals.push([pid, sig]);
      if (sig === "SIGKILL") alivePids.delete(pid);
    },
    sleepMs: async () => {},
  };

  assert.equal(
    await reapOrphanedLocalServer(recordPath, { currentPid: 9999, probe }),
    "active-launcher",
  );
  assert.equal(signals.length, 0);
  assert.notEqual(readRecoveryRecord(recordPath), null);

  // Dead launcher + recycled non-Aurral PID must not be signaled.
  alivePids = new Set([2222]);
  aurralPids = new Set();
  assert.equal(
    await reapOrphanedLocalServer(recordPath, { currentPid: 9999, probe }),
    "skipped-unverified",
  );
  assert.equal(signals.length, 0);
  assert.equal(readRecoveryRecord(recordPath), null);

  // Dead launcher + verified orphaned Aurral server gets SIGTERM then SIGKILL fallback.
  writeRecoveryRecord(recordPath, {
    launcherPid: 1111,
    serverPid: 3333,
    port: 2875,
    dataDir: dir,
    startedAt: 1000,
  });
  alivePids = new Set([3333]);
  aurralPids = new Set([3333]);
  assert.equal(await reapOrphanedLocalServer(recordPath, { currentPid: 9999, probe }), "reaped");
  assert.deepEqual(signals, [
    [3333, "SIGTERM"],
    [3333, "SIGKILL"],
  ]);
  assert.equal(readRecoveryRecord(recordPath), null);
});

test("createRotatingLogWriter rotates files without losing recent logs", () => {
  const dir = makeTempDir();
  const logFile = path.join(dir, "server.log");
  const writer = createRotatingLogWriter(logFile, { maxBytes: 10, maxFiles: 2 });

  writer.write("123456");
  writer.write("789012");
  writer.write("abcdef");
  writer.write("ghijkl");
  writer.end();

  assert.equal(fs.readFileSync(logFile, "utf8"), "ghijkl");
  assert.equal(fs.readFileSync(`${logFile}.1`, "utf8"), "abcdef");
  assert.equal(fs.readFileSync(`${logFile}.2`, "utf8"), "789012");
  assert.equal(fs.existsSync(`${logFile}.3`), false);
});

test("stdioErrors ignores EPIPE, ENOSPC, and EDQUOT while rethrowing other errors", () => {
  const epipe = Object.assign(new Error("broken pipe"), { code: "EPIPE" });
  const enospc = Object.assign(new Error("no space"), { code: "ENOSPC" });
  const other = Object.assign(new Error("boom"), { code: "EACCES" });

  assert.equal(isIgnorableStdioError(epipe), true);
  assert.equal(isIgnorableStdioError(enospc), true);
  assert.equal(isIgnorableStdioError(other), false);
  assert.doesNotThrow(() => handleStdioError(epipe));
  assert.throws(() => handleStdioError(other), /boom/);

  if (os.constants.errno.EDQUOT === undefined) return;
  const edquot = Object.assign(new Error("quota"), {
    code: "UNKNOWN",
    errno: -os.constants.errno.EDQUOT,
  });
  assert.equal(isIgnorableStdioError(edquot), true);
  assert.doesNotThrow(() => handleStdioError(edquot));
});

test("linuxEarlyStartup handles Hyprland color manager and persists scale factor", () => {
  const affectedHyprctl = JSON.stringify({
    version: "0.49.0",
    tag: "v0.49.0",
    commit: "9958d297641b5c84dcff93f9039d80a5ad37ab00",
    dirty: false,
  });

  assert.equal(
    resolveLinuxDisableFeaturesSwitch({
      env: { XDG_CURRENT_DESKTOP: "Hyprland" },
      ozonePlatform: "wayland",
      enableFeatures: null,
      disableFeatures: null,
      readHyprctlVersionJson: () => affectedHyprctl,
    }),
    "WaylandWpColorManagerV1",
  );
  assert.equal(
    resolveLinuxDisableFeaturesSwitch({
      env: { XDG_CURRENT_DESKTOP: "Hyprland" },
      ozonePlatform: "wayland",
      enableFeatures: "WaylandWpColorManagerV1",
      disableFeatures: null,
      readHyprctlVersionJson: () => affectedHyprctl,
    }),
    null,
  );
  assert.equal(
    resolveLinuxDisableFeaturesSwitch({
      env: { XDG_CURRENT_DESKTOP: "GNOME" },
      ozonePlatform: "wayland",
      enableFeatures: null,
      disableFeatures: null,
      readHyprctlVersionJson: () => affectedHyprctl,
    }),
    null,
  );

  const stateDir = makeTempDir();
  const switches = new Map<string, string>([["force-device-scale-factor", "1.5"]]);
  restoreLinuxDeviceScaleFactor({
    stateDir,
    commandLine: {
      hasSwitch: (name) => switches.has(name),
      getSwitchValue: (name) => switches.get(name) ?? "",
      appendSwitch: (name, value = "") => switches.set(name, value),
    },
  });

  const relaunchSwitches = new Map<string, string>();
  restoreLinuxDeviceScaleFactor({
    stateDir,
    commandLine: {
      hasSwitch: (name) => relaunchSwitches.has(name),
      getSwitchValue: (name) => relaunchSwitches.get(name) ?? "",
      appendSwitch: (name, value = "") => relaunchSwitches.set(name, value),
    },
  });
  assert.equal(relaunchSwitches.get("force-device-scale-factor"), "1.5");
});
