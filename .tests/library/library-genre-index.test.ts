import assert from "node:assert/strict";
import { afterAll, beforeEach, test, vi } from "vite-plus/test";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [state, { db }, store, query, { initializeLibraryGenreIndex, rebuildLibraryGenreIndex }] =
  await setupIsolatedBackend(
    "library-genre-index",
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/services/libraryMediaStore.ts"),
    () => import("../../backend/services/libraryQueryService.ts"),
    () => import("../../backend/config/library-genre-index.ts"),
  );
beforeEach(() => {
  resetDatabase(db);
  query.invalidateLibraryQueryCache();
});
afterAll(() => cleanupIsolatedState(state));

test("genre reads enforce precedence, effective playable counts, availability, and updates", () => {
  const artist = store.upsertLibraryArtist({
    identityKey: "genre:artist",
    name: "Genre Artist",
    metadata: { genres: ["Rock"] },
  });
  const album = store.upsertLibraryAlbum({
    identityKey: "genre:album",
    artistId: artist.id,
    title: "Genre Album",
    metadata: { genres: ["Jazz", "Jazz"] },
  });
  const track = store.upsertLibraryTrack({
    identityKey: "genre:track",
    title: "Genre Track",
    metadata: { tags: { genres: ["Soul", " Soul "], genre: " Ambient " } },
  });
  store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id });
  const file = {
    trackId: track.id,
    albumId: album.id,
    source: "aurral",
    path: "/genre/track.flac",
  };
  store.upsertLibraryMediaFile(file);
  const read = (genre: string) => query.getLibraryPage({ kind: "tracks", genre, pageSize: 100 });
  const genres = () => query.getLibraryPage({ kind: "genres", pageSize: 100 }).items;

  assert.deepEqual(
    read("jazz").items.map((item) => item.id),
    [track.id],
  );
  assert.equal(read("rock").total, 0);
  assert.equal(read("soul").total, 0);
  assert.deepEqual(genres(), [{ name: "Jazz", artists: 1, albums: 1, tracks: 1 }]);
  assert.deepEqual(query.getLibraryGenres(), [{ value: "Jazz", albumCount: 1, songCount: 1 }]);

  store.upsertLibraryAlbum({
    identityKey: album.identity_key,
    artistId: artist.id,
    title: album.title,
    metadata: { genres: [] },
  });
  assert.equal(read("jazz").total, 0);
  assert.equal(read("rock").total, 1);
  assert.deepEqual(genres(), [{ name: "Rock", artists: 1, albums: 1, tracks: 1 }]);

  store.upsertLibraryArtist({
    identityKey: artist.identity_key,
    name: artist.name,
    metadata: { genres: [] },
  });
  assert.equal(read("rock").total, 0);
  assert.equal(read("soul").total, 1);
  assert.equal(read("ambient").total, 1);
  assert.deepEqual(genres(), [
    { name: "Ambient", artists: 1, albums: 1, tracks: 1 },
    { name: "Soul", artists: 1, albums: 1, tracks: 1 },
  ]);

  store.upsertLibraryTrack({
    identityKey: track.identity_key,
    title: track.title,
    metadata: { genre: "Folk" },
  });
  assert.equal(read("soul").total, 0);
  assert.equal(read("ambient").total, 0);
  assert.equal(read("folk").total, 1);
  assert.deepEqual(
    genres().map((entry) => entry.name),
    ["Folk"],
  );

  store.upsertLibraryMediaFile({ ...file, available: false });
  assert.deepEqual(query.getLibraryGenres({ availableOnly: true }), []);
  assert.deepEqual(query.getLibraryGenres({ source: "readonly" }), []);
  assert.deepEqual(
    query.getLibraryPage({ kind: "genres", availableOnly: true, pageSize: 100 }).items,
    [],
  );
  assert.deepEqual(genres(), [{ name: "Folk", artists: 1, albums: 1, tracks: 1 }]);
  assert.deepEqual(
    query.getLibraryGenres().map((genre) => genre.value),
    ["Folk"],
  );
  assert.equal(
    query.getLibraryPage({ kind: "tracks", genre: "folk", availableOnly: true }).total,
    0,
  );
  assert.equal(read("folk").total, 1);
  assert.equal(
    query.getLibraryPage({ kind: "tracks", genre: "folk", source: "readonly" }).total,
    0,
  );

  db.prepare("UPDATE library_tracks SET metadata_json = '{' WHERE id = ?").run(track.id);
  rebuildLibraryGenreIndex(db);
  query.rebuildLibraryGenreStats();
  assert.equal(read("folk").total, 0);
  db.prepare("DELETE FROM library_artists WHERE id = ?").run(artist.id);
  query.invalidateLibraryQueryCache();
  assert.deepEqual(genres(), []);
});

test("album pages reuse the last genre list after a download, and the Genres page counts again", (t) => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60 * 60_000 });
  t.onTestFinished(() => void vi.useRealTimers());
  const addAlbum = (name: string) => {
    const artist = store.upsertLibraryArtist({ identityKey: `reuse:${name}`, name });
    const album = store.upsertLibraryAlbum({
      identityKey: `reuse:${name}`,
      artistId: artist.id,
      title: name,
      metadata: { genres: [name] },
    });
    const track = store.upsertLibraryTrack({ identityKey: `reuse:${name}`, title: name });
    store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id });
    store.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "aurral",
      path: `/reuse/${name}.flac`,
    });
  };
  const albumPage = () => query.getLibraryPage({ kind: "albums", pageSize: 20 });
  const names = (genres: readonly { name: string }[]) => genres.map((genre) => genre.name);

  addAlbum("Dub");
  assert.deepEqual(names(albumPage().genres), ["Dub"]);
  addAlbum("Ska");
  assert.equal(albumPage().total, 2);
  assert.deepEqual(names(albumPage().genres), ["Dub"]);
  assert.deepEqual(names(query.getLibraryPage({ kind: "genres" }).items), ["Dub", "Ska"]);

  vi.setSystemTime(Date.now() + 60 * 60_000);
  assert.deepEqual(names(albumPage().genres), ["Dub", "Ska"]);
});

test("startup backfills existing genres, upgrades legacy schemas, and leaves library rows untouched", () => {
  const artist = store.upsertLibraryArtist({
    identityKey: "genre:legacy-artist",
    name: "Legacy Artist",
  });
  const album = store.upsertLibraryAlbum({
    identityKey: "genre:legacy-album",
    artistId: artist.id,
    title: "Legacy Album",
  });
  const track = store.upsertLibraryTrack({
    identityKey: "genre:legacy",
    title: "Legacy Track",
    metadata: { genre: "Pop" },
  });
  store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id });
  store.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "aurral",
    path: "/genre/legacy.flac",
  });
  for (const { name } of db
    .prepare<unknown[], { name: unknown }>(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name GLOB 'library_genres_*'",
    )
    .all()) {
    db.exec(`DROP TRIGGER ${name}`);
  }
  db.exec("DROP TABLE library_entity_genres");
  const before = db
    .prepare<unknown[], import("../../backend/db/rows.ts").LibraryTracksRow>(
      "SELECT * FROM library_tracks WHERE id = ?",
    )
    .get(track.id);
  initializeLibraryGenreIndex(db);
  assert.deepEqual(
    db
      .prepare<unknown[], import("../../backend/db/rows.ts").LibraryTracksRow>(
        "SELECT * FROM library_tracks WHERE id = ?",
      )
      .get(track.id),
    before,
  );
  const read = (genre: string) =>
    query.getLibraryPage({ kind: "tracks", genre, pageSize: 100 }).total;
  assert.equal(read("pop"), 1);
  query.rebuildLibraryGenreStats();

  db.prepare("UPDATE library_tracks SET metadata_json = ? WHERE id = ?").run(
    JSON.stringify({ genre: "Blues; Soul" }),
    track.id,
  );
  db.exec(`DROP TABLE library_entity_genres;
    CREATE TABLE library_entity_genres (
      entity_kind TEXT NOT NULL,
      entity_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      PRIMARY KEY (entity_kind, entity_id, name)
    ) WITHOUT ROWID`);
  db.prepare(
    "INSERT INTO library_entity_genres (entity_kind, entity_id, name) VALUES ('tracks', ?, 'Blues; Soul')",
  ).run(track.id);
  db.prepare("UPDATE settings SET value = '3' WHERE key = 'libraryGenreIndexVersion'").run();
  initializeLibraryGenreIndex(db);
  query.invalidateLibraryQueryCache({ persistedGenres: false });
  assert.deepEqual(
    query.getLibraryPage({ kind: "genres" }).items.map((genre) => genre.name),
    ["Blues", "Soul"],
  );
  const totalChanges = () => db.prepare<unknown[], number>("SELECT total_changes()").pluck().get();
  const changes = totalChanges();
  initializeLibraryGenreIndex(db);
  assert.equal(totalChanges(), changes);
  db.prepare("DELETE FROM library_artists WHERE id = ?").run(artist.id);
  query.invalidateLibraryQueryCache();
});

test("genre normalization splits raw storefront tags, keeps compound names, caps at 3, and drops junk", () => {
  const artist = store.upsertLibraryArtist({
    identityKey: "genre:split-artist",
    name: "Split Artist",
  });
  const firstAlbum = store.upsertLibraryAlbum({
    identityKey: "genre:split-album-1",
    artistId: artist.id,
    title: "Split Album One",
    metadata: {
      tags: { genre: ["[Sp] Ignored Album Tag"] },
    },
  });
  const secondAlbum = store.upsertLibraryAlbum({
    identityKey: "genre:split-album-2",
    artistId: artist.id,
    title: "Split Album Two",
  });
  for (const [albumId, slug, rawGenre] of [
    [firstAlbum.id, "one", ["[Dz] Metalcore;Melodic Metalcore; Rock; Pop", "www.example.com"]],
    [secondAlbum.id, "two", ["Alt/Indie", "Drum & Bass", "www.example.com"]],
  ] as const) {
    const track = store.upsertLibraryTrack({
      identityKey: `genre:split-track-${slug}`,
      title: `Split Track ${slug}`,
      metadata: { tags: { genre: [...rawGenre] } },
    });
    store.linkLibraryAlbumTrack({ albumId, trackId: track.id });
    store.upsertLibraryMediaFile({
      trackId: track.id,
      albumId,
      source: "aurral",
      path: `/genre/split-${slug}.flac`,
    });
  }
  const albums = (genre: string) =>
    query.getLibraryPage({ kind: "albums", genre, pageSize: 100 }).items.map((item) => item.id);
  for (const genre of ["Metalcore", "Melodic Metalcore", "Rock"]) {
    assert.deepEqual(albums(genre.toLowerCase()), [firstAlbum.id]);
  }
  for (const genre of ["Alternative Rock", "Indie Rock", "Drum and Bass"]) {
    assert.deepEqual(albums(genre.toLowerCase()), [secondAlbum.id]);
  }
  assert.deepEqual(albums("pop"), []);
  assert.deepEqual(albums("metalcore;melodic metalcore; rock"), []);
  assert.deepEqual(albums("www.example.com"), []);
  assert.deepEqual(
    query.getLibraryPage({ kind: "genres", pageSize: 100 }).items.map((genre) => genre.name),
    ["Alternative Rock", "Drum and Bass", "Indie Rock", "Melodic Metalcore", "Metalcore", "Rock"],
  );
  db.prepare("DELETE FROM library_artists WHERE id = ?").run(artist.id);
  query.invalidateLibraryQueryCache();
});

test("genre spellings that differ only by case, spaces, hyphens or underscores are one genre", () => {
  const artist = store.upsertLibraryArtist({
    identityKey: "genre:spelling-artist",
    name: "Spelling Artist",
    metadata: { genres: ["Hip-Hop"] },
  });
  const albums = [["hip_hop"], ["Hip-Hop", "hip hop"]].map((genres, index) => {
    const album = store.upsertLibraryAlbum({
      identityKey: `genre:spelling-album-${index}`,
      artistId: artist.id,
      title: `Spelling ${index}`,
      metadata: { genres },
    });
    const track = store.upsertLibraryTrack({
      identityKey: `genre:spelling-track-${index}`,
      title: `Spelling ${index}`,
    });
    store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id });
    store.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "aurral",
      path: `/genre/spelling-${index}.flac`,
    });
    return album.id;
  });
  store.upsertLibraryArtist({
    identityKey: "genre:spelling-artist",
    name: "Spelling Artist",
    metadata: { genres: ["Hip-Hop", "hip hop"] },
  });
  for (const genre of ["Hip Hop", "hip-hop", "HIPHOP"]) {
    assert.deepEqual(
      query
        .getLibraryPage({ kind: "albums", genre, pageSize: 100 })
        .items.map((item) => item.id)
        .sort(),
      albums,
    );
  }
  const spelled = (name: string) => /^hip.?hop$/i.test(name);
  assert.deepEqual(
    query
      .getLibraryPage({ kind: "genres", pageSize: 100 })
      .items.filter((genre) => spelled(genre.name)),
    [{ name: "Hip Hop", artists: 1, albums: 2, tracks: 2 }],
  );
  assert.deepEqual(
    query.getLibraryGenres().filter((genre) => spelled(genre.value)),
    [{ value: "Hip Hop", albumCount: 2, songCount: 2 }],
  );
  db.prepare("DELETE FROM library_artists WHERE id = ?").run(artist.id);
  query.invalidateLibraryQueryCache();
});

test("Subsonic genre counts deduplicate files and isolate shared recordings per album context", () => {
  const artist = store.upsertLibraryArtist({
    identityKey: "genre:counts-artist",
    name: "Counts Artist",
    metadata: { genres: ["Electronic", "Electronic"] },
  });
  const first = store.upsertLibraryAlbum({
    identityKey: "genre:counts-first",
    artistId: artist.id,
    title: "First",
    metadata: { genres: ["House"] },
  });
  const second = store.upsertLibraryAlbum({
    identityKey: "genre:counts-second",
    artistId: artist.id,
    title: "Second",
    metadata: {},
  });
  const shared = store.upsertLibraryTrack({
    identityKey: "genre:counts-shared",
    title: "Shared",
    metadata: { tags: { genres: ["Ambient", " Ambient "] } },
  });
  const missing = store.upsertLibraryTrack({
    identityKey: "genre:counts-missing",
    title: "Missing",
    metadata: { genre: "Ambient" },
  });
  for (const [albumId, trackId] of [
    [first.id, shared.id],
    [second.id, shared.id],
    [first.id, missing.id],
  ] as const) {
    store.linkLibraryAlbumTrack({ albumId, trackId });
  }
  for (const file of [
    { trackId: shared.id, albumId: first.id, source: "flow", path: "/genre/counts-one.flac" },
    { trackId: shared.id, albumId: first.id, source: "flow", path: "/genre/counts-duplicate.flac" },
    { trackId: shared.id, albumId: second.id, source: "readonly", path: "/genre/counts-two.flac" },
    {
      trackId: missing.id,
      albumId: first.id,
      source: "flow",
      path: "/genre/counts-missing.flac",
      available: false,
    },
  ])
    store.upsertLibraryMediaFile(file);
  assert.deepEqual(query.getLibraryGenres({ source: "flow", availableOnly: true }), [
    { value: "House", albumCount: 1, songCount: 1 },
  ]);
  assert.deepEqual(query.getLibraryGenres({ source: "flow" }), [
    { value: "House", albumCount: 1, songCount: 2 },
  ]);
  assert.deepEqual(query.getLibraryGenres({ source: "readonly", availableOnly: true }), [
    { value: "Electronic", albumCount: 1, songCount: 1 },
  ]);
  assert.deepEqual(query.getLibraryGenres({ availableOnly: true }), [
    { value: "Electronic", albumCount: 1, songCount: 1 },
    { value: "House", albumCount: 1, songCount: 1 },
  ]);
});

test("unreadable stored genre counts are counted again", () => {
  const track = store.upsertLibraryTrack({
    identityKey: "genre:stored-track",
    title: "Stored Track",
    metadata: { genres: ["Disco"] },
  });
  store.upsertLibraryMediaFile({ trackId: track.id, source: "aurral", path: "/genre/stored.flac" });
  query.rebuildLibraryGenreStats();
  query.invalidateLibraryQueryCache({ persistedGenres: false });
  const counts = () => ({
    page: query.getLibraryPage({ kind: "genres", pageSize: 100 }).items,
    subsonic: query.getLibraryGenres({ availableOnly: true }),
  });
  const expected = counts();
  query.invalidateLibraryQueryCache({ persistedGenres: false });
  const stale = db
    .prepare("UPDATE settings SET value = ? WHERE key LIKE 'libraryGenreStats:%'")
    .run(JSON.stringify([{ name: "Stale", value: "Stale", artists: "1" }]));

  assert.ok(stale.changes > 0);
  assert.deepEqual(counts(), expected);
  assert.ok(expected.page.some((genre) => genre.name === "Disco"));
});
