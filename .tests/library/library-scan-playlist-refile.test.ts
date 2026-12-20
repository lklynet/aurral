import { test, beforeEach, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { writeFlacFixture } from "../helpers/flacFixture.ts";
import { requireFixture } from "../playlists/fixtures.ts";

const RECORDING = "abd91234-0000-4000-8000-000000000001";

const [
  isolatedState,
  { db },
  { scanMusicRoot },
  mediaStore,
  { flowPlaylistConfig, invalidateFlowPlaylistConfigCache },
  { collectPlaylistFileTracks },
] = await setupIsolatedBackend(
  "library-scan-playlist-refile",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/libraryFileScanner.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/playlists/playlistFileTracks.ts"),
);
afterAll(() => cleanupIsolatedState(isolatedState));

let root = "";
beforeEach(async () => {
  db.prepare("DELETE FROM playlist_tracks").run();
  db.prepare("DELETE FROM playlist_members").run();
  db.prepare("DELETE FROM playlists").run();
  resetDatabase(db);
  invalidateFlowPlaylistConfigCache();
  if (root) await rm(root, { recursive: true, force: true });
  root = await mkdtemp(path.join(tmpdir(), "aurral-scan-playlist-refile-"));
});

function songTags(album: string, recording = false) {
  return {
    artist: "Example",
    album_artist: "Example",
    album,
    title: "Song",
    track: 1,
    ...(recording && { MUSICBRAINZ_TRACKID: RECORDING }),
  };
}

function addPlaylist(name: string, media: { track_id: number; album_id: number | null }) {
  return flowPlaylistConfig.createStaticPlaylist({
    name,
    tracks: [
      {
        artistName: "Example",
        trackName: "Song",
        libraryTrackId: media.track_id,
        libraryAlbumId: requireFixture(media.album_id),
      },
    ],
  });
}

function playlistLink(playlistId: string) {
  return requireFixture(
    db
      .prepare<[string], { library_track_id: number | null; library_album_id: number | null }>(
        "SELECT library_track_id, library_album_id FROM playlist_tracks WHERE playlist_id = ?",
      )
      .get(playlistId),
  );
}

async function exportedPaths(playlistId: string) {
  return (await collectPlaylistFileTracks(playlistId)).map((track) => track.path);
}

test("a static playlist follows its file when a rescan files it under another album and track", async (t) => {
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const songPath = path.join(root, "Song.flac");
  await writeFlacFixture(songPath, songTags("Old", true));
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const before = requireFixture(
    mediaStore.getLibraryMediaFile({ source: "aurral", path: songPath }),
  );
  const playlist = addPlaylist("Refiling", before);
  assert.deepEqual(await exportedPaths(playlist.id), [songPath]);

  await writeFlacFixture(songPath, songTags("New"));
  await scanMusicRoot({ rootPath: root, source: "aurral", force: true });

  const after = requireFixture(
    mediaStore.getLibraryMediaFile({ source: "aurral", path: songPath }),
  );
  assert.notEqual(after.track_id, before.track_id);
  assert.notEqual(after.album_id, before.album_id);
  assert.deepEqual(playlistLink(playlist.id), {
    library_track_id: after.track_id,
    library_album_id: after.album_id,
  });
  assert.deepEqual(await exportedPaths(playlist.id), [songPath]);
});

test("a static playlist keeps a remaining copy on its original album and track", async (t) => {
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const refiledPath = path.join(root, "Song.flac");
  const remainingPath = path.join(root, "Song copy.flac");
  await writeFlacFixture(refiledPath, songTags("Old", true));
  await writeFlacFixture(remainingPath, songTags("Old", true));
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const before = requireFixture(
    mediaStore.getLibraryMediaFile({ source: "aurral", path: refiledPath }),
  );
  const playlist = addPlaylist("Pinned rows", before);

  await writeFlacFixture(refiledPath, songTags("New"));
  await scanMusicRoot({ rootPath: root, source: "aurral", force: true });

  assert.deepEqual(playlistLink(playlist.id), {
    library_track_id: before.track_id,
    library_album_id: before.album_id,
  });
  assert.deepEqual(await exportedPaths(playlist.id), [remainingPath]);
});

test("a refiled shared recording does not substitute another album's copy in a static playlist", async (t) => {
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const songPath = path.join(root, "Song.flac");
  const otherPath = path.join(root, "Another album.flac");
  await writeFlacFixture(songPath, songTags("Old", true));
  await writeFlacFixture(otherPath, songTags("Other", true));
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const songBefore = requireFixture(
    mediaStore.getLibraryMediaFile({ source: "aurral", path: songPath }),
  );
  const otherBefore = requireFixture(
    mediaStore.getLibraryMediaFile({ source: "aurral", path: otherPath }),
  );
  assert.equal(songBefore.track_id, otherBefore.track_id);
  assert.notEqual(songBefore.album_id, otherBefore.album_id);
  const songPlaylist = addPlaylist("Song copy", songBefore);
  const otherPlaylist = addPlaylist("Other copy", otherBefore);
  assert.deepEqual(await exportedPaths(songPlaylist.id), [songPath]);
  assert.deepEqual(await exportedPaths(otherPlaylist.id), [otherPath]);

  await writeFlacFixture(songPath, songTags("New"));
  await scanMusicRoot({ rootPath: root, source: "aurral", force: true });

  const songAfter = requireFixture(
    mediaStore.getLibraryMediaFile({ source: "aurral", path: songPath }),
  );
  assert.notEqual(songAfter.track_id, songBefore.track_id);
  assert.notEqual(songAfter.album_id, songBefore.album_id);
  assert.deepEqual(playlistLink(songPlaylist.id), {
    library_track_id: songAfter.track_id,
    library_album_id: songAfter.album_id,
  });
  assert.deepEqual(playlistLink(otherPlaylist.id), {
    library_track_id: otherBefore.track_id,
    library_album_id: otherBefore.album_id,
  });
  assert.deepEqual(await exportedPaths(songPlaylist.id), [songPath]);
  assert.deepEqual(await exportedPaths(otherPlaylist.id), [otherPath]);
});
