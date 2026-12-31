import { requireFixture } from "../playlists/fixtures.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import { testUser } from "../helpers/userFixtures.ts";
import { test, beforeAll, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

import {
  cleanupIsolatedState,
  createMockHttpServer,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { dbOps },
  { downloadTracker },
  { downloadWorker },
  { libraryManager },
  { getLibraryForAlbumIds },
  { scanMusicRoot },
  { clearMetadataProviderCaches },
  { api },
] = await setupIsolatedBackend(
  "aurral-downloaded-track-albums",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
  () => import("../../backend/services/libraryManager.ts"),
  () => import("../../backend/services/libraryQueryService.ts"),
  () => import("../../backend/services/libraryFileScanner.ts"),
  () => import("../../backend/services/providers/metadataProvider.ts"),
  () => import("../../backend/routes/api.ts"),
);

const app = signedInAs(testUser(1, { role: "admin" })).route("/", api);

const postJson = (path: string, body: Record<string, unknown>) =>
  app.request(`/library${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

const artistMbid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const albumMbid = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const trackMbids = [
  "dddddddd-dddd-4ddd-8ddd-ddddddddddd1",
  "dddddddd-dddd-4ddd-8ddd-ddddddddddd2",
  "dddddddd-dddd-4ddd-8ddd-ddddddddddd3",
];
const musicRoot = path.join(isolatedState.dataDir, "music");

const metadataServer = await createMockHttpServer((request, response) => {
  const pathname = new URL(request.url || "/", "http://127.0.0.1").pathname;
  response.setHeader("content-type", "application/json");
  if (pathname !== `/v1/album/${albumMbid}`) {
    response.writeHead(404);
    response.end(JSON.stringify({ error: "not found" }));
    return;
  }
  response.end(
    JSON.stringify({
      id: albumMbid,
      title: "Playlist Album",
      artistId: artistMbid,
      artists: [{ id: artistMbid, name: "Playlist Artist" }],
      releases: [
        {
          id: `${albumMbid}-release`,
          status: "Official",
          tracks: trackMbids.map((id, index) => ({
            id: `${id}-track`,
            recordingId: id,
            title: `Track ${index + 1}`,
            trackPosition: index + 1,
            mediumNumber: 1,
          })),
        },
      ],
    }),
  );
});

async function scanFile(
  index: number,
  {
    downloadedByAurral,
    albumTitle = "Playlist Album",
    releaseGroupMbid = albumMbid,
    fileName = `0${index + 1}.flac`,
  }: {
    downloadedByAurral: boolean;
    albumTitle?: string;
    releaseGroupMbid?: string;
    fileName?: string;
  },
) {
  const filePath = path.join(musicRoot, "Playlist Artist", albumTitle, fileName);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, "audio");
  await scanMusicRoot({
    rootPath: musicRoot,
    source: "aurral",
    filePaths: [filePath],
    metadataReader: async () => ({
      common: {
        albumArtist: "Playlist Artist",
        artist: "Playlist Artist",
        album: albumTitle,
        title: `Track ${index + 1}`,
        trackNumber: index + 1,
        mbAlbumArtistId: [artistMbid],
        mbReleaseGroupId: releaseGroupMbid,
        mbRecordingId: trackMbids[index],
      },
      format: {},
    }),
    metadataEnricher: async () => (downloadedByAurral ? { trackName: `Track ${index + 1}` } : null),
  });
}

const albumState = () => {
  const albumId = db
    .prepare<unknown[], { id: number }>(
      "SELECT id FROM library_albums WHERE release_group_mbid = ?",
    )
    .get(albumMbid)!.id;
  const library = getLibraryForAlbumIds({ ids: [albumId] });
  const monitoredByMbid = Object.fromEntries(
    library.tracks.map((track) => [track.mbid, track.monitored]),
  );
  return {
    albumId,
    album: library.albums[0],
    monitored: trackMbids.map((mbid) => monitoredByMbid[mbid]),
  };
};

const queuedTrackMbids = () =>
  downloadTracker
    .getAll()
    .filter((job) => job.status === "pending" && job.albumMbid === albumMbid)
    .map((job) => job.trackMbid)
    .sort();

const originalSettings = dbOps.getSettings();
const originalWorkerStart = downloadWorker.start;

beforeAll(() => {
  dbOps.updateSettings({
    ...originalSettings,
    integrations: {
      ...originalSettings.integrations,
      slskd: { enabled: true, url: "http://127.0.0.1:9", apiKey: "test-key" },
      metadata: {
        ...originalSettings.integrations?.metadata,
        baseUrl: metadataServer.url,
      },
    },
  });
  clearMetadataProviderCaches();
  downloadWorker.start = async () => {};
});

afterAll(async () => {
  downloadWorker.start = originalWorkerStart;
  dbOps.updateSettings(originalSettings);
  await metadataServer.close();
  await cleanupIsolatedState(isolatedState);
});

test("a downloaded single's album becomes Aurral's, the album can be downloaded, and that monitors it", async () => {
  await scanFile(0, { downloadedByAurral: true });
  await scanFile(1, { downloadedByAurral: false });

  const adopted = albumState();
  assert.equal(adopted.album?.managed, true);
  assert.equal(adopted.album?.monitored, false);
  assert.deepEqual(adopted.monitored, [true, false, undefined]);

  const requested = await postJson("/albums/request", {
    albumMbid,
    albumName: "Playlist Album",
    artistMbid,
    artistName: "Playlist Artist",
  });

  assert.equal(requested.status, 201);
  const downloaded = albumState();
  assert.equal(downloaded.album?.monitored, true);
  assert.equal(downloaded.album?.trackIds.length, 3);
  assert.deepEqual(downloaded.monitored, [true, true, true]);
  assert.deepEqual(queuedTrackMbids(), [trackMbids[2]]);

  await libraryManager.setAlbumMonitoring(downloaded.albumId, { monitored: false });
  assert.deepEqual(albumState().monitored, [false, false, false]);
  assert.deepEqual(queuedTrackMbids(), []);

  await postJson("/albums/request", {
    albumMbid,
    albumName: "Playlist Album",
    artistMbid,
    artistName: "Playlist Artist",
  });
  assert.equal(albumState().album?.monitored, true);
  assert.deepEqual(albumState().monitored, [true, true, true]);
  assert.deepEqual(queuedTrackMbids(), [trackMbids[2]]);
});

test("downloading a missing track of an unmonitored Aurral album monitors and queues only that track", async () => {
  const { albumId } = albumState();
  await libraryManager.setAlbumMonitoring(albumId, { monitored: false });
  const missing = requireFixture(albumState().album)
    .trackIds.map((id) =>
      getLibraryForAlbumIds({ ids: [albumId] }).tracks.find((track) => track.id === id),
    )
    .find((track) => requireFixture(track).mbid === trackMbids[2]);
  assert.ok(missing != null);

  const response = await postJson("/downloads/track", {
    artistName: "Playlist Artist",
    trackName: missing.title,
    albumName: "Playlist Album",
    libraryTrackId: String(missing.id),
  });

  assert.equal(response.status, 202);
  const body = await response.json();
  assert.equal(body.monitored, true);
  assert.equal(downloadTracker.getJob(body.jobId)!.albumMbid, albumMbid);
  assert.deepEqual(queuedTrackMbids(), [trackMbids[2]]);
  assert.deepEqual(albumState().monitored, [false, false, true]);
  assert.equal(albumState().album?.monitored, false);
});

test("a playlist song is watched when its first file arrives, and a replaced file keeps the person's choice", async () => {
  await libraryManager.setAlbumMonitoring(albumState().albumId, { monitored: false });
  assert.deepEqual(albumState().monitored, [false, false, false]);

  await scanFile(2, { downloadedByAurral: true });
  assert.deepEqual(albumState().monitored, [false, false, true]);

  await scanFile(0, { downloadedByAurral: true, fileName: "01.mp3" });
  assert.deepEqual(albumState().monitored, [false, false, true]);
});

test("an album tagged with another artist than the song's singer keeps that artist's name only", async () => {
  const singerMbid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
  const filePath = path.join(musicRoot, "Disney", "Zoo (From Zootopia 2)", "Zoo.mp3");
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, "audio");
  await scanMusicRoot({
    rootPath: musicRoot,
    source: "aurral",
    filePaths: [filePath],
    // deemix wrote the album's artist; Aurral knows the singer.
    metadataReader: async () => ({
      common: {
        albumArtist: "Disney",
        artist: "Shakira",
        album: "Zoo (From Zootopia 2)",
        title: "Zoo",
      },
      format: {},
    }),
    metadataEnricher: async () => ({
      artistName: "Shakira",
      artistMbid: singerMbid,
      trackName: "Zoo",
    }),
  });
  const albumArtist = db
    .prepare<unknown[], { name: string; mbid: string | null }>(
      `SELECT artist.name, artist.mbid FROM library_albums AS album
       JOIN library_artists AS artist ON artist.id = album.artist_id
       WHERE album.title = 'Zoo (From Zootopia 2)'`,
    )
    .get();
  assert.deepEqual(albumArtist, { name: "Disney", mbid: null });
});
