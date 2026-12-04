import { createTrackedJob } from "./fixtures.ts";
import { test, beforeEach, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { dbOps },
  { flowPlaylistConfig },
  { downloadTracker },
  { downloadWorker, MIX_RESERVED_SLOTS },
] = await setupIsolatedBackend(
  "mix-reserved-slots",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
);

beforeEach(() => {
  downloadTracker.clearAll();
  resetDatabase(db);
  dbOps.updateSettings({
    integrations: { ytdlp: { enabled: false } },
    onboardingComplete: true,
    flows: [],
    staticPlaylists: [],
  });
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("flow mix songs start in a reserved slot while the normal slots are full", async () => {
  assert.equal(MIX_RESERVED_SLOTS, 2);
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Bulk",
    tracks: [
      { artistName: "Artist", trackName: "Busy" },
      { artistName: "Artist", trackName: "Waiting" },
    ],
  });
  const flow = flowPlaylistConfig.createFlow({ name: "Energy Mix", size: 3 });
  const busyId = createTrackedJob(
    downloadTracker,
    { artistName: "Artist", trackName: "Busy" },
    playlist.id,
  );
  const waitingId = createTrackedJob(
    downloadTracker,
    { artistName: "Artist", trackName: "Waiting" },
    playlist.id,
  );
  const mixIds = ["One", "Two", "Three"].map((name) =>
    createTrackedJob(downloadTracker, { artistName: "Mix", trackName: name }, flow.id),
  );
  await downloadWorker.updateWorkerSettings({ concurrency: 1 });

  await downloadWorker.start();
  await downloadWorker.updateWorkerSettings({ paused: true });
  await downloadWorker.waitForIdle();

  // The one normal slot took the first queued song; the static playlist's next song waits.
  assert.equal(downloadTracker.getJob(busyId)?.status, "failed");
  assert.equal(downloadTracker.getJob(waitingId)?.status, "pending");
  // Two mix songs used the reserved slots; the third waits for one of them.
  const mixStatuses = mixIds.map((id) => downloadTracker.getJob(id)?.status);
  assert.deepEqual(mixStatuses, ["failed", "failed", "pending"]);
});
