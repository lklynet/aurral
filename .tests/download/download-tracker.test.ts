import {
  createTrackedJob,
  localDownloadWorker,
  startWorkerForQueuedWork,
  trackedJob,
} from "./fixtures.ts";
import { insertJob } from "../helpers/jobs.ts";
import type { PipelinePayload } from "../../backend/services/downloadPipeline.ts";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { EventEmitter } from "node:events";
import Database from "better-sqlite3";

import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";
import { brainzmashGroup, releaseManifest, serveGroups } from "../helpers/releaseFixture.ts";
import { requireFixture } from "../playlists/fixtures.ts";
import { libraryDownloadStream } from "../helpers/libraryDownloadStream.ts";

const [
  isolatedState,
  { db },
  { dbOps },
  trackerModule,
  qualityProfileService,
  workerModule,
  orchestratorWorker,
  queues,
  { finalizeQualityUpgradeSuccess },
  { startLibraryDownloadSnapshots },
  { websocketService },
] = await setupIsolatedBackend(
  "download-tracker",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/qualityProfileService.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
  () => import("../../backend/services/downloadPipelineWorker.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/services/qualityUpgradeOutcome.ts"),
  () => import("../../backend/services/downloadJobs/libraryDownloadSnapshots.ts"),
  () => import("../../backend/services/websocketService.ts"),
);
const stream = libraryDownloadStream(websocketService);

const { DownloadTracker } = trackerModule;
const { DownloadWorker } = workerModule;

// Queues a pipeline step without starting the pipeline worker, which these
// tests drive themselves.
const enqueuePipeline = (payload: PipelinePayload) => insertJob(db, "download-pipeline", payload);

beforeEach(async () => {
  await resetDatabase(db);
  trackerModule.downloadTracker.clearAll();
  await stream.reset();
  vi.spyOn(trackerModule.downloadTracker, "enqueuePipeline").mockImplementation(enqueuePipeline);
  vi.spyOn(workerModule.downloadWorker, "start").mockImplementation(async () => {});
});

afterAll(async () => {
  stream.stop();
  db.close();
  await cleanupIsolatedState(isolatedState);
});

const albumRelease = (albumMbid: string, titles: string[]) =>
  releaseManifest({
    id: albumMbid,
    title: "Album",
    artist: "The Band",
    releases: [{ id: `${albumMbid}-release`, tracks: titles }],
  });

test("getNextPendingMatching skips future-dated retry jobs and returns ready work", () => {
  const tracker = new DownloadTracker();
  const [firstId, secondId] = tracker.addJobs(
    [
      { artistName: "Artist A", trackName: "Song A" },
      { artistName: "Artist B", trackName: "Song B" },
    ],
    "discover",
  );
  assert.ok(firstId !== undefined && secondId !== undefined);

  tracker.setPending(firstId, "retry later", { asRetryCycle: true });

  const ready = tracker.getNextPendingMatching((job) => job.id === secondId, null);

  assert.equal(ready?.id, secondId);
});

test("one album pipeline reserves sibling jobs before queue handoff", async () => {
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      ...settings.integrations,
      slskd: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
  const queued: import("../../backend/services/downloadPipeline.ts").PipelinePayload[] = [];
  const tracker = new DownloadTracker({ enqueuePipeline: (payload) => queued.push(payload) });
  const tracks = ["First", "Second", "Third"].map((trackName, index) => ({
    artistName: "The Band",
    albumName: "Album",
    albumMbid: "album-test",
    trackName,
    trackNumber: index + 1,
    requestGroupId: "album-request",
  }));
  const jobIds = tracks.map((track) => createTrackedJob(tracker, track, "library"));
  assert.ok(jobIds.every((value) => value != null));
  const release = await albumRelease("album-test", ["First", "Second", "Third"]);

  assert.equal(tracker.enqueueDownloadPipeline(requireFixture(jobIds[0]), { release }), true);
  assert.equal(queued.length, 1);
  assert.equal(queued[0]?.albumGrab, true);
  assert.deepEqual(queued[0]?.albumGroupJobIds, jobIds);
  assert.deepEqual(
    jobIds.slice(1).map((id) => trackedJob(tracker, id).status),
    ["downloading", "downloading"],
  );
  assert.equal(tracker.getNextPending(), null);
});

test("a single track in a playlist reserves a release attempt before track-only sources", async () => {
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      ...settings.integrations,
      slskd: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
  const queued: import("../../backend/services/downloadPipeline.ts").PipelinePayload[] = [];
  const tracker = new DownloadTracker({ enqueuePipeline: (payload) => queued.push(payload) });
  const id = createTrackedJob(
    tracker,
    {
      artistName: "The Band",
      albumName: "Album",
      albumMbid: "album-group",
      trackName: "Second",
      durationMs: 201000,
      trackNumber: 2,
    },
    "static",
  );
  assert.ok(id != null);
  const release = await albumRelease("album-group", ["First", "Second"]);
  assert.equal(tracker.enqueueDownloadPipeline(id, { release }), true);
  assert.equal(queued.length, 1);
  assert.equal(queued[0]?.albumGrab, true);
  assert.deepEqual(queued[0]?.albumGroupJobIds, [id]);
  assert.equal(trackedJob(tracker, id).albumGrabAttempted, true);
  assert.equal(tracker.enqueueDownloadPipeline(id, { release }), false);
  assert.equal(queued.length, 1);
});

test("an upgrade tries its pinned release alone, no attempt for its album takes it in, and one given back waits for the download worker to search for its track", async () => {
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      ...settings.integrations,
      slskd: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
  const queued: import("../../backend/services/downloadPipeline.ts").PipelinePayload[] = [];
  const tracker = new DownloadTracker({ enqueuePipeline: (payload) => queued.push(payload) });
  const album = {
    artistName: "The Band",
    albumName: "Album",
    albumMbid: "upgrade-album",
    releaseMbid: "upgrade-album-release",
    requestGroupId: "upgrade-request",
  };
  const doneId = createTrackedJob(
    tracker,
    { ...album, trackName: "First", trackNumber: 1 },
    "library",
  );
  assert.ok(doneId != null);
  tracker.setDone(doneId, "/library/The Band/Album/01 - First.mp3");
  const upgradeId = tracker.addUpgradeJob(trackedJob(tracker, doneId));
  assert.ok(upgradeId != null);
  const siblingId = createTrackedJob(
    tracker,
    { ...album, trackName: "Second", trackNumber: 2 },
    "library",
  );
  assert.ok(siblingId != null);
  const release = await albumRelease("upgrade-album", ["First", "Second"]);

  assert.equal(tracker.enqueueDownloadPipeline(siblingId, { release }), true);
  assert.deepEqual(queued[0]?.albumGroupJobIds, [siblingId]);
  assert.equal(trackedJob(tracker, upgradeId).status, "pending");

  assert.equal(tracker.enqueueDownloadPipeline(upgradeId, { release }), true);
  assert.deepEqual(
    [
      requireFixture(queued[1]).albumGrab,
      requireFixture(queued[1]).albumGroupJobIds,
      requireFixture(queued[1]).releaseMbid,
      requireFixture(queued[1]).allowedSources,
    ],
    [
      true,
      [upgradeId],
      "upgrade-album-release",
      ["slskd", "usenet", "tidarr", "deemix", "qbittorrent"],
    ],
  );

  tracker.releaseFromAlbumGrab(
    upgradeId,
    "The album download ended before this track was imported",
  );
  assert.equal(queued.length, 2);
  assert.equal(tracker.getNextPending()?.id, upgradeId);
  assert.equal(tracker.enqueueDownloadPipeline(upgradeId, { release }), true);
  assert.deepEqual(
    [
      requireFixture(queued[2]).jobId,
      requireFixture(queued[2]).albumGrab,
      requireFixture(queued[2]).upgradeForJobId,
    ],
    [upgradeId, undefined, doneId],
  );
});

test("a queued album grab exposes durable membership without replacing track activity", async () => {
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: { slskd: { enabled: true, url: "http://127.0.0.1:9" } },
  });
  const tracker = trackerModule.downloadTracker;
  const ids = ["First", "Second"].map((trackName, index) =>
    createTrackedJob(
      tracker,
      {
        artistName: "The Band",
        albumName: "Album",
        albumMbid: "activity-album",
        trackName,
        trackNumber: index + 1,
        requestGroupId: "activity-request",
      },
      "library",
    ),
  );
  assert.ok(ids.every((value) => value != null));
  assert.equal(
    tracker.enqueueDownloadPipeline(requireFixture(ids[0]), {
      release: await albumRelease("activity-album", ["First", "Second"]),
    }),
    true,
  );
  const { recordTrackJobSearching } =
    await import("../../backend/services/aurralHistoryService.ts");
  const { getAurralHistoryRequests } =
    await import("../../backend/services/aurralHistoryRequests.ts");
  recordTrackJobSearching(trackedJob(tracker, ids[0]));
  const requests = (await getAurralHistoryRequests()).filter((item) => ids.includes(item.jobId!));
  assert.equal(requests.length, 2);
  assert.ok(requests.every((item) => item.kind === "track_download"));
  assert.ok(requests[0]?.albumGrab?.id);
  assert.equal(requests[0]?.albumGrab.id, requireFixture(requests[1]).albumGrab!.id);
  assert.deepEqual(requests[0]?.albumGrab.memberJobIds, ids);
  assert.equal(requests[0]?.albumGrab.phase, "search");
  assert.equal(requests[0].albumGrab.source, null);
  assert.ok(
    requests.every(
      (item) => item.requestedAt === requireFixture(requests[0]).albumGrab!.requestedAt,
    ),
  );
});

test("failed queue handoff and attempted flags alone leave the album queued, not attempted", async () => {
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: { slskd: { enabled: true, url: "http://127.0.0.1:9" } },
  });
  const tracker = new DownloadTracker({
    enqueuePipeline: () => {
      throw new Error("handoff rejected");
    },
  });
  const ids = ["First", "Second"].map((trackName) =>
    createTrackedJob(
      tracker,
      {
        artistName: "The Band",
        albumName: "Album",
        albumMbid: "failed-activity-album",
        trackName,
        requestGroupId: "failed-activity-request",
      },
      "library",
    ),
  );
  assert.ok(ids.every((value) => value != null));
  const release = await albumRelease("failed-activity-album", ["First", "Second"]);
  assert.throws(
    () => tracker.enqueueDownloadPipeline(requireFixture(ids[0]), { release }),
    /handoff rejected/,
  );
  trackerModule.downloadTracker._load();
  trackerModule.downloadTracker.setAlbumGrabAttempted(requireFixture(ids[0]), true);
  const { getAurralHistoryRequests } =
    await import("../../backend/services/aurralHistoryRequests.ts");
  const requests = (await getAurralHistoryRequests()).filter((item) => ids.includes(item.jobId!));
  assert.deepEqual(
    requests.map((item) => item.albumGrab?.phase),
    ["queued", "queued"],
  );
});

test("album track outcomes retain source, failures, and timestamps after retry and job cleanup", async () => {
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    integrations: { slskd: { enabled: true, url: "http://127.0.0.1:9" } },
  });
  const tracker = trackerModule.downloadTracker;
  const ids = ["First", "Second"].map((trackName, index) =>
    createTrackedJob(
      tracker,
      {
        artistName: "The Band",
        albumName: "Album",
        albumMbid: "outcome-album",
        trackName,
        trackNumber: index + 1,
        requestGroupId: "outcome-request",
      },
      "library",
    ),
  );
  assert.ok(ids.every((value) => value != null));
  tracker.enqueueDownloadPipeline(requireFixture(ids[0]), {
    release: await albumRelease("outcome-album", ["First", "Second"]),
  });
  tracker.updateDownloadMetadata(requireFixture(ids[0]), { downloadSource: "slskd" });
  tracker.setDone(requireFixture(ids[0]), path.join(isolatedState.baseDir, "first.flac"));
  tracker.setFailed(requireFixture(ids[1]), "Album file missing");
  tracker.setPending(requireFixture(ids[1]), "Retrying missing track");
  tracker.updateDownloadMetadata(requireFixture(ids[1]), { downloadSource: "ytdlp" });
  tracker.setDone(requireFixture(ids[1]), path.join(isolatedState.baseDir, "second.m4a"));
  const { getAurralHistoryRequests } =
    await import("../../backend/services/aurralHistoryRequests.ts");
  const before = (await getAurralHistoryRequests()).filter((item) => ids.includes(item.jobId!));
  assert.equal(before.length, 2);
  assert.ok(before.every((item) => item.status === "completed"));
  assert.ok(
    before.every((item) => item.completedAt && item.requestedAt === item.albumGrab!.requestedAt),
  );
  assert.deepEqual(before.map((item) => item.actualDownloadSource).sort(), ["slskd", "ytdlp"]);
  const retried = before.find((item) => item.jobId === ids[1])!;
  assert.ok(retried.previousErrors!.includes("Album file missing"));
  assert.equal(retried.subtitle, "The Band · library");
  assert.equal(tracker.getJob(ids[1])!.error, null);
  tracker.clearCompleted();
  const after = (await getAurralHistoryRequests()).filter((item) => ids.includes(item.jobId!));
  assert.deepEqual(
    after,
    before.map((item) => ({ ...item, jobRemoved: true })),
  );
});

test("history limits keep an album together and pruning does not recreate removed track records", async () => {
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    integrations: { slskd: { enabled: true, url: "http://127.0.0.1:9" } },
  });
  const tracker = trackerModule.downloadTracker;
  const ids = ["First", "Second", "Third"].map((trackName, index) =>
    createTrackedJob(
      tracker,
      {
        artistName: "The Band",
        albumName: "Album",
        albumMbid: "limited-album",
        trackName,
        trackNumber: index + 1,
        requestGroupId: "limited-request",
      },
      "library",
    ),
  );
  assert.ok(ids.every((value) => value != null));
  tracker.enqueueDownloadPipeline(requireFixture(ids[0]), {
    release: await albumRelease("limited-album", ["First", "Second", "Third"]),
  });
  const older = Date.now() - 60 * 60 * 1000;
  for (const id of ids)
    db.prepare("UPDATE aurral_history SET created_at = ? WHERE id = ?").run(
      older,
      `aurral-track_download-${id}`,
    );
  for (let index = 0; index < 320; index += 1) {
    dbOps.insertAurralHistory({
      id: `unrelated-${index}`,
      kind: "artist_added",
      title: "Unrelated event",
      status: "completed",
      createdAt: Date.now(),
    });
  }
  tracker.setDone(requireFixture(ids[0]), path.join(isolatedState.baseDir, "first.flac"));
  const { getAurralHistoryRequests } =
    await import("../../backend/services/aurralHistoryRequests.ts");
  const limited = (await getAurralHistoryRequests()).filter((item) => ids.includes(item.jobId!));
  assert.equal(limited.length, 3);
  for (const id of ids.slice(1))
    tracker.setDone(id, path.join(isolatedState.baseDir, `${id}.flac`));
  tracker.clearCompleted();
  const grab = requireFixture(limited[0]).albumGrab;
  assert.ok(grab != null);
  db.prepare("DELETE FROM aurral_history WHERE id = ?").run(`aurral-track_download-${ids[1]}`);
  const retained = (await getAurralHistoryRequests()).filter((item) => ids.includes(item.jobId!));
  assert.equal(retained.length, 2);
  assert.deepEqual(requireFixture(retained[0]).albumGrab!.memberJobIds, grab.memberJobIds);
  assert.equal(dbOps.getAurralHistoryById(`aurral-track_download-${ids[1]}`), null);
});

test("album activity preserves canonical disc order and does not revive expired history", async () => {
  const { upsertLibraryArtist, upsertLibraryAlbum, upsertLibraryTrack, linkLibraryAlbumTrack } =
    await import("../../backend/services/libraryMediaStore.ts");
  const artist = upsertLibraryArtist({ identityKey: "artist:discs", name: "The Band" });
  const album = upsertLibraryAlbum({
    identityKey: "release-group:discs",
    mbid: "discs",
    artistId: artist.id,
    title: "Album",
  });
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    integrations: { slskd: { enabled: true, url: "http://127.0.0.1:9" } },
  });
  const tracker = trackerModule.downloadTracker;
  const ids = [2, 1].map((discNumber) => {
    const track = upsertLibraryTrack({
      identityKey: `recording:disc-${discNumber}`,
      mbid: `disc-${discNumber}`,
      title: `Disc ${discNumber}`,
      artistName: "The Band",
    });
    linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, discNumber, trackNumber: 1 });
    return createTrackedJob(
      tracker,
      {
        artistName: "The Band",
        albumName: "Album",
        albumMbid: "discs",
        trackMbid: track.mbid,
        trackName: track.title,
        trackNumber: 1,
        requestGroupId: "discs-request",
      },
      "library",
    );
  });
  assert.ok(ids.every((value) => value != null));
  tracker.enqueueDownloadPipeline(requireFixture(ids[0]), {
    release: await releaseManifest({
      id: "discs",
      title: "Album",
      artist: "The Band",
      releases: [
        {
          id: "discs-release",
          tracks: [1, 2].map((disc) => ({
            title: `Disc ${disc}`,
            disc,
            position: 1,
            recordingId: `disc-${disc}`,
          })),
        },
      ],
    }),
  });
  const { getAurralHistoryRequests } =
    await import("../../backend/services/aurralHistoryRequests.ts");
  const active = (await getAurralHistoryRequests()).filter((item) => ids.includes(item.jobId!));
  assert.deepEqual(
    ids.map((id) => active.find((item) => item.jobId === id)!.discNumber),
    [2, 1],
  );
  for (const id of ids) tracker.setDone(id, path.join(isolatedState.baseDir, `${id}.flac`));
  tracker.clearCompleted();
  db.prepare("UPDATE aurral_history SET created_at = ? WHERE id = ?").run(
    1,
    `aurral-track_download-${ids[0]}`,
  );
  const retained = (await getAurralHistoryRequests()).filter((item) => ids.includes(item.jobId!));
  assert.deepEqual(
    retained.map((item) => item.jobId),
    [ids[1]],
  );
});

test("album activity excludes hidden member identities from an authorized response", async () => {
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    integrations: { slskd: { enabled: true, url: "http://127.0.0.1:9" } },
  });
  const tracker = trackerModule.downloadTracker;
  const ids = ["Public", "Private"].map((trackName) =>
    createTrackedJob(
      tracker,
      {
        artistName: "Artist",
        albumName: "Album",
        albumMbid: "visible-album",
        trackName,
        requestGroupId: "visible-request",
      },
      "library",
    ),
  );
  assert.ok(ids.every((value) => value != null));
  tracker.enqueueDownloadPipeline(requireFixture(ids[0]), {
    release: await albumRelease("visible-album", ["Public", "Private"]),
  });
  const privateEntry = dbOps.getAurralHistoryById(`aurral-track_download-${ids[1]}`);
  assert.ok(privateEntry != null);
  dbOps.insertAurralHistory({
    ...privateEntry,
    metadata: { ...privateEntry.metadata, ownerUserId: 99 },
  });
  const { getAurralHistoryRequests } =
    await import("../../backend/services/aurralHistoryRequests.ts");
  const visible = (
    await getAurralHistoryRequests({ id: 42, username: "listener", role: "user", permissions: {} })
  ).filter((item) => ids.includes(item.jobId!));
  assert.equal(visible.length, 1);
  assert.deepEqual(requireFixture(visible[0]).albumGrab!.memberJobIds, [ids[0]]);
  const admin = (
    await getAurralHistoryRequests({ id: 1, username: "admin", role: "admin", permissions: {} })
  ).filter((item) => ids.includes(item.jobId!));
  assert.equal(admin.length, 2);
  assert.deepEqual(requireFixture(admin[0]).albumGrab!.memberJobIds, ids);
});

test("activity write failures do not interrupt or duplicate an album handoff", async () => {
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    integrations: { slskd: { enabled: true, url: "http://127.0.0.1:9" } },
  });
  const queued: import("../../backend/services/downloadPipeline.ts").PipelinePayload[] = [];
  const tracker = new DownloadTracker({ enqueuePipeline: (payload) => queued.push(payload) });
  const ids = ["One", "Two"].map((trackName) =>
    createTrackedJob(
      tracker,
      {
        artistName: "Artist",
        albumName: "Album",
        albumMbid: "write-failure-album",
        trackName,
        requestGroupId: "write-failure-request",
      },
      "library",
    ),
  );
  assert.ok(ids.every((value) => value != null));
  const release = await albumRelease("write-failure-album", ["One", "Two"]);
  db.exec(
    "CREATE TRIGGER reject_album_activity BEFORE INSERT ON aurral_history WHEN NEW.kind = 'album_grab' BEGIN SELECT RAISE(ABORT, 'Activity unavailable'); END",
  );
  try {
    assert.equal(tracker.enqueueDownloadPipeline(requireFixture(ids[0]), { release }), true);
    assert.equal(queued.length, 1);
    assert.equal(queued[0]?.albumGrab, true);
    assert.equal(trackedJob(tracker, ids[1]).status, "downloading");
  } finally {
    db.exec("DROP TRIGGER reject_album_activity");
  }
});

test("album grabs are skipped when only a per-track source is enabled", async () => {
  const binDir = path.join(isolatedState.baseDir, "fake-bin");
  await mkdir(binDir, { recursive: true });
  await writeFile(path.join(binDir, "yt-dlp"), "#!/bin/sh\n", { mode: 0o755 });
  const previousPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${previousPath}`;
  try {
    const settings = dbOps.getSettings();
    dbOps.updateSettings({
      ...settings,
      integrations: {
        ...settings.integrations,
        slskd: { enabled: false },
        ytdlp: { enabled: true },
      },
    });
    const queued: import("../../backend/services/downloadPipeline.ts").PipelinePayload[] = [];
    const tracker = new DownloadTracker({ enqueuePipeline: (payload) => queued.push(payload) });
    const ids = ["First", "Second"].map((trackName, index) =>
      createTrackedJob(
        tracker,
        {
          artistName: "The Band",
          albumName: "Album",
          albumMbid: "ytdlp-album",
          trackName,
          trackNumber: index + 1,
          requestGroupId: "ytdlp-request",
        },
        "library",
      ),
    );
    assert.ok(ids.every((value) => value != null));

    assert.equal(
      tracker.enqueueDownloadPipeline(requireFixture(ids[0]), {
        release: await albumRelease("ytdlp-album", ["First", "Second"]),
      }),
      true,
    );
    assert.equal(requireFixture(queued[0]).albumGrab, undefined);
    assert.equal(trackedJob(tracker, ids[1]).status, "pending");
  } finally {
    process.env.PATH = previousPath;
  }
});

test("album siblings return to individual searches when the leader stops mid-grab", async (t) => {
  const titles = ["First", "Second", "Third"];
  await serveGroups(t, [
    brainzmashGroup({
      id: "stopped-album",
      title: "Album",
      artist: "The Band",
      releases: [{ id: "stopped-album-release", tracks: titles }],
    }),
  ]);
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      ...settings.integrations,
      slskd: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
  const tracker = trackerModule.downloadTracker;
  const ids = titles.map((trackName, index) =>
    createTrackedJob(
      tracker,
      {
        artistName: "The Band",
        albumName: "Album",
        albumMbid: "stopped-album",
        trackName,
        trackNumber: index + 1,
        requestGroupId: "stopped-request",
      },
      "library",
    ),
  );
  assert.ok(ids.every((value) => value != null));
  assert.equal(
    tracker.enqueueDownloadPipeline(requireFixture(ids[0]), {
      release: await albumRelease("stopped-album", titles),
    }),
    true,
  );
  const grab = queues.downloadPipelineQueue
    .list()
    .find((entry) => entry.payload?.jobId === ids[0])!.payload;
  assert.ok(grab != null);
  assert.equal(grab.albumGrab, true);

  tracker.setFailed(requireFixture(ids[0]), "Stopped by the user");
  await orchestratorWorker.processPipelineJob(grab as PipelinePayload);

  for (const id of ids.slice(1)) {
    const sibling = tracker.getJob(id);
    assert.ok(sibling != null);
    assert.equal(sibling.status, "pending");
    assert.match(sibling.error!, /album download ended/);
  }
});

test("a job keeps why it was queued across restart, and upgrades and flows say so on their own", () => {
  const { downloadCause } = trackerModule;
  const tracker = new DownloadTracker();
  const track = { artistName: "The Band", trackName: "Song" };
  const libraryId = requireFixture(
    tracker.addJob(track, "library", {
      saved: true,
      cause: { kind: "playlist", playlistId: "mix" },
    }),
  );
  const flowId = requireFixture(tracker.addJob(track, "flow-1"));
  const legacyId = requireFixture(tracker.addJob(track, "library"));
  tracker.setPending(libraryId, null, { cause: { kind: "missing", playlistId: null } });
  tracker.setDone(flowId, "/music/song.flac");
  const upgradeId = requireFixture(tracker.addUpgradeJob(tracker.getJob(flowId)));
  const upgradeCause = downloadCause(trackedJob(tracker, upgradeId));

  const restarted = new DownloadTracker();
  const causeOf = (id: string) => downloadCause(trackedJob(restarted, id));
  assert.deepEqual(causeOf(libraryId), { kind: "missing", playlistId: null });
  assert.deepEqual(causeOf(flowId), { kind: "flow", playlistId: "flow-1" });
  assert.deepEqual(upgradeCause, {
    kind: "upgrade",
    playlistId: null,
  });
  assert.equal(causeOf(legacyId), null);
});

test("an upgrade skips the files and releases its track or an earlier upgrade rejected", () => {
  const tracker = new DownloadTracker();
  const doneId = requireFixture(
    tracker.addJob({ artistName: "The Band", trackName: "Song" }, "library"),
  );
  tracker.recordDeniedSource(doneId, "slskd", "peer\0Album\\08 - Other Song.flac");
  tracker.recordDeniedSource(doneId, "usenet", "album:release-guid");
  tracker.setDone(doneId, "/music/song.m4a");
  const upgradeId = requireFixture(tracker.addUpgradeJob(tracker.getJob(doneId)));

  const denied = [
    ["slskd", "peer\0Album\\08 - Other Song.flac"],
    ["usenet", "album:release-guid"],
  ];
  assert.deepEqual(trackedJob(tracker, upgradeId).deniedRemoteSources, denied);
  const stored = db
    .prepare<[], { source: string; candidate_key: string }>(
      "SELECT source, candidate_key FROM rejected_download_sources ORDER BY created_at, rowid",
    )
    .all()
    .map((row) => [row.source, row.candidate_key]);
  assert.deepEqual(stored, denied);

  tracker.recordDeniedSource(upgradeId, "slskd", "other\0Album\\08 - Other Song.flac");
  tracker.removeJob(upgradeId);
  const reloaded = new DownloadTracker();
  const nextUpgradeId = requireFixture(reloaded.addUpgradeJob(reloaded.getJob(doneId)));
  assert.deepEqual(trackedJob(reloaded, nextUpgradeId).deniedRemoteSources, [
    ...denied,
    ["slskd", "other\0Album\\08 - Other Song.flac"],
  ]);
});

test("partial album fallback persists per-track mode across restart", async () => {
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      ...settings.integrations,
      slskd: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
  const queued: import("../../backend/services/downloadPipeline.ts").PipelinePayload[] = [];
  const tracker = new DownloadTracker({ enqueuePipeline: (payload) => queued.push(payload) });
  const ids = ["First", "Second", "Third"].map((trackName, index) =>
    createTrackedJob(
      tracker,
      {
        artistName: "The Band",
        albumName: "Album",
        albumMbid: "partial-album",
        trackName,
        trackNumber: index + 1,
        requestGroupId: "partial-request",
      },
      "library",
    ),
  );
  assert.ok(ids.every((value) => value != null));
  const release = await albumRelease("partial-album", ["First", "Second", "Third"]);
  assert.equal(tracker.enqueueDownloadPipeline(requireFixture(ids[0]), { release }), true);
  tracker.setPending(requireFixture(ids[1]));
  tracker.setPending(requireFixture(ids[2]));

  const restarted = new DownloadTracker({ enqueuePipeline: (payload) => queued.push(payload) });
  assert.equal(restarted.enqueueDownloadPipeline(requireFixture(ids[1]), { release }), true);
  assert.equal(queued.length, 2);
  assert.equal(requireFixture(queued[1]).albumGrab, undefined);
  assert.equal(trackedJob(restarted, ids[2]).status, "pending");
});

test("restart reuses the queued album pipeline instead of submitting another grab", async () => {
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      ...settings.integrations,
      slskd: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
  const tracker = new DownloadTracker({ enqueuePipeline });
  const ids = ["First", "Second", "Third"].map((trackName, index) =>
    createTrackedJob(
      tracker,
      {
        artistName: "The Band",
        albumName: "Album",
        albumMbid: "restart-album",
        trackName,
        trackNumber: index + 1,
        requestGroupId: "restart-request",
      },
      "library",
    ),
  );
  assert.ok(ids.every((value) => value != null));
  assert.equal(
    tracker.enqueueDownloadPipeline(requireFixture(ids[0]), {
      release: await albumRelease("restart-album", ["First", "Second", "Third"]),
    }),
    true,
  );
  const before = queues.downloadPipelineQueue
    .list()
    .filter((entry) => entry.payload?.jobId === ids[0]);
  assert.equal(before.length, 1);
  assert.equal(tracker.enqueueDownloadPipeline(requireFixture(ids[1])), true);
  assert.equal(
    queues.downloadPipelineQueue
      .list()
      .filter(
        (entry) =>
          Array.isArray(entry.payload?.albumGroupJobIds) &&
          entry.payload.albumGroupJobIds.includes(requireFixture(ids[1])),
      ).length,
    1,
  );
  // The attempt gave this track back to search on its own.
  tracker.releaseFromAlbumGrab(requireFixture(ids[2]));
  const single = createTrackedJob(
    tracker,
    {
      artistName: "The Band",
      albumName: "Album",
      albumMbid: "restart-single",
      trackName: "Only",
      trackNumber: 1,
    },
    "static",
  );
  assert.ok(single != null);
  assert.equal(
    tracker.enqueueDownloadPipeline(single, {
      release: await albumRelease("restart-single", ["Only"]),
    }),
    true,
  );
  const solo = (trackName: string) =>
    requireFixture(createTrackedJob(tracker, { artistName: "Solo", trackName }, "static"));
  const downloading = solo("Downloading");
  const waiting = solo("Waiting");
  for (const id of [downloading, waiting]) {
    assert.equal(tracker.enqueueDownloadPipeline(id, { release: null }), true);
  }
  tracker.setDownloading(downloading);

  tracker.resetDownloadingToPending();
  const restarted = new DownloadTracker({ enqueuePipeline });
  assert.equal(restarted.enqueueDownloadPipeline(requireFixture(ids[1])), true);
  assert.equal(restarted.enqueueDownloadPipeline(requireFixture(ids[0])), true);
  assert.equal(restarted.enqueueDownloadPipeline(single), true);
  for (const [id, status] of [
    [downloading, "downloading"],
    [waiting, "pending"],
  ] as const) {
    assert.equal(restarted.enqueueDownloadPipeline(id, { release: null }), false);
    assert.equal(trackedJob(restarted, id).status, status);
    assert.equal(
      queues.downloadPipelineQueue.list().filter((entry) => entry.payload?.jobId === id).length,
      1,
    );
  }
  const after = queues.downloadPipelineQueue
    .list()
    .filter((entry) => entry.payload?.jobId === ids[0]);
  assert.equal(after.length, 1);
  assert.equal(trackedJob(restarted, ids[1]).status, "downloading");
  assert.equal(trackedJob(restarted, ids[2]).status, "pending");
  assert.deepEqual(
    queues.downloadPipelineQueue
      .list()
      .filter((entry) => entry.payload?.jobId === single)
      .map((entry) => entry.payload!.albumGroupJobIds),
    [[single]],
  );
});

test("a web-side tracker reads job changes made by the flow owner", () => {
  const tracker = new DownloadTracker();
  const id = createTrackedJob(tracker, { artistName: "Artist", trackName: "Song" }, "playlist");
  const accented = createTrackedJob(
    tracker,
    { artistName: "Artist", trackName: "Ébène" },
    "playlist",
  );
  const withNul = createTrackedJob(tracker, { artistName: "Artist", trackName: "Nul" }, "playlist");
  const flowConnection = new Database(isolatedState.dbPath);
  try {
    const finish = flowConnection.prepare(
      "UPDATE download_jobs SET status = 'done', final_path = ?, track_name = ? WHERE id = ?",
    );
    finish.run("/music/Artist/Song.flac", "Song", id);
    finish.run("/music/Artist/Ebene.flac", "\tÉBÈNE ", accented);
    finish.run("/music/Artist/Nul.flac", "SONG\u0000É", withNul);
    const previousEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      assert.equal(tracker.getJob(id)?.status, "done");
      assert.deepEqual(
        [
          tracker.getDoneByTrackName("  SONG ").map((job) => job.id),
          tracker.getDoneByTrackName("Other").map((job) => job.id),
          tracker.getDoneByTrackName("ébène").map((job) => job.id),
          tracker.getDoneByTrackName("song\u0000é").map((job) => job.id),
          tracker.getDoneByFinalPath("/music/Artist/../Artist/Song.flac").map((job) => job.id),
          tracker.getDoneByFinalPath("/music/Other.flac").map((job) => job.id),
        ],
        [[id], [], [accented], [withNul], [id], []],
      );
      assert.deepEqual(
        [...tracker.getJobs([id, "missing"])].map(([key, job]) => [key, job.status]),
        [[id, "done"]],
      );
      assert.equal(tracker.getStats().done, 3);
      assert.equal(tracker.getStatsByPlaylistType(["playlist"]).playlist?.done, 3);
      assert.deepEqual(
        tracker
          .getByPlaylistType("playlist")
          .map((job) => job.id)
          .sort(),
        [id, accented, withNul].sort(),
      );
    } finally {
      process.env.NODE_ENV = previousEnv;
    }
  } finally {
    flowConnection.close();
  }
});

test("a web-side tracker keeps an active flow download on import and loads jobs before writing", () => {
  const tracker = new DownloadTracker();
  const id = createTrackedJob(tracker, { artistName: "Artist", trackName: "Song" }, "playlist");
  assert.ok(id != null);
  tracker.setDownloading(id);
  const previousEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    const webTracker = new DownloadTracker();
    assert.equal(webTracker.getJob(id)?.status, "downloading");
    webTracker.setFailed(id, "Stopped");
    assert.equal(webTracker.getJob(id)?.status, "failed");
  } finally {
    process.env.NODE_ENV = previousEnv;
  }
});

test("a web-side tracker asks the download process to start once for a batch of queued tracks, and not for a saved one", async () => {
  const { configureDownloadOwnerClient } =
    await import("../../backend/services/downloadJobs/downloadOwnerClient.ts");
  const requests: string[] = [];
  configureDownloadOwnerClient({
    request: async (method) => {
      requests.push(method);
    },
    getStatus: () => null,
  });
  const previousEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    const webTracker = new DownloadTracker();
    webTracker.addJob({ artistName: "Artist", trackName: "Saved" }, "playlist", { saved: true });
    await Promise.resolve();
    assert.deepEqual(requests, []);
    webTracker.addJobs(
      [
        { artistName: "Artist", trackName: "First" },
        { artistName: "Artist", trackName: "Second" },
      ],
      "playlist",
    );
    await Promise.resolve();
    assert.deepEqual(requests, ["startIfPending"]);
  } finally {
    process.env.NODE_ENV = previousEnv;
    configureDownloadOwnerClient({ request: null, getStatus: () => null });
  }
});

test("a web-side tracker preserves pending upgrades and reads the same pending queue", () => {
  const tracker = new DownloadTracker();
  const sourceId = createTrackedJob(
    tracker,
    { artistName: "Artist", trackName: "Song" },
    "playlist",
  );
  assert.ok(sourceId != null);
  tracker.setDone(sourceId, "/library/Song.mp3", "Album");
  tracker.updateQuality(sourceId, { tier: "mp3-128", format: "mp3" });
  const upgradeId = tracker.addUpgradeJob(trackedJob(tracker, sourceId));
  assert.ok(upgradeId);
  const pendingId = createTrackedJob(
    tracker,
    { artistName: "Artist", trackName: "Other" },
    "playlist",
  );
  const previousEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    const webTracker = new DownloadTracker();
    assert.equal(webTracker.getJob(upgradeId)?.status, "pending");
    assert.equal(tracker.getJob(upgradeId)?.status, "pending");
    assert.deepEqual(
      webTracker.peekPending(10).map((job) => job.id),
      [upgradeId, pendingId],
    );
  } finally {
    process.env.NODE_ENV = previousEnv;
  }
});

test("an upgrade waits in the worker's queue, also after the tracker reloads committed jobs", () => {
  const tracker = new DownloadTracker();
  const sourceId = createTrackedJob(
    tracker,
    { artistName: "Artist", trackName: "Song" },
    "library",
  );
  assert.ok(sourceId != null);
  tracker.setDone(sourceId, "/library/Song.mp3", "Album");
  const upgradeId = tracker.addUpgradeJob(trackedJob(tracker, sourceId));
  assert.deepEqual(
    tracker.peekPending().map((job) => job.id),
    [upgradeId],
  );

  tracker.reconcileCommittedJobs();

  assert.deepEqual(
    tracker.peekPending().map((job) => job.id),
    [upgradeId],
  );
});

test("worker does not select a job that is already active", () => {
  const tracker = trackerModule.downloadTracker;
  const worker = new DownloadWorker(isolatedState.baseDir);
  const jobId = createTrackedJob(
    tracker,
    { artistName: "Artist", trackName: "Library Song" },
    "library",
  );
  assert.ok(jobId != null);

  assert.equal(worker._getNextReadyPendingJob()?.id, jobId);
  worker.activeJobs.set(jobId, { playlistType: "library", promise: Promise.resolve() });
  assert.equal(worker._getNextReadyPendingJob(), null);
});

test("a started worker keeps its process busy only while downloads are pending", async () => {
  const worker = new DownloadWorker(isolatedState.baseDir);
  await worker.start();
  await worker.reuseRepairInFlight;
  try {
    assert.equal(worker.hasWork(), false);
    createTrackedJob(
      trackerModule.downloadTracker,
      { artistName: "Artist", trackName: "Pending Song" },
      "library",
    );
    assert.equal(worker.hasWork(), true);
  } finally {
    worker.stop();
  }
});

test("a restarted download process starts the worker when an album grab hands tracks back", async (t) => {
  const previousGroup = process.env.AURRAL_BACKGROUND_WORKER_GROUP;
  process.env.AURRAL_BACKGROUND_WORKER_GROUP = "worker";
  t.onTestFinished(() => {
    if (previousGroup === undefined) delete process.env.AURRAL_BACKGROUND_WORKER_GROUP;
    else process.env.AURRAL_BACKGROUND_WORKER_GROUP = previousGroup;
  });
  const worker = localDownloadWorker(workerModule.downloadWorker);
  worker.stop();
  const start = vi.mocked(worker.start);
  start.mockClear();
  const tracker = new DownloadTracker();
  const jobId = createTrackedJob(
    tracker,
    { artistName: "The Band", trackName: "Song" },
    "library",
    { saved: true },
  );

  tracker.setDownloading(jobId);
  tracker.releaseFromAlbumGrab(jobId, "Album file failed verification: missing-tracks");
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(start.mock.calls.length, 1);
});

test("stopping the worker returns its downloads to the queue and leaves it stopped", async () => {
  const tracker = trackerModule.downloadTracker;
  const worker = localDownloadWorker(workerModule.downloadWorker);
  vi.mocked(worker.start).mockRestore();
  startWorkerForQueuedWork(tracker, workerModule.startWorkerIfPending);
  await worker.start();
  await worker.reuseRepairInFlight;
  const jobId = createTrackedJob(tracker, { artistName: "Artist", trackName: "Song" }, "library");
  const waitingId = createTrackedJob(
    tracker,
    { artistName: "Artist", trackName: "Waiting" },
    "library",
  );
  const cancelledId = createTrackedJob(
    tracker,
    { artistName: "Artist", trackName: "Cancelled" },
    "library",
  );
  tracker.setDownloading(jobId);
  await Promise.resolve();

  worker.stop();
  tracker.setCancelled(cancelledId);
  await Promise.resolve();

  assert.equal(trackedJob(tracker, jobId).status, "pending");
  assert.equal(trackedJob(tracker, waitingId).status, "pending");
  assert.equal(worker.running, false);
});

test("a track queued while its playlist is being edited starts the worker, waits, and downloads when the edit ends", async () => {
  const tracker = trackerModule.downloadTracker;
  const worker = localDownloadWorker(workerModule.downloadWorker);
  vi.mocked(worker.start).mockRestore();
  vi.spyOn(worker, "scheduleReuseLinkRepair").mockImplementation(() => {});
  const dispatched = vi.spyOn(worker, "processJob").mockImplementation(async () => {});
  startWorkerForQueuedWork(tracker, workerModule.startWorkerIfPending);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    worker.blockPlaylist("library");
    const jobId = createTrackedJob(tracker, { artistName: "Artist", trackName: "Song" }, "library");
    await Promise.resolve();
    assert.equal(worker.running, true);
    assert.equal(trackedJob(tracker, jobId).error, "Playlist mutation in progress");
    assert.equal(dispatched.mock.calls.length, 0);

    worker.unblockPlaylist("library");
    await vi.advanceTimersByTimeAsync(750);
    assert.deepEqual(
      dispatched.mock.calls.map((call) => call[0].id),
      [jobId],
    );
  } finally {
    worker.stop();
    vi.useRealTimers();
  }
});

test("a worker starts no more searches than its concurrency allows", async () => {
  const worker = new DownloadWorker(isolatedState.baseDir);
  await worker.updateWorkerSettings({ concurrency: 1 });
  const dispatched = vi.spyOn(worker, "processJob").mockImplementation(async () => {});
  vi.spyOn(worker, "scheduleReuseLinkRepair").mockImplementation(() => {});
  db.prepare("DELETE FROM jobs WHERE queue = 'download-pipeline'").run();
  insertJob(db, "download-pipeline", {
    phase: "search",
    source: "slskd",
    jobId: "already-searching",
  });
  const jobId = createTrackedJob(
    trackerModule.downloadTracker,
    { artistName: "Artist", trackName: "Waiting Song" },
    "library",
  );
  await worker.start();
  try {
    assert.equal(dispatched.mock.calls.length, 0);
    await worker.updateWorkerSettings({ concurrency: 2 });
    worker.processLoop?.();
    assert.deepEqual(
      dispatched.mock.calls.map((call) => call[0].id),
      [jobId],
    );
  } finally {
    worker.stop();
  }
});

test("persists enriched album context for slskd matching", () => {
  const tracker = new DownloadTracker();
  const jobId = createTrackedJob(
    tracker,
    {
      artistName: "Artist",
      trackName: "Song",
      albumName: "Album",
    },
    "discover",
  );
  assert.ok(jobId != null);

  tracker.updateMetadata(jobId, {
    artistName: "Other Artist",
    trackName: "Other Song",
    trackNumber: 3,
    albumTrackCount: 10,
    albumTrackTitles: ["Intro", "Other Song", "Song"],
    releaseMbid: "exact-release",
  });

  const reloaded = new DownloadTracker();
  const job = reloaded.getJob(jobId);
  assert.ok(job != null);

  for (const { artistName, trackName } of [tracker.getJob(jobId)!, job]) {
    assert.deepEqual([artistName, trackName], ["Artist", "Song"]);
  }
  assert.equal(job.trackNumber, 3);
  assert.equal(job.albumTrackCount, 10);
  assert.deepEqual(job.albumTrackTitles, ["Intro", "Other Song", "Song"]);
  assert.equal(job.releaseMbid, "exact-release");
  const created = reloaded.getJob(
    createTrackedJob(
      reloaded,
      { artistName: "Artist", trackName: "Song", releaseMbid: "pinned-release" },
      "library",
    ),
  );
  assert.ok(created != null);
  assert.equal(new DownloadTracker().getJob(created.id)!.releaseMbid, "pinned-release");
});

test("a queued search carries the job's pinned release ID, and a changed album drops it", () => {
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      ...settings.integrations,
      slskd: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
  const queued: import("../../backend/services/downloadPipeline.ts").PipelinePayload[] = [];
  const tracker = new DownloadTracker({ enqueuePipeline: (payload) => queued.push(payload) });
  const jobId = createTrackedJob(
    tracker,
    { artistName: "Artist", trackName: "Song", albumMbid: "group", releaseMbid: "exact-release" },
    "static",
  );
  assert.ok(jobId != null);

  assert.equal(tracker.enqueueDownloadPipeline(jobId, { release: null }), true);
  assert.equal(requireFixture(queued[0]).track!.releaseMbid, "exact-release");

  tracker.setPending(jobId);
  tracker.clearSlskdDispatched(jobId);
  tracker.updateMetadata(jobId, { albumMbid: "other-group", releaseMbid: null });
  const restarted = new DownloadTracker({ enqueuePipeline: (payload) => queued.push(payload) });
  assert.equal(restarted.enqueueDownloadPipeline(jobId, { release: null }), true);
  assert.equal(requireFixture(queued[1]).track!.releaseMbid, null);
});

test("returns complete playlist job lists unless a caller explicitly limits them", () => {
  const tracker = new DownloadTracker();
  const tracks = Array.from({ length: 650 }, (_, index) => ({
    artistName: `Artist ${index}`,
    trackName: `Song ${index}`,
  }));

  tracker.addJobs(tracks, "large-static-playlist");

  assert.equal(tracker.getByPlaylistType("large-static-playlist").length, 650);
  assert.equal(tracker.getByPlaylistType("large-static-playlist", 500).length, 500);
});

test("keeps valid pending upgrade jobs on restart, drops orphaned ones, and updates every shared file reference", () => {
  const tracker = new DownloadTracker();
  const firstId = createTrackedJob(
    tracker,
    { artistName: "Artist", trackName: "Song", albumName: "Album" },
    "flow-one",
  );
  const secondId = createTrackedJob(
    tracker,
    { artistName: "Artist", trackName: "Song", albumName: "Album" },
    "static-two",
  );
  for (const id of [firstId, secondId]) {
    tracker.updateDownloadMetadata(id, { downloadSource: "ytdlp", downloadClient: "yt-dlp" });
    tracker.setDone(id, "/library/Song.mp3", "Album");
    tracker.updateQuality(id, { tier: "mp3-128", format: "mp3", bitrateKbps: 128 });
  }

  const upgradeId = tracker.addUpgradeJob(trackedJob(tracker, firstId));
  assert.ok(upgradeId);
  assert.equal(tracker.addUpgradeJob(trackedJob(tracker, secondId)), null);

  const reloaded = new DownloadTracker();
  assert.equal(reloaded.getJob(upgradeId)?.status, "pending");
  assert.equal(reloaded.addUpgradeJob(trackedJob(reloaded, secondId)), null);

  const orphanSourceId = createTrackedJob(
    reloaded,
    { artistName: "Artist", trackName: "Orphan", albumName: "Album" },
    "library",
  );
  reloaded.setDone(orphanSourceId, "/library/Orphan.mp3", "Album");
  const orphanUpgradeId = requireFixture(
    reloaded.addUpgradeJob(trackedJob(reloaded, orphanSourceId)),
  );
  reloaded.removeJob(orphanSourceId);
  const afterOrphanReload = new DownloadTracker();
  assert.equal(afterOrphanReload.getJob(orphanUpgradeId), null);
  assert.equal(afterOrphanReload.getJob(upgradeId)?.status, "pending");

  const changed = afterOrphanReload.replaceFinalPath(
    "/library/Song.mp3",
    "/library/Song.flac",
    { tier: "flac-standard", format: "flac", sampleRate: 44100, bitDepth: 16 },
    upgradeId,
  );
  assert.equal(changed.length, 2);
  assert.equal(afterOrphanReload.getJob(firstId)?.finalPath, "/library/Song.flac");
  assert.equal(afterOrphanReload.getJob(firstId)?.downloadSource, "ytdlp");
  assert.equal(afterOrphanReload.getJob(secondId)?.qualityTier, "flac-standard");
});

test("a stored job reads as failed when it is done without a file or has an unknown status", () => {
  const tracker = new DownloadTracker();
  const [doneId, pathlessId, unknownId] = ["Kept", "Pathless", "Unknown"].map((trackName) =>
    createTrackedJob(tracker, { artistName: "Artist", trackName }, "static-one"),
  );
  assert.ok(doneId && pathlessId && unknownId);
  tracker.setDone(doneId, "/library/Kept.mp3");
  const setStored = db.prepare<[string, string | null, string]>(
    "UPDATE download_jobs SET status = ?, final_path = ? WHERE id = ?",
  );
  setStored.run("done", null, pathlessId);
  setStored.run("finished", null, unknownId);

  const reloaded = new DownloadTracker();
  assert.equal(reloaded.getJob(doneId)?.status, "done");
  assert.equal(reloaded.getJob(pathlessId)?.status, "failed");
  assert.equal(reloaded.getJob(unknownId)?.status, "failed");
  assert.equal(reloaded.getStats().failed, 2);
});

test("finalizes an upgrade when optional quality metadata is absent, giving the job the upgrade's download details and leaving its Activity alone", async () => {
  const { recordAlbumGrabQueued } = await import("../../backend/services/albumGrabActivity.ts");
  const tracker = trackerModule.downloadTracker;
  const library = path.join(isolatedState.baseDir, "weekly-flow", "aurral-weekly-flow");
  await mkdir(library, { recursive: true });
  const cases = [
    {
      name: "another source",
      original: {
        downloadSource: "ytdlp",
        downloadClient: "yt-dlp",
        releaseTitle: "Song (Official Audio)",
      },
      upgrade: {
        downloadSource: "slskd",
        downloadClient: "slskd",
        remoteUsername: "new-peer",
        remoteFilename: "Song.flac",
      },
    },
    {
      name: "the same source",
      original: {
        downloadSource: "usenet",
        downloadClient: "SABnzbd",
        downloadClientId: "7",
        releaseGuid: "old-guid",
        releaseTitle: "Song MP3",
        indexerName: "Indexer",
      },
      upgrade: {
        downloadSource: "usenet",
        downloadClient: "SABnzbd",
        downloadClientId: "9",
        releaseGuid: "new-guid",
        releaseTitle: "Song FLAC",
        indexerName: "Indexer",
      },
    },
  ];
  for (const [index, { name, original, upgrade }] of cases.entries()) {
    const oldPath = path.join(library, `old-${index}.mp3`);
    const finalPath = path.join(library, `new-${index}.m4a`);
    await writeFile(oldPath, "old");
    await writeFile(finalPath, "new");
    const [sourceId, otherId] = ["Song", "Other"].map((trackName) =>
      createTrackedJob(
        tracker,
        {
          artistName: "Artist",
          trackName,
          albumMbid: `album-${index}`,
          requestGroupId: `request-${index}`,
        },
        "library",
      ),
    );
    assert.ok(sourceId != null && otherId != null);
    recordAlbumGrabQueued(
      { albumGrab: true, jobId: sourceId, albumGroupJobIds: [sourceId, otherId] },
      [trackedJob(tracker, sourceId), trackedJob(tracker, otherId)],
    );
    tracker.updateDownloadMetadata(sourceId, original);
    tracker.setDone(sourceId, oldPath, "Album");
    const activityIds = [`aurral-track_download-${sourceId}`, `aurral-album_grab-${sourceId}`];
    const previousCreatedAt = Date.now() - 60_000;
    for (const id of activityIds) {
      db.prepare("UPDATE aurral_history SET created_at = ? WHERE id = ?").run(
        previousCreatedAt,
        id,
      );
    }
    const activity = activityIds.map((id) => dbOps.getAurralHistoryById(id));
    assert.ok(activity.every(Boolean), name);
    tracker.updateQuality(sourceId, { tier: "mp3-128", format: "mp3" });
    tracker.markQualityUpgradeChecked(sourceId);
    assert.deepEqual(
      activityIds.map((id) => dbOps.getAurralHistoryById(id)),
      activity,
      name,
    );
    const upgradeId = tracker.addUpgradeJob(trackedJob(tracker, sourceId));
    assert.ok(upgradeId != null);
    tracker.updateDownloadMetadata(upgradeId, upgrade);

    await assert.doesNotReject(
      finalizeQualityUpgradeSuccess(trackedJob(tracker, upgradeId), finalPath, undefined),
    );
    assert.equal(tracker.getJob(upgradeId), null, name);
    assert.equal(tracker.getJob(sourceId)?.finalPath, finalPath, name);
    const reloaded = trackedJob(new DownloadTracker(), sourceId);
    assert.deepEqual(
      {
        downloadSource: reloaded.downloadSource,
        downloadClient: reloaded.downloadClient,
        downloadClientId: reloaded.downloadClientId,
        releaseGuid: reloaded.releaseGuid,
        releaseTitle: reloaded.releaseTitle,
        indexerName: reloaded.indexerName,
        remoteUsername: reloaded.remoteUsername,
        remoteFilename: reloaded.remoteFilename,
      },
      {
        downloadSource: upgrade.downloadSource,
        downloadClient: upgrade.downloadClient,
        downloadClientId: null,
        releaseGuid: upgrade.releaseGuid ?? null,
        releaseTitle: upgrade.releaseTitle ?? null,
        indexerName: upgrade.indexerName ?? null,
        remoteUsername: upgrade.remoteUsername ?? null,
        remoteFilename: upgrade.remoteFilename ?? null,
      },
      name,
    );
    assert.deepEqual(
      activityIds.map((id) => dbOps.getAurralHistoryById(id)),
      activity,
      name,
    );
  }
});

test("a quality refresh classifies a shared file after its first track is removed", async () => {
  const tracker = trackerModule.downloadTracker;
  const sharedPath = path.join(isolatedState.baseDir, "shared.flac");
  const addDone = (trackName: string, playlistId: string, filePath: string) => {
    const jobId = createTrackedJob(tracker, { artistName: "Artist", trackName }, playlistId);
    assert.ok(jobId != null);
    tracker.setDone(jobId, filePath, "Album");
    return jobId;
  };
  addDone("Other", "library", path.join(isolatedState.baseDir, "other.flac"));
  const removedId = addDone("Song", "library", sharedPath);
  const keptId = addDone("Song", "discover", sharedPath);

  const refresh = qualityProfileService.reclassifyQualityJobs();
  tracker.removeJob(removedId);
  await refresh;

  assert.ok(tracker.getJob(keptId)?.qualityCheckedAt);
});

test("classifies a file outside the Library folder without making it eligible for upgrades, also when its read-only folder is the Library folder", async () => {
  const tracker = trackerModule.downloadTracker;
  const sharedPath = path.join(isolatedState.baseDir, "shared", "Song.mp3");
  await mkdir(path.dirname(sharedPath), { recursive: true });
  execFileSync("ffmpeg", [
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "anullsrc",
    "-t",
    "0.1",
    "-b:a",
    "128k",
    sharedPath,
  ]);
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    downloadFolderPath: path.join(isolatedState.baseDir, "managed"),
  });
  const jobId = createTrackedJob(tracker, { artistName: "Artist", trackName: "Song" }, "discover");
  assert.ok(jobId != null);
  tracker.setDone(jobId, sharedPath, "Album", "/music/Artist/Album/Song.mp3");

  const result = await qualityProfileService.reclassifyQualityJobs();
  const job = tracker.getJob(jobId);
  assert.ok(job != null);
  const { decorateJobQuality } = await import("../../backend/services/qualityProfile.ts");
  const decorated = decorateJobQuality(job);

  assert.equal(result.classified, 1);
  assert.equal(job.qualityTier, "mp3-128");
  assert.ok("qualityLabel" in decorated && "qualityState" in decorated);
  assert.equal(decorated.qualityLabel, "MP3 128");
  assert.equal(decorated.qualityState, "external");
  assert.equal(await qualityProfileService.queueQualityUpgrade(job), "ineligible");

  const sharedFolder = path.dirname(sharedPath);
  dbOps.updateSettings({ ...dbOps.getSettings(), downloadFolderPath: sharedFolder });
  assert.equal(decorateJobQuality(job).qualityOwned, true);
  dbOps.setJSONSetting("readOnlyFolders", [sharedFolder]);
  const shared = decorateJobQuality(job);
  assert.equal(shared.qualityOwned, false);
  assert.equal(shared.qualityState, "external");
  assert.equal(await qualityProfileService.queueQualityUpgrade(job), "ineligible");
});

test("clearing a playlist removes all of its jobs or none of them", () => {
  const tracker = new DownloadTracker();
  for (const trackName of ["First", "Second"]) {
    assert.ok(tracker.addJob({ artistName: "Artist", trackName }, "atomic-clear") != null);
  }
  db.exec(
    `CREATE TEMP TRIGGER fail_clear BEFORE DELETE ON download_jobs WHEN OLD.track_name = 'Second' BEGIN SELECT RAISE(ABORT, 'disk gone'); END`,
  );
  try {
    assert.throws(() => tracker.clearByPlaylistId("atomic-clear"), /disk gone/);
  } finally {
    db.exec("DROP TRIGGER fail_clear");
  }

  assert.equal(
    db
      .prepare<[string], { count: number }>(
        `SELECT COUNT(*) AS count FROM download_jobs WHERE owner_type = ?`,
      )
      .get("atomic-clear")?.count,
    2,
  );
});

test("file reuse finds matching jobs across status changes, reloads, and removals", () => {
  const tracker = new DownloadTracker();
  const track = { artistName: "Artist", trackName: "Écoute" };
  const libraryId = createTrackedJob(tracker, track, "library");
  const flowId = createTrackedJob(tracker, track, "discover");
  assert.ok(libraryId != null && flowId != null);

  assert.deepEqual(
    tracker.getActiveReuseJobsByTrackName("  ÉCOUTE ").map((job) => job.id),
    [flowId],
  );
  tracker.setDownloading(flowId);
  tracker.reconcileCommittedJobs();
  assert.deepEqual(
    tracker.getActiveReuseJobsByTrackName(track.trackName).map((job) => job.id),
    [flowId],
  );

  tracker.setDone(flowId, "/library/ecoute.flac", "Album");
  assert.deepEqual(tracker.getActiveReuseJobsByTrackName(track.trackName), []);
  assert.deepEqual(
    tracker.getDoneByTrackName(track.trackName).map((job) => job.id),
    [flowId],
  );

  tracker.removeJob(flowId);
  assert.deepEqual(tracker.getDoneByTrackName(track.trackName), []);
});

test("album jobs are read by album MBID in any spelling through its indexes", () => {
  const tracker = new DownloadTracker();
  const releaseGroup = "a1111111-1111-4111-8111-111111111111";
  const release = "b2222222-2222-4222-8222-222222222222";
  const job = (trackName: string, albumMbid?: string) =>
    createTrackedJob(tracker, { artistName: "Artist", trackName, albumMbid }, "library");
  const first = job("One", releaseGroup);
  const second = job("Two", release.toUpperCase());
  const padded = job("Three", releaseGroup);
  job("Other", "c3333333-3333-4333-8333-333333333333");
  job("No album");
  db.prepare("UPDATE download_jobs SET album_mbid = ? WHERE id = ?").run(
    ` ${releaseGroup.toUpperCase()}\t`,
    padded,
  );

  assert.deepEqual(
    tracker
      .getByAlbumMbids([` ${releaseGroup.toUpperCase()}`, release])
      .map(({ id }) => id)
      .toSorted(),
    [first, second, padded].toSorted(),
  );
  assert.deepEqual(tracker.getByAlbumMbids([""]), []);

  const sources: string[] = [];
  const prototype = Reflect.getPrototypeOf(db.prepare("SELECT 1"));
  assert.ok(prototype);
  const all: unknown = Reflect.get(prototype, "all");
  assert.ok(typeof all === "function");
  Reflect.set(prototype, "all", function (this: { source: string }, ...args: unknown[]): unknown {
    sources.push(this.source);
    const result: unknown = Reflect.apply(all, this, args);
    return result;
  });
  try {
    tracker.getByAlbumMbids([releaseGroup]);
  } finally {
    Reflect.set(prototype, "all", all);
  }
  const [source] = sources;
  assert.ok(source);
  const plan = db
    .prepare<[string], { detail: string }>(`EXPLAIN QUERY PLAN ${source}`)
    .all(JSON.stringify([releaseGroup]))
    .map(({ detail }) => detail);
  assert.deepEqual(
    plan.filter((detail) => /^SCAN download_jobs$/.test(detail)),
    [],
  );
  assert.ok(plan.some((detail) => detail.includes("idx_download_jobs_album_key")));
  assert.ok(plan.some((detail) => detail.includes("idx_download_jobs_unicode_album_mbid")));
});

test("lookups return only the jobs a caller names, oldest first", () => {
  const tracker = new DownloadTracker();
  const folder = path.resolve("/music/_flows/flow1");
  const addJob = (trackName: string, playlistType: string) => {
    const id = createTrackedJob(tracker, { artistName: "Band", trackName }, playlistType);
    assert.ok(id != null);
    return id;
  };
  const addDone = (trackName: string, playlistType: string, filePath: string) => {
    const id = addJob(trackName, playlistType);
    tracker.setDone(id, filePath, "Album");
    return id;
  };
  const shared = path.join(folder, "Band", "Shared.flac");
  const flowShared = addDone("Shared", "flow1", shared);
  const before = addDone("Before", "flow1", path.resolve("/music/_flows/flow0/Before.flac"));
  const inside = addDone("Inside", "library", path.join(folder, "\u{10FFFF}.flac"));
  const sibling = addDone("Sibling", "flow1", path.resolve("/music/_flows/flow10/Sibling.flac"));
  const dashed = addDone("Dashed", "flow1", path.resolve("/music/_flows/flow1-old/Dashed.flac"));
  const libraryShared = addDone("Shared", "library", shared);
  const failed = addJob("Failed", "flow1");
  db.prepare("UPDATE download_jobs SET status = 'failed', final_path = ? WHERE id = ?").run(
    shared,
    failed,
  );
  const upgrade = tracker.addUpgradeJob(tracker.getJob(flowShared));
  assert.ok(upgrade != null);
  const waiting = addJob("Waiting", "library");
  const fileless = addDone("Fileless", "library", shared);
  db.prepare("UPDATE download_jobs SET final_path = NULL WHERE id = ?").run(fileless);
  db.prepare("UPDATE download_jobs SET created_at = rowid").run();
  const ids = (jobs: { id: string }[]) => jobs.map((job) => job.id);

  assert.deepEqual(ids(tracker.getDoneInFolder(folder)), [flowShared, inside, libraryShared]);
  assert.deepEqual(ids(tracker.getDoneByFinalPaths([shared, "/music/missing.flac"])), [
    flowShared,
    libraryShared,
  ]);
  assert.deepEqual(ids(tracker.getUpgradesForFiles([shared])), [upgrade]);
  assert.deepEqual(ids(tracker.getWithUpgrades([flowShared, sibling])), [
    flowShared,
    sibling,
    upgrade,
  ]);
  const done = [flowShared, before, inside, sibling, dashed, libraryShared];
  assert.deepEqual(tracker.getDoneIds(), [...done].sort());
  assert.deepEqual(ids(tracker.getDoneSummaries()), done);
  assert.deepEqual(ids(tracker.getPlaylistSummaries("library", ["done", "pending"])).slice(0, 3), [
    inside,
    libraryShared,
    waiting,
  ]);
  assert.deepEqual(ids(tracker.getByStatus("failed", "pending")).slice(0, 2), [failed, upgrade]);
});

test("Search all can retry a batch rolled back by SQLite", async () => {
  const tracker = trackerModule.downloadTracker;
  const worker = workerModule.downloadWorker;
  const [first, last] = tracker.addJobs(
    [
      { artistName: "Artist", trackName: "First" },
      { artistName: "Artist", trackName: "Last" },
    ],
    "library",
    { saved: true },
  );
  assert.ok(first && last);
  tracker.setFailed(first, "No match");
  tracker.setFailed(last, "No match");
  db.exec(`
    CREATE TEMP TRIGGER abort_research_batch BEFORE UPDATE ON download_jobs
    WHEN NEW.track_name = 'Last' AND NEW.status = 'pending'
    BEGIN SELECT RAISE(ABORT, 'Could not queue a track'); END
  `);
  try {
    await assert.rejects(worker.researchMissingTracks(["library"]), /Could not queue a track/);
    assert.equal(tracker.getJob(first)?.status, "failed");
    assert.equal(tracker.getJob(last)?.status, "failed");
  } finally {
    db.exec("DROP TRIGGER abort_research_batch");
  }

  assert.equal(await worker.researchMissingTracks(["library"]), 2);
  assert.deepEqual(new Set(tracker.peekPending().map((job) => job.id)), new Set([first, last]));
});

test("an upgrade for a file blocks another upgrade from a job that shares the file under another name", () => {
  const tracker = new DownloadTracker();
  const original = createTrackedJob(
    tracker,
    { artistName: "Artist", trackName: "Song" },
    "library",
  );
  const imported = createTrackedJob(
    tracker,
    { artistName: "Artist", trackName: "Song (Remastered)" },
    "library",
  );
  assert.ok(original != null && imported != null);
  tracker.setDone(original, "/library/disc/../song.flac", "Album");
  tracker.setDone(imported, "/library/song.flac", "Album");

  const upgrade = tracker.addUpgradeJob(tracker.getJob(original));
  assert.equal(tracker.findActiveUpgradeJob(tracker.getJob(imported))?.id, upgrade);
  tracker.reconcileCommittedJobs();
  assert.equal(tracker.findActiveUpgradeJob(tracker.getJob(imported))?.id, upgrade);
  assert.equal(tracker.clearCompleted(), 0);
  assert.ok(tracker.getJob(original));
  assert.ok(tracker.getJob(imported));
});

test("newly added pending jobs queue behind a deferred job across connections", () => {
  const tracker = new DownloadTracker();
  const first = createTrackedJob(tracker, { artistName: "Artist", trackName: "First" }, "library");
  const second = createTrackedJob(
    tracker,
    { artistName: "Artist", trackName: "Second" },
    "library",
  );
  assert.ok(first && second);

  assert.equal(tracker.deferPendingToBack(first, "Waiting"), true);
  const third = createTrackedJob(tracker, { artistName: "Artist", trackName: "Third" }, "library");
  assert.ok(third);

  const otherDb = new Database(db.name);
  try {
    const fourth = "cross-conn-job";
    const sameTime = tracker.getJob(first)!.createdAt;
    otherDb
      .prepare(
        `INSERT INTO download_jobs (
          id, artist_name, track_name, owner_id, owner_type, status, created_at, queue_rank, retry_cycle
        ) VALUES (
          ?, 'Artist', 'Fourth', 'library', 'library', 'pending', ?,
          COALESCE((SELECT MAX(queue_rank) FROM download_jobs WHERE status = 'pending' AND manual_replacement_search = 0), 0) + 1,
          0
        )`,
      )
      .run(fourth, sameTime);

    assert.deepEqual(
      tracker.peekPending(10).map((job) => job.id),
      [second, first, third, fourth],
    );
  } finally {
    otherDb.close();
  }
});

const { cancelDownloadJob } =
  await import("../../backend/services/downloadJobs/downloadCancellation.ts");

test("library downloads announce when a job joins or leaves the active set", async () => {
  const tracker = new DownloadTracker({ enqueuePipeline });
  const settled = stream.settled;
  const track = { artistName: "Artist", trackName: "Song", trackMbid: "t1", albumMbid: "a1" };
  const grouped = { ...track, artistMbid: "r1", requestGroupId: "g1" };

  const added = createTrackedJob(tracker, grouped, "library");
  assert.deepEqual(await settled(), [{ started: [added], finished: [] }]);

  assert.equal(tracker.setDownloading(added), true);
  assert.deepEqual(await settled(), []);
  assert.equal(tracker.setPending(added, "retry"), true);
  assert.deepEqual(await settled(), []);

  assert.equal(tracker.setDone(added, "/music/a.flac"), true);
  assert.deepEqual(await settled(), [{ started: [], finished: [added] }]);
  assert.equal(tracker.setPending(added), true);
  assert.deepEqual(await settled(), [{ started: [added], finished: [] }]);

  assert.equal(tracker.setFailed(added, "no source"), true);
  assert.deepEqual(await settled(), [{ started: [], finished: [added] }]);
  tracker.setPending(added);
  await settled();
  assert.equal(tracker.setCancelled(added), true);
  assert.deepEqual(await settled(), [{ started: [], finished: [added] }]);
  tracker.setPending(added);
  await settled();
  assert.equal(tracker.setBlocked(added, "held"), true);
  assert.deepEqual(await settled(), [{ started: [], finished: [added] }]);
  tracker.setPending(added);
  await settled();
  assert.equal(tracker.setSaved(added), true);
  assert.deepEqual(await settled(), [{ started: [], finished: [added] }]);
  assert.equal(tracker.setPending(added), true);
  assert.deepEqual(await settled(), [{ started: [added], finished: [] }]);
});

test("a library download announces its album, artist and track identifiers", async () => {
  const tracker = new DownloadTracker({ enqueuePipeline });
  const id = createTrackedJob(
    tracker,
    {
      artistName: "Artist",
      trackName: "Song",
      trackMbid: "t1",
      albumMbid: "a1",
      artistMbid: "r1",
      requestGroupId: "g1",
    },
    "library",
  );
  assert.deepEqual(await stream.changes(), [
    {
      started: [
        {
          id,
          mbid: "t1",
          artistName: "Artist",
          trackName: "Song",
          albumMbid: "a1",
          artistMbid: "r1",
          requestGroupId: "g1",
        },
      ],
      finished: [],
    },
  ]);
});

test("a write that rolls back announces nothing it changed, and one that commits announces once", async () => {
  const tracker = new DownloadTracker({ enqueuePipeline });
  const settled = stream.settled;
  const id = createTrackedJob(tracker, { artistName: "Artist", trackName: "Song" }, "library");
  await settled();

  assert.throws(() =>
    db.transaction(() => {
      tracker.setDone(id, "/music/a.flac");
      throw new Error("rolled back");
    })(),
  );
  assert.equal(trackedJob(tracker, id).status, "pending");
  assert.deepEqual(await settled(), []);

  let neverStored = "";
  assert.throws(() =>
    db.transaction(() => {
      neverStored = createTrackedJob(
        tracker,
        { artistName: "Artist", trackName: "Never stored" },
        "library",
      );
      throw new Error("rolled back");
    })(),
  );
  assert.deepEqual(
    await settled(),
    [{ started: [], finished: [neverStored] }],
    "a job no row holds is announced finished, which clients ignore",
  );

  db.prepare("UPDATE download_jobs SET status = 'pending' WHERE id = ?").run(id);
  db.transaction(() => tracker.setDone(id, "/music/a.flac"))();
  assert.deepEqual(await settled(), [{ started: [], finished: [id] }]);
});

test("a job that is added and finished in one tick announces finished, for a snapshot taken between the two", async () => {
  const tracker = new DownloadTracker({ enqueuePipeline });
  const settled = stream.settled;
  const id = createTrackedJob(tracker, { artistName: "Artist", trackName: "Song" }, "library");
  tracker.setDone(id, "/music/a.flac");
  assert.deepEqual(await settled(), [{ started: [], finished: [id] }]);
});

test("a relayed worker change keeps only the announcements the shared table still holds", async () => {
  const { forwardWorkerBroadcast } = await import("../../backend/services/appRuntime.ts");
  const { getActiveLibraryRefs } =
    await import("../../backend/services/downloadJobs/libraryDownloadEvents.ts");
  type LibraryDownloadRef = ReturnType<typeof getActiveLibraryRefs>[number];
  const tracker = new DownloadTracker({ enqueuePipeline });
  const settled = stream.settled;
  const held = createTrackedJob(tracker, { artistName: "Artist", trackName: "Held" }, "library");
  const done = createTrackedJob(tracker, { artistName: "Artist", trackName: "Done" }, "library");
  const changed = createTrackedJob(
    tracker,
    { artistName: "Artist", trackName: "Moved" },
    "library",
  );
  const announcedAgain = createTrackedJob(
    tracker,
    { artistName: "Artist", trackName: "Again" },
    "library",
  );
  await settled();
  const refs = new Map(getActiveLibraryRefs().map((ref) => [ref.id, ref]));
  tracker.setDone(done, "/music/done.flac");
  await settled();

  const refOf = (id: string) => {
    const ref = refs.get(id);
    assert.ok(ref);
    return ref;
  };
  const relay = (change: { started: LibraryDownloadRef[]; finished: string[] }) =>
    forwardWorkerBroadcast({
      type: "websocket-broadcast",
      channel: "library-downloads",
      data: { type: "library_downloads_changed", ...change },
    });
  await relay({
    started: [refOf(held), refOf(done), { ...refOf(changed), albumMbid: "another-album" }],
    finished: [announcedAgain, "never-announced"],
  });
  assert.deepEqual(await stream.changes(), [
    { started: [refOf(held)], finished: ["never-announced"] },
  ]);

  await relay({ started: [refOf(done)], finished: [announcedAgain] });
  assert.deepEqual(await stream.changes(), [], "nothing left to send");
});

test("a stale job object stored inactive announces the finish another process activated", async () => {
  const tracker = new DownloadTracker({ enqueuePipeline });
  const settled = stream.settled;
  const id = createTrackedJob(tracker, { artistName: "Artist", trackName: "Song" }, "library");
  tracker.setDone(id, "/music/a.flac");
  await settled();
  const stale = trackedJob(tracker, id);

  db.prepare("UPDATE download_jobs SET status = 'pending', completed_at = NULL WHERE id = ?").run(
    id,
  );
  tracker._store({ ...stale, status: "failed" });
  assert.deepEqual(await settled(), [{ started: [], finished: [id] }]);
});

test("a started job that another process finished and a retry announces again", async () => {
  const { LibraryDownloadChanges } =
    await import("../../backend/services/downloadJobs/libraryDownloadEvents.ts");
  const tracker = new DownloadTracker({ enqueuePipeline });
  const web = new LibraryDownloadChanges();
  const settled = stream.settled;
  const id = createTrackedJob(tracker, { artistName: "Artist", trackName: "Song" }, "library");
  assert.deepEqual(await settled(), [{ started: [id], finished: [] }]);

  db.prepare("UPDATE download_jobs SET status = 'failed' WHERE id = ?").run(id);
  web.note(id);
  assert.deepEqual(await settled(), [{ started: [], finished: [id] }]);
  tracker.setPending(id);
  assert.deepEqual(await settled(), [{ started: [id], finished: [] }]);
});

test("a job whose album changes after it started is announced again with the new album", async () => {
  const tracker = new DownloadTracker({ enqueuePipeline });
  const id = createTrackedJob(
    tracker,
    { artistName: "Artist", trackName: "Song", albumMbid: "album-1" },
    "library",
  );
  const albums = async () =>
    (await stream.changes()).map((change) => change.started.map((ref) => ref.albumMbid));
  assert.deepEqual(await albums(), [["album-1"]]);

  tracker.libraryChanges.note(id);
  assert.deepEqual(await albums(), []);
  db.prepare("UPDATE download_jobs SET album_mbid = 'album-2' WHERE id = ?").run(id);
  tracker.libraryChanges.note(id);
  assert.deepEqual(await albums(), [["album-2"]]);
});

test("an update that changes no row announces nothing", async () => {
  const tracker = new DownloadTracker({ enqueuePipeline });
  const settled = stream.settled;
  const id = createTrackedJob(tracker, { artistName: "Artist", trackName: "Song" }, "library");
  tracker.setDone(id, "/music/a.flac");
  await settled();
  const job = trackedJob(tracker, id);
  db.prepare("DELETE FROM download_jobs WHERE id = ?").run(id);

  tracker._store({ ...job, status: "pending" });
  assert.deepEqual(await settled(), []);
});

test("only active library jobs announce deletions", async () => {
  const tracker = new DownloadTracker({ enqueuePipeline });
  const settled = stream.settled;
  const track = (trackName: string) => ({ artistName: "Artist", trackName });
  const [byId, byPlaylist, queued, done, upgraded, other] = [
    createTrackedJob(tracker, track("One"), "library"),
    createTrackedJob(tracker, track("Two"), "library", { playlistId: "list" }),
    createTrackedJob(tracker, track("Three"), "library"),
    createTrackedJob(tracker, track("Four"), "library"),
    createTrackedJob(tracker, track("Five"), "library"),
    createTrackedJob(tracker, track("Six"), "discover"),
  ];
  tracker.setDone(done, "/music/four.flac");
  const upgrade = requireFixture(tracker.addUpgradeJob(trackedJob(tracker, done)));
  await settled();

  tracker.removeJob(byId);
  assert.deepEqual(await settled(), [{ started: [], finished: [byId] }]);
  tracker.clearByPlaylistId("list");
  assert.deepEqual(await settled(), [{ started: [], finished: [byPlaylist] }]);
  tracker.clearPendingByPlaylistType("library");
  assert.deepEqual(await settled(), [{ started: [], finished: [queued, upgraded] }]);
  tracker.setPending(done);
  await settled();
  tracker.removeJob(other);
  tracker.removeJob(upgrade);
  tracker.clearAll();
  assert.deepEqual(await settled(), [{ started: [], finished: [done] }]);
});

test("a cancelled album job that a late result reaches announces nothing", async () => {
  const tracker = new DownloadTracker({ enqueuePipeline });
  const settled = stream.settled;
  const id = createTrackedJob(
    tracker,
    { artistName: "Artist", trackName: "Song", albumMbid: "a1", requestGroupId: "g1" },
    "library",
  );
  await settled();
  cancelDownloadJob(id);

  assert.equal(tracker.setDone(id, "/music/a.flac"), false);
  assert.equal(tracker.setFailed(id, "late"), false);
  assert.equal(tracker.setBlocked(id, "late"), false);
  assert.equal(tracker.setPending(id), false);
  assert.deepEqual(await settled(), []);
});

test("jobs from other owners and upgrades announce nothing", async () => {
  const tracker = new DownloadTracker({ enqueuePipeline });
  const settled = stream.settled;
  const flow = createTrackedJob(tracker, { artistName: "Artist", trackName: "Flow" }, "discover");
  tracker.setDone(flow, "/music/flow.flac");
  const upgrade = requireFixture(tracker.addUpgradeJob(trackedJob(tracker, flow)));
  tracker.setDownloading(upgrade);
  tracker.setDone(upgrade, "/music/flow-upgrade.flac");
  tracker.clearAll();
  assert.deepEqual(await settled(), []);
});

test("a batch of library jobs announces in chunks", async () => {
  const tracker = new DownloadTracker({ enqueuePipeline });
  const settled = stream.settled;
  const ids = tracker.addJobs(
    Array.from({ length: 1201 }, (_, index) => ({
      artistName: "Artist",
      trackName: `Song ${index}`,
    })),
    "library",
  );
  const [first] = ids;
  assert.ok(first);
  tracker.setDone(first, "/music/first.flac");

  const messages = await settled();
  assert.deepEqual(
    messages.map((message) => [message.started.length, message.finished.length]),
    [
      [500, 1],
      [500, 0],
      [200, 0],
    ],
  );
  assert.deepEqual(messages[0]?.finished, [first]);
  assert.equal(new Set(messages.flatMap((message) => message.started)).size, 1200);
  assert.ok(!messages.some((message) => message.started.includes(first)));
});

const subscribeClient = (channels: string[]) => {
  const sent: Record<string, unknown>[] = [];
  const websocket = Object.assign(new EventEmitter(), {
    send: (_client: unknown, message: Record<string, unknown>) => sent.push(message),
  });
  const stop = startLibraryDownloadSnapshots({
    websocket: websocket as unknown as NonNullable<
      Parameters<typeof startLibraryDownloadSnapshots>[0]
    >["websocket"],
  });
  const subscribe = (...subscribed: string[]) => websocket.emit("subscribed", {}, subscribed);
  subscribe(...channels);
  return { sent, subscribe, stop };
};

test("subscribing to library-downloads sends the active Library jobs in chunks that end with a marker", () => {
  const tracker = new DownloadTracker({ enqueuePipeline });
  const ids = tracker.addJobs(
    Array.from({ length: 1001 }, (_, index) => ({
      artistName: "Artist",
      trackName: `Song ${index}`,
    })),
    "library",
  );
  tracker.setDone(requireFixture(ids[0]), "/music/first.flac");
  tracker.addJob({ artistName: "Artist", trackName: "Flow" }, "discover");

  const { sent, subscribe, stop } = subscribeClient(["library-downloads"]);
  assert.deepEqual(
    sent.map((message) => [
      message.type,
      message.channel,
      (message.jobs as unknown[]).length,
      message.first,
      message.complete,
    ]),
    [
      ["library_downloads_snapshot", "library-downloads", 500, true, false],
      ["library_downloads_snapshot", "library-downloads", 500, false, true],
    ],
  );
  const jobs = sent.flatMap((message) => message.jobs as { id: string }[]);
  assert.deepEqual(
    jobs.map((job) => job.id),
    ids.slice(1),
  );
  assert.deepEqual(jobs[0], {
    id: ids[1],
    mbid: null,
    artistName: "Artist",
    trackName: "Song 1",
    albumMbid: null,
    artistMbid: null,
    requestGroupId: null,
  });

  sent.length = 0;
  subscribe("playlists");
  assert.deepEqual(sent, []);
  subscribe("library-downloads");
  assert.equal(sent.length, 2);
  stop();
  subscribe("library-downloads");
  assert.equal(sent.length, 2);
});

test("an empty list still sends one complete snapshot, and a wildcard subscriber gets none", () => {
  const { sent, subscribe, stop } = subscribeClient(["*"]);
  assert.deepEqual(sent, []);
  subscribe("library-downloads");
  assert.deepEqual(
    sent.map(({ type, jobs, first, complete }) => ({ type, jobs, first, complete })),
    [{ type: "library_downloads_snapshot", jobs: [], first: true, complete: true }],
  );
  stop();
});

test("a wildcard subscriber receives no library download changes, and an explicit one does", async () => {
  const wildcard = libraryDownloadStream(websocketService);
  await wildcard.reset();
  wildcard.client.subscriptions.clear();
  wildcard.client.subscriptions.add("*");
  try {
    const tracker = new DownloadTracker({ enqueuePipeline });
    const id = createTrackedJob(tracker, { artistName: "Artist", trackName: "Song" }, "library");
    assert.deepEqual(await stream.settled(), [{ started: [id], finished: [] }]);
    assert.deepEqual(await wildcard.settled(), []);
    websocketService.broadcast("status", { type: "library_scan_completed" });
    assert.deepEqual(
      wildcard.received.map((message) => message.channel),
      ["status"],
    );
  } finally {
    wildcard.stop();
  }
});

test("a snapshot comes first and the changes made after it follow on the same stream", async () => {
  const tracker = new DownloadTracker({ enqueuePipeline });
  const before = createTrackedJob(tracker, { artistName: "Artist", trackName: "A" }, "library");
  await stream.drain();
  stream.client.subscriptions.clear();
  stream.received.length = 0;
  const stop = startLibraryDownloadSnapshots();

  websocketService.handleSubscribe(stream.client, ["library-downloads"]);
  const after = createTrackedJob(tracker, { artistName: "Artist", trackName: "B" }, "library");
  tracker.setDone(before, "/music/a.flac");
  await stream.drain();
  stop();

  const sent = stream.received.filter((message) => message.channel === "library-downloads");
  assert.deepEqual(
    sent.map((message) => message.type),
    ["library_downloads_snapshot", "library_downloads_changed"],
  );
  assert.deepEqual(
    sent
      .flatMap((message) =>
        message.type === "library_downloads_snapshot" ? (message.jobs as { id: string }[]) : [],
      )
      .map((job) => job.id),
    [before],
  );
  assert.deepEqual(
    sent[1] && {
      started: (sent[1].started as { id: string }[]).map((ref) => ref.id),
      finished: sent[1].finished,
    },
    { started: [after], finished: [before] },
  );
});
