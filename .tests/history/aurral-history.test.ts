import { requireFixture } from "../playlists/fixtures.ts";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import type { RequestUser } from "../../backend/middleware/requestUser.ts";

import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [isolatedState, { db }, historyModule, { getAurralHistoryRequests, toHistoryRequestItem }] =
  await setupIsolatedBackend(
    "aurral-history",
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/services/aurralHistoryService.ts"),
    () => import("../../backend/services/aurralHistoryRequests.ts"),
  );

const {
  upsertAurralHistory,
  recordTrackJobBlocked,
  recordTrackJobDownloading,
  recordTrackJobSearching,
  recordTrackJobCompleted,
  recordTrackJobQueued,
} = historyModule;
const { activityGroups, activityItems, activityOverview, activitySnapshot } =
  await import("../../backend/services/activityPanel.ts");
const { downloadTracker } = await import("../../backend/services/downloadJobs/downloadTracker.ts");
const { upsertLibraryArtist, upsertLibraryAlbum, upsertLibraryTrack, linkLibraryAlbumTrack } =
  await import("../../backend/services/libraryMediaStore.ts");
const { insertJob } = await import("../helpers/jobs.ts");
const { flowPlaylistConfig } =
  await import("../../backend/services/playlists/flowPlaylistConfig.ts");
const { dbOps } = await import("../../backend/db/helpers/index.ts");

beforeEach(() => {
  resetDatabase(db);
  db.prepare("DELETE FROM aurral_history").run();
  downloadTracker.clearAll();
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("upsertAurralHistory keeps timestamp for unchanged records", async () => {
  const baseTime = Date.now();
  const jobId = downloadTracker.addJob({ artistName: "Artist", trackName: "Song" }, "playlist-1");
  assert.ok(jobId != null);
  upsertAurralHistory({
    referenceId: jobId,
    kind: "track_download",
    title: "Searching slskd for Song",
    subtitle: "Artist · Playlist",
    status: "processing",
    statusLabel: "Searching",
    metadata: { jobId, trackName: "Song", artistName: "Artist" },
    createdAt: baseTime - 4000,
  });

  upsertAurralHistory({
    referenceId: jobId,
    kind: "track_download",
    title: "Searching slskd for Song",
    subtitle: "Artist · Playlist",
    status: "processing",
    statusLabel: "Searching",
    metadata: { jobId, trackName: "Song", artistName: "Artist" },
    createdAt: baseTime,
  });

  const [entry] = await getAurralHistoryRequests();
  assert.ok(entry);
  assert.equal(new Date(entry.requestedAt).getTime(), baseTime - 4000);
});

test("upsertAurralHistory moves changed records to the top", async () => {
  const baseTime = Date.now();
  const newerJobId = downloadTracker.addJob(
    { artistName: "Artist", trackName: "Newer Song" },
    "playlist-1",
  );
  assert.ok(newerJobId != null);
  upsertAurralHistory({
    referenceId: "job-1",
    kind: "track_download",
    title: "Searching slskd for Older Song",
    subtitle: "Artist · Playlist",
    status: "processing",
    statusLabel: "Searching",
    metadata: { jobId: "job-1", trackName: "Older Song", artistName: "Artist" },
    createdAt: baseTime - 4000,
  });
  upsertAurralHistory({
    referenceId: newerJobId,
    kind: "track_download",
    title: "Searching slskd for Newer Song",
    subtitle: "Artist · Playlist",
    status: "processing",
    statusLabel: "Searching",
    metadata: { jobId: newerJobId, trackName: "Newer Song", artistName: "Artist" },
    createdAt: baseTime - 2000,
  });

  upsertAurralHistory({
    referenceId: "job-1",
    kind: "track_download",
    title: "Failed to download Older Song",
    subtitle: "No suitable slskd search results",
    status: "failed",
    statusLabel: "Failed",
    metadata: { jobId: "job-1", trackName: "Older Song", artistName: "Artist" },
    createdAt: baseTime,
  });

  const entries = await getAurralHistoryRequests();
  assert.equal(entries[0]?.jobId, "job-1");
  assert.equal(entries[0]?.status, "failed");
  assert.equal(new Date(entries[0]?.requestedAt).getTime(), baseTime);
});

test("track download history separates NZBGet from slskd", async () => {
  upsertAurralHistory({
    referenceId: "job-slskd",
    kind: "track_download",
    title: "Searching slskd for Soulseek Song",
    subtitle: "Artist · Playlist",
    status: "processing",
    statusLabel: "Searching",
    metadata: {
      jobId: "job-slskd",
      trackName: "Soulseek Song",
      artistName: "Artist",
      downloadSource: "slskd",
    },
  });
  upsertAurralHistory({
    referenceId: "job-usenet",
    kind: "track_download",
    title: "Searching NZBGet for Usenet Song",
    subtitle: "Artist · Playlist",
    status: "processing",
    statusLabel: "Searching",
    metadata: {
      jobId: "job-usenet",
      trackName: "Usenet Song",
      artistName: "Artist",
      downloadSource: "usenet",
    },
  });

  const entries = await getAurralHistoryRequests();
  const slskdEntry = entries.find((entry) => entry.jobId === "job-slskd");
  const usenetEntry = entries.find((entry) => entry.jobId === "job-usenet");

  assert.equal(slskdEntry?.source, "slskd");
  assert.equal(usenetEntry?.source, "nzbget");
});

test("getAurralHistoryRequests reconciles completed download jobs", async () => {
  const jobId = downloadTracker.addJob(
    {
      artistName: "Artist",
      trackName: "Song",
    },
    "playlist-1",
  );
  assert.ok(jobId != null);
  upsertAurralHistory({
    referenceId: jobId,
    kind: "track_download",
    title: "Downloading Song via slskd",
    subtitle: "Artist · Playlist",
    status: "processing",
    statusLabel: "Downloading",
    metadata: {
      jobId,
      trackName: "Song",
      artistName: "Artist",
      playlistId: "playlist-1",
      downloadSource: "slskd",
    },
    createdAt: Date.now() - 60 * 1000,
  });
  downloadTracker.setDone(jobId, "/tmp/song.flac", "Album");

  const entries = await getAurralHistoryRequests();
  const entry = entries.find((item) => item.jobId === jobId);

  assert.equal(entry?.status, "completed");
  assert.equal(entry?.statusLabel, "Downloaded");
  assert.equal(entry?.inQueue, false);
});

test("activity for deleted jobs leaves the queue as cancelled and is marked removed", async () => {
  const statuses = ["pending", "processing", "failed"] as const;
  const jobIds = statuses.map((status) =>
    downloadTracker.addJob({ artistName: "Artist", trackName: status }, "deleted-playlist"),
  );
  const liveJobId = downloadTracker.addJob({ artistName: "Artist", trackName: "Live" }, "kept");
  assert.ok(liveJobId != null);
  for (const [index, jobId] of [...jobIds, liveJobId].entries()) {
    assert.ok(jobId != null);
    upsertAurralHistory({
      referenceId: jobId,
      kind: "track_download",
      title: "Song",
      subtitle: "Artist · Playlist",
      status: statuses[index] ?? "failed",
      metadata: { jobId, trackName: "Song", artistName: "Artist", playlistId: "deleted-playlist" },
      createdAt: Date.now() - 60 * 1000,
    });
  }
  downloadTracker.setFailed(liveJobId, "No match");
  downloadTracker.clearByPlaylistId("deleted-playlist");

  const entries = await getAurralHistoryRequests();

  for (const [index, jobId] of jobIds.entries()) {
    const entry = entries.find((item) => item.jobId === jobId);
    assert.equal(entry?.status, statuses[index] === "failed" ? "failed" : "cancelled");
    assert.equal(entry?.inQueue, false);
    assert.equal(entry?.jobRemoved, true);
  }
  assert.equal(entries.find((item) => item.jobId === liveJobId)?.jobRemoved, false);
});

test("getAurralHistoryRequests reconciles pending queued jobs as reused when tracker job is done", async () => {
  const jobId = downloadTracker.addJob(
    {
      artistName: "Artist",
      trackName: "Reused Song",
    },
    "playlist-1",
  );
  assert.ok(jobId != null);
  upsertAurralHistory({
    referenceId: jobId,
    kind: "track_download",
    title: "Queueing Reused Song",
    subtitle: "Artist · Playlist",
    status: "pending",
    statusLabel: "Queued",
    metadata: {
      jobId,
      trackName: "Reused Song",
      artistName: "Artist",
      playlistId: "playlist-1",
    },
    createdAt: Date.now() - 60 * 1000,
  });
  downloadTracker.setDone(jobId, "/tmp/reused-song.flac", "Album");

  const entries = await getAurralHistoryRequests();
  const entry = entries.find((item) => item.jobId === jobId);

  assert.equal(entry?.status, "completed");
  assert.equal(entry?.statusLabel, "Reused");
  assert.equal(entry?.inQueue, false);
});

test("queued library track jobs appear in activity immediately", async () => {
  const jobId = downloadTracker.addJob(
    {
      artistName: "Artist",
      trackName: "Queued Song",
      albumName: "Album",
      trackMbid: "track-mbid",
    },
    "library",
  );

  recordTrackJobQueued(downloadTracker.getJob(jobId));

  const entry = (await getAurralHistoryRequests()).find((item) => item.jobId === jobId);
  assert.equal(entry?.status, "pending");
  assert.equal(entry?.statusLabel, "Queued");
  assert.equal(entry?.inQueue, true);
  assert.equal(entry?.trackName, "Queued Song");
  assert.equal(entry?.source, "unknown");
});

test("an album request's queued tracks show as that album before its release attempt starts", async () => {
  const albumMbid = "b2222222-2222-4222-8222-222222222202";
  const queue = (trackName: string, trackNumber: number, extra = {}) =>
    downloadTracker.addJob(
      {
        artistName: "Artist",
        trackName,
        albumName: "Album",
        albumMbid,
        trackNumber,
        requestGroupId: "album-request",
        ...extra,
      },
      "library",
    );
  const second = queue("Two", 2);
  const first = queue("One", 1);
  const alone = queue("Elsewhere", 1, { requestGroupId: "track-request" });

  const entries = await getAurralHistoryRequests();
  const grab = entries.find((item) => item.jobId === first)?.albumGrab;
  assert.equal(grab?.phase, "queued");
  assert.deepEqual(grab?.memberJobIds.toSorted(), [first, second].toSorted());
  assert.equal(entries.find((item) => item.jobId === second)?.albumGrab?.id, grab?.id);
  assert.equal(entries.find((item) => item.jobId === second)?.trackNumber, 2);
  assert.equal(entries.find((item) => item.jobId === alone)?.albumGrab, undefined);
});

test("queued album track jobs open their album, and other library jobs have no link", async () => {
  const albumMbid = "b2222222-2222-4222-8222-222222222201";
  const artist = upsertLibraryArtist({
    identityKey: "mbid:b1111111-1111-4111-8111-111111111111",
    mbid: "b1111111-1111-4111-8111-111111111111",
    name: "Artist",
  });
  const album = upsertLibraryAlbum({
    identityKey: `release-group:${albumMbid}`,
    mbid: albumMbid,
    releaseGroupMbid: albumMbid,
    artistId: artist.id,
    title: "Album",
  });
  const track = upsertLibraryTrack({
    identityKey: "recording:b3333333-3333-4333-8333-333333333301",
    mbid: "b3333333-3333-4333-8333-333333333301",
    title: "One",
    artistName: "Artist",
  });
  linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  const withAlbum = downloadTracker.addJob(
    { artistName: "Artist", trackName: "One", albumName: "Album", albumMbid, trackMbid: "t1" },
    "library",
  );
  const withoutAlbum = downloadTracker.addJob(
    { artistName: "Artist", trackName: "Two", albumName: "Loose", trackMbid: "t2" },
    "library",
  );
  recordTrackJobQueued(downloadTracker.getJob(withAlbum));
  recordTrackJobQueued(downloadTracker.getJob(withoutAlbum));

  const entries = await getAurralHistoryRequests();
  assert.equal(entries.find((item) => item.jobId === withAlbum)?.href, `/album/${albumMbid}`);
  assert.equal(entries.find((item) => item.jobId === withAlbum)?.libraryAlbumId, String(album.id));
  assert.equal(entries.find((item) => item.jobId === withoutAlbum)?.href, null);
  assert.equal(entries.find((item) => item.jobId === withoutAlbum)?.libraryAlbumId, null);

  upsertAurralHistory({
    referenceId: "stored-job",
    kind: "track_download",
    title: "Downloaded One",
    status: "completed",
    href: "/playlists?selected=library",
    metadata: { jobId: "stored-job", playlistId: "library", albumMbid },
  });
  assert.equal(
    (await getAurralHistoryRequests()).find((item) => item.jobId === "stored-job")?.href,
    `/album/${albumMbid}`,
  );

  const { finalizeQualityUpgradeFailure } =
    await import("../../backend/services/qualityUpgradeOutcome.ts");
  await finalizeQualityUpgradeFailure(
    {
      ...requireFixture(downloadTracker.getJob(withAlbum)),
      id: "upgrade-of-one",
      upgradeForJobId: withAlbum,
    },
    "No better file",
  );
  const upgrade = (await getAurralHistoryRequests()).find(
    (item) => item.jobId === "upgrade-of-one",
  );
  assert.equal(upgrade?.href, `/album/${albumMbid}`);
});

test("a quality upgrade stays marked as one from queued to its result", async () => {
  const sourceId = downloadTracker.addJob({ artistName: "Artist", trackName: "Song" }, "library");
  const otherId = downloadTracker.addJob({ artistName: "Artist", trackName: "Other" }, "library");
  const upgradeId = downloadTracker.addJob({ artistName: "Artist", trackName: "Song" }, "library");
  const upgradeJob = {
    ...requireFixture(downloadTracker.getJob(upgradeId)),
    upgradeForJobId: sourceId,
  };
  const upgradeOf = async (jobId: string | null) =>
    (await getAurralHistoryRequests()).find((item) => item.jobId === jobId)?.upgrade;

  recordTrackJobQueued(upgradeJob, null, { fromQuality: "MP3 320" });
  recordTrackJobQueued(downloadTracker.getJob(otherId));
  recordTrackJobDownloading(upgradeJob);
  assert.deepEqual(await upgradeOf(upgradeId), { fromQuality: "MP3 320" });
  assert.equal(await upgradeOf(otherId), null);

  const { finalizeQualityUpgradeFailure } =
    await import("../../backend/services/qualityUpgradeOutcome.ts");
  await finalizeQualityUpgradeFailure(upgradeJob, "No better file");
  assert.deepEqual(await upgradeOf(upgradeId), { fromQuality: "MP3 320" });
});

test("pending tracker jobs without history appear in activity immediately", async () => {
  const jobId = downloadTracker.addJob(
    {
      artistName: "Artist",
      trackName: "Unrecorded Song",
      albumMbid: "c2222222-2222-4222-8222-222222222201",
    },
    "library",
  );

  const entry = (await getAurralHistoryRequests()).find((item) => item.jobId === jobId);
  assert.equal(entry?.status, "pending");
  assert.equal(entry?.statusLabel, "Queued");
  assert.equal(entry?.inQueue, true);
  assert.equal(entry?.trackName, "Unrecorded Song");
  assert.equal(entry?.source, "unknown");
  assert.equal(entry?.href, "/album/c2222222-2222-4222-8222-222222222201");
});

test("pending playlist imports appear in activity before the worker starts", async () => {
  const operationId = insertJob(db, "playlist-operation", {
    kind: "static-playlist-create",
    playlistId: "pending-playlist",
    name: "Pending Playlist",
    sourceName: "ListenBrainz",
    ownerUserId: 42,
    tracks: [{ artistName: "Artist", trackName: "Song" }],
  });

  const entry = (await getAurralHistoryRequests()).find(
    (item) => item.id === `aurral-playlist_import-${operationId}`,
  );
  assert.equal(entry?.kind, "playlist_import");
  assert.equal(entry?.status, "pending");
  assert.equal(entry?.statusLabel, "Queued");
  assert.equal(entry?.playlistName, "Pending Playlist");
  const owner = { id: 42, username: "owner", role: "user", permissions: { accessPlaylists: true } };
  assert.equal(activityGroups(owner).items[0]?.title, "Pending Playlist");
  assert.deepEqual(activitySnapshot(owner).imports, { name: "Pending Playlist", total: 1 });
  assert.equal(activitySnapshot({ ...owner, id: 43 }).imports, null);
  assert.equal(activityGroups({ ...owner, id: 43 }).total, 0);
  assert.equal(entry?.subtitle, "ListenBrainz · 1 track waiting for download");
});

test("getAurralHistoryRequests fails stale active download history, but not a track its album's release attempt still downloads", async () => {
  const staleDownload = (trackName: string) => {
    const jobId = downloadTracker.addJob({ artistName: "Artist", trackName }, "playlist-1");
    assert.ok(jobId != null);
    upsertAurralHistory({
      referenceId: jobId,
      kind: "track_download",
      title: `Searching slskd for ${trackName}`,
      subtitle: "Artist · Playlist",
      status: "processing",
      statusLabel: "Searching",
      metadata: {
        jobId,
        trackName,
        artistName: "Artist",
        playlistId: "playlist-1",
        downloadSource: "slskd",
      },
      createdAt: Date.now() - 20 * 60 * 1000,
    });
    downloadTracker.setDownloading(jobId);
    const staleAt = Date.now() - 20 * 60 * 1000;
    db.prepare("UPDATE download_jobs SET created_at = ?, started_at = ? WHERE id = ?").run(
      staleAt,
      staleAt,
      jobId,
    );
    return jobId;
  };
  const jobId = staleDownload("Stale Song");
  const waitingId = staleDownload("Waiting Song");
  insertJob(db, "download-pipeline", {
    jobId: "lead-job",
    albumGrab: true,
    albumGroupJobIds: ["lead-job", waitingId],
  });

  const entries = await getAurralHistoryRequests();
  const entry = entries.find((item) => item.jobId === jobId);

  assert.equal(entry?.status, "failed");
  assert.equal(entry?.inQueue, false);
  assert.equal(downloadTracker.getJob(jobId)?.status, "failed");
  assert.equal(entries.find((item) => item.jobId === waitingId)?.status, "processing");
  assert.equal(downloadTracker.getJob(waitingId)?.status, "downloading");
});

test("reading the queue does not rewrite an unchanged Review job", async () => {
  const jobId = downloadTracker.addJob(
    {
      artistName: "Artist",
      trackName: "Song",
      albumName: "Album",
      albumMbid: "b2222222-2222-4222-8222-222222222222",
      requestGroupId: "group-1",
    },
    "playlist-1",
  );
  assert.ok(jobId != null);
  downloadTracker.setBlocked(jobId, "blocked-duration-mismatch");
  recordTrackJobBlocked(downloadTracker.getJob(jobId)!, "blocked-duration-mismatch");
  const insert = vi.spyOn(dbOps, "insertAurralHistory");

  await getAurralHistoryRequests();

  assert.equal(insert.mock.calls.length, 0);
});

test("reading a Review queue bigger than history keeps older activity", async () => {
  upsertAurralHistory({
    referenceId: "earlier-job",
    kind: "track_download",
    title: "Downloaded Earlier Song",
    status: "completed",
    statusLabel: "Downloaded",
    metadata: { jobId: "earlier-job", trackName: "Earlier Song", artistName: "Artist" },
    createdAt: Date.now() - 60_000,
  });
  const blockedIds = Array.from({ length: 1001 }, (_, index) => {
    const jobId = downloadTracker.addJob(
      { artistName: "Artist", trackName: `Song ${index}` },
      "playlist-1",
    );
    assert.ok(jobId != null);
    downloadTracker.setBlocked(jobId, "blocked-duration-mismatch");
    return jobId;
  });
  const cancellingId = downloadTracker.addJob(
    { artistName: "Artist", trackName: "Cancelling Song" },
    "playlist-1",
  );
  assert.ok(cancellingId != null);
  downloadTracker.setDownloading(cancellingId);
  downloadTracker.setCancelRequested(cancellingId);

  await getAurralHistoryRequests();
  const entries = await getAurralHistoryRequests();

  assert.ok(entries.some((item) => item.jobId === "earlier-job"));
  const blocked = entries.filter((item) => item.status === "blocked");
  assert.equal(blocked.length, blockedIds.length);
  assert.ok(blocked.every((item) => item.subtitle === "blocked-duration-mismatch"));
  assert.equal(entries.find((item) => item.jobId === cancellingId)?.statusLabel, "Cancelling");
});

test("the history count limit keeps the track rows of an album grab that is still stored", () => {
  const day = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const grabId = "aurral-album_grab-leader";
  const trackRow = (jobId: string, age: number, albumGrabId?: string) => ({
    id: `aurral-track_download-${jobId}`,
    kind: "track_download",
    title: `Downloaded ${jobId}`,
    status: "completed",
    metadata: { jobId, ...(albumGrabId && { albumGrabId }) },
    createdAt: now - age,
  });
  dbOps.insertAurralHistory({
    id: grabId,
    kind: "album_grab",
    title: "Live Album",
    status: "processing",
    metadata: { id: grabId, memberJobIds: ["first", "second"] },
    createdAt: now,
  });
  dbOps.insertAurralHistory(trackRow("first", 3 * day, grabId));
  dbOps.insertAurralHistory(trackRow("second", 2 * day, grabId));
  dbOps.insertAurralHistory(trackRow("no-grab", 4 * day));
  dbOps.insertAurralHistory(trackRow("grab-gone", 5 * day, "aurral-album_grab-gone"));
  db.prepare(
    "INSERT INTO aurral_history (id, kind, title, status, metadata, created_at) VALUES (?, 'track_download', 'Unreadable', 'completed', '{not json', ?)",
  ).run("aurral-track_download-unreadable", now - 6 * day);
  for (let index = 0; index < 6; index += 1) {
    dbOps.insertAurralHistory(trackRow(`filler-${index}`, day + index * 1000));
  }
  const stored = () =>
    dbOps
      .getAurralHistory({ limit: 100 })
      .map((entry) => entry.id.replace("aurral-track_download-", ""))
      .sort();

  dbOps.pruneAurralHistory({ maxEntries: 4 });

  assert.deepEqual(stored(), [grabId, "filler-0", "first", "second"].sort());

  dbOps.deleteAurralHistoryById(grabId);
  dbOps.pruneAurralHistory({ maxEntries: 1 });

  assert.deepEqual(stored(), ["filler-0"]);
});

test("reading Activity clears a held track row that the recent history window leaves out", async () => {
  const day = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const grabId = "aurral-album_grab-old-held";
  dbOps.insertAurralHistory({
    id: grabId,
    kind: "album_grab",
    title: "Old Album",
    status: "processing",
    metadata: {
      id: grabId,
      requestGroupId: "group-old-held",
      albumMbid: "a1111111-1111-4111-8111-111111111111",
      memberJobIds: ["held-old"],
      requestedAt: new Date(now - 2 * day).toISOString(),
      phase: "tracks",
      source: null,
      fallbackReason: null,
    },
    createdAt: now - 1000,
  });
  dbOps.insertAurralHistory({
    id: "aurral-track_download-held-old",
    kind: "track_download",
    title: "Review needed for Held Song",
    subtitle: "blocked-duration-mismatch",
    status: "blocked",
    statusLabel: "Review",
    metadata: {
      jobId: "held-old",
      trackName: "Held Song",
      artistName: "Artist",
      playlistId: "library",
      albumGrabId: grabId,
    },
    createdAt: now - 2 * day,
  });
  for (let index = 0; index < 305; index += 1) {
    dbOps.insertAurralHistory({
      id: `aurral-track_download-filler-${index}`,
      kind: "track_download",
      title: `Downloaded filler ${index}`,
      status: "completed",
      statusLabel: "Downloaded",
      metadata: { jobId: `filler-${index}` },
      createdAt: now - day - index * 1000,
    });
  }

  const entries = await getAurralHistoryRequests();
  const held = entries.find((entry) => entry.jobId === "held-old");

  assert.equal(held?.status, "failed");
  assert.equal(held?.statusLabel, "Failed");
  assert.equal(held?.inQueue, false);
});

test("blocked track download history exposes source filename", async () => {
  const jobId = downloadTracker.addJob(
    {
      artistName: "Artist",
      trackName: "Song",
      albumName: "Album",
    },
    "playlist-1",
  );
  assert.ok(jobId != null);
  downloadTracker.updateDownloadMetadata(jobId, {
    remoteFilename: "Artist - Song (2024).flac",
  });
  downloadTracker.setBlocked(jobId, "blocked-duration-mismatch", "/tmp/staging/other-name.mp3");
  recordTrackJobBlocked(downloadTracker.getJob(jobId)!, "blocked-duration-mismatch");

  const entries = await getAurralHistoryRequests();
  const entry = entries.find((item) => item.jobId === jobId);

  assert.equal(entry?.status, "blocked");
  assert.equal(entry?.sourceFilename, "Artist - Song (2024).flac");
  assert.equal(entry?.albumName, "Album");
});

test("blocked track download history falls back to staging basename", async () => {
  const jobId = downloadTracker.addJob(
    {
      artistName: "Artist",
      trackName: "Song",
    },
    "playlist-1",
  );
  assert.ok(jobId != null);
  downloadTracker.setBlocked(
    jobId,
    "blocked-duration-mismatch",
    "/tmp/staging/downloaded-track.mp3",
  );
  upsertAurralHistory({
    referenceId: jobId,
    kind: "track_download",
    title: "Review needed for Song",
    subtitle: "blocked-duration-mismatch",
    status: "blocked",
    statusLabel: "Review",
    metadata: {
      jobId,
      trackName: "Song",
      artistName: "Artist",
      playlistId: "playlist-1",
      downloadSource: "slskd",
    },
  });

  const entries = await getAurralHistoryRequests();
  const entry = entries.find((item) => item.jobId === jobId);

  assert.equal(entry?.sourceFilename, "downloaded-track.mp3");
});

test("blocked Usenet download history names the held track file and its release", async () => {
  const release = '[01/41] "Artist-Album-Deluxe_Edition-WEB-FLAC.par2"';
  const jobId = downloadTracker.addJob(
    { artistName: "Artist", trackName: "Song", albumName: "Album" },
    "playlist-1",
  );
  assert.ok(jobId != null);
  downloadTracker.updateDownloadMetadata(jobId, {
    downloadSource: "usenet",
    releaseTitle: release,
    remoteFilename: release,
  });
  downloadTracker.setBlocked(
    jobId,
    "blocked-duration-mismatch",
    "/tmp/usenet/Artist-Album-Deluxe_Edition/05-artist-song.flac",
  );
  upsertAurralHistory({
    referenceId: jobId,
    kind: "track_download",
    title: "Review needed for Song",
    subtitle: "blocked-duration-mismatch",
    status: "blocked",
    statusLabel: "Review",
    metadata: {
      jobId,
      trackName: "Song",
      artistName: "Artist",
      playlistId: "playlist-1",
      downloadSource: "usenet",
      sourceFilename: release,
    },
  });

  const entries = await getAurralHistoryRequests();
  const entry = entries.find((item) => item.jobId === jobId);

  assert.equal(entry?.sourceFilename, "05-artist-song.flac");
  assert.equal(entry?.releaseTitle, release);
});

test("cancelled album track downloads show as cancelled, never as failed", async () => {
  const { cancelDownloadJobs } =
    await import("../../backend/services/downloadJobs/downloadCancellation.ts");
  const jobId = downloadTracker.addJob(
    {
      artistName: "Artist",
      trackName: "Cancelled Song",
      albumName: "Album",
      requestGroupId: "cancelled-history-group",
    },
    "library",
  );
  assert.ok(jobId != null);
  upsertAurralHistory({
    referenceId: jobId,
    kind: "track_download",
    title: "Downloading Cancelled Song",
    subtitle: "Artist · Library",
    status: "processing",
    statusLabel: "Downloading",
    metadata: {
      jobId,
      trackName: "Cancelled Song",
      artistName: "Artist",
      playlistId: "library",
      downloadSource: "slskd",
    },
    createdAt: Date.now() - 20 * 60 * 1000,
  });
  downloadTracker.setDownloading(jobId);
  cancelDownloadJobs([jobId]);
  downloadTracker.setCancelled(jobId);
  const job = downloadTracker.getJob(jobId);
  assert.ok(job != null);
  job.createdAt = Date.now() - 20 * 60 * 1000;
  job.startedAt = job.createdAt;

  const entry = (await getAurralHistoryRequests()).find((item) => item.jobId === jobId);

  assert.equal(entry?.status, "cancelled");
  assert.equal(entry?.statusLabel, "Cancelled");
  assert.equal(entry?.inQueue, false);
  assert.equal(downloadTracker.getJob(jobId)?.status, "cancelled");
});

test("a history entry kind named like an Object method falls back to the Aurral source", () => {
  const entry = {
    id: "aurral-constructor-1",
    kind: "constructor",
    title: "Entry",
    subtitle: null,
    status: "completed",
    statusLabel: null,
    href: null,
    metadata: null,
    createdAt: Date.now(),
  };
  assert.equal(toHistoryRequestItem(entry).source, "aurral");
  assert.equal(toHistoryRequestItem({ ...entry, kind: "album_requested" }).source, "lidarr");
});

test("a history entry with an unreadable field keeps the rest of its details", async () => {
  upsertAurralHistory({
    referenceId: "job-1",
    kind: "track_download",
    title: "Downloaded Song",
    status: "completed",
    metadata: { jobId: "job-1", trackName: "Song", artistName: "Artist" },
  });
  db.prepare("UPDATE aurral_history SET metadata = ?").run(
    JSON.stringify({
      jobId: "job-1",
      trackName: "Song",
      artistName: "Artist",
      userId: "1",
      playlistName: {},
    }),
  );

  const [entry] = await getAurralHistoryRequests();
  assert.ok(entry);

  assert.equal(entry.trackName, "Song");
  assert.equal(entry.artistName, "Artist");
  assert.equal(entry.playlistName, null);
  assert.equal(entry.requestedBy, null);
});

test.each([
  [null, null, "unknown"],
  ["", null, "unknown"],
  ["unrecognized", null, "unknown"],
  ["slskd", null, "slskd"],
  [" DEEMIX ", null, "deemix"],
  ["ytdlp", null, "ytdlp"],
  ["share", null, "share"],
  ["usenet", null, "nzbget"],
  ["usenet", "sabnzbd", "sabnzbd"],
  ["usenet", "tidarr", "tidarr"],
])(
  "stored track history resolves source %s with client %s as %s",
  async (downloadSource, downloadClient, source) => {
    upsertAurralHistory({
      referenceId: "stored-track",
      kind: "track_download",
      title: "Downloaded Song",
      status: "completed",
      metadata: { jobId: "stored-track", downloadSource, downloadClient },
    });

    const entry = (await getAurralHistoryRequests()).find((item) => item.jobId === "stored-track");
    assert.equal(entry?.source, source);
  },
);

test("track activity labels a known plugin source and leaves unknown plugins blank", async () => {
  db.prepare("INSERT INTO plugins (id, manifest, enabled, updated_at) VALUES (?, ?, ?, ?)").run(
    "monochrome",
    JSON.stringify({
      id: "monochrome",
      name: "Monochrome",
      version: "1.0.0",
      api: 1,
      downloadSource: { tracks: true },
    }),
    1,
    Date.now(),
  );
  const pluginJobId = downloadTracker.addJob(
    { artistName: "Artist", trackName: "Plugin Song" },
    "library",
  );
  const missingJobId = downloadTracker.addJob(
    { artistName: "Artist", trackName: "Missing Plugin Song" },
    "library",
  );
  assert.ok(pluginJobId != null && missingJobId != null);
  downloadTracker.updateDownloadMetadata(pluginJobId, {
    downloadSource: "plugin:monochrome",
    downloadClient: "plugin:monochrome",
  });
  downloadTracker.updateDownloadMetadata(missingJobId, {
    downloadSource: "plugin:missing",
    downloadClient: "plugin:missing",
  });

  const entries = await getAurralHistoryRequests();
  const plugin = entries.find((item) => item.jobId === pluginJobId);
  const missing = entries.find((item) => item.jobId === missingJobId);
  assert.equal(plugin?.source, "unknown");
  assert.equal(plugin?.sourceSummary, "Monochrome");
  assert.equal(missing?.sourceSummary, undefined);
});

test("track activity preserves an unknown source until a provider is selected", async () => {
  const jobId = downloadTracker.addJob({ artistName: "Artist", trackName: "Song" }, "library");
  assert.ok(jobId != null);
  const job = () => requireFixture(downloadTracker.getJob(jobId));
  const entry = async () =>
    requireFixture((await getAurralHistoryRequests()).find((item) => item.jobId === jobId));

  const queued = recordTrackJobQueued(job());
  assert.equal(queued?.metadata?.downloadSource, null);
  recordTrackJobSearching(job());
  assert.equal((await entry()).source, "unknown");
  assert.equal((await entry()).title, "Searching for Song");
  recordTrackJobDownloading(job());
  assert.equal((await entry()).title, "Downloading Song");

  downloadTracker.updateDownloadMetadata(jobId, { downloadSource: "deemix" });
  recordTrackJobDownloading(job());
  assert.equal((await entry()).source, "deemix");
  assert.equal((await entry()).title, "Downloading Song via deemix");
  recordTrackJobCompleted(job());
  assert.equal((await entry()).source, "deemix");
});

test.each([null, "deemix"])(
  "tracker source %s corrects older Soulseek defaults in queued and completed history",
  async (downloadSource) => {
    const jobId = downloadTracker.addJob({ artistName: "Artist", trackName: "Song" }, "library");
    assert.ok(jobId != null);
    upsertAurralHistory({
      referenceId: jobId,
      kind: "track_download",
      title: "Queued Song",
      status: "pending",
      statusLabel: "Queued",
      metadata: { jobId, downloadSource: "slskd" },
    });
    if (downloadSource) downloadTracker.updateDownloadMetadata(jobId, { downloadSource });
    const entry = async () =>
      requireFixture((await getAurralHistoryRequests()).find((item) => item.jobId === jobId));
    assert.equal((await entry()).source, downloadSource || "unknown");

    upsertAurralHistory({
      referenceId: jobId,
      kind: "track_download",
      title: "Downloaded Song",
      status: "completed",
      metadata: { jobId, downloadSource: "slskd" },
    });
    downloadTracker.setDone(jobId, "/tmp/song.flac", "Album");
    assert.equal((await entry()).source, downloadSource || "unknown");
  },
);

test("Activity checks playlist access once per viewer and playlist, regardless of queue size", async () => {
  const tracks = Array.from({ length: 20 }, (_, i) => ({
    artistName: "Artist",
    trackName: `Song ${i}`,
  }));
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Shared queue",
    ownerUserId: 42,
    tracks,
  });
  flowPlaylistConfig.updateStaticPlaylist(playlist.id, { memberUserIds: [7] });
  for (const track of tracks) downloadTracker.addJob(track, playlist.id);
  const lookup = vi.spyOn(flowPlaylistConfig, "getStaticPlaylist");
  const access = vi.spyOn(flowPlaylistConfig, "canUserAccessStaticPlaylist");
  for (const id of [42, 7, 8]) {
    lookup.mockClear();
    access.mockClear();
    const rows = await getAurralHistoryRequests({
      id,
      username: "listener",
      role: "user",
      permissions: { accessPlaylists: true },
    });
    assert.equal(rows.length, id === 8 ? 0 : tracks.length);
    assert.ok(rows.every((row) => row.canControl && row.subtitle === "Artist · Shared queue"));
    assert.equal(lookup.mock.calls.length, 0);
    assert.equal(access.mock.calls.length, 1);
  }
});

test("activity tells each viewer which downloads they can control and review", async () => {
  const requester = { id: 3, username: "requester", role: "user", permissions: {} };
  const flow = flowPlaylistConfig.createFlow({ name: "Requester Flow", ownerUserId: requester.id });
  const add = (trackName: string, playlistId: string) =>
    requireFixture(downloadTracker.addJob({ artistName: "Artist", trackName }, playlistId));
  const pending = add("Pending", "library");
  const held = add("Held", "library");
  const inFlow = add("In flow", flow.id);
  const orphaned = add("Orphaned", "deleted-playlist");
  downloadTracker.setBlocked(held, "blocked-duration-mismatch");
  const removed = "removed-job";
  for (const jobId of [pending, held, removed]) {
    recordTrackJobQueued({ id: jobId, trackName: "Song", playlistId: "library" }, requester);
  }

  const both = { canControl: true, canReview: true };
  const neither = { canControl: false, canReview: false };
  const access = { accessPlaylists: true, addAlbum: true };
  const panelUser = { ...requester, permissions: access };
  const flowGroup = activityGroups(panelUser).items.find((item) => item.playlistId === flow.id);
  assert.equal(flowGroup?.title, "Requester Flow");
  assert.equal(flowGroup?.subtitle, "Flow refresh");
  assert.deepEqual(
    activityItems(panelUser, { view: "review" }).items.map((item) => item.jobId),
    [held],
  );
  assert.equal(activityItems(requester, { view: "review" }).total, 0);
  assert.equal(activityItems({ ...panelUser, id: 4 }, { view: "review" }).total, 0);
  const actionsFor = async (user: RequestUser) =>
    Object.fromEntries(
      (await getAurralHistoryRequests(user)).map((item) => [
        String(item.jobId),
        { canControl: item.canControl, canReview: item.canReview },
      ]),
    );

  assert.deepEqual(await actionsFor({ ...requester, id: 1, role: "admin" }), {
    [pending]: both,
    [held]: both,
    [inFlow]: both,
    [orphaned]: { canControl: false, canReview: true },
    [removed]: neither,
  });
  assert.deepEqual(await actionsFor({ ...requester, permissions: access }), {
    [pending]: both,
    [held]: both,
    [inFlow]: both,
    [removed]: neither,
  });
  assert.deepEqual(await actionsFor(requester), {
    [pending]: { canControl: true, canReview: false },
    [held]: { canControl: true, canReview: false },
    [removed]: neither,
  });
  assert.deepEqual(await actionsFor({ ...requester, id: 4, permissions: access }), {
    [pending]: neither,
    [held]: neither,
    [removed]: neither,
  });
});

test("completed library downloads without an album MBID link to their indexed Library album", async () => {
  const artist = upsertLibraryArtist({
    identityKey: "name:local-artist",
    name: "Local Artist",
  });
  const album = upsertLibraryAlbum({
    identityKey: `artist:${artist.id}:local-album`,
    artistId: artist.id,
    title: "Local Album",
  });
  const track = upsertLibraryTrack({
    identityKey: `artist:${artist.id}:local-song`,
    artistName: "Local Artist",
    title: "Local Song",
  });
  linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id });
  const filePath = "/tmp/local-artist/local-album/01-local-song.flac";
  const now = Date.now();
  db.prepare(
    `INSERT INTO library_media_files (track_id, album_id, path, source, available, created_at, updated_at)
     VALUES (?, ?, ?, 'aurral', 1, ?, ?)`,
  ).run(track.id, album.id, filePath, now, now);

  const jobId = downloadTracker.addJob(
    { artistName: "Local Artist", trackName: "Local Song" },
    "library",
  );
  assert.ok(jobId != null);
  downloadTracker.setDone(jobId, filePath, "Local Album");
  const job = requireFixture(downloadTracker.getJob(jobId));
  const completed = recordTrackJobCompleted(job);
  assert.equal(completed?.href, `/album/${album.id}`);

  const entries = await getAurralHistoryRequests();
  assert.equal(entries.find((item) => item.jobId === jobId)?.href, `/album/${album.id}`);

  db.prepare("UPDATE aurral_history SET href = NULL WHERE id = ?").run(
    requireFixture(completed).id,
  );
  const backfilled = await getAurralHistoryRequests();
  assert.equal(backfilled.find((item) => item.jobId === jobId)?.href, `/album/${album.id}`);

  upsertAurralHistory({
    referenceId: jobId,
    kind: "track_download",
    title: "Downloaded Local Song",
    status: "completed",
    href: `/album/${album.id}`,
    metadata: { jobId, trackName: "Local Song", artistName: "Local Artist", playlistId: "library" },
  });
  const updated = upsertAurralHistory({
    referenceId: jobId,
    kind: "track_download",
    title: "Downloaded Local Song again",
    status: "completed",
    metadata: { jobId, trackName: "Local Song", artistName: "Local Artist", playlistId: "library" },
  });
  assert.equal(updated?.href, `/album/${album.id}`);
});

test("Activity groups large queues and searches all visible tracks before paging", async () => {
  const user = {
    id: 7,
    username: "listener",
    role: "user",
    permissions: { accessPlaylists: true },
  };
  db.exec(`
    INSERT INTO playlists(id, name, owner_user_id, imported_at, created_at, updated_at)
    VALUES ('mix','Road trips',1,1,1,1), ('private','Secret',1,1,1,1);
    INSERT INTO playlist_members VALUES ('mix',7);
    WITH RECURSIVE tracks(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM tracks WHERE n<10000)
    INSERT INTO download_jobs(id, artist_name, track_name, owner_id, cause, cause_playlist_id, status, created_at)
    SELECT 't'||n, 'Band', 'Song '||n, 'library','playlist','mix', 'pending', n FROM tracks;
    INSERT INTO playlist_tracks(playlist_id,membership_id,position,artist_name,track_name,canonical_job_id)
    SELECT 'mix',id,created_at,artist_name,track_name,id FROM download_jobs;
    INSERT INTO download_jobs(id, artist_name, track_name, owner_id, status, created_at)
    VALUES ('hidden','Band','Song 1','private','pending',10001),('blocked','Band','Review me','private','blocked',10001);
  `);
  const groups = activityGroups(user);
  assert.equal(groups.total, 1);
  const group = requireFixture(groups.items[0]);
  assert.equal(group.title, "Road trips");
  assert.equal(group.subtitle, "Added to playlist");
  db.prepare("UPDATE playlists SET import_source_json=? WHERE id='mix'").run(
    JSON.stringify({ provider: "spotify-playlist", syncEnabled: true, syncIntervalHours: 24 }),
  );
  assert.equal(activityGroups(user).items[0]?.subtitle, "Synced from Spotify");
  assert.equal(
    activityItems(user, { view: "group", group: group.key }).items[0]?.cause?.syncedFrom,
    "Spotify",
  );
  assert.equal(group.remaining, 10000);
  const page = activityItems(user, { view: "group", group: group.key, offset: 25 });
  assert.equal(page.items.length, 25);
  assert.equal(page.total, 10000);
  const past = activityItems(user, { view: "group", group: group.key, offset: 10000 });
  assert.equal(past.total, 10000);
  assert.deepEqual(past.items, []);
  db.prepare("UPDATE download_jobs SET status='done' WHERE id='t1'").run();
  assert.equal(activityGroups(user).items[0]?.added, 1);
  assert.equal(
    activityItems(user, { view: "group", group: group.key, remaining: "1" }).total,
    9999,
  );
  assert.equal(activityItems(user, { view: "group", group: group.key }).total, 10000);
  assert.deepEqual(
    activityItems(user, { view: "search", q: "song 10000" }).items.map((item) => item.jobId),
    ["t10000"],
  );
  assert.equal(activityItems(user, { view: "review" }).total, 0);
  assert.equal(activityItems({ ...user, role: "admin" }, { view: "review" }).total, 1);
  assert.equal(activityGroups({ ...user, id: 8 }, { q: "Road trips" }).total, 0);
  downloadTracker.setDownloading("t2");
  const queue = activityItems(user, { view: "queue" });
  assert.equal(queue.total, 9999);
  assert.equal(queue.items.length, 25);
  assert.equal(queue.items[0]?.jobId, "t2");
  assert.equal(queue.items[0]?.cause?.name, "Road trips");
  assert.equal(activityItems(user, { view: "queue", q: "road trips" }).total, queue.total);
  assert.equal(activityItems(user, { view: "queue", q: "song 10000" }).total, 1);
  recordTrackJobCompleted(requireFixture(downloadTracker.getJob("t1")));
  const snapshot = activitySnapshot(user);
  assert.equal(snapshot.added[0]?.cause?.name, "Road trips");
  assert.equal(activityItems(user, { view: "recent", q: "road trips" }).items[0]?.jobId, "t1");
  const counts = activitySnapshot(user, true);
  assert.deepEqual(counts.queue, { total: queue.total, items: [] });
  assert.deepEqual(counts.added, []);
  assert.equal(snapshot.queue.total, queue.total);
  assert.deepEqual(snapshot.queue.items, queue.items.slice(0, 2));
  assert.equal(snapshot.review.total, 0);
  assert.equal(activitySnapshot({ ...user, role: "admin" }).review.total, 1);
  db.exec(
    "UPDATE download_jobs SET cause=NULL, cause_playlist_id=NULL, request_group_id='r'||(created_at/10) WHERE owner_id='library'",
  );
  const preview = activityOverview(user);
  assert.equal(preview.groups.total, 1001);
  assert.equal(activityGroups(user, { offset: 1100 }).total, 1001);
  assert.equal(preview.groups.items.length, 2);
  assert.equal(activityGroups(user, { offset: 1000 }).items.length, 1);
  assert.ok(JSON.stringify(preview).length < 2000);
  upsertAurralHistory({
    referenceId: "t10000",
    kind: "track_download",
    title: "Private import",
    status: "pending",
    metadata: { jobId: "t10000", playlistId: "private", playlistName: "Secret" },
  });
  assert.equal(activityItems(user, { view: "search", q: "Song 10000" }).total, 0);
  assert.equal(activityGroups(user, { q: "Song 10000" }).total, 0);
});

test("Activity keeps followed albums together and shows single requests directly", () => {
  const user = { id: 1, username: "admin", role: "admin", permissions: {} };
  db.exec(`INSERT INTO download_jobs(id, artist_name, track_name, album_name, owner_id, cause, request_kind, request_group_id, status, created_at)
    VALUES ('one','Band','First','Record','library','monitoring','album','r','done',1),
           ('two','Band','Last','Record','library','monitoring','album','r','pending',2),
           ('three','Band','Intro','Other','library','monitoring','album','s','pending',3),
           ('four','Band','Hit','Hits','library','request','track','single','pending',4)`);
  assert.deepEqual(
    activityGroups(user).items.map(({ title, added, remaining }) => [title, added, remaining]),
    [
      ["Hit", null, 1],
      ["Other", 0, 1],
      ["Record", 1, 1],
    ],
  );
  const group = requireFixture(activityGroups(user, { q: "last" }).items[0]);
  assert.equal(group.key, "request:r");
  assert.equal(group.subtitle, "Band · Followed artist");
  const single = requireFixture(activityGroups(user).items[0]);
  assert.equal(single.track?.jobId, "four");
  assert.equal(single.track?.canControl, true);
  assert.equal(activityItems(user, { view: "group", group: group.key }).total, 2);
  assert.equal(activityItems(user, { view: "queue" }).total, 3);
});

test("Activity counts completed tracks within a request and keeps them out of remaining", async () => {
  const user = { id: 1, username: "admin", role: "admin", permissions: {} };
  db.exec(`INSERT INTO download_jobs(id, artist_name, track_name, album_name, owner_id, request_group_id, status, created_at)
    VALUES ('one','Band','First','Record','library','r','done',1), ('two','Band','Last','Record','library','r','pending',2)`);
  const group = requireFixture(activityGroups(user).items[0]);
  assert.equal(group.added, 1);
  assert.equal(group.remaining, 1);
  assert.equal(activityItems(user, { view: "group", group: group.key, remaining: "1" }).total, 1);
  assert.equal(activityItems(user, { view: "group", group: group.key }).total, 2);
  const progress = () =>
    new Map(
      activityItems(user, { view: "group", group: group.key }).items.map((item) => [
        item.jobId,
        item.progress,
      ]),
    );
  insertJob(db, "download-pipeline", { jobId: "lead", phase: "poll", parked: true, progress: 40 });
  insertJob(db, "download-pipeline", { jobId: "two", phase: "search", progress: 10 });
  assert.deepEqual(
    progress(),
    new Map([
      ["one", null],
      ["two", null],
    ]),
  );
  downloadTracker.setDownloading("two");
  insertJob(db, "download-pipeline", { jobId: "two", phase: "poll", filedCount: 1, progress: 90 });
  assert.deepEqual(
    progress(),
    new Map([
      ["one", null],
      ["two", null],
    ]),
  );
  insertJob(db, "download-pipeline", {
    jobId: "lead",
    phase: "poll",
    parked: true,
    progress: 63,
    albumGroupJobIds: ["lead", "two"],
  });
  assert.deepEqual(
    progress(),
    new Map([
      ["one", null],
      ["two", 63],
    ]),
  );
  db.exec(
    "INSERT INTO download_jobs(id,artist_name,track_name,owner_id,request_group_id,status,created_at) VALUES ('three','Band','Failed','library','r','failed',3)",
  );
  assert.equal(activityGroups(user).items[0]?.added, null);
});
