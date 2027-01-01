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
import { requireFixture } from "../playlists/fixtures.ts";

const [
  isolatedState,
  { db },
  { dbOps },
  libraryStore,
  managementStore,
  { downloadTracker },
  { downloadWorker },
  { api },
  { recordTrackJobFailed },
  { getAurralHistoryRequests },
  { playlistOperationQueue },
  { processPlaylistOperation },
  { systemTask },
  { systemTaskQueue },
  { saveReadOnlyFolderPaths },
  { flowPlaylistConfig },
  { activatePlaylistDownloadGeneration },
  { runQualityUpgradeCheck },
] = await setupIsolatedBackend(
  "aurral-wanted-monitoring",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/libraryManagementStore.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/services/aurralHistoryService.ts"),
  () => import("../../backend/services/aurralHistoryRequests.ts"),
  () => import("../../backend/services/playlists/playlistOperationQueue.ts"),
  () => import("../../backend/services/playlists/playlistOperations.ts"),
  () => import("../../backend/services/jobs/systemTasks.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/services/libraryFolders.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/downloadJobs/downloadCancellation.ts"),
  () => import("../../backend/services/qualityProfileService.ts"),
);

const server = await listen(
  signedInAs({ id: 1, username: "test", role: "admin", permissions: {} }).route("/api", api),
);
const address = server.address();
assert.ok(address && typeof address !== "string");
const baseUrl = `http://127.0.0.1:${address.port}`;

const managedRoot = path.join(isolatedState.baseDir, "managed");
let sequence = 0;

async function createLibraryJob({
  state = "done",
  albumMonitored = true,
  trackMonitored = albumMonitored,
  inLibrary = true,
  jobHasAlbum = true,
  fileHasAlbum = true,
  playlistType = "library",
  requestGroupId = null,
}: {
  state?: string;
  albumMonitored?: boolean;
  trackMonitored?: boolean;
  inLibrary?: boolean;
  jobHasAlbum?: boolean;
  fileHasAlbum?: boolean;
  playlistType?: string;
  requestGroupId?: string | null;
} = {}) {
  sequence += 1;
  const suffix = String(sequence).padStart(12, "0");
  const albumMbid = `cccccccc-cccc-4ccc-8ccc-${suffix}`;
  const trackMbid = `dddddddd-dddd-4ddd-8ddd-${suffix}`;
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: `mbid:bbbbbbbb-bbbb-4bbb-8bbb-${suffix}`,
    mbid: `bbbbbbbb-bbbb-4bbb-8bbb-${suffix}`,
    name: `Wanted Artist ${sequence}`,
  });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: `release-group:${albumMbid}`,
    mbid: albumMbid,
    releaseGroupMbid: albumMbid,
    artistId: artist.id,
    title: `Wanted Album ${sequence}`,
    metadata: { monitored: albumMonitored },
  });
  managementStore.setLibraryManagement({
    entityKind: "album",
    entityId: album.id,
    monitorMode: albumMonitored ? null : "unmonitored",
  });
  const track = libraryStore.upsertLibraryTrack({
    identityKey: `recording:${trackMbid}`,
    mbid: trackMbid,
    title: `Wanted Track ${sequence}`,
    artistName: artist.name,
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: album.id,
    trackId: track.id,
    trackNumber: 1,
    monitored: trackMonitored,
  });

  const jobId = downloadTracker.addJob(
    {
      artistName: artist.name,
      trackName: track.title,
      albumName: album.title,
      albumMbid: jobHasAlbum ? albumMbid : null,
      trackMbid,
      requestGroupId,
    },
    playlistType,
  );
  assert.ok(jobId != null);
  if (state === "failed") {
    downloadTracker.setFailed(jobId, "No matching source result");
    recordTrackJobFailed(downloadTracker.getJob(jobId), "No matching source result");
    return jobId;
  }
  if (state === "cancelled") {
    downloadTracker.setCancelled(jobId);
    return jobId;
  }
  const filePath = path.join(managedRoot, artist.name, album.title, `${track.title}.mp3`);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, "audio");
  if (inLibrary) {
    libraryStore.upsertLibraryMediaFile({
      scanId: undefined,
      trackId: track.id,
      albumId: fileHasAlbum ? album.id : null,
      source: "aurral",
      path: filePath,
    });
  }
  downloadTracker.setDone(jobId, filePath, album.title);
  downloadTracker.updateQuality(jobId, { tier: "mp3-128", format: "mp3" });
  return jobId;
}

async function request<Body = never>(route: string, options: RequestInit = {}) {
  const response = await fetch(`${baseUrl}${route}`, options);
  const body: Body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}

async function searchAllMissing() {
  const enqueue = vi
    .spyOn(playlistOperationQueue, "enqueuePayload")
    .mockResolvedValue({ queued: true, operationId: 1 });
  try {
    const response = await fetch(`${baseUrl}/api/playlists/research-missing`, { method: "POST" });
    assert.equal(response.status, 202, await response.text());
    const payload = enqueue.mock.calls[0]?.[0];
    assert.ok(payload);
    return await processPlaylistOperation(payload);
  } finally {
    enqueue.mockRestore();
  }
}

async function searchAllUpgrades() {
  const enqueue = vi.spyOn(systemTaskQueue, "enqueue").mockReturnValue(1);
  try {
    const response = await fetch(`${baseUrl}/api/playlists/quality-upgrades`, { method: "POST" });
    assert.equal(response.status, 202, await response.text());
    const payload = enqueue.mock.calls[0]?.[0];
    assert.ok(payload);
    return await systemTask(payload.kind).run(payload, { job: null });
  } finally {
    enqueue.mockRestore();
  }
}

const stopMonitoring = (jobId: string | null) => {
  const { id } = db
    .prepare<unknown[], { id: import("../../backend/db/rows.ts").LibraryTracksRow["id"] }>(
      "SELECT id FROM library_tracks WHERE mbid = ?",
    )
    .get(getJob(jobId).trackMbid)!;
  return request<{ monitored: boolean; cancelledJobIds: string[] }>(`/api/library/tracks/${id}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ monitored: false }),
  });
};

const libraryTrackIdOf = (jobId: string | null) =>
  db
    .prepare<unknown[], { id: import("../../backend/db/rows.ts").LibraryTracksRow["id"] }>(
      "SELECT id FROM library_tracks WHERE mbid = ?",
    )
    .get(getJob(jobId).trackMbid)!.id;

const replacementJobFor = (jobId: string | null) =>
  request<{ id: string }>(
    `/api/library/downloads/tracks/${libraryTrackIdOf(jobId)}/replacement-job`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    },
  );

// A current flow whose download generation is active, as a refresh leaves it.
function createActiveFlow() {
  const flow = flowPlaylistConfig.createFlow({ name: "Linking Flow", size: 10 });
  activatePlaylistDownloadGeneration(flow.id);
  return flow;
}

const upgradeJobsOf = (jobId: string | null) =>
  downloadTracker.getAll().filter((job) => job.upgradeForJobId === jobId);

const upgradedJobIds = () =>
  new Set(
    downloadTracker
      .getAll()
      .filter((job) => job.upgradeForJobId)
      .map((job) => job.upgradeForJobId),
  );

const originalSettings = dbOps.getSettings();
const originalWorkerStart = downloadWorker.start;

beforeAll(async () => {
  await fs.mkdir(managedRoot, { recursive: true });
  downloadWorker.start = async () => {};
});

beforeEach(() => {
  downloadTracker.clearAll();
  resetDatabase(db);
  db.prepare("DELETE FROM library_management").run();
  dbOps.updateSettings({
    ...originalSettings,
    downloadFolderPath: managedRoot,
    integrations: {
      ...originalSettings.integrations,
      slskd: { enabled: true, url: "http://127.0.0.1:9", apiKey: "test-key" },
    },
  });
});

afterAll(async () => {
  downloadWorker.start = originalWorkerStart;
  dbOps.updateSettings(originalSettings);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await cleanupIsolatedState(isolatedState);
});

test("Wanted reports jobs by their track's monitoring, whatever the album's", async () => {
  const monitoredMissing = await createLibraryJob({ state: "failed" });
  const missingInUnmonitoredAlbum = await createLibraryJob({
    state: "failed",
    albumMonitored: false,
  });
  const missingUnmonitoredTrack = await createLibraryJob({
    state: "failed",
    trackMonitored: false,
  });
  const monitoredFile = await createLibraryJob();
  const fileInUnmonitoredAlbum = await createLibraryJob({ albumMonitored: false });
  const unindexedUnmonitoredTrack = await createLibraryJob({
    trackMonitored: false,
    inLibrary: false,
  });
  const monitoredTrackInUnmonitoredAlbum = await createLibraryJob({
    state: "failed",
    albumMonitored: false,
    trackMonitored: true,
  });

  const monitoredById = new Map(
    (await request<{ id: string; monitored: boolean }[]>("/api/playlists/jobs")).map((job) => [
      job.id,
      job.monitored,
    ]),
  );

  assert.deepEqual(
    [
      monitoredMissing,
      missingInUnmonitoredAlbum,
      missingUnmonitoredTrack,
      monitoredFile,
      fileInUnmonitoredAlbum,
      unindexedUnmonitoredTrack,
      monitoredTrackInUnmonitoredAlbum,
    ].map((jobId) => monitoredById.get(jobId)),
    [true, false, false, true, false, false, true],
  );

  const wantedIds = (await request<{ id: string }[]>("/api/playlists/wanted")).map((job) => job.id);
  assert.deepEqual(
    new Set(wantedIds),
    new Set([monitoredMissing, monitoredFile, monitoredTrackInUnmonitoredAlbum]),
  );
});

test("Wanted lists a cancelled download so it can be searched again", async () => {
  const cancelled = await createLibraryJob({ state: "cancelled" });
  const cancelledAlbumTrack = await createLibraryJob({
    state: "cancelled",
    requestGroupId: "album-request-1",
  });

  const wanted = await request<{ id: string; status: string }[]>("/api/playlists/wanted");
  assert.deepEqual(
    wanted.map((job) => job.id),
    [cancelled],
  );

  const sources = await fetch(
    `${baseUrl}/api/playlists/jobs/${cancelled}/manual-search/sources?mode=missing`,
  );
  assert.equal(sources.status, 200);
  const albumTrackSources = await fetch(
    `${baseUrl}/api/playlists/jobs/${cancelledAlbumTrack}/manual-search/sources?mode=missing`,
  );
  assert.equal(albumTrackSources.status, 404);

  assert.equal(await searchAllMissing(), 1);
  assert.equal(getJob(cancelled).status, "pending");
  assert.equal(getJob(cancelledAlbumTrack).status, "cancelled");
});

test("Stop watching takes any missing track off the list until it is asked for again", async () => {
  const flow = createActiveFlow();
  const inLibrary = await createLibraryJob({ state: "failed" });
  const standalone = await createLibraryJob({ state: "failed", jobHasAlbum: false });
  const cancelled = await createLibraryJob({ state: "cancelled", jobHasAlbum: false });
  const inFlow = await createLibraryJob({ state: "failed", playlistType: flow.id });
  const other = await createLibraryJob({ state: "failed" });
  const missingIds = async () =>
    (
      await request<{ items: { id: string }[] }>("/api/playlists/wanted/page?view=missing")
    ).items.map((job) => job.id);
  const stopped = [inLibrary, standalone, cancelled, inFlow];
  assert.deepEqual(new Set(await missingIds()), new Set([...stopped, other]));

  for (const id of stopped)
    await request(`/api/playlists/jobs/${id}/stop-watching`, { method: "POST" });
  assert.deepEqual(await missingIds(), [other]);
  // A cancelled job would also end the daily search for the album's other tracks.
  assert.equal(getJob(inLibrary).status, "failed");
  assert.equal(await searchAllMissing(), 1);
  assert.equal(getJob(other).status, "pending");

  const again = await fetch(`${baseUrl}/api/playlists/jobs/${other}/stop-watching`, {
    method: "POST",
  });
  assert.equal(again.status, 409);

  await request(`/api/playlists/jobs/${standalone}/retry`, { method: "POST" });
  downloadTracker.setFailed(standalone, "No matching source result");
  assert.deepEqual(await missingIds(), [standalone]);
});

test("Wanted leaves out a cancelled upgrade", async () => {
  const base = await createLibraryJob();
  const upgrade = downloadTracker.addUpgradeJob(getJob(base));
  assert.ok(upgrade);
  assert.equal(downloadTracker.setCancelled(upgrade), true);

  const wanted = await request<{ id: string }[]>("/api/playlists/wanted");
  assert.equal(
    wanted.some((job) => job.id === upgrade),
    false,
  );
  assert.equal(await searchAllMissing(), 0);
  assert.equal(getJob(upgrade).status, "cancelled");
});

test("/api/playlists/wanted returns only missing and cutoff-unmet jobs with active upgrade state", async () => {
  const readOnlyRoot = path.join(managedRoot, "readonly");
  await fs.mkdir(readOnlyRoot, { recursive: true });
  saveReadOnlyFolderPaths([readOnlyRoot]);
  try {
    const missingJob = await createLibraryJob({ state: "failed" });
    const cutoffJob = await createLibraryJob();
    const upgradedCutoffJob = await createLibraryJob();
    const unclassifiedCutoffJob = await createLibraryJob();
    downloadTracker.updateQuality(unclassifiedCutoffJob, { tier: null, format: null });

    const preferredJob = await createLibraryJob();
    downloadTracker.updateQuality(preferredJob, { tier: "flac-standard", format: "flac" });

    const externalFile = path.join(readOnlyRoot, "external.mp3");
    await fs.writeFile(externalFile, "audio");
    const externalJob = downloadTracker.addJob(
      { artistName: "External Artist", trackName: "External Track", albumName: "External Album" },
      "library",
    );
    assert.ok(externalJob);
    downloadTracker.setDone(externalJob, externalFile, "External Album");
    downloadTracker.updateQuality(externalJob, { tier: "mp3-128", format: "mp3" });

    const activeUpgrade = downloadTracker.addUpgradeJob(getJob(upgradedCutoffJob));
    assert.ok(activeUpgrade);
    const failedUpgrade = downloadTracker.addUpgradeJob(getJob(cutoffJob));
    assert.ok(failedUpgrade);
    downloadTracker.setFailed(failedUpgrade, "No upgrade found");

    db.prepare("UPDATE download_jobs SET created_at = ? WHERE id = ?").run(1000, missingJob);
    db.prepare("UPDATE download_jobs SET created_at = ?, track_name = ? WHERE id = ?").run(
      2000,
      "Alpha",
      cutoffJob,
    );
    db.prepare("UPDATE download_jobs SET created_at = ?, track_name = ? WHERE id = ?").run(
      2000,
      "Beta",
      upgradedCutoffJob,
    );
    db.prepare("UPDATE download_jobs SET created_at = ? WHERE id = ?").run(
      3000,
      unclassifiedCutoffJob,
    );

    const wanted = await request<
      {
        id: string;
        monitored: boolean;
        albumTrackTitles?: unknown;
      }[]
    >("/api/playlists/wanted");

    assert.deepEqual(
      wanted.map((job) => job.id),
      [unclassifiedCutoffJob, cutoffJob, missingJob],
    );
    const upgrades = await request<{ total: number; items: { id: string }[] }>(
      "/api/playlists/wanted/page?view=upgrades&offset=1",
    );
    assert.equal(upgrades.total, 2);
    assert.deepEqual(
      upgrades.items.map((job) => job.id),
      [cutoffJob],
    );
    const missing = await request<{ total: number; items: { id: string }[] }>(
      "/api/playlists/wanted/page?view=missing",
    );
    assert.deepEqual(
      missing.items.map((job) => job.id),
      [missingJob],
    );
    const byId = new Map(wanted.map((job) => [job.id, job]));
    assert.equal(byId.has(upgradedCutoffJob), false);
    assert.equal(byId.has(cutoffJob), true);
    assert.equal("albumTrackTitles" in byId.get(missingJob)!, false);

    downloadTracker.setFailed(activeUpgrade, "No upgrade found");
    const wantedAfterFailure = await request<{ id: string }[]>("/api/playlists/wanted");
    assert.deepEqual(
      wantedAfterFailure.map((job) => job.id),
      [unclassifiedCutoffJob, cutoffJob, upgradedCutoffJob, missingJob],
    );
  } finally {
    saveReadOnlyFolderPaths([]);
  }
});

test("Search all in Wanted skips unmonitored tracks and keeps monitored tracks of unmonitored albums", async () => {
  const monitoredMissing = await createLibraryJob({ state: "failed" });
  const missingInUnmonitoredAlbum = await createLibraryJob({
    state: "failed",
    albumMonitored: false,
  });
  const missingUnmonitoredTrack = await createLibraryJob({
    state: "failed",
    trackMonitored: false,
  });
  const monitoredFile = await createLibraryJob();
  const fileInUnmonitoredAlbum = await createLibraryJob({ albumMonitored: false });
  const fileOfUnmonitoredTrack = await createLibraryJob({ trackMonitored: false });
  const fileOutsideLibrary = await createLibraryJob({ inLibrary: false });
  const olderJobOfUnmonitoredTrack = await createLibraryJob({
    trackMonitored: false,
    jobHasAlbum: false,
  });
  const olderFileInUnmonitoredAlbum = await createLibraryJob({
    albumMonitored: false,
    jobHasAlbum: false,
    fileHasAlbum: false,
  });
  const fileOfMonitoredTrackInUnmonitoredAlbum = await createLibraryJob({
    albumMonitored: false,
    trackMonitored: true,
  });

  const requeued = await searchAllMissing();
  const upgrades = await searchAllUpgrades();

  assert.equal(requeued, 1);
  assert.deepEqual(
    [monitoredMissing, missingInUnmonitoredAlbum, missingUnmonitoredTrack].map(
      (jobId) => getJob(jobId).status,
    ),
    ["pending", "failed", "failed"],
  );
  const queueStatus = new Map(
    (await getAurralHistoryRequests()).map((item) => [item.jobId, item.status]),
  );
  assert.equal(queueStatus.get(monitoredMissing), "pending");
  const upgraded = upgradedJobIds();
  assert.equal(upgrades, 3);
  assert.deepEqual(
    [
      monitoredFile,
      fileInUnmonitoredAlbum,
      fileOfUnmonitoredTrack,
      fileOutsideLibrary,
      olderJobOfUnmonitoredTrack,
      olderFileInUnmonitoredAlbum,
      fileOfMonitoredTrackInUnmonitoredAlbum,
    ].map((jobId) => upgraded.has(jobId)),
    [true, false, false, true, false, false, true],
  );
});

test("Stopping monitoring a track cancels its queued upgrade and refuses a new one", async () => {
  const unmonitored = await createLibraryJob();
  const other = await createLibraryJob();

  assert.equal(await searchAllUpgrades(), 2);

  const result = await stopMonitoring(unmonitored);
  assert.equal(result.monitored, false);
  const upgrade = requireFixture(upgradeJobsOf(unmonitored)[0]);
  assert.deepEqual(result.cancelledJobIds, [upgrade.id]);
  assert.ok(
    ["cancelled", "cancel_requested"].includes(
      requireFixture(upgradeJobsOf(unmonitored)[0]).status,
    ),
  );
  assert.notEqual(requireFixture(upgradeJobsOf(other)[0]).status, "cancelled");
  assert.equal(getJob(unmonitored).status, "done");

  assert.equal(await searchAllUpgrades(), 0);

  const direct = await fetch(`${baseUrl}/api/playlists/quality-upgrades/library/${unmonitored}`, {
    method: "POST",
  });
  assert.equal(direct.status, 409);
  assert.equal((await direct.json()).code, "unmonitored_track");
  assert.equal(upgradeJobsOf(unmonitored).length, 1);
});

test("a flow track that plays a Library file offers no upgrade, re-search, replacement or Wanted row of its own", async () => {
  const flow = createActiveFlow();
  const control = await createLibraryJob();
  const link = await createLibraryJob({ playlistType: flow.id });
  const post = (route: string) => fetch(`${baseUrl}/api/playlists${route}`, { method: "POST" });

  const controlUpgrade = await post(`/quality-upgrades/library/${control}`);
  assert.equal(controlUpgrade.status, 200);
  assert.equal((await controlUpgrade.json()).queued, 1);

  assert.equal((await post(`/quality-upgrades/${flow.id}/${link}`)).status, 409);
  assert.equal((await post(`/flows/${flow.id}/tracks/${link}/research`)).status, 409);
  const sources = await fetch(
    `${baseUrl}/api/playlists/jobs/${link}/manual-search/sources?mode=replacement&playlistId=${flow.id}`,
  );
  assert.equal(sources.status, 404);
  const wanted = await request<{ id: string }[]>("/api/playlists/wanted");
  assert.equal(
    wanted.some((job) => job.id === link),
    false,
  );
  assert.deepEqual(upgradeJobsOf(link), []);
});

test("the Library's re-search of a song a flow plays uses a Library job", async () => {
  const flow = createActiveFlow();
  const libraryJob = await createLibraryJob();
  const shared = getJob(libraryJob);
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
  try {
    const newerLink = requireFixture(
      downloadTracker.addJob(
        { artistName: shared.artistName, trackName: shared.trackName, trackMbid: shared.trackMbid },
        flow.id,
      ),
    );
    downloadTracker.setDone(newerLink, requireFixture(shared.finalPath), shared.albumName);
  } finally {
    vi.useRealTimers();
  }
  assert.equal((await replacementJobFor(libraryJob)).id, libraryJob);

  const onlyLink = await createLibraryJob({ playlistType: flow.id });
  const sourceJob = await replacementJobFor(onlyLink);
  assert.notEqual(sourceJob.id, onlyLink);
  assert.equal(getJob(sourceJob.id).playlistType, "library");
  assert.equal(getJob(sourceJob.id).finalPath, getJob(onlyLink).finalPath);
  await processPlaylistOperation({
    kind: "library-track-research",
    trackId: libraryTrackIdOf(onlyLink),
  });
  assert.equal(requireFixture(upgradeJobsOf(sourceJob.id)[0]).playlistId, "library");
  assert.deepEqual(upgradeJobsOf(onlyLink), []);
});

test("the upgrade check upgrades a Library file a flow plays through a Library job", async () => {
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    qualityProfile: { automaticUpgrades: true },
  });
  const flow = createActiveFlow();
  const control = await createLibraryJob();
  const link = await createLibraryJob({ playlistType: flow.id });

  await runQualityUpgradeCheck();

  assert.equal(upgradeJobsOf(control).length, 1);
  assert.deepEqual(upgradeJobsOf(link), []);
  const upgrade = requireFixture(
    downloadTracker.getAll().find((job) => job.upgradeForJobId && job.upgradeForJobId !== control),
  );
  assert.equal(upgrade.playlistId, "library");
  const source = getJob(upgrade.upgradeForJobId);
  assert.equal(source.playlistType, "library");
  assert.equal(source.finalPath, getJob(link).finalPath);
});

test("a Library track opens a manual replacement search on the job that filed it, even from a flow the user cannot open", async () => {
  const jobId = await createLibraryJob({ playlistType: "deleted-flow" });
  const { id: trackId } = db
    .prepare<unknown[], { id: import("../../backend/db/rows.ts").LibraryTracksRow["id"] }>(
      "SELECT id FROM library_tracks WHERE mbid = ?",
    )
    .get(getJob(jobId).trackMbid)!;

  const job = await request<{ id: string }>(
    `/api/library/downloads/tracks/${trackId}/replacement-job`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    },
  );
  assert.equal(job.id, jobId);

  const sources = await request<{ sources: { id: string }[] }>(
    `/api/playlists/jobs/${job.id}/manual-search/sources?mode=replacement`,
  );
  assert.ok(sources.sources.some((source) => source.id === "slskd"));
});

test("Wanted skips external done files outside the Library folder while keeping owned ones", async () => {
  const ownedId = await createLibraryJob();
  const externalId = downloadTracker.addJob(
    { artistName: "External Artist", trackName: "External Song" },
    "library",
  );
  assert.ok(externalId);
  downloadTracker.setDone(externalId, "/outside/external-song.mp3");

  const candidates = downloadTracker.getWantedCandidates(["flac-hires", "flac-standard"], {
    downloadRoot: managedRoot,
  });
  assert.equal(
    candidates.some((job) => job.id === ownedId),
    true,
  );
  assert.equal(
    candidates.some((job) => job.id === externalId),
    false,
  );

  const wanted = await request<{ id: string }[]>("/api/playlists/wanted");
  assert.deepEqual(
    wanted.map((job) => job.id),
    [ownedId],
  );
});

test("reused Library files inherit quality and upgrade checks heal unclassified duplicates sharing a path", async () => {
  const originalId = await createLibraryJob();
  const original = getJob(originalId);
  assert.ok(original.finalPath);
  downloadTracker.updateQuality(originalId, {
    tier: "flac-standard",
    format: "flac",
    sampleRate: 44100,
    bitDepth: 16,
    checkedAt: Date.now(),
  });

  const reusedId = downloadTracker.addJob(
    {
      artistName: original.artistName,
      trackName: original.trackName,
      albumName: original.albumName,
    },
    "library",
  );
  assert.ok(reusedId);
  downloadTracker.setDone(reusedId, original.finalPath, original.albumName, null, {
    reusedLibraryFile: true,
  });
  assert.equal(getJob(reusedId).qualityTier, "flac-standard");
  assert.ok(getJob(reusedId).qualityCheckedAt != null);

  db.prepare(
    "UPDATE download_jobs SET quality_tier = NULL, quality_checked_at = NULL WHERE id = ?",
  ).run(reusedId);
  const wantedBefore = await request<{ id: string }[]>("/api/playlists/wanted");
  assert.deepEqual(wantedBefore, []);

  const { runQualityUpgradeCheck } =
    await import("../../backend/services/qualityProfileService.ts");
  await runQualityUpgradeCheck({ force: true, playlistIds: ["library"], limit: null });
  assert.equal(getJob(reusedId).qualityTier, "flac-standard");
  assert.ok(getJob(reusedId).qualityCheckedAt != null);

  const wantedAfter = await request<{ id: string }[]>("/api/playlists/wanted");
  assert.deepEqual(wantedAfter, []);

  const mediaOnlyJobId = await createLibraryJob();
  const mediaOnlyJob = getJob(mediaOnlyJobId);
  assert.ok(mediaOnlyJob.finalPath);
  downloadTracker.removeJob(mediaOnlyJobId);
  db.prepare("UPDATE library_media_files SET quality_json = ? WHERE path = ?").run(
    JSON.stringify({ format: "flac", sampleRate: 44100, bitsPerSample: 16 }),
    mediaOnlyJob.finalPath,
  );
  const reusedFromMediaId = downloadTracker.addJob(
    {
      artistName: mediaOnlyJob.artistName,
      trackName: mediaOnlyJob.trackName,
      albumName: mediaOnlyJob.albumName,
    },
    "library",
  );
  assert.ok(reusedFromMediaId);
  downloadTracker.setDone(reusedFromMediaId, mediaOnlyJob.finalPath, mediaOnlyJob.albumName, null, {
    reusedLibraryFile: true,
  });
  assert.equal(getJob(reusedFromMediaId).qualityTier, "flac-standard");
});

test("Cutoff unmet deduplicates by file path and hides all siblings while any upgrade for that file is active", async () => {
  const firstId = await createLibraryJob();
  const first = getJob(firstId);
  assert.ok(first.finalPath);

  const siblingId = downloadTracker.addJob(
    { artistName: first.artistName, trackName: first.trackName, albumName: first.albumName },
    "library",
  );
  assert.ok(siblingId);
  downloadTracker.setDone(siblingId, first.finalPath, first.albumName, null, {
    reusedLibraryFile: true,
  });

  downloadTracker.updateQuality(firstId, { tier: "mp3-192", format: "mp3", bitrateKbps: 192 });
  assert.equal(getJob(siblingId).qualityTier, "mp3-192");

  const wantedBefore = await request<{ id: string }[]>("/api/playlists/wanted");
  assert.equal(wantedBefore.length, 1);

  const upgradeId = downloadTracker.addUpgradeJob(getJob(firstId));
  assert.ok(upgradeId);
  const wantedWhilePending = await request<{ id: string }[]>("/api/playlists/wanted");
  assert.deepEqual(wantedWhilePending, []);

  downloadTracker.setBlocked(upgradeId, "Needs review");
  const wantedWhileBlocked = await request<{ id: string }[]>("/api/playlists/wanted");
  assert.deepEqual(wantedWhileBlocked, []);

  downloadTracker.setFailed(upgradeId, "No upgrade found");
  const wantedAfterFailure = await request<{ id: string }[]>("/api/playlists/wanted");
  assert.equal(wantedAfterFailure.length, 1);
});

function getJob(id: Parameters<typeof downloadTracker.getJob>[0]) {
  const job = downloadTracker.getJob(id);
  assert.ok(job, `Expected download job ${id}`);
  return job;
}
