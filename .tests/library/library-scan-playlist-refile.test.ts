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

test("a flow scan refiling a file does not move static playlist pins", async (t) => {
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const libraryPath = path.join(root, "Library Song.flac");
  const flowPath = path.join(root, "Flow Song.flac");
  await writeFlacFixture(libraryPath, songTags("Old", true));
  await writeFlacFixture(flowPath, songTags("Old", true));
  await scanMusicRoot({ rootPath: root, source: "aurral", filePaths: [libraryPath] });
  await scanMusicRoot({ rootPath: root, source: "flow", filePaths: [flowPath] });
  const before = requireFixture(
    mediaStore.getLibraryMediaFile({ source: "aurral", path: libraryPath }),
  );
  const playlist = addPlaylist("Static pin", before);
  db.prepare("UPDATE library_media_files SET available = 0 WHERE source = 'aurral'").run();

  await writeFlacFixture(flowPath, songTags("New"));
  await scanMusicRoot({ rootPath: root, source: "flow", filePaths: [flowPath], force: true });

  assert.deepEqual(playlistLink(playlist.id), {
    library_track_id: before.track_id,
    library_album_id: before.album_id,
  });
});

test("a track-only static playlist pin follows its file when no copy remains on the track", async (t) => {
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const songPath = path.join(root, "Song.flac");
  await writeFlacFixture(songPath, songTags("Old", true));
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const before = requireFixture(
    mediaStore.getLibraryMediaFile({ source: "aurral", path: songPath }),
  );
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Track-only",
    tracks: [{ artistName: "Example", trackName: "Song", libraryTrackId: before.track_id }],
  });

  await writeFlacFixture(songPath, songTags("New"));
  await scanMusicRoot({ rootPath: root, source: "aurral", force: true });

  const after = requireFixture(
    mediaStore.getLibraryMediaFile({ source: "aurral", path: songPath }),
  );
  assert.notEqual(after.track_id, before.track_id);
  assert.deepEqual(playlistLink(playlist.id), {
    library_track_id: after.track_id,
    library_album_id: null,
  });
  assert.deepEqual(await exportedPaths(playlist.id), [songPath]);
});

test("a static playlist keeps a local track when reconciliation matches a MusicBrainz recording", async (t) => {
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const songPath = path.join(root, "Song.flac");
  const releaseGroupId = "11111111-1111-4111-8111-111111111111";
  await writeFlacFixture(songPath, {
    ...songTags("Album"),
    MUSICBRAINZ_RELEASEGROUPID: releaseGroupId,
  });
  await scanMusicRoot({ rootPath: root, source: "readonly" });
  const before = requireFixture(
    mediaStore.getLibraryMediaFile({ source: "readonly", path: songPath }),
  );
  const albumId = requireFixture(before.album_id);
  const playlist = addPlaylist("Reconciled track", before);
  assert.deepEqual(await exportedPaths(playlist.id), [songPath]);

  mediaStore.storeLibraryAlbumTrackList(albumId, {
    release: {
      id: "22222222-2222-4222-8222-222222222222",
      tracks: [
        {
          id: "33333333-3333-4333-8333-333333333333",
          recordingId: RECORDING,
          oldRecordingIds: [],
          title: "Song",
          mediumNumber: 1,
          trackNumber: 1,
          trackPosition: 1,
          durationMs: before.duration_ms,
          artistId: null,
        },
      ],
    },
  });
  mediaStore.reconcileLibraryAlbums();

  const after = requireFixture(
    mediaStore.getLibraryMediaFile({ source: "readonly", path: songPath }),
  );
  assert.notEqual(after.track_id, before.track_id);
  assert.deepEqual(playlistLink(playlist.id), {
    library_track_id: after.track_id,
    library_album_id: albumId,
  });
  assert.deepEqual(await exportedPaths(playlist.id), [songPath]);
});

test("reconciliation folding one album's copy of a shared track updates only that album's playlist pin", async (t) => {
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const firstPath = path.join(root, "First.flac");
  const secondPath = path.join(root, "Second.flac");
  await writeFlacFixture(firstPath, songTags("First Album"));
  await writeFlacFixture(secondPath, songTags("Second Album"));
  const releaseGroupId = "44444444-4444-4444-8444-444444444444";
  const otherRecording = "abd91234-0000-4000-8000-000000000002";
  const artist = mediaStore.upsertLibraryArtist({
    identityKey: "name:artist:example",
    name: "Example",
  });
  const firstAlbum = mediaStore.upsertLibraryAlbum({
    artistId: artist.id,
    identityKey: `release-group:${releaseGroupId}`,
    releaseGroupMbid: releaseGroupId,
    title: "First Album",
  });
  const secondAlbum = mediaStore.upsertLibraryAlbum({
    artistId: artist.id,
    identityKey: "name:album:example:second album",
    title: "Second Album",
  });
  mediaStore.storeLibraryAlbumTrackList(firstAlbum.id, {
    release: {
      id: "55555555-5555-4555-8555-555555555555",
      tracks: [
        {
          id: "66666666-6666-4666-8666-666666666666",
          recordingId: RECORDING,
          oldRecordingIds: [],
          title: "Song",
          mediumNumber: 1,
          trackNumber: 1,
          trackPosition: 1,
          durationMs: 1000,
          artistId: null,
        },
      ],
    },
  });
  const sharedTrack = mediaStore.upsertLibraryTrack({
    identityKey: `recording:${otherRecording}`,
    mbid: otherRecording,
    title: "Song",
  });
  mediaStore.linkLibraryAlbumTrack({
    albumId: firstAlbum.id,
    trackId: sharedTrack.id,
    trackNumber: 1,
  });
  mediaStore.linkLibraryAlbumTrack({
    albumId: secondAlbum.id,
    trackId: sharedTrack.id,
    trackNumber: 1,
  });
  mediaStore.upsertLibraryMediaFile({
    trackId: sharedTrack.id,
    albumId: firstAlbum.id,
    source: "readonly",
    path: firstPath,
    durationMs: 1000,
  });
  mediaStore.upsertLibraryMediaFile({
    trackId: sharedTrack.id,
    albumId: secondAlbum.id,
    source: "readonly",
    path: secondPath,
    durationMs: 1000,
  });
  const firstPlaylist = addPlaylist("First", { track_id: sharedTrack.id, album_id: firstAlbum.id });
  const secondPlaylist = addPlaylist("Second", {
    track_id: sharedTrack.id,
    album_id: secondAlbum.id,
  });

  mediaStore.reconcileLibraryAlbums();

  const firstAfter = requireFixture(
    mediaStore.getLibraryMediaFile({ source: "readonly", path: firstPath }),
  );
  assert.notEqual(firstAfter.track_id, sharedTrack.id);
  assert.deepEqual(playlistLink(firstPlaylist.id), {
    library_track_id: firstAfter.track_id,
    library_album_id: firstAlbum.id,
  });
  assert.deepEqual(playlistLink(secondPlaylist.id), {
    library_track_id: sharedTrack.id,
    library_album_id: secondAlbum.id,
  });
  assert.deepEqual(await exportedPaths(firstPlaylist.id), [firstPath]);
  assert.deepEqual(await exportedPaths(secondPlaylist.id), [secondPath]);
});

test("merging an untagged album into a MusicBrainz album keeps static playlist album pins", async (t) => {
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const songPath = path.join(root, "Song.flac");
  await writeFlacFixture(songPath, songTags("Shared Album", true));
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const before = requireFixture(
    mediaStore.getLibraryMediaFile({ source: "aurral", path: songPath }),
  );
  const playlist = addPlaylist("Merged album", before);
  const artist = requireFixture(
    db
      .prepare<[number | null], { artist_id: number }>(
        "SELECT artist_id FROM library_albums WHERE id = ?",
      )
      .get(before.album_id),
  );
  const releaseGroupId = "77777777-7777-4777-8777-777777777777";
  const taggedAlbum = mediaStore.upsertLibraryAlbum({
    artistId: artist.artist_id,
    identityKey: `release-group:${releaseGroupId}`,
    releaseGroupMbid: releaseGroupId,
    title: "Shared Album",
  });
  mediaStore.linkLibraryAlbumTrack({
    albumId: taggedAlbum.id,
    trackId: before.track_id,
    trackNumber: 1,
  });

  mediaStore.reconcileLibraryAlbums();

  assert.deepEqual(playlistLink(playlist.id), {
    library_track_id: before.track_id,
    library_album_id: taggedAlbum.id,
  });
  assert.deepEqual(await exportedPaths(playlist.id), [songPath]);
});

test("merging a release-keyed duplicate album keeps static playlist album pins", () => {
  const artist = mediaStore.upsertLibraryArtist({
    identityKey: "mbid:88888888-8888-4888-8888-888888888888",
    mbid: "88888888-8888-4888-8888-888888888888",
    name: "Example",
  });
  const releaseId = "99999999-9999-4999-8999-999999999999";
  const releaseGroupId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const canonical = mediaStore.upsertLibraryAlbum({
    artistId: artist.id,
    identityKey: `release-group:${releaseGroupId}`,
    mbid: releaseId,
    releaseGroupMbid: releaseGroupId,
    title: "Album",
  });
  const duplicate = mediaStore.upsertLibraryAlbum({
    artistId: artist.id,
    identityKey: `release-group:${releaseId}`,
    title: "Album",
  });
  const track = mediaStore.upsertLibraryTrack({
    identityKey: `recording:${RECORDING}`,
    mbid: RECORDING,
    title: "Song",
  });
  mediaStore.linkLibraryAlbumTrack({ albumId: duplicate.id, trackId: track.id, trackNumber: 1 });
  const playlist = addPlaylist("Release duplicate", { track_id: track.id, album_id: duplicate.id });

  assert.equal(mediaStore.mergeReleaseKeyedLibraryAlbums(), 1);
  assert.deepEqual(playlistLink(playlist.id), {
    library_track_id: track.id,
    library_album_id: canonical.id,
  });
});

test("splitting legacy-keyed Library rows keeps static playlist pins", () => {
  const artist = mediaStore.upsertLibraryArtist({
    identityKey: "name:artist:example",
    name: "Example",
  });
  const oldAlbum = mediaStore.upsertLibraryAlbum({
    artistId: artist.id,
    identityKey: "name:album:example:legacy",
    title: "Legacy",
  });
  const newAlbum = mediaStore.upsertLibraryAlbum({
    artistId: artist.id,
    identityKey: "name:album:example:unicode",
    title: "Unicode",
  });
  const oldTrack = mediaStore.upsertLibraryTrack({
    identityKey: "name:track:example:legacy",
    title: "Legacy Song",
  });
  const newTrack = mediaStore.upsertLibraryTrack({
    identityKey: "name:track:example:unicode",
    title: "Unicode Song",
  });
  const playlist = addPlaylist("Legacy split", { track_id: oldTrack.id, album_id: oldAlbum.id });

  mediaStore.splitLegacyKeyedLibraryRows([
    {
      fromTrackId: oldTrack.id,
      toTrackId: newTrack.id,
      fromAlbumId: oldAlbum.id,
      toAlbumId: newAlbum.id,
      fromArtistId: artist.id,
      toArtistId: artist.id,
    },
  ]);

  assert.deepEqual(playlistLink(playlist.id), {
    library_track_id: newTrack.id,
    library_album_id: newAlbum.id,
  });
});
