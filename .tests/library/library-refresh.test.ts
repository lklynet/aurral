import { signedInAs } from "../helpers/honoApp.ts";
import { testUser } from "../helpers/userFixtures.ts";
import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { EventEmitter } from "node:events";
import * as v from "valibot";
import { requireFixture } from "../playlists/fixtures.ts";

process.env.NODE_ENV = "test";

const { api } = await import("../../backend/routes/api.ts");
const {
  claimScheduledLibraryScanJob,
  beginLibraryScanJob,
  clearScheduledLibraryScan,
  getLibraryScanStatus,
  getScheduledLibraryScanJobId,
  libraryScanSchema,
  onLibraryScanFinalFailure,
  onLibraryScanSuccess,
  scanRegistrySchema,
  scheduleLibraryScan,
  stopLibraryScanWorker,
} = await import("../../backend/services/libraryScanWorker.ts");
const { createLibraryScanProgress } = await import("../../backend/services/libraryScanProgress.ts");
const { dbOps } = await import("../../backend/db/helpers/index.ts");
const { db } = await import("../../backend/config/db-sqlite.ts");
const libraryStore = await import("../../backend/services/libraryMediaStore.ts");
const { beginLibraryScan, finishLibraryScan } = libraryStore;
const { resolveDownloadRoot } = await import("../../backend/services/downloadPaths.ts");
const { processSystemTask } = await import("../../backend/services/systemTaskWorker.ts");
const { saveReadOnlyFolderPaths } = await import("../../backend/services/libraryFolders.ts");
const { libraryScanQueue } = await import("../../backend/services/jobs/queues.ts");
const { SCHEDULES } = await import("../../backend/services/jobs/schedules.ts");
const { createLibraryFileWatcher, resolveLibraryWatchRoots } =
  await import("../../backend/services/libraryFileWatcher.ts");
const { getStoredDownloadFolderPath, syncDownloadFolderPath } =
  await import("../../backend/services/downloadFolderConfig.ts");
const { suppressLibraryFileWrites, clearSuppressedLibraryFileWrites } =
  await import("../../backend/services/libraryWatchSuppression.ts");

test("library scans are not scheduled as a recurring background task", () => {
  assert.equal(
    SCHEDULES.some((schedule) => schedule.queue === "library-scan"),
    false,
  );
});

test("library bootstrap runs until the first completed scan", async () => {
  const queue = libraryScanQueue;
  db.prepare("DELETE FROM library_scan_runs").run();
  clearScheduledLibraryScan();
  const readOnlyFolder = fs.mkdtempSync(path.join(os.tmpdir(), "aurral-read-only-"));
  let bootstrapJobId: number | null = null;
  try {
    await processSystemTask({ kind: "library-index-bootstrap" });
    bootstrapJobId = getScheduledLibraryScanJobId();
    assert.ok(bootstrapJobId);
    queue.cancel(bootstrapJobId);
    clearScheduledLibraryScan();

    const scanId = beginLibraryScan({ source: "test" });
    finishLibraryScan(scanId);
    await processSystemTask({ kind: "library-index-bootstrap" });
    assert.equal(getScheduledLibraryScanJobId(), null);

    const mounted = path.join(readOnlyFolder, "mounted");
    const mountedLater = path.join(readOnlyFolder, "later");
    fs.mkdirSync(mounted);
    saveReadOnlyFolderPaths([mounted, mountedLater]);
    await processSystemTask({ kind: "library-index-bootstrap" });
    bootstrapJobId = getScheduledLibraryScanJobId();
    assert.ok(bootstrapJobId, "read-only folders that were never scanned get a scan");
    queue.cancel(bootstrapJobId);
    clearScheduledLibraryScan();

    finishLibraryScan(beginLibraryScan({ source: "readonly", rootPath: mounted }));
    await processSystemTask({ kind: "library-index-bootstrap" });
    assert.equal(getScheduledLibraryScanJobId(), null);

    fs.mkdirSync(mountedLater);
    await processSystemTask({ kind: "library-index-bootstrap" });
    bootstrapJobId = getScheduledLibraryScanJobId();
    assert.ok(bootstrapJobId, "a folder mounted later gets its own scan");
  } finally {
    if (bootstrapJobId) queue.cancel(bootstrapJobId);
    clearScheduledLibraryScan();
    saveReadOnlyFolderPaths([]);
    fs.rmSync(readOnlyFolder, { recursive: true, force: true });
    db.prepare("DELETE FROM library_scan_runs WHERE source IN ('test', 'readonly')").run();
  }
});

test("library refresh queues a quick or full scan and exposes its queue status", async () => {
  const existingJobId = Number(
    dbOps.getJSONSetting("pendingLibraryScanJob", scanRegistrySchema)?.jobId,
  );
  if (Number.isSafeInteger(existingJobId)) libraryScanQueue.cancel(existingJobId);
  clearScheduledLibraryScan();

  const app = signedInAs(testUser(1)).route("/", api);

  type ScanStatus = NonNullable<
    ReturnType<typeof import("../../backend/services/libraryScanWorker.ts").getLibraryScanStatus>
  >;
  type Queued = { queued: boolean; jobId: number; status: ScanStatus };
  const refresh = async (body?: object) => {
    const response = await app.request("/library/refresh", {
      method: "POST",
      ...(body && {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    });
    const payload: Queued = await response.json();
    return { statusCode: response.status, body: payload };
  };
  let refreshJobId: number | undefined;

  const queuedPayload = (jobId: number) =>
    v.parse(libraryScanSchema, JSON.parse(requireValue(libraryScanQueue.getJob(jobId)).payload));

  try {
    assert.equal((await refresh({ mode: "bogus" })).statusCode, 400);
    assert.equal(
      dbOps.getJSONSetting("pendingLibraryScanJob", scanRegistrySchema)?.jobId,
      undefined,
    );

    const quick = await refresh();
    assert.equal(quick.statusCode, 202);
    assert.equal(quick.body.queued, true);
    assert.equal(quick.body.status.status, "queued");
    assert.deepEqual(queuedPayload(quick.body.jobId), {
      force: false,
      includeReadOnly: true,
      changedPaths: null,
    });
    libraryScanQueue.cancel(quick.body.jobId);
    clearScheduledLibraryScan();

    const full = await refresh({ mode: "full" });
    assert.equal(full.statusCode, 202);
    assert.equal(queuedPayload(full.body.jobId).force, true);
    libraryScanQueue.cancel(full.body.jobId);
    clearScheduledLibraryScan();

    const root = resolveDownloadRoot();
    const artist = libraryStore.upsertLibraryArtist({ identityKey: "name:refresh", name: "R" });
    const addAlbum = (title: string, files: string[]) => {
      const album = libraryStore.upsertLibraryAlbum({
        identityKey: `album:${title}`,
        artistId: artist.id,
        title,
      });
      files.forEach((file, index) => {
        const track = libraryStore.upsertLibraryTrack({
          identityKey: `track:${title}:${index}`,
          title: `${title} ${index}`,
        });
        libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id });
        libraryStore.upsertLibraryMediaFile({
          trackId: track.id,
          albumId: album.id,
          source: "aurral",
          path: path.join(root, file),
        });
      });
      return album.id;
    };
    const albumId = addAlbum("Disc", [
      "R/Disc/CD1/01.flac",
      "R/Disc/CD1/02.flac",
      "R/Disc/CD2/01.flac",
    ]);
    addAlbum("Loose", ["loose.mp3"]);
    const emptyAlbumId = addAlbum("Wanted", []);
    const scoped = async (body: object) => {
      const queued = await refresh(body);
      assert.equal(queued.statusCode, 202);
      const payload = queuedPayload(queued.body.jobId);
      libraryScanQueue.cancel(queued.body.jobId);
      clearScheduledLibraryScan();
      return payload;
    };
    assert.deepEqual(await scoped({ albumId }), {
      force: false,
      includeReadOnly: false,
      changedPaths: [path.join(root, "R/Disc/CD1"), path.join(root, "R/Disc/CD2")],
    });
    assert.deepEqual((await scoped({ artistId: artist.id })).changedPaths, [
      path.join(root, "R/Disc/CD1"),
      path.join(root, "R/Disc/CD2"),
      path.join(root, "loose.mp3"),
    ]);
    assert.equal((await refresh({ albumId: emptyAlbumId })).statusCode, 404);
    assert.equal((await refresh({ albumId: 1.5 })).statusCode, 400);

    const { jobId } = (await refresh({ mode: "quick" })).body;
    assert.equal(queuedPayload(jobId).force, false);
    refreshJobId = jobId;
    assert.equal((await refresh({ mode: "full" })).body.jobId, jobId);
    assert.equal(beginLibraryScanJob(jobId, queuedPayload(jobId)).force, true);

    const current: Queued = await (await app.request("/library/refresh")).json();
    assert.equal(current.jobId, jobId);
    assert.equal(current.status.status, "queued");

    const status: ScanStatus = await (await app.request(`/library/refresh/${jobId}`)).json();
    assert.equal(status.status, "queued");
  } finally {
    if (refreshJobId) libraryScanQueue.cancel(refreshJobId);
    clearScheduledLibraryScan();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await stopLibraryScanWorker();
  }
});

test("library scan scheduling keeps one live job and recovers stale registry entries", () => {
  const queue = libraryScanQueue;
  clearScheduledLibraryScan();
  let firstJob: number | undefined;
  let secondJob: number | undefined;
  try {
    firstJob = scheduleLibraryScan();
    const claimed = queue.claim("library-scan-test");
    assert.equal(claimed?.id, firstJob);
    assert.equal(claimScheduledLibraryScanJob(firstJob), true);
    assert.equal(scheduleLibraryScan(), firstJob);

    queue.cancel(firstJob);
    secondJob = scheduleLibraryScan();
    assert.notEqual(secondJob, firstJob);
    assert.equal(getScheduledLibraryScanJobId(), secondJob);
  } finally {
    if (firstJob) queue.cancel(firstJob);
    if (secondJob) queue.cancel(secondJob);
    clearScheduledLibraryScan();
  }
});

test("a full refresh upgrades a pending local-only scan", () => {
  const queue = libraryScanQueue;
  clearScheduledLibraryScan();
  let jobId: number | undefined;
  try {
    jobId = scheduleLibraryScan({ includeReadOnly: false });
    assert.deepEqual(JSON.parse(requireValue(queue.getJob(jobId)).payload), {
      force: false,
      includeReadOnly: false,
      changedPaths: null,
    });
    assert.equal(scheduleLibraryScan({ includeReadOnly: true }), jobId);
    assert.equal(
      requireValue(dbOps.getJSONSetting("pendingLibraryScanJob", scanRegistrySchema))
        .includeReadOnly,
      true,
    );
  } finally {
    if (jobId) queue.cancel(jobId);
    clearScheduledLibraryScan();
  }
});

test("pending watcher scans merge changed paths into one job", () => {
  const queue = libraryScanQueue;
  clearScheduledLibraryScan();
  let jobId: number | undefined;
  try {
    jobId = scheduleLibraryScan({
      includeReadOnly: false,
      changedPaths: ["/data/music/Artist/Album/01 Track.flac"],
    });
    assert.equal(
      scheduleLibraryScan({
        changedPaths: ["/data/music/Artist/Album/02 Track.flac"],
      }),
      jobId,
    );
    assert.deepEqual(
      requireValue(dbOps.getJSONSetting("pendingLibraryScanJob", scanRegistrySchema)).changedPaths,
      [
        path.resolve("/data/music/Artist/Album/01 Track.flac"),
        path.resolve("/data/music/Artist/Album/02 Track.flac"),
      ],
    );
  } finally {
    if (jobId) queue.cancel(jobId);
    clearScheduledLibraryScan();
  }
});

test("watcher paths do not downgrade a queued full scan", () => {
  const queue = libraryScanQueue;
  clearScheduledLibraryScan();
  let jobId: number | undefined;
  try {
    jobId = scheduleLibraryScan({ includeReadOnly: false });
    assert.equal(
      scheduleLibraryScan({
        includeReadOnly: false,
        changedPaths: ["/data/music/Artist/Album/01 Track.flac"],
      }),
      jobId,
    );
    assert.equal(
      "changedPaths" in
        requireValue(dbOps.getJSONSetting("pendingLibraryScanJob", scanRegistrySchema)),
      false,
    );
  } finally {
    if (jobId) queue.cancel(jobId);
    clearScheduledLibraryScan();
  }
});

test("an oversized active watcher merge requests a full rescan", () => {
  const queue = libraryScanQueue;
  clearScheduledLibraryScan();
  let jobId: number | undefined;
  try {
    jobId = scheduleLibraryScan({
      includeReadOnly: false,
      changedPaths: ["/data/music/in-flight.flac"],
    });
    assert.equal(queue.claim("overflow-library-scan-test")?.id, jobId);
    assert.equal(claimScheduledLibraryScanJob(jobId), true);
    dbOps.setJSONSetting("pendingLibraryScanJob", {
      jobId,
      includeReadOnly: false,
      changedPaths: Array.from({ length: 4096 }, (_, index) => `/data/music/${index}.flac`),
      inFlightActive: true,
      inFlightPaths: ["/data/music/in-flight.flac"],
      fullRescanPending: false,
    });

    scheduleLibraryScan({
      includeReadOnly: false,
      changedPaths: ["/data/music/overflow.flac"],
    });

    const registry = dbOps.getJSONSetting("pendingLibraryScanJob", scanRegistrySchema);
    assert.equal(requireValue(registry).fullRescanPending, true);
    assert.deepEqual(requireValue(registry).changedPaths, []);
  } finally {
    if (jobId) queue.cancel(jobId);
    clearScheduledLibraryScan();
  }
});

test("claiming an unregistered scan does not inherit a stale read-only setting", () => {
  const queue = libraryScanQueue;
  clearScheduledLibraryScan();
  let jobId: number | undefined;
  try {
    jobId = scheduleLibraryScan({ includeReadOnly: false });
    dbOps.setJSONSetting("pendingLibraryScanJob", { includeReadOnly: true });
    assert.equal(claimScheduledLibraryScanJob(jobId), true);
    assert.deepEqual(dbOps.getJSONSetting("pendingLibraryScanJob", scanRegistrySchema), {
      jobId,
      includeReadOnly: false,
    });
  } finally {
    if (jobId) queue.cancel(jobId);
    clearScheduledLibraryScan();
  }
});

test("an early replacement claim retains in-flight, pending, and new scan paths", () => {
  const queue = libraryScanQueue;
  clearScheduledLibraryScan();
  let staleJobId: number | undefined;
  let replacementJobId: number | undefined;
  try {
    staleJobId = scheduleLibraryScan({
      includeReadOnly: true,
      changedPaths: ["/data/music/old.flac"],
    });
    queue.cancel(staleJobId);
    dbOps.setJSONSetting("pendingLibraryScanJob", {
      jobId: staleJobId,
      includeReadOnly: true,
      changedPaths: ["/data/music/pending.flac"],
      inFlightActive: true,
      inFlightPaths: ["/data/music/in-flight.flac"],
    });

    const enqueue = queue.enqueue.bind(queue);
    vi.spyOn(queue, "enqueue").mockImplementation((payload, options) => {
      const id = enqueue(payload, options);
      const claimed = queue.claim("early-replacement-library-scan-test");
      assert.equal(claimed?.id, id);
      assert.equal(claimScheduledLibraryScanJob(id, claimed.payload), true);
      const begun = beginLibraryScanJob(id, claimed.payload);
      assert.equal(begun.includeReadOnly, true);
      assert.deepEqual(begun.changedPaths, [
        path.resolve("/data/music/in-flight.flac"),
        path.resolve("/data/music/pending.flac"),
        path.resolve("/data/music/new.flac"),
      ]);
      return id;
    });

    replacementJobId = scheduleLibraryScan({
      includeReadOnly: false,
      changedPaths: ["/data/music/new.flac"],
    });
    assert.equal(getScheduledLibraryScanJobId(), replacementJobId);
    assert.equal(queue.getJob(replacementJobId)?.state, "running");
  } finally {
    if (staleJobId) queue.cancel(staleJobId);
    if (replacementJobId) queue.cancel(replacementJobId);
    clearScheduledLibraryScan();
  }
});

test("an early first claim uses its targeted payload without a stale read-only setting", () => {
  const queue = libraryScanQueue;
  clearScheduledLibraryScan();
  dbOps.setJSONSetting("pendingLibraryScanJob", { includeReadOnly: true });
  let jobId: number | undefined;
  try {
    const enqueue = queue.enqueue.bind(queue);
    vi.spyOn(queue, "enqueue").mockImplementation((payload, options) => {
      const id = enqueue(payload, options);
      const claimed = queue.claim("early-first-library-scan-test");
      assert.equal(claimed?.id, id);
      assert.equal(claimScheduledLibraryScanJob(id, claimed.payload), true);
      const begun = beginLibraryScanJob(id, claimed.payload);
      assert.equal(begun.includeReadOnly, false);
      assert.deepEqual(begun.changedPaths, [path.resolve("/data/music/new.flac")]);
      return id;
    });
    jobId = scheduleLibraryScan({
      includeReadOnly: false,
      changedPaths: ["/data/music/new.flac"],
    });
    assert.equal(getScheduledLibraryScanJobId(), jobId);
  } finally {
    if (jobId) queue.cancel(jobId);
    clearScheduledLibraryScan();
  }
});

test("paths queued during a full scan follow it as a targeted scan", () => {
  const queue = libraryScanQueue;
  clearScheduledLibraryScan();
  let fullJob: number | undefined;
  let followUp: number | null = null;
  try {
    fullJob = scheduleLibraryScan({ force: true });
    const claimed = requireValue(queue.claim("follow-up-library-scan-test"));
    assert.equal(claimed.id, fullJob);
    assert.equal(claimScheduledLibraryScanJob(fullJob), true);
    beginLibraryScanJob(fullJob, { force: true, includeReadOnly: true, changedPaths: null });
    scheduleLibraryScan({ includeReadOnly: false, changedPaths: ["/data/music/Album"] });
    createLibraryScanProgress(fullJob, 1).part("aurral").total(7);
    assert.deepEqual(getLibraryScanStatus(fullJob)?.progress, {
      stage: "files",
      done: 0,
      total: 7,
    });
    assert.equal(claimed.ack(), true);
    assert.equal(getLibraryScanStatus(fullJob)?.status, "running");

    onLibraryScanSuccess(null, { id: fullJob });
    assert.equal(getLibraryScanStatus(fullJob)?.status, "completed");
    assert.equal(getLibraryScanStatus(fullJob)?.progress, null);

    followUp = getScheduledLibraryScanJobId();
    const payload = v.parse(
      libraryScanSchema,
      JSON.parse(requireValue(queue.getJob(requireValue(followUp))).payload),
    );
    assert.equal(payload.force, false);
    assert.deepEqual(payload.changedPaths, ["/data/music/Album"]);
  } finally {
    if (fullJob) queue.cancel(fullJob);
    if (followUp) queue.cancel(followUp);
    clearScheduledLibraryScan();
  }
});

test("terminal library scan outcomes clear the persistent registry", () => {
  const queue = libraryScanQueue;
  let successJob: number | undefined;
  let failedJob: number | undefined;
  try {
    successJob = scheduleLibraryScan();
    onLibraryScanSuccess(null, { id: successJob });
    assert.equal(getScheduledLibraryScanJobId(), null);

    failedJob = scheduleLibraryScan();
    onLibraryScanFinalFailure({ id: failedJob });
    assert.equal(getScheduledLibraryScanJobId(), null);
  } finally {
    if (successJob) queue.cancel(successJob);
    if (failedJob) queue.cancel(failedJob);
    clearScheduledLibraryScan();
  }
});

test("library file watcher debounces library changes and ignores generated folders", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let onChange: (eventType: string, filename: string | null, resolvedRoot?: string) => void = () =>
    assert.fail("Watcher callback not registered");
  let scheduled = 0;
  let changedRoots: string[] = [];
  let changedPaths: string[] = [];
  const watcher = createLibraryFileWatcher({
    roots: [process.cwd()],
    debounceMs: 5,
    watchImpl: (_root, _options, callback) => {
      onChange = (event, filename, root = process.cwd()) => callback(event, filename, root);
      return { close() {} };
    },
    onChange: (roots, paths) => {
      scheduled += 1;
      changedRoots = roots;
      changedPaths = paths;
    },
  });

  onChange("change", "Artist/Album/track.flac");
  onChange("change", "Artist/Album/track.flac");
  vi.runAllTimers();
  assert.equal(scheduled, 1);
  assert.deepEqual(changedRoots, [process.cwd()]);
  assert.deepEqual(changedPaths, [path.join(process.cwd(), "Artist/Album/track.flac")]);

  onChange("change", "aurral-weekly-flow/flow/track.flac");
  onChange("change", "_staging/track.flac");
  onChange("change", "Artist/Album/.track.flac.34.mxzkwmo0.f65plx.tmp");
  onChange("rename", path.resolve("Artist/Album/.aurral-import-123.tmp"));
  onChange("change", "Artist/Album/.aurral-transfer-456.tmp");
  vi.runAllTimers();
  assert.equal(scheduled, 1);

  onChange("rename", "Artist/Album/track.flac");
  vi.runAllTimers();
  assert.deepEqual(changedPaths, [path.resolve("Artist/Album/track.flac")]);
  assert.equal(scheduled, 2);
  watcher.close();
});

test("library file watcher ignores temporary files and Aurral's own suppressed writes", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const root = path.resolve("/library-watch-suppression-test");
  let onChange: (eventType: string, filename: string | null, resolvedRoot?: string) => void = () =>
    assert.fail("Watcher callback not registered");
  const scanned: string[][] = [];
  const watcher = createLibraryFileWatcher({
    roots: [root],
    debounceMs: 5,
    watchImpl: (_root, _options, callback) => {
      onChange = (event, filename, resolvedRoot = root) => callback(event, filename, resolvedRoot);
      return { close() {} };
    },
    onChange: (_roots, paths) => scanned.push(paths),
  });
  try {
    onChange("rename", "Artist/Album/.01 Track.flac.17130.abc.tmp");
    vi.runAllTimers();
    assert.deepEqual(scanned, []);

    suppressLibraryFileWrites([path.join(root, "Artist/Album")]);
    onChange("rename", "Artist/Album/01 Track.flac");
    onChange("change", "Artist/Album/cover.jpg");
    vi.runAllTimers();
    assert.deepEqual(scanned, []);

    onChange("change", "Other Artist/Album/02 Track.flac");
    vi.runAllTimers();
    assert.deepEqual(scanned, [[path.join(root, "Other Artist/Album/02 Track.flac")]]);
  } finally {
    watcher.close();
    clearSuppressedLibraryFileWrites();
  }
});

test("library file watcher keeps changed paths and retries when queueing their scan fails", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let onChange: (eventType: string, filename: string | null) => void = () =>
    assert.fail("Watcher callback not registered");
  const attempts: string[][] = [];
  const watcher = createLibraryFileWatcher({
    roots: [process.cwd()],
    debounceMs: 5,
    watchImpl: (_root, _options, callback) => {
      onChange = (event, filename) => callback(event, filename, process.cwd());
      return { close() {} };
    },
    onChange: (_roots, paths) => {
      attempts.push(paths);
      if (attempts.length === 1) throw new Error("database is locked");
    },
  });

  onChange("change", "Artist/Album/track.flac");
  vi.advanceTimersByTime(5);
  vi.advanceTimersByTime(5);
  const changed = [path.join(process.cwd(), "Artist/Album/track.flac")];
  assert.deepEqual(attempts, [changed, changed]);

  watcher.close();
});

test("library watcher creates roots without probing the filesystem on the main thread", () => {
  vi.spyOn(fs, "existsSync").mockImplementation(() => {
    throw new Error("Synchronous filesystem probe");
  });
  const roots: string[] = [];
  const watcher = createLibraryFileWatcher({
    roots: ["", null, "/slow-root", "/slow-root"],
    watchImpl: (root) => {
      roots.push(root);
      return { close() {} };
    },
  });
  watcher.close();
  assert.deepEqual(roots, ["/slow-root"]);
});

test("library watcher reports asynchronous errors and ignores callbacks after close", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const errors: unknown[] = [];
  let changed: (eventType: string, filename: string | null, resolvedRoot?: string) => void = () =>
    assert.fail("Watcher callback not registered");
  let closed = 0;
  const child = Object.assign(new EventEmitter(), {
    close() {
      closed++;
    },
  });
  const watcher = createLibraryFileWatcher({
    roots: ["/library"],
    debounceMs: 1,
    watchImpl: (_root, _options, callback) => {
      changed = (event, filename, root = "/library") => callback(event, filename, root);
      return child;
    },
    onError: (error, root) =>
      errors.push({ message: error instanceof Error ? error.message : String(error), root }),
    onChange: () => assert.fail("Closed watcher scheduled a scan"),
  });
  child.emit("error", new Error("Watcher timeout"));
  assert.deepEqual(errors, [{ message: "Watcher timeout", root: "/library" }]);
  changed("change", "queued.flac");
  watcher.close();
  changed("change", "late.flac");
  child.emit("error", new Error("Late error"));
  vi.runAllTimers();
  assert.equal(errors.length, 1);
  assert.equal(closed, 1);
});

test("a failed library watcher starts again, waiting longer after each failure in a row, and scans its root once back", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const children: EventEmitter[] = [];
  const retries: number[] = [];
  const recovered: string[] = [];
  const scanned: string[][] = [];
  const localRoot = path.resolve("/library");
  const watcher = createLibraryFileWatcher({
    roots: ["/library"],
    debounceMs: 1,
    watchImpl: () => {
      const child = Object.assign(new EventEmitter(), { close() {} });
      children.push(child);
      return child;
    },
    onError: (_error, _root, retryMs) => retries.push(retryMs),
    onRecover: (root) => recovered.push(root),
    onChange: (_roots, paths) => scanned.push(paths),
  });
  requireFixture(children[0]).emit("ready", localRoot);
  requireFixture(children[0]).emit("error", new Error("Stale file handle"));
  vi.advanceTimersByTime(59_999);
  assert.equal(children.length, 1);
  vi.advanceTimersByTime(1);
  requireFixture(children[1]).emit("error", new Error("Stale file handle"));
  vi.advanceTimersByTime(120_000);
  requireFixture(children[2]).emit("ready", localRoot);
  vi.runOnlyPendingTimers();
  requireFixture(children[2]).emit("error", new Error("Stale file handle"));
  watcher.close();
  vi.runAllTimers();
  assert.equal(children.length, 3);
  assert.deepEqual(retries, [60_000, 120_000, 60_000]);
  assert.deepEqual(recovered, ["/library"]);
  assert.deepEqual(scanned, [[localRoot]]);
});

test("library watcher scans the resolved local root received from its child", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let changed: (eventType: string, filename: string | null, resolvedRoot?: string) => void = () =>
    assert.fail("Watcher callback not registered");
  const localRoot = path.resolve("/mapped-library");
  const watched: {
    root: string;
    options: {
      recursive: boolean;
      pathMappings: import("../../backend/services/pathMappings.ts").PathMapping[];
    };
  }[] = [];
  const scanned: { roots: string[]; paths: string[] }[] = [];
  const watcher = createLibraryFileWatcher({
    roots: [
      {
        path: "/remote-library",
        pathMappings: [{ source: "all", remote: "/remote-library", local: localRoot }],
      },
    ],
    debounceMs: 1,
    watchImpl: (root, options, callback) => {
      watched.push({ root, options });
      changed = (event, filename, root = "/library") => callback(event, filename, root);
      return { close() {} };
    },
    onChange: (roots, paths) => scanned.push({ roots, paths }),
  });
  changed("change", "Artist/track.flac", localRoot);
  vi.runAllTimers();
  watcher.close();
  assert.equal(watched[0]?.root, "/remote-library");
  assert.deepEqual(watched[0]?.options.pathMappings, [
    { source: "all", remote: "/remote-library", local: localRoot },
  ]);
  assert.deepEqual(scanned, [
    { roots: [localRoot], paths: [path.join(localRoot, "Artist/track.flac")] },
  ]);
});

function createMappedWatcherTest(t: import("vite-plus/test").TestContext) {
  const localRoot = path.resolve("/shared-library");
  const children: (EventEmitter & {
    closed: number;
    close(): void;
    change(filename: string): void;
  })[] = [];
  const scanned: { roots: string[]; paths: string[] }[] = [];
  const errors: unknown[] = [];
  const watcher = createLibraryFileWatcher({
    roots: ["/remote-one", "/remote-two", "/remote-three"].map((remote) => ({
      path: remote,
      pathMappings: [{ source: "all", remote, local: localRoot }],
    })),
    debounceMs: 1,
    watchImpl: (_root, _options, callback) => {
      const child = Object.assign(new EventEmitter(), {
        closed: 0,
        close() {
          child.closed++;
          child.emit("close");
        },
        change(filename: string) {
          callback("change", filename, localRoot);
        },
      });
      children.push(child);
      return child;
    },
    onChange: (roots, paths) => scanned.push({ roots, paths }),
    onError: (error) => errors.push(error),
  });
  t.onTestFinished(() => watcher.close());
  return { localRoot, watcher, children, scanned, errors };
}

for (const firstReady of [0, 1]) {
  test(`library watcher keeps the first ready local-root owner (ready index ${firstReady})`, (t) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { localRoot, watcher, children, scanned, errors } = createMappedWatcherTest(t);
    const owner = requireFixture(children[firstReady]);
    const duplicate = requireFixture(children[1 - firstReady]);
    owner.emit("ready", localRoot);
    duplicate.emit("ready", localRoot);
    assert.equal(owner.closed, 0);
    assert.equal(duplicate.closed, 1);
    // Closing a duplicate must not release the surviving watcher's root.
    requireFixture(children[2]).emit("ready", path.join(localRoot, "."));
    assert.equal(children[2]?.closed, 1);
    duplicate.change("duplicate.flac");
    duplicate.emit("error", new Error("Late duplicate error"));
    owner.change("kept.flac");
    vi.runAllTimers();
    assert.deepEqual(scanned, [{ roots: [localRoot], paths: [path.join(localRoot, "kept.flac")] }]);
    assert.equal(errors.length, 0);
    watcher.close();
    watcher.close();
    assert.deepEqual(
      children.map((child) => child.closed),
      [1, 1, 1],
    );
    owner.emit("ready", localRoot);
    owner.change("after-close.flac");
    vi.runAllTimers();
    assert.equal(scanned.length, 1);
  });
}

for (const outcome of ["close", "error"]) {
  test(`library watcher releases local-root ownership after ${outcome}`, (t) => {
    const { localRoot, children, errors } = createMappedWatcherTest(t);
    requireFixture(children[0]).emit("ready", localRoot);
    if (outcome === "close") requireFixture(children[0]).close();
    else requireFixture(children[0]).emit("error", new Error("Watcher failed"));
    requireFixture(children[1]).emit("ready", localRoot);
    assert.equal(children[1]?.closed, 0);
    requireFixture(children[2]).emit("ready", localRoot);
    assert.equal(children[2]?.closed, 1);
    assert.equal(errors.length, outcome === "error" ? 1 : 0);
  });
}

test("resolveLibraryWatchRoots skips an unconfigured missing default folder but keeps configured ones", (t) => {
  const prevStored = getStoredDownloadFolderPath();
  const envKeys = ["LIBRARY_FOLDER", "PLAYLIST_FOLDER", "WEEKLY_FLOW_FOLDER", "DOWNLOAD_FOLDER"];
  const prevEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  t.onTestFinished(() => {
    syncDownloadFolderPath(prevStored);
    for (const key of envKeys) {
      if (prevEnv[key] === undefined) delete process.env[key];
      else process.env[key] = prevEnv[key];
    }
  });

  syncDownloadFolderPath(null);
  for (const key of envKeys) delete process.env[key];
  const fallback = resolveDownloadRoot();
  fs.rmSync(fallback, { recursive: true, force: true });
  assert.equal(resolveLibraryWatchRoots().includes(fallback), false);

  const configuredMissing = path.join(os.tmpdir(), `aurral-missing-configured-${Date.now()}`);
  syncDownloadFolderPath(configuredMissing);
  assert.equal(resolveLibraryWatchRoots().includes(configuredMissing), true);
});

function requireValue<T>(value: T | null | undefined): T {
  assert.ok(value != null);
  return value;
}
