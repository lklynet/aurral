import * as v from "valibot";
import { requireFixture } from "../playlists/fixtures.ts";
import { test, beforeAll, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { utcDay } from "../../lib/releaseDate.ts";

const [
  isolatedState,
  { db },
  { dbOps },
  libraryStore,
  managementStore,
  { downloadTracker },
  { downloadWorker },
  { libraryManager },
  { getLibraryForAlbumIds },
  { recordMissingTrackSearch },
  { runMissingTrackSearch },
  { SCHEDULES },
  { systemTaskSchema },
  { processSystemTask },
  { scanMusicRoot },
] = await setupIsolatedBackend(
  "aurral-missing-track-search",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/libraryManagementStore.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
  () => import("../../backend/services/libraryManager.ts"),
  () => import("../../backend/services/libraryQueryService.ts"),
  () => import("../../backend/services/aurralHistoryService.ts"),
  () => import("../../backend/services/missingTrackSearch.ts"),
  () => import("../../backend/services/jobs/schedules.ts"),
  () => import("../../backend/services/jobs/systemTasks.ts"),
  () => import("../../backend/services/systemTaskWorker.ts"),
  () => import("../../backend/services/libraryFileScanner.ts"),
);

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
let sequence = 0;

function atTime<T>(now: number, create: () => T) {
  vi.useFakeTimers({ toFake: ["Date"], now: now });
  try {
    return create();
  } finally {
    vi.useRealTimers();
  }
}

function addTrackJob({
  artist,
  album,
  albumMbid,
  track,
  trackMbid,
  state,
}: {
  artist: ReturnType<typeof libraryStore.upsertLibraryArtist>;
  album: ReturnType<typeof libraryStore.upsertLibraryAlbum>;
  albumMbid: string | null;
  track: ReturnType<typeof libraryStore.upsertLibraryTrack>;
  trackMbid: string;
  state: string;
}) {
  const jobId = downloadTracker.addJob(
    {
      artistName: artist.name,
      trackName: track.title,
      albumName: album.title,
      albumMbid,
      trackMbid,
    },
    "library",
  );
  assert.ok(jobId != null);
  if (state === "failed") downloadTracker.setFailed(jobId, "No matching source result");
  if (state === "cancelled") downloadTracker.setCancelled(jobId);
  if (state === "blocked") downloadTracker.setBlocked(jobId, "Blocked for review");
  return jobId;
}

const albumMode = (monitored: boolean, requested: boolean) => {
  if (!requested) return null;
  return monitored ? "monitored" : "unmonitored";
};

function createAlbum({
  monitored = true,
  artistMode = null,
  lastSearchedAt = null,
  jobsAt = Date.now() - 10 * DAY_MS,
  tracks = ["missing"],
  withMbid = true,
  requested = true,
  releaseDate = null,
}: {
  monitored?: boolean;
  artistMode?: string | null;
  lastSearchedAt?: number | null;
  jobsAt?: number;
  tracks?: string[];
  withMbid?: boolean;
  requested?: boolean;
  releaseDate?: string | null;
} = {}) {
  sequence += 1;
  const suffix = String(sequence).padStart(12, "0");
  const artistMbid = `bbbbbbbb-bbbb-4bbb-8bbb-${suffix}`;
  const albumMbid = withMbid ? `cccccccc-cccc-4ccc-8ccc-${suffix}` : null;
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: `mbid:${artistMbid}`,
    mbid: artistMbid,
    name: `Search Artist ${sequence}`,
  });
  if (artistMode) {
    managementStore.setLibraryManagement({
      entityKind: "artist",
      entityId: artist.id,
      monitorMode: artistMode,
    });
  }
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: albumMbid ? `release-group:${albumMbid}` : `album:search-album-${sequence}`,
    mbid: albumMbid,
    releaseGroupMbid: albumMbid,
    artistId: artist.id,
    title: `Search Album ${sequence}`,
    releaseDate,
  });
  managementStore.setLibraryManagement({
    entityKind: "album",
    entityId: album.id,
    monitorMode: albumMode(monitored, requested),
  });
  if (lastSearchedAt != null) {
    db.prepare(
      "UPDATE library_management SET last_missing_search_at = ? WHERE entity_kind = 'album' AND entity_id = ?",
    ).run(lastSearchedAt, album.id);
  }
  const jobIds: string[] = [];
  return atTime(jobsAt, () => {
    const albumTracks = tracks.map((state, index) => {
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
        libraryStore.upsertLibraryMediaFile({
          scanId: undefined,
          trackId: track.id,
          albumId: album.id,
          source: "aurral",
          path: path.join(isolatedState.dataDir, `album-${sequence}`, `${index + 1}.flac`),
        });
      } else if (state !== "missing") {
        jobIds[index] = addTrackJob({ artist, album, albumMbid, track, trackMbid, state });
      }
      return { ...track, mbid: trackMbid };
    });
    if (!monitored) for (const track of albumTracks) setTrackMonitored(track.id, false);
    return { artist, album, albumMbid, tracks: albumTracks, jobIds };
  });
}

const searchTime = (albumId: number) =>
  db
    .prepare<
      unknown[],
      {
        last_missing_search_at: import("../../backend/db/rows.ts").LibraryManagementRow["last_missing_search_at"];
      }
    >(
      "SELECT last_missing_search_at FROM library_management WHERE entity_kind = 'album' AND entity_id = ?",
    )
    .get(albumId)?.last_missing_search_at ?? null;

const trackMonitored = (trackId: number) =>
  db
    .prepare<
      unknown[],
      { monitored: import("../../backend/db/rows.ts").LibraryAlbumTracksRow["monitored"] }
    >("SELECT MAX(monitored) AS monitored FROM library_album_tracks WHERE track_id = ?")
    .get(trackId)?.monitored;

const setTrackMonitored = (trackId: number, monitored: boolean) =>
  db
    .prepare("UPDATE library_album_tracks SET monitored = ? WHERE track_id = ?")
    .run(monitored ? 1 : 0, trackId);

const albumJobs = (albumMbid: string | null) =>
  downloadTracker.getAll().filter((job) => job.albumMbid === albumMbid);

const albumActivity = (albumId: number) =>
  dbOps.getAurralHistory({ limit: 500 }).filter((entry) => entry.metadata?.albumId === albumId);

function setDownloadSourceConfigured(configured: boolean) {
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      ...settings.integrations,
      slskd: configured
        ? { enabled: true, url: "http://127.0.0.1:9", apiKey: "test-key" }
        : { enabled: false },
      ytdlp: { enabled: false },
    },
  });
}

const originalSettings = dbOps.getSettings();
const originalWorkerStart = downloadWorker.start;

beforeAll(() => {
  setDownloadSourceConfigured(true);
  downloadWorker.start = async () => {};
});

beforeEach(() => {
  downloadTracker.clearAll();
  db.prepare("DELETE FROM library_management").run();
  db.prepare("DELETE FROM library_media_files").run();
  db.prepare("DELETE FROM library_album_tracks").run();
  db.prepare("DELETE FROM library_albums").run();
  db.prepare("DELETE FROM library_tracks").run();
  db.prepare("DELETE FROM library_artists").run();
  managementStore.invalidateLibraryManagementCache();
});

afterAll(async () => {
  downloadWorker.start = originalWorkerStart;
  dbOps.updateSettings(originalSettings);
  await cleanupIsolatedState(isolatedState);
});

test("a failed standalone Library request retries the same job a day after each failure", async () => {
  const track = { artistName: "Slowdive", trackName: "Spanish Air", albumMbid: "just-for-a-day" };
  const id = requireFixture(
    downloadTracker.addJob(track, "library", {
      cause: { kind: "request", playlistId: null },
    }),
  );
  atTime(Date.now() - DAY_MS, () => downloadTracker.setFailed(id, "No match"));

  await runMissingTrackSearch();
  assert.equal(downloadTracker.getJob(id)?.status, "pending");
  assert.equal(downloadTracker.getJob(id)?.retryCycle, true);
  downloadTracker.setFailed(id, "Still missing");
  await runMissingTrackSearch();
  assert.equal(downloadTracker.getJob(id)?.status, "failed");
  assert.equal(downloadTracker.getAll().length, 1);
});

test("standalone retries respect cancellations, later requests, existing files and opt-outs", async () => {
  const album = createAlbum({ tracks: ["available", "missing", "missing"], monitored: false });
  const request = (trackName: string, trackMbid?: string, albumMbid?: string | null) =>
    requireFixture(
      downloadTracker.addJob(
        { artistName: album.artist.name, trackName, trackMbid, albumMbid },
        "library",
        { cause: { kind: "request", playlistId: null } },
      ),
    );
  setTrackMonitored(requireFixture(album.tracks[0]).id, true);
  const due = atTime(Date.now() - 2 * DAY_MS, () => {
    assert.ok(downloadTracker.setCancelled(request("Cancelled")));
    const failed = [
      request("Replaced"),
      request("Repeated"),
      request("Track 1", requireFixture(album.tracks[0]).mbid),
      request("Track 2", undefined, album.albumMbid),
      request("Track 3", requireFixture(album.tracks[2]).mbid),
      request("Repeated"),
    ];
    for (const id of failed) downloadTracker.setFailed(id, "No match");
    return failed.at(-1);
  });
  assert.ok(downloadTracker.setCancelled(request("Replaced")));

  await runMissingTrackSearch();
  assert.deepEqual(
    downloadTracker.getByStatus("pending").map((job) => job.id),
    [due],
  );
});

test("a due album gets its failed and missing tracks queued and an Activity entry", async () => {
  const { album, albumMbid, tracks, jobIds } = createAlbum({
    tracks: ["failed", "missing", "available"],
  });
  const startedAt = Date.now();

  const searched = await runMissingTrackSearch();

  assert.equal(searched, 1);
  assert.equal(getJob(jobIds[0]).status, "pending");
  assert.equal(
    albumJobs(albumMbid).find((job) => job.trackMbid === requireFixture(tracks[1]).mbid)?.status,
    "pending",
  );
  assert.equal(
    albumJobs(albumMbid).some((job) => job.trackMbid === requireFixture(tracks[2]).mbid),
    false,
  );
  assert.deepEqual(
    albumJobs(albumMbid).map((job) => job.cause?.kind),
    ["missing", "missing"],
  );
  const searchedAt = searchTime(album.id);
  assert.ok(searchedAt !== null && searchedAt >= startedAt);
  assert.equal(albumActivity(album.id).length, 1);
});

test("repeated searches of an album keep one Activity entry", () => {
  const { album, artist } = createAlbum();
  const search = (queuedTrackCount: number) =>
    recordMissingTrackSearch({
      albumId: album.id,
      albumName: album.title,
      artistName: artist.name,
      artistMbid: artist.mbid!,
      queuedTrackCount,
    });

  search(2);
  search(1);

  const entries = albumActivity(album.id);
  assert.equal(entries.length, 1);
  assert.equal(requireFixture(entries[0]).metadata!.queuedTrackCount, 1);
});

test("an album searched within the interval waits while an older search is due", async () => {
  const recent = createAlbum({ lastSearchedAt: Date.now() - HOUR_MS });
  const stale = createAlbum({ lastSearchedAt: Date.now() - 2 * DAY_MS });
  const recentSearchTime = searchTime(recent.album.id);

  const searched = await runMissingTrackSearch();

  assert.equal(searched, 1);
  assert.equal(albumJobs(recent.albumMbid).length, 0);
  assert.equal(searchTime(recent.album.id), recentSearchTime);
  assert.equal(albumJobs(stale.albumMbid).length, 1);
});

test("an album waits a full interval after its last download attempt", async () => {
  const justFailed = createAlbum({ tracks: ["failed"], jobsAt: Date.now() - HOUR_MS });
  const failedLongAgo = createAlbum({ tracks: ["failed"], jobsAt: Date.now() - 2 * DAY_MS });

  const searched = await runMissingTrackSearch();

  assert.equal(searched, 1);
  assert.equal(getJob(justFailed.jobIds[0]).status, "failed");
  assert.equal(searchTime(justFailed.album.id), null);
  assert.equal(getJob(failedLongAgo.jobIds[0]).status, "pending");
});

test("a run searches every due album and leaves complete albums alone", async () => {
  const complete = [
    createAlbum({ tracks: ["available"] }),
    createAlbum({ tracks: ["available", "available"] }),
  ];
  const due = Array.from({ length: 30 }, (_, index) =>
    createAlbum({ lastSearchedAt: Date.now() - (60 - index) * DAY_MS }),
  );

  const searched = await runMissingTrackSearch();

  assert.equal(searched, due.length);
  for (const album of due) assert.equal(albumJobs(album.albumMbid).length, 1);
  for (const album of complete) assert.equal(searchTime(album.album.id), null);
});

test("an album is due once its full interval has passed", async () => {
  const due = createAlbum({ lastSearchedAt: Date.now() - DAY_MS - 60 * 1000 });
  const almostDue = createAlbum({ lastSearchedAt: Date.now() - DAY_MS + 30 * 60 * 1000 });

  const searched = await runMissingTrackSearch();

  assert.equal(searched, 1);
  assert.equal(albumJobs(due.albumMbid).length, 1);
  assert.equal(albumJobs(almostDue.albumMbid).length, 0);
});

test("only Aurral albums someone asked for with monitored missing tracks and no cancelled or active downloads are searched", async () => {
  const unmonitored = createAlbum({ monitored: false });
  const scannedNotRequested = createAlbum({ requested: false });
  const singleFromPlaylist = createAlbum({ monitored: false, tracks: ["missing", "missing"] });
  setTrackMonitored(requireFixture(singleFromPlaylist.tracks[0]).id, true);
  const downloading = createAlbum({ tracks: ["pending", "missing"] });
  const cancelledByUser = createAlbum({ tracks: ["cancelled", "failed"] });
  const waitingForReview = createAlbum({ tracks: ["blocked", "available"] });
  const withoutMbid = createAlbum({ withMbid: false });
  const underUnmonitoredArtist = createAlbum({ artistMode: "none" });

  const searched = await runMissingTrackSearch();

  assert.equal(searched, 2);
  assert.equal(albumJobs(underUnmonitoredArtist.albumMbid).length, 1);
  assert.deepEqual(
    albumJobs(singleFromPlaylist.albumMbid).map((job) => job.trackMbid),
    [requireFixture(singleFromPlaylist.tracks[0]).mbid],
  );
  for (const skipped of [
    unmonitored,
    scannedNotRequested,
    downloading,
    cancelledByUser,
    waitingForReview,
    withoutMbid,
  ]) {
    assert.equal(searchTime(skipped.album.id), null);
  }
  assert.equal(albumJobs(unmonitored.albumMbid).length, 0);
  assert.equal(albumJobs(scannedNotRequested.albumMbid).length, 0);
  assert.equal(albumJobs(downloading.albumMbid).length, 1);
  assert.deepEqual(
    albumJobs(cancelledByUser.albumMbid)
      .map((job) => job.status)
      .sort(),
    ["cancelled", "failed"],
  );
  assert.deepEqual(
    albumJobs(waitingForReview.albumMbid).map((job) => job.status),
    ["blocked"],
  );
  assert.equal(
    downloadTracker.getAll().some((job) => job.albumMbid == null),
    false,
  );
});

test("a track whose only file belongs to another album still counts as missing", async () => {
  const needsTrack = createAlbum({ tracks: ["missing"] });
  const otherAlbum = createAlbum({ tracks: ["available"] });
  const sharedTrack = requireFixture(needsTrack.tracks[0]);
  libraryStore.linkLibraryAlbumTrack({
    albumId: otherAlbum.album.id,
    trackId: sharedTrack.id,
    trackNumber: 2,
  });
  libraryStore.upsertLibraryMediaFile({
    scanId: undefined,
    trackId: sharedTrack.id,
    albumId: otherAlbum.album.id,
    source: "aurral",
    path: path.join(isolatedState.dataDir, "shared", "single.flac"),
  });

  const searched = await runMissingTrackSearch();

  assert.equal(searched, 1);
  assert.equal(albumJobs(needsTrack.albumMbid).length, 1);
  assert.equal(albumJobs(otherAlbum.albumMbid).length, 0);
});

test("an album is searched even when its artist row id matches another artist's name", async () => {
  const { artist, albumMbid } = createAlbum();
  libraryStore.upsertLibraryArtist({
    identityKey: "name:artist-id-collision",
    name: String(artist.id),
  });

  assert.equal(await runMissingTrackSearch(), 1);
  assert.equal(albumJobs(albumMbid).length, 1);
});

test("the search skips an unmonitored track and still queues the album's other missing tracks", async () => {
  const { albumMbid, tracks, jobIds } = createAlbum({ tracks: ["missing", "failed", "missing"] });
  setTrackMonitored(requireFixture(tracks[0]).id, false);

  assert.equal(await runMissingTrackSearch(), 1);

  assert.equal(
    albumJobs(albumMbid).some((job) => job.trackMbid === requireFixture(tracks[0]).mbid),
    false,
  );
  assert.equal(getJob(jobIds[1]).status, "pending");
  assert.equal(
    albumJobs(albumMbid).find((job) => job.trackMbid === requireFixture(tracks[2]).mbid)?.status,
    "pending",
  );
});

test("an album whose only missing tracks are unmonitored is not due", async () => {
  const { album, albumMbid, tracks } = createAlbum({ tracks: ["missing", "available"] });
  setTrackMonitored(requireFixture(tracks[0]).id, false);

  assert.equal(await runMissingTrackSearch(), 0);
  assert.equal(albumJobs(albumMbid).length, 0);
  assert.equal(searchTime(album.id), null);
});

test("the search never queues a track MusicBrainz titles [unknown], and an album missing only those is not due", async () => {
  const retitle = (trackId: number) =>
    db.prepare("UPDATE library_tracks SET title = '[unknown]' WHERE id = ?").run(trackId);
  const { albumMbid, tracks, jobIds } = createAlbum({ tracks: ["failed", "missing", "missing"] });
  retitle(requireFixture(tracks[0]).id);
  retitle(requireFixture(tracks[1]).id);
  const untitled = createAlbum({ tracks: ["missing", "available"] });
  retitle(requireFixture(untitled.tracks[0]).id);

  assert.equal(await runMissingTrackSearch(), 1);

  assert.equal(getJob(jobIds[0]).status, "failed");
  assert.equal(
    albumJobs(albumMbid).some((job) => job.trackMbid === requireFixture(tracks[1]).mbid),
    false,
  );
  assert.equal(
    albumJobs(albumMbid).find((job) => job.trackMbid === requireFixture(tracks[2]).mbid)?.status,
    "pending",
  );
  assert.equal(albumJobs(untitled.albumMbid).length, 0);
  assert.equal(searchTime(untitled.album.id), null);
});

test("Retry skips unmonitored tracks, and turning an album back on monitors all of its tracks", async () => {
  const retried = createAlbum({ tracks: ["missing", "missing"] });
  setTrackMonitored(requireFixture(retried.tracks[0]).id, false);
  await libraryManager.addAlbum(
    retried.artist.id,
    requireFixture(retried.albumMbid),
    retried.album.title,
  );
  assert.deepEqual(
    albumJobs(retried.albumMbid).map((job) => job.trackMbid),
    [requireFixture(retried.tracks[1]).mbid],
  );

  const toggled = createAlbum({ tracks: ["missing", "missing"] });
  setTrackMonitored(requireFixture(toggled.tracks[1]).id, false);
  await libraryManager.setAlbumMonitoring(toggled.album.id, { monitored: false });
  await libraryManager.setAlbumMonitoring(toggled.album.id, { monitored: true });
  assert.deepEqual(
    albumJobs(toggled.albumMbid)
      .map((job) => job.trackMbid)
      .sort(),
    toggled.tracks.map((track) => track.mbid).sort(),
  );
  assert.deepEqual(
    toggled.tracks.map((track) => trackMonitored(track.id)),
    [1, 1],
  );
});

test("a library rescan keeps a track unmonitored, and the Library reports it", () => {
  const { album, artist, tracks } = createAlbum({ tracks: ["missing", "missing"] });
  setTrackMonitored(requireFixture(tracks[0]).id, false);

  libraryStore.upsertLibraryTrack({
    identityKey: `recording:${requireFixture(tracks[0]).mbid}`,
    mbid: requireFixture(tracks[0]).mbid,
    title: requireFixture(tracks[0]).title,
    artistName: artist.name,
    metadata: { rescanned: true },
  });

  const library = getLibraryForAlbumIds({ ids: [album.id] });
  const monitoredById = new Map(library.tracks.map((track) => [track.id, track.monitored]));
  assert.equal(monitoredById.get(requireFixture(tracks[0]).id), false);
  assert.equal(monitoredById.get(requireFixture(tracks[1]).id), true);
});

test("scanning an album's downloaded file keeps the album monitored and searched", async () => {
  const { artist, album, albumMbid, tracks } = createAlbum({ tracks: ["missing", "missing"] });
  const root = path.join(isolatedState.dataDir, `scan-${album.id}`);
  const filePath = path.join(root, artist.name, album.title, "01 Track 1.flac");
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, "audio");

  await scanMusicRoot({
    rootPath: root,
    source: "aurral",
    filePaths: [filePath],
    metadataReader: async () => ({
      common: {
        albumArtist: artist.name,
        artist: artist.name,
        album: album.title,
        title: requireFixture(tracks[0]).title,
        trackNumber: 1,
        trackTotal: 2,
        mbAlbumArtistId: artist.mbid ? [artist.mbid] : [],
        mbReleaseGroupId: albumMbid ?? undefined,
        mbRecordingId: requireFixture(tracks[0]).mbid ?? undefined,
      },
      format: {},
    }),
  });

  assert.equal(await runMissingTrackSearch(), 1);
  assert.deepEqual(
    albumJobs(albumMbid).map((job) => job.trackMbid),
    [requireFixture(tracks[1]).mbid],
  );
  assert.equal(getLibraryForAlbumIds({ ids: [album.id] }).albums[0]?.monitored, true);
});

test("searching an album leaves cancelled tracks alone, including an older cancelled job", async () => {
  const { artist, album, albumMbid, tracks, jobIds } = createAlbum({
    tracks: ["cancelled", "missing", "missing"],
  });
  const track = requireFixture(tracks[1]);
  const secondTrack = { artist, album, albumMbid, track, trackMbid: track.mbid };
  const olderCancelled = atTime(Date.now() - 5 * DAY_MS, () =>
    addTrackJob({ ...secondTrack, state: "cancelled" }),
  );
  const newerFailed = addTrackJob({ ...secondTrack, state: "failed" });

  const result = await libraryManager.searchAlbumMissingTracks(album.id);

  assert.equal(getJob(jobIds[0]).status, "cancelled");
  assert.equal(getJob(olderCancelled).status, "cancelled");
  assert.equal(getJob(newerFailed).status, "pending");
  assert.equal(
    albumJobs(albumMbid).find((job) => job.trackMbid === requireFixture(tracks[2]).mbid)?.status,
    "pending",
  );
  assert.ok(!("error" in result), JSON.stringify(result));
  assert.equal(result.queuedTrackCount, 2);
});

test("searching an album keeps its tracks in the Library when a playlist started them", async () => {
  const { album, jobIds } = createAlbum({ tracks: ["blocked", "failed"] });
  for (const jobId of jobIds) downloadTracker.setStartedByPlaylist(jobId, "playlist");

  await libraryManager.searchAlbumMissingTracks(album.id);

  assert.deepEqual(
    jobIds.map((jobId) => getJob(jobId).startedByPlaylist),
    [null, null],
  );
});

test("searching an album after it was unmonitored queues nothing", async () => {
  const { album, albumMbid, jobIds } = createAlbum({ tracks: ["failed", "missing"] });
  await libraryManager.setAlbumMonitoring(album.id, { monitored: false });

  await libraryManager.searchAlbumMissingTracks(album.id);

  assert.equal(getJob(jobIds[0]).status, "failed");
  assert.equal(albumJobs(albumMbid).length, 1);
});

test("an album is searched again once a day has passed since its last search", async () => {
  const withinDay = createAlbum({ lastSearchedAt: Date.now() - 12 * HOUR_MS });
  const pastDay = createAlbum({ lastSearchedAt: Date.now() - 2 * DAY_MS });

  assert.equal(await runMissingTrackSearch(), 1);
  assert.equal(albumJobs(withinDay.albumMbid).length, 0);
  assert.equal(albumJobs(pastDay.albumMbid).length, 1);
});

test("without a download source nothing is queued or marked as searched", async () => {
  const { album, albumMbid } = createAlbum();
  setDownloadSourceConfigured(false);
  try {
    assert.equal(await runMissingTrackSearch(), 0);
  } finally {
    setDownloadSourceConfigured(true);
  }

  assert.equal(albumJobs(albumMbid).length, 0);
  assert.equal(searchTime(album.id), null);
});

test("an album asked for before it comes out waits, then is searched once when it comes out", async () => {
  const releasedAt = Date.now() + 30 * DAY_MS;
  const { artist, album, albumMbid } = createAlbum({
    releaseDate: utcDay(releasedAt),
    tracks: ["missing", "missing"],
  });
  try {
    await libraryManager.addAlbum(artist.id, requireFixture(albumMbid), album.title, {});
    assert.equal(albumJobs(albumMbid).length, 0);
    const status = libraryManager.getAlbumStatus(album.id);
    assert.ok(!("error" in status), JSON.stringify(status));
    assert.equal(status.status, "unreleased");
    assert.equal(await runMissingTrackSearch(), 0);

    vi.useFakeTimers({ toFake: ["Date"], now: releasedAt });
    assert.equal(await runMissingTrackSearch(), 1);
    assert.equal(albumJobs(albumMbid).length, 2);
    for (const job of albumJobs(albumMbid)) downloadTracker.setFailed(job.id, "Not found");

    vi.setSystemTime(releasedAt + HOUR_MS);
    assert.equal(await runMissingTrackSearch(), 0);
  } finally {
    vi.useRealTimers();
  }
});

test("the scheduled system task searches due albums", async () => {
  const scheduled = SCHEDULES.find((schedule) => schedule.name === "aurral-missing-track-search");
  assert.ok(scheduled, "the missing-track search has a schedule");
  const { albumMbid } = createAlbum({ tracks: ["failed", "missing"] });

  await processSystemTask(v.parse(systemTaskSchema, scheduled.payload));

  assert.deepEqual(
    albumJobs(albumMbid).map((job) => job.status),
    ["pending", "pending"],
  );
});

function listedTrack(id: string, recordingId: string, title: string, trackPosition: number) {
  return {
    id,
    recordingId,
    oldRecordingIds: [],
    title,
    trackNumber: trackPosition,
    trackPosition,
    mediumNumber: 1,
    durationMs: null,
    artistId: null,
  };
}

test("listing tracks or switching edition on an unwatched single-track album never watches or searches missing tracks", async () => {
  const artistMbid = "eeeeeeee-eeee-4eee-8eee-000000000001";
  const albumMbid = "eeeeeeee-eeee-4eee-8eee-000000000002";
  const recOwned = "eeeeeeee-eeee-4eee-8eee-100000000001";
  const recMissingA = "eeeeeeee-eeee-4eee-8eee-100000000002";
  const recMissingB = "eeeeeeee-eeee-4eee-8eee-100000000003";
  const root = path.join(isolatedState.dataDir, "single-track-edition");
  const filePath = path.join(root, "yuyoyuppe", "Story of Hope", "01 Story of Hope.flac");
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, "audio");

  await scanMusicRoot({
    rootPath: root,
    source: "aurral",
    filePaths: [filePath],
    metadataEnricher: () => ({
      artistMbid,
      albumMbid,
      trackMbid: recOwned,
    }),
    metadataReader: async () => ({
      common: {
        albumArtist: "yuyoyuppe",
        artist: "yuyoyuppe",
        album: "Story of Hope",
        title: "Story of Hope",
        trackNumber: 1,
        trackTotal: 2,
        mbAlbumArtistId: [artistMbid],
        mbReleaseGroupId: albumMbid,
        mbRecordingId: recOwned,
      },
      format: {},
    }),
  });

  const albumId = db
    .prepare<[string], number>("SELECT id FROM library_albums WHERE release_group_mbid = ?")
    .pluck()
    .get(albumMbid);
  assert.ok(albumId != null);

  libraryStore.storeLibraryAlbumTrackList(albumId, {
    release: {
      id: "standard-release",
      title: "Story of Hope",
      tracks: [
        listedTrack("t1", recOwned, "Story of Hope", 1),
        listedTrack("t2", recMissingA, "ALONE", 2),
      ],
    },
  });

  libraryStore.chooseLibraryAlbumEdition(
    albumId,
    {
      id: "pseudo-release",
      title: "Story of Hope",
      tracks: [
        listedTrack("p1", recOwned, "Story of Hope", 1),
        listedTrack("p2", recMissingA, "ALONE", 2),
        listedTrack("p3", recMissingB, "The last 8 bars", 3),
      ],
    },
    "standard",
  );

  const meta = JSON.parse(
    String(
      db
        .prepare<[number], string>("SELECT metadata_json FROM library_albums WHERE id = ?")
        .pluck()
        .get(albumId),
    ),
  ) as Record<string, unknown>;
  assert.notEqual(meta.trackListComplete, true);
  assert.equal(meta.requestedRelease, "pseudo-release");
  assert.equal(
    libraryStore.storeLibraryAlbumTrackList(albumId, {
      release: {
        id: "stale-standard-release",
        title: "Stale Title",
        tracks: [listedTrack("s1", recOwned, "Story of Hope", 1)],
      },
      basis: "stale-scan",
    }),
    false,
  );
  assert.equal(
    db
      .prepare<[number], string>(
        "SELECT json_extract(metadata_json, '$.trackList.release') FROM library_albums WHERE id = ?",
      )
      .pluck()
      .get(albumId),
    "pseudo-release",
  );

  const monitoredByTitle = db
    .prepare<[number], { title: string; monitored: number }>(
      `SELECT track.title, link.monitored
       FROM library_album_tracks AS link
       JOIN library_tracks AS track ON track.id = link.track_id
       WHERE link.album_id = ?
       ORDER BY link.track_number`,
    )
    .all(albumId);
  assert.deepEqual(monitoredByTitle, [
    { title: "Story of Hope", monitored: 1 },
    { title: "ALONE", monitored: 0 },
    { title: "The last 8 bars", monitored: 0 },
  ]);

  assert.equal(await runMissingTrackSearch(), 0);
  assert.equal(albumJobs(albumMbid).length, 0);

  const requestedSingle = await libraryManager.monitorTrack({
    trackMbid: recMissingA,
    albumMbid,
    albumName: "Story of Hope",
  });
  assert.ok(requestedSingle && requestedSingle.queuedJobIds.length === 1);
  const singleJobId = requireFixture(requestedSingle.queuedJobIds[0]);
  assert.equal(getJob(singleJobId).requestGroupId, null);
  atTime(Date.now() - 2 * DAY_MS, () => downloadTracker.setFailed(singleJobId, "No match"));

  assert.equal(await runMissingTrackSearch(), 1);
  assert.equal(getJob(singleJobId).status, "pending");
  assert.deepEqual(
    albumJobs(albumMbid).map((job) => job.trackMbid),
    [recMissingA],
  );

  const staleAutoJobId = requireFixture(
    downloadTracker.addJob(
      {
        artistName: "yuyoyuppe",
        trackName: "The last 8 bars",
        albumName: "Story of Hope",
        albumMbid,
        trackMbid: recMissingB,
        requestGroupId: "stale-auto-group",
      },
      "library",
      { requestKind: "album", cause: { kind: "missing", playlistId: null } },
    ),
  );
  downloadTracker.setFailed(staleAutoJobId, "No match");
  const retriedSingle = await libraryManager.monitorTrack({
    trackMbid: recMissingB,
    albumMbid,
    albumName: "Story of Hope",
  });
  assert.deepEqual(retriedSingle?.queuedJobIds, [staleAutoJobId]);
  assert.equal(getJob(staleAutoJobId).requestGroupId, null);
  assert.equal(getJob(staleAutoJobId).requestKind, "track");
  atTime(Date.now() - 2 * DAY_MS, () => downloadTracker.setFailed(staleAutoJobId, "Still missing"));

  assert.equal(await runMissingTrackSearch(), 1);
  assert.equal(getJob(staleAutoJobId).status, "pending");
});

test("switching edition respects whether an owned album is watched or unwatched", async () => {
  const unwatched = createAlbum({ tracks: ["available"] });
  await libraryManager.setAlbumMonitoring(unwatched.album.id, { monitored: false });
  const watched = createAlbum({ tracks: ["available"] });
  const unwatchedBonus = "ffffffff-ffff-4fff-8fff-100000000001";
  const watchedBonus = "ffffffff-ffff-4fff-8fff-100000000002";

  libraryStore.chooseLibraryAlbumEdition(
    unwatched.album.id,
    {
      id: "unwatched-deluxe",
      title: unwatched.album.title,
      tracks: [
        listedTrack("u1", requireFixture(unwatched.tracks[0]).mbid, "Track 1", 1),
        listedTrack("u2", unwatchedBonus, "Bonus Unwatched", 2),
      ],
    },
    "expanded",
  );
  libraryStore.chooseLibraryAlbumEdition(
    watched.album.id,
    {
      id: "watched-deluxe",
      title: watched.album.title,
      tracks: [
        listedTrack("w1", requireFixture(watched.tracks[0]).mbid, "Track 1", 1),
        listedTrack("w2", watchedBonus, "Bonus Watched", 2),
      ],
    },
    "expanded",
  );

  assert.equal(await runMissingTrackSearch(), 1);
  assert.equal(albumJobs(unwatched.albumMbid).length, 0);
  assert.deepEqual(
    albumJobs(watched.albumMbid).map((job) => job.trackMbid),
    [watchedBonus],
  );
});

function getJob(id: Parameters<typeof downloadTracker.getJob>[0]) {
  const job = downloadTracker.getJob(id);
  assert.ok(job, `Expected download job ${id}`);
  return job;
}

test("a missing search reuses a detached album job and restores its recording before retry", async () => {
  const { artist, album, tracks, albumMbid, jobIds } = createAlbum({
    tracks: ["failed", "failed"],
  });
  const track = requireFixture(tracks[1]);
  db.prepare(
    "UPDATE library_albums SET metadata_json=json_set(coalesce(metadata_json,'{}'), '$.requestedRelease','edition') WHERE id=?",
  ).run(album.id);
  db.prepare("UPDATE library_tracks SET title='🌈' WHERE id=?").run(track.id);
  db.prepare(
    "UPDATE download_jobs SET artist_mbid=?, request_group_id='group', request_kind='album'",
  ).run(artist.mbid);
  db.prepare(
    "UPDATE download_jobs SET album_mbid=NULL, track_mbid=NULL, track_name='🌈' WHERE id=?",
  ).run(requireFixture(jobIds[1]));
  assert.equal(await runMissingTrackSearch(), 1);
  assert.equal(downloadTracker.getAll().length, 2);
  const retried = getJob(jobIds[1]);
  assert.equal(retried.status, "pending");
  assert.equal(retried.albumMbid, albumMbid);
  assert.equal(retried.releaseMbid, "edition");
  assert.equal(retried.trackMbid, track.mbid);
  assert.equal(retried.trackNumber, 2);
  assert.equal(retried.discNumber, 1);
  assert.equal(retried.albumName, album.title);
});

test("an isolated retry cannot inherit an unrelated request group's recording", () => {
  const { artist, tracks, jobIds } = createAlbum({ tracks: ["failed", "failed"] });
  const id = requireFixture(jobIds[1]);
  db.prepare("UPDATE library_tracks SET title='🌈' WHERE id=?").run(requireFixture(tracks[1]).id);
  db.prepare(
    "UPDATE download_jobs SET artist_mbid=?, request_group_id='other', request_kind='album', album_mbid=NULL, track_mbid=NULL, track_name='🌈' WHERE id=?",
  ).run(artist.mbid, id);
  assert.equal(downloadTracker.setPending(id), true);
  assert.equal(getJob(id).trackMbid, null);
  assert.equal(getJob(id).albumMbid, null);
});
