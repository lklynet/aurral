import { DEFAULT_PERMISSIONS } from "../../lib/permissions.ts";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";
import {
  getStaticPlaylistTrackCount,
  hasReviewActivity,
} from "../../frontend/src/utils/playlistStats.ts";
import { requireFixture } from "./fixtures.ts";

const [isolatedState, { db }, { dbOps }, { flowPlaylistConfig }, snapshotModule] =
  await setupIsolatedBackend(
    "status-snapshot",
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/db/helpers/index.ts"),
    () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
    () => import("../../backend/services/playlists/playlistStatusSnapshot.ts"),
  );

const { getPlaylistStatusSnapshot, getPlaylistsContainingTrack } = snapshotModule;

beforeEach(() => {
  resetDatabase(db);
  dbOps.updateSettings({
    integrations: {},
    onboardingComplete: true,
    flows: [],
    staticPlaylists: [],
  });
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("status snapshot includes static playlist summaries without embedding track arrays", async () => {
  const tracks = Array.from({ length: 421 }, (_, index) => ({
    artistName: `Artist ${index}`,
    trackName: `Track ${index}`,
  }));

  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Big Import",
    sourceName: "Exported JSON",
    tracks,
  });
  const { downloadTracker } =
    await import("../../backend/services/downloadJobs/downloadTracker.ts");
  downloadTracker.addJob(tracks[0], playlist.id);

  const status = getPlaylistStatusSnapshot();
  const shared = (status.staticPlaylists || []).find((p) => p.id === playlist.id);

  assert.ok(shared);
  assert.equal(shared.trackCount, 421);
  assert.equal(getStaticPlaylistTrackCount(shared, status.staticPlaylistStats[playlist.id]), 421);
  assert.equal("tracks" in shared, false);
  assert.equal("trackIdentities" in shared, false);
  assert.deepEqual(getPlaylistsContainingTrack(null, tracks[420]), [
    { id: playlist.id, jobId: null },
  ]);
  assert.equal(shared.sourceName, "Exported JSON");

  const serialized = JSON.stringify(status);
  assert.equal(serialized.includes("Artist 420"), false);
  assert.equal(serialized.includes("Track 420"), false);
});

test("status snapshot includes empty manual playlists", () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Manual Empty",
  });

  const status = getPlaylistStatusSnapshot();
  const shared = (status.staticPlaylists || []).find((p) => p.id === playlist.id);

  assert.ok(shared);
  assert.equal(shared.name, "Manual Empty");
  assert.equal(shared.trackCount, 0);
  assert.deepEqual(getPlaylistsContainingTrack(null, { artistName: "A", trackName: "B" }), []);
});

test("playlists containing a track include pending download jobs", async () => {
  const { downloadTracker } =
    await import("../../backend/services/downloadJobs/downloadTracker.ts");
  const pending = { artistName: "Radiohead", trackName: "Karma Police", albumName: "OK Computer" };
  const jobId = downloadTracker.addJob(pending, "library");
  assert.ok(jobId);
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Pending Mix",
    tracks: [{ ...pending, canonicalJobId: jobId }],
  });

  assert.equal(downloadTracker.getJob(jobId)?.status, "pending");
  const track = { artistName: "radiohead", trackName: "Karma Police" };
  assert.deepEqual(getPlaylistsContainingTrack(null, track), [{ id: playlist.id, jobId }]);
  assert.deepEqual(getPlaylistsContainingTrack(null, { ...track, albumName: "The Bends" }), [
    { id: playlist.id, jobId },
  ]);
  assert.deepEqual(getPlaylistsContainingTrack(null, { ...track, trackName: "Airbag" }), []);
});

test("a playlist imported from YouTube is found by its songs' names", () => {
  const song = { artistName: "Kate Bush", trackName: "Cloudbusting" };
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "YouTube Mix",
    tracks: [{ ...song, sourceVideoId: "aaaaaaaaaaa" }],
  });
  assert.deepEqual(getPlaylistsContainingTrack(null, song), [{ id: playlist.id, jobId: null }]);
});

test("status snapshot trackCount includes failed download jobs", async () => {
  const { downloadTracker } =
    await import("../../backend/services/downloadJobs/downloadTracker.ts");
  const failed = { artistName: "Radiohead", trackName: "Karma Police" };
  const jobId = downloadTracker.addJob(failed, "library");
  assert.ok(jobId != null);
  downloadTracker.setFailed(jobId, "Not found");
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Failed Mix",
    tracks: [{ ...failed, canonicalJobId: jobId }],
  });

  const status = getPlaylistStatusSnapshot();
  const shared = status.staticPlaylists.find((entry) => entry.id === playlist.id);
  assert.ok(shared != null);

  assert.equal(shared.trackCount, 1);
  assert.equal(getStaticPlaylistTrackCount(shared, status.staticPlaylistStats[playlist.id]), 1);
});

test("reading more playlists keeps the status of playlists already seen by another user", async () => {
  const { downloadTracker } =
    await import("../../backend/services/downloadJobs/downloadTracker.ts");
  const track = { artistName: "Radiohead", trackName: "Karma Police" };
  const canonicalJobId = requireFixture(downloadTracker.addJob(track, "library"));
  const mine = flowPlaylistConfig.createStaticPlaylist({
    name: "Mine",
    ownerUserId: 1,
    tracks: [{ ...track, canonicalJobId }],
  });
  for (let index = 0; index < 128; index++) {
    flowPlaylistConfig.createStaticPlaylist({ name: `Mix ${index}`, ownerUserId: 2 });
  }
  const user = { id: 1, role: "user", username: "test", permissions: DEFAULT_PERMISSIONS };
  assert.equal(getPlaylistStatusSnapshot({ user }).staticPlaylistStats[mine.id]?.pending, 1);
  assert.equal(getPlaylistStatusSnapshot().staticPlaylistStats[mine.id]?.pending, 1);
});

test("a flow run in the worker process reports the operation queue as processing", async () => {
  const { downloadWorker } = await import("../../backend/services/downloadJobs/downloadWorker.ts");
  const getStatus = vi.spyOn(downloadWorker, "getStatus").mockReturnValue({
    ...downloadWorker.getStatus(),
    operationWorker: { running: true, currentLabel: "enable:flow-1" },
  });
  try {
    const { operationQueue, hint } = getPlaylistStatusSnapshot();
    assert.equal(operationQueue.processing, true);
    assert.equal(operationQueue.currentLabel, "enable:flow-1");
    assert.equal(hint.phase, "preparing");
  } finally {
    getStatus.mockRestore();
  }
});

test("review count includes Library jobs and respects playlist ownership", async () => {
  const { downloadTracker } =
    await import("../../backend/services/downloadJobs/downloadTracker.ts");
  const ownFlow = flowPlaylistConfig.createFlow({ name: "Mine", ownerUserId: 1 });
  const otherFlow = flowPlaylistConfig.createFlow({ name: "Someone else's", ownerUserId: 2 });
  const held = ["library", ownFlow.id, otherFlow.id].map((playlistId, index) => {
    const id = downloadTracker.addJob(
      { artistName: "Artist", trackName: `Held ${index}` },
      playlistId,
    );
    assert.ok(id != null);
    downloadTracker.setBlocked(id, "Needs review");
    return id;
  });
  assert.ok(held.every((value) => value != null));
  downloadTracker.addJob({ artistName: "Artist", trackName: "Pending" }, "library");
  const user = { id: 1, role: "user", username: "test", permissions: DEFAULT_PERMISSIONS };
  assert.equal(getPlaylistStatusSnapshot({ user }).reviewCount, 2);
  assert.equal(
    getPlaylistStatusSnapshot({ user: { id: 1, role: "admin", username: "test", permissions: {} } })
      .reviewCount,
    3,
  );
  assert.equal(hasReviewActivity(getPlaylistStatusSnapshot({ user })), true);
  assert.equal(
    hasReviewActivity(
      getPlaylistStatusSnapshot({
        user: { ...user, permissions: { ...user.permissions, addAlbum: false } },
      }),
    ),
    false,
  );
  downloadTracker.setFailed(requireFixture(held[1]), "Dismissed");
  const libraryOnly = getPlaylistStatusSnapshot({ user });
  assert.equal(libraryOnly.stats.blocked + libraryOnly.staticStats.blocked, 0);
  assert.equal(libraryOnly.reviewCount, 1);
  assert.equal(hasReviewActivity(libraryOnly), false);
  const { recordTrackJobQueued } = await import("../../backend/services/aurralHistoryService.ts");
  recordTrackJobQueued(
    { id: requireFixture(held[0]), trackName: "Held 0", playlistId: "library" },
    user,
  );
  assert.equal(hasReviewActivity(getPlaylistStatusSnapshot({ user })), true);
  assert.equal(
    hasReviewActivity(
      getPlaylistStatusSnapshot({
        user: { ...user, permissions: { ...user.permissions, addAlbum: false } },
      }),
    ),
    false,
  );
  downloadTracker.setFailed(requireFixture(held[0]), "Dismissed");
  assert.equal(getPlaylistStatusSnapshot({ user }).reviewCount, 0);
  assert.equal(hasReviewActivity(getPlaylistStatusSnapshot({ user })), false);
});

test("worker status and hint reflect in-flight pipeline downloads, queued jobs, and private flow access", async () => {
  const { downloadTracker } =
    await import("../../backend/services/downloadJobs/downloadTracker.ts");
  const { downloadWorker } = await import("../../backend/services/downloadJobs/downloadWorker.ts");
  const privateFlow = flowPlaylistConfig.createFlow({ name: "Private Flow", ownerUserId: 2 });
  const jobId = downloadTracker.addJob(
    { artistName: "Artist", trackName: "Pipeline Track" },
    privateFlow.id,
  );
  assert.ok(jobId != null);

  const admin = { id: 1, role: "admin", username: "admin", permissions: {} };
  const owner = { id: 2, role: "user", username: "owner", permissions: DEFAULT_PERMISSIONS };
  const other = { id: 3, role: "user", username: "other", permissions: DEFAULT_PERMISSIONS };

  assert.equal(getPlaylistStatusSnapshot({ user: admin }).hint.phase, "queued");
  assert.equal(getPlaylistStatusSnapshot({ user: owner }).hint.phase, "queued");
  assert.equal(getPlaylistStatusSnapshot({ user: other }).hint.phase, "idle");

  downloadTracker.setDownloading(jobId);
  assert.equal(downloadWorker.running, false);

  const adminStatus = getPlaylistStatusSnapshot({ user: admin });
  assert.equal(adminStatus.worker.processing, true);
  assert.equal(adminStatus.worker.activeCount, 1);
  assert.equal(adminStatus.worker.currentJob?.id, jobId);
  assert.equal(adminStatus.hint.phase, "downloading");

  assert.equal(getPlaylistStatusSnapshot({ user: other }).worker.currentJob, null);
  assert.equal(getPlaylistStatusSnapshot({ user: owner }).worker.currentJob?.id, jobId);

  downloadTracker.setDone(jobId, "/tmp/private-track.mp3");
  const upgradeId = downloadTracker.addUpgradeJob(downloadTracker.getJob(jobId));
  assert.ok(upgradeId != null);
  assert.equal(getPlaylistStatusSnapshot({ user: owner }).hint.phase, "queued");
  assert.equal(getPlaylistStatusSnapshot({ user: other }).hint.phase, "idle");

  downloadTracker.setDownloading(upgradeId);
  assert.equal(getPlaylistStatusSnapshot({ user: other }).worker.currentJob, null);
  assert.equal(getPlaylistStatusSnapshot({ user: owner }).worker.currentJob?.id, upgradeId);
});

test("opening the picker again reuses membership across more than 128 playlists", async () => {
  const { downloadTracker } =
    await import("../../backend/services/downloadJobs/downloadTracker.ts");
  const song = { artistName: "Artist", trackName: "Song" };
  const jobId = requireFixture(downloadTracker.addJob(song, "library"));
  const playlists = Array.from({ length: 129 }, (_, index) =>
    flowPlaylistConfig.createStaticPlaylist({
      name: `Mix ${index}`,
      tracks: [{ ...song, canonicalJobId: jobId }],
    }),
  );
  assert.equal(getPlaylistsContainingTrack(null, song).length, playlists.length);
  const reads = vi.spyOn(downloadTracker, "getJobs");
  assert.deepEqual(getPlaylistsContainingTrack(null, { ...song, trackName: "Other" }), []);
  assert.equal(reads.mock.calls.length, 0);
});

test("the picker notices when a direct Library file becomes unavailable", async () => {
  const { upsertLibraryTrack, upsertLibraryMediaFile } =
    await import("../../backend/services/libraryMediaStore.ts");
  const song = { artistName: "Artist", trackName: "Direct" };
  const track = upsertLibraryTrack({
    identityKey: "picker-song",
    artistName: song.artistName,
    title: song.trackName,
  });
  const file = { trackId: track.id, source: "aurral", path: "/music/direct.flac" };
  upsertLibraryMediaFile({ ...file, available: true });
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Local",
    tracks: [{ ...song, libraryTrackId: track.id }],
  });
  assert.deepEqual(getPlaylistsContainingTrack(null, song), [
    { id: playlist.id, jobId: requireFixture(playlist.tracks[0]).membershipId },
  ]);
  upsertLibraryMediaFile({ ...file, available: false });
  assert.deepEqual(getPlaylistsContainingTrack(null, song), [{ id: playlist.id, jobId: null }]);
});
