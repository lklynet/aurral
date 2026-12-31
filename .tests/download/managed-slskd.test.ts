import "../helpers/nodeExecutables.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, test, vi } from "vite-plus/test";
import { planZip, zipStream } from "../../backend/services/zip.ts";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";

const [isolatedState, deps] = await setupIsolatedBackend("managed-slskd", async () => {
  const [managed, appSettings, dbModule, mediaStore] = await Promise.all([
    import("../../backend/services/managedSlskd.ts"),
    import("../../backend/services/appSettings.ts"),
    import("../../backend/db/helpers/index.ts"),
    import("../../backend/services/libraryMediaStore.ts"),
  ]);
  return { ...managed, ...appSettings, dbOps: dbModule.dbOps, mediaStore };
});

const tempDirs: string[] = [];
const savedEnv = {
  managed: process.env.AURRAL_MANAGED_SLSKD,
  bin: process.env.AURRAL_MANAGED_SLSKD_BIN,
};

async function createFakeSlskd(dir: string) {
  const stateFile = path.join(dir, "fake-state.json");
  const controlFile = path.join(dir, "fake-control.json");
  const scriptPath = path.join(dir, "fake-slskd.mjs");
  const script = `#!${process.execPath}
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const args = process.argv.slice(2);
const argValue = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : null;
};
const stripAlias = (raw) => raw.replace(/^\\[[^\\]]+\\]/, "");
const shared = [];
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--shared" && args[i + 1]) shared.push(stripAlias(args[i + 1]));
}
const port = Number(argValue("--http-port") || 0);
const host = argValue("--http-ip-address") || "127.0.0.1";
const contentPath = path.join(process.cwd(), "wwwroot");
if (!fs.existsSync(contentPath) || !fs.statSync(contentPath).isDirectory()) {
  console.error(\`The ContentPath field specifies a non-existent directory '\${contentPath}'.\`);
  process.exit(1);
}
const apiKey = process.env.SLSKD_API_KEY || "";
const controlFile = ${JSON.stringify(controlFile)};
let rescanCount = 0;

const readControl = () => {
  try {
    return JSON.parse(fs.readFileSync(controlFile, "utf8"));
  } catch {
    return {};
  }
};

const countFiles = (dirPath) => {
  let count = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) count += countFiles(full);
    else if (entry.isFile()) count += 1;
  }
  return count;
};

let indexedFiles = shared.reduce((sum, dirPath) => sum + countFiles(dirPath), 0);

const writeState = () => {
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({
    args,
    shared,
    forceShareScan: args.includes("--force-share-scan"),
    username: process.env.SLSKD_SLSK_USERNAME || "",
    password: process.env.SLSKD_SLSK_PASSWORD || "",
    hasWebOverride: Boolean(process.env.SLSKD_USERNAME && process.env.SLSKD_PASSWORD),
    rescanCount,
    indexedFiles,
  }));
};
writeState();

const server = http.createServer((req, res) => {
  if (req.headers["x-api-key"] !== apiKey) {
    res.writeHead(401);
    res.end();
    return;
  }
  const control = readControl();
  if (req.url === "/api/v0/application" && req.method === "GET") {
    const scanning = control.scanning === true;
    const faulted = control.faulted === true;
    const cancelled = control.cancelled === true;
    const ready = control.ready !== undefined ? control.ready : !scanning && !faulted && !cancelled;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      version: { current: "0.26.2.0" },
      server: { state: "Connected, LoggedIn", isConnected: true, isLoggedIn: true },
      shares: {
        files: indexedFiles,
        directories: shared.length,
        scanning,
        scanPending: faulted || cancelled,
        ready,
        faulted,
        cancelled,
      },
    }));
    return;
  }
  if (req.url === "/api/v0/shares" && req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ local: shared.map((localPath) => ({ localPath })) }));
    return;
  }
  if (req.url === "/api/v0/shares" && req.method === "PUT") {
    rescanCount += 1;
    if (control.onPut) {
      fs.writeFileSync(controlFile, JSON.stringify(control.onPut));
    } else if (!control.scanning && !control.faulted && !control.cancelled) {
      indexedFiles = shared.reduce((sum, dirPath) => sum + countFiles(dirPath), 0);
    }
    writeState();
    res.writeHead(200);
    res.end();
    return;
  }
  res.writeHead(404);
  res.end();
});

server.listen(port, host);
const shutdown = () => server.close(() => process.exit(0));
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
`;
  await writeFile(scriptPath, script, "utf8");
  await chmod(scriptPath, 0o755);
  return { scriptPath, stateFile, controlFile };
}

function listRelativeFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else found.push(path.relative(root, full).split(path.sep).join("/"));
    }
  };
  walk(root);
  return found.sort();
}

function indexLibraryFile(identity: string, filePath: string) {
  const artist = deps.mediaStore.upsertLibraryArtist({
    identityKey: "artist:share-test",
    name: "Radiohead",
    syncSearch: false,
  });
  const album = deps.mediaStore.upsertLibraryAlbum({
    identityKey: "album:share-test",
    artistId: artist.id,
    title: "OK Computer",
    syncSearch: false,
  });
  const track = deps.mediaStore.upsertLibraryTrack({
    identityKey: identity,
    title: identity,
    syncSearch: false,
  });
  deps.mediaStore.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "aurral",
    path: filePath,
    format: path.extname(filePath).slice(1).toLowerCase(),
    size: 4,
    mtimeMs: Date.now(),
  });
}

afterEach(async () => {
  await deps.stopManagedSlskd();
  deps.resetManagedSlskdForTests();
  if (savedEnv.managed === undefined) delete process.env.AURRAL_MANAGED_SLSKD;
  else process.env.AURRAL_MANAGED_SLSKD = savedEnv.managed;
  if (savedEnv.bin === undefined) delete process.env.AURRAL_MANAGED_SLSKD_BIN;
  else process.env.AURRAL_MANAGED_SLSKD_BIN = savedEnv.bin;
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

afterAll(async () => {
  await deps.stopManagedSlskd();
  await cleanupIsolatedState(isolatedState);
});

test("validateManagedCredentials rejects blank and aurral-prefixed usernames", () => {
  assert.throws(() => deps.validateManagedCredentials("", "secret"), /Enter a Soulseek username/);
  assert.throws(
    () => deps.validateManagedCredentials("bad name", "secret"),
    /cannot contain spaces/,
  );
  assert.throws(() => deps.validateManagedCredentials("AurralUser", "secret"), /aurral/);
  assert.throws(() => deps.validateManagedCredentials("aurral_123", "secret"), /aurral/);
  assert.throws(() => deps.validateManagedCredentials("leekelly", ""), /Enter a Soulseek password/);
  assert.deepEqual(deps.validateManagedCredentials("  leekelly  ", "pw"), {
    username: "leekelly",
    password: "pw",
  });
});

test("managed slskd is off unless the server allows it, and never erases manual slskd settings", async () => {
  delete process.env.AURRAL_MANAGED_SLSKD;
  await deps.saveAppSettings({
    integrations: {
      slskd: { enabled: true, url: "http://127.0.0.1:5030", apiKey: "manual-key" },
    },
  });
  const status = await deps.getManagedSlskdStatus();
  assert.equal(status.supported, false);
  await assert.rejects(
    () => deps.setupManagedSlskd({ username: "leekelly", password: "secret" }),
    /can't set up slskd on this server/,
  );
  await assert.rejects(() => deps.uninstallManagedSlskd(), /can't set up slskd on this server/);
  await assert.rejects(() => deps.rotateManagedSlskdApiKey(), /can't set up slskd on this server/);
  await assert.rejects(
    () => deps.switchManagedSlskdToManual(),
    /can't set up slskd on this server/,
  );

  process.env.AURRAL_MANAGED_SLSKD = "1";
  await assert.rejects(() => deps.uninstallManagedSlskd(), /not configured in managed mode/);
  await assert.rejects(() => deps.rotateManagedSlskdApiKey(), /not configured in managed mode/);
  await assert.rejects(() => deps.switchManagedSlskdToManual(), /not configured in managed mode/);
  assert.equal(deps.dbOps.getSettings().integrations?.slskd?.url, "http://127.0.0.1:5030");
  assert.equal(deps.dbOps.getSettings().integrations?.slskd?.apiKey, "manual-key");
});

test("syncManagedShareMirror enforces indexed audio, symlink safety, ownership markers, and cross-volume mirrors", async () => {
  const libraryRoot = path.join(
    isolatedState.dataDir,
    ".config",
    "Aurral",
    "server",
    "downloads",
    "aurral",
  );
  const outsideDir = path.join(isolatedState.dataDir, "outside-secret");
  tempDirs.push(path.join(isolatedState.dataDir, ".config"), outsideDir);

  const flacPath = path.join(libraryRoot, "Radiohead", "OK Computer", "01 Airbag.flac");
  const mp3Path = path.join(libraryRoot, "R.E.M.", "02 Song.MP3");
  const unindexedFlac = path.join(libraryRoot, "Radiohead", "OK Computer", "02 Paranoid.flac");
  const extensionlessSecret = path.join(libraryRoot, "credentials");
  const pdfPath = path.join(libraryRoot, "tax-return.pdf");
  const envPath = path.join(libraryRoot, ".env");
  const stagingFlac = path.join(libraryRoot, "_staging", "tmp.flac");
  const hiddenDirFlac = path.join(libraryRoot, ".hidden", "secret.flac");
  const outsideAudio = path.join(outsideDir, "01 Airbag.flac");

  for (const file of [
    flacPath,
    mp3Path,
    unindexedFlac,
    extensionlessSecret,
    pdfPath,
    envPath,
    stagingFlac,
    hiddenDirFlac,
    outsideAudio,
  ]) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "data", "utf8");
  }

  const savedFolder = await deps.saveAppSettings({ downloadFolderPath: libraryRoot });
  assert.equal("error" in savedFolder, false);

  indexLibraryFile("track:flac", flacPath);
  indexLibraryFile("track:mp3", mp3Path);
  indexLibraryFile("track:credentials", extensionlessSecret);
  indexLibraryFile("track:staging", stagingFlac);
  indexLibraryFile("track:hidden", hiddenDirFlac);

  const synced = await deps.syncManagedShareMirror();
  assert.equal(synced.linked, 2);
  assert.equal(synced.skippedFiles, 0);
  assert.equal(synced.changed, true);
  assert.deepEqual(listRelativeFiles(synced.shareDir), [
    "R.E.M./02 Song.MP3",
    "Radiohead/OK Computer/01 Airbag.flac",
  ]);

  const srcStat = fs.lstatSync(flacPath);
  const dstStat = fs.lstatSync(
    path.join(synced.shareDir, "Radiohead", "OK Computer", "01 Airbag.flac"),
  );
  assert.equal(dstStat.ino, srcStat.ino);
  assert.equal(dstStat.dev, srcStat.dev);

  const unchanged = await deps.syncManagedShareMirror();
  assert.equal(unchanged.changed, false);
  assert.equal(unchanged.fingerprint, synced.fingerprint);

  await writeFile(flacPath, "DATA", "utf8");
  const futureTime = new Date(Date.now() + 10_000);
  await utimes(flacPath, futureTime, futureTime);
  const afterInPlaceEdit = await deps.syncManagedShareMirror();
  assert.notEqual(afterInPlaceEdit.fingerprint, synced.fingerprint);

  const volumeContainer = path.join(libraryRoot, ".aurral-slskd-shared");
  const unmanagedFile = path.join(volumeContainer, "keep.txt");
  await mkdir(volumeContainer, { recursive: true });
  await writeFile(unmanagedFile, "user-owned", "utf8");
  const unmanagedSync = await deps.syncManagedShareMirror({
    volumeId: (targetPath) => (targetPath.startsWith(libraryRoot) ? 2 : 1),
  });
  assert.equal(unmanagedSync.linked, 0);
  assert.equal(unmanagedSync.skippedFiles, 2);
  assert.equal(fs.readFileSync(unmanagedFile, "utf8"), "user-owned");

  await rm(volumeContainer, { recursive: true, force: true });
  await symlink(outsideDir, volumeContainer);
  const symlinkDestSync = await deps.syncManagedShareMirror({
    volumeId: (targetPath) => (targetPath.startsWith(libraryRoot) ? 2 : 1),
  });
  assert.equal(symlinkDestSync.linked, 0);
  assert.equal(symlinkDestSync.skippedFiles, 2);
  assert.equal(fs.existsSync(outsideAudio), true);

  await rm(volumeContainer, { force: true });
  const crossVolume = await deps.syncManagedShareMirror({
    volumeId: (targetPath) => (targetPath.startsWith(libraryRoot) ? 2 : 1),
  });
  const expectedVolumeFilesDir = path.join(volumeContainer, "files");
  assert.equal(crossVolume.linked, 2);
  assert.equal(crossVolume.skippedFiles, 0);
  assert.deepEqual(crossVolume.shareDirs, [expectedVolumeFilesDir]);
  assert.deepEqual(listRelativeFiles(expectedVolumeFilesDir), [
    "R.E.M./02 Song.MP3",
    "Radiohead/OK Computer/01 Airbag.flac",
  ]);

  const libraryAlias = path.join(isolatedState.dataDir, "library-alias");
  tempDirs.push(libraryAlias);
  await symlink(libraryRoot, libraryAlias);
  await deps.saveAppSettings({ downloadFolderPath: libraryAlias });
  const aliasedCrossVolume = await deps.syncManagedShareMirror({
    volumeId: (targetPath) =>
      targetPath.startsWith(libraryRoot) || targetPath.startsWith(libraryAlias) ? 2 : 1,
  });
  assert.equal(fs.existsSync(expectedVolumeFilesDir), true);
  assert.equal(aliasedCrossVolume.linked, 0);
  await deps.saveAppSettings({ downloadFolderPath: libraryRoot });

  const albumDir = path.join(libraryRoot, "Radiohead", "OK Computer");
  await rm(albumDir, { recursive: true, force: true });
  await symlink(outsideDir, albumDir);
  const afterSymlinkSwap = await deps.syncManagedShareMirror();
  assert.equal(afterSymlinkSwap.linked, 1);
  assert.deepEqual(listRelativeFiles(afterSymlinkSwap.shareDir), ["R.E.M./02 Song.MP3"]);
  assert.equal(fs.existsSync(volumeContainer), false);

  deps.mediaStore.markLibraryMediaFilesUnavailable("aurral", [flacPath, mp3Path]);
  const pruned = await deps.syncManagedShareMirror();
  assert.equal(pruned.linked, 0);
  assert.deepEqual(listRelativeFiles(pruned.shareDir), []);

  await deps.saveAppSettings({ downloadFolderPath: "" });
});

test("managed slskd setup, scan retry on busy/fault/idle-not-ready, startup force-scan, updateOnly, and uninstall lifecycle", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "aurral-managed-slskd-"));
  tempDirs.push(tempDir);
  const { scriptPath, stateFile, controlFile } = await createFakeSlskd(tempDir);

  process.env.AURRAL_MANAGED_SLSKD = "1";
  process.env.AURRAL_MANAGED_SLSKD_BIN = scriptPath;

  const initial = await deps.getManagedSlskdStatus();
  assert.equal(initial.supported, true);
  assert.equal(initial.promptDismissed, false);

  deps.dismissManagedSlskdPrompt();
  assert.equal((await deps.getManagedSlskdStatus()).promptDismissed, true);

  const status = await deps.setupManagedSlskd({ username: "leekelly", password: "my-password" });
  assert.equal(status.mode, "managed");
  assert.equal(status.enabled, true);
  assert.equal(status.status, "running");
  assert.equal(status.connected, true);
  assert.equal(status.loggedIn, true);
  assert.equal(status.version, "0.26.2");
  assert.equal(status.username, "leekelly");
  assert.equal(status.skippedFiles, 0);
  assert.ok((status.sharedFolders ?? 0) >= 1);

  const readState = () =>
    JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
      args: string[];
      shared: string[];
      forceShareScan: boolean;
      username: string;
      password: string;
      hasWebOverride: boolean;
      rescanCount: number;
    };

  const launched = readState();
  assert.equal(launched.username, "leekelly");
  assert.equal(launched.password, "my-password");
  assert.equal(launched.hasWebOverride, true);
  assert.ok(launched.args.includes("--headless"));
  assert.ok(launched.args.includes("127.0.0.1"));
  assert.equal(launched.forceShareScan, true);
  assert.deepEqual(launched.shared, [deps.managedSlskdShareDir()]);

  const publicSettings = deps.readAppSettings();
  assert.equal("password" in (publicSettings.integrations?.slskd || {}), false);
  assert.equal(deps.dbOps.getSettings().integrations?.slskd?.password, "my-password");

  const saved = await deps.saveAppSettings({
    integrations: { slskd: { priority: 15, albumPriority: 25, enabled: true } },
  });
  assert.equal("error" in saved, false);
  assert.equal(deps.dbOps.getSettings().integrations?.slskd?.password, "my-password");
  assert.equal(deps.dbOps.getSettings().integrations?.slskd?.mode, "managed");
  assert.equal(deps.dbOps.getSettings().integrations?.slskd?.albumPriority, 25);

  const clearedAlbumPriority = await deps.saveAppSettings({
    integrations: { slskd: { albumPriority: null } },
  });
  assert.equal("error" in clearedAlbumPriority, false);
  assert.equal(deps.dbOps.getSettings().integrations?.slskd?.albumPriority, undefined);

  await writeFile(controlFile, JSON.stringify({ scanning: true, ready: false }), "utf8");
  const whileBusy = await deps.rescanManagedSlskdShares();
  assert.equal(whileBusy.scanningShares, true);
  assert.equal(readState().rescanCount, 0);

  await writeFile(
    controlFile,
    JSON.stringify({ scanning: false, ready: true, onPut: { scanning: false, faulted: true } }),
    "utf8",
  );
  await deps.rescanManagedSlskdShares();
  assert.equal(readState().rescanCount, 1);

  await writeFile(controlFile, JSON.stringify({ scanning: false, ready: true }), "utf8");
  assert.equal(await deps.pollManagedSlskdRescanForTests(), true);
  assert.equal(readState().rescanCount, 2);

  await writeFile(
    controlFile,
    JSON.stringify({ scanning: false, ready: true, onPut: { scanning: true, ready: false } }),
    "utf8",
  );
  await deps.rescanManagedSlskdShares();
  assert.equal(readState().rescanCount, 3);
  await writeFile(controlFile, JSON.stringify({ scanning: false, faulted: true }), "utf8");
  assert.equal(await deps.pollManagedSlskdRescanForTests(), false);
  await writeFile(controlFile, JSON.stringify({ scanning: false, ready: true }), "utf8");
  assert.equal(await deps.pollManagedSlskdRescanForTests(), true);
  assert.equal(readState().rescanCount, 4);

  await writeFile(
    controlFile,
    JSON.stringify({ scanning: false, ready: false, faulted: false, cancelled: false }),
    "utf8",
  );
  await deps.rescanManagedSlskdShares();
  assert.equal(readState().rescanCount, 4);
  await writeFile(
    controlFile,
    JSON.stringify({
      scanning: false,
      ready: false,
      faulted: false,
      cancelled: false,
      onPut: { scanning: false, ready: true },
    }),
    "utf8",
  );
  assert.equal(await deps.pollManagedSlskdRescanForTests(), true);
  assert.equal(readState().rescanCount, 5);

  await deps.saveAppSettings({ integrations: { slskd: { enabled: false } } });
  await deps.syncManagedSlskd();
  const afterDisable = await deps.getManagedSlskdStatus();
  assert.equal(afterDisable.enabled, false);
  assert.equal(afterDisable.status, "stopped");

  const updatedDisabled = await deps.setupManagedSlskd({
    username: "leekelly2",
    password: "new-password",
    updateOnly: true,
  });
  assert.equal(updatedDisabled.enabled, false);
  assert.equal(updatedDisabled.status, "stopped");
  assert.equal(updatedDisabled.username, "leekelly2");
  assert.equal(deps.dbOps.getSettings().integrations?.slskd?.password, "new-password");

  await deps.saveAppSettings({ integrations: { slskd: { enabled: true } } });
  await deps.syncManagedSlskd();
  assert.equal(readState().forceShareScan, false);

  await deps.saveAppSettings({ integrations: { slskd: { enabled: false } } });
  await deps.syncManagedSlskd();
  const [activeDownloadRoot] = await deps.resolveManagedShareDirs();
  const offlineTrack = path.join(activeDownloadRoot!, "Artist", "Album", "01 Offline.flac");
  await mkdir(path.dirname(offlineTrack), { recursive: true });
  await writeFile(offlineTrack, "data", "utf8");
  indexLibraryFile("track:offline", offlineTrack);

  await deps.saveAppSettings({ integrations: { slskd: { enabled: true } } });
  await deps.syncManagedSlskd();
  assert.equal(readState().forceShareScan, true);

  const updatedEnabled = await deps.setupManagedSlskd({
    username: "leekelly3",
    password: "third-password",
    updateOnly: true,
  });
  assert.equal(updatedEnabled.enabled, true);
  assert.equal(updatedEnabled.status, "running");
  assert.equal(readState().username, "leekelly3");

  const manual = await deps.switchManagedSlskdToManual();
  assert.equal(manual.mode, "external");
  assert.equal(manual.enabled, false);
  assert.equal(manual.status, "stopped");
  assert.equal(deps.dbOps.getSettings().integrations?.slskd?.password, "");

  await deps.setupManagedSlskd({ username: "leekelly", password: "my-password" });
  const uninstalled = await deps.uninstallManagedSlskd();
  assert.equal(uninstalled.enabled, false);
  assert.equal(uninstalled.username, "");
  assert.equal(fs.existsSync(path.join(isolatedState.dataDir, "slskd")), false);
});

test("managed slskd rotates the active key, ignores stale settings and stays off when disabled", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "aurral-slskd-key-"));
  tempDirs.push(dir);
  process.env.AURRAL_MANAGED_SLSKD = "1";
  process.env.AURRAL_MANAGED_SLSKD_BIN = (await createFakeSlskd(dir)).scriptPath;
  await deps.setupManagedSlskd({ username: "listener", password: "secret" });
  const connection = () => deps.readAppSettings().integrations.slskd;
  const original = connection();
  assert.ok(original?.apiKey);
  const status = await deps.rotateManagedSlskdApiKey();
  assert.equal(status.connected, true);
  const rotated = connection();
  assert.ok(rotated?.apiKey && rotated.url);
  assert.notEqual(rotated.apiKey, original.apiKey);
  const probe = (apiKey: string) =>
    fetch(`${rotated.url}/api/v0/application`, { headers: { "X-API-Key": apiKey } });
  assert.equal((await probe(original.apiKey)).status, 401);
  assert.equal((await probe(rotated.apiKey)).status, 200);

  await deps.saveAppSettings({ integrations: { slskd: { ...original, enabled: false } } });
  await deps.syncManagedSlskd();
  assert.equal(connection()?.apiKey, rotated.apiKey);
  const disabled = await deps.rotateManagedSlskdApiKey();
  assert.equal(disabled.status, "stopped");
  assert.equal(disabled.enabled, false);
  const pending = connection()?.apiKey;
  assert.ok(pending && pending !== rotated.apiKey);
  await deps.saveAppSettings({ integrations: { slskd: { enabled: true } } });
  await deps.syncManagedSlskd();
  assert.equal(connection()?.apiKey, pending);
  assert.equal((await deps.getManagedSlskdStatus()).connected, true);
  await deps.uninstallManagedSlskd();
});

test("managed slskd checks GitHub for updates and upgrades cleanly without dropping running process on checksum failure", async () => {
  process.env.AURRAL_MANAGED_SLSKD = "1";
  delete process.env.AURRAL_MANAGED_SLSKD_BIN;
  const asset = deps.managedSlskdAsset();
  assert.ok(asset, "current test platform should have a managed slskd asset");

  const buildFakeSlskdScript = (version: string) => `#!${process.execPath}
import http from "node:http";
const args = process.argv.slice(2);
const portIndex = args.indexOf("--http-port");
const port = Number(portIndex >= 0 ? args[portIndex + 1] : 0);
const apiKey = process.env.SLSKD_API_KEY || "";
const server = http.createServer((req, res) => {
  if (req.headers["x-api-key"] !== apiKey) { res.writeHead(401); res.end(); return; }
  res.writeHead(200, { "Content-Type": "application/json" });
  if (req.url === "/api/v0/application") {
    res.end(JSON.stringify({
      version: { current: ${JSON.stringify(`${version}.0`)} },
      server: { state: "Connected, LoggedIn", isConnected: true, isLoggedIn: true },
      shares: { files: 0, directories: 0, scanning: false, ready: true },
    }));
    return;
  }
  res.end(JSON.stringify({ local: [] }));
});
server.listen(port, "127.0.0.1");
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`;

  const oldBinPath = deps.managedSlskdBinaryPath("0.26.2");
  await mkdir(path.dirname(oldBinPath), { recursive: true });
  await writeFile(oldBinPath, buildFakeSlskdScript("0.26.2"), "utf8");
  await chmod(oldBinPath, 0o755);

  const initial = await deps.setupManagedSlskd({ username: "leekelly", password: "my-password" });
  assert.equal(initial.status, "running");
  assert.equal(initial.version, "0.26.2");
  assert.equal(initial.updateAvailable, false);

  const buildZip = async (scriptBody: string) => {
    const stage = await mkdtemp(path.join(os.tmpdir(), "aurral-slskd-zip-"));
    tempDirs.push(stage);
    const exeSrc = path.join(stage, asset.executable);
    await writeFile(exeSrc, scriptBody, "utf8");
    const plan = await planZip([{ name: asset.executable, path: exeSrc }]);
    const chunks: Uint8Array[] = [];
    for await (const chunk of zipStream(plan)) {
      if (chunk instanceof Uint8Array) chunks.push(chunk);
    }
    const buffer = Buffer.concat(chunks);
    return { buffer, digest: createHash("sha256").update(buffer).digest("hex") };
  };

  const brokenZip = await buildZip(
    "#!/usr/bin/env node\nconsole.error('boom');\nprocess.exit(1);\n",
  );
  const goodZip = await buildZip(buildFakeSlskdScript("0.26.3"));
  const newAssetName = `slskd-0.26.3-${asset.suffix}.zip`;
  const downloadUrl = `https://github.com/slskd/slskd/releases/download/0.26.3/${newAssetName}`;

  let servedZip = goodZip.buffer;
  let servedDigest = `sha256:${"0".repeat(64)}`;
  const realFetch = globalThis.fetch;
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === "https://api.github.com/repos/slskd/slskd/releases/latest") {
      return new Response(
        JSON.stringify({
          tag_name: "0.26.3",
          html_url: "https://github.com/slskd/slskd/releases/tag/0.26.3",
          assets: [{ name: newAssetName, browser_download_url: downloadUrl, digest: servedDigest }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === downloadUrl) {
      return new Response(servedZip, { status: 200 });
    }
    return realFetch(input, init);
  });

  try {
    await deps.checkManagedSlskdUpdate();
    const available = deps.getManagedSlskdAvailableUpdate();
    assert.deepEqual(available, {
      current: "0.26.2",
      latest: "0.26.3",
      url: "https://github.com/slskd/slskd/releases/tag/0.26.3",
    });

    const beforeUpdate = await deps.getManagedSlskdStatus();
    assert.equal(beforeUpdate.updateAvailable, true);
    assert.equal(beforeUpdate.latestVersion, "0.26.3");

    await assert.rejects(() => deps.updateManagedSlskd(), /checksum/i);
    const stillRunning = await deps.getManagedSlskdStatus();
    assert.equal(stillRunning.status, "running");
    assert.equal(stillRunning.version, "0.26.2");

    servedZip = brokenZip.buffer;
    servedDigest = `sha256:${brokenZip.digest}`;
    await assert.rejects(() => deps.updateManagedSlskd(), {
      message: process.platform === "win32" ? /^slskd exited right after starting\./ : /boom/i,
    });
    const rolledBack = await deps.getManagedSlskdStatus();
    assert.equal(rolledBack.status, "running");
    assert.equal(rolledBack.version, "0.26.2");
    assert.equal(rolledBack.updateAvailable, true);

    servedZip = goodZip.buffer;
    servedDigest = `sha256:${goodZip.digest}`;
    const afterUpdate = await deps.updateManagedSlskd();
    assert.equal(afterUpdate.status, "running");
    assert.equal(afterUpdate.version, "0.26.3");
    assert.equal(afterUpdate.updateAvailable, false);
    assert.equal(deps.getManagedSlskdAvailableUpdate(), null);
    assert.equal(fs.existsSync(path.dirname(oldBinPath)), false);
  } finally {
    fetchSpy.mockRestore();
  }
});
