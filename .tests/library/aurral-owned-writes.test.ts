import { requireFixture } from "../playlists/fixtures.ts";
import { test, beforeAll, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  createMockHttpServer,
  setupIsolatedBackend,
  cleanupIsolatedState,
} from "../helpers/backendTestHarness.ts";
import { joinUnderRoot } from "../../backend/services/downloadUtils.ts";

const [
  isolatedState,
  { db },
  { dbOps },
  { libraryManager },
  libraryStore,
  managementStore,
  trackerModule,
  workerModule,
  { scanMusicRoot },
  { http },
] = await setupIsolatedBackend(
  "aurral-owned-writes",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/libraryManager.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/libraryManagementStore.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
  () => import("../../backend/services/libraryFileScanner.ts"),
  () => import("../../lib/http.ts"),
);

const { downloadTracker } = trackerModule;
const { downloadWorker } = workerModule;

const artistMbid = "11111111-1111-4111-8111-111111111111";
const albumMbid = "22222222-2222-4222-8222-222222222222";
const ambiguousAlbumMbid = "88888888-8888-4888-8888-888888888888";
const incompleteAlbumMbid = "99999999-9999-4999-8999-999999999999";
const incompleteReleaseMbid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const incompleteTrackMbid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const trackMbids = ["33333333-3333-4333-8333-333333333331", "33333333-3333-4333-8333-333333333332"];

function metadataAlbum(mbid: string, tracks: string[], title: string = "Aurral Album") {
  return {
    id: mbid,
    title,
    artistId: artistMbid,
    artists: [{ id: artistMbid, name: "Aurral Artist" }],
    releaseDate: "2026-01-02",
    releases: [
      {
        id: `${mbid}-release`,
        status: "Official",
        tracks: tracks.map((id, index) => ({
          id: `${id}-recording`,
          recordingId: id,
          title: `Track ${index + 1}`,
          trackPosition: index + 1,
          mediumNumber: 1,
          durationMs: 180000,
        })),
      },
    ],
  };
}

beforeAll(() => {
  db.prepare("DELETE FROM library_management").run();
  downloadTracker.clearAll();
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("Aurral writes library album state, queues missing tracks, and refuses an ambiguous album", async () => {
  const server = await createMockHttpServer((request, response) => {
    const pathname = new URL(request.url || "/", "http://127.0.0.1").pathname;
    response.setHeader("content-type", "application/json");
    if (pathname === `/v1/artist/${artistMbid}`) {
      response.end(
        JSON.stringify({ id: artistMbid, name: "Aurral Artist", sortName: "Aurral Artist" }),
      );
      return;
    }
    if (pathname === `/v1/album/${albumMbid}`) {
      response.end(JSON.stringify(metadataAlbum(albumMbid, trackMbids)));
      return;
    }
    if (pathname === `/v1/album/${ambiguousAlbumMbid}`) {
      response.end(JSON.stringify(metadataAlbum(albumMbid, trackMbids, "Ambiguous Album")));
      return;
    }
    if (pathname === `/v1/album/${incompleteAlbumMbid}`) {
      response.end(
        JSON.stringify({
          id: incompleteAlbumMbid,
          title: "Incomplete Album",
          artistId: artistMbid,
          artists: [{ id: artistMbid, name: "Aurral Artist" }],
          releaseDate: "2026-02-03",
          releases: [],
        }),
      );
      return;
    }
    response.writeHead(404);
    response.end(JSON.stringify({ error: "not found" }));
  });
  const originalSettings = dbOps.getSettings();
  const originalWorkerStart = downloadWorker.start;
  dbOps.updateSettings({
    ...originalSettings,
    integrations: {
      ...originalSettings.integrations,
      slskd: { enabled: true, url: "http://127.0.0.1:9", apiKey: "test-key" },
      metadata: {
        ...originalSettings.integrations?.metadata,
        baseUrl: server.url,
      },
    },
  });
  const { clearMetadataProviderCaches } =
    await import("../../backend/services/providers/metadataProvider.ts");
  clearMetadataProviderCaches();
  downloadWorker.start = async () => {};
  const providerGet = http.get.bind(http);
  let musicbrainzRequests = 0;
  const get = vi.spyOn(http, "get").mockImplementation(async (url, options) => {
    if (!url.startsWith("https://musicbrainz.org/")) return providerGet(url, options);
    musicbrainzRequests += 1;
    assert.equal(new URL(url).pathname, "/ws/2/release");
    assert.equal(options?.query?.["release-group"], incompleteAlbumMbid);
    return {
      status: 200,
      statusText: "OK",
      headers: {},
      data: {
        releases: [
          {
            id: incompleteReleaseMbid,
            title: "Incomplete Album",
            status: "Official",
            date: "2026-02-03",
            media: [
              {
                position: 1,
                format: "Digital Media",
                "track-count": 1,
                tracks: [
                  {
                    id: "incomplete-release-track",
                    title: "Recovered Track",
                    position: 1,
                    length: 180000,
                    recording: { id: incompleteTrackMbid, title: "Recovered Track" },
                  },
                ],
              },
            ],
          },
        ],
      },
    };
  });

  try {
    const artist = await libraryManager.addArtist(artistMbid, "Aurral Artist");
    assert.ok(!("error" in artist), JSON.stringify(artist));
    assert.equal(artist.managed, true);
    assert.ok(managementStore.getLibraryManagementEntry("artist", artist.id));

    const request = await libraryManager.requestAlbumFromSearch({
      albumMbid,
      albumName: "Aurral Album",
      artistMbid,
      artistName: "Aurral Artist",
      user: { id: 1, username: "test", role: "user", permissions: { addArtist: true } },
    });
    assert.equal(request.status, "queued");
    assert.equal(requireFixture(request.albumStatus).status, "queued");
    assert.equal(requireFixture(request.albumStatus).counts.pending, 2);
    assert.equal(
      requireFixture(request.albumStatus).requestGroupId,
      getJob(request.jobIds[0]).requestGroupId,
    );
    assert.equal(request.jobIds.length, 2);
    assert.equal(new Set(request.jobIds.map((id) => getJob(id).requestGroupId)).size, 1);
    assert.deepEqual(
      db
        .prepare("SELECT mbid, release_group_mbid FROM library_albums WHERE release_group_mbid = ?")
        .raw()
        .all(albumMbid),
      [[null, albumMbid]],
    );

    const duplicate = await libraryManager.requestAlbumFromSearch({
      albumMbid,
      albumName: "Aurral Album",
      artistMbid,
      artistName: "Aurral Artist",
      user: { id: 1, username: "test", role: "user", permissions: { addArtist: true } },
    });
    assert.deepEqual(duplicate.jobIds, request.jobIds);
    assert.equal(downloadTracker.getAll().length, 2);

    const firstJob = getJob(request.jobIds[0]);
    assert.ok(firstJob != null);
    const aurralRoot = process.env.DOWNLOAD_FOLDER;
    assert.ok(aurralRoot != null);
    const mediaPath = path.join(aurralRoot, "Aurral Artist", "Aurral Album", "Track 1.mp3");
    await mkdir(path.dirname(mediaPath), { recursive: true });
    await writeFile(mediaPath, "aurral fixture");
    downloadTracker.setDone(firstJob.id, mediaPath, "Aurral Album");
    const scan = await scanMusicRoot({
      rootPath: aurralRoot,
      source: "aurral",
      changedPaths: [mediaPath],
      metadataReader: async () => ({
        common: {
          albumArtist: "Aurral Artist",
          artist: "Aurral Artist",
          album: "Aurral Album",
          title: "Track 1",
          trackNumber: 1,
          mbArtistId: [artistMbid],
          mbAlbumArtistId: [artistMbid],
          mbReleaseId: albumMbid,
          mbReleaseGroupId: albumMbid,
          mbRecordingId: trackMbids[0],
        },
        format: { duration: 180 },
      }),
      syncSearch: false,
    });
    assert.equal(scan.filesIndexed, 1);
    assert.throws(() => joinUnderRoot(aurralRoot, "../outside"), /inside the configured root/);
    const scannedAlbum = await libraryManager.addAlbum(artist.id, albumMbid, "Aurral Album");
    assert.ok(!("error" in scannedAlbum), JSON.stringify(scannedAlbum));
    assert.deepEqual(scannedAlbum.sources, ["aurral"]);
    assert.equal(scannedAlbum.statistics.trackFileCount, 1);
    assert.equal(path.relative(aurralRoot, mediaPath).startsWith(".."), false);

    assert.equal((await libraryManager.getArtist(artistMbid))!.managed, true);
    assert.equal((await libraryManager.getAlbums(artist.id)).length, 1);
    assert.equal((await libraryManager.getAlbumById(scannedAlbum.id))!.managed, true);
    assert.equal((await libraryManager.getTracks(scannedAlbum.id)).length, 2);

    const recovered = await libraryManager.addAlbum(
      artist.id,
      incompleteAlbumMbid,
      "Incomplete Album",
      {},
    );
    assert.ok(!("error" in recovered), JSON.stringify(recovered));
    assert.equal(recovered.status, "queued");
    assert.equal(recovered.jobIds.length, 1);
    assert.equal(getJob(recovered.jobIds[0]).trackMbid, incompleteTrackMbid);
    assert.equal(musicbrainzRequests, 1);

    downloadTracker.clearAll();
    const partialMbid = "44444444-4444-4444-8444-444444444444";
    const partialTracks = [
      "55555555-5555-4555-8555-555555555551",
      "55555555-5555-4555-8555-555555555552",
      "55555555-5555-4555-8555-555555555553",
    ];
    const partialAlbum = libraryStore.upsertLibraryAlbum({
      identityKey: `release-group:${partialMbid}`,
      mbid: partialMbid,
      releaseGroupMbid: partialMbid,
      artistId: requireFixture(artist.id),
      title: "Partial Album",
      albumArtist: artist.artistName,
    });
    const partialRecords = partialTracks.map((mbid, index) => {
      const track = libraryStore.upsertLibraryTrack({
        identityKey: `recording:${mbid}`,
        mbid,
        title: `Partial Track ${index + 1}`,
        artistName: artist.artistName,
      });
      libraryStore.linkLibraryAlbumTrack({
        albumId: partialAlbum.id,
        trackId: track.id,
        trackNumber: index + 1,
      });
      return track;
    });
    libraryStore.upsertLibraryMediaFile({
      scanId: undefined,
      trackId: requireFixture(partialRecords[0]).id,
      albumId: partialAlbum.id,
      source: "readonly",
      path: "/read-only/Aurral Artist/Partial Album/01 Partial Track 1.flac",
    });
    libraryStore.upsertLibraryMediaFile({
      scanId: undefined,
      trackId: requireFixture(partialRecords[1]).id,
      albumId: partialAlbum.id,
      source: "aurral",
      path: path.join(isolatedState.dataDir, "Aurral Artist/Partial Album/02 Partial Track 2.flac"),
    });
    const staleJobId = downloadTracker.addJob(
      {
        artistName: artist.artistName,
        trackName: "Partial Track 3",
        albumName: "Partial Album",
        artistMbid,
        albumMbid: partialMbid,
        trackMbid: partialTracks[2],
      },
      "library",
    );
    assert.ok(staleJobId != null);
    downloadTracker.setDone(
      staleJobId,
      path.join(aurralRoot, "Aurral Artist/Partial Album/03 missing.flac"),
      "Partial Album",
    );
    managementStore.setLibraryManagement({
      entityKind: "album",
      entityId: partialAlbum.id,
    });

    const partial = await libraryManager.addAlbum(artist.id, partialMbid, "Partial Album");
    assert.ok(!("error" in partial), JSON.stringify(partial));
    assert.deepEqual(partial.sources, ["aurral", "readonly"]);
    assert.equal(partial.statistics.trackFileCount, 2);
    assert.equal(partial.jobIds.length, 1);
    assert.equal(partial.jobIds[0], staleJobId);
    assert.equal(getJob(partial.jobIds[0]).trackMbid, partialTracks[2]);
    assert.equal(getJob(staleJobId).status, "pending");
    const restartedTracker = new trackerModule.DownloadTracker();
    assert.equal(restartedTracker.getJob(staleJobId)!.status, "pending");

    downloadTracker.setFailed(staleJobId, "Aurral write failed");
    const retried = await libraryManager.addAlbum(artist.id, partialMbid, "Partial Album");
    assert.ok(!("error" in retried), JSON.stringify(retried));
    assert.deepEqual(retried.jobIds, [staleJobId]);
    assert.equal(getJob(staleJobId).status, "pending");

    const ambiguous = await libraryManager.addAlbum(
      artist.id,
      ambiguousAlbumMbid,
      "Ambiguous Album",
    );
    assert.ok("error" in ambiguous);
    assert.equal(ambiguous.statusCode, 422);
    assert.equal(ambiguous.code, "ambiguous_identity");
    assert.equal(
      db
        .prepare<unknown[], { id: import("../../backend/db/rows.ts").LibraryAlbumsRow["id"] }>(
          "SELECT id FROM library_albums WHERE mbid = ?",
        )
        .get(ambiguousAlbumMbid),
      undefined,
    );
  } finally {
    get.mockRestore();
    downloadWorker.start = originalWorkerStart;
    dbOps.updateSettings(originalSettings);
    clearMetadataProviderCaches();
    await server.close();
  }
});

test("an album asked for before its release lists MusicBrainz's final tracks once it is out", async () => {
  const placeholderArtist = "125ec42a-7229-4250-afc5-e057484327fe";
  const earlyArtist = "66666666-6666-4666-8666-666666666666";
  const earlyAlbum = "77777777-7777-4777-8777-777777777777";
  const [first, second, third, replaced] = [1, 2, 3, 4].map(
    (index) => `77777777-0000-4000-8000-00000000000${index}`,
  );
  const listing = (tracks: [string, string, string][]) => ({
    id: earlyAlbum,
    title: "Early Album",
    artistId: earlyArtist,
    artists: [
      { id: earlyArtist, name: "Early Artist" },
      { id: placeholderArtist, name: "[unknown]" },
    ],
    releaseDate: "2026-01-02",
    releases: [
      {
        id: `${earlyAlbum}-release`,
        status: "Official",
        tracks: tracks.map(([recordingId, title, artistId], index) => ({
          id: `${recordingId}-track`,
          recordingId,
          title,
          artistId,
          trackPosition: index + 1,
          mediumNumber: 1,
        })),
      },
    ],
  });
  let album = listing([
    [requireFixture(first), "Track 1", earlyArtist],
    [requireFixture(second), "[unknown]", placeholderArtist],
    [requireFixture(third), "[unknown]", placeholderArtist],
  ]);
  let albumReads = 0;
  const server = await createMockHttpServer((request, response) => {
    const pathname = new URL(request.url || "/", "http://127.0.0.1").pathname;
    response.setHeader("content-type", "application/json");
    if (pathname === `/v1/artist/${earlyArtist}`) {
      response.end(JSON.stringify({ id: earlyArtist, name: "Early Artist" }));
      return;
    }
    if (pathname === `/v1/album/${earlyAlbum}`) {
      albumReads += 1;
      response.end(JSON.stringify(album));
      return;
    }
    response.writeHead(404);
    response.end(JSON.stringify({ error: "not found" }));
  });
  const originalSettings = dbOps.getSettings();
  const originalWorkerStart = downloadWorker.start;
  dbOps.updateSettings({
    ...originalSettings,
    integrations: {
      ...originalSettings.integrations,
      slskd: { enabled: true, url: "http://127.0.0.1:9", apiKey: "test-key" },
      metadata: { ...originalSettings.integrations?.metadata, baseUrl: server.url },
    },
  });
  const { clearMetadataProviderCaches } =
    await import("../../backend/services/providers/metadataProvider.ts");
  clearMetadataProviderCaches();
  downloadWorker.start = async () => {};
  const albumTracks = (albumId: number) =>
    db
      .prepare<[number], [number, string, string]>(
        `SELECT link.track_number, track.mbid, track.title FROM library_album_tracks AS link
         JOIN library_tracks AS track ON track.id = link.track_id
         WHERE link.album_id = ? ORDER BY link.track_number, track.id`,
      )
      .raw()
      .all(albumId);

  try {
    const artist = await libraryManager.addArtist(earlyArtist, "Early Artist");
    assert.ok(!("error" in artist), JSON.stringify(artist));
    const artistId = artist.id;
    const added = await libraryManager.addAlbum(artistId, earlyAlbum, "Early Album");
    assert.ok(!("error" in added), JSON.stringify(added));
    const albumId = Number(added.id);
    const row = requireFixture(
      db
        .prepare<[number], { metadata_json: string }>(
          "SELECT metadata_json FROM library_albums WHERE id = ?",
        )
        .get(albumId),
    );
    db.prepare("UPDATE library_albums SET metadata_json = ? WHERE id = ?").run(
      JSON.stringify({ ...JSON.parse(row.metadata_json), added: "2025-12-01T00:00:00.000Z" }),
      albumId,
    );

    album = listing([
      [requireFixture(first), "Track 1", earlyArtist],
      [requireFixture(second), "Track 2", earlyArtist],
      [requireFixture(replaced), "Track 3", earlyArtist],
    ]);
    const imported = libraryStore.upsertLibraryTrack({
      identityKey: `recording:${replaced}`,
      mbid: replaced,
      title: "Track 3",
      artistName: "Early Artist",
    });
    libraryStore.linkLibraryAlbumTrack({ albumId, trackId: imported.id, trackNumber: 3 });
    libraryStore.upsertLibraryMediaFile({
      scanId: undefined,
      trackId: imported.id,
      albumId,
      source: "aurral",
      path: path.join(isolatedState.dataDir, "Early Artist/Early Album/03 Track 3.flac"),
    });
    await libraryManager.setAlbumMonitoring(albumId, { monitored: false });
    const readsBefore = albumReads;

    const readded = await libraryManager.addAlbum(artistId, earlyAlbum, "Early Album");
    assert.ok(!("error" in readded), JSON.stringify(readded));
    assert.equal(albumReads, readsBefore + 1);
    assert.deepEqual(albumTracks(albumId), [
      [1, first, "Track 1"],
      [2, second, "Track 2"],
      [3, replaced, "Track 3"],
    ]);
    assert.deepEqual(
      db
        .prepare<[number], string>(
          `SELECT recording.value FROM library_albums AS album, json_each(album.metadata_json, '$.trackList.recordings') AS recording
           WHERE album.id = ?`,
        )
        .pluck()
        .all(albumId),
      [first, second, replaced],
    );
    assert.ok(readded.jobIds.some((id) => getJob(id).trackName === "Track 2"));

    await libraryManager.addAlbum(artistId, earlyAlbum, "Early Album");
    assert.equal(albumReads, readsBefore + 1);
  } finally {
    downloadWorker.start = originalWorkerStart;
    dbOps.updateSettings(originalSettings);
    clearMetadataProviderCaches();
    await server.close();
  }
});

function getJob(id: Parameters<typeof downloadTracker.getJob>[0]) {
  const job = downloadTracker.getJob(id);
  assert.ok(job, `Expected download job ${id}`);
  return job;
}
