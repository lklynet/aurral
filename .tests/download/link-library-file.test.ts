import { test, beforeAll, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { listen, signedInAs } from "../helpers/honoApp.ts";

import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { dbOps },
  libraryStore,
  { downloadTracker },
  { downloadWorker },
  { api },
] = await setupIsolatedBackend(
  "link-library-file",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
  () => import("../../backend/routes/api.ts"),
);

const server = await listen(
  signedInAs({ id: 1, username: "test", role: "admin", permissions: {} }).route("/api", api),
);
const address = server.address();
assert.ok(address && typeof address !== "string");
const baseUrl = `http://127.0.0.1:${address.port}`;

const managedRoot = path.join(isolatedState.baseDir, "managed");
const originalSettings = dbOps.getSettings();
const originalWorkerStart = downloadWorker.start;

beforeAll(async () => {
  await fs.mkdir(managedRoot, { recursive: true });
  downloadWorker.start = async () => {};
});

beforeEach(() => {
  downloadTracker.clearAll();
  resetDatabase(db);
  dbOps.updateSettings({ ...originalSettings, downloadFolderPath: managedRoot });
});

afterAll(async () => {
  downloadWorker.start = originalWorkerStart;
  dbOps.updateSettings(originalSettings);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await cleanupIsolatedState(isolatedState);
});

async function addLibraryFile(artistName: string, albumTitle: string, title: string) {
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: `name:${artistName}`,
    name: artistName,
  });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: `album:${artistName}:${albumTitle}`,
    artistId: artist.id,
    title: albumTitle,
  });
  const track = libraryStore.upsertLibraryTrack({
    identityKey: `track:${artistName}:${title}`,
    title,
    artistName,
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  const filePath = path.join(managedRoot, artistName, albumTitle, `${title}.flac`);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, "audio");
  libraryStore.upsertLibraryMediaFile({
    scanId: undefined,
    trackId: track.id,
    albumId: album.id,
    source: "aurral",
    path: filePath,
    quality: { format: "flac", sampleRate: 44100, bitsPerSample: 16 },
  });
  return filePath;
}

function addFailedJob(trackName: string) {
  const jobId = downloadTracker.addJob({ artistName: "Link Artist", trackName }, "library");
  assert.ok(jobId != null);
  downloadTracker.setFailed(jobId, "No matching source result");
  return jobId;
}

type FileMatch = { fileId: number; title: string; albumTitle: string | null };

const searchFiles = async (jobId: string, q: string) => {
  const response = await fetch(
    `${baseUrl}/api/playlists/jobs/${jobId}/library-files?q=${encodeURIComponent(q)}`,
  );
  assert.equal(response.status, 200);
  return ((await response.json()) as { files: FileMatch[] }).files;
};

const linkFile = (jobId: string, fileId: number) =>
  fetch(`${baseUrl}/api/playlists/jobs/${jobId}/link-file`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ fileId }),
  });

test("links a missing track to a Library file it finds by name", async () => {
  const filePath = await addLibraryFile("Link Artist", "Live Album", "Song One (Live)");
  await addLibraryFile("Other Artist", "Other Album", "Unrelated");
  const jobId = addFailedJob("Song One");

  const files = await searchFiles(jobId, "link song one");
  assert.deepEqual(
    files.map((file) => [file.title, file.albumTitle]),
    [["Song One (Live)", "Live Album"]],
  );
  assert.deepEqual(await searchFiles(jobId, "   "), []);

  const response = await linkFile(jobId, files[0]!.fileId);
  assert.equal(response.status, 200, await response.text());
  const job = downloadTracker.getJob(jobId);
  assert.equal(job?.status, "done");
  assert.equal(job?.finalPath, filePath);
  assert.equal(job?.albumName, "Live Album");
  assert.equal(job?.reusedLibraryFile, true);
});

test("marks Activity History and the album request complete when linking a Library file", async () => {
  await addLibraryFile("Link Artist", "Live Album", "Missing Track");
  const { recordAlbumRequested, recordTrackJobFailed } =
    await import("../../backend/services/aurralHistoryService.ts");
  const { getAurralHistoryRequests } =
    await import("../../backend/services/aurralHistoryRequests.ts");
  const requestGroupId = "album-req-1";
  recordAlbumRequested({
    albumId: "alb-1",
    albumName: "Live Album",
    artistName: "Link Artist",
    artistMbid: "artist-1",
    requestGroupId,
  });
  const jobId = downloadTracker.addJob(
    {
      artistName: "Link Artist",
      albumName: "Live Album",
      trackName: "Missing Track",
      requestGroupId,
    },
    "library",
  );
  assert.ok(jobId);
  downloadTracker.setFailed(jobId, "No matching source result");
  recordTrackJobFailed(downloadTracker.getJob(jobId), "No matching source result");
  const [file] = await searchFiles(jobId, "missing track");
  assert.ok(file);

  const response = await linkFile(jobId, file.fileId);
  assert.equal(response.status, 200, await response.text());

  const history = await getAurralHistoryRequests();
  const trackEntry = history.find((item) => item.jobId === jobId);
  assert.equal(trackEntry?.status, "completed");
  assert.equal(trackEntry?.statusLabel, "Reused");
  assert.equal(dbOps.getAlbumRequestByGroup(requestGroupId)?.statusLabel, "Downloaded");
});

test("replaces stale quality when linking a previously completed track", async () => {
  await addLibraryFile("Link Artist", "Quality Album", "Quality Match");
  const jobId = addFailedJob("Quality Match");
  downloadTracker.setDone(jobId, "/old/track.mp3", null, null, {
    quality: {
      tier: "mp3-320",
      format: "mp3",
      bitrateKbps: 320,
      checkedAt: 1,
      upgradeCheckedAt: 2,
    },
  });
  downloadTracker.setFailed(jobId, "File is missing");
  const [file] = await searchFiles(jobId, "quality match");
  assert.ok(file);

  const response = await linkFile(jobId, file.fileId);
  assert.equal(response.status, 200, await response.text());
  const job = downloadTracker.getJob(jobId);
  assert.equal(job?.qualityTier, "flac-standard");
  assert.equal(job?.qualityFormat, "flac");
  assert.equal(job?.qualityBitrateKbps, null);
  assert.equal(job?.qualitySampleRate, 44100);
  assert.equal(job?.qualityBitDepth, 16);
  assert.ok((job.qualityCheckedAt ?? 0) > 1);
  assert.equal(job.qualityUpgradeCheckedAt, null);
});

test("finds a file under a slightly different name, best match first", async () => {
  await addLibraryFile("The Lanterns", "Night Drive", "Neon Coast");
  await addLibraryFile("The Lanterns", "Night Drive", "Harbor Song");
  await addLibraryFile("Neon Choir", "Hymns", "Morning");
  const jobId = addFailedJob("Neon Coast (Radio Edit)");

  const files = await searchFiles(jobId, "The Lanterns Neon Coast (Radio Edit)");
  assert.equal(files[0]!.title, "Neon Coast");
  assert.deepEqual(
    new Set(files.map((file) => file.title)),
    new Set(["Neon Coast", "Harbor Song", "Morning"]),
  );
});

test("treats LIKE wildcards in a search as text", async () => {
  await addLibraryFile("Link Artist", "Album", "Plain Title");
  const jobId = addFailedJob("Plain Title");
  assert.deepEqual(await searchFiles(jobId, "%"), []);
  assert.deepEqual(await searchFiles(jobId, "_"), []);
});

test("refuses to link a track that is not missing, or a file that is gone", async () => {
  const filePath = await addLibraryFile("Link Artist", "Album", "Kept Song");
  const [file] = await searchFiles(addFailedJob("Kept Song"), "kept song");

  const doneJob = downloadTracker.addJob(
    { artistName: "Link Artist", trackName: "Done" },
    "library",
  );
  assert.ok(doneJob != null);
  downloadTracker.setDone(doneJob, filePath, "Album");
  assert.equal((await linkFile(doneJob, file!.fileId)).status, 409);

  const missingJob = addFailedJob("Kept Song");
  assert.equal((await linkFile(missingJob, 999_999)).status, 404);
  await fs.rm(filePath);
  assert.equal((await linkFile(missingJob, file!.fileId)).status, 409);
  assert.equal(downloadTracker.getJob(missingJob)?.status, "failed");
});

test("standalone linking accepts saved/cancelled tracks but excludes a cancelled album", async () => {
  await addLibraryFile("Link Artist", "Album", "Available");
  const [file] = await searchFiles(addFailedJob("Available"), "available");
  assert.ok(file);
  const saved = downloadTracker.addJob(
    { artistName: "Link Artist", trackName: "Saved" },
    "library",
    { saved: true },
  );
  assert.ok(saved);
  assert.equal((await linkFile(saved, file.fileId)).status, 200);
  const cancelled = downloadTracker.addJob(
    { artistName: "Link Artist", trackName: "Cancelled" },
    "library",
  );
  assert.ok(cancelled);
  downloadTracker.setCancelled(cancelled);
  assert.equal((await linkFile(cancelled, file.fileId)).status, 200);
  const albumJob = downloadTracker.addJob(
    { artistName: "Link Artist", trackName: "Album Cancelled", requestGroupId: "cancelled-album" },
    "library",
  );
  assert.ok(albumJob);
  downloadTracker.setCancelled(albumJob);
  const { cancelDownloadJob } =
    await import("../../backend/services/downloadJobs/downloadCancellation.ts");
  cancelDownloadJob(albumJob);
  assert.equal((await linkFile(albumJob, file.fileId)).status, 409);
});

test("links without waiting for another track's import to finish", async () => {
  await addLibraryFile("Link Artist", "Album", "Quick Link");
  const jobId = addFailedJob("Quick Link");
  const [file] = await searchFiles(jobId, "quick link");
  assert.ok(file);
  const { withDownloadImportLock } =
    await import("../../backend/services/downloadJobs/downloadLocks.ts");

  const response = await withDownloadImportLock("library", () => linkFile(jobId, file.fileId));
  assert.equal(response.status, 200, await response.text());
  assert.equal(downloadTracker.getJob(jobId)?.status, "done");
});

test("refuses to link a track while its cancellation or its playlist's is running", async () => {
  await addLibraryFile("Link Artist", "Album", "Going Away");
  const { cancelDownloadJob, cancelPlaylistDownloadGeneration } =
    await import("../../backend/services/downloadJobs/downloadCancellation.ts");
  const cancelling = addFailedJob("Going Away");
  const [file] = await searchFiles(cancelling, "going away");
  assert.ok(file);
  cancelDownloadJob(cancelling);
  assert.equal((await linkFile(cancelling, file.fileId)).status, 409);
  assert.equal(downloadTracker.getJob(cancelling)?.status, "failed");

  const removedOwner = addFailedJob("Going Away");
  cancelPlaylistDownloadGeneration("library");
  assert.equal((await linkFile(removedOwner, file.fileId)).status, 409);
  assert.equal(downloadTracker.getJob(removedOwner)?.status, "failed");
});

test("refuses to link a cancelled track while a retry is still cleaning it up", async () => {
  await addLibraryFile("Link Artist", "Album", "Retried");
  const jobId = downloadTracker.addJob(
    { artistName: "Link Artist", trackName: "Retried" },
    "library",
  );
  assert.ok(jobId);
  downloadTracker.updateDownloadMetadata(jobId, { downloadSource: "ytdlp" });
  downloadTracker.setCancelled(jobId);
  const [file] = await searchFiles(jobId, "retried");
  assert.ok(file);
  const { retryTrackDownload } = await import("../../backend/services/albumJobs.ts");

  const cleaning = Promise.withResolvers<void>();
  const finishCleanup = Promise.withResolvers<void>();
  const originalRm = fs.rm;
  const rm = vi.spyOn(fs, "rm").mockImplementation(async (target, ...args) => {
    if (String(target).endsWith(jobId)) {
      cleaning.resolve();
      await finishCleanup.promise;
    }
    return originalRm(target, ...args);
  });
  try {
    const retrying = retryTrackDownload(jobId);
    await cleaning.promise;
    assert.equal((await linkFile(jobId, file.fileId)).status, 409);
    finishCleanup.resolve();
    assert.equal((await retrying).status, "pending");
    assert.equal(downloadTracker.getJob(jobId)?.status, "pending");
  } finally {
    finishCleanup.resolve();
    rm.mockRestore();
  }
});
