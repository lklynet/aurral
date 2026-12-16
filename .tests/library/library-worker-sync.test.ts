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

  const restructured = files(`/${key}.flac`);
  restructured.restructured = true;
  assert.deepEqual(
    changedFileMbids(restructured, scanned),
    refreshAll,
    "a re-indexed, removed or merged file can change albums no file names",
  );
});

test("targeted scan invokes onFilesIndexed with ready queue tracks and scoped download job metadata", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { vi } = await import("vite-plus/test");
  const { writeFlacFixture } = await import("../helpers/flacFixture.ts");
  const { db } = await import("../../backend/config/db-sqlite.ts");
  const { ChangedFiles } = await import("../../backend/services/libraryFileScanner.ts");
  const { scanConfiguredLibrary } = await import("../../backend/services/libraryIndexService.ts");
  const { readyQueueTracksForPaths } = await import("../../backend/services/queueTracks.ts");
  const { downloadTracker } =
    await import("../../backend/services/downloadJobs/downloadTracker.ts");

  const root = await mkdtemp(path.join(tmpdir(), "aurral-targeted-ready-"));
  const filePath = path.join(root, "Fast Artist", "Fast Album", "01 - Fast Song.flac");
  const artistMbid = "66666666-6666-4666-8666-666666666666";
  const albumMbid = "77777777-7777-4777-8777-777777777777";
  const trackMbid = "88888888-8888-4888-8888-888888888888";
  const jobId = downloadTracker.addJob(
    {
      artistName: "Fast Artist",
      artistMbid,
      albumName: "Fast Album",
      albumMbid,
      trackName: "Fast Song",
      trackMbid,
    },
    "library",
  );
  assert.ok(jobId);
  downloadTracker.setDone(jobId, filePath, "Fast Album");

  const events: string[] = [];
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
    events.push("fetch");
    return Promise.resolve(new Response(JSON.stringify({}), { status: 404 }));
  });

  try {
    await writeFlacFixture(filePath, {
      artist: "Fast Artist",
      album: "Fast Album",
      title: "Fast Song",
      track: 1,
    });
    const changedFiles = new ChangedFiles();
    let readyAtCallback: ReturnType<typeof readyQueueTracksForPaths> = [];
    await scanConfiguredLibrary({
      musicRoot: root,
      includeReadOnly: false,
      changedPaths: [filePath],
      changedFiles,
      onFilesIndexed: () => {
        events.push("indexed");
        readyAtCallback = readyQueueTracksForPaths([...changedFiles]);
      },
    });

    assert.equal(changedFiles.has(filePath), true);
    assert.equal(events[0], "indexed");
    assert.equal(readyAtCallback.length, 1);
    assert.equal(readyAtCallback[0]?.jobId, jobId);
    assert.equal(readyAtCallback[0]?.title, "Fast Song");
    assert.equal(readyAtCallback[0]?.artist, "Fast Artist");
    assert.equal(readyAtCallback[0]?.artistMbid, artistMbid);
    assert.equal(readyAtCallback[0]?.albumMbid, albumMbid);
    assert.equal(readyAtCallback[0]?.trackMbid, trackMbid);
    assert.match(readyAtCallback[0]?.streamPath ?? "", /^\/library\/stream\/\d+\/\d+$/);
  } finally {
    fetchSpy.mockRestore();
    db.prepare("DELETE FROM download_jobs WHERE id = ?").run(jobId);
    db.prepare("DELETE FROM library_media_files WHERE path = ?").run(filePath);
    db.prepare("DELETE FROM library_tracks WHERE mbid = ?").run(trackMbid);
    db.prepare("DELETE FROM library_albums WHERE release_group_mbid = ?").run(albumMbid);
    db.prepare("DELETE FROM library_artists WHERE mbid = ?").run(artistMbid);
    await rm(root, { recursive: true, force: true });
  }
});
