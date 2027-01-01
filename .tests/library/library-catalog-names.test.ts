import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeEach, test } from "vite-plus/test";
import * as v from "valibot";
import { albumSchema, toNormalizedAlbum } from "../../lib/metadataMappers.ts";
import {
  cleanupIsolatedState,
  createMockHttpServer,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [
  state,
  { db },
  { dbOps },
  store,
  query,
  subsonic,
  names,
  provider,
  { rebuildLibrarySearchIndex },
  { scanMusicRoot },
] = await setupIsolatedBackend(
  "library-catalog-names",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/libraryQueryService.ts"),
  () => import("../../backend/services/libraryQuery/subsonicPages.ts"),
  () => import("../../backend/services/libraryCatalogNames.ts"),
  () => import("../../backend/services/providers/metadataProvider.ts"),
  () => import("../../backend/services/librarySearchIndex.ts"),
  () => import("../../backend/services/libraryFileScanner.ts"),
);

const ARTIST = "a0000000-0000-4000-8000-000000000001";
const GROUP = "a0000000-0000-4000-8000-000000000002";
const SONG = "a0000000-0000-4000-8000-000000000003";
const JAPANESE_EDITION = "a0000000-0000-4000-8000-000000000004";

const albumDocument = {
  id: GROUP,
  title: "First Love",
  nativeTitle: "初恋",
  artistId: ARTIST,
  artists: [
    { id: ARTIST, name: "Hikaru Utada", nativeName: "宇多田ヒカル", sortName: "Utada, Hikaru" },
  ],
  releases: [
    {
      id: JAPANESE_EDITION,
      title: "First Love",
      nativeTitle: "初恋",
      status: "Official",
      tracks: [
        { id: "t1", recordingId: SONG, title: "The Way", nativeTitle: "道", trackNumber: 1 },
      ],
    },
  ],
};

const translatedAlbum = () => toNormalizedAlbum(v.parse(albumSchema, albumDocument));

beforeEach(() => {
  resetDatabase(db);
  db.prepare("DELETE FROM settings WHERE key = 'libraryCatalogNames'").run();
  query.invalidateLibraryQueryCache();
  provider.clearMetadataProviderCaches();
});

afterAll(() => cleanupIsolatedState(state));

function addJapaneseAlbum() {
  const artist = store.upsertLibraryArtist({
    identityKey: `mbid:${ARTIST}`,
    mbid: ARTIST,
    name: "宇多田ヒカル",
  });
  const album = store.upsertLibraryAlbum({
    identityKey: `release-group:${GROUP}`,
    releaseGroupMbid: GROUP,
    artistId: artist.id,
    title: "初恋",
    albumArtist: "宇多田ヒカル",
    metadata: { requestedRelease: JAPANESE_EDITION, trackListComplete: true },
  });
  const track = store.upsertLibraryTrack({
    identityKey: `recording:${SONG}`,
    mbid: SONG,
    title: "道",
    artistName: "宇多田ヒカル",
    metadata: { tags: { title: "道", album: "初恋" } },
  });
  store.linkLibraryAlbumTrack({
    albumId: album.id,
    trackId: track.id,
    discNumber: 1,
    trackNumber: 1,
  });
  store.upsertLibraryMediaFile({
    source: "aurral",
    path: "/music/way.flac",
    trackId: track.id,
    albumId: album.id,
  });
  return { artist, album, track };
}

async function withCatalogue(
  handler: Parameters<typeof createMockHttpServer>[0],
  run: () => Promise<void>,
) {
  const server = await createMockHttpServer(handler);
  const previous = dbOps.getSettings();
  dbOps.updateSettings({
    integrations: { ...previous.integrations, metadata: { baseUrl: server.url } },
  });
  provider.clearMetadataProviderCaches();
  try {
    await run();
  } finally {
    dbOps.updateSettings(previous);
    provider.clearMetadataProviderCaches();
    await server.close();
  }
}

const found = (kind: "artists" | "albums" | "tracks", search: string) =>
  query.getLibraryPage({ kind, query: search, pageSize: 10 }).total;

test("a one-time pass gives music already in the Library its English name and keeps the original", async () => {
  addJapaneseAlbum();
  const lookups: string[] = [];
  await withCatalogue(
    (request, response) => {
      const url = new URL(request.url ?? "", "http://catalogue");
      response.setHeader("Content-Type", "application/json");
      if (url.pathname === "/v1/name-lookup") {
        lookups.push(url.search);
        const albums = url.searchParams.has("albums") ? [GROUP] : [];
        response.end(JSON.stringify({ albums, artists: [] }));
        return;
      }
      response.end(JSON.stringify(albumDocument));
    },
    async () => {
      while ((await names.syncLibraryCatalogNames()).remaining);
      assert.equal((await names.syncLibraryCatalogNames()).remaining, false);
      assert.equal(lookups.length, 2);
    },
  );

  const { artists, albums, tracks } = query.getLibrary();
  assert.equal(artists[0]?.name, "Hikaru Utada");
  assert.equal(artists[0]?.metadata?.nativeName, "宇多田ヒカル");
  assert.equal(albums[0]?.title, "First Love");
  assert.equal(albums[0]?.albumArtist, "Hikaru Utada");
  assert.equal(albums[0]?.metadata?.nativeTitle, "初恋");
  assert.equal(tracks[0]?.title, "The Way");
  assert.equal(tracks[0]?.artistName, "Hikaru Utada");
  assert.equal(tracks[0]?.metadata?.nativeTitle, "道");
});

test("the pass waits for a catalogue that does not serve original names yet", async () => {
  addJapaneseAlbum();
  await withCatalogue(
    (_request, response) => {
      response.statusCode = 404;
      response.end("{}");
    },
    async () => {
      assert.equal((await names.syncLibraryCatalogNames()).remaining, false);
      assert.equal(await names.scheduleLibraryNameSync(), true);
    },
  );
});

test("either name finds the same artist, album and song", () => {
  addJapaneseAlbum();
  names.recordAlbumNames(GROUP, translatedAlbum());
  for (const rebuild of [false, true]) {
    if (rebuild) rebuildLibrarySearchIndex();
    for (const search of ["Hikaru Utada", "宇多田ヒカル", "ヒカ"]) {
      assert.equal(found("artists", search), 1, search);
      assert.equal(found("albums", search), 1, search);
      assert.equal(found("tracks", search), 1, search);
    }
    for (const search of ["First Love", "初恋"]) {
      assert.equal(found("albums", search), 1, search);
      assert.equal(found("tracks", search), 1, search);
    }
    for (const search of ["The Way", "道"]) assert.equal(found("tracks", search), 1, search);
    const page = subsonic.getLibrarySearchPage({ query: "宇多田ヒカル" });
    assert.deepEqual(
      [page.artists.length, page.albums.albums.length, page.tracks.tracks.length],
      [1, 1, 1],
    );
  }
});

test("a song without a recording ID is found by both names of its album", () => {
  const { album } = addJapaneseAlbum();
  const untagged = store.upsertLibraryTrack({ identityKey: "file:bonus", title: "Bonus" });
  store.linkLibraryAlbumTrack({ albumId: album.id, trackId: untagged.id, trackNumber: 2 });
  store.upsertLibraryMediaFile({
    source: "aurral",
    path: "/music/bonus.flac",
    trackId: untagged.id,
    albumId: album.id,
  });
  names.recordAlbumNames(GROUP, translatedAlbum());
  for (const search of ["Bonus First Love", "Bonus 初恋"]) {
    assert.equal(found("tracks", search), 1, search);
  }
});

test("scanning files tagged with the original names again keeps both names", () => {
  addJapaneseAlbum();
  names.recordAlbumNames(GROUP, translatedAlbum());
  addJapaneseAlbum();
  const { artists, albums, tracks } = query.getLibrary();
  assert.deepEqual(
    [artists[0]?.name, artists[0]?.metadata?.nativeName],
    ["Hikaru Utada", "宇多田ヒカル"],
  );
  assert.deepEqual(
    [albums[0]?.title, albums[0]?.albumArtist, albums[0]?.metadata?.nativeTitle],
    ["First Love", "Hikaru Utada", "初恋"],
  );
  assert.deepEqual(
    [tracks[0]?.title, tracks[0]?.artistName, tracks[0]?.metadata?.nativeTitle],
    ["The Way", "Hikaru Utada", "道"],
  );
});

test("an album keeps a title that is not its original one", () => {
  const { album } = addJapaneseAlbum();
  db.prepare("UPDATE library_albums SET title = 'First Love (2022 Mix)' WHERE id = ?").run(
    album.id,
  );
  names.recordAlbumNames(GROUP, translatedAlbum());
  const [stored] = query.getLibrary().albums;
  assert.equal(stored?.title, "First Love (2022 Mix)");
  assert.equal(stored?.metadata?.nativeTitle, "初恋");
});

test("an untagged file with the original names joins the renamed album", async () => {
  const { artist } = addJapaneseAlbum();
  names.recordAlbumNames(GROUP, translatedAlbum());
  const root = path.join(state.baseDir, "music");
  const filePath = path.join(root, "宇多田ヒカル", "初恋", "02 光.flac");
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, "fixture");
  await scanMusicRoot({
    rootPath: root,
    metadataReader: async () => ({
      common: {
        artist: "宇多田ヒカル",
        albumartist: "宇多田ヒカル",
        album: "初恋",
        title: "光",
        track: { no: 2, of: null },
        disk: { no: 1, of: null },
        movementIndex: { no: null, of: null },
      },
      format: {},
    }),
  });
  assert.equal(db.prepare("SELECT COUNT(*) FROM library_artists").pluck().get(), 1);
  assert.equal(db.prepare("SELECT COUNT(*) FROM library_albums").pluck().get(), 1);
  assert.equal(query.getLibrary().artists[0]?.id, artist.id);
});
