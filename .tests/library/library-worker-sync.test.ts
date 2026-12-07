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
  const { ChangedFiles } = await import("../../backend/services/libraryFileScanner.ts");
  const { db } = await import("../../backend/config/db-sqlite.ts");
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

  const files = (...paths: string[]) => {
    const changed = new ChangedFiles();
    for (const filePath of paths) changed.add(filePath);
    return changed;
  };
  const scanned = { metadataResolved: false, resumed: false };
  const refreshAll = { albumMbids: null, artistMbids: null };
  assert.deepEqual(changedFileMbids(files(`/${key}.flac`), scanned), {
    albumMbids: ["m-album", "m-group"],
    artistMbids: ["m-artist"],
  });
  assert.deepEqual(changedFileMbids(files(), scanned), { albumMbids: [], artistMbids: [] });
  assert.deepEqual(changedFileMbids(files(), { ...scanned, metadataResolved: true }), refreshAll);
  assert.deepEqual(
    changedFileMbids(files(`/${key}.flac`), { ...scanned, metadataResolved: true }),
    refreshAll,
  );
  assert.deepEqual(
    changedFileMbids(files(`/${key}.flac`, `/${key}-gone.flac`), scanned),
    refreshAll,
  );
  assert.deepEqual(
    changedFileMbids(files(`/${key}.flac`), { ...scanned, resumed: true }),
    refreshAll,
    "a resumed or retried scan lost the files its earlier attempt changed",
  );

  const bare = upsertLibraryArtist({ identityKey: `${key}:bare-artist`, name: "Untagged" });
  const bareAlbum = upsertLibraryAlbum({
    identityKey: `${key}:bare-album`,
    artistId: bare.id,
    title: "Untagged Album",
  });
  const bareTrack = upsertLibraryTrack({
    identityKey: `${key}:bare-track`,
    title: "Bare",
    artistName: "Untagged",
  });
  linkLibraryAlbumTrack({ albumId: bareAlbum.id, trackId: bareTrack.id, trackNumber: 1 });
  upsertLibraryMediaFile({
    trackId: bareTrack.id,
    albumId: bareAlbum.id,
    source: "aurral",
    path: `/${key}-bare.flac`,
    available: true,
  });
  assert.deepEqual(
    changedFileMbids(files(`/${key}-bare.flac`), scanned),
    refreshAll,
    "changed files that name no album or artist can't say what to refresh",
  );

  db.prepare("INSERT INTO library_album_credits (album_id, artist_mbid) VALUES (?, ?)").run(
    album.id,
    "m-credited",
  );
  assert.deepEqual(changedFileMbids(files(`/${key}.flac`), scanned), {
    albumMbids: ["m-album", "m-group"],
    artistMbids: ["m-credited", "m-artist"],
  });

  const retagged = files(`/${key}-bare.flac`);
  retagged.previousAlbumIds.add(album.id);
  assert.deepEqual(changedFileMbids(retagged, scanned), {
    albumMbids: ["m-album", "m-group"],
    artistMbids: ["m-credited", "m-artist"],
  });
  retagged.previousAlbumIds.add(album.id + 1_000_000);
  assert.deepEqual(changedFileMbids(retagged, scanned), refreshAll);
});
