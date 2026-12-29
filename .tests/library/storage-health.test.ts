import { requireFixture } from "../playlists/fixtures.ts";
import { test, beforeEach, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";
import fs from "fs/promises";
import path from "path";

import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  createMockHttpServer,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const previousFileBrowseRoots = process.env.FILE_BROWSE_ROOTS;
const previousPathMappings = process.env.PATH_MAPPINGS;

const [isolatedState, { db }, { dbOps }, { runStorageHealthCheck, getStorageHealthSnapshot }] =
  await setupIsolatedBackend(
    "storage-health",
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/db/helpers/index.ts"),
    () => import("../../backend/services/storageHealthService.ts"),
  );

beforeEach(async () => {
  await resetDatabase(db);
  const { downloadTracker } =
    await import("../../backend/services/downloadJobs/downloadTracker.ts");
  downloadTracker.clearAll();
  const downloadFolder = process.env.LIBRARY_FOLDER;
  await fs.mkdir(downloadFolder!, { recursive: true });
  process.env.FILE_BROWSE_ROOTS = downloadFolder;
  delete process.env.PATH_MAPPINGS;
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    integrations: {},
    pathMappings: [],
    downloadFolderPath: downloadFolder,
  });
});

afterAll(async () => {
  if (previousFileBrowseRoots === undefined) {
    delete process.env.FILE_BROWSE_ROOTS;
  } else {
    process.env.FILE_BROWSE_ROOTS = previousFileBrowseRoots;
  }
  if (previousPathMappings === undefined) {
    delete process.env.PATH_MAPPINGS;
  } else {
    process.env.PATH_MAPPINGS = previousPathMappings;
  }
  await cleanupIsolatedState(isolatedState);
});

test("runStorageHealthCheck passes when downloads folder is writable", async () => {
  const result = await runStorageHealthCheck();
  const downloads = result.sections.find((section) => section.id === "downloads");
  assert.ok(downloads);
  assert.equal(downloads.status, "pass");
  assert.equal(result.ok, true);
});

test("a saved health check Aurral can't read counts as no check", async () => {
  dbOps.setJSONSetting("storageHealthSnapshot", { checkedAt: "yesterday", sections: "none" });
  assert.equal(getStorageHealthSnapshot(), null);

  const result = await runStorageHealthCheck({ force: true });
  assert.deepEqual(getStorageHealthSnapshot(), result);
});

test("runStorageHealthCheck fails when a path mapping local folder is missing", async () => {
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    pathMappings: [
      {
        source: "slskd",
        remote: "/mnt/music",
        local: path.join(isolatedState.baseDir, "missing-mapped-music"),
      },
    ],
  });

  const result = await runStorageHealthCheck();
  const mappings = result.sections.find((section) => section.id === "path-mappings");
  assert.ok(mappings);
  assert.equal(mappings.status, "fail");
  assert.equal(result.ok, false);
});

test("runStorageHealthCheck skips optional integrations when unset", async () => {
  const result = await runStorageHealthCheck();
  const slskd = result.sections.find((section) => section.id === "slskd");
  const nativePlayback = result.sections.find((section) => section.id === "native-playback");
  assert.equal(slskd?.status, "skip");
  assert.equal(nativePlayback?.status, "warn");
  assert.ok(nativePlayback?.steps[0]?.fix);
});

test("native playback passes when any available file is readable", async () => {
  const {
    linkLibraryAlbumTrack,
    upsertLibraryAlbum,
    upsertLibraryArtist,
    upsertLibraryMediaFile,
    upsertLibraryTrack,
  } = await import("../../backend/services/libraryMediaStore.ts");
  const artist = upsertLibraryArtist({
    identityKey: "storage-health:artist",
    name: "Storage Artist",
  });
  const album = upsertLibraryAlbum({
    identityKey: "storage-health:album",
    artistId: artist.id,
    title: "Storage Album",
    albumArtist: artist.name,
  });
  const track = upsertLibraryTrack({
    identityKey: "storage-health:track",
    title: "Storage Track",
    artistName: artist.name,
  });
  linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  const readablePath = path.join(requireFixture(process.env.LIBRARY_FOLDER), "1-readable.flac");
  await fs.writeFile(readablePath, "audio");
  upsertLibraryMediaFile({
    trackId: track.id,
    source: "readonly",
    path: path.join(requireFixture(process.env.LIBRARY_FOLDER), "0-stale.flac"),
    available: true,
  });
  upsertLibraryMediaFile({
    trackId: track.id,
    source: "aurral",
    path: readablePath,
    available: true,
  });

  const result = await runStorageHealthCheck({ force: true });
  const nativePlayback = result.sections.find((section) => section.id === "native-playback");
  assert.equal(nativePlayback?.status, "pass");
});

test("runStorageHealthCheck does not warn about preferred shared-root conventions", async () => {
  const unrelatedBrowseRoot = path.join(isolatedState.baseDir, "browse-only");
  await fs.mkdir(unrelatedBrowseRoot, { recursive: true });
  process.env.FILE_BROWSE_ROOTS = unrelatedBrowseRoot;

  const result = await runStorageHealthCheck({ force: true });
  const volume = result.sections.find((section) => section.id === "volume");
  const downloads = result.sections.find((section) => section.id === "downloads");

  assert.equal(volume?.status, "pass");
  assert.equal(downloads?.status, "pass");
  assert.equal(
    downloads?.steps.some((step) => step.id === "shared-root"),
    false,
  );
});

test("passing checks never include remediation text", async () => {
  const result = await runStorageHealthCheck({ force: true });
  const passingSteps = result.sections
    .flatMap((section) => section.steps || [])
    .filter((step) => step.status === "pass");

  assert.ok(passingSteps.length > 0);
  assert.equal(
    passingSteps.some((step) => Boolean(step.fix)),
    false,
  );
});

test("NZBGet health verifies the real Aurral transfer instead of filesystem identity", async (t: import("vite-plus/test").TestContext) => {
  const completedPath = path.join(isolatedState.baseDir, "nzbget-complete");
  await fs.mkdir(completedPath, { recursive: true });
  const server = await createMockHttpServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const method = JSON.parse(body || "{}").method;
      const result = method === "version" ? "24.1" : method === "config" ? [] : {};
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
    });
  });
  t.onTestFinished(server.close);
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    integrations: {
      ...dbOps.getSettings().integrations,
      nzbget: {
        enabled: true,
        url: server.url,
        completedPath,
      },
    },
  });

  const result = await runStorageHealthCheck({ force: true });
  const nzbget = result.sections.find((section) => section.id === "nzbget");
  const transfer = nzbget?.steps.find((step) => step.id === "transfer");

  assert.equal(nzbget?.status, "pass");
  assert.equal(transfer?.status, "pass");
  assert.match(transfer?.detail || "", /verified (atomic move|copy and delete)/i);
  assert.equal(
    nzbget?.steps.some((step) => step.id === "same-filesystem"),
    false,
  );
  assert.equal(
    nzbget?.steps.some((step) => step.id === "sample-file"),
    false,
  );
  assert.deepEqual(await fs.readdir(completedPath), []);
});

test("SABnzbd health checks the configured category folder", async (t: import("vite-plus/test").TestContext) => {
  const categoryDir = path.join(isolatedState.baseDir, "sab-music");
  await fs.mkdir(categoryDir, { recursive: true });
  const config = {
    categories: [{ name: "music", dir: categoryDir }],
    misc: { complete_dir: path.join(isolatedState.baseDir, "unmounted-sab") },
  };
  const server = await createMockHttpServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ version: "5.2.0", config }));
  });
  t.onTestFinished(server.close);
  const sabnzbd = { enabled: true, url: server.url, apiKey: "test", category: "music" };
  dbOps.updateSettings({ integrations: { sabnzbd } });
  const { sections } = await runStorageHealthCheck({ force: true });
  const section = sections.find((item) => item.id === "sabnzbd");
  const readable = section?.steps.find((step) => step.id === "path-readable");
  assert.deepEqual([readable?.status, readable?.detail], ["pass", categoryDir]);
});

test("download-client health fails when the reported path cannot perform a transfer", async (t: import("vite-plus/test").TestContext) => {
  const completedPath = path.join(isolatedState.baseDir, "not-a-completed-directory");
  await fs.writeFile(completedPath, "readable but not transferable");
  const server = await createMockHttpServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const method = JSON.parse(body || "{}").method;
      const result = method === "version" ? "24.1" : method === "config" ? [] : {};
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
    });
  });
  t.onTestFinished(server.close);
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    integrations: {
      ...dbOps.getSettings().integrations,
      nzbget: { enabled: true, url: server.url, completedPath },
    },
  });

  const result = await runStorageHealthCheck({ force: true });
  const nzbget = result.sections.find((section) => section.id === "nzbget");
  const transfer = nzbget?.steps.find((step) => step.id === "transfer");

  assert.equal(nzbget?.status, "fail");
  assert.equal(transfer?.status, "fail");
  assert.match(transfer?.detail || "", /(ENOTDIR|not a directory)/i);
});

test("slskd missing-path remediation points to slskd rather than a nonexistent Aurral field", async (t: import("vite-plus/test").TestContext) => {
  const server = await createMockHttpServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    if (request.url?.startsWith("/api/v0/application")) {
      response.end(JSON.stringify({ server: { state: "Connected", isConnected: true } }));
      return;
    }
    response.end(JSON.stringify({ directories: {} }));
  });
  t.onTestFinished(server.close);
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    integrations: {
      ...dbOps.getSettings().integrations,
      slskd: { enabled: true, url: server.url, apiKey: "test-key" },
    },
  });

  const result = await runStorageHealthCheck({ force: true });
  const slskd = result.sections.find((section) => section.id === "slskd");
  const configured = slskd?.steps.find((step) => step.id === "path-reported");

  assert.equal(configured?.status, "warn");
  assert.match(configured?.fix || "", /configure.*slskd/i);
  assert.doesNotMatch(configured?.fix || "", /Settings .* Download Clients .* slskd/i);
});

test("slskd that hides its settings from the API key fails with the key role fix", async (t: import("vite-plus/test").TestContext) => {
  const server = await createMockHttpServer((request, response) => {
    if (request.url?.startsWith("/api/v0/options")) {
      response.writeHead(403);
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ server: { state: "Connected, LoggedIn", isLoggedIn: true } }));
  });
  t.onTestFinished(server.close);
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    integrations: {
      ...dbOps.getSettings().integrations,
      slskd: { enabled: true, url: server.url, apiKey: "test-key" },
    },
  });

  const result = await runStorageHealthCheck({ force: true });
  const slskd = result.sections.find((section) => section.id === "slskd");
  const reported = slskd?.steps.find((step) => step.id === "path-reported");

  assert.equal(slskd?.status, "fail");
  assert.equal(reported?.status, "fail");
  assert.match(reported?.fix || "", /administrator role/);
});
