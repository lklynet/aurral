import assert from "node:assert/strict";
import { test, afterAll } from "vite-plus/test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { requireFixture } from "../playlists/fixtures.ts";

const [isolatedState, { db }, libraryStore, searchIndex] = await setupIsolatedBackend(
  "library-search-index-contract",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/librarySearchIndex.ts"),
);

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("album and track search syncs report changed and unchanged documents", () => {
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "search-contract:artist",
    mbid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    name: "Search Contract Artist",
    syncSearch: false,
  });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: "search-contract:album",
    artistId: artist.id,
    title: "Search Contract Album",
    albumArtist: artist.name,
    syncSearch: false,
  });
  const track = libraryStore.upsertLibraryTrack({
    identityKey: "search-contract:track",
    title: "Search Contract Track",
    artistName: artist.name,
    syncSearch: false,
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: album.id,
    trackId: track.id,
    syncSearch: false,
  });

  assert.equal(searchIndex.syncLibrarySearchAlbum(album.id), true);
  assert.equal(searchIndex.syncLibrarySearchAlbum(album.id), false);
  assert.equal(searchIndex.syncLibrarySearchTrack(track.id), true);
  assert.equal(searchIndex.syncLibrarySearchTrack(track.id), false);

  assert.equal(
    db
      .prepare<unknown[], { count: number }>(
        "SELECT COUNT(*) AS count FROM library_search_documents WHERE entity_id IN (?, ?)",
      )
      .get(album.id, track.id)!.count,
    2,
  );
});

test("targeted configured rescans update related searches and preserve failed or untouched files", async () => {
  const { getLibraryPage } = await import("../../backend/services/libraryQueryService.ts");
  const { scanConfiguredLibrary } = await import("../../backend/services/libraryIndexService.ts");
  const root = path.join(isolatedState.dataDir, "music");
  await mkdir(root, { recursive: true });
  const files = [path.join(root, "first.flac"), path.join(root, "second.flac")];
  const writeAudio = async (index: number, album: string, title: string, genre: string) => {
    const word = (value: number) => {
      const buffer = Buffer.alloc(4);
      buffer.writeUInt32LE(value);
      return buffer;
    };
    const tags = [
      "ARTIST=Incremental Artist",
      `ALBUM=${album}`,
      `TITLE=${title}`,
      `GENRE=${genre}`,
      "MUSICBRAINZ_ALBUMARTISTID=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      "MUSICBRAINZ_ALBUMID=cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      `MUSICBRAINZ_TRACKID=dddddddd-dddd-4ddd-8ddd-${String(index).padStart(12, "0")}`,
    ];
    const comment = Buffer.concat([
      word(0),
      word(tags.length),
      ...tags.flatMap((tag) => {
        const buffer = Buffer.from(tag);
        return [word(buffer.length), buffer];
      }),
    ]);
    const streamInfo = Buffer.alloc(34);
    streamInfo.writeUInt16BE(4096, 0);
    streamInfo.writeUInt16BE(4096, 2);
    streamInfo.writeUInt32BE((44100 << 12) | (1 << 9) | (15 << 4), 10);
    const header = Buffer.alloc(4);
    header[0] = 0x84;
    header.writeUIntBE(comment.length, 1, 3);
    await writeFile(
      requireFixture(files[index]),
      Buffer.concat([Buffer.from("fLaC"), Buffer.from([0, 0, 0, 34]), streamInfo, header, comment]),
    );
  };
  const scan = (changedPaths: string[] | null = null) =>
    scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false, changedPaths, force: true });
  const read = (query: string, availableOnly: boolean = true) =>
    getLibraryPage({ kind: "tracks", pageSize: 100, query, availableOnly });
  await writeAudio(0, "Original Album", "First Song", "Rock");
  await writeAudio(1, "Original Album", "Second Song", "Rock");
  await scan();
  const ids = read("Original Album")
    .items.map((track) => track.id)
    .sort();
  assert.equal(ids.length, 2);
  await writeAudio(0, "Renamed Album", "Updated First", "Jazz");
  await scan([requireFixture(files[0])]);
  assert.deepEqual(
    read("Renamed Album")
      .items.map((track) => track.id)
      .sort(),
    ids,
  );
  assert.equal(read("Original Album").total, 0);
  assert.equal(read("Updated First").total, 1);
  assert.equal(read("First Song").total, 0);
  assert.equal(read("Second Song").total, 1);
  assert.deepEqual(
    getLibraryPage({ kind: "genres" }).items.map((genre) => genre.name),
    ["Jazz", "Rock"],
  );

  await writeFile(requireFixture(files[0]), "unreadable");
  const failed = await scan([requireFixture(files[0])]);
  assert.equal(failed.local.filesFailed, 1);
  assert.equal(read("Updated First").total, 1);
  await rm(requireFixture(files[0]));
  await scan([requireFixture(files[0])]);
  assert.equal(read("Updated First").total, 0);
  assert.equal(read("Updated First", false).total, 0);
  assert.equal(read("Second Song").total, 1);
  await writeAudio(0, "Renamed Album", "Restored First", "Folk");
  await scan([requireFixture(files[0])]);
  assert.equal(read("Restored First").total, 1);
  assert.equal(read("Updated First").total, 0);
  assert.equal(read("Second Song").total, 1);
  assert.deepEqual(
    getLibraryPage({ kind: "genres" }).items.map((genre) => genre.name),
    ["Folk", "Rock"],
  );
});

test("merging a fallback artist into its resolved artist updates moved album and track searches", async () => {
  const { getLibraryPage } = await import("../../backend/services/libraryQueryService.ts");
  const fallbackKey = libraryStore.buildFallbackIdentityKey("artist", "Merge Searché");
  const fallback = libraryStore.upsertLibraryArtist({
    identityKey: fallbackKey,
    name: "Merge Searche",
  });
  const resolvedId = Number(
    db
      .prepare(
        `INSERT INTO library_artists (identity_key, mbid, name, created_at, updated_at)
     VALUES ('mbid:eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'Merge Searché', '', '')`,
      )
      .run().lastInsertRowid,
  );
  searchIndex.syncLibrarySearchArtist(resolvedId);
  const albumIds: number[] = [];
  for (const index of [1, 2]) {
    const album = libraryStore.upsertLibraryAlbum({
      identityKey: `merge-search:album-${index}`,
      artistId: fallback.id,
      title: `Moved Album ${index}`,
    });
    const track = libraryStore.upsertLibraryTrack({
      identityKey: `merge-search:track-${index}`,
      title: `Moved Track ${index}`,
      artistName: "Merge Searche",
    });
    libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id });
    libraryStore.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "aurral",
      path: `/merge-search/${index}.flac`,
    });
    albumIds.push(album.id);
  }

  assert.equal(
    libraryStore.upsertLibraryArtist({ identityKey: fallbackKey, name: "Merge Searche" }).id,
    resolvedId,
  );

  const search = <Kind extends "albums" | "tracks" | "artists">(kind: Kind, query: string) =>
    getLibraryPage({ kind, query, pageSize: 100 }).items;
  assert.deepEqual(
    search("albums", "Merge Searché")
      .map((album) => album.id)
      .sort(),
    albumIds.sort(),
  );
  assert.equal(search("tracks", "Merge Searché").length, 2);
  assert.deepEqual(
    search("artists", "Merge Search").map((artist) => artist.id),
    [resolvedId],
  );
  assert.equal(
    db
      .prepare<unknown[], { "1": unknown }>(
        "SELECT 1 FROM library_search_documents WHERE entity_kind = 'artist' AND entity_id = ?",
      )
      .get(fallback.id),
    undefined,
  );
});

test("full scans with small changes sync search incrementally and keep FTS triggers intact after rebuild", async () => {
  const { getLibraryPage } = await import("../../backend/services/libraryQueryService.ts");
  const { scanConfiguredLibrary } = await import("../../backend/services/libraryIndexService.ts");
  const root = path.join(isolatedState.dataDir, "music-small-delta");
  await mkdir(root, { recursive: true });
  const filePath = path.join(root, "delta.flac");
  const word = (value: number) => {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32LE(value);
    return buffer;
  };
  const writeTrack = async (title: string) => {
    const tags = [
      "ARTIST=Delta Artist",
      "ALBUM=Delta Album",
      `TITLE=${title}`,
      "MUSICBRAINZ_ALBUMARTISTID=12121212-1212-4121-8121-121212121212",
      "MUSICBRAINZ_ALBUMID=34343434-3434-4343-8343-343434343434",
      "MUSICBRAINZ_TRACKID=56565656-5656-4565-8565-565656565656",
    ];
    const comment = Buffer.concat([
      word(0),
      word(tags.length),
      ...tags.flatMap((tag) => {
        const buffer = Buffer.from(tag);
        return [word(buffer.length), buffer];
      }),
    ]);
    const streamInfo = Buffer.alloc(34);
    streamInfo.writeUInt16BE(4096, 0);
    streamInfo.writeUInt16BE(4096, 2);
    streamInfo.writeUInt32BE((44100 << 12) | (1 << 9) | (15 << 4), 10);
    const header = Buffer.alloc(4);
    header[0] = 0x84;
    header.writeUIntBE(comment.length, 1, 3);
    await writeFile(
      filePath,
      Buffer.concat([Buffer.from("fLaC"), Buffer.from([0, 0, 0, 34]), streamInfo, header, comment]),
    );
  };

  await writeTrack("Before Full Scan");
  await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });
  assert.equal(
    getLibraryPage({ kind: "tracks", query: "Before Full Scan", pageSize: 10 }).total,
    1,
  );

  // A sentinel search doc proves a small full scan did not wipe and rebuild the whole FTS table.
  db.prepare(
    "INSERT INTO library_search_documents (entity_kind, entity_id, title) VALUES ('artist', 999991, 'Sentinel Artist')",
  ).run();
  await writeTrack("After Full Scan");
  await scanConfiguredLibrary({
    musicRoot: root,
    includeReadOnly: false,
    force: true,
  });
  assert.equal(getLibraryPage({ kind: "tracks", query: "After Full Scan", pageSize: 10 }).total, 1);
  assert.equal(
    getLibraryPage({ kind: "tracks", query: "Before Full Scan", pageSize: 10 }).total,
    0,
  );
  assert.ok(
    db
      .prepare<unknown[], { "1": unknown }>(
        "SELECT 1 FROM library_search_documents WHERE entity_kind = 'artist' AND entity_id = 999991",
      )
      .get(),
  );

  assert.equal(searchIndex.rebuildLibrarySearchIndex(), true);
  assert.equal(
    db
      .prepare<[], { count: number }>(
        `SELECT COUNT(*) AS count FROM sqlite_master
         WHERE type = 'trigger' AND name IN (
           'library_search_documents_ai',
           'library_search_documents_au',
           'library_search_documents_ad'
         )`,
      )
      .get()!.count,
    3,
  );
  assert.equal(getLibraryPage({ kind: "tracks", query: "After Full Scan", pageSize: 10 }).total, 1);
});
