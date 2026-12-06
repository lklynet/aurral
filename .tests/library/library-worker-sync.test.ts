import assert from "node:assert/strict";
import { test } from "vite-plus/test";

test("completed child scans invalidate the API's library cache", async () => {
  const { db } = await import("../../backend/config/db-sqlite.ts");
  const {
    linkLibraryAlbumTrack,
    upsertLibraryAlbum,
    upsertLibraryArtist,
    upsertLibraryMediaFile,
    upsertLibraryTrack,
  } = await import("../../backend/services/libraryMediaStore.ts");
  const { getLibrary } = await import("../../backend/services/libraryQueryService.ts");
  const { forwardWorkerBroadcast } = await import("../../backend/services/appRuntime.ts");
  const key = `worker-cache-${process.pid}-${Date.now()}`;
  const artist = upsertLibraryArtist({ identityKey: `${key}:artist`, name: "Before Scan" });
  const album = upsertLibraryAlbum({
    identityKey: `${key}:album`,
    artistId: artist.id,
    title: "Album",
  });
  const track = upsertLibraryTrack({
    identityKey: `${key}:track`,
    title: "Track",
    artistName: "Before Scan",
  });
  linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "aurral",
    path: `/${key}.flac`,
    available: true,
  });
  const artistName = () => getLibrary().artists.find((item) => item.id === artist.id)?.name;
  assert.equal(artistName(), "Before Scan");
  db.prepare("UPDATE library_artists SET name = ? WHERE id = ?").run("After Scan", artist.id);
  assert.equal(artistName(), "Before Scan");

  await forwardWorkerBroadcast({
    type: "websocket-broadcast",
    channel: "library",
    data: { type: "library_scan_completed" },
  });
  assert.equal(artistName(), "After Scan");
});

test("a completed scan names the albums and artists of the files it changed, or none when it can't", async () => {
  const { changedFileMbids } = await import("../../backend/services/libraryScanWorker.ts");
  const { linkLibraryAlbumTrack, upsertLibraryAlbum, upsertLibraryArtist } =
    await import("../../backend/services/libraryMediaStore.ts");
  const { upsertLibraryMediaFile, upsertLibraryTrack } =
    await import("../../backend/services/libraryMediaStore.ts");
  const key = `scan-ids-${process.pid}-${Date.now()}`;
  const artist = upsertLibraryArtist({
    identityKey: `${key}:artist`,
    name: "Named",
    mbid: "m-artist",
  });
  const album = upsertLibraryAlbum({
    identityKey: `${key}:album`,
    artistId: artist.id,
    title: "Album",
    mbid: "m-album",
    releaseGroupMbid: "m-group",
  });
  const track = upsertLibraryTrack({
    identityKey: `${key}:track`,
    title: "Track",
    artistName: "Named",
  });
  linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "aurral",
    path: `/${key}.flac`,
    available: true,
  });

  assert.deepEqual(changedFileMbids(new Set([`/${key}.flac`]), false), {
    albumMbids: ["m-album", "m-group"],
    artistMbids: ["m-artist"],
  });
  assert.deepEqual(changedFileMbids(new Set(), false), { albumMbids: [], artistMbids: [] });
  assert.deepEqual(changedFileMbids(new Set(), true), { albumMbids: null, artistMbids: null });
  assert.deepEqual(changedFileMbids(new Set([`/${key}.flac`]), true), {
    albumMbids: null,
    artistMbids: null,
  });
  assert.deepEqual(changedFileMbids(new Set([`/${key}.flac`, `/${key}-gone.flac`]), false), {
    albumMbids: null,
    artistMbids: null,
  });
});
