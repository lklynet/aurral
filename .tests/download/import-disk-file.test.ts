import { test, beforeAll, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { listen, signedInAs } from "../helpers/honoApp.ts";
import { writeFlacFixture } from "../helpers/flacFixture.ts";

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
  "import-disk-file",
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

async function addLibraryFile(
  artistName: string,
  albumTitle: string,
  title: string,
  quality?: { format: string; sampleRate: number; bitsPerSample: number },
) {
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
    ...(quality && { quality }),
  });
  return filePath;
}

function addFailedJob(trackName: string) {
  const jobId = downloadTracker.addJob({ artistName: "Link Artist", trackName }, "library");
  assert.ok(jobId != null);
  downloadTracker.setFailed(jobId, "No matching source result");
  return jobId;
}

const externalRoot = path.join(isolatedState.baseDir, "lidarr-music");

const importFile = (jobId: string, filePath: string) =>
  fetch(`${baseUrl}/api/playlists/jobs/${jobId}/import-file`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: filePath }),
  });

test("imports an audio file from disk for a missing track and keeps the original", async () => {
  const source = path.join(externalRoot, "Link Artist", "Song Two.flac");
  await fs.mkdir(path.dirname(source), { recursive: true });
  await writeFlacFixture(source, { title: "Something Else", artist: "Someone" }, { seconds: 2 });
  await fs.writeFile(path.join(path.dirname(source), "cover.jpg"), "front");
  await fs.writeFile(path.join(path.dirname(source), "back.png"), "back");
  await fs.writeFile(path.join(path.dirname(source), "notes.txt"), "not art");
  const jobId = addFailedJob("Song Two");

  const response = await importFile(jobId, source);
  assert.equal(response.status, 200, await response.text());

  const job = downloadTracker.getJob(jobId);
  assert.equal(job?.status, "done");
  assert.ok(job?.finalPath && job.finalPath !== source, job?.finalPath ?? "no path");
  assert.ok(job.finalPath.startsWith(managedRoot), job.finalPath);
  assert.equal(path.extname(job.finalPath), ".flac");
  await fs.access(job.finalPath);
  await fs.access(source);
  const libraryFolder = path.dirname(job.finalPath);
  assert.equal(await fs.readFile(path.join(libraryFolder, "cover.jpg"), "utf8"), "front");
  assert.equal(await fs.readFile(path.join(libraryFolder, "back.png"), "utf8"), "back");
  await fs.access(path.join(libraryFolder, "notes.txt")).then(
    () => assert.fail("notes.txt was copied"),
    () => {},
  );
  await fs.access(path.join(path.dirname(source), "cover.jpg"));
  const { parseFile } = await import("music-metadata");
  const tags = (await parseFile(job.finalPath)).common;
  assert.equal(tags.title, "Song Two");
  assert.equal(tags.artist, "Link Artist");
});

test("imports audio and artwork into the requested same-titled release folder", async () => {
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "mbid:link-artist",
    mbid: "link-artist",
    name: "Link Artist",
  });
  for (const [group, releaseDate] of [
    ["first", "1994-05-10"],
    ["second", "2001-05-15"],
  ] as const) {
    libraryStore.upsertLibraryAlbum({
      identityKey: `release-group:${group}`,
      releaseGroupMbid: group,
      artistId: artist.id,
      title: "Same Title",
      releaseDate,
      metadata: { librarySource: "aurral" },
    });
  }
  const jobId = downloadTracker.addJob(
    {
      artistName: "Link Artist",
      artistMbid: "link-artist",
      albumName: "Same Title",
      albumMbid: "second",
      trackName: "Second Release",
    },
    "library",
  );
  assert.ok(jobId);
  downloadTracker.setFailed(jobId, "No matching source result");

  const source = path.join(externalRoot, "Second Release", "track.flac");
  await fs.mkdir(path.dirname(source), { recursive: true });
  await writeFlacFixture(source, {}, { seconds: 2 });
  await fs.writeFile(path.join(path.dirname(source), "cover.jpg"), "second cover");

  const response = await importFile(jobId, source);
  assert.equal(response.status, 200, await response.text());
  const finalPath = downloadTracker.getJob(jobId)?.finalPath;
  assert.ok(finalPath);
  const albumFolder = path.join(managedRoot, "Link Artist", "Same Title (2001)");
  assert.equal(path.dirname(finalPath), albumFolder);
  assert.equal(await fs.readFile(path.join(albumFolder, "cover.jpg"), "utf8"), "second cover");
});

test("disk import and Library linking cannot both complete the same track", async () => {
  const source = path.join(externalRoot, "Concurrent.flac");
  await fs.mkdir(externalRoot, { recursive: true });
  await writeFlacFixture(source, {}, { seconds: 2 });
  const libraryFile = await addLibraryFile("Link Artist", "Separate Album", "Concurrent");
  const { id: fileId } = db
    .prepare<[string], { id: number }>("SELECT id FROM library_media_files WHERE path = ?")
    .get(libraryFile)!;
  const jobId = addFailedJob("Concurrent");
  const { runLinkLibraryFile } =
    await import("../../backend/services/downloadJobs/linkLibraryFile.ts");

  const copying = Promise.withResolvers<void>();
  const allowCopy = Promise.withResolvers<void>();
  const checkedFile = Promise.withResolvers<void>();
  const originalCopy = fs.copyFile;
  const originalStat = fs.stat;
  const copy = vi.spyOn(fs, "copyFile").mockImplementation(async (from, ...args) => {
    if (from === source) {
      copying.resolve();
      await allowCopy.promise;
    }
    return originalCopy(from, ...args);
  });
  const stat = vi.spyOn(fs, "stat").mockImplementation(async (...args) => {
    const result = await originalStat(...args);
    if (args[0] === libraryFile) checkedFile.resolve();
    return result;
  });

  const importing = importFile(jobId, source);
  try {
    await Promise.race([
      copying.promise,
      importing.then((response) =>
        assert.fail(`Import finished before copying: ${response.status}`),
      ),
    ]);
    const linking = runLinkLibraryFile(jobId, fileId);
    await checkedFile.promise;
    allowCopy.resolve();
    assert.equal((await importing).status, 200);
    assert.deepEqual(await linking, {
      ok: false,
      status: 409,
      error: "The track changed. Reload and try again.",
    });
    const finalPath = downloadTracker.getJob(jobId)?.finalPath;
    assert.ok(finalPath && finalPath !== libraryFile);
    await fs.access(finalPath);
  } finally {
    allowCopy.resolve();
    await importing.catch(() => {});
    copy.mockRestore();
    stat.mockRestore();
  }
});

test("imports a file for a cancelled track or a track on a cancelled playlist", async () => {
  const source = path.join(externalRoot, "Cancelled.flac");
  await fs.mkdir(externalRoot, { recursive: true });
  await writeFlacFixture(source, {}, { seconds: 2 });
  const jobId = downloadTracker.addJob(
    { artistName: "Link Artist", trackName: "Cancelled" },
    "library",
  );
  assert.ok(jobId != null);
  downloadTracker.setCancelled(jobId);
  const { cancelDownloadJob, cancelPlaylistDownloadGeneration } =
    await import("../../backend/services/downloadJobs/downloadCancellation.ts");
  cancelDownloadJob(jobId);

  const response = await importFile(jobId, source);
  assert.equal(response.status, 200, await response.text());
  assert.equal(downloadTracker.getJob(jobId)?.status, "done");

  const flowJobId = downloadTracker.addJob(
    { artistName: "Link Artist", trackName: "Cancelled Playlist Track" },
    "cancelled-flow",
  );
  assert.ok(flowJobId != null);
  downloadTracker.setFailed(flowJobId, "No matching source result");
  cancelPlaylistDownloadGeneration("cancelled-flow");

  const { importDiskFileToJob } =
    await import("../../backend/services/downloadJobs/importDiskFile.ts");
  const flowResult = await importDiskFileToJob(flowJobId, source);
  assert.equal(flowResult.ok, true);
  assert.equal(downloadTracker.getJob(flowJobId)?.status, "done");

  const cleanupPendingJobId = addFailedJob("Cleanup Pending");
  cancelDownloadJob(cleanupPendingJobId);
  const cleanupPendingResult = await importDiskFileToJob(cleanupPendingJobId, source);
  assert.deepEqual(cleanupPendingResult, {
    ok: false,
    status: 409,
    error: "The track changed. Reload and try again.",
  });
  assert.equal(downloadTracker.getJob(cleanupPendingJobId)?.status, "failed");
});

test("refuses paths that are not audio files Aurral can import", async () => {
  await fs.mkdir(externalRoot, { recursive: true });
  const jobId = addFailedJob("Refused");
  const text = path.join(externalRoot, "notes.txt");
  await fs.writeFile(text, "not audio");
  const fake = path.join(externalRoot, "fake.flac");
  await fs.writeFile(fake, "not audio either");
  const inLibrary = await addLibraryFile("Link Artist", "Album", "Refused");

  assert.equal((await importFile(jobId, "relative/song.flac")).status, 400);
  assert.equal((await importFile(jobId, path.join(externalRoot, "missing.flac"))).status, 404);
  assert.equal((await importFile(jobId, text)).status, 400);
  assert.equal((await importFile(jobId, fake)).status, 409);
  assert.equal((await importFile(jobId, inLibrary)).status, 409);
  assert.equal(downloadTracker.getJob(jobId)?.status, "failed");
});

test("checks a typed path before selecting it for import", async () => {
  const folder = path.join(externalRoot, "looks-like.flac");
  await fs.mkdir(folder, { recursive: true });
  const audio = path.join(folder, "track.flac");
  await writeFlacFixture(audio, {}, { seconds: 2 });
  const jobId = addFailedJob("Typed path");
  const check = (filePath: string) =>
    fetch(
      `${baseUrl}/api/playlists/jobs/${jobId}/disk-files/validate?path=${encodeURIComponent(filePath)}`,
    );

  const rejected = await check(folder);
  assert.equal(rejected.status, 400);
  assert.match(await rejected.text(), /path is a folder/);
  assert.equal((await check(audio)).status, 200);
  assert.equal(downloadTracker.getJob(jobId)?.status, "failed");
});

test("lists folders and audio files under the browse roots", async () => {
  const folder = path.join(externalRoot, "Browse");
  await fs.mkdir(path.join(folder, "Disc 1"), { recursive: true });
  await fs.writeFile(path.join(folder, "02 Track.flac"), "x");
  await fs.writeFile(path.join(folder, "10 Track.mp3"), "x");
  await fs.writeFile(path.join(folder, "cover.jpg"), "x");
  const previousRoots = process.env.FILE_BROWSE_ROOTS;
  process.env.FILE_BROWSE_ROOTS = externalRoot;
  try {
    const jobId = addFailedJob("Browse");
    const response = await fetch(
      `${baseUrl}/api/playlists/jobs/${jobId}/disk-files?path=${encodeURIComponent(folder)}`,
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as { entries: { name: string; kind: string }[] };
    assert.deepEqual(
      body.entries.map((entry) => [entry.kind, entry.name]),
      [
        ["folder", "Disc 1"],
        ["file", "02 Track.flac"],
        ["file", "10 Track.mp3"],
      ],
    );
  } finally {
    if (previousRoots === undefined) delete process.env.FILE_BROWSE_ROOTS;
    else process.env.FILE_BROWSE_ROOTS = previousRoots;
  }
});

test("searches folders and audio files by name below the open folder", async () => {
  const root = path.join(externalRoot, "Search");
  for (const file of [
    "The Lanterns/Night Drive/01 Neon Coast.flac",
    "The Lanterns/Night Drive/02 Harbor Song.flac",
    "The Lanterns/Night Drive/cover.jpg",
    "The Lanterns/Day Trip/01 Morning.flac",
    "The Lanterns/Day Trip/05 Kapow.flac",
    "The Lanterns/Day Trip/06 Power Lines.flac",
    "The Lanterns/Day Trip/07 Pow Pow.flac",
    "Neon Choir/Hymns/Morning.mp3",
    "Café Tacvba/Re/01 Ingrata.flac",
  ]) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), "x");
  }
  const previousRoots = process.env.FILE_BROWSE_ROOTS;
  process.env.FILE_BROWSE_ROOTS = externalRoot;
  try {
    const jobId = addFailedJob("Search");
    const search = async (q: string, folder = root) => {
      const response = await fetch(
        `${baseUrl}/api/playlists/jobs/${jobId}/disk-files/search?path=${encodeURIComponent(folder)}&q=${encodeURIComponent(q)}`,
      );
      assert.equal(response.status, 200);
      const body = (await response.json()) as {
        complete: boolean;
        entries: { name: string; kind: string; location: string; path: string }[];
      };
      assert.equal(body.complete, true);
      return body.entries.map((entry) => [entry.kind, entry.location, entry.name]);
    };

    assert.deepEqual(await search("lanterns NIGHT"), [["folder", "The Lanterns", "Night Drive"]]);
    assert.deepEqual(await search("neon"), [
      ["folder", "", "Neon Choir"],
      ["file", "The Lanterns/Night Drive", "01 Neon Coast.flac"],
    ]);
    assert.deepEqual(await search("morning"), [
      ["file", "The Lanterns/Day Trip", "01 Morning.flac"],
      ["file", "Neon Choir/Hymns", "Morning.mp3"],
    ]);
    assert.deepEqual(await search("pow"), [
      ["file", "The Lanterns/Day Trip", "07 Pow Pow.flac"],
      ["file", "The Lanterns/Day Trip", "06 Power Lines.flac"],
      ["file", "The Lanterns/Day Trip", "05 Kapow.flac"],
    ]);
    assert.deepEqual(await search("cafe"), [["folder", "", "Café Tacvba"]]);
    assert.deepEqual(await search("cover"), []);
    assert.deepEqual(await search("lanterns", path.join(root, "Neon Choir")), []);
  } finally {
    if (previousRoots === undefined) delete process.env.FILE_BROWSE_ROOTS;
    else process.env.FILE_BROWSE_ROOTS = previousRoots;
  }
});

test("disk search surfaces read errors without caching them and stops on abort or budget", async () => {
  const { searchDiskFiles } = await import("../../backend/services/downloadJobs/importDiskFile.ts");
  const root = path.join(externalRoot, "SearchResilience");
  const failingSubfolder = path.join(root, "BrokenAlbum");
  const goodSubfolder = path.join(root, "GoodAlbum");
  await fs.mkdir(failingSubfolder, { recursive: true });
  await fs.mkdir(goodSubfolder, { recursive: true });
  await fs.writeFile(path.join(root, "01 Found.flac"), "x");
  await fs.writeFile(path.join(failingSubfolder, "02 Hidden.flac"), "x");
  await fs.writeFile(path.join(goodSubfolder, "03 Found Sibling.flac"), "x");

  const previousRoots = process.env.FILE_BROWSE_ROOTS;
  process.env.FILE_BROWSE_ROOTS = externalRoot;
  const originalReaddir = fs.readdir.bind(fs);
  try {
    let failRoot = true;
    let failSubfolder = true;
    const readdirSpy = vi.spyOn(fs, "readdir").mockImplementation(((
      target: Parameters<typeof fs.readdir>[0],
      options?: Parameters<typeof fs.readdir>[1],
    ) => {
      if (String(target) === root && failRoot) {
        return Promise.reject(new Error("EIO: storage offline"));
      }
      if (String(target) === failingSubfolder && failSubfolder) {
        return Promise.reject(new Error("EACCES: permission denied"));
      }
      return originalReaddir(target, options as never);
    }) as typeof fs.readdir);

    try {
      await assert.rejects(() => searchDiskFiles(root, "found"), /storage offline/);
      failRoot = false;
      const partial = await searchDiskFiles(root, "found");
      assert.equal(partial.complete, false);
      assert.deepEqual(
        partial.entries.map((entry) => entry.name),
        ["01 Found.flac", "03 Found Sibling.flac"],
      );
      failSubfolder = false;
      const recovered = await searchDiskFiles(root, "hidden");
      assert.equal(recovered.complete, true);
      assert.deepEqual(
        recovered.entries.map((entry) => entry.name),
        ["02 Hidden.flac"],
      );
    } finally {
      readdirSpy.mockRestore();
    }

    const slowDir = path.join(externalRoot, "SearchSlow");
    await fs.mkdir(slowDir, { recursive: true });
    const releaseAbort = Promise.withResolvers<void>();
    const abortStarted = Promise.withResolvers<void>();
    const abortSpy = vi.spyOn(fs, "readdir").mockImplementation(((
      target: Parameters<typeof fs.readdir>[0],
      options?: Parameters<typeof fs.readdir>[1],
    ) => {
      if (String(target) === slowDir) {
        abortStarted.resolve();
        return releaseAbort.promise.then(() => originalReaddir(target, options as never));
      }
      return originalReaddir(target, options as never);
    }) as typeof fs.readdir);

    try {
      const controller = new AbortController();
      const pendingSearch = searchDiskFiles(slowDir, "anything", controller.signal);
      await abortStarted.promise;
      controller.abort();
      const aborted = await pendingSearch;
      assert.equal(aborted.complete, false);
      assert.deepEqual(aborted.entries, []);
    } finally {
      releaseAbort.resolve();
      abortSpy.mockRestore();
    }

    const budgetDir = path.join(externalRoot, "SearchBudget");
    const budgetChild = path.join(budgetDir, "Nested");
    await fs.mkdir(budgetChild, { recursive: true });
    const releaseRootBudget = Promise.withResolvers<void>();
    const rootBudgetStarted = Promise.withResolvers<void>();
    const releaseChildBudget = Promise.withResolvers<void>();
    const childBudgetStarted = Promise.withResolvers<void>();
    const budgetSpy = vi.spyOn(fs, "readdir").mockImplementation(((
      target: Parameters<typeof fs.readdir>[0],
      options?: Parameters<typeof fs.readdir>[1],
    ) => {
      if (String(target) === budgetDir) {
        rootBudgetStarted.resolve();
        return releaseRootBudget.promise.then(() => originalReaddir(target, options as never));
      }
      if (String(target) === budgetChild) {
        childBudgetStarted.resolve();
        return releaseChildBudget.promise.then(() => originalReaddir(target, options as never));
      }
      return originalReaddir(target, options as never);
    }) as typeof fs.readdir);

    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const pendingSearch = searchDiskFiles(budgetDir, "anything");
      await rootBudgetStarted.promise;
      await vi.advanceTimersByTimeAsync(500);
      releaseRootBudget.resolve();
      await childBudgetStarted.promise;
      await vi.advanceTimersByTimeAsync(1_500);
      const timedOut = await pendingSearch;
      assert.equal(timedOut.complete, false);
      assert.deepEqual(timedOut.entries, []);
    } finally {
      vi.useRealTimers();
      releaseRootBudget.resolve();
      releaseChildBudget.resolve();
      budgetSpy.mockRestore();
    }
  } finally {
    if (previousRoots === undefined) delete process.env.FILE_BROWSE_ROOTS;
    else process.env.FILE_BROWSE_ROOTS = previousRoots;
  }
});

test("keeps album art already in the Library folder and skips crowded folders", async () => {
  const { copyAlbumImages } = await import("../../backend/services/downloadJobs/importDiskFile.ts");
  const source = path.join(externalRoot, "Art Source");
  const target = path.join(managedRoot, "Art Target");
  await fs.mkdir(source, { recursive: true });
  await fs.mkdir(target, { recursive: true });
  await fs.writeFile(path.join(source, "cover.jpg"), "new");
  await fs.writeFile(path.join(target, "cover.jpg"), "existing");
  assert.deepEqual(await copyAlbumImages(source, target), []);
  assert.equal(await fs.readFile(path.join(target, "cover.jpg"), "utf8"), "existing");

  const crowded = path.join(externalRoot, "Crowded");
  await fs.mkdir(crowded, { recursive: true });
  for (let index = 0; index < 11; index += 1) {
    await fs.writeFile(path.join(crowded, `image-${index}.jpg`), "x");
  }
  assert.deepEqual(await copyAlbumImages(crowded, target), []);
});

type FileMatch = { fileId: number; title: string; albumTitle: string | null };
const FLAC_CD = { format: "flac", sampleRate: 44100, bitsPerSample: 16 };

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
  const filePath = await addLibraryFile("Link Artist", "Live Album", "Song One (Live)", FLAC_CD);
  await addLibraryFile("Other Artist", "Other Album", "Unrelated", FLAC_CD);
  const jobId = addFailedJob("Song One");

  const files = await searchFiles(jobId, "link song one");
  assert.deepEqual(
    files.map((file) => [file.title, file.albumTitle]),
    [["Song One (Live)", "Live Album"]],
  );
  assert.deepEqual(await searchFiles(jobId, "   "), []);

  assert.ok(files[0]);
  const response = await linkFile(jobId, files[0].fileId);
  assert.equal(response.status, 200, await response.text());
  const job = downloadTracker.getJob(jobId);
  assert.equal(job?.status, "done");
  assert.equal(job?.finalPath, filePath);
  assert.equal(job?.albumName, "Live Album");
  assert.equal(job?.reusedLibraryFile, true);
});

test("marks Activity History and the album request complete when linking a Library file", async () => {
  await addLibraryFile("Link Artist", "Live Album", "Missing Track", FLAC_CD);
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
  await addLibraryFile("Link Artist", "Quality Album", "Quality Match", FLAC_CD);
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
  await addLibraryFile("The Lanterns", "Night Drive", "Neon Coast", FLAC_CD);
  await addLibraryFile("The Lanterns", "Night Drive", "Harbor Song", FLAC_CD);
  await addLibraryFile("Neon Choir", "Hymns", "Morning", FLAC_CD);
  const jobId = addFailedJob("Neon Coast (Radio Edit)");

  const files = await searchFiles(jobId, "The Lanterns Neon Coast (Radio Edit)");
  assert.equal(files[0]?.title, "Neon Coast");
  assert.deepEqual(
    new Set(files.map((file) => file.title)),
    new Set(["Neon Coast", "Harbor Song", "Morning"]),
  );
});

test("treats LIKE wildcards in a search as text", async () => {
  await addLibraryFile("Link Artist", "Album", "Plain Title", FLAC_CD);
  const jobId = addFailedJob("Plain Title");
  assert.deepEqual(await searchFiles(jobId, "%"), []);
  assert.deepEqual(await searchFiles(jobId, "_"), []);
});

test("refuses to link a track that is not missing, or a file that is gone", async () => {
  const filePath = await addLibraryFile("Link Artist", "Album", "Kept Song", FLAC_CD);
  const [file] = await searchFiles(addFailedJob("Kept Song"), "kept song");
  assert.ok(file);

  const doneJob = downloadTracker.addJob(
    { artistName: "Link Artist", trackName: "Done" },
    "library",
  );
  assert.ok(doneJob != null);
  downloadTracker.setDone(doneJob, filePath, "Album");
  assert.equal((await linkFile(doneJob, file.fileId)).status, 409);

  const missingJob = addFailedJob("Kept Song");
  assert.equal((await linkFile(missingJob, 999_999)).status, 404);
  await fs.rm(filePath);
  assert.equal((await linkFile(missingJob, file.fileId)).status, 409);
  assert.equal(downloadTracker.getJob(missingJob)?.status, "failed");
});

test("standalone linking accepts saved/cancelled tracks but excludes a cancelled album", async () => {
  await addLibraryFile("Link Artist", "Album", "Available", FLAC_CD);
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
  await addLibraryFile("Link Artist", "Album", "Quick Link", FLAC_CD);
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
  await addLibraryFile("Link Artist", "Album", "Going Away", FLAC_CD);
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
  await addLibraryFile("Link Artist", "Album", "Retried", FLAC_CD);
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
