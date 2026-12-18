import { test, beforeAll, beforeEach, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { requireFixture } from "../playlists/fixtures.ts";

const [
  isolatedState,
  { db },
  { dbOps },
  libraryStore,
  managementStore,
  { downloadTracker },
  { downloadWorker },
  { libraryManager },
  { requestLibraryTrack },
] = await setupIsolatedBackend(
  "aurral-track-monitoring",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/libraryManagementStore.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
  () => import("../../backend/services/libraryManager.ts"),
  () => import("../../backend/services/libraryTrackRequests.ts"),
);

let sequence = 0;

async function createAlbum({
  readOnly = false,
  monitored = true,
  tracks = ["missing"],
}: { tracks?: string[]; monitored?: boolean; readOnly?: boolean } = {}) {
  sequence += 1;
  const suffix = String(sequence).padStart(12, "0");
  const artistMbid = `bbbbbbbb-bbbb-4bbb-8bbb-${suffix}`;
  const albumMbid = `cccccccc-cccc-4ccc-8ccc-${suffix}`;
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: `mbid:${artistMbid}`,
    mbid: artistMbid,
    name: `Monitoring Artist ${sequence}`,
  });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: `release-group:${albumMbid}`,
    mbid: albumMbid,
    releaseGroupMbid: albumMbid,
    artistId: artist.id,
    title: `Monitoring Album ${sequence}`,
    metadata: { monitored },
  });
  if (!readOnly) {
    managementStore.setLibraryManagement({
      entityKind: "album",
      entityId: album.id,
      monitorMode: monitored ? null : "unmonitored",
    });
  }
  const jobIds = [];
  const filePaths = [];
  const albumTracks: {
    mbid: string;
    id: number;
    identity_key: string;
    title: string;
    artist_name: string | null;
    metadata_json: string | null;
    created_at: number;
    updated_at: number;
    monitored: number;
  }[] = [];
  for (const [index, state] of tracks.entries()) {
    const trackMbid = `dddddddd-dddd-4ddd-8ddd-${suffix.slice(2)}${String(index).padStart(2, "0")}`;
    const track = libraryStore.upsertLibraryTrack({
      identityKey: `recording:${trackMbid}`,
      mbid: trackMbid,
      title: `Track ${index + 1}`,
      artistName: artist.name,
    });
    libraryStore.linkLibraryAlbumTrack({
      albumId: album.id,
      trackId: track.id,
      trackNumber: index + 1,
    });
    if (state === "available") {
      const filePath = path.join(isolatedState.dataDir, `album-${sequence}`, `${index + 1}.flac`);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, "audio");
      libraryStore.upsertLibraryMediaFile({
        scanId: undefined,
        trackId: track.id,
        albumId: album.id,
        source: readOnly ? "readonly" : "aurral",
        path: filePath,
      });
      filePaths[index] = filePath;
    } else if (state === "pending") {
      jobIds[index] = downloadTracker.addJob(
        {
          artistName: artist.name,
          trackName: track.title,
          albumName: album.title,
          albumMbid,
          trackMbid,
        },
        "library",
      );
    }
    albumTracks.push({ ...track, mbid: trackMbid });
  }
  return { artist, album, albumMbid, tracks: albumTracks, jobIds, filePaths };
}

const trackMonitored = (trackId: number, albumId?: number) =>
  albumId != null
    ? db
        .prepare<
          [number, number],
          { monitored: import("../../backend/db/rows.ts").LibraryAlbumTracksRow["monitored"] }
        >("SELECT monitored FROM library_album_tracks WHERE album_id = ? AND track_id = ? LIMIT 1")
        .get(albumId, trackId)?.monitored
    : db
        .prepare<
          [number],
          { monitored: import("../../backend/db/rows.ts").LibraryAlbumTracksRow["monitored"] }
        >("SELECT MAX(monitored) AS monitored FROM library_album_tracks WHERE track_id = ?")
        .get(trackId)?.monitored;

const albumJobs = (albumMbid: string) =>
  downloadTracker.getAll().filter((job) => job.albumMbid === albumMbid);

const originalSettings = dbOps.getSettings();
const originalWorkerStart = downloadWorker.start;

beforeAll(() => {
  dbOps.updateSettings({
    ...originalSettings,
    integrations: {
      ...originalSettings.integrations,
      slskd: { enabled: true, url: "http://127.0.0.1:9", apiKey: "test-key" },
    },
  });
  downloadWorker.start = async () => {};
});

beforeEach(() => {
  downloadTracker.clearAll();
});

afterAll(async () => {
  downloadWorker.start = originalWorkerStart;
  dbOps.updateSettings(originalSettings);
  await cleanupIsolatedState(isolatedState);
});

test("unmonitoring a track cancels its unfinished download and keeps finished files", async () => {
  const { tracks, jobIds, filePaths } = await createAlbum({ tracks: ["available", "pending"] });

  const downloading = await libraryManager.setTrackMonitoring(requireFixture(tracks[1]).id, {
    monitored: false,
  });
  const finished = await libraryManager.setTrackMonitoring(requireFixture(tracks[0]).id, {
    monitored: false,
  });

  assert.ok(!("error" in downloading), JSON.stringify(downloading));
  assert.ok(!("error" in finished), JSON.stringify(finished));
  assert.equal(downloading.monitored, false);
  assert.equal(trackMonitored(requireFixture(tracks[1]).id), 0);
  assert.equal(getJob(jobIds[1]).status, "cancelled");
  assert.equal(finished.monitored, false);
  assert.equal(await fs.readFile(requireFixture(filePaths[0]), "utf8"), "audio");
});

test("monitoring a track again fetches only that track when its album is monitored", async () => {
  const { albumMbid, tracks } = await createAlbum({ tracks: ["missing", "missing"] });
  await libraryManager.setTrackMonitoring(requireFixture(tracks[0]).id, { monitored: false });

  const result = await libraryManager.setTrackMonitoring(requireFixture(tracks[0]).id, {
    monitored: true,
  });

  assert.ok(!("error" in result), JSON.stringify(result));
  assert.equal(result.monitored, true);
  assert.deepEqual(
    albumJobs(albumMbid).map((job) => [job.trackMbid, job.status]),
    [[requireFixture(tracks[0]).mbid, "pending"]],
  );
});

test("monitoring a track in an unmonitored album queues only that track", async () => {
  const { album, albumMbid, tracks } = await createAlbum({ tracks: ["missing", "missing"] });
  await libraryManager.setAlbumMonitoring(album.id, { monitored: false });

  const result = await libraryManager.setTrackMonitoring(requireFixture(tracks[0]).id, {
    monitored: true,
  });

  assert.ok(!("error" in result), JSON.stringify(result));
  assert.equal(result.monitored, true);
  assert.deepEqual(
    tracks.map((track) => trackMonitored(track.id)),
    [1, 0],
  );
  assert.deepEqual(
    albumJobs(albumMbid).map((job) => [job.trackMbid, job.status]),
    [[requireFixture(tracks[0]).mbid, "pending"]],
  );
});

test("a track unmonitored while its album is turned back on is not queued", async () => {
  const { album, albumMbid, tracks } = await createAlbum({
    monitored: false,
    tracks: ["missing", "missing"],
  });
  const missingFileJob = downloadTracker.addJob(
    {
      artistName: "Monitoring Artist",
      trackName: requireFixture(tracks[0]).title,
      albumName: album.title,
      albumMbid,
      trackMbid: requireFixture(tracks[0]).mbid,
    },
    "library",
  );
  assert.ok(missingFileJob != null);
  downloadTracker.setDone(
    missingFileJob,
    path.join(isolatedState.dataDir, "gone", "1.flac"),
    album.title,
  );

  const monitoring = libraryManager.setAlbumMonitoring(album.id, { monitored: true });
  for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
  db.prepare(
    "UPDATE library_album_tracks SET monitored = 0 WHERE album_id = ? AND track_id = ?",
  ).run(album.id, requireFixture(tracks[1]).id);
  await monitoring;

  assert.equal(
    albumJobs(albumMbid).some((job) => job.trackMbid === requireFixture(tracks[1]).mbid),
    false,
  );
});

test("one track asked for is a track request, asking for the album's missing tracks makes every queued one an album request, and a failed one asked for alone is a track request again", async () => {
  const { album, tracks } = await createAlbum({ tracks: ["missing", "missing", "missing"] });
  const requestKinds = () =>
    Object.fromEntries(
      db
        .prepare<unknown[], { track_mbid: string; request_kind: string }>(
          "SELECT track_mbid, request_kind FROM download_jobs WHERE track_mbid IN (?, ?, ?)",
        )
        .all(...tracks.map((track) => track.mbid))
        .map((row) => [row.track_mbid.slice(-2), row.request_kind]),
    );

  const single = await libraryManager.monitorTrack({
    libraryTrackId: requireFixture(tracks[0]).id,
  });
  assert.ok(single != null);
  assert.equal(single.queuedJobIds.length, 1);
  assert.deepEqual(requestKinds(), { "00": "track" });

  await libraryManager.searchAlbumMissingTracks(album.id);
  assert.deepEqual(requestKinds(), { "00": "album", "01": "album", "02": "album" });

  const second = downloadTracker
    .getAll()
    .find((job) => job.trackMbid === requireFixture(tracks[1]).mbid);
  assert.ok(second != null);
  downloadTracker.setFailed(second.id, "No source had the track");
  const retried = await libraryManager.monitorTrack({
    libraryTrackId: requireFixture(tracks[1]).id,
  });
  assert.ok(retried != null);
  assert.deepEqual(retried.queuedJobIds, [second.id]);
  assert.deepEqual(requestKinds(), { "00": "album", "01": "track", "02": "album" });
});

test("unmonitoring a track without an MBID leaves a same-titled track's download alone", async () => {
  const { album, albumMbid, tracks, jobIds } = await createAlbum({
    tracks: ["missing", "pending"],
  });
  const untagged = libraryStore.upsertLibraryTrack({
    identityKey: `track:untagged-${album.id}`,
    title: requireFixture(tracks[1]).title,
    artistName: "Monitoring Artist",
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: untagged.id, trackNumber: 3 });

  await libraryManager.setTrackMonitoring(untagged.id, { monitored: false });

  assert.equal(getJob(jobIds[1]).status, "pending");
  assert.equal(albumJobs(albumMbid).filter((job) => job.status === "cancelled").length, 0);
});

test("a track in a read-only album can be unmonitored", async () => {
  const { artist, tracks, jobIds } = await createAlbum({
    readOnly: true,
    tracks: ["pending"],
  });
  libraryStore.upsertLibraryTrack({
    identityKey: requireFixture(tracks[0]).identity_key,
    mbid: requireFixture(tracks[0]).mbid,
    title: requireFixture(tracks[0]).title,
    artistName: `${artist.name} feat. Guest`,
  });
  const ownerJob = downloadTracker.addJob(
    { artistName: artist.name, trackName: requireFixture(tracks[0]).title },
    "library",
  );
  const otherArtistJob = downloadTracker.addJob(
    { artistName: "Another Artist", trackName: requireFixture(tracks[0]).title },
    "library",
  );
  const ownerTrack = { artistName: artist.name, trackName: requireFixture(tracks[0]).title };
  const flowJob = downloadTracker.addJob(ownerTrack, "flow");
  const failedJob = downloadTracker.addJob(ownerTrack, "library");
  assert.ok(failedJob != null);
  downloadTracker.setFailed(failedJob, "No matching source result");

  const result = await libraryManager.setTrackMonitoring(requireFixture(tracks[0]).id, {
    monitored: false,
  });

  assert.ok(!("error" in result), JSON.stringify(result));
  assert.equal(trackMonitored(requireFixture(tracks[0]).id), 0);
  assert.equal(getJob(jobIds[0]).status, "cancelled");
  assert.equal(getJob(ownerJob).status, "cancelled");
  assert.equal(getJob(otherArtistJob).status, "pending");
  assert.equal(getJob(flowJob).status, "pending");
  assert.deepEqual(result.cancelledJobIds, [jobIds[0], ownerJob]);
});

test("downloading a missing track in a read-only album leaves the download to the track route", async () => {
  const { tracks } = await createAlbum({ readOnly: true, tracks: ["missing"] });

  const result = await libraryManager.monitorTrack({
    libraryTrackId: requireFixture(tracks[0]).id,
  });

  assert.equal(result, null);
  assert.equal(trackMonitored(requireFixture(tracks[0]).id), 1);
});

test("only an explicit request starts a standalone track again after Stop watching", async () => {
  const track = { artistName: "Slowdive", trackName: "Beyond Eden" };
  const first = await requestLibraryTrack(track);
  assert.ok("jobId" in first && first.jobId);
  downloadTracker.setFailed(first.jobId, "No match");
  assert.ok(downloadTracker.setCancelled(first.jobId));
  await requestLibraryTrack(track, { automatic: true });
  assert.equal(downloadTracker.getByStatus("pending").length, 0);
  await requestLibraryTrack(track);
  await requestLibraryTrack(track);
  assert.equal(downloadTracker.getByStatus("pending").length, 1);
});

test("requesting a guest track retains canonical album ownership for acquisition", async () => {
  const { artist, album, albumMbid, tracks } = await createAlbum();
  const track = requireFixture(tracks[0]);
  libraryStore.upsertLibraryTrack({
    identityKey: track.identity_key,
    mbid: track.mbid,
    title: track.title,
    artistName: "Guest & Owner",
  });

  const result = await requestLibraryTrack(
    {
      artistName: "Guest & Owner",
      artistMbid: null,
      trackName: track.title,
      albumName: album.title,
      albumMbid,
      trackMbid: track.mbid,
    },
    { libraryTrackId: track.id },
  );

  assert.ok("monitored" in result && result.monitored === true, JSON.stringify(result));
  const job = getJob(result.jobId);
  assert.ok(job != null);
  assert.equal(job.artistName, artist.name);
  assert.equal(job.artistMbid, artist.mbid);
  assert.equal(job.albumMbid, albumMbid);
  assert.equal(job.trackMbid, track.mbid);
});

test("a track request in a read-only album keeps the album owner's identity on its fallback job", async () => {
  const { artist, album, albumMbid, tracks } = await createAlbum({ readOnly: true });
  const track = requireFixture(tracks[0]);
  libraryStore.upsertLibraryTrack({
    identityKey: track.identity_key,
    mbid: track.mbid,
    title: track.title,
    artistName: "Guest & Owner",
  });

  const result = await requestLibraryTrack(
    {
      artistName: artist.name,
      artistMbid: artist.mbid,
      trackName: track.title,
      albumName: album.title,
      albumMbid,
      trackMbid: track.mbid,
    },
    { libraryTrackId: track.id },
  );

  assert.ok("jobId" in result && result.queued === true && !("monitored" in result));
  const job = getJob(result.jobId);
  assert.ok(job != null);
  assert.equal(job.artistName, artist.name);
  assert.equal(job.artistMbid, artist.mbid);
  assert.equal(job.albumMbid, albumMbid);
  assert.equal(job.trackMbid, track.mbid);
});

test("requesting a shared recording for another album downloads it instead of reporting it already owned", async () => {
  const {
    artist,
    album: ownedAlbum,
    albumMbid: ownedAlbumMbid,
    tracks,
  } = await createAlbum({
    tracks: ["available"],
  });
  const sharedTrack = requireFixture(tracks[0]);

  const partialAlbumMbid = "eeeeeeee-eeee-4eee-8eee-000000000101";
  const partialAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: `release-group:${partialAlbumMbid}`,
    mbid: partialAlbumMbid,
    releaseGroupMbid: partialAlbumMbid,
    artistId: artist.id,
    title: "Super Relax",
    metadata: { monitored: true },
  });
  managementStore.setLibraryManagement({
    entityKind: "album",
    entityId: partialAlbum.id,
    monitorMode: null,
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: partialAlbum.id,
    trackId: sharedTrack.id,
    trackNumber: 1,
  });

  const onOwned = await requestLibraryTrack(
    {
      artistName: artist.name,
      artistMbid: artist.mbid,
      trackName: sharedTrack.title,
      albumName: ownedAlbum.title,
      albumMbid: ownedAlbumMbid,
      trackMbid: sharedTrack.mbid,
    },
    { libraryTrackId: sharedTrack.id },
  );
  assert.deepEqual(onOwned, { alreadyOwned: true, queued: false });

  const automatic = await requestLibraryTrack(
    {
      artistName: artist.name,
      artistMbid: artist.mbid,
      trackName: sharedTrack.title,
      albumName: partialAlbum.title,
      albumMbid: partialAlbumMbid,
      trackMbid: sharedTrack.mbid,
    },
    { automatic: true },
  );
  assert.deepEqual(automatic, { alreadyOwned: true, queued: false });

  const onPartial = await requestLibraryTrack(
    {
      artistName: artist.name,
      artistMbid: artist.mbid,
      trackName: sharedTrack.title,
      albumName: partialAlbum.title,
      albumMbid: partialAlbumMbid,
      trackMbid: sharedTrack.mbid,
    },
    { libraryTrackId: sharedTrack.id },
  );
  assert.ok("monitored" in onPartial && onPartial.monitored === true, JSON.stringify(onPartial));
  assert.equal(onPartial.queued, true);
  const partialJob = getJob(onPartial.jobId);
  assert.equal(partialJob.albumMbid, partialAlbumMbid);
  assert.equal(partialJob.trackMbid, sharedTrack.mbid);

  const standaloneJobId = downloadTracker.addJob(
    {
      artistName: artist.name,
      trackName: sharedTrack.title,
      trackMbid: sharedTrack.mbid,
    },
    "library",
  );
  assert.ok(standaloneJobId != null);

  const unownedAlbumMbid = "eeeeeeee-eeee-4eee-8eee-000000000102";
  const onUnownedAlbum = await requestLibraryTrack({
    artistName: artist.name,
    artistMbid: artist.mbid,
    trackName: sharedTrack.title,
    albumName: "Compilation Release",
    albumMbid: unownedAlbumMbid,
    trackMbid: sharedTrack.mbid,
  });
  assert.ok(
    "jobId" in onUnownedAlbum &&
      onUnownedAlbum.queued === true &&
      !("alreadyQueued" in onUnownedAlbum),
    JSON.stringify(onUnownedAlbum),
  );
  const unownedJob = getJob(onUnownedAlbum.jobId);
  assert.equal(unownedJob.albumMbid, unownedAlbumMbid);
  assert.equal(unownedJob.trackMbid, sharedTrack.mbid);
  assert.notEqual(unownedJob.id, partialJob.id);
  assert.notEqual(unownedJob.id, standaloneJobId);

  const readOnlyAlbumMbid = "eeeeeeee-eeee-4eee-8eee-000000000103";
  const readOnlyAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: `release-group:${readOnlyAlbumMbid}`,
    mbid: readOnlyAlbumMbid,
    releaseGroupMbid: readOnlyAlbumMbid,
    artistId: artist.id,
    title: "Read Only Release",
    metadata: { monitored: false },
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: readOnlyAlbum.id,
    trackId: sharedTrack.id,
    trackNumber: 1,
  });

  const onReadOnlyAlbum = await requestLibraryTrack(
    {
      artistName: artist.name,
      artistMbid: artist.mbid,
      trackName: sharedTrack.title,
      albumName: readOnlyAlbum.title,
      albumMbid: readOnlyAlbumMbid,
      trackMbid: sharedTrack.mbid,
    },
    { libraryTrackId: sharedTrack.id },
  );
  assert.ok(
    "jobId" in onReadOnlyAlbum &&
      onReadOnlyAlbum.queued === true &&
      !("monitored" in onReadOnlyAlbum),
    JSON.stringify(onReadOnlyAlbum),
  );
  const readOnlyJob = getJob(onReadOnlyAlbum.jobId);
  assert.equal(readOnlyJob.albumMbid, readOnlyAlbumMbid);
  assert.equal(readOnlyJob.trackMbid, sharedTrack.mbid);
});

test("unmonitoring a shared recording on one album leaves the same recording monitored on another album", async () => {
  const {
    artist,
    album: studioAlbum,
    albumMbid: studioAlbumMbid,
    tracks,
    jobIds,
  } = await createAlbum({
    tracks: ["pending"],
  });
  const sharedTrack = requireFixture(tracks[0]);

  const compilationMbid = "ffffffff-ffff-4fff-8fff-000000000303";
  const compilation = libraryStore.upsertLibraryAlbum({
    identityKey: `release-group:${compilationMbid}`,
    mbid: compilationMbid,
    releaseGroupMbid: compilationMbid,
    artistId: artist.id,
    title: "Greatest Hits",
    metadata: { monitored: true },
  });
  managementStore.setLibraryManagement({
    entityKind: "album",
    entityId: compilation.id,
    monitorMode: "monitored",
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: compilation.id,
    trackId: sharedTrack.id,
    trackNumber: 1,
  });
  const compilationJobId = downloadTracker.addJob(
    {
      artistName: artist.name,
      trackName: sharedTrack.title,
      albumName: compilation.title,
      albumMbid: compilationMbid,
      trackMbid: sharedTrack.mbid,
    },
    "library",
  );
  assert.ok(compilationJobId != null);

  const result = await libraryManager.setTrackMonitoring(sharedTrack.id, {
    monitored: false,
    albumId: compilation.id,
  });
  assert.ok(!("error" in result), JSON.stringify(result));
  assert.equal(result.monitored, false);
  assert.equal(getJob(compilationJobId).status, "cancelled");
  assert.equal(getJob(jobIds[0]).status, "pending");

  const compilationTracks = libraryManager.getTracks(compilation.id);
  const studioTracks = libraryManager.getTracks(studioAlbum.id);
  assert.equal(compilationTracks[0]?.monitored, false);
  assert.equal(studioTracks[0]?.monitored, true);

  const albumOff = await libraryManager.setAlbumMonitoring(compilation.id, { monitored: false });
  assert.ok(!("error" in albumOff), JSON.stringify(albumOff));
  assert.equal(libraryManager.getTracks(studioAlbum.id)[0]?.monitored, true);
  assert.equal(getJob(jobIds[0]).status, "pending");

  const remonitored = await libraryManager.setTrackMonitoring(sharedTrack.id, {
    monitored: true,
    albumId: compilation.id,
  });
  assert.ok(!("error" in remonitored), JSON.stringify(remonitored));
  assert.equal(libraryManager.getTracks(compilation.id)[0]?.monitored, true);
  assert.equal(libraryManager.getTracks(studioAlbum.id)[0]?.monitored, true);
  assert.equal(albumJobs(studioAlbumMbid).filter((job) => job.status === "pending").length, 1);
  assert.equal(albumJobs(compilationMbid).filter((job) => job.status === "pending").length, 1);
});

test("unmonitoring a shared recording on one album keeps the other album's file eligible for upgrades", async () => {
  const { indexUnmonitoredJobs } = await import("../../backend/services/unmonitoredJobs.ts");
  const {
    artist,
    album: studioAlbum,
    tracks,
    filePaths,
  } = await createAlbum({
    tracks: ["available"],
  });
  const sharedTrack = requireFixture(tracks[0]);
  const studioFilePath = requireFixture(filePaths[0]);

  const compilationMbid = "ffffffff-ffff-4fff-8fff-000000000304";
  const compilation = libraryStore.upsertLibraryAlbum({
    identityKey: `release-group:${compilationMbid}`,
    mbid: compilationMbid,
    releaseGroupMbid: compilationMbid,
    artistId: artist.id,
    title: "Compilation",
    metadata: { monitored: true },
  });
  managementStore.setLibraryManagement({
    entityKind: "album",
    entityId: compilation.id,
    monitorMode: "monitored",
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: compilation.id,
    trackId: sharedTrack.id,
    trackNumber: 1,
  });
  const compilationFilePath = path.join(isolatedState.dataDir, "compilation-304", "1.flac");
  await fs.mkdir(path.dirname(compilationFilePath), { recursive: true });
  await fs.writeFile(compilationFilePath, "audio");
  libraryStore.upsertLibraryMediaFile({
    scanId: undefined,
    trackId: sharedTrack.id,
    albumId: compilation.id,
    source: "aurral",
    path: compilationFilePath,
  });

  const result = await libraryManager.setTrackMonitoring(sharedTrack.id, {
    monitored: false,
    albumId: compilation.id,
  });
  assert.ok(!("error" in result), JSON.stringify(result));

  const isUnmonitored = indexUnmonitoredJobs([
    { finalPath: studioFilePath, albumMbid: studioAlbum.mbid, trackMbid: sharedTrack.mbid },
    { finalPath: compilationFilePath, albumMbid: compilationMbid, trackMbid: sharedTrack.mbid },
  ]);
  assert.equal(
    isUnmonitored({
      finalPath: studioFilePath,
      albumMbid: studioAlbum.mbid,
      trackMbid: sharedTrack.mbid,
    }),
    false,
  );
  assert.equal(
    isUnmonitored({
      finalPath: compilationFilePath,
      albumMbid: compilationMbid,
      trackMbid: sharedTrack.mbid,
    }),
    true,
  );
});

function getJob(id: Parameters<typeof downloadTracker.getJob>[0]) {
  const job = downloadTracker.getJob(id);
  assert.ok(job, `Expected download job ${id}`);
  return job;
}
