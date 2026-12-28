import { usenetCandidate } from "./fixtures.ts";
import { createTrackedJob, trackedJob } from "./fixtures.ts";
import assert from "node:assert/strict";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";

import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { dbOps },
  { downloadTracker },
  cancellationService,
  { processSourcePipelinePayload },
  { usenetSource },
  { deemixSource },
  { processPipelinePayload },
  { sabnzbdClient },
  { deemixClient },
  { slskdClient },
  { prowlarrClient },
  { downloadPipelineQueue },
  { withPlaylistMutationLock },
] = await setupIsolatedBackend(
  "provider-enqueue-cancellation",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadJobs/downloadCancellationService.ts"),
  () => import("../../backend/services/download/sourcePipeline.ts"),
  () => import("../../backend/services/usenetSource.ts"),
  () => import("../../backend/services/deemixSource.ts"),
  () => import("../../backend/services/downloadPipeline.ts"),
  () => import("../../backend/services/sabnzbdClient.ts"),
  () => import("../../backend/services/deemixClient.ts"),
  () => import("../../backend/services/slskdClient.ts"),
  () => import("../../backend/services/prowlarrClient.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/services/downloadJobs/downloadLocks.ts"),
);

beforeEach(() => resetDatabase(db));
afterAll(async () => cleanupIsolatedState(isolatedState));

function createGate() {
  let signalStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    started,
    release,
    async wait() {
      signalStarted();
      await blocked;
    },
  };
}

function createJob(playlistId: string, trackName: string) {
  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "Race Artist", trackName },
    playlistId,
  );
  const job = downloadTracker.getJob(jobId);
  assert.ok(job != null);
  return {
    job,
    payload: {
      jobId,
      playlistId,
      playlistGeneration: job.playlistGeneration,
      track: { artistName: "Race Artist", trackName },
      destination: `cancellation-race/${playlistId}`,
    },
  };
}

type Outcome = { status: "fulfilled"; value: unknown } | { status: "rejected"; error: Error };

const failTheSource = {
  failOrTryNextSource: async (_payload: unknown, _job: unknown, reason: string): Promise<never> => {
    throw new Error(reason);
  },
};

async function assertCancellationWaitsForAdmission({
  gate,
  job,
  runPipeline,
  cancelWork = () => cancellationService.cancelDownloadWorkForJobs([job]),
}: {
  gate: ReturnType<typeof createGate>;
  job: ReturnType<typeof createJob>["job"];
  runPipeline: () => Promise<unknown>;
  cancelWork?: () => Promise<unknown>;
}) {
  const pipeline = runPipeline();
  const result: { outcome: Outcome | null } = { outcome: null };
  let cancellation: Promise<void> | undefined;
  try {
    await gate.started;
    cancellation = cancelWork().then(
      (value) => {
        result.outcome = { status: "fulfilled", value };
      },
      (error) => {
        result.outcome = { status: "rejected", error };
      },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    const waitedForAdmission = result.outcome === null;
    gate.release();
    await cancellation;
    assert.equal(await pipeline, null);
    assert.equal(waitedForAdmission, true);
    assert.equal(result.outcome?.status, "fulfilled");
  } finally {
    gate.release();
    await Promise.allSettled([pipeline, cancellation].filter(Boolean));
  }
}

test("SABnzbd cancellation waits for an in-flight append and lets go when the provider refuses", async () => {
  const playlistId = "sabnzbd-enqueue-race";
  const { job, payload } = createJob(playlistId, "SABnzbd Song");
  const gate = createGate();
  const originalSettings = dbOps.getSettings();
  let deleteAttempts = 0;

  dbOps.updateSettings({
    integrations: { sabnzbd: { enabled: true, url: "http://sabnzbd.test", apiKey: "test" } },
  });
  vi.spyOn(sabnzbdClient, "isConfigured").mockImplementation(() => true);
  vi.spyOn(prowlarrClient, "downloadNzb").mockImplementation(async () =>
    Buffer.from("<nzb></nzb>"),
  );
  vi.spyOn(sabnzbdClient, "appendNzb").mockImplementation(async () => {
    await gate.wait();
    return { nzbId: "sabnzbd-race-item", nzbName: "Race Artist - SABnzbd Song" };
  });
  vi.spyOn(sabnzbdClient, "deleteQueueItem").mockImplementation(async () => {
    deleteAttempts += 1;
    return false;
  });
  vi.spyOn(sabnzbdClient, "getQueueItem").mockImplementation(async () => ({
    nzo_id: "sabnzbd-race-item",
  }));
  vi.spyOn(sabnzbdClient, "deleteHistoryItem").mockImplementation(async () => false);
  vi.spyOn(sabnzbdClient, "getHistoryItem").mockImplementation(async () => null);

  const pipelinePayload = {
    ...payload,
    phase: "download",
    source: "usenet" as const,
    candidates: [
      usenetCandidate({
        guid: "sabnzbd-race-guid",
        title: "Race Artist - SABnzbd Song",
        downloadUrl: "https://release.test/song.nzb",
        indexerId: 1,
      }),
    ],
  };

  try {
    await assertCancellationWaitsForAdmission({
      gate,
      job,
      runPipeline: () => processSourcePipelinePayload(pipelinePayload, usenetSource, failTheSource),
      cancelWork: () =>
        cancellationService.cancelPlaylistDownloadWork(playlistId, [
          trackedJob(downloadTracker, job.id),
        ]),
    });
    assert.equal(deleteAttempts, 1);
  } finally {
    dbOps.updateSettings(originalSettings);
    downloadTracker.removeJob(job.id);
  }
});

test("deemix cancellation waits for an in-flight enqueue and lets go when the provider refuses", async () => {
  const playlistId = "deemix-enqueue-race";
  const { job, payload } = createJob(playlistId, "Deemix Song");
  const gate = createGate();
  const originalSettings = dbOps.getSettings();
  let removalAttempts = 0;

  dbOps.updateSettings({
    integrations: { deemix: { enabled: true, url: "http://deemix.test", bitrate: 1 } },
  });
  vi.spyOn(deemixClient, "isConfigured").mockImplementation(() => true);
  vi.spyOn(deemixClient, "addToQueue").mockImplementation(async () => {
    await gate.wait();
    return "deemix-race-item";
  });
  const queue: Awaited<ReturnType<typeof deemixClient.getQueue>> = {
    "deemix-race-item": { status: "downloading" },
  };
  vi.spyOn(deemixClient, "getQueue").mockImplementation(async () => queue);
  vi.spyOn(deemixClient, "removeFromQueue").mockImplementation(async (uuid) => {
    removalAttempts += 1;
    throw new Error(`deemix cleanup unavailable for ${uuid}`);
  });
  const pipelinePayload = {
    ...payload,
    phase: "download" as const,
    source: "deemix" as const,
    candidates: [
      {
        raw: {
          id: "deemix-race-track",
          url: "https://deemix.test/track/race",
          title: "Deemix Song",
          artist: "Race Artist",
        },
      },
    ],
  };

  try {
    await assertCancellationWaitsForAdmission({
      gate,
      job,
      runPipeline: () => processSourcePipelinePayload(pipelinePayload, deemixSource, failTheSource),
    });
    assert.equal(removalAttempts, 1);
  } finally {
    dbOps.updateSettings(originalSettings);
    downloadTracker.removeJob(job.id);
  }
});

test("slskd cancellation waits for an in-flight enqueue and lets go when the provider refuses", async () => {
  const playlistId = "slskd-enqueue-race";
  const { job, payload } = createJob(playlistId, "slskd Song");
  const gate = createGate();
  const originalSettings = dbOps.getSettings();
  let deletionAttempts = 0;

  dbOps.updateSettings({
    integrations: { slskd: { enabled: true, url: "http://slskd.test", apiKey: "test" } },
  });
  vi.spyOn(slskdClient, "isConfigured").mockImplementation(() => true);
  vi.spyOn(slskdClient, "enqueueBatch").mockImplementation(async () => {
    await gate.wait();
    return {
      transferId: "slskd-race-transfer",
      username: "race-peer",
      transfers: [{ id: "slskd-race-transfer" }],
      response: {},
    };
  });
  vi.spyOn(slskdClient, "deleteTransfer").mockImplementation(async () => {
    deletionAttempts += 1;
    throw new Error("slskd cleanup unavailable");
  });
  const pipelinePayload = {
    ...payload,
    phase: "download",
    source: "slskd" as const,
    eventOffset: 0,
    candidates: [
      {
        raw: {
          user: "race-peer",
          file: "Race Artist - slskd Song.flac",
          size: 1024,
        },
      },
    ],
  };

  try {
    await assertCancellationWaitsForAdmission({
      gate,
      job,
      runPipeline: () => processPipelinePayload(pipelinePayload),
    });
    assert.equal(deletionAttempts, 1);
  } finally {
    dbOps.updateSettings(originalSettings);
    downloadTracker.removeJob(job.id);
  }
});

test("a cancellation removes a transfer from the peer its job learned while the cancellation waited", async () => {
  const { job, payload } = createJob("learned-peer", "Learned Peer");
  vi.spyOn(slskdClient, "isConfigured").mockImplementation(() => true);
  const removed = vi.spyOn(slskdClient, "deleteTransfer").mockImplementation(async () => true);
  downloadPipelineQueue.enqueue({
    ...payload,
    phase: "poll",
    source: "slskd",
    legacyTransfer: { id: "learned-transfer" },
  });

  const gate = createGate();
  const holding = withPlaylistMutationLock("learned-peer", () => gate.wait());
  await gate.started;
  const cancelling = cancellationService.cancelDownloadWorkForJobs([job]);
  db.prepare("UPDATE download_jobs SET remote_username = 'peer' WHERE id = ?").run(job.id);
  gate.release();
  await Promise.all([holding, cancelling]);

  assert.deepEqual(
    removed.mock.calls.map(([username, id]) => [username, id]),
    [["peer", "learned-transfer"]],
  );
});
