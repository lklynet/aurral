import { requireFixture } from "../playlists/fixtures.ts";
import assert from "node:assert/strict";
import path from "node:path";
import { test, afterAll } from "vite-plus/test";
import { setupIsolatedBackend, cleanupIsolatedState } from "../helpers/backendTestHarness.ts";

const [
  state,
  { recoverAbandonedJobs, parseJobPayload },
  { libraryScanQueue: queue, discoveryUserRefreshQueue, downloadPipelineQueue },
  {
    beginLibraryScanJob,
    finishLibraryScanAttempt,
    forgetUnfinishedFullScan,
    getScheduledLibraryScanJobId,
    getUnfinishedFullScan,
    onLibraryScanSuccess,
    scanRegistrySchema,
    scheduleLibraryScan,
  },
  { dbOps },
  libraryStore,
  { db },
  { createLibraryScanProgress },
] = await setupIsolatedBackend(
  "abandoned-jobs",
  () => import("../../backend/services/jobs/queue.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/services/libraryScanWorker.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/libraryScanProgress.ts"),
);

// What a scan attempt does when it reads a file: record it under a new scan run.
function readLibraryFile(name: string, source = "aurral") {
  const scanId = libraryStore.beginLibraryScan({ source });
  const artist = libraryStore.upsertLibraryArtist({ identityKey: "artist:resume", name: "A" });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: "album:resume",
    artistId: artist.id,
    title: "B",
  });
  const track = libraryStore.upsertLibraryTrack({ identityKey: `track:${name}`, title: name });
  libraryStore.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source,
    path: path.resolve("test-library", name),
    scanId,
  });
}
afterAll(() => cleanupIsolatedState(state));

test("an exited scan process releases its claimed job for retry", async (t: import("vite-plus/test").TestContext) => {
  const jobId = queue.enqueue({ force: true });
  t.onTestFinished(() => {
    queue.cancel(jobId);
  });
  assert.equal(queue.claim("worker:exited")?.id, jobId);
  const changedPath = path.resolve("test-library", "artist.flac");
  const pendingPath = path.resolve("test-library", "later.flac");
  dbOps.setJSONSetting("pendingLibraryScanJob", {
    jobId,
    includeReadOnly: false,
    changedPaths: [pendingPath],
    inFlightActive: true,
    inFlightPaths: [changedPath],
  });

  await recoverAbandonedJobs("Worker exited", "worker");
  const recovered = queue.getJob(jobId);
  assert.equal(recovered?.state, "pending");
  assert.equal(recovered?.worker_id, null);
  const registry = dbOps.getJSONSetting("pendingLibraryScanJob", scanRegistrySchema);
  assert.deepEqual(registry?.changedPaths, [pendingPath, changedPath]);
  assert.equal(registry?.inFlightActive, undefined);
});

test("a worker exit preserves a full rescan requested during the active scan", async (t: import("vite-plus/test").TestContext) => {
  const jobId = queue.enqueue({ force: false });
  t.onTestFinished(() => {
    queue.cancel(jobId);
  });
  assert.equal(queue.claim("worker:exited")?.id, jobId);
  dbOps.setJSONSetting("pendingLibraryScanJob", {
    jobId,
    includeReadOnly: true,
    force: true,
    changedPaths: [],
    inFlightActive: true,
    inFlightPaths: [path.resolve("test-library", "earlier.flac")],
    fullRescanPending: true,
  });

  await recoverAbandonedJobs("Worker exited", "worker");
  const registry = dbOps.getJSONSetting("pendingLibraryScanJob", scanRegistrySchema);
  assert.ok(registry != null);
  assert.equal(registry.jobId, jobId);
  assert.equal(registry.includeReadOnly, true);
  assert.equal(registry.force, true);
  assert.equal("changedPaths" in registry, false);
  assert.equal(queue.getJob(jobId)?.state, "pending");
});

test("a full rescan whose worker dies on its last attempt is not revived by the next scan request", async (t: import("vite-plus/test").TestContext) => {
  const jobId = queue.enqueue({ force: true, includeReadOnly: true });
  const changedPath = path.resolve("test-library", "artist.nfo");
  let nextJobId: number | null = null;
  t.onTestFinished(() => {
    queue.cancel(jobId);
    if (nextJobId != null) queue.cancel(nextJobId);
  });
  dbOps.setJSONSetting("pendingLibraryScanJob", {
    jobId,
    includeReadOnly: true,
    force: true,
    changedPaths: [],
    inFlightActive: true,
    inFlightPaths: null,
  });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    assert.equal(queue.claim("worker:killed")?.id, jobId);
    beginLibraryScanJob(jobId, { force: true, includeReadOnly: true });
    readLibraryFile(`friend-${attempt}.flac`, "friend");
    await recoverAbandonedJobs("worker stopped responding", "worker");
  }
  assert.equal(queue.getJob(jobId)?.state, "failed");
  assert.equal(
    getScheduledLibraryScanJobId(),
    null,
    "a scan that read nothing is not continued, even if a friend's Library was read meanwhile",
  );

  nextJobId = scheduleLibraryScan({ changedPaths: [changedPath] });
  assert.notEqual(nextJobId, jobId);
  assert.deepEqual(JSON.parse(queue.getJob(nextJobId)!.payload), {
    force: false,
    includeReadOnly: true,
    changedPaths: [changedPath],
  });
});

test("a full rescan resumes from where it began after its worker dies, even once it runs out of attempts, and starts over once it finishes", async (t: import("vite-plus/test").TestContext) => {
  finishLibraryScanAttempt({ force: true });
  const jobId = queue.enqueue({ force: true, includeReadOnly: true });
  t.onTestFinished(() => {
    queue.cancel(jobId);
  });
  dbOps.setJSONSetting("pendingLibraryScanJob", { jobId, includeReadOnly: true, force: true });
  const begin = () => beginLibraryScanJob(jobId, { force: true, includeReadOnly: true });

  assert.equal(queue.claim("worker:killed")?.id, jobId);
  const first = begin();
  assert.equal(first.resumed, false);
  assert.equal(typeof first.readSince, "number");
  for (let attempt = 1; attempt < 3; attempt += 1) {
    await recoverAbandonedJobs("worker stopped responding", "worker");
    assert.equal(queue.claim("worker:killed")?.id, jobId);
    assert.deepEqual(begin(), { ...first, resumed: true });
  }
  await recoverAbandonedJobs("worker stopped responding", "worker");
  assert.equal(queue.getJob(jobId)?.state, "failed");

  const quickJobId = scheduleLibraryScan({ changedPaths: [path.resolve("test-library", "a.nfo")] });
  queue.cancel(quickJobId);
  const quick = beginLibraryScanJob(quickJobId, { force: false });
  assert.deepEqual([quick.force, quick.readSince], [false, null], "a scan after it is not forced");
  finishLibraryScanAttempt({ force: false });
  const nextFull = beginLibraryScanJob(quickJobId, { force: true });
  assert.equal(nextFull.readSince, first.readSince, "the next full rescan resumes it");

  finishLibraryScanAttempt({ force: true });
  readLibraryFile("between.flac");
  assert.ok(
    beginLibraryScanJob(quickJobId, { force: true }).readSince! > first.readSince!,
    "a full rescan after a finished one reads every file again",
  );
  finishLibraryScanAttempt({ force: true });
});

test("a scan that runs out of attempts while still reading files carries on as a new job", async (t: import("vite-plus/test").TestContext) => {
  const jobId = queue.enqueue({ force: true, includeReadOnly: true });
  t.onTestFinished(() => {
    queue.cancel(jobId);
    const nextJobId = getScheduledLibraryScanJobId();
    if (nextJobId != null) queue.cancel(nextJobId);
    finishLibraryScanAttempt({ force: true });
  });
  dbOps.setJSONSetting("pendingLibraryScanJob", { jobId, includeReadOnly: true, force: true });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    assert.equal(queue.claim("worker:killed")?.id, jobId);
    beginLibraryScanJob(jobId, { force: true, includeReadOnly: true });
    readLibraryFile(`attempt-${attempt}.flac`);
    await recoverAbandonedJobs("job timed out", "worker");
  }
  assert.equal(queue.getJob(jobId)?.state, "failed");

  const nextJobId = getScheduledLibraryScanJobId();
  assert.ok(nextJobId != null && nextJobId !== jobId);
  assert.equal(queue.getJob(nextJobId)?.state, "pending");
  assert.deepEqual(JSON.parse(queue.getJob(nextJobId)!.payload), {
    force: true,
    includeReadOnly: true,
    changedPaths: null,
  });
});

test("a full rescan that stopped for good reports how far it got until a fresh one is asked for", async (t: import("vite-plus/test").TestContext) => {
  finishLibraryScanAttempt({ force: true });
  db.prepare("DELETE FROM library_media_files").run();
  for (const name of ["old-1.flac", "old-2.flac", "old-3.flac"]) readLibraryFile(name);
  const jobId = queue.enqueue({ force: true, includeReadOnly: true });
  t.onTestFinished(() => {
    queue.cancel(jobId);
    finishLibraryScanAttempt({ force: true });
  });
  dbOps.setJSONSetting("pendingLibraryScanJob", { jobId, includeReadOnly: true, force: true });
  const begin = () => beginLibraryScanJob(jobId, { force: true, includeReadOnly: true });

  assert.equal(queue.claim("worker:killed")?.id, jobId);
  const first = begin();
  readLibraryFile("new.flac");
  const old = libraryStore.getLibraryMediaFile({
    source: "aurral",
    path: path.resolve("test-library", "old-1.flac"),
  })!;
  libraryStore.markLibraryMediaFilesRead(
    [old.id],
    libraryStore.beginLibraryScan({ source: "aurral" }),
  );
  assert.equal(getUnfinishedFullScan(), null, "not while it is still queued");
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) {
      assert.equal(queue.claim("worker:killed")?.id, jobId);
      begin();
    }
    await recoverAbandonedJobs("worker stopped responding", "worker");
  }
  assert.equal(queue.getJob(jobId)?.state, "failed");
  assert.equal(getScheduledLibraryScanJobId(), null);
  assert.deepEqual(getUnfinishedFullScan(), { percent: 50 });
  createLibraryScanProgress(jobId, 1).step();
  assert.deepEqual(getUnfinishedFullScan(), { percent: 50 }, "scan progress keeps it");

  assert.equal(queue.claim("worker:killed"), null);
  begin();
  finishLibraryScanAttempt({ force: true, complete: false });
  assert.deepEqual(
    getUnfinishedFullScan(),
    { percent: 50 },
    "a full scan that missed a folder keeps the files it did not read",
  );

  forgetUnfinishedFullScan();
  assert.equal(getUnfinishedFullScan(), null);
  assert.ok(begin().readSince! > first.readSince!, "the next full scan reads every file again");
  for (const file of libraryStore.getLibraryMediaFileStates("aurral").values())
    libraryStore.markLibraryMediaFilesRead(
      [file.id],
      libraryStore.beginLibraryScan({ source: "aurral" }),
    );
  finishLibraryScanAttempt({ force: true, complete: false });
  assert.equal(
    getUnfinishedFullScan(),
    null,
    "one that missed a folder with no Library files in it is finished",
  );
});

test("starting a fresh full scan after an interrupted attempt still marks the next scan as resumed", async (t: import("vite-plus/test").TestContext) => {
  finishLibraryScanAttempt({ force: true });
  db.prepare("DELETE FROM library_media_files").run();
  for (const name of ["fresh-1.flac", "fresh-2.flac"]) readLibraryFile(name);
  const jobId = queue.enqueue({ force: true, includeReadOnly: true });
  t.onTestFinished(() => {
    queue.cancel(jobId);
    finishLibraryScanAttempt({ force: true });
  });
  dbOps.setJSONSetting("pendingLibraryScanJob", { jobId, includeReadOnly: true, force: true });
  const begin = () => beginLibraryScanJob(jobId, { force: true, includeReadOnly: true });

  assert.equal(queue.claim("worker:killed")?.id, jobId);
  const first = begin();
  const file = libraryStore.getLibraryMediaFile({
    source: "aurral",
    path: path.resolve("test-library", "fresh-1.flac"),
  })!;
  libraryStore.markLibraryMediaFilesRead(
    [file.id],
    libraryStore.beginLibraryScan({ source: "aurral" }),
  );
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) {
      assert.equal(queue.claim("worker:killed")?.id, jobId);
      begin();
    }
    await recoverAbandonedJobs("worker stopped responding", "worker");
  }
  assert.deepEqual(getUnfinishedFullScan(), { percent: 50 });

  forgetUnfinishedFullScan();
  assert.equal(getUnfinishedFullScan(), null);
  const fresh = begin();
  assert.ok(fresh.readSince! > first.readSince!, "the fresh scan reads every file again");
  assert.equal(
    fresh.resumed,
    true,
    "the fresh scan still knows an earlier attempt was interrupted",
  );
});

test("a download step counts each time its worker died running it", async (t: import("vite-plus/test").TestContext) => {
  const jobId = downloadPipelineQueue.enqueue({ phase: "search", source: "slskd", jobId: "hung" });
  t.onTestFinished(() => {
    downloadPipelineQueue.cancel(jobId);
  });
  for (const exits of [1, 2]) {
    assert.equal(downloadPipelineQueue.claim("worker:killed")?.id, jobId);
    await recoverAbandonedJobs("worker stopped responding", "worker");
    assert.equal(parseJobPayload(downloadPipelineQueue.getJob(jobId)?.payload)?.workerExits, exits);
  }
});

test("a scan left running when Aurral stopped runs again at startup with the files it was scanning", async (t: import("vite-plus/test").TestContext) => {
  const jobId = queue.enqueue({ force: false });
  t.onTestFinished(() => {
    queue.cancel(jobId);
  });
  assert.equal(queue.claim("library:before-restart")?.id, jobId);
  const inFlightPath = path.resolve("test-library", "ingested.flac");
  const pendingPath = path.resolve("test-library", "queued.flac");
  dbOps.setJSONSetting("pendingLibraryScanJob", {
    jobId,
    includeReadOnly: false,
    changedPaths: [pendingPath],
    inFlightActive: true,
    inFlightPaths: [inFlightPath],
  });

  await recoverAbandonedJobs("Aurral restarted");

  assert.equal(queue.getJob(jobId)?.state, "pending");
  assert.deepEqual(
    beginLibraryScanJob(jobId, { force: false, includeReadOnly: false }).changedPaths,
    [pendingPath, inFlightPath],
  );
});

test("a scan retried after its claim expired scans the files the interrupted attempt was scanning", () => {
  const jobId = queue.enqueue({ force: false });
  const inFlightPath = path.resolve("test-library", "interrupted.flac");
  const pendingPath = path.resolve("test-library", "afterwards.flac");
  dbOps.setJSONSetting("pendingLibraryScanJob", {
    jobId,
    includeReadOnly: false,
    changedPaths: [pendingPath],
    inFlightActive: true,
    inFlightPaths: [inFlightPath],
  });
  try {
    const scan = beginLibraryScanJob(jobId, { force: false, includeReadOnly: false });
    assert.deepEqual(scan.changedPaths, [inFlightPath, pendingPath]);
  } finally {
    queue.cancel(jobId);
  }
});

test("scan start and completion preserve requests received while a scan is active", () => {
  const inFlightPath = path.resolve("test-library", "current.flac");
  const pendingPath = path.resolve("test-library", "next.flac");
  const jobId = queue.enqueue({ force: false });
  dbOps.setJSONSetting("pendingLibraryScanJob", {
    jobId,
    includeReadOnly: false,
    changedPaths: [inFlightPath],
  });
  let nextJobId;
  try {
    const scan = beginLibraryScanJob(jobId, { force: false, includeReadOnly: false });
    assert.deepEqual(scan.changedPaths, [inFlightPath]);
    assert.deepEqual(
      requireFixture(dbOps.getJSONSetting("pendingLibraryScanJob", scanRegistrySchema))
        .inFlightPaths,
      [inFlightPath],
    );
    assert.equal(
      scheduleLibraryScan({ includeReadOnly: true, changedPaths: [pendingPath] }),
      jobId,
    );

    onLibraryScanSuccess({}, { id: jobId });
    const registry = dbOps.getJSONSetting("pendingLibraryScanJob", scanRegistrySchema);
    assert.ok(registry != null);
    nextJobId = registry.jobId;
    assert.notEqual(nextJobId, jobId);
    assert.ok(registry != null);
    assert.deepEqual(registry.changedPaths, [pendingPath]);
    assert.ok(registry != null);
    assert.equal(registry.includeReadOnly, true);
  } finally {
    queue.cancel(jobId);
    if (nextJobId) queue.cancel(nextJobId);
  }
});

test("scan completion schedules a full rescan requested while the scan was active", () => {
  const jobId = queue.enqueue({ force: false });
  dbOps.setJSONSetting("pendingLibraryScanJob", {
    jobId,
    includeReadOnly: false,
    changedPaths: [path.resolve("test-library", "current.flac")],
  });
  let nextJobId;
  try {
    beginLibraryScanJob(jobId, { force: false, includeReadOnly: false });
    assert.equal(scheduleLibraryScan({ force: true, includeReadOnly: true }), jobId);
    onLibraryScanSuccess({}, { id: jobId });
    const registry = dbOps.getJSONSetting("pendingLibraryScanJob", scanRegistrySchema);
    assert.ok(registry != null);
    nextJobId = registry.jobId;
    assert.notEqual(nextJobId, jobId);
    assert.ok(registry != null);
    assert.equal(registry.force, true);
    assert.ok(registry != null);
    assert.equal(registry.includeReadOnly, true);
    assert.ok(registry != null);
    assert.equal("changedPaths" in registry, false);
  } finally {
    queue.cancel(jobId);
    if (nextJobId) queue.cancel(nextJobId);
  }
});

test("an exited personal discovery process stops reporting that user's refresh as running", async (t: import("vite-plus/test").TestContext) => {
  const persistence = await import("../../backend/services/discovery/persistence.ts");
  const { getDiscoveryStatus } = await import("../../backend/services/discovery/userDiscovery.ts");
  const jobId = discoveryUserRefreshQueue.enqueue({ userId: 41, requestedAt: Date.now() });
  t.onTestFinished(() => {
    discoveryUserRefreshQueue.cancel(jobId);
  });
  assert.equal(discoveryUserRefreshQueue.claim("worker:exited")?.id, jobId);
  persistence.markDiscoveryRefreshStarted("user:41");
  assert.equal(getDiscoveryStatus(41).isUpdating, true);

  await recoverAbandonedJobs("Worker crashed", "worker");

  const status = getDiscoveryStatus(41);
  assert.equal(status.isUpdating, false);
  assert.equal(status.error, "Worker crashed");
  assert.equal(discoveryUserRefreshQueue.getJob(jobId)?.state, "pending");
});
