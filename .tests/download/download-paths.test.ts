import { test, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";
import path from "path";

import { setupIsolatedBackend, cleanupIsolatedState } from "../helpers/backendTestHarness.ts";

const [isolatedState, { db }, downloadPaths] = await setupIsolatedBackend(
  "download-paths",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/downloadPaths.ts"),
);

const { resolveDownloadRoot } = downloadPaths;

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("resolveDownloadRoot follows env precedence and relative download paths", () => {
  const previousLibrary = process.env.LIBRARY_FOLDER;
  const previousPlaylist = process.env.PLAYLIST_FOLDER;
  const previousWeekly = process.env.WEEKLY_FLOW_FOLDER;
  const previousDownload = process.env.DOWNLOAD_FOLDER;

  process.env.LIBRARY_FOLDER = "/custom/library";
  process.env.PLAYLIST_FOLDER = "/custom/playlist";
  process.env.WEEKLY_FLOW_FOLDER = "/custom/flow";
  process.env.DOWNLOAD_FOLDER = "/data/downloads/tmp";
  assert.equal(resolveDownloadRoot(), "/custom/library");

  delete process.env.LIBRARY_FOLDER;
  assert.equal(resolveDownloadRoot(), "/custom/playlist");

  delete process.env.PLAYLIST_FOLDER;
  process.env.WEEKLY_FLOW_FOLDER = "/custom/flow";
  assert.equal(resolveDownloadRoot(), "/custom/flow");

  delete process.env.WEEKLY_FLOW_FOLDER;
  process.env.DOWNLOAD_FOLDER = "/data/downloads/tmp";
  assert.equal(resolveDownloadRoot(), "/data/downloads/tmp");

  process.env.DOWNLOAD_FOLDER = "./data/downloads";
  assert.equal(resolveDownloadRoot(), path.resolve(process.cwd(), "./data/downloads"));

  if (previousLibrary === undefined) delete process.env.LIBRARY_FOLDER;
  else process.env.LIBRARY_FOLDER = previousLibrary;
  if (previousPlaylist === undefined) delete process.env.PLAYLIST_FOLDER;
  else process.env.PLAYLIST_FOLDER = previousPlaylist;
  if (previousWeekly === undefined) delete process.env.WEEKLY_FLOW_FOLDER;
  else process.env.WEEKLY_FLOW_FOLDER = previousWeekly;
  if (previousDownload === undefined) delete process.env.DOWNLOAD_FOLDER;
  else process.env.DOWNLOAD_FOLDER = previousDownload;
});

test("buildLibraryTrackPath keeps the album folder the Library already uses", () => {
  const artistMbid = "5f6b2f2c-7b1f-4c56-9f2b-1e0b8c0a1111";
  const albumMbid = "7c6b644a-8469-34da-aae2-7796ab951c9e";
  db.prepare(
    "INSERT INTO library_artists (id, identity_key, mbid, name, created_at, updated_at) VALUES (1, 'eisbrecher', ?, 'Eisbrecher', 1, 1)",
  ).run(artistMbid);
  db.prepare(
    "INSERT INTO library_albums (id, identity_key, mbid, release_group_mbid, artist_id, title, release_date, created_at, updated_at) VALUES (1, 'antikorper', ?, ?, 1, 'Antikorper', '2006-09-22', 1, 1)",
  ).run(albumMbid, albumMbid);
  db.prepare(
    "INSERT INTO library_tracks (id, identity_key, title, created_at, updated_at) VALUES (1, 'kinder', 'Kinder der Nacht', 1, 1)",
  ).run();
  db.prepare(
    "INSERT INTO library_media_files (track_id, album_id, source, path, created_at, updated_at) VALUES (1, 1, 'aurral', '/library/Eisbrecher/Antikorper (2006)/01 - Kinder der Nacht.flac', 1, 1)",
  ).run();

  const track = {
    artistName: "Eisbrecher",
    albumName: "Antikorper",
    trackName: "Kinder der Nacht",
    trackNumber: 1,
  };

  assert.equal(
    downloadPaths.buildLibraryTrackPath("/library", track, ".flac"),
    path.join("/library", "Eisbrecher", "Antikorper", "01 - Kinder der Nacht.flac"),
  );
  assert.equal(
    downloadPaths.buildLibraryTrackPath("/library", track, ".flac", {
      albumMbid,
      artistMbid,
      albumName: "Antikorper",
      releaseYear: "2006",
    }),
    path.join("/library", "Eisbrecher", "Antikorper (2006)", "01 - Kinder der Nacht.flac"),
  );
});
