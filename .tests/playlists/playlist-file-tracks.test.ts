import { test, beforeEach, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";
import fs from "fs/promises";
import path from "path";

import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { downloadTracker },
  { flowPlaylistConfig },
  { collectPlaylistFileTracks },
] = await setupIsolatedBackend(
  "playlist-file-tracks",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/playlists/playlistFileTracks.ts"),
);

const downloadRoot = process.env.WEEKLY_FLOW_FOLDER;
assert.ok(downloadRoot != null);

beforeEach(async () => {
  await resetDatabase(db);
  downloadTracker.clearAll();
  await fs.rm(downloadRoot, { recursive: true, force: true });
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

function libraryTrack(track: { artistName: string; trackName: string; albumName?: string }) {
  const jobId = downloadTracker.addJob(track, "library");
  assert.ok(jobId != null);
  return { ...track, canonicalJobId: jobId };
}

test("preserves static playlist track order", async () => {
  const second = libraryTrack({ artistName: "A", trackName: "Second", albumName: "Album" });
  const first = libraryTrack({ artistName: "B", trackName: "First", albumName: "Album" });
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Ordered",
    tracks: [second, first],
  });
  const secondPath = path.join(downloadRoot, "music", "second.flac");
  const firstPath = path.join(downloadRoot, "music", "first.flac");
  await fs.mkdir(path.dirname(secondPath), { recursive: true });
  await fs.writeFile(secondPath, "two");
  await fs.writeFile(firstPath, "one");
  downloadTracker.setDone(first.canonicalJobId, firstPath, "Album");
  downloadTracker.setDone(second.canonicalJobId, secondPath, "Album");

  const entries = await collectPlaylistFileTracks(playlist.id);
  assert.deepEqual(
    entries.map((entry) => entry.path),
    [secondPath, firstPath],
  );
});

test("normalizes empty migrated names", async () => {
  const track = libraryTrack({ artistName: "Artist", trackName: "Track" });
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Migrated", tracks: [track] });
  const trackPath = path.join(downloadRoot, "music", "migrated.flac");
  await fs.mkdir(path.dirname(trackPath), { recursive: true });
  await fs.writeFile(trackPath, "audio");
  downloadTracker.setDone(track.canonicalJobId, trackPath);
  db.prepare("UPDATE download_jobs SET artist_name = '', track_name = ' ' WHERE id = ?").run(
    track.canonicalJobId,
  );
  downloadTracker._load();

  const tracks = await collectPlaylistFileTracks(playlist.id);
  assert.equal(tracks[0]?.artist, "Unknown Artist");
  assert.equal(tracks[0]?.title, "Unknown Track");
});

test("resolves live Library path and tags when a linked file moved on disk", async () => {
  const track = libraryTrack({
    artistName: "Old Artist",
    trackName: "Old Title",
    albumName: "Old Album",
  });
  const movedPath = path.join(downloadRoot, "music", "moved", "new-title.flac");
  await fs.mkdir(path.dirname(movedPath), { recursive: true });
  await fs.writeFile(movedPath, "audio");
  downloadTracker.setDone(track.canonicalJobId, path.join(downloadRoot, "music", "stale.flac"));

  db.exec(`
    INSERT INTO library_artists (id, identity_key, name, created_at, updated_at)
      VALUES (1, 'artist:new', 'New Artist', 1, 1);
    INSERT INTO library_albums (id, identity_key, artist_id, title, created_at, updated_at)
      VALUES (2, 'album:new', 1, 'New Album', 1, 1);
    INSERT INTO library_tracks (id, identity_key, title, artist_name, created_at, updated_at)
      VALUES (3, 'track:new', 'New Title', 'New Artist', 1, 1);
  `);
  db.prepare(
    `INSERT INTO library_media_files (track_id, album_id, source, path, size, available, created_at, updated_at)
     VALUES (3, 2, 'aurral', ?, 5, 1, 1, 1)`,
  ).run(movedPath);

  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Live Linked",
    tracks: [{ ...track, libraryTrackId: 3, libraryAlbumId: 2 }],
  });

  const entries = await collectPlaylistFileTracks(playlist.id);
  assert.deepEqual(entries, [
    {
      path: path.resolve(movedPath),
      title: "New Title",
      artist: "New Artist",
      album: "New Album",
    },
  ]);
});
