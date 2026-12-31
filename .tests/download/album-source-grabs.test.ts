import "../helpers/unpacedMetadata.ts";
import { isStepFrom, stepFrom, usenetCandidate } from "./fixtures.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import { testUser } from "../helpers/userFixtures.ts";
import { insertJob } from "../helpers/jobs.ts";
import type { PipelinePayload } from "../../backend/services/downloadPipeline.ts";
import {
  createTrackedJob,
  startWorkerForQueuedWork,
  trackedJob,
  usenetIndexer,
  usenetRelease,
} from "./fixtures.ts";
import { test, afterAll, afterEach, vi, type TestContext } from "vite-plus/test";
import assert from "node:assert/strict";
import { basename, dirname, join } from "node:path";
import { cp, mkdir, readdir, rm, stat, utimes } from "node:fs/promises";
import { parseFile } from "music-metadata";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";
import { writeAudioFixture } from "../helpers/flacFixture.ts";
import { brainzmashGroup, serveGroups } from "../helpers/releaseFixture.ts";
import { requireFixture } from "../playlists/fixtures.ts";

type SourcePayload = import("../../backend/services/download/sourcePipeline.ts").SourcePayload;
const [
  state,
  { dbOps, userOps },
  { downloadTracker },
  { getDownloadClient },
  { processSourcePipelinePayload, discardSourceWork },
  { usenetSource },
  { processPipelinePayload, failPipelineJob },
  { downloadWorker, startWorkerIfPending },
  { buildSlskdRankingHistoryOptions },
  { prowlarrClient },
  {
    beginDownloadAttempt,
    cancelPlaylistDownloadGeneration,
    getActiveDownloadAttemptId,
    setActiveDownloadAttemptId,
  },
  { queueQualityUpgrade, runQualityUpgradeCheck },
  { resolveDownloadRoot },
  { api },
  { flowPlaylistConfig },
  { downloadPipelineQueue },
  { db },
  { stopDownloadPipelineWorker },
  { getAurralHistoryRequests },
  {
    upsertLibraryArtist,
    upsertLibraryAlbum,
    upsertLibraryTrack,
    linkLibraryAlbumTrack,
    upsertLibraryMediaFile,
  },
  { libraryManager },
  { systemTask },
  { systemTaskQueue },
] = await setupIsolatedBackend(
  "album-source-grabs",
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/download/downloadClientSettings.ts"),
  () => import("../../backend/services/download/sourcePipeline.ts"),
  () => import("../../backend/services/usenetSource.ts"),
  () => import("../../backend/services/downloadPipeline.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
  () => import("../../backend/services/slskdTransferHistory.ts"),
  () => import("../../backend/services/prowlarrClient.ts"),
  () => import("../../backend/services/downloadJobs/downloadCancellation.ts"),
  () => import("../../backend/services/qualityProfileService.ts"),
  () => import("../../backend/services/downloadPaths.ts"),
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/downloadPipelineWorker.ts"),
  () => import("../../backend/services/aurralHistoryRequests.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/libraryManager.ts"),
  () => import("../../backend/services/jobs/systemTasks.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
);

afterEach(async () => {
  await downloadWorker.stopAndDrain();
  for (const job of downloadTracker.getAll()) downloadTracker.removeJob(job.id);
  db.exec("DELETE FROM rejected_download_sources");
});

afterAll(async () => {
  await cleanupIsolatedState(state);
});

type SourceHelpers = Parameters<typeof processSourcePipelinePayload>[2];

const failOnSourceFallback = {
  failOrTryNextSource: async (_: unknown, __: unknown, reason: string): Promise<never> => {
    throw new Error(reason);
  },
};

const runUsenet = (payload: SourcePayload, helpers: SourceHelpers = failOnSourceFallback) =>
  processSourcePipelinePayload(payload, usenetSource, helpers);

async function runToEnd(
  payload: PipelinePayload | null | undefined,
  helpers: SourceHelpers = failOnSourceFallback,
) {
  while (isStepFrom(payload, "usenet")) payload = await runUsenet(payload, helpers);
  return payload;
}

// Serves the album's one release from the metadata provider and returns its ID.
async function serveRelease(
  t: TestContext,
  group: string | string[],
  titles: string[],
  title: string = "Album",
) {
  const groups = [group].flat();
  await serveGroups(
    t,
    groups.map((id) =>
      brainzmashGroup({
        id,
        title,
        artist: "The Band",
        artistId: "the-band",
        releases: [
          { id: `${id}-release`, tracks: titles.map((title) => ({ title, durationMs: 1000 })) },
        ],
      }),
    ),
  );
  return `${groups[0]}-release`;
}

function useSlskd() {
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      metadata: settings.integrations?.metadata,
      slskd: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
}

async function writeTracks(
  folder: string,
  titles: string[],
  numbers: number[] = titles.map((_, index) => index + 1),
) {
  await mkdir(folder, { recursive: true });
  const files: string[] = [];
  for (const [index, title] of titles.entries()) {
    files.push(
      await writeAudioFixture(
        join(folder, `${String(numbers[index]).padStart(2, "0")} ${title}.flac`),
        { tags: { title, artist: "The Band" }, overwrite: true },
      ),
    );
  }
  return files;
}

function addAlbumJobs(
  group: string,
  titles: string[],
  wanted: string[] = titles,
  {
    requestGroupId = group,
    playlist = "library",
  }: { requestGroupId?: string | null; playlist?: string } = {},
) {
  const ids = wanted.map((trackName) =>
    createTrackedJob(
      downloadTracker,
      {
        artistName: "The Band",
        albumName: "Album",
        albumMbid: group,
        trackName,
        trackNumber: titles.indexOf(trackName) + 1,
        durationMs: 1000,
        requestGroupId,
        albumTrackCount: titles.length,
        albumTrackTitles: titles,
      },
      playlist,
    ),
  );
  assert.ok(ids.every((value) => value != null));
  const downloadAttemptId = beginDownloadAttempt(requireFixture(ids[0]));
  for (const id of ids) setActiveDownloadAttemptId(id, downloadAttemptId);
  for (const id of ids.slice(1)) downloadTracker.setDownloading(id);
  return ids;
}

async function makeAlbum(t: TestContext, group: string, served: string[] = [group]) {
  const titles = ["First", "Second"];
  const folder = join(state.baseDir, group);
  const files = await writeTracks(folder, titles);
  const ids = addAlbumJobs(group, titles);
  assert.ok(ids.every((value) => value != null));
  const jobId = requireFixture(ids[0]);
  return {
    folder,
    files,
    ids,
    payload: {
      source: "usenet" as const,
      phase: "download",
      jobId,
      downloadAttemptId: getActiveDownloadAttemptId(jobId),
      playlistId: "library",
      playlistGeneration: 0,
      releaseMbid: served.length ? await serveRelease(t, served, titles) : `${group}-release`,
      destination: `The Band/${group}`,
      albumGrab: true,
      albumGroupJobIds: ids,
    },
  };
}

test("one Usenet NZB fills two sibling jobs", async (t) => {
  const album = await makeAlbum(t, "usenet-grab");
  const client = getDownloadClient("nzbget");
  vi.spyOn(prowlarrClient, "downloadNzb").mockImplementation(async () =>
    Buffer.from("<nzb></nzb>"),
  );
  const append = vi
    .spyOn(client, "appendNzb")
    .mockImplementation(async () => ({ nzbId: 101, nzbName: "Album" }));
  vi.spyOn(client, "getHistoryItem").mockImplementation(async () => ({
    Status: "SUCCESS",
    FinalDir: album.folder,
  }));
  const candidate = usenetCandidate({
    guid: "release-one",
    title: "The Band - Album",
    album: "Other Release",
    downloadUrl: "https://nzb.test/release",
  });
  const queued = await runUsenet({ ...album.payload, candidates: [candidate], candidateIndex: 0 });
  assert.ok(isStepFrom(queued, "usenet"));
  assert.equal(append.mock.calls.length, 1);
  assert.equal(queued.phase, "poll");
  const polled = await runUsenet(queued);
  assert.ok(isStepFrom(polled, "usenet"));
  assert.equal(polled.phase, "finalize");
  await runUsenet(polled);
  for (const id of album.ids) {
    const job = downloadTracker.getJob(id);
    assert.ok(job != null);
    assert.deepEqual([job.status, job.albumName], ["done", "Album"]);
    assert.ok((await stat(job.finalPath!)).isFile());
  }
  const { getAurralHistoryRequests } =
    await import("../../backend/services/aurralHistoryRequests.ts");
  const activity = (await getAurralHistoryRequests()).filter((item) =>
    album.ids.includes(item.jobId!),
  );
  assert.equal(activity.length, 2);
  assert.ok(
    activity.every(
      (item) => item.downloadMethod === "album" && item.actualDownloadSource === "usenet",
    ),
  );
});

async function twoEditions(t: TestContext, group: string) {
  const groups = [group, `${group}-deluxe`];
  const editions = [await makeAlbum(t, group, groups), await makeAlbum(t, groups[1]!, [])];
  vi.spyOn(downloadWorker, "start").mockImplementation(async () => {});
  vi.spyOn(downloadPipelineQueue, "start").mockImplementation(async () => undefined);
  for (const edition of editions) {
    downloadTracker.setDownloading(edition.ids[0]!);
    const queued = downloadPipelineQueue.enqueue(structuredClone(edition.payload));
    t.onTestFinished(() => {
      downloadPipelineQueue.cancel(queued);
    });
  }
  const nzbget = mockNzbget(t, editions[0]!.folder, [77, 78]);
  const candidate = usenetCandidate({
    guid: `${group}-release`,
    title: "The Band - Album",
    album: "Album",
    downloadUrl: "https://nzb.test/release",
  });
  const start = (edition: (typeof editions)[number]) =>
    runUsenet({ ...edition.payload, candidates: [candidate], candidateIndex: 0 });
  const landed = () =>
    editions
      .flatMap((edition) => edition.ids)
      .map((id) => {
        const job = downloadTracker.getJob(id);
        return [job?.albumMbid, job?.trackName, job?.status];
      });
  return { editions, nzbget, start, landed };
}

test("album grabs for two editions that pick the same Usenet release share one download, and both land", async (t) => {
  const { editions, nzbget, start, landed } = await twoEditions(t, "shared-grab");

  const started = await Promise.all(editions.map(start));
  assert.equal(nzbget.append.mock.calls.length, 1);
  assert.deepEqual(pendingIds(started), ["nzbget:77", "nzbget:77"]);

  for (const step of started) await runToEnd(step);
  assert.deepEqual(landed(), [
    ["shared-grab", "First", "done"],
    ["shared-grab", "Second", "done"],
    ["shared-grab-deluxe", "First", "done"],
    ["shared-grab-deluxe", "Second", "done"],
  ]);
  assert.equal(nzbget.removed.mock.calls.length, 1);
});

test("cancelling an album grab keeps the shared Usenet download while another album grab imports it", async (t) => {
  const { editions, nzbget, start, landed } = await twoEditions(t, "cancelled-grab");
  const [first, second] = await Promise.all(editions.map(start));
  const leader = editions[0]!.ids[0];
  const setDone = downloadTracker.setDone.bind(downloadTracker);
  let cancelled: Promise<void> | undefined;
  vi.spyOn(downloadTracker, "setDone").mockImplementation((id, ...rest) => {
    const done = setDone(id, ...rest);
    if (id === leader) cancelled = discardSourceWork(stepFrom(second, "usenet"), usenetSource);
    return done;
  });

  await runToEnd(first);
  assert.ok(cancelled);
  await cancelled;
  assert.equal(nzbget.removed.mock.calls.length, 1);
  assert.deepEqual(landed().slice(0, 2), [
    ["cancelled-grab", "First", "done"],
    ["cancelled-grab", "Second", "done"],
  ]);
});

test("an album grab that crashed while importing lets go of the shared Usenet download when it runs again", async (t) => {
  const { editions, start } = await twoEditions(t, "crashed-grab");
  const staging = join(state.dataDir, "_staging", "usenet");
  const leftBefore = new Set(await readdir(staging).catch((): string[] => []));
  const [first, second] = await Promise.all(editions.map(start));
  const finalize = stepFrom(await runUsenet(stepFrom(first, "usenet")), "usenet");
  downloadTracker.setDone(editions[0]!.ids[0]!, join(state.baseDir, "crashed-grab.flac"));

  await runToEnd(second);
  await processPipelinePayload(finalize);
  assert.deepEqual(
    (await readdir(staging)).filter((name) => !leftBefore.has(name)),
    [],
  );
});

test("an album grab never joins a Usenet release another album grab is already importing", async (t) => {
  const { editions, nzbget, start, landed } = await twoEditions(t, "imported-grab");

  const first = await runUsenet(stepFrom(await start(editions[0]!), "usenet"));
  assert.equal(stepFrom(first, "usenet").phase, "finalize");
  const second = await start(editions[1]!);
  assert.deepEqual(pendingIds([second]), ["nzbget:78"]);
  assert.equal(nzbget.append.mock.calls.length, 2);

  await runToEnd(first);
  await runToEnd(second);
  assert.deepEqual(landed(), [
    ["imported-grab", "First", "done"],
    ["imported-grab", "Second", "done"],
    ["imported-grab-deluxe", "First", "done"],
    ["imported-grab-deluxe", "Second", "done"],
  ]);
});

test("a Usenet NZB short of the pinned release imports nothing, blocks it for every track, and hands the album to the next album source", async (t: import("vite-plus/test").TestContext) => {
  const group = "usenet-short-release";
  const titles = ["First", "Second", "Third"];
  const folder = join(state.baseDir, group);
  await writeTracks(folder, titles.slice(0, 2));
  const ids = addAlbumJobs(group, titles);
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      prowlarr: { enabled: true, url: "http://127.0.0.1:9", apiKey: "disposable" },
      nzbget: { enabled: true, url: "http://127.0.0.1:9", priority: 1 },
      deemix: { enabled: true, url: "http://127.0.0.1:9", priority: 2 },
    },
  });
  t.onTestFinished(() => dbOps.updateSettings(settings));
  const client = getDownloadClient("nzbget");
  vi.spyOn(client, "deleteHistoryItem").mockImplementation(async () => true);
  vi.spyOn(client, "deleteQueueItem").mockImplementation(async () => true);
  const releaseMbid = await serveRelease(t, group, titles);
  vi.spyOn(client, "getHistoryItem").mockImplementation(async () => ({
    Status: "SUCCESS",
    FinalDir: folder,
  }));
  const polled = await runUsenet({
    source: "usenet" as const,
    phase: "poll",
    jobId: requireFixture(ids[0]),
    playlistId: "library",
    playlistGeneration: 0,
    downloadAttemptId: getActiveDownloadAttemptId(requireFixture(ids[0])),
    destination: `The Band/${group}`,
    albumGrab: true,
    albumGroupJobIds: ids,
    releaseMbid,
    pendingId: "nzbget:7",
    candidateIndex: 0,
    candidates: [
      usenetCandidate({
        guid: "short-release",
        title: "The Band - Album",
        album: "Album",
        downloadUrl: "https://nzb.test/short",
      }),
    ],
  });
  assert.ok(isStepFrom(polled, "usenet"));
  const next = await runUsenet(polled);
  assert.ok(next != null);
  assert.deepEqual(
    [next.source, next.phase, next.albumGrab, next.jobId],
    ["deemix", "search", true, ids[0]],
  );
  assert.deepEqual(next.albumGroupJobIds, ids);
  assert.equal(next.releaseMbid, releaseMbid);
  for (const id of ids) {
    const job = downloadTracker.getJob(id);
    assert.ok(job != null);
    assert.notEqual(job.status, "done");
    assert.deepEqual(job.deniedRemoteSources, [["usenet", "album:short-release"]]);
  }
});

async function makeUpgrades(
  group: string,
  titles: string[],
  { files = titles }: { files?: string[] } = {},
) {
  const folder = join(state.baseDir, group);
  const originals = join(state.baseDir, `${group}-originals`);
  await mkdir(folder, { recursive: true });
  await mkdir(originals, { recursive: true });
  for (const [index, title] of files.entries()) {
    await writeAudioFixture(join(folder, `0${index + 1} ${title}.flac`), {
      tags: { title, artist: "The Band" },
    });
  }
  const upgradeIds: (string | null)[] = [];
  for (const [index, title] of titles.entries()) {
    const original = join(originals, `${index} ${title}.mp3`);
    await writeAudioFixture(original, { codec: "mp3" });
    const sourceId = createTrackedJob(
      downloadTracker,
      { artistName: "The Band", albumName: group, trackName: title, durationMs: 1000 },
      "library",
    );
    assert.ok(sourceId != null);
    downloadTracker.setDone(sourceId, original, group);
    downloadTracker.updateQuality(sourceId, { tier: "mp3-128" });
    const upgradeId = downloadTracker.addUpgradeJob(trackedJob(downloadTracker, sourceId));
    assert.ok(upgradeId != null);
    downloadTracker.setDownloading(upgradeId);
    upgradeIds.push(upgradeId);
  }
  const candidate = usenetCandidate({
    guid: `${group}-release`,
    title: `The Band - ${group} FLAC`,
    album: group,
    downloadUrl: `https://nzb.test/${group}`,
  });
  const start = (jobId: string, helpers: SourceHelpers) =>
    runUsenet(
      {
        source: "usenet" as const,
        phase: "download",
        jobId,
        upgradeForJobId: trackedJob(downloadTracker, jobId).upgradeForJobId,
        playlistId: "library",
        playlistGeneration: 0,
        destination: `The Band/${group}`,
        candidates: [candidate],
        candidateIndex: 0,
      },
      helpers,
    );
  return { folder, upgradeIds, start };
}

async function holdDownloadWorker() {
  await downloadWorker.waitForIdle();
  if (downloadWorker.running) await downloadWorker.stopAndDrain();
  const start = vi.spyOn(downloadWorker, "start").mockImplementation(async () => {});
  return async () => {
    start.mockRestore();
    await downloadWorker.start();
    await downloadWorker.waitForIdle();
  };
}

function mockNzbget(t: TestContext, folder: string, nzbIds: number[] = [77]) {
  const client = getDownloadClient("nzbget");
  vi.spyOn(client, "isConfigured").mockImplementation(() => true);
  vi.spyOn(prowlarrClient, "downloadNzb").mockImplementation(async () =>
    Buffer.from("<nzb></nzb>"),
  );
  const append = vi
    .spyOn(client, "appendNzb")
    .mockImplementation(async () => ({ nzbId: nzbIds.shift() ?? 99, nzbName: "Album" }));
  vi.spyOn(client, "getHistoryItem").mockImplementation(async (nzbId) => ({
    NZBID: Number(nzbId),
    Status: "SUCCESS",
    FinalDir: folder,
  }));
  const removed = vi.spyOn(client, "deleteHistoryItem").mockImplementation(async () => true);
  const discarded = vi.spyOn(client, "deleteQueueItem").mockImplementation(async () => true);
  return { append, removed, discarded };
}

const pendingIds = (steps: (PipelinePayload | null)[]) =>
  steps.map((step) => stepFrom(step, "usenet").pendingId);

test("upgrades for two tracks of one album share a single Usenet download, handed over once", async (t) => {
  const titles = ["First", "Second"];
  const { folder, upgradeIds, start } = await makeUpgrades("shared-upgrade", titles);
  const { append, removed } = mockNzbget(t, folder);

  const started = await Promise.all(upgradeIds.map((id) => start(id!, failOnSourceFallback)));
  assert.equal(append.mock.calls.length, 1);
  assert.deepEqual(pendingIds(started), ["nzbget:77", "nzbget:77"]);

  await runToEnd(started[0]);
  assert.equal(downloadTracker.getJob(upgradeIds[0]), null);
  await runToEnd(started[1]);
  assert.equal(downloadTracker.getJob(upgradeIds[1]), null);
  assert.equal(removed.mock.calls.length, 1);
  const upgraded = downloadTracker
    .getAll()
    .filter((job) => job.albumName === "shared-upgrade" && !job.upgradeForJobId);
  assert.deepEqual(upgraded.map((job) => job.trackName).sort(), titles);
  for (const job of upgraded) {
    assert.match(job.finalPath!, /\.flac$/);
    assert.ok((await stat(job.finalPath!)).isFile());
  }
});

test("the last upgrade to reject a shared Usenet download removes it", async (t) => {
  const { folder, upgradeIds, start } = await makeUpgrades("shared-rejected", ["First", "Second"], {
    files: ["Other", "Another"],
  });
  const { append, discarded } = mockNzbget(t, folder);
  const ended: string[] = [];
  const helpers = {
    failOrTryNextSource: async (_: unknown, job: { id: string }) => {
      ended.push(job.id);
      return null;
    },
  };

  const started = await Promise.all(upgradeIds.map((id) => start(id!, helpers)));
  assert.equal(append.mock.calls.length, 1);
  await runToEnd(started[0], helpers);
  assert.equal(discarded.mock.calls.length, 0);
  await runToEnd(started[1], helpers);
  assert.deepEqual(ended.sort(), [...upgradeIds].sort());
  assert.equal(discarded.mock.calls.length, 1);
});

test("an upgrade never joins a Usenet download that is being removed", async (t) => {
  const { folder, upgradeIds, start } = await makeUpgrades(
    "removing-download",
    ["First", "Second"],
    { files: ["Other"] },
  );
  const { append, discarded } = mockNzbget(t, folder, [101, 102]);
  let finishRemoval!: () => void;
  let removalStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    removalStarted = resolve;
  });
  discarded.mockImplementation(() => {
    removalStarted();
    return new Promise<boolean>((resolve) => {
      finishRemoval = () => resolve(true);
    });
  });
  const helpers = { failOrTryNextSource: async () => null };

  const rejecting = runToEnd(await start(upgradeIds[0]!, helpers), helpers);
  await started;
  const next = await start(upgradeIds[1]!, helpers);
  finishRemoval();
  await rejecting;

  assert.equal(append.mock.calls.length, 2);
  assert.deepEqual(pendingIds([next]), ["nzbget:102"]);
});

test("upgrades for two copies of one track share the release without moving its file early", async (t) => {
  const { folder, upgradeIds, start } = await makeUpgrades("same-track", ["First", "First"], {
    files: ["First"],
  });
  const { append } = mockNzbget(t, folder, [81, 82]);

  const started = await Promise.all(upgradeIds.map((id) => start(id!, failOnSourceFallback)));
  assert.equal(append.mock.calls.length, 1);
  assert.deepEqual(pendingIds(started), ["nzbget:81", "nzbget:81"]);
  await runToEnd(started[0]);
  await runToEnd(started[1]);
  const upgraded = downloadTracker
    .getAll()
    .filter((job) => job.albumName === "same-track" && !job.upgradeForJobId);
  assert.equal(upgraded.length, 2);
  for (const job of upgraded) assert.ok((await stat(job.finalPath!)).isFile());
});

test("overlapping static playlists share one Usenet release across their track jobs", async (t) => {
  const group = "shared-playlist-release";
  const folder = join(state.baseDir, group);
  await writeTracks(folder, ["First", "Second"]);
  const firstPlaylist = flowPlaylistConfig.createStaticPlaylist({
    name: "Shared Usenet release A",
    tracks: [],
  });
  const secondPlaylist = flowPlaylistConfig.createStaticPlaylist({
    name: "Shared Usenet release B",
    tracks: [],
  });
  const requests = [
    { playlistId: firstPlaylist.id, trackName: "First" },
    { playlistId: secondPlaylist.id, trackName: "First" },
    { playlistId: secondPlaylist.id, trackName: "Second" },
  ];
  const jobs = requests.map(({ playlistId, trackName }) => {
    const id = createTrackedJob(
      downloadTracker,
      { artistName: "The Band", albumName: group, trackName, durationMs: 1000 },
      "static",
      { playlistId },
    );
    assert.ok(id != null);
    downloadTracker.setDownloading(id);
    return id;
  });
  const candidate = usenetCandidate({
    guid: `${group}-guid`,
    title: `The Band - ${group}`,
    album: group,
    downloadUrl: `https://nzb.test/${group}`,
  });
  const { append, removed } = mockNzbget(t, folder, [84, 85, 86]);
  const started = await Promise.all(
    jobs.map((jobId, index) =>
      runUsenet({
        source: "usenet",
        phase: "download",
        jobId,
        playlistId: requireFixture(requests[index]).playlistId,
        playlistGeneration: 0,
        destination: `The Band/${group}-${index}`,
        candidates: [candidate],
        candidateIndex: 0,
      }),
    ),
  );

  assert.equal(append.mock.calls.length, 1);
  assert.deepEqual(pendingIds(started), ["nzbget:84", "nzbget:84", "nzbget:84"]);
  for (const payload of started) await runToEnd(payload);
  assert.equal(removed.mock.calls.length, 1);
  for (const jobId of jobs) {
    const job = downloadTracker.getJob(jobId);
    assert.ok(job != null);
    assert.equal(job.status, "done");
    assert.ok((await stat(job.finalPath)).isFile());
  }
});

test("after a failed Usenet submission, one waiting upgrade submits the release for the others", async () => {
  const { upgradeIds, start } = await makeUpgrades("failed-submission", [
    "First",
    "Second",
    "Third",
  ]);
  const client = getDownloadClient("nzbget");
  let fetches = 0;
  vi.spyOn(prowlarrClient, "downloadNzb").mockImplementation(async () => {
    fetches += 1;
    if (fetches === 1) throw new Error("HTTP 429");
    return Buffer.from("<nzb></nzb>");
  });
  const append = vi
    .spyOn(client, "appendNzb")
    .mockImplementation(async () => ({ nzbId: 91, nzbName: "Album" }));
  const helpers = { failOrTryNextSource: async () => null };

  const started = await Promise.all(upgradeIds.map((id) => start(id!, helpers)));
  assert.equal(fetches, 2);
  assert.equal(append.mock.calls.length, 1);
  assert.deepEqual(pendingIds(started.filter(Boolean)), ["nzbget:91", "nzbget:91"]);
});

// A Library track at MP3 128 pinned to its album's release, beside a
// sibling of the same request still waiting to download.
async function pinnedUpgrade(
  t: import("vite-plus/test").TestContext,
  group: string,
  { releaseCodec = "flac" }: { releaseCodec?: string } = {},
) {
  const titles = ["First", "Second"];
  const releaseMbid = await serveRelease(t, group, titles, group);
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      metadata: settings.integrations?.metadata,
      prowlarr: { enabled: true, url: "http://127.0.0.1:9", apiKey: "disposable" },
      nzbget: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
  const original = join(resolveDownloadRoot(), "The Band", group, "02 - Second.mp3");
  await writeAudioFixture(original, { codec: "mp3" });
  const folder = join(state.baseDir, `${group}-release`);
  for (const [index, title] of titles.entries()) {
    await writeAudioFixture(join(folder, `0${index + 1} ${title}.${releaseCodec}`), {
      codec: releaseCodec === "flac" ? "flac" : "mp3",
      input: "sine=f=440:r=44100",
      tags: { title, artist: "The Band" },
    });
  }
  const album = {
    artistName: "The Band",
    albumName: group,
    albumMbid: group,
    releaseMbid,
    requestGroupId: group,
    durationMs: 1000,
    albumTrackCount: 2,
    albumTrackTitles: titles,
  };
  const sourceId = createTrackedJob(
    downloadTracker,
    { ...album, trackName: "Second", trackNumber: 2 },
    "library",
  );
  assert.ok(sourceId != null);
  downloadTracker.setDone(sourceId, original, group);
  downloadTracker.updateQuality(sourceId, { tier: "mp3-128" });
  const siblingId = createTrackedJob(
    downloadTracker,
    { ...album, trackName: "First", trackNumber: 1 },
    "library",
  );
  const queued: PipelinePayload[] = [];
  vi.spyOn(downloadTracker, "enqueuePipeline").mockImplementation((payload) =>
    queued.push(payload),
  );
  const runWorker = await holdDownloadWorker();
  assert.equal(await queueQualityUpgrade(trackedJob(downloadTracker, sourceId)), "queued");
  await runWorker();
  const [attempt] = queued;
  assert.ok(attempt !== undefined);
  assert.deepEqual(
    [attempt.albumGrab, attempt.releaseMbid, attempt.albumGroupJobIds],
    [true, releaseMbid, [attempt.jobId]],
  );
  const candidate = usenetCandidate({
    guid: `${group}-nzb`,
    title: `The Band - ${group}`,
    album: group,
    downloadUrl: `https://nzb.test/${group}`,
  });
  return {
    original,
    folder,
    sourceId,
    siblingId,
    upgradeId: attempt.jobId,
    download: {
      ...attempt,
      candidate: null,
      source: "usenet" as const,
      phase: "download",
      candidates: [candidate],
      candidateIndex: 0,
    },
  };
}

test("an upgrade downloads its release first, imports only its own track, and replaces the old file", async (t) => {
  const upgrade = await pinnedUpgrade(t, "upgrade-by-release");
  const { append } = mockNzbget(t, upgrade.folder);
  const trackSearch = vi.spyOn(prowlarrClient, "search").mockImplementation(async () => []);

  let payload: PipelinePayload | null = upgrade.download;
  while (payload) payload = await processPipelinePayload(payload);

  assert.equal(append.mock.calls.length, 1);
  assert.equal(trackSearch.mock.calls.length, 0);
  assert.equal(downloadTracker.getJob(upgrade.upgradeId), null);
  const upgraded = downloadTracker.getJob(upgrade.sourceId);
  assert.ok(upgraded != null);
  assert.deepEqual(
    [upgraded.status, basename(upgraded.finalPath!), upgraded.qualityTier],
    ["done", "02 - Second.flac", "flac-standard"],
  );
  assert.ok((await stat(upgraded.finalPath!)).isFile());
  await assert.rejects(stat(upgrade.original));
  assert.deepEqual(
    (await readdir(dirname(upgraded.finalPath!))).filter((name) => name.includes("First")),
    [],
  );
  assert.deepEqual(
    [
      trackedJob(downloadTracker, upgrade.siblingId).status,
      trackedJob(downloadTracker, upgrade.siblingId).finalPath,
    ],
    ["pending", null],
  );
});

test("an upgrade's release with no better copy imports nothing and the upgrade searches for its track", async (t) => {
  const upgrade = await pinnedUpgrade(t, "upgrade-not-better", { releaseCodec: "mp3" });
  mockNzbget(t, upgrade.folder);
  vi.spyOn(prowlarrClient, "getEnabledUsenetIndexers").mockImplementation(async () => [
    usenetIndexer(1, "indexer"),
  ]);
  const trackSearch = vi.spyOn(prowlarrClient, "search").mockImplementation(async () => []);

  let payload: PipelinePayload | null = upgrade.download;
  while (payload) payload = await processPipelinePayload(payload);

  assert.ok(trackSearch.mock.calls.some((call) => JSON.stringify(call).includes("Second")));
  assert.equal(downloadTracker.getJob(upgrade.upgradeId), null);
  const kept = downloadTracker.getJob(upgrade.sourceId);
  assert.ok(kept != null);
  assert.deepEqual(
    [kept.status, kept.finalPath, kept.qualityTier],
    ["done", upgrade.original, "mp3-128"],
  );
  assert.ok((await stat(upgrade.original)).isFile());
  assert.equal(
    downloadTracker.getAll().some((job) => job.status === "blocked"),
    false,
  );
});

// Two tracks of one album at MP3 128, by default both in the Library from one
// request and pinned to one release, and a Usenet download of the album in
// FLAC not yet fetched.
async function releaseUpgrades(
  t: import("vite-plus/test").TestContext,
  group: string,
  {
    requestGroupIds = [group, group],
    owners = ["library", "library"],
    pins = [`${group}-release`, `${group}-release`],
    missing,
    losslessOriginal = false,
  }: {
    requestGroupIds?: (string | null)[];
    pins?: string[];
    owners?: string[];
    missing?: () => boolean;
    losslessOriginal?: boolean;
  } = {},
) {
  for (const job of downloadTracker.getAll()) downloadTracker.removeJob(job.id);
  const titles = ["First", "Second"];
  await serveGroups(
    t,
    [
      brainzmashGroup({
        id: group,
        title: group,
        artist: "The Band",
        artistId: "the-band",
        releases: [...new Set(pins)].map((id) => ({
          id,
          tracks: titles.map((title) => ({ title, durationMs: 1000 })),
        })),
      }),
    ],
    { missing },
  );
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      metadata: settings.integrations?.metadata,
      prowlarr: { enabled: true, url: "http://127.0.0.1:9", apiKey: "disposable" },
      nzbget: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
  const folder = join(state.baseDir, `${group}-nzb`);
  await mkdir(folder, { recursive: true });
  const album = {
    artistName: "The Band",
    albumName: group,
    albumMbid: group,
    durationMs: 1000,
    albumTrackCount: 2,
    albumTrackTitles: titles,
  };
  const sourceIds: (string | null)[] = [];
  for (const [index, title] of titles.entries()) {
    await writeAudioFixture(join(folder, `0${index + 1} ${title}.flac`), {
      tags: { title, artist: "The Band" },
    });
    const original = join(
      resolveDownloadRoot(),
      "The Band",
      group,
      `0${index + 1} - ${title}.${losslessOriginal ? "flac" : "mp3"}`,
    );
    await writeAudioFixture(original, {
      codec: losslessOriginal ? "flac" : "mp3",
      input: "anullsrc",
    });
    const id = createTrackedJob(
      downloadTracker,
      {
        ...album,
        trackName: title,
        trackNumber: index + 1,
        releaseMbid: pins[index],
        requestGroupId: requestGroupIds[index],
      },
      requireFixture(owners[index]),
    );
    assert.ok(id != null);
    downloadTracker.setDone(id, original, group);
    downloadTracker.updateQuality(id, { tier: losslessOriginal ? "flac-standard" : "mp3-128" });
    sourceIds.push(id);
  }
  const queued: PipelinePayload[] = [];
  vi.spyOn(downloadTracker, "enqueuePipeline").mockImplementation((payload) =>
    queued.push(payload),
  );
  vi.spyOn(prowlarrClient, "getEnabledUsenetIndexers").mockImplementation(async () => [
    usenetIndexer(1, "indexer"),
  ]);
  const trackSearch = vi.spyOn(prowlarrClient, "search").mockImplementation(async () => []);
  const candidate = usenetCandidate({
    guid: `${group}-guid`,
    title: `The Band - ${group}`,
    album: group,
    downloadUrl: `https://nzb.test/${group}`,
  });
  const download = (attempt: PipelinePayload) => ({
    ...attempt,
    candidate: null,
    source: "usenet" as const,
    phase: "download",
    candidates: [candidate],
    candidateIndex: 0,
  });
  const landed = () =>
    sourceIds.map((id) => {
      const job = downloadTracker.getJob(id);
      assert.ok(job != null);
      return [job.status, basename(job.finalPath!), job.qualityTier];
    });
  const queueEach = async () => {
    for (const id of sourceIds) {
      const runWorker = await holdDownloadWorker();
      assert.equal(await queueQualityUpgrade(trackedJob(downloadTracker, id)), "queued");
      await runWorker();
    }
  };
  return { folder, sourceIds, queued, trackSearch, download, landed, queueEach };
}

// NZBGet downloads a release again into the folder of the same name, and
// Prowlarr finds the album's one NZB for any search.
async function oneFolderNzbget(
  t: TestContext,
  group: string,
  upgrades: Awaited<ReturnType<typeof releaseUpgrades>>,
) {
  const pristine = `${upgrades.folder}-pristine`;
  await cp(upgrades.folder, pristine, { recursive: true });
  const { append } = mockNzbget(t, upgrades.folder);
  append.mockImplementation(async () => {
    await cp(pristine, upgrades.folder, { recursive: true, force: true });
    return { nzbId: 78 + append.mock.calls.length, nzbName: group };
  });
  upgrades.trackSearch.mockImplementation(async () => [
    usenetRelease({
      guid: `${group}-guid`,
      title: `The Band - ${group} FLAC`,
      downloadUrl: `https://nzb.test/${group}`,
      indexerId: 1,
      size: 100 * 1024 * 1024,
      categories: [3040],
    }),
  ]);
  return append;
}

async function stepUntil(
  payload: PipelinePayload | null,
  done: (payload: PipelinePayload) => boolean,
) {
  for (let step = 0; step < 20 && payload && !done(payload); step += 1)
    payload = await processPipelinePayload(payload);
  return payload;
}

test("an upgrade started while another upgrade downloads the same release waits for it on NZBGet, then downloads the release whole, and both land", async (t) => {
  const upgrades = await releaseUpgrades(t, "upgrade-each-release");
  const append = await oneFolderNzbget(t, "upgrade-each-release", upgrades);

  await upgrades.queueEach();
  assert.deepEqual(
    upgrades.queued.map((attempt) => [attempt.albumGrab, attempt.albumGroupJobIds!.length]),
    [
      [true, 1],
      [true, 1],
    ],
  );
  let [first, second]: (PipelinePayload | null)[] = upgrades.queued;
  assert.ok(first !== undefined && second !== undefined);
  first = await stepUntil(first, (payload) => payload.phase === "poll");
  assert.equal(append.mock.calls.length, 1);
  second = await processPipelinePayload(second);
  assert.ok(second != null);
  assert.deepEqual([second.phase, (second.delaySeconds ?? 0) > 0], ["waiting", true]);
  second = await processPipelinePayload(second);
  assert.equal(second!.phase, "waiting");
  assert.equal(append.mock.calls.length, 1);

  await stepUntil(first, () => false);
  assert.deepEqual(upgrades.landed()[0], ["done", "01 - First.flac", "flac-standard"]);
  await stepUntil(second, () => false);
  assert.equal(append.mock.calls.length, 2);
  assert.deepEqual(upgrades.landed(), [
    ["done", "01 - First.flac", "flac-standard"],
    ["done", "02 - Second.flac", "flac-standard"],
  ]);
  assert.equal(
    downloadTracker.getAll().some((job) => job.upgradeForJobId),
    false,
  );
});

test("an upgrade pinned to another pressing of the album waits for the upgrade downloading the album, so NZBGet never holds its NZB twice, and both land", async (t) => {
  const group = "upgrade-two-pressings";
  const upgrades = await releaseUpgrades(t, group, {
    requestGroupIds: ["album-request", null],
    pins: [`${group}-cd`, `${group}-vinyl`],
  });
  const append = await oneFolderNzbget(t, group, upgrades);

  const runWorker = await holdDownloadWorker();
  assert.equal(await runQualityUpgradeCheck({ force: true }), 2);
  await runWorker();
  assert.deepEqual(
    upgrades.queued.map((attempt) => [attempt.releaseMbid, attempt.albumGroupJobIds!.length]),
    [
      [`${group}-cd`, 1],
      [`${group}-vinyl`, 1],
    ],
  );
  let [first, second]: (PipelinePayload | null)[] = upgrades.queued;
  assert.ok(first !== undefined && second !== undefined);
  first = await stepUntil(first, (payload) => payload.phase === "poll");
  second = await processPipelinePayload(second);
  assert.equal(second!.phase, "waiting");
  assert.equal(append.mock.calls.length, 1);

  await stepUntil(first, () => false);
  await stepUntil(second, () => false);
  assert.equal(append.mock.calls.length, 2);
  assert.deepEqual(upgrades.landed(), [
    ["done", "01 - First.flac", "flac-standard"],
    ["done", "02 - Second.flac", "flac-standard"],
  ]);
});

test("an upgrade stops waiting once the upgrade ahead of it gives up on the release and searches for its track", async (t) => {
  const upgrades = await releaseUpgrades(t, "upgrade-ahead-falls-back");
  await upgrades.queueEach();
  let [first, second]: (PipelinePayload | null)[] = upgrades.queued;
  assert.ok(first !== undefined && second !== undefined);
  second = await processPipelinePayload(second);
  assert.equal(second!.phase, "waiting");

  first = await stepUntil(first, (payload) => payload.albumGrab !== true);
  assert.deepEqual(
    [first!.albumGrab, trackedJob(downloadTracker, first!.jobId).status],
    [false, "downloading"],
  );
  second = await processPipelinePayload(second!);
  assert.deepEqual([second!.phase, second!.albumGrab], ["search", false]);
});

test("an upgrade waiting for the upgrade ahead of it on the same album stops waiting after 30 minutes and searches anyway", async (t) => {
  const upgrades = await releaseUpgrades(t, "upgrade-wait-ends");
  await upgrades.queueEach();
  let second: PipelinePayload | null = requireFixture(upgrades.queued[1]);
  let waitedSeconds = 0;
  let steps = 0;
  do {
    second = await processPipelinePayload(second);
    if (second?.phase === "waiting") waitedSeconds += second.delaySeconds!;
    steps += 1;
  } while (second?.phase === "waiting" && steps < 100);
  assert.equal(waitedSeconds, 30 * 60);
  assert.notEqual(second?.phase, "waiting");
  assert.ok(upgrades.trackSearch.mock.calls.length > 0);
});

test("the upgrade check skips the tracks of a user who is not active, and the Library's upgrade of the same album reaches its search", async (t) => {
  const user = userOps.createUser("upgrade-check-disabled", "hash");
  assert.ok(user != null);
  userOps.updateUser(user.id, { status: "disabled" });
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Disabled mix",
    ownerUserId: user.id,
  });
  const upgrades = await releaseUpgrades(t, "upgrade-check-inactive-owner", {
    requestGroupIds: ["playlist-request", null],
    owners: [playlist.id, "library"],
  });

  const runWorker = await holdDownloadWorker();
  assert.equal(await runQualityUpgradeCheck({ force: true }), 1);
  await runWorker();
  assert.deepEqual(
    upgrades.queued.map((attempt) =>
      attempt.albumGroupJobIds!.map((id) => trackedJob(downloadTracker, id).upgradeForJobId),
    ),
    [[upgrades.sourceIds[1]]],
  );
  await processPipelinePayload(requireFixture(upgrades.queued[0]));
  assert.ok(upgrades.trackSearch.mock.calls.length > 0);
});

test("an upgrade of a user who is not active waits in the download worker's queue and never leads a release attempt that the Library's upgrade of the album waits for", async (t) => {
  const user = userOps.createUser("upgrade-queue-disabled", "hash");
  assert.ok(user != null);
  userOps.updateUser(user.id, { status: "disabled" });
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Disabled queue",
    ownerUserId: user.id,
  });
  const upgrades = await releaseUpgrades(t, "upgrade-queue-inactive-owner", {
    requestGroupIds: ["playlist-request", null],
    owners: [playlist.id, "library"],
  });

  await upgrades.queueEach();
  assert.deepEqual(
    upgrades.queued.map((attempt) => trackedJob(downloadTracker, attempt.jobId).upgradeForJobId),
    [upgrades.sourceIds[1]],
  );
  assert.equal(upgrades.queued[0]?.albumGrab, true);
  const waiting = downloadTracker.findActiveUpgradeJob(
    trackedJob(downloadTracker, upgrades.sourceIds[0]),
  );
  assert.ok(waiting != null);
  assert.deepEqual(
    [waiting.status, downloadTracker.isSlskdDispatched(waiting.id)],
    ["pending", false],
  );
  const library = await processPipelinePayload(upgrades.queued[0]);
  assert.notEqual(library?.phase, "waiting");
  assert.ok(upgrades.trackSearch.mock.calls.length > 0);
});

test("an upgrade whose user is disabled while the upgrade check runs is not held by the Library's release attempt", async (t) => {
  const user = userOps.createUser("upgrade-check-disabling", "hash");
  assert.ok(user != null);
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Disabling mix",
    ownerUserId: user.id,
  });
  const upgrades = await releaseUpgrades(t, "upgrade-owner-disabled-midway", {
    requestGroupIds: [null, "playlist-request"],
    owners: ["library", playlist.id],
    missing: () => {
      userOps.updateUser(user.id, { status: "disabled" });
      return false;
    },
  });

  const runWorker = await holdDownloadWorker();
  assert.equal(await runQualityUpgradeCheck({ force: true }), 2);
  await runWorker();
  assert.deepEqual(
    requireFixture(upgrades.queued[0]).albumGroupJobIds!.map(
      (id) => trackedJob(downloadTracker, id).upgradeForJobId,
    ),
    [upgrades.sourceIds[0]],
  );
});

async function postUpgrades(path: string = "/quality-upgrades") {
  const enqueue = vi.spyOn(systemTaskQueue, "enqueue").mockReturnValue(1);
  try {
    const response = await signedInAs(testUser(1, { username: "test", role: "admin" }))
      .route("/", api)
      .request(`/playlists${path}`, { method: "POST" });
    const payload = enqueue.mock.calls[0]?.[0];
    if (!payload) return response.json();
    assert.equal(response.status, 202);
    return { queued: await systemTask(payload.kind).run(payload, { job: null }) };
  } finally {
    enqueue.mockRestore();
  }
}

test("Search all starts the upgrades of one release's tracks from different requests in the Library and a static playlist as one attempt and one Usenet download, and both land", async (t) => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Upgrade mix" });
  const upgrades = await releaseUpgrades(t, "upgrade-all-release", {
    requestGroupIds: [null, "playlist-request"],
    owners: ["library", playlist.id],
  });
  for (const id of upgrades.sourceIds) {
    downloadTracker.updateDownloadMetadata(requireFixture(id), {
      downloadSource: "ytdlp",
      downloadClient: "yt-dlp",
      releaseTitle: "Old YT",
    });
  }
  const { append } = mockNzbget(t, upgrades.folder);

  const runWorker = await holdDownloadWorker();
  assert.equal((await postUpgrades()).queued, 2);
  await runWorker();
  assert.equal(upgrades.queued.length, 1);
  const [attempt] = upgrades.queued;
  assert.ok(attempt !== undefined);
  assert.deepEqual(
    attempt.albumGroupJobIds!.map((id) => trackedJob(downloadTracker, id).upgradeForJobId),
    upgrades.sourceIds,
  );
  let payload: PipelinePayload | null = upgrades.download(attempt);
  while (payload) payload = await processPipelinePayload(payload);
  assert.equal(append.mock.calls.length, 1);
  assert.equal(upgrades.trackSearch.mock.calls.length, 0);
  assert.deepEqual(upgrades.landed(), [
    ["done", "01 - First.flac", "flac-standard"],
    ["done", "02 - Second.flac", "flac-standard"],
  ]);
  assert.deepEqual(
    upgrades.sourceIds.map((id) => {
      const job = trackedJob(downloadTracker, id);
      return [job.downloadSource, job.downloadClient, job.downloadClientId, job.releaseTitle];
    }),
    [
      ["usenet", "usenet", null, "upgrade-all-release"],
      ["usenet", "usenet", null, "upgrade-all-release"],
    ],
  );
  assert.equal(
    downloadTracker.getAll().some((job) => job.upgradeForJobId),
    false,
  );
});

async function gateUpgradeSearches(t: import("vite-plus/test").TestContext, groups: string[]) {
  await downloadWorker.waitForIdle();
  if (downloadWorker.running) await downloadWorker.stopAndDrain();
  for (const job of downloadTracker.getAll()) downloadTracker.removeJob(job.id);
  const clearSearches = () => {
    db.prepare("DELETE FROM jobs WHERE queue = 'download-pipeline'").run();
  };
  clearSearches();
  await serveGroups(
    t,
    groups.map((group) =>
      brainzmashGroup({
        id: group,
        title: group,
        artist: "The Band",
        artistId: "the-band",
        releases: [{ id: `${group}-release`, tracks: [{ title: "Only", durationMs: 1000 }] }],
      }),
    ),
  );
  useSlskd();
  const { concurrency } = downloadWorker.getWorkerSettings();
  await downloadWorker.updateWorkerSettings({ concurrency: 1 });
  let searchQueued = () => {};
  vi.spyOn(downloadTracker, "enqueuePipeline").mockImplementation((payload) => {
    insertJob(db, "download-pipeline", payload, { runAt: Date.now() + 3_600_000 });
    searchQueued();
  });
  t.onTestFinished(async () => {
    await downloadWorker.stopAndDrain();
    await stopDownloadPipelineWorker();
    await downloadWorker.updateWorkerSettings({ concurrency });
    for (const job of downloadTracker.getAll()) downloadTracker.removeJob(job.id);
    clearSearches();
  });
  return {
    addSource: async (group: string) => {
      const original = join(resolveDownloadRoot(), "The Band", group, "01 - Only.mp3");
      await writeAudioFixture(original, { codec: "mp3" });
      const id = createTrackedJob(
        downloadTracker,
        {
          artistName: "The Band",
          albumName: group,
          albumMbid: group,
          releaseMbid: `${group}-release`,
          trackName: "Only",
          trackNumber: 1,
          durationMs: 1000,
        },
        "library",
      );
      assert.ok(id != null);
      downloadTracker.setDone(id, original, group);
      downloadTracker.updateQuality(id, { tier: "mp3-128" });
      return id;
    },
    searching: () =>
      downloadPipelineQueue
        .list()
        .filter((entry) => entry.payload?.phase === "search")
        .map((entry) => downloadTracker.getJob(String(entry.payload?.jobId))?.upgradeForJobId),
    waiting: () =>
      downloadTracker
        .getAll()
        .filter(
          (job) =>
            job.upgradeForJobId &&
            job.status === "pending" &&
            !downloadTracker.isSlskdDispatched(job.id),
        )
        .map((job) => job.upgradeForJobId),
    moveSearchesToPoll: async () => {
      const nextSearch = new Promise<void>((resolve) => {
        searchQueued = resolve;
      });
      db.prepare(
        "UPDATE jobs SET payload = json_set(payload, '$.phase', 'poll') WHERE queue = 'download-pipeline'",
      ).run();
      await nextSearch;
      await downloadWorker.waitForIdle();
    },
  };
}

test("an upgrade asked for while Search all's upgrades wait for the worker starts next when a search ends", async (t) => {
  const groups = ["backlog-first", "backlog-second", "backlog-third", "asked-for"];
  startWorkerForQueuedWork(downloadTracker, startWorkerIfPending);
  const gate = await gateUpgradeSearches(t, groups);
  const backlog: (string | null)[] = [];
  for (const group of groups.slice(0, 3)) backlog.push(await gate.addSource(group));
  assert.equal((await postUpgrades()).queued, 3);
  await downloadWorker.waitForIdle();
  const askedFor = await gate.addSource("asked-for");

  assert.equal((await postUpgrades(`/quality-upgrades/library/${askedFor}`)).queued, 1);
  await downloadWorker.waitForIdle();
  assert.deepEqual(gate.searching(), [backlog[0]]);

  await gate.moveSearchesToPoll();
  assert.deepEqual(gate.searching(), [askedFor]);
  assert.deepEqual(gate.waiting().sort(), backlog.slice(1).sort());
});

test("an upgrade the worker cannot start is removed and keeps its file", async (t) => {
  const groups = ["started-first", "started-second"];
  const queued: PipelinePayload[] = [];
  await serveGroups(
    t,
    groups.map((group) =>
      brainzmashGroup({
        id: group,
        title: group,
        artist: "The Band",
        artistId: "the-band",
        releases: [{ id: `${group}-release`, tracks: [{ title: "Only", durationMs: 1000 }] }],
      }),
    ),
  );
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      metadata: settings.integrations?.metadata,
      prowlarr: { enabled: true, url: "http://127.0.0.1:9", apiKey: "disposable" },
      nzbget: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
  const sourceIds: (string | null)[] = [];
  for (const group of groups) {
    const original = join(resolveDownloadRoot(), "The Band", group, "01 - Only.mp3");
    await writeAudioFixture(original, { codec: "mp3" });
    const id = createTrackedJob(
      downloadTracker,
      {
        artistName: "The Band",
        albumName: group,
        albumMbid: group,
        releaseMbid: `${group}-release`,
        trackName: "Only",
        trackNumber: 1,
        durationMs: 1000,
      },
      "library",
    );
    assert.ok(id != null);
    downloadTracker.setDone(id, original, group);
    downloadTracker.updateQuality(id, { tier: "mp3-128" });
    sourceIds.push(id);
  }
  vi.spyOn(downloadTracker, "enqueuePipeline").mockImplementation((payload) => {
    if (payload.releaseMbid === "started-second-release") throw new Error("queue unavailable");
    queued.push(payload);
  });

  const runWorker = await holdDownloadWorker();
  assert.equal(await runQualityUpgradeCheck({ force: true }), 2);
  await runWorker();
  assert.deepEqual(
    queued.map((payload) => trackedJob(downloadTracker, payload.jobId).upgradeForJobId),
    [sourceIds[0]],
  );
  assert.deepEqual(
    downloadTracker
      .getAll()
      .filter((job) => job.upgradeForJobId)
      .map((job) => job.upgradeForJobId),
    [sourceIds[0]],
  );
  assert.deepEqual(
    [
      trackedJob(downloadTracker, sourceIds[1]).status,
      basename(trackedJob(downloadTracker, sourceIds[1]).finalPath!),
    ],
    ["done", "01 - Only.mp3"],
  );
});

test("a track removed while its upgrade's release details are read gets no upgrade", async (t) => {
  const removing: { track: string | null } = { track: null };
  await serveGroups(t, [], {
    missing: () => {
      const track = downloadTracker.getAll().find((job) => job.status === "done");
      if (track && downloadTracker.removeJob(track.id)) removing.track = track.id;
      return true;
    },
  });
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      metadata: settings.integrations?.metadata,
      prowlarr: { enabled: true, url: "http://127.0.0.1:9", apiKey: "disposable" },
      nzbget: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
  const original = join(resolveDownloadRoot(), "The Band", "removed-upgrade", "01 - First.mp3");
  await writeAudioFixture(original, { codec: "mp3" });
  const id = createTrackedJob(
    downloadTracker,
    {
      artistName: "The Band",
      albumName: "removed-upgrade",
      albumMbid: "removed-upgrade",
      trackName: "First",
      trackNumber: 1,
      durationMs: 1000,
    },
    "library",
  );
  assert.ok(id != null);
  downloadTracker.setDone(id, original, "removed-upgrade");
  downloadTracker.updateQuality(id, { tier: "mp3-128" });
  const queued = vi.spyOn(downloadTracker, "enqueuePipeline").mockImplementation(() => {});
  const runWorker = await holdDownloadWorker();

  assert.equal(await queueQualityUpgrade(trackedJob(downloadTracker, id)), "queued");
  await runWorker();
  assert.equal(removing.track, id);
  assert.equal(queued.mock.calls.length, 0);
  assert.deepEqual(downloadTracker.getAll(), []);
});

test("an album grab that takes an upgrade while its release details are read keeps it", async (t) => {
  const claimed: { upgrade: string | null } = { upgrade: null };
  await serveGroups(t, [], {
    missing: () => {
      const upgrade = downloadTracker.getAll().find((job) => job.upgradeForJobId);
      if (upgrade?.status === "pending" && downloadTracker.setDownloading(upgrade.id)) {
        claimed.upgrade = upgrade.id;
      }
      return true;
    },
  });
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      metadata: settings.integrations?.metadata,
      prowlarr: { enabled: true, url: "http://127.0.0.1:9", apiKey: "disposable" },
      nzbget: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
  const original = join(resolveDownloadRoot(), "The Band", "claimed-upgrade", "01 - First.mp3");
  await writeAudioFixture(original, { codec: "mp3" });
  const id = createTrackedJob(
    downloadTracker,
    {
      artistName: "The Band",
      albumName: "claimed-upgrade",
      albumMbid: "claimed-upgrade",
      trackName: "First",
      trackNumber: 1,
      durationMs: 1000,
    },
    "library",
  );
  assert.ok(id != null);
  downloadTracker.setDone(id, original, "claimed-upgrade");
  downloadTracker.updateQuality(id, { tier: "mp3-128" });
  vi.spyOn(downloadTracker, "enqueuePipeline").mockImplementation(() => {});
  const runWorker = await holdDownloadWorker();

  assert.equal(await queueQualityUpgrade(trackedJob(downloadTracker, id)), "queued");
  await runWorker();
  assert.ok(claimed.upgrade);
  assert.equal(trackedJob(downloadTracker, claimed.upgrade).status, "downloading");
});

test("a track unmonitored while its upgrade's release details are read gets no upgrade", async (t) => {
  const original = join(resolveDownloadRoot(), "The Band", "unmonitored-upgrade", "01 - First.mp3");
  const artist = upsertLibraryArtist({
    identityKey: "name:unmonitored-upgrade",
    name: "The Band",
    syncSearch: false,
  });
  const album = upsertLibraryAlbum({
    identityKey: "name:unmonitored-upgrade:album",
    artistId: artist.id,
    title: "unmonitored-upgrade",
    syncSearch: false,
  });
  const track = upsertLibraryTrack({
    identityKey: "name:unmonitored-upgrade:first",
    title: "First",
    artistName: "The Band",
    syncSearch: false,
  });
  linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, syncSearch: false });
  upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "aurral",
    path: original,
    available: true,
  });
  const unmonitoring: {
    result: ReturnType<typeof libraryManager.setTrackMonitoring> | null;
  } = { result: null };
  await serveGroups(t, [], {
    missing: () => {
      unmonitoring.result ??= libraryManager.setTrackMonitoring(String(track.id), {
        monitored: false,
      });
      return true;
    },
  });
  useSlskd();
  await writeAudioFixture(original, { codec: "mp3" });
  const id = createTrackedJob(
    downloadTracker,
    {
      artistName: "The Band",
      albumName: "unmonitored-upgrade",
      albumMbid: "unmonitored-upgrade",
      trackName: "First",
      trackNumber: 1,
      durationMs: 1000,
    },
    "library",
  );
  assert.ok(id != null);
  downloadTracker.setDone(id, original, "unmonitored-upgrade");
  downloadTracker.updateQuality(id, { tier: "mp3-128" });
  const runWorker = await holdDownloadWorker();

  assert.equal(await queueQualityUpgrade(trackedJob(downloadTracker, id)), "queued");
  await runWorker();
  const unmonitored = await unmonitoring.result;
  assert.ok(unmonitored && !("error" in unmonitored));
  assert.equal(unmonitored.monitored, false);
  assert.equal(downloadTracker.findActiveUpgradeJob(trackedJob(downloadTracker, id)), null);
  assert.equal(trackedJob(downloadTracker, id).finalPath, original);
});

test("an upgrade still waiting for the worker when every download source is turned off ends as no upgrade and keeps its file", async (t) => {
  await serveGroups(t, []);
  useSlskd();
  const original = join(resolveDownloadRoot(), "The Band", "sources-off-upgrade", "01 - First.mp3");
  await writeAudioFixture(original, { codec: "mp3" });
  const id = createTrackedJob(
    downloadTracker,
    {
      artistName: "The Band",
      albumName: "sources-off-upgrade",
      albumMbid: "sources-off-upgrade",
      trackName: "First",
      trackNumber: 1,
      durationMs: 1000,
    },
    "library",
  );
  assert.ok(id != null);
  downloadTracker.setDone(id, original, "sources-off-upgrade");
  downloadTracker.updateQuality(id, { tier: "mp3-128" });
  const runWorker = await holdDownloadWorker();
  assert.equal(await queueQualityUpgrade(trackedJob(downloadTracker, id)), "queued");
  const upgradeId = downloadTracker.findActiveUpgradeJob(trackedJob(downloadTracker, id))!.id;
  const queued = vi.spyOn(downloadTracker, "enqueuePipeline").mockImplementation(() => {});
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      ...settings.integrations,
      ...Object.fromEntries(
        (["slskd", "ytdlp", "deemix", "nzbget", "sabnzbd", "prowlarr"] as const).map((id) => [
          id,
          { ...settings.integrations?.[id], enabled: false },
        ]),
      ),
    },
  });

  await runWorker();

  assert.equal(queued.mock.calls.length, 0);
  assert.equal(downloadTracker.findActiveUpgradeJob(trackedJob(downloadTracker, id)), null);
  assert.equal(trackedJob(downloadTracker, id).finalPath, original);
  const entry = (await getAurralHistoryRequests()).find((item) => item.jobId === upgradeId);
  assert.deepEqual([entry?.status, entry?.title], ["unchanged", "No upgrade found for First"]);
});

test("a static playlist track whose downloads were cancelled gets no upgrade", async (t) => {
  await serveGroups(t, []);
  useSlskd();
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Cancelled mix" });
  const original = join(resolveDownloadRoot(), "The Band", "cancelled-upgrade", "01 - First.mp3");
  await writeAudioFixture(original, { codec: "mp3" });
  const id = createTrackedJob(
    downloadTracker,
    {
      artistName: "The Band",
      albumName: "cancelled-upgrade",
      albumMbid: "cancelled-upgrade",
      trackName: "First",
      trackNumber: 1,
      durationMs: 1000,
    },
    playlist.id,
  );
  assert.ok(id != null);
  downloadTracker.setDone(id, original, "cancelled-upgrade");
  downloadTracker.updateQuality(id, { tier: "mp3-128" });
  cancelPlaylistDownloadGeneration(playlist.id);

  assert.equal(await queueQualityUpgrade(trackedJob(downloadTracker, id)), "ineligible");
  assert.deepEqual(
    downloadTracker.getAll().filter((job) => job.upgradeForJobId),
    [],
  );
  assert.equal(trackedJob(downloadTracker, id).qualityUpgradeCheckedAt ?? null, null);
});

test("a Usenet download of a second-disc track takes the disc in its name", async () => {
  const folder = join(state.baseDir, "usenet-disc-two");
  await mkdir(folder, { recursive: true });
  await writeAudioFixture(join(folder, "Bomb.flac"), {
    tags: { title: "Bomb", artist: "The Band" },
  });
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "The Band",
      albumName: "Disc Album",
      trackName: "Bomb",
      trackNumber: 3,
      discNumber: 2,
      durationMs: 1000,
    },
    "library",
  );
  const client = getDownloadClient("nzbget");
  vi.spyOn(prowlarrClient, "downloadNzb").mockImplementation(async () =>
    Buffer.from("<nzb></nzb>"),
  );
  vi.spyOn(client, "appendNzb").mockImplementation(async () => ({ nzbId: 101, nzbName: "Album" }));
  vi.spyOn(client, "getHistoryItem").mockImplementation(async () => ({
    Status: "SUCCESS",
    FinalDir: folder,
  }));
  const candidate = usenetCandidate({
    guid: "release-disc-two",
    title: "The Band - Bomb",
    album: "Disc Album",
    downloadUrl: "https://nzb.test/disc-two",
  });
  const fail = {
    failOrTryNextSource: async (_: unknown, __: unknown, reason: string) => {
      throw new Error(reason);
    },
  };
  const payload: SourcePayload = {
    source: "usenet",
    phase: "download",
    jobId,
    playlistId: "library",
    playlistGeneration: 0,
    destination: "The Band/Disc Album",
    candidates: [candidate],
    candidateIndex: 0,
  };
  await runToEnd(payload, fail);
  const job = downloadTracker.getJob(jobId);
  assert.ok(job != null);
  assert.equal(job.status, "done");
  assert.equal(basename(job.finalPath), "2-03 - Bomb.flac");
  const { common } = await parseFile(job.finalPath);
  assert.deepEqual([common.discNumber, common.trackNumber], [2, 3]);
});

test("a Usenet download of a whole two-disc album takes the copy of a repeated title from the requested disc", async (t) => {
  const group = "usenet-two-disc";
  const tracklist: [disc: number, position: number, title: string][] = [
    [1, 1, "Bomb"],
    [1, 2, "Swim"],
    [2, 1, "Bomb"],
    [2, 2, "Little Things"],
  ];
  await serveGroups(t, [
    brainzmashGroup({
      id: group,
      title: "Disc Album",
      artist: "The Band",
      releases: [
        {
          id: `${group}-release`,
          tracks: tracklist.map(([disc, position, title]) => ({
            title,
            disc,
            position,
            durationMs: 1000,
          })),
        },
      ],
    }),
  ]);
  const folder = join(state.baseDir, group);
  for (const [disc, position, title] of tracklist) {
    await writeAudioFixture(join(folder, `CD${disc}`, `0${position} ${title}.flac`), {
      tags: {
        title: String(title),
        artist: "The Band",
        track: Number(position),
        comment: `CD${disc}`,
      },
    });
  }
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "The Band",
      albumName: "Disc Album",
      albumMbid: group,
      releaseMbid: `${group}-release`,
      trackName: "Bomb",
      trackNumber: 1,
      discNumber: 2,
      durationMs: 1000,
    },
    "library",
  );
  const client = getDownloadClient("nzbget");
  vi.spyOn(prowlarrClient, "downloadNzb").mockImplementation(async () =>
    Buffer.from("<nzb></nzb>"),
  );
  vi.spyOn(client, "appendNzb").mockImplementation(async () => ({ nzbId: 101, nzbName: "Album" }));
  vi.spyOn(client, "getHistoryItem").mockImplementation(async () => ({
    Status: "SUCCESS",
    FinalDir: folder,
  }));
  vi.spyOn(client, "deleteHistoryItem").mockImplementation(async () => true);
  const candidate = usenetCandidate({
    guid: "release-two-disc",
    title: "The Band - Disc Album",
    album: "Disc Album",
    downloadUrl: "https://nzb.test/two-disc",
  });
  const payload: SourcePayload = {
    source: "usenet",
    phase: "download",
    jobId,
    playlistId: "library",
    playlistGeneration: 0,
    destination: "The Band/Disc Album",
    candidates: [candidate],
    candidateIndex: 0,
  };
  await runToEnd(payload);
  const job = downloadTracker.getJob(jobId);
  assert.ok(job != null);
  assert.equal(job.status, "done");
  const { common } = await parseFile(job.finalPath);
  assert.deepEqual(common.description, ["CD2"]);
});

test("a Usenet download of a pinned track is not imported when its only copy runs longer than the release lists", async (t) => {
  const group = "usenet-long-copy";
  await serveGroups(t, [
    brainzmashGroup({
      id: group,
      title: "Long Album",
      artist: "The Band",
      releases: [
        {
          id: `${group}-release`,
          tracks: [
            { title: "Alpha", durationMs: 1000 },
            { title: "Beta", durationMs: 1000 },
          ],
        },
      ],
    }),
  ]);
  const folder = join(state.baseDir, group);
  await mkdir(folder, { recursive: true });
  await writeAudioFixture(join(folder, "02 Beta.flac"), {
    input: "anullsrc=r=44100:cl=stereo",
    seconds: 7,
    tags: { title: "Beta", artist: "The Band", album: "Long Album", track: 2 },
  });
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "The Band",
      albumName: "Long Album",
      albumMbid: group,
      releaseMbid: `${group}-release`,
      trackName: "Beta",
      trackNumber: 2,
      durationMs: 1000,
    },
    "library",
  );
  const client = getDownloadClient("nzbget");
  vi.spyOn(prowlarrClient, "downloadNzb").mockImplementation(async () =>
    Buffer.from("<nzb></nzb>"),
  );
  vi.spyOn(client, "appendNzb").mockImplementation(async () => ({ nzbId: 101, nzbName: "Album" }));
  vi.spyOn(client, "getHistoryItem").mockImplementation(async () => ({
    Status: "SUCCESS",
    FinalDir: folder,
  }));
  vi.spyOn(client, "deleteHistoryItem").mockImplementation(async () => true);
  vi.spyOn(client, "deleteQueueItem").mockImplementation(async () => true);
  const candidate = usenetCandidate({
    guid: "release-long-copy",
    title: "The Band - Beta",
    album: "Long Album",
    downloadUrl: "https://nzb.test/long-copy",
  });
  const reasons: string[] = [];
  const payload: SourcePayload = {
    source: "usenet",
    phase: "download",
    jobId,
    playlistId: "library",
    playlistGeneration: 0,
    destination: "The Band/Long Album",
    candidates: [candidate],
    candidateIndex: 0,
  };
  await runToEnd(payload, {
    failOrTryNextSource: async (_, __, reason) => {
      reasons.push(reason);
      return null;
    },
  });
  assert.notEqual(trackedJob(downloadTracker, jobId).status, "done");
  assert.equal(trackedJob(downloadTracker, jobId).finalPath, null);
  assert.equal(reasons.length, 1);
});

test("one Soulseek batch fills two sibling jobs", async (t) => {
  const album = await makeAlbum(t, "soulseek-grab");
  useSlskd();
  const client = getDownloadClient("slskd");
  const remoteFiles = album.files.map((filePath, index) => ({
    file: filePath,
    size: 0,
    jobId: album.ids[index],
  }));
  const transfers = album.files.map((filePath, index) => ({
    id: `transfer-${index}`,
    username: "peer",
    filename: filePath,
    state: "Completed",
  }));
  const enqueue = vi.spyOn(client, "enqueueBatch").mockImplementation(async () => ({
    transferId: null,
    transfers,
    username: "peer",
    response: {},
  }));
  vi.spyOn(client, "getTransfer").mockImplementation(
    async (_, id) => transfers.find((item) => item.id === id) ?? null,
  );
  vi.spyOn(client, "getDownloadDirectory").mockImplementation(async () => state.baseDir);
  vi.spyOn(client, "cleanupAfterRun").mockImplementation(async () => ({
    searchesRemoved: 0,
    transfersRemoved: 0,
    downloadsRemoved: false,
    cleanedSearchIds: [],
  }));
  const queued = await processPipelinePayload({
    ...album.payload,
    source: "slskd" as const,
    candidateIndex: 0,
    candidates: [
      {
        raw: { user: "peer", files: remoteFiles },
        resolvedAlbumName: "Album",
        releaseVerified: true,
      },
    ],
  });
  assert.ok(queued != null);
  assert.equal(enqueue.mock.calls.length, 1);
  assert.equal(enqueue.mock.calls[0]?.[0].files.length, 2);
  for (const [index, id] of album.ids.entries()) {
    const job = trackedJob(downloadTracker, id);
    assert.deepEqual(
      [job.remoteUsername, job.remoteFilename, job.downloadClientId],
      ["peer", album.files[index], `transfer-${index}`],
    );
  }
  const polled = await processPipelinePayload(queued);
  assert.ok(polled != null);
  assert.equal(polled.phase, "finalize");
  await processPipelinePayload(polled);
  for (const id of album.ids) {
    const job = downloadTracker.getJob(id);
    assert.ok(job != null);
    assert.equal(job.status, "done");
    assert.ok((await stat(job.finalPath)).isFile());
  }
  assert.equal(await stat(album.folder).catch(() => null), null);
  const names = album.ids.map((id) => basename(trackedJob(downloadTracker, id).finalPath!));
  assert.match(requireFixture(names[0]), /^01 - First\b/);
  assert.match(requireFixture(names[1]), /^02 - Second\b/);
  const { getAurralHistoryRequests } =
    await import("../../backend/services/aurralHistoryRequests.ts");
  const activity = (await getAurralHistoryRequests()).filter((item) =>
    album.ids.includes(item.jobId!),
  );
  assert.equal(activity.length, 2);
  assert.ok(
    activity.every(
      (item) => item.downloadMethod === "album" && item.actualDownloadSource === "slskd",
    ),
  );
});

test("a Soulseek album requested just before a crash is not requested again", async (t) => {
  const album = await makeAlbum(t, "soulseek-crash");
  useSlskd();
  const client = getDownloadClient("slskd");
  // The folder's first file belongs to the second song.
  const files = album.files
    .map((file, index) => ({ file, size: 0, jobId: requireFixture(album.ids[index]) }))
    .reverse();
  const transfers = files.map(({ file }, index) => ({
    id: `crash-${index}`,
    username: "peer",
    filename: file,
    state: "InProgress",
  }));
  for (const { jobId, file } of files) {
    downloadTracker.updateDownloadMetadata(jobId, {
      downloadSource: "slskd",
      remoteUsername: "peer",
      remoteFilename: file,
    });
  }
  vi.spyOn(client, "listDownloads").mockResolvedValue(transfers);
  const enqueue = vi
    .spyOn(client, "enqueueBatch")
    .mockResolvedValue({ transferId: null, transfers, username: "peer" });

  const queued = await processPipelinePayload({
    ...album.payload,
    source: "slskd" as const,
    candidateIndex: 0,
    candidates: [
      { raw: { user: "peer", files }, resolvedAlbumName: "Album", releaseVerified: true },
    ],
  });
  assert.equal(queued?.phase, "poll");
  assert.equal(enqueue.mock.calls.length, 0);
});

test("a Soulseek album left untouched in the uploader's queue moves on after 10 minutes", async (t) => {
  const album = await makeAlbum(t, "soulseek-queued");
  useSlskd();
  const client = getDownloadClient("slskd");
  const transfers = album.files.map((filename, index) => ({
    id: `queued-${index}`,
    username: "peer",
    filename,
    state: "Requested",
    bytesTransferred: 0,
    placeInQueue: undefined as number | undefined,
  }));
  vi.spyOn(client, "getTransfer").mockImplementation(
    async (_, id) => transfers.find((item) => item.id === id) ?? null,
  );
  const removed = vi.spyOn(client, "deleteTransfer").mockImplementation(async () => true);
  const remoteFiles = album.files.map((file, index) => ({
    file,
    size: 0,
    jobId: album.ids[index],
  }));
  const polling = {
    ...album.payload,
    source: "slskd" as const,
    phase: "poll",
    candidateIndex: 0,
    candidate: { raw: { user: "peer", files: remoteFiles }, releaseVerified: true },
    albumTransfers: transfers,
  };
  const waiting = await processPipelinePayload(polling);
  assert.ok(isStepFrom(waiting, "slskd"));
  assert.equal(waiting.phase, "poll");

  // slskd re-requests queued files, which changes their state but moves nothing.
  for (const transfer of transfers) transfer.state = "Queued, Remotely";
  const elevenMinutesAgo = Date.now() - 11 * 60 * 1000;
  const movedOn = await processPipelinePayload({ ...waiting, lastProgressAt: elevenMinutesAgo });
  assert.ok(movedOn != null);
  assert.equal(movedOn.phase, "finalize");
  assert.equal(removed.mock.calls.length, 2);

  requireFixture(transfers[0]).placeInQueue = 3;
  assert.equal(
    (await processPipelinePayload({ ...waiting, lastProgressAt: elevenMinutesAgo }))!.phase,
    "poll",
  );
});

test("a Soulseek album removes the downloaded files it did not import", async (t) => {
  const album = await makeAlbum(t, "soulseek-unused");
  await rm(requireFixture(album.files[1]));
  const unused = join(album.folder, "02 Somebody Else.flac");
  await writeAudioFixture(unused, { tags: { title: "Somebody Else", artist: "The Band" } });
  useSlskd();
  const client = getDownloadClient("slskd");
  vi.spyOn(client, "getDownloadDirectory").mockImplementation(async () => state.baseDir);
  vi.spyOn(client, "cleanupAfterRun").mockImplementation(async () => ({
    searchesRemoved: 0,
    transfersRemoved: 0,
    downloadsRemoved: false,
    cleanedSearchIds: [],
  }));
  const files = [album.files[0], unused];
  const remoteFiles = files.map((file, index) => ({ file, size: 0, jobId: album.ids[index] }));
  const transfers = files.map((filename, index) => ({
    id: `transfer-${index}`,
    username: "peer",
    filename,
    state: "Completed, Succeeded",
  }));
  await processPipelinePayload({
    ...album.payload,
    source: "slskd" as const,
    phase: "finalize",
    candidateIndex: 0,
    candidates: [{ raw: { user: "peer", files: remoteFiles }, releaseVerified: true }],
    candidate: { raw: { user: "peer", files: remoteFiles }, releaseVerified: true },
    albumTransfers: transfers,
  });
  assert.equal(trackedJob(downloadTracker, album.ids[0]).status, "done");
  assert.equal(trackedJob(downloadTracker, album.ids[1]).status, "pending");
  assert.equal(await stat(unused).catch(() => null), null);
  assert.equal(await stat(album.folder).catch(() => null), null);
});

test("a Soulseek album queued before candidates said a listing proved their release is judged by the files it downloaded", async (t) => {
  useSlskd();
  const client = getDownloadClient("slskd");
  vi.spyOn(client, "getDownloadDirectory").mockImplementation(async () => state.baseDir);
  vi.spyOn(client, "cleanupAfterRun").mockImplementation(async () => ({
    searchesRemoved: 0,
    transfersRemoved: 0,
    downloadsRemoved: false,
    cleanedSearchIds: [],
  }));
  const legacyFinalize = async (album: {
    folder: string;
    files: string[];
    ids: string[];
    payload: {
      source: string;
      phase: string;
      jobId: string;
      downloadAttemptId: string | null;
      playlistId: string;
      playlistGeneration: number;
      releaseMbid: string;
      destination: string;
      albumGrab: boolean;
      albumGroupJobIds: string[];
    };
  }) => {
    for (const id of album.ids) downloadTracker.setAlbumGrabAttempted(id, true);
    const { releaseMbid: _releaseMbid, ...legacy } = album.payload;
    const files = (await readdir(album.folder)).map((name) => join(album.folder, name)).sort();
    const remoteFiles = files.map((file, index) => ({ file, size: 0, jobId: album.ids[index] }));
    const adopted = await processPipelinePayload({
      ...legacy,
      source: "slskd" as const,
      phase: "finalize",
      candidateIndex: 0,
      candidates: [{ raw: { user: "peer", files: remoteFiles } }],
      candidate: { raw: { user: "peer", files: remoteFiles } },
      albumTransfers: files.map((filename, index) => ({
        id: `transfer-${index}`,
        username: "peer",
        filename,
        state: "Completed, Succeeded",
      })),
    });
    assert.ok(adopted != null);
    assert.deepEqual([adopted.phase, adopted.releaseMbid], ["finalize", album.payload.releaseMbid]);
    return processPipelinePayload(adopted);
  };

  const whole = await makeAlbum(t, "soulseek-legacy-whole");
  await legacyFinalize(whole);
  assert.deepEqual(
    whole.ids.map((id) => trackedJob(downloadTracker, id).status),
    ["done", "done"],
  );

  const short = await makeAlbum(t, "soulseek-legacy-short");
  await rm(requireFixture(short.files[1]));
  const fallback = await legacyFinalize(short);
  assert.ok(fallback != null);
  assert.deepEqual([fallback.albumGrab, fallback.jobId], [false, short.ids[0]]);
  assert.deepEqual(
    short.ids.map((id) => trackedJob(downloadTracker, id).status),
    ["pending", "pending"],
  );
});

test("a Usenet album skips a release missing a wanted track, imports only the wanted ones, and tries the next release", async (t) => {
  const group = "usenet-next-release";
  const titles = Array.from({ length: 10 }, (_, index) => `Song ${index + 1}`);
  const wanted = ["Song 4", "Song 9"];
  const folders = {
    partial: join(state.baseDir, `${group}-partial`),
    complete: join(state.baseDir, `${group}-complete`),
  };
  await writeTracks(folders.partial, ["Song 4"], [4]);
  await writeTracks(folders.complete, titles);
  const ids = addAlbumJobs(group, titles, wanted);
  const client = getDownloadClient("nzbget");
  vi.spyOn(prowlarrClient, "downloadNzb").mockImplementation(async (url) => {
    assert.ok(url);
    if (url.endsWith("expired")) throw new Error("The indexer did not return the NZB: HTTP 404");
    return Buffer.from(`<nzb>${url}</nzb>`);
  });
  const append = vi.spyOn(client, "appendNzb").mockImplementation(async ({ content }) => ({
    nzbId: content!.toString().includes("partial") || content!.toString().endsWith("short") ? 1 : 2,
    nzbName: "Album",
  }));
  vi.spyOn(client, "getHistoryItem").mockImplementation(async (nzbId) => ({
    Status: "SUCCESS",
    FinalDir: Number(nzbId) === 1 ? folders.partial : folders.complete,
  }));
  vi.spyOn(client, "deleteQueueItem").mockImplementation(async () => true);
  vi.spyOn(client, "deleteHistoryItem").mockImplementation(async () => true);
  const candidates = ["partial", "expired", "complete"].map((name) =>
    usenetCandidate({
      guid: `guid-${name}`,
      title: `The Band - Album ${name}`,
      album: "Album",
      downloadUrl: `https://nzb.test/${name}`,
    }),
  );
  const helpers = {
    failOrTryNextSource: async (_: unknown, __: unknown, reason: string) => {
      throw new Error(reason);
    },
  };
  const payload: SourcePayload = {
    source: "usenet",
    phase: "download",
    jobId: requireFixture(ids[0]),
    playlistId: "library",
    downloadAttemptId: getActiveDownloadAttemptId(requireFixture(ids[0])),
    playlistGeneration: 0,
    destination: `The Band/${group}`,
    albumGrab: true,
    albumGroupJobIds: ids,
    releaseMbid: await serveRelease(t, group, titles),
    candidates,
    candidateIndex: 0,
  };
  await runToEnd(payload, helpers);
  assert.equal(append.mock.calls.length, 2);
  for (const id of ids) {
    const job = downloadTracker.getJob(id);
    assert.ok(job != null);
    assert.equal(job.status, "done");
    assert.deepEqual(
      job.deniedRemoteSources!.filter(([, guid]) => guid === "album:guid-partial"),
      [["usenet", "album:guid-partial"]],
    );
  }
  assert.deepEqual(
    ids.map((id) => basename(trackedJob(downloadTracker, id).finalPath!)),
    ["04 - Song 4.flac", "09 - Song 9.flac"],
  );
  const library = join(trackedJob(downloadTracker, ids[0]).finalPath!, "..");
  assert.deepEqual((await readdir(library)).filter((name) => name.includes("Song")).sort(), [
    "04 - Song 4.flac",
    "09 - Song 9.flac",
  ]);
});

test("one playlist track outside any album request tries the next Usenet release after one that failed and one missing the wanted track", async (t) => {
  const group = "usenet-single-track";
  const titles = ["First", "Second", "Third"];
  const folders = {
    short: join(state.baseDir, `${group}-short`),
    whole: join(state.baseDir, `${group}-whole`),
  };
  await writeTracks(folders.short, ["First"], [1]);
  await writeTracks(folders.whole, titles);
  const [jobId] = addAlbumJobs(group, titles, ["Second"], {
    requestGroupId: null,
    playlist: "static",
  });
  assert.ok(jobId !== undefined);
  const client = getDownloadClient("nzbget");
  vi.spyOn(prowlarrClient, "downloadNzb").mockImplementation(async (url) =>
    Buffer.from(String(url)),
  );
  const nzbIds = new Map([
    ["broken", 3],
    ["short", 1],
    ["whole", 2],
  ]);
  const append = vi.spyOn(client, "appendNzb").mockImplementation(async ({ content }) => ({
    nzbId: requireFixture(nzbIds.get(content!.toString().split("/").at(-1)!)),
    nzbName: "Album",
  }));
  vi.spyOn(client, "getHistoryItem").mockImplementation(async (nzbId) =>
    Number(nzbId) === 3
      ? { Status: "FAILURE/PAR" }
      : { Status: "SUCCESS", FinalDir: Number(nzbId) === 1 ? folders.short : folders.whole },
  );
  vi.spyOn(client, "deleteQueueItem").mockImplementation(async () => true);
  vi.spyOn(client, "deleteHistoryItem").mockImplementation(async () => true);
  const candidates = ["broken", "short", "whole"].map((name) =>
    usenetCandidate({
      guid: `guid-${name}`,
      title: `The Band - Album ${name}`,
      album: "Album",
      downloadUrl: `https://nzb.test/${name}`,
    }),
  );
  const helpers = {
    failOrTryNextSource: async (_: unknown, __: unknown, reason: string) => {
      throw new Error(reason);
    },
  };
  const payload: SourcePayload = {
    source: "usenet",
    phase: "download",
    jobId,
    playlistId: "static",
    playlistGeneration: 0,
    downloadAttemptId: getActiveDownloadAttemptId(jobId),
    destination: `The Band/${group}`,
    albumGrab: true,
    albumGroupJobIds: [jobId],
    releaseMbid: await serveRelease(t, group, titles),
    candidates,
    candidateIndex: 0,
  };
  await runToEnd(payload, helpers);
  assert.equal(append.mock.calls.length, 3);
  const job = downloadTracker.getJob(jobId);
  assert.ok(job != null);
  assert.equal(job.status, "done");
  assert.match(basename(job.finalPath), /^02 - Second\b/);
  assert.deepEqual(job.deniedRemoteSources, [
    ["usenet", "album:guid-broken"],
    ["usenet", "album:guid-short"],
  ]);
});

test("a Soulseek album gives up on files left queued or crawling and keeps the ones that finished", async (t) => {
  const album = await makeAlbum(t, "soulseek-stalled");
  useSlskd();
  const client = getDownloadClient("slskd");
  const done = {
    id: "done",
    username: "peer",
    filename: album.files[0],
    state: "Completed, Succeeded",
  };
  const stuck = {
    id: "stuck",
    username: "peer",
    filename: album.files[1],
    state: "Queued, Remotely",
    placeInQueue: 9,
  };
  const transfers = [done, stuck];
  vi.spyOn(client, "getTransfer").mockImplementation(
    async (_, id) => transfers.find((item) => item.id === id) ?? null,
  );
  const removed = vi.spyOn(client, "deleteTransfer").mockImplementation(async () => true);
  vi.spyOn(client, "getDownloadDirectory").mockImplementation(async () => album.folder);
  vi.spyOn(client, "cleanupAfterRun").mockImplementation(async () => ({
    searchesRemoved: 0,
    transfersRemoved: 0,
    downloadsRemoved: false,
    cleanedSearchIds: [],
  }));
  const remoteFiles = album.files.map((filePath, index) => ({
    file: filePath,
    size: 0,
    jobId: album.ids[index],
  }));
  const polling = {
    ...album.payload,
    source: "slskd" as const,
    phase: "poll",
    candidateIndex: 0,
    candidate: { raw: { user: "peer", files: remoteFiles }, releaseVerified: true },
    albumTransfers: transfers,
  };
  const waiting = await processPipelinePayload(polling);
  assert.ok(waiting != null);
  assert.equal(waiting.phase, "poll");
  stuck.placeInQueue = 8;
  const moving = await processPipelinePayload(waiting);
  assert.ok(isStepFrom(moving, "slskd"));
  assert.equal(moving.phase, "poll");
  stuck.placeInQueue = 7;
  const stalled = await processPipelinePayload({
    ...moving,
    tailSince: Date.now() - 11 * 60 * 1000,
  });
  assert.ok(stalled != null);
  assert.equal(stalled.phase, "finalize");
  assert.deepEqual(
    removed.mock.calls.map((call) => call[1]),
    ["stuck"],
  );
  const crawling = {
    ...stuck,
    state: "InProgress",
    bytesTransferred: 4096,
    placeInQueue: null,
  };
  vi.spyOn(client, "getTransfer").mockImplementation(async (_, id) =>
    id === "stuck" ? crawling : done,
  );
  crawling.bytesTransferred = 8192;
  assert.equal(
    (await processPipelinePayload({ ...moving, tailSince: Date.now() - 11 * 60 * 1000 }))!.phase,
    "poll",
  );
  crawling.bytesTransferred = 12288;
  assert.equal(
    (await processPipelinePayload({ ...moving, tailSince: Date.now() - 21 * 60 * 1000 }))!.phase,
    "finalize",
  );
  await processPipelinePayload(stalled);
  assert.equal(trackedJob(downloadTracker, album.ids[0]).status, "done");
  assert.equal(trackedJob(downloadTracker, album.ids[1]).status, "pending");
});

test("a track that takes the lead of a Soulseek album after the leading track lands brings the file it holds for review", async (t) => {
  const album = await makeAlbum(t, "soulseek-new-lead");
  useSlskd();
  const client = getDownloadClient("slskd");
  const transfers = [
    { id: "done", username: "peer", filename: album.files[0], state: "Completed, Succeeded" },
    {
      id: "stuck",
      username: "peer",
      filename: album.files[1],
      state: "Queued, Remotely",
      placeInQueue: 9,
    },
  ];
  vi.spyOn(client, "getTransfer").mockImplementation(
    async (_, id) => transfers.find((item) => item.id === id) ?? null,
  );
  vi.spyOn(client, "deleteTransfer").mockImplementation(async () => true);
  vi.spyOn(client, "getDownloadDirectory").mockImplementation(async () => album.folder);
  vi.spyOn(client, "cleanupAfterRun").mockImplementation(async () => ({
    searchesRemoved: 0,
    transfersRemoved: 0,
    downloadsRemoved: false,
    cleanedSearchIds: [],
  }));
  const remoteFiles = album.files.map((filePath, index) => ({
    file: filePath,
    size: 0,
    jobId: album.ids[index],
  }));
  const folders = ["peer", "other"].map((user) => ({
    raw: { user, files: remoteFiles },
    releaseVerified: true,
  }));
  const held = {
    source: "ytdlp" as const,
    sourcePath: join(state.baseDir, "soulseek-new-lead-held.mp3"),
    reason: "Shorter",
    metadata: {},
  };
  assert.equal(downloadTracker.keepHeldForReview(requireFixture(album.ids[1]), held), true);

  const polling = {
    ...album.payload,
    source: "slskd" as const,
    phase: "poll",
    candidates: folders,
    candidateIndex: 0,
    candidate: folders[0],
    albumTransfers: transfers,
    tailSince: Date.now() - 11 * 60 * 1000,
  };
  const finalizing = await processPipelinePayload(polling);
  assert.ok(finalizing != null);
  assert.equal(finalizing.phase, "finalize");
  const next = await processPipelinePayload(finalizing);
  assert.ok(next != null);
  assert.equal(trackedJob(downloadTracker, album.ids[0]).status, "done");
  assert.deepEqual(
    [next.jobId, next.candidateIndex, next.heldForReview?.sourcePath],
    [album.ids[1], 1, held.sourcePath],
  );
});

test("a Soulseek album's next folder gets its own queue window", async (t) => {
  const album = await makeAlbum(t, "soulseek-next-folder");
  useSlskd();
  const client = getDownloadClient("slskd");
  const transfers = [
    { id: "failed", username: "peer", filename: album.files[0], state: "Completed, Errored" },
    {
      id: "queued",
      username: "peer",
      filename: album.files[1],
      state: "Queued, Remotely",
      placeInQueue: 4,
    },
  ];
  vi.spyOn(client, "getTransfer").mockImplementation(
    async (_, id) => transfers.find((item) => item.id === id) ?? null,
  );
  vi.spyOn(client, "deleteTransfer").mockImplementation(async () => true);
  vi.spyOn(client, "getDownloadDirectory").mockImplementation(async () => album.folder);
  vi.spyOn(client, "cleanupAfterRun").mockImplementation(async () => ({
    searchesRemoved: 0,
    transfersRemoved: 0,
    downloadsRemoved: false,
    cleanedSearchIds: [],
  }));
  const folder = (user: string) => ({
    raw: {
      user,
      files: album.files.map((filePath, index) => ({
        file: filePath,
        size: 0,
        jobId: album.ids[index],
      })),
    },
    releaseVerified: true,
  });
  const candidates = [folder("peer"), folder("other")];
  const giveUp = await processPipelinePayload({
    ...album.payload,
    source: "slskd" as const,
    phase: "poll",
    candidateIndex: 0,
    candidates,
    candidate: candidates[0],
    albumTransfers: transfers,
    tailSince: Date.now() - 11 * 60 * 1000,
  });
  assert.ok(giveUp != null);
  assert.equal(giveUp.phase, "finalize");
  assert.equal(buildSlskdRankingHistoryOptions().getUserQueuePenalty("peer"), 0);
  const next = await processPipelinePayload(giveUp);
  assert.ok(isStepFrom(next, "slskd"));
  assert.equal(next.candidateIndex, 1);
  assert.equal(next.tailSince ?? null, null);
  assert.ok(buildSlskdRankingHistoryOptions().getUserQueuePenalty("peer") > 0);
  assert.deepEqual(trackedJob(downloadTracker, album.ids[0]).deniedRemoteSources, [
    ["slskd", `peer\0${album.files[0]}`],
  ]);
});

async function albumResearchFixture(
  t: TestContext,
  group: string,
  source = "usenet",
  losslessOriginal = false,
) {
  const fixture = await releaseUpgrades(t, group, { losslessOriginal });
  const artist = upsertLibraryArtist({ identityKey: `name:${group}`, name: "The Band" });
  const album = upsertLibraryAlbum({
    identityKey: `release-group:${group}`,
    releaseGroupMbid: group,
    mbid: `${group}-release`,
    artistId: artist.id,
    title: group,
  });
  const tracks = fixture.sourceIds.map((id, index) => {
    const job = trackedJob(downloadTracker, id);
    const track = upsertLibraryTrack({
      identityKey: `recording:${group}-${index}`,
      mbid: `${group}-release-recording-${index + 1}`,
      title: job.trackName,
      artistName: job.artistName,
    });
    linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: index + 1 });
    upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "aurral",
      path: job.finalPath!,
    });
    downloadTracker.updateMetadata(job.id, { trackMbid: track.mbid });
    downloadTracker.updateDownloadMetadata(job.id, {
      downloadSource: source,
      releaseGuid: `${group}-old`,
      remoteUsername: source === "slskd" ? "old-peer" : null,
      remoteFilename:
        source === "slskd" ? `Music/The Band/${group}/${index + 1} ${job.trackName}.flac` : null,
    });
    return track;
  });
  const { processPlaylistOperation } =
    await import("../../backend/services/playlists/playlistOperations.ts");
  const { playlistOperationQueue, libraryScanQueue, playbackTaskQueue } =
    await import("../../backend/services/jobs/queues.ts");
  vi.spyOn(libraryScanQueue, "start").mockImplementation(async () => undefined);
  vi.spyOn(playbackTaskQueue, "start").mockImplementation(async () => undefined);
  vi.spyOn(playlistOperationQueue, "start").mockImplementation(async () => undefined);
  const app = signedInAs(testUser(1, { role: "admin" })).route("/", api);
  const request = () => app.request(`/library/albums/${album.id}/research`, { method: "POST" });
  const run = async () => {
    const response = await request();
    const body = (await response.json()) as {
      operationId: number | null;
      queued: number;
      skipped: number;
      skippedReasons?: Record<string, number>;
    };
    if (body.queued === 0) {
      assert.equal(response.status, 200);
      assert.equal(body.operationId, null);
      assert.equal(playlistOperationQueue.list().length, 0);
      return { body, result: body };
    }
    assert.equal(response.status, 202);
    const operation = playlistOperationQueue.list().find((entry) => entry.id === body.operationId);
    assert.ok(operation?.payload);
    playlistOperationQueue.cancel(operation.id);
    const result = await processPlaylistOperation({
      ...operation.payload,
      kind: "library-album-research",
    });
    return { body, result };
  };
  return { ...fixture, album, tracks, request, run };
}

test("album Re-search rejects each current source and queues all replacements in one release attempt", async (t) => {
  for (const source of ["slskd", "usenet"]) {
    const group = `research-${source}`;
    const fixture = await albumResearchFixture(t, group, source);
    const { body, result } = await fixture.run();
    assert.partialDeepStrictEqual(body, { queued: 2, skipped: 0 });
    assert.partialDeepStrictEqual(result, { queued: 2, skipped: 0 });
    assert.equal(fixture.queued.length, 1);
    const attempt = requireFixture(fixture.queued[0]);
    assert.equal(attempt.albumGrab, true);
    assert.equal(attempt.upgrade, false);
    const members = attempt.albumGroupJobIds!.map((id) => trackedJob(downloadTracker, id));
    assert.deepEqual(
      members.map((job) => job.upgradeForJobId),
      fixture.sourceIds,
    );
    assert.ok(members.every((job) => job.manualReplacementSearch));
    const denied = db
      .prepare<[], { target_key: string; source: string; candidate_key: string }>(
        "SELECT target_key, source, candidate_key FROM rejected_download_sources ORDER BY rowid",
      )
      .all();
    assert.deepEqual(
      denied.filter((row) => row.source === source),
      source === "slskd"
        ? fixture.tracks.map((track, index) => ({
            target_key: `recording:${track.mbid}`,
            source,
            candidate_key: `old-peer\0Music/The Band/${group}/${index + 1} ${track.title}.flac`,
          }))
        : [{ target_key: `album:${group}`, source, candidate_key: `album:${group}-old` }],
    );
    if (source === "slskd") {
      const { hasSlskdSearchCandidates } =
        await import("../../backend/services/slskdOrchestrator.ts");
      const { deniedAlbumSources } = await import("../../backend/services/albumGrab.ts");
      const { readReleaseManifest } = await import("../../backend/services/releaseResolver.ts");
      const { manifest } = await readReleaseManifest(group, `${group}-release`);
      const files = members.map((job, index) => ({
        user: "old-peer",
        file: `Music/The Band/${group}/${index + 1} ${job.trackName}.flac`,
        size: 1000000,
      }));
      const options = { albumJobs: members, manifest };
      assert.equal(hasSlskdSearchCandidates(files, members[0]!, options), true);
      const deniedSourceKeys = deniedAlbumSources(members, "slskd");
      assert.equal(
        hasSlskdSearchCandidates(files, members[0]!, { ...options, deniedSourceKeys }),
        false,
      );
      assert.equal(
        hasSlskdSearchCandidates(
          files.map((file) => ({ ...file, user: "new-peer" })),
          members[0]!,
          { ...options, deniedSourceKeys },
        ),
        true,
      );
    }
    if (source === "usenet") {
      assert.ok(usenetSource.albums);
      const search = vi
        .spyOn(usenetSource.albums, "search")
        .mockImplementation(async (_, options) => {
          assert.ok(options.denied.has(`${group}-old`));
          return [`${group}-old`, `${group}-new`].map((guid) => ({
            ...usenetCandidate({ guid, title: group }).raw,
            trackCount: null,
          }));
        });
      const next = await processPipelinePayload({
        ...attempt,
        source: "usenet",
        candidate: null,
        candidates: [],
      });
      assert.ok(isStepFrom(next, "usenet"));
      assert.deepEqual(
        next.candidates?.map((candidate) => candidate.raw.id),
        [`${group}-new`],
      );
      search.mockRestore();
    }
    for (const id of fixture.sourceIds)
      assert.equal(trackedJob(downloadTracker, id).status, "done");
  }
});

test("album Re-search ends unfilled replacements, keeps their files, and imports the filled track without track fallback", async (t) => {
  for (const filled of [0, 1, 2]) {
    const fixture = await albumResearchFixture(
      t,
      `research-partial-${filled}`,
      "usenet",
      filled === 2,
    );
    const originals = fixture.sourceIds.map((id) => trackedJob(downloadTracker, id).finalPath!);
    await fixture.run();
    const attempt = requireFixture(fixture.queued[0]);
    for (let index = filled; index < 2; index += 1) {
      await rm(join(fixture.folder, `0${index + 1} ${index ? "Second" : "First"}.flac`));
    }
    mockNzbget(t, fixture.folder);
    const download = fixture.download(attempt);
    let payload: PipelinePayload | null = {
      ...download,
      candidates: download.candidates.map((candidate) => ({ ...candidate, releaseVerified: true })),
    };
    while (payload) payload = await processPipelinePayload(payload);
    assert.equal(fixture.trackSearch.mock.calls.length, 0);
    for (const [index, id] of fixture.sourceIds.entries()) {
      const original = trackedJob(downloadTracker, id);
      assert.equal(original.status, "done");
      assert.equal(original.finalPath?.endsWith(".flac"), index < filled);
      if (index >= filled) {
        assert.equal(original.finalPath, originals[index]);
        assert.ok((await stat(original.finalPath)).isFile());
      }
    }
    assert.equal(
      downloadTracker.getAll().some((job) => job.upgradeForJobId),
      false,
    );
    const requests = await getAurralHistoryRequests();
    for (const id of attempt.albumGroupJobIds!.slice(0, filled))
      assert.ok(requests.some((row) => row.jobId === id && row.status === "completed"));
    for (const id of attempt.albumGroupJobIds!.slice(filled)) {
      assert.ok(requests.some((row) => row.jobId === id && row.status === "failed"));
    }
    const { enqueuePendingJobsWithoutBatch } =
      await import("../../backend/services/downloadPipeline.ts");
    assert.equal(enqueuePendingJobsWithoutBatch(), 0);
  }
});

test("album Re-search skips active searches and unknown origins and requires album permission", async (t) => {
  const fixture = await albumResearchFixture(t, "research-skips");
  const active = downloadTracker.addReplacementSearchJob(
    trackedJob(downloadTracker, fixture.sourceIds[0]),
  );
  assert.ok(active);
  const { body } = await fixture.run();
  assert.partialDeepStrictEqual(body, {
    queued: 1,
    skipped: 1,
    skippedReasons: { alreadySearching: 1 },
  });
  assert.equal((await fixture.request()).status, 409);
  assert.ok(!fixture.queued[0]?.albumGroupJobIds?.includes(active));
  const anonymous = signedInAs(undefined).route("/", api);
  assert.equal(
    (await anonymous.request(`/library/albums/${fixture.album.id}/research`, { method: "POST" }))
      .status,
    401,
  );
  const app = signedInAs(testUser(22)).route("/", api);
  assert.equal(
    (await app.request(`/library/albums/${fixture.album.id}/research`, { method: "POST" })).status,
    403,
  );
  const allowed = signedInAs(testUser(22, { permissions: { addAlbum: true } })).route("/", api);
  assert.equal(
    (await allowed.request(`/library/albums/${fixture.album.id}/research`, { method: "POST" }))
      .status,
    409,
  );
  const unknown = await albumResearchFixture(t, "research-unknown", "unrecognized");
  const skipped = await unknown.run();
  assert.partialDeepStrictEqual(skipped.body, {
    queued: 0,
    skipped: 2,
    skippedReasons: { unknownSource: 2 },
  });
  assert.equal(unknown.queued.length, 0);
  assert.equal(
    (await allowed.request("/library/albums/99999999/research", { method: "POST" })).status,
    404,
  );
  db.prepare("UPDATE library_media_files SET source = 'readonly' WHERE album_id = ?").run(
    unknown.album.id,
  );
  assert.equal((await unknown.request()).status, 404);
});

test("album Re-search records torrent, Tidarr, plugin, Deezer and video keys, skipping incomplete Soulseek origins", async (t) => {
  for (const [source, guid, expected] of [
    ["qbittorrent", "torrent-guid", "album:torrent-guid"],
    ["tidarr", "album:tidarr-guid", "album:tidarr-guid"],
    ["plugin:tapes", "album:plugin-guid", "album:plugin-guid"],
    ["deemix", "album:deezer-album-id", "album:deezer-album-id"],
    ["ytdlp", "video-id", "video-id"],
  ]) {
    const fixture = await albumResearchFixture(t, `research-keys-${source}`, source);
    for (const id of fixture.sourceIds)
      downloadTracker.updateDownloadMetadata(requireFixture(id), { releaseGuid: guid });
    await fixture.run();
    const job = trackedJob(downloadTracker, requireFixture(fixture.queued[0]).jobId);
    assert.ok(
      (job.deniedRemoteSources || []).some(([id, key]) => id === source && key === expected),
    );
    assert.deepEqual(
      db
        .prepare("SELECT DISTINCT explicit FROM rejected_download_sources WHERE candidate_key = ?")
        .pluck()
        .all(expected),
      [1],
    );
  }
  const ambiguous = await albumResearchFixture(t, "research-deezer-ambiguous", "deemix");
  assert.partialDeepStrictEqual((await ambiguous.run()).result, {
    queued: 0,
    skippedReasons: { unknownSource: 2 },
  });
  const fixture = await albumResearchFixture(t, "research-no-remote", "slskd");
  for (const id of fixture.sourceIds)
    db.prepare("UPDATE download_jobs SET remote_filename = NULL WHERE id = ?").run(id);
  const { result } = await fixture.run();
  assert.partialDeepStrictEqual(result, {
    queued: 0,
    skipped: 2,
    skippedReasons: { unknownSource: 2 },
  });
});

test("album Re-search falls back to track searches only when the release cannot be read, and track Re-search keeps its source", async (t) => {
  const fixture = await albumResearchFixture(t, "research-no-manifest");
  const { clearApiCaches } = await import("../../backend/services/apiClients/clearCache.ts");
  await serveGroups(t, [], { missing: () => true });
  clearApiCaches();
  await fixture.run();
  assert.equal(fixture.queued.length, 2);
  assert.ok(fixture.queued.every((payload) => !payload.albumGrab && !payload.albumResearch));
  for (const payload of fixture.queued)
    assert.equal(trackedJob(downloadTracker, payload.jobId).manualReplacementSearch, true);
  const single = await albumResearchFixture(t, "research-single-unchanged");
  const { processPlaylistOperation } =
    await import("../../backend/services/playlists/playlistOperations.ts");
  await processPlaylistOperation({
    kind: "library-track-research",
    trackId: single.tracks[0]!.id,
    albumId: single.album.id,
  });
  assert.equal(single.queued.length, 1);
  const payload = requireFixture(single.queued[0]);
  assert.ok(!payload.albumGrab && !payload.albumResearch);
  assert.deepEqual(trackedJob(downloadTracker, payload.jobId).deniedRemoteSources, []);
});

test("a dropped album Re-search attempt finishes its remaining replacements without resuming individual searches", async (t) => {
  const fixture = await albumResearchFixture(t, "research-dropped");
  await fixture.run();
  const attempt = requireFixture(fixture.queued[0]);
  const queued = insertJob(db, "download-pipeline", attempt);
  const { enqueuePendingJobsWithoutBatch, settleDroppedAlbumGrab } =
    await import("../../backend/services/downloadPipeline.ts");
  assert.equal(enqueuePendingJobsWithoutBatch(), 0);
  await settleDroppedAlbumGrab(attempt);
  downloadPipelineQueue.cancel(queued);
  assert.equal(enqueuePendingJobsWithoutBatch(), 0);
  assert.equal(
    downloadTracker.getAll().some((job) => job.upgradeForJobId),
    false,
  );
  assert.ok(fixture.sourceIds.every((id) => trackedJob(downloadTracker, id).status === "done"));
});

test("album Re-search with only a track source finishes without falling back to individual tracks", async (t) => {
  const fixture = await albumResearchFixture(t, "research-no-album-source");
  const metadata = dbOps.getSettings().integrations?.metadata;
  dbOps.updateSettings({ integrations: { metadata, ytdlp: { enabled: true } } });
  const video = getDownloadClient("ytdlp");
  vi.spyOn(video, "isConfigured").mockReturnValue(true);
  const search = vi.spyOn(video, "search").mockImplementation(async () => []);
  await fixture.run();
  assert.equal(fixture.queued.length, 1);
  const attempt = requireFixture(fixture.queued[0]);
  assert.equal(attempt.albumGrab, true);
  assert.equal(await processPipelinePayload(attempt), null);
  assert.equal(search.mock.calls.length, 0);
  assert.equal(
    downloadTracker.getAll().some((job) => job.upgradeForJobId),
    false,
  );
  assert.ok(fixture.sourceIds.every((id) => trackedJob(downloadTracker, id).status === "done"));
});

test("unchanged upgrades wait longer after repeated misses, while explicit checks still run", async (t) => {
  const { finalizeQualityUpgradeFailure } =
    await import("../../backend/services/qualityUpgradeOutcome.ts");
  resetDatabase(db);
  const { sourceIds } = await releaseUpgrades(t, "upgrade-backoff");
  const settings = dbOps.getSettings();
  t.onTestFinished(() => {
    dbOps.updateSettings(settings);
  });
  dbOps.updateSettings({
    ...settings,
    qualityProfile: { automaticUpgrades: true, intervalDays: 2 },
  });
  await holdDownloadWorker();
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  const day = 86400000;
  const miss = async () => {
    const attempts = downloadTracker.getAll().filter((job) => job.upgradeForJobId);
    assert.equal(attempts.length, 2);
    for (const job of attempts) await finalizeQualityUpgradeFailure(job, "No upgrade available");
  };
  assert.equal(await runQualityUpgradeCheck(), 2);
  await miss();
  vi.advanceTimersByTime(2 * day);
  assert.equal(await runQualityUpgradeCheck(), 2);
  await miss();
  vi.advanceTimersByTime(2 * day);
  assert.equal(await runQualityUpgradeCheck(), 0);
  vi.advanceTimersByTime(2 * day);
  assert.equal(await runQualityUpgradeCheck(), 2);
  await miss();
  assert.equal(await runQualityUpgradeCheck({ force: true }), 2);
  assert.ok(sourceIds.every((id) => downloadTracker.getJob(id)?.status === "done"));
});

const LIGHTHOUSE = ["Nordwind", "Ebbe", "Flut"];
const FAILED_REASON = "No release from this source filled the missing tracks";

// An album request whose tracks all tried the album's release and failed.
async function failedAlbumRequest(
  t: TestContext,
  group: string,
  {
    tracklist = LIGHTHOUSE,
    titles = tracklist,
    requestGroupId = group,
    pinned = true,
    albumMbid = group,
  }: {
    tracklist?: string[];
    titles?: string[];
    requestGroupId?: string | null;
    pinned?: boolean;
    albumMbid?: string | null;
  } = {},
) {
  resetDatabase(db);
  await rm(join(resolveDownloadRoot(), "The Band", "Der Leuchtturm"), {
    recursive: true,
    force: true,
  });
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      metadata: settings.integrations?.metadata,
      prowlarr: { enabled: true, url: "http://127.0.0.1:9", apiKey: "disposable" },
      nzbget: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
  t.onTestFinished(() => dbOps.updateSettings(settings));
  const tracks = tracklist.map((title) => ({ title, durationMs: 1000 }));
  await serveGroups(t, [
    brainzmashGroup({
      id: group,
      title: "Der Leuchtturm",
      artist: "The Band",
      artistId: "the-band",
      releases: [
        { id: `${group}-release`, tracks },
        { id: `${group}-pressing`, tracks },
      ],
    }),
  ]);
  const releaseMbid = `${group}-release`;
  const ids = titles.map((trackName) =>
    createTrackedJob(
      downloadTracker,
      {
        artistName: "The Band",
        albumName: "Der Leuchtturm",
        albumMbid,
        releaseMbid: pinned ? releaseMbid : null,
        requestGroupId,
        trackName,
        trackNumber: tracklist.indexOf(trackName) + 1,
        durationMs: 1000,
        albumTrackCount: tracklist.length,
        albumTrackTitles: tracklist,
      },
      "library",
    ),
  );
  for (const id of ids) {
    downloadTracker.setAlbumGrabAttempted(id, true);
    downloadTracker.setFailed(id, FAILED_REASON);
  }
  const queued: PipelinePayload[] = [];
  vi.spyOn(downloadTracker, "enqueuePipeline").mockImplementation((payload) => {
    queued.push(payload);
  });
  const candidate = usenetCandidate({
    guid: `${group}-nzb`,
    title: "The Band - Der Leuchtturm",
    album: "Der Leuchtturm",
    downloadUrl: `https://nzb.test/${group}`,
  });
  const pick = (id: string) =>
    downloadTracker.enqueueManualSelection(id, { source: "usenet", candidate });
  const run = async () => {
    let payload = queued.shift() ?? null;
    while (payload) payload = await processPipelinePayload(payload);
  };
  return { ids, releaseMbid, queued, pick, run };
}

const statuses = (ids: string[]) =>
  ids.map((id) => {
    const job = trackedJob(downloadTracker, id);
    return [job.trackName, job.status];
  });

test("a manual pick of an album release for one failed track fills the album's other failed tracks", async (t) => {
  const album = await failedAlbumRequest(t, "manual-album-fill");
  const folder = join(state.baseDir, "manual-album-fill");
  await writeTracks(folder, LIGHTHOUSE);
  const { append } = mockNzbget(t, folder);

  assert.equal(await album.pick(album.ids[1]!), true);
  const [grab] = album.queued;
  assert.ok(grab);
  assert.deepEqual(
    [grab.albumGrab, grab.manualSelection, grab.jobId, grab.releaseMbid],
    [true, true, album.ids[1], album.releaseMbid],
  );
  assert.deepEqual([...(grab.albumGroupJobIds ?? [])].sort(), [...album.ids].sort());
  await album.run();

  assert.equal(append.mock.calls.length, 1);
  assert.deepEqual(statuses(album.ids), [
    ["Nordwind", "done"],
    ["Ebbe", "done"],
    ["Flut", "done"],
  ]);
  assert.deepEqual(
    album.ids.map((id) => basename(trackedJob(downloadTracker, id).finalPath!)),
    ["01 - Nordwind.flac", "02 - Ebbe.flac", "03 - Flut.flac"],
  );
  assert.equal(album.queued.length, 0);
});

test("a manual pick queues only the picked track when no other track of its album request can join", async (t) => {
  const cases = [
    { name: "single-track request", group: "manual-single", titles: ["Ebbe"] },
    { name: "track outside an album request", group: "manual-no-group", requestGroupId: null },
    { name: "track without an album", group: "manual-no-album", albumMbid: null },
    { name: "track without a release", group: "manual-no-release", pinned: false },
  ];
  for (const { name, group, ...options } of cases) {
    const album = await failedAlbumRequest(t, group, options);
    const picked = album.ids.find((id) => trackedJob(downloadTracker, id).trackName === "Ebbe")!;
    const others = album.ids.filter((id) => id !== picked);
    const before = others.map((id) => trackedJob(downloadTracker, id));
    assert.equal(await album.pick(picked), true, name);
    const [step] = album.queued;
    assert.ok(step, name);
    assert.deepEqual(
      [step.jobId, step.albumGrab, step.albumGroupJobIds, step.manualSelection],
      [picked, undefined, undefined, true],
      name,
    );
    assert.equal(trackedJob(downloadTracker, picked).albumGrabAttempted, true, name);
    assert.deepEqual(
      others.map((id) => trackedJob(downloadTracker, id)),
      before,
      name,
    );
    vi.restoreAllMocks();
  }
});

test("a manual Soulseek pick or a manual replacement never fills other tracks of the album", async (t) => {
  const album = await failedAlbumRequest(t, "manual-soulseek");
  const before = album.ids.map((id) => trackedJob(downloadTracker, id));
  assert.equal(
    await downloadTracker.enqueueManualSelection(album.ids[1]!, {
      source: "slskd",
      candidate: { raw: { user: "peer", file: "Music/Der Leuchtturm/02 Ebbe.flac", size: 1 } },
    }),
    true,
  );
  assert.deepEqual(
    [album.queued[0]?.albumGrab, album.queued[0]?.albumGroupJobIds],
    [undefined, undefined],
  );
  assert.deepEqual(
    [album.ids[0], album.ids[2]].map((id) => trackedJob(downloadTracker, id)),
    [before[0], before[2]],
  );

  const replaced = await failedAlbumRequest(t, "manual-replacement");
  downloadTracker.setDone(replaced.ids[1]!, "/aurral/ebbe.flac", "Der Leuchtturm");
  const failedSiblings = [replaced.ids[0]!, replaced.ids[2]!];
  const siblingsBefore = failedSiblings.map((id) => trackedJob(downloadTracker, id));
  assert.equal(
    downloadTracker.enqueueManualReplacementSelection(replaced.ids[1]!, {
      source: "usenet",
      candidate: usenetCandidate({ guid: "replacement-nzb", title: "The Band - Der Leuchtturm" }),
    }),
    true,
  );
  assert.deepEqual(
    [replaced.queued[0]?.albumGrab, replaced.queued[0]?.albumGroupJobIds],
    [undefined, undefined],
  );
  assert.deepEqual(
    failedSiblings.map((id) => trackedJob(downloadTracker, id)),
    siblingsBefore,
  );
});

test("a manual album pick imports the picked track below the quality profile, while joined tracks must meet it", async (t) => {
  const album = await failedAlbumRequest(t, "manual-album-quality");
  const folder = join(state.baseDir, "manual-album-quality");
  await mkdir(folder, { recursive: true });
  for (const [index, title] of LIGHTHOUSE.entries()) {
    await writeAudioFixture(join(folder, `0${index + 1} ${title}.mp3`), {
      codec: "mp3",
      tags: { title, artist: "The Band" },
      overwrite: true,
    });
  }
  mockNzbget(t, folder);
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    qualityProfile: { order: ["flac-standard"], enabled: ["flac-standard"] },
  });

  assert.equal(await album.pick(album.ids[1]!), true);
  await album.run();

  assert.deepEqual(statuses(album.ids), [
    ["Nordwind", "failed"],
    ["Ebbe", "done"],
    ["Flut", "failed"],
  ]);
  assert.match(trackedJob(downloadTracker, album.ids[0]).error!, /^Album file failed verification/);
  assert.equal(album.queued.length, 0);
});

test("a joined track the picked album download lacks ends failed with its reason and searches no further", async (t) => {
  const album = await failedAlbumRequest(t, "manual-album-short");
  const folder = join(state.baseDir, "manual-album-short");
  await writeTracks(folder, ["Nordwind", "Ebbe"]);
  mockNzbget(t, folder);
  const trackSearch = vi.spyOn(prowlarrClient, "search").mockImplementation(async () => []);

  assert.equal(await album.pick(album.ids[1]!), true);
  await album.run();

  assert.equal(trackedJob(downloadTracker, album.ids[1]).status, "done");
  const flut = trackedJob(downloadTracker, album.ids[2]);
  assert.equal(flut.status, "failed");
  assert.ok(flut.error);
  assert.notEqual(flut.error, FAILED_REASON);
  assert.equal(trackSearch.mock.calls.length, 0);
  assert.equal(album.queued.length, 0);
  assert.ok(downloadTracker.getAll().every((job) => job.status !== "pending"));
});

test("when the picked album download fails, every track it held ends failed and searches no further", async (t) => {
  const album = await failedAlbumRequest(t, "manual-album-failed");
  const client = getDownloadClient("nzbget");
  vi.spyOn(client, "isConfigured").mockImplementation(() => true);
  vi.spyOn(prowlarrClient, "downloadNzb").mockImplementation(async () => {
    throw new Error("The indexer did not return the NZB: HTTP 404");
  });
  const trackSearch = vi.spyOn(prowlarrClient, "search").mockImplementation(async () => []);

  assert.equal(await album.pick(album.ids[1]!), true);
  await album.run();

  assert.deepEqual(statuses(album.ids), [
    ["Nordwind", "failed"],
    ["Ebbe", "failed"],
    ["Flut", "failed"],
  ]);
  assert.ok(album.ids.every((id) => trackedJob(downloadTracker, id).error?.includes("HTTP 404")));
  assert.equal(trackSearch.mock.calls.length, 0);
  assert.equal(album.queued.length, 0);
});

test("a cancelled manual album pick fails the tracks it held instead of searching for them", async (t) => {
  const album = await failedAlbumRequest(t, "manual-album-cancelled");
  assert.equal(await album.pick(album.ids[1]!), true);
  const grab = requireFixture(album.queued.shift());
  assert.equal(grab.albumGrab, true);
  setActiveDownloadAttemptId(album.ids[1]!, null);
  downloadTracker.setFailed(album.ids[1]!, "Stopped");

  assert.equal(await processPipelinePayload(grab), null);

  assert.deepEqual(statuses(album.ids), [
    ["Nordwind", "failed"],
    ["Ebbe", "failed"],
    ["Flut", "failed"],
  ]);
  assert.equal(album.queued.length, 0);
});

test("a manual album pick whose step fails for good fails the tracks it held without another attempt", async (t) => {
  const album = await failedAlbumRequest(t, "manual-album-step-failed");
  assert.equal(await album.pick(album.ids[1]!), true);
  const grab = requireFixture(album.queued.shift());
  assert.equal(grab.albumGrab, true);

  assert.equal(await failPipelineJob(grab, "The download worker stopped"), null);

  assert.deepEqual(statuses(album.ids), [
    ["Nordwind", "failed"],
    ["Ebbe", "failed"],
    ["Flut", "failed"],
  ]);
  assert.ok(
    album.ids.every((id) => {
      const { error } = trackedJob(downloadTracker, id);
      return error?.includes("The download worker stopped") && !error.includes("start again");
    }),
  );
  assert.equal(album.queued.length, 0);
});

test("a manual album pick imports the picked track even when the release judge cannot place its file", async (t) => {
  const album = await failedAlbumRequest(t, "manual-album-unplaced");
  const folder = join(state.baseDir, "manual-album-unplaced");
  await mkdir(folder, { recursive: true });
  for (const [index, title] of LIGHTHOUSE.entries()) {
    await writeAudioFixture(join(folder, `0${index + 1} ${title}.flac`), {
      seconds: index === 1 ? 20 : 1,
      tags: { title, artist: "The Band" },
      overwrite: true,
    });
  }
  mockNzbget(t, folder);

  assert.equal(await album.pick(album.ids[1]!), true);
  await album.run();

  assert.equal(trackedJob(downloadTracker, album.ids[1]).status, "done");
  assert.equal(basename(trackedJob(downloadTracker, album.ids[1]).finalPath!), "02 - Ebbe.flac");
  assert.equal(album.queued.length, 0);
});

test("a manual album pick still imports the picked track when the release cannot be read at the end", async (t) => {
  const album = await failedAlbumRequest(t, "manual-album-unread");
  const folder = join(state.baseDir, "manual-album-unread");
  await writeTracks(folder, LIGHTHOUSE);
  mockNzbget(t, folder);

  assert.equal(await album.pick(album.ids[1]!), true);
  const grab = requireFixture(album.queued.shift());
  album.queued.push({ ...grab, releaseMbid: null });
  await album.run();

  assert.deepEqual(statuses(album.ids), [
    ["Nordwind", "failed"],
    ["Ebbe", "done"],
    ["Flut", "failed"],
  ]);
  assert.equal(album.queued.length, 0);
});

test("failed tracks the picked release cannot take stay failed with their own reason", async (t) => {
  const album = await failedAlbumRequest(t, "manual-album-members");
  const [nordwind, ebbe, flut] = album.ids;
  downloadTracker.updateMetadata(flut!, { releaseMbid: "manual-album-members-pressing" });
  downloadTracker.setFailed(flut!, "Pinned elsewhere");
  const bonus = createTrackedJob(
    downloadTracker,
    {
      artistName: "The Band",
      albumName: "Der Leuchtturm",
      albumMbid: "manual-album-members",
      requestGroupId: "manual-album-members",
      trackName: "Brandung",
      durationMs: 1000,
    },
    "library",
  );
  downloadTracker.setFailed(bonus, "Not on this release");
  const otherRequest = createTrackedJob(
    downloadTracker,
    {
      artistName: "The Band",
      albumName: "Der Leuchtturm",
      albumMbid: "manual-album-members",
      releaseMbid: album.releaseMbid,
      requestGroupId: "another-request",
      trackName: "Flut",
      trackNumber: 3,
      durationMs: 1000,
    },
    "library",
  );
  downloadTracker.setFailed(otherRequest, "Another request");
  const untouched = [flut!, bonus, otherRequest];
  const before = untouched.map((id) => trackedJob(downloadTracker, id));

  assert.equal(await album.pick(ebbe!), true);

  assert.deepEqual([...(album.queued[0]?.albumGroupJobIds ?? [])].sort(), [ebbe, nordwind].sort());
  assert.deepEqual(
    untouched.map((id) => trackedJob(downloadTracker, id)),
    before,
  );
  assert.deepEqual(
    before.map((job) => [job.status, job.error]),
    [
      ["failed", "Pinned elsewhere"],
      ["failed", "Not on this release"],
      ["failed", "Another request"],
    ],
  );
});

test("a manual album pick the queue refuses leaves the album's other tracks failed", async (t) => {
  const album = await failedAlbumRequest(t, "manual-album-refused");
  vi.spyOn(downloadTracker, "enqueuePipeline").mockImplementation(() => {
    throw new Error("queue unavailable");
  });

  assert.equal(await album.pick(album.ids[1]!), false);

  assert.deepEqual(
    album.ids.map((id) => {
      const job = trackedJob(downloadTracker, id);
      return [job.status, job.error, job.albumGrabAttempted];
    }),
    [
      ["failed", FAILED_REASON, true],
      ["failed", "Manual download could not be queued", true],
      ["failed", FAILED_REASON, true],
    ],
  );
});

test("a joined track does not reuse a file already claimed by the manual pick", async (t) => {
  const album = await failedAlbumRequest(t, "manual-album-picked-collision");
  const folder = join(state.baseDir, "manual-album-picked-collision");
  await mkdir(folder, { recursive: true });
  await writeAudioFixture(join(folder, "01 Nordwind.flac"), {
    seconds: 1,
    tags: { title: "Nordwind", artist: "The Band", trackNumber: 1 },
    overwrite: true,
  });
  await writeAudioFixture(join(folder, "02 Ebbe.flac"), {
    seconds: 1,
    tags: { title: "Flut", artist: "The Band", trackNumber: 3 },
    overwrite: true,
  });
  mockNzbget(t, folder);

  assert.equal(await album.pick(album.ids[1]!), true);
  await album.run();

  const [nordwind, ebbe, flut] = album.ids.map((id) => trackedJob(downloadTracker, id));
  assert.equal(nordwind!.status, "done");
  assert.equal(ebbe!.status, "done");
  assert.equal(flut!.status, "failed");
  assert.equal(flut!.error, "Track was not in the album download");
  assert.equal(album.queued.length, 0);
});

// Ten tracks; the download lacks the last one, like a bonus track only one
// edition has.
const LONG_LIGHTHOUSE = [
  ...LIGHTHOUSE,
  "Brandung",
  "Möwe",
  "Leuchtfeuer",
  "Gezeiten",
  "Düne",
  "Seegang",
  "Nebelhorn",
];
const IN_DOWNLOAD = LONG_LIGHTHOUSE.slice(0, -1);

test("a manual album pick imports every track the release has and fails only the one it lacks", async (t) => {
  for (const pickedTitle of ["Ebbe", "Nebelhorn"]) {
    const group = `manual-album-subset-${pickedTitle.toLowerCase()}`;
    const album = await failedAlbumRequest(t, group, { tracklist: LONG_LIGHTHOUSE });
    const folder = join(state.baseDir, group);
    await writeTracks(folder, IN_DOWNLOAD);
    mockNzbget(t, folder);
    const picked = album.ids[LONG_LIGHTHOUSE.indexOf(pickedTitle)]!;

    assert.equal(await album.pick(picked), true, pickedTitle);
    await album.run();

    assert.deepEqual(
      statuses(album.ids),
      LONG_LIGHTHOUSE.map((title) => [title, title === "Nebelhorn" ? "failed" : "done"]),
      pickedTitle,
    );
    assert.equal(
      trackedJob(downloadTracker, album.ids.at(-1)).error,
      "Track was not in the album download",
      pickedTitle,
    );
    assert.equal(album.queued.length, 0, pickedTitle);
    vi.restoreAllMocks();
  }
});

test("an automatic Usenet album grab of a release that lacks one requested track imports nothing and blocks the NZB for every track", async (t) => {
  const group = "usenet-subset-release";
  const folder = join(state.baseDir, group);
  await writeTracks(folder, IN_DOWNLOAD);
  const ids = addAlbumJobs(group, LONG_LIGHTHOUSE);
  mockNzbget(t, folder);
  const payload: SourcePayload = {
    source: "usenet",
    phase: "download",
    jobId: requireFixture(ids[0]),
    playlistId: "library",
    downloadAttemptId: getActiveDownloadAttemptId(requireFixture(ids[0])),
    playlistGeneration: 0,
    destination: `The Band/${group}`,
    albumGrab: true,
    albumGroupJobIds: ids,
    releaseMbid: await serveRelease(t, group, LONG_LIGHTHOUSE),
    candidates: [
      usenetCandidate({
        guid: `${group}-nzb`,
        title: "The Band - Album",
        album: "Album",
        downloadUrl: `https://nzb.test/${group}`,
      }),
    ],
    candidateIndex: 0,
  };

  await runToEnd(payload);

  assert.deepEqual(
    statuses(ids),
    LONG_LIGHTHOUSE.map((title) => [title, "pending"]),
  );
  for (const id of ids) {
    assert.deepEqual(trackedJob(downloadTracker, id).deniedRemoteSources, [
      ["usenet", `album:${group}-nzb`],
    ]);
  }
});

async function soulseekFinalize(t: TestContext, group: string) {
  const album = await makeAlbum(t, group);
  useSlskd();
  const client = getDownloadClient("slskd");
  const downloads = join(state.baseDir, group);
  vi.spyOn(client, "getDownloadDirectory").mockImplementation(async () => downloads);
  vi.spyOn(client, "deleteTransfer").mockImplementation(async () => true);
  vi.spyOn(client, "cleanupAfterRun").mockImplementation(async () => ({
    searchesRemoved: 0,
    transfersRemoved: 0,
    downloadsRemoved: false,
    cleanedSearchIds: [],
  }));
  const payload = {
    ...album.payload,
    source: "slskd" as const,
    phase: "finalize",
    candidateIndex: 0,
    candidate: {
      raw: {
        user: "peer",
        files: album.files.map((file, index) => ({ file, size: 0, jobId: album.ids[index] })),
      },
      releaseVerified: true,
    },
    albumTransfers: album.files.map((filename, index) => ({
      id: `${group}-${index}`,
      username: "peer",
      filename,
      state: "Completed, Succeeded",
    })),
  };
  return { album, payload };
}

test("a Soulseek album waits for a file slskd has not moved into place yet", async (t) => {
  const { album, payload } = await soulseekFinalize(t, "soulseek-late-file");
  const late = requireFixture(album.files[1]);
  const elsewhere = join(state.baseDir, "soulseek-late-file.flac");
  await cp(late, elsewhere);
  await rm(late);

  const waiting = await processPipelinePayload(payload);
  assert.ok(waiting != null);
  assert.equal(waiting.phase, "finalize");
  assert.equal(waiting.delaySeconds, 15);
  assert.equal(trackedJob(downloadTracker, album.ids[0]).status, "pending");

  await cp(elsewhere, late);
  await processPipelinePayload(waiting);
  assert.equal(trackedJob(downloadTracker, album.ids[0]).status, "done");
  assert.equal(trackedJob(downloadTracker, album.ids[1]).status, "done");
});

test("a Soulseek album takes a file it had already moved into the Library before a restart", async (t) => {
  const { album, payload } = await soulseekFinalize(t, "soulseek-restart");
  const { resolveDownloadRoot } = await import("../../backend/services/downloadPaths.ts");
  const { downloadDestinationForJob } =
    await import("../../backend/services/downloadJobs/downloadOwnership.ts");
  const { buildTrackFileName } = await import("../../backend/services/downloadUtils.ts");
  const job = trackedJob(downloadTracker, album.ids[0]);
  const target = join(
    resolveDownloadRoot(),
    downloadDestinationForJob(job),
    buildTrackFileName(job, ".flac"),
  );
  const moved = requireFixture(album.files[0]);
  await mkdir(dirname(target), { recursive: true });
  await cp(moved, target);
  await rm(moved);

  const waiting = await processPipelinePayload(payload);
  assert.ok(waiting != null);
  await processPipelinePayload(Object.assign(waiting, { finalizeWaits: 6 }));
  assert.equal(trackedJob(downloadTracker, album.ids[0]).status, "done");
  assert.equal(trackedJob(downloadTracker, album.ids[1]).status, "done");
  await stat(target);
});

async function soulseekSingle(t: TestContext, group: string) {
  const { album, payload } = await soulseekFinalize(t, group);
  const [file] = album.files;
  const jobId = requireFixture(album.ids[0]);
  return {
    jobId,
    file: requireFixture(file),
    payload: {
      ...payload,
      jobId,
      albumGrab: false,
      albumGroupJobIds: undefined,
      candidate: { raw: { user: "peer", file, size: 0 }, releaseVerified: true },
      albumTransfers: undefined,
      batch: { transfers: [{ id: group, username: "peer", state: "Completed, Succeeded" }] },
    },
  };
}

async function libraryPath(jobId: string, destination: string) {
  const { resolveDownloadRoot } = await import("../../backend/services/downloadPaths.ts");
  const { buildTrackFileName } = await import("../../backend/services/downloadUtils.ts");
  const job = trackedJob(downloadTracker, jobId);
  return join(resolveDownloadRoot(), destination, buildTrackFileName(job, ".flac"));
}

test("a Soulseek single track takes a file it had already moved into the Library", async (t) => {
  const { jobId, file, payload } = await soulseekSingle(t, "soulseek-single-restart");
  const target = await libraryPath(jobId, String(payload.destination || ""));
  await mkdir(dirname(target), { recursive: true });
  await cp(file, target);
  await rm(file);

  const waiting = await processPipelinePayload(payload);
  assert.ok(waiting != null);
  assert.equal(waiting.phase, "finalize");
  await processPipelinePayload(Object.assign(waiting, { finalizeWaits: 6 }));
  assert.equal(trackedJob(downloadTracker, jobId).status, "done");
});

test("a Soulseek single track leaves a Library file older than its job alone", async (t) => {
  const { jobId, file, payload } = await soulseekSingle(t, "soulseek-single-old");
  const target = await libraryPath(jobId, String(payload.destination || ""));
  await mkdir(dirname(target), { recursive: true });
  await cp(file, target);
  await utimes(target, new Date(0), new Date(0));
  await rm(file);

  await processPipelinePayload(Object.assign(payload, { finalizeWaits: 6 }));
  assert.notEqual(trackedJob(downloadTracker, jobId).status, "done");
  await stat(target);
});

test("a new Soulseek download starts its own count of waits", async (t) => {
  const { payload } = await soulseekSingle(t, "soulseek-new-count");
  const client = getDownloadClient("slskd");
  vi.spyOn(client, "enqueueBatch").mockResolvedValue({
    username: "peer",
    transfers: [],
    transferId: "next",
  });

  const next = await processPipelinePayload({
    ...payload,
    phase: "download",
    finalizeWaits: 6,
    candidates: [payload.candidate],
  });
  assert.ok(next != null);
  assert.equal(next.phase, "poll");
  assert.equal((next as { finalizeWaits?: number | null }).finalizeWaits, null);
});

test("a Soulseek album does not wait during finalize when slskd's download folder is unknown", async (t) => {
  const { album, payload } = await soulseekFinalize(t, "soulseek-no-root");
  const client = getDownloadClient("slskd");
  vi.spyOn(client, "getDownloadDirectory").mockResolvedValue(null);
  await rm(requireFixture(album.files[0]));
  await rm(requireFixture(album.files[1]));

  const next = await processPipelinePayload(payload);
  assert.notEqual(next?.phase, "finalize");
});
