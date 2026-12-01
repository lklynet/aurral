import { createTrackedJob, usenetCandidate } from "./fixtures.ts";
import { test, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { setupIsolatedBackend, cleanupIsolatedState } from "../helpers/backendTestHarness.ts";

const [state, { dbOps }, { downloadTracker }, { getDownloadClient }, { processPipelinePayload }] =
  await setupIsolatedBackend(
    "legacy-nzb-reset",
    () => import("../../backend/db/helpers/index.ts"),
    () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
    () => import("../../backend/services/download/downloadClientSettings.ts"),
    () => import("../../backend/services/downloadPipeline.ts"),
  );

afterAll(() => cleanupIsolatedState(state));

test("a download started before an update is removed once, and the step after it no longer carries the old nzbId", async (t) => {
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      ...settings.integrations,
      prowlarr: { enabled: true, url: "http://127.0.0.1:9", apiKey: "disposable" },
      sabnzbd: { enabled: true, url: "http://127.0.0.1:9", apiKey: "disposable" },
    },
  });
  t.onTestFinished(() => dbOps.updateSettings(settings));
  const client = getDownloadClient("sabnzbd");
  const removedFromQueue = vi.spyOn(client, "deleteQueueItem").mockImplementation(async () => true);
  const removedFromHistory = vi
    .spyOn(client, "deleteHistoryItem")
    .mockImplementation(async () => true);

  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "The Band", trackName: "First", durationMs: 180000 },
    "legacy-nzb-reset",
  );
  // A step queued before the Usenet source contract, carrying the download it started.
  const legacy = {
    phase: "download" as const,
    source: "usenet" as const,
    jobId,
    destination: "The Band/Album",
    downloadClient: "sabnzbd",
    nzbId: "74bf4390-old",
    candidateIndex: 0,
    candidates: [usenetCandidate({ guid: "the-album", title: "The Band - Album" })],
  };

  const afterRemoval = await processPipelinePayload(legacy);
  assert.ok(afterRemoval != null);
  assert.equal(removedFromQueue.mock.calls.length, 1);
  assert.equal(removedFromHistory.mock.calls.length, 1);
  assert.equal(afterRemoval.phase, "search");
  assert.equal("nzbId" in afterRemoval ? afterRemoval.nzbId : null, null);

  // The search step hands back every field it was given with phase "download"
  // (sourcePipeline.ts). The old download must not be removed a second time.
  const nextDownload = {
    ...afterRemoval,
    phase: "download",
    source: "usenet",
    candidateIndex: 0,
    candidates: legacy.candidates,
  } as Parameters<typeof processPipelinePayload>[0];
  await processPipelinePayload(nextDownload);
  assert.equal(removedFromQueue.mock.calls.length, 1, "the old download was removed again");
  assert.equal(removedFromHistory.mock.calls.length, 1, "the old download was removed again");
});
