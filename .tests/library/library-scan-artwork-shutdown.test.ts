import assert from "node:assert/strict";
import { afterAll, test, vi } from "vite-plus/test";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { libraryScanArtworkQueue },
  { startLibraryScanArtworkWorker },
  { setPlaybackActive },
  { shutdownJobWorkers },
] = await setupIsolatedBackend(
  "library-scan-artwork-shutdown",
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/services/libraryScanArtworkWorker.ts"),
  () => import("../../backend/services/playbackActivity.ts"),
  () => import("../../backend/services/jobs/worker.ts"),
);

afterAll(async () => {
  setPlaybackActive(false);
  await cleanupIsolatedState(isolatedState);
});

test("shutdown interrupts playback-paused scan artwork work immediately", async () => {
  setPlaybackActive(true);
  const jobId = libraryScanArtworkQueue.enqueue({ albumIds: [1] });
  void startLibraryScanArtworkWorker();
  await vi.waitFor(() => assert.equal(libraryScanArtworkQueue.getJob(jobId)?.state, "running"), {
    timeout: 5000,
    interval: 10,
  });

  const started = performance.now();
  await shutdownJobWorkers({ timeoutMs: 2000 });

  assert.ok(
    performance.now() - started < 1000,
    "scan artwork shutdown waited for the playback-paused backlog",
  );
  await vi.waitFor(() => assert.equal(libraryScanArtworkQueue.getJob(jobId)?.state, "pending"), {
    timeout: 1000,
    interval: 10,
  });
});
