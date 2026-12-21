import { createTrackedJob } from "./fixtures.ts";
import { test, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";
import { setupIsolatedBackend, cleanupIsolatedState } from "../helpers/backendTestHarness.ts";

const [
  state,
  { dbOps },
  { flowPlaylistConfig },
  { downloadTracker },
  { processPipelineJob, startDownloadPipelineWorker, stopDownloadPipelineWorker },
  guards,
  cancellation,
  { downloadPipelineQueue },
] = await setupIsolatedBackend(
  "download-mutation-lock",
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadPipelineWorker.ts"),
  () => import("../../backend/services/downloadJobs/downloadLocks.ts"),
  () => import("../../backend/services/downloadJobs/downloadCancellation.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
);
afterAll(() => cleanupIsolatedState(state));
const deferred = () => Promise.withResolvers<void>();

test("playlist mutation waits for the active provider stage before changing ownership", async () => {
  dbOps.updateSettings({ integrations: {}, flows: [], staticPlaylists: [] });
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Owner" });
  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "Artist", trackName: "Track" },
    playlist.id,
  );
  const started = deferred();
  const release = deferred();
  const processing = processPipelineJob(
    { jobId, playlistId: playlist.id, playlistGeneration: 0, phase: "search" },
    {
      async processPipelinePayload() {
        started.resolve();
        await release.promise;
        return null;
      },
      async continuePipeline() {},
    },
  );
  await started.promise;
  let mutated = false;
  const mutation = guards.withPlaylistMutationLock(playlist.id, () => {
    mutated = true;
  });
  try {
    await new Promise(setImmediate);
    assert.equal(mutated, false);
  } finally {
    release.resolve();
    await processing;
    await mutation;
  }
  assert.equal(mutated, true);
});

test(
  "a provider stage can import while a playlist mutation waits for it",
  { timeout: 2000 },
  async () => {
    dbOps.updateSettings({ integrations: {}, flows: [], staticPlaylists: [] });
    const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Import owner" });
    const jobId = createTrackedJob(
      downloadTracker,
      { artistName: "Artist", trackName: "Import track" },
      playlist.id,
    );
    const started = deferred();
    const release = deferred();
    let imported: Awaited<ReturnType<typeof cancellation.withPipelineCommitLock<string>>> | null =
      null;
    const processing = processPipelineJob(
      { jobId, playlistId: playlist.id, playlistGeneration: 0, phase: "search" },
      {
        async processPipelinePayload(payload) {
          started.resolve();
          await release.promise;
          imported = await cancellation.withPipelineCommitLock(payload, () => "imported");
          return null;
        },
        async continuePipeline() {},
      },
    );
    await started.promise;
    const mutation = guards.withPlaylistMutationLock(playlist.id, () => imported);
    await new Promise(setImmediate);
    release.resolve();
    await processing;
    assert.deepEqual(await mutation, { cancelled: false, result: "imported" });
  },
);

test("pipeline commit can reuse a live playlist lock", { timeout: 2000 }, async () => {
  const result = await guards.withPlaylistMutationLock("nested", () =>
    cancellation.withPipelineCommitLock(
      { playlistId: "nested", playlistGeneration: 0 },
      () => "committed",
    ),
  );
  assert.deepEqual(result, { cancelled: false, result: "committed" });
});

test("an escaped async context cannot reuse a released lease", async () => {
  const escaped = deferred();
  const release = deferred();
  let delayed!: Promise<string>;
  await guards.withPlaylistMutationLock("lease", async () => {
    delayed = escaped.promise.then(() => guards.withPlaylistMutationLock("lease", () => "late"));
  });
  const entered = deferred();
  const holder = guards.withPlaylistMutationLock("lease", async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  let completed = false;
  void delayed.then(() => {
    completed = true;
  });
  escaped.resolve();
  await new Promise(setImmediate);
  assert.equal(completed, false);
  release.resolve();
  await holder;
  assert.equal(await delayed, "late");
});

test(
  "a provider stage that needs another playlist lock fails instead of running again",
  { timeout: 2000 },
  async () => {
    dbOps.updateSettings({ integrations: {}, flows: [], staticPlaylists: [] });
    const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Stage owner" });
    const jobId = createTrackedJob(
      downloadTracker,
      { artistName: "Artist", trackName: "Stage track" },
      playlist.id,
    );
    let runs = 0;
    await assert.rejects(
      processPipelineJob(
        { jobId, playlistId: playlist.id, playlistGeneration: 0, phase: "search" },
        {
          async processPipelinePayload() {
            runs++;
            if (runs > 1) throw new Error("provider stage ran again");
            return guards.withPlaylistMutationLock("unlocked-playlist", () => null);
          },
          async continuePipeline() {},
        },
      ),
      (error) =>
        error instanceof Error && "code" in error && error.code === "DOWNLOAD_LOCK_SET_CHANGED",
    );
    assert.equal(runs, 1);
  },
);

test("a pipeline worker started under a playlist lock runs its jobs outside that lock", async () => {
  dbOps.updateSettings({
    integrations: { slskd: { enabled: true, url: "http://127.0.0.1:9" } },
    flows: [],
    staticPlaylists: [],
  });
  const id = downloadPipelineQueue.enqueue({
    jobId: "untracked",
    playlistId: "other-playlist",
    playlistGeneration: 0,
    phase: "search",
  });
  await guards.withPlaylistMutationLock("syncing-playlist", async () => {
    void startDownloadPipelineWorker();
    await stopDownloadPipelineWorker();
  });
  const job = downloadPipelineQueue.getJob(id);
  assert.equal(job?.last_error, null);
  assert.equal(job?.state, "done");
});

test(
  "pipeline steps for different tracks under the same owner run concurrently while a playlist mutation waits for all of them",
  { timeout: 5000 },
  async () => {
    dbOps.updateSettings({ integrations: {}, flows: [], staticPlaylists: [] });
    const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Parallel owner" });
    const firstId = createTrackedJob(
      downloadTracker,
      { artistName: "Artist", trackName: "Track 1" },
      playlist.id,
    );
    const secondId = createTrackedJob(
      downloadTracker,
      { artistName: "Artist", trackName: "Track 2" },
      playlist.id,
    );
    const thirdId = createTrackedJob(
      downloadTracker,
      { artistName: "Artist", trackName: "Track 3" },
      playlist.id,
    );

    const firstStarted = deferred();
    const secondStarted = deferred();
    const firstRelease = deferred();
    const secondRelease = deferred();
    const thirdStarted = deferred();
    const events: string[] = [];

    const firstRun = processPipelineJob(
      { jobId: firstId, playlistId: playlist.id, playlistGeneration: 0, phase: "download" },
      {
        async processPipelinePayload() {
          events.push("first:start");
          firstStarted.resolve();
          await firstRelease.promise;
          events.push("first:end");
          return null;
        },
        async continuePipeline() {},
      },
    );
    const secondRun = processPipelineJob(
      { jobId: secondId, playlistId: playlist.id, playlistGeneration: 0, phase: "download" },
      {
        async processPipelinePayload(payload) {
          events.push("second:start");
          secondStarted.resolve();
          await secondRelease.promise;
          await cancellation.withPipelineCommitLock(payload, () => {
            events.push("second:import");
          });
          events.push("second:end");
          return null;
        },
        async continuePipeline() {},
      },
    );

    await Promise.all([firstStarted.promise, secondStarted.promise]);

    let mutationRan = false;
    const mutation = guards.withPlaylistMutationLock(playlist.id, () => {
      mutationRan = true;
      events.push("mutation");
    });
    await new Promise(setImmediate);
    assert.equal(mutationRan, false);

    let thirdRan = false;
    const thirdRun = processPipelineJob(
      { jobId: thirdId, playlistId: playlist.id, playlistGeneration: 0, phase: "download" },
      {
        async processPipelinePayload() {
          thirdRan = true;
          events.push("third:start");
          thirdStarted.resolve();
          return null;
        },
        async continuePipeline() {},
      },
    );
    await new Promise(setImmediate);
    assert.equal(thirdRan, false);

    firstRelease.resolve();
    await firstRun;
    await new Promise(setImmediate);
    assert.equal(mutationRan, false);
    assert.equal(thirdRan, false);

    secondRelease.resolve();
    await Promise.all([secondRun, mutation, thirdRun]);
    await thirdStarted.promise;

    assert.equal(mutationRan, true);
    assert.equal(thirdRan, true);
    assert.ok(events.indexOf("second:import") < events.indexOf("mutation"));
    assert.ok(events.indexOf("mutation") < events.indexOf("third:start"));
  },
);

test(
  "pipeline steps for the same track still serialize under shared owner step locks",
  { timeout: 5000 },
  async () => {
    dbOps.updateSettings({ integrations: {}, flows: [], staticPlaylists: [] });
    const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Same track" });
    const jobId = createTrackedJob(
      downloadTracker,
      { artistName: "Artist", trackName: "Single Track" },
      playlist.id,
    );
    const firstStarted = deferred();
    const firstRelease = deferred();
    let secondRan = false;

    const firstRun = processPipelineJob(
      { jobId, playlistId: playlist.id, playlistGeneration: 0, phase: "download" },
      {
        async processPipelinePayload() {
          firstStarted.resolve();
          await firstRelease.promise;
          return null;
        },
        async continuePipeline() {},
      },
    );
    await firstStarted.promise;

    const secondRun = processPipelineJob(
      { jobId, playlistId: playlist.id, playlistGeneration: 0, phase: "download" },
      {
        async processPipelinePayload() {
          secondRan = true;
          return null;
        },
        async continuePipeline() {},
      },
    );
    await new Promise(setImmediate);
    assert.equal(secondRan, false);

    firstRelease.resolve();
    await Promise.all([firstRun, secondRun]);
    assert.equal(secondRan, true);
  },
);
