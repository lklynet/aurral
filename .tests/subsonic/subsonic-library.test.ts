import { requireFixture } from "../playlists/fixtures.ts";
import { testUser } from "../helpers/userFixtures.ts";
import assert from "node:assert/strict";
import { test, beforeAll, afterAll, vi } from "vite-plus/test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { writeAudioFixture } from "../helpers/flacFixture.ts";

import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  subsonic,
  libraryStore,
  artworkService,
  { libraryTagsByPath, resolveLibraryTracks },
] = await setupIsolatedBackend(
  "subsonic-library",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/subsonicLibraryService.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/customArtworkService.ts"),
  () => import("../../backend/services/libraryTrackLookup.ts"),
);

const {
  getSong,
  getAlbum,
  getArtist,
  getAlbumList,
  getGenres,
  getMusicDirectory,
  getTopSongs,
  idFor,
  parseId,
  resolveStreamPath,
  resolveCustomArtwork,
  starMany,
} = subsonic;

const { removeCustomArtwork, saveCustomArtworkUpload } = artworkService;
function createTestUser(username: string, role = "user") {
  const row = db
    .prepare<[string, string], { id: number }>(
      "INSERT INTO users (username, password_hash, role, permissions) VALUES (?, '', ?, '{}') RETURNING id",
    )
    .get(username, role);
  assert.ok(row);
  return testUser(row.id, { username, role });
}

const customArtworkImage = await sharp({
  create: { width: 32, height: 32, channels: 3, background: { r: 20, g: 180, b: 100 } },
})
  .png()
  .toBuffer();

const {
  linkLibraryAlbumTrack,
  upsertLibraryAlbum,
  upsertLibraryArtist,
  upsertLibraryMediaFile,
  upsertLibraryTrack,
} = libraryStore;

function addAlbum({
  artist,
  title,
  releaseDate,
  trackTitle,
}: {
  artist: import("../../backend/db/rows.ts").LibraryArtistsRow;
  title: string;
  releaseDate: string;
  trackTitle: string;
}) {
  const album = upsertLibraryAlbum({
    identityKey: `test-album:${title}`,
    artistId: artist.id,
    title,
    albumArtist: artist.name,
    releaseDate,
  });
  const track = upsertLibraryTrack({
    identityKey: `test-track:${trackTitle}`,
    title: trackTitle,
    artistName: artist.name,
  });
  linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  upsertLibraryMediaFile({
    trackId: track.id,
    source: "lidarr",
    path: `/test/${title}/${trackTitle}.flac`,
    format: "flac",
    available: true,
  });
}

test("keeps Subsonic IDs readable while safely encoding key content", () => {
  const key = "release-group:44444444-4444-4444-8444-444444444444";
  const specialKey = `${key}%&`;
  const encoded = `album:${encodeURIComponent(key)}`;

  assert.equal(idFor("album", key), `album:${key}`);
  assert.deepEqual(parseId(idFor("album", key)), { kind: "album", key });
  assert.equal(idFor("album", specialKey), `album:${key}%25%26`);
  assert.deepEqual(parseId(idFor("album", specialKey)), {
    kind: "album",
    key: specialKey,
  });
  assert.deepEqual(parseId(encoded), { kind: "album", key });
});

test("reports and resolves versioned custom album and track artwork", async () => {
  const album = db
    .prepare<
      unknown[],
      {
        id: import("../../backend/db/rows.ts").LibraryAlbumsRow["id"];
        identity_key: import("../../backend/db/rows.ts").LibraryAlbumsRow["identity_key"];
      }
    >("SELECT id, identity_key FROM library_albums WHERE title = ?")
    .get("Old Album");
  const track = db
    .prepare<
      unknown[],
      {
        id: import("../../backend/db/rows.ts").LibraryTracksRow["id"];
        identity_key: import("../../backend/db/rows.ts").LibraryTracksRow["identity_key"];
      }
    >("SELECT id, identity_key FROM library_tracks WHERE title = ?")
    .get("Old Song");
  const before = subsonic.getLibraryLastModified(undefined);
  let changedAfterSave = before;

  try {
    assert.ok(album != null);
    const savedAlbum = await saveCustomArtworkUpload(
      "album",
      album.id,
      customArtworkImage,
      "image/png",
    );
    assert.ok(album != null);
    const albumValue = getAlbum(idFor("album", album.identity_key));
    assert.ok(albumValue != null);
    assert.match(albumValue.coverArt, /^art-album:/);
    assert.equal(albumValue.song[0]?.coverArt, albumValue.coverArt);
    assert.equal(
      resolveCustomArtwork(albumValue.coverArt, undefined)?.filePath,
      savedAlbum.filePath,
    );

    assert.ok(track != null);
    const savedTrack = await saveCustomArtworkUpload(
      "track",
      track.id,
      customArtworkImage,
      "image/png",
    );
    assert.ok(track != null);
    const song = getSong(idFor("song", track.identity_key));
    assert.ok(song != null);
    assert.ok(song.coverArt != null);
    assert.match(song.coverArt, /^art-track:/);
    assert.notEqual(song.coverArt, albumValue.coverArt);
    assert.equal(resolveCustomArtwork(song.coverArt, undefined)?.filePath, savedTrack.filePath);
    changedAfterSave = subsonic.getLibraryLastModified(undefined);
    assert.ok(changedAfterSave > before);
  } finally {
    assert.ok(track != null);
    await removeCustomArtwork("track", track.id);
    assert.ok(album != null);
    await removeCustomArtwork("album", album.id);
  }

  assert.ok(album != null);
  assert.equal(
    getAlbum(idFor("album", album.identity_key))!.coverArt,
    idFor("album", album.identity_key),
  );
  assert.ok(subsonic.getLibraryLastModified(undefined) > changedAfterSave);
});

test("starMany validates duplicate and equivalent encoded library targets", async () => {
  const user = createTestUser("subsonic-star-many", "user");
  const key = "test-track:Old Song";
  const encoded = `song:${encodeURIComponent(key)}`;
  const alternate = encoded.replaceAll("%3A", "%3a");
  assert.equal(await starMany(user, [encoded, encoded]), true);
  assert.equal(await starMany(user, [encoded, alternate]), true);
  assert.equal(await starMany(user, [encoded, "song:missing"]), false);
});

beforeAll(() => {
  resetDatabase(db);
  const artistA = upsertLibraryArtist({
    identityKey: "test-artist:artist-a",
    name: "Artist A",
  });
  const artistB = upsertLibraryArtist({
    identityKey: "test-artist:artist-b",
    name: "Artist B",
  });
  addAlbum({
    artist: artistA,
    title: "Old Album",
    releaseDate: "2010-01-01",
    trackTitle: "Old Song",
  });
  addAlbum({
    artist: artistA,
    title: "New Album",
    releaseDate: "2024-01-01",
    trackTitle: "New Song",
  });
  addAlbum({
    artist: artistB,
    title: "Artist A Collection",
    releaseDate: "2022-01-01",
    trackTitle: "Other Artist Song",
  });
  db.prepare(
    `UPDATE library_media_files
     SET created_at = CASE
       WHEN path LIKE '%Old Album%' THEN 300
       WHEN path LIKE '%New Album%' THEN 200
       ELSE 100
     END`,
  ).run();
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("orders newest albums by media arrival before applying pagination", () => {
  assert.deepEqual(
    getAlbumList({ type: "newest", size: "1" }).map((album) => album.name),
    ["Old Album"],
  );
  assert.deepEqual(
    getAlbumList({ type: "newest", size: "1", offset: "1" }).map((album) => album.name),
    ["New Album"],
  );
  assert.deepEqual(
    getAlbumList({ type: "byYear", fromYear: "2024", toYear: "2010" }).map((album) => album.name),
    ["New Album", "Artist A Collection", "Old Album"],
  );
});

test("implements starred and frequent album lists without inventing ratings", async () => {
  const user = createTestUser("subsonic-album-lists", "user");
  const insertPlay = db.prepare(`
    INSERT INTO play_events
      (user_id, track_id, title, artist, album, album_key, played_at, source, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'subsonic', ?)
  `);

  try {
    assert.equal(await starMany(user, [idFor("album", "test-album:New Album")]), true);
    insertPlay.run(
      user.id,
      idFor("song", "test-track:Old Song"),
      "Old Song",
      "Artist A",
      "Old Album",
      "test-album:Old Album",
      1000,
      1000,
    );
    insertPlay.run(
      user.id,
      idFor("song", "test-track:Old Song"),
      "Old Song",
      "Artist A",
      "Old Album",
      "test-album:Old Album",
      2000,
      2000,
    );
    insertPlay.run(
      user.id,
      idFor("song", "test-track:New Song"),
      "New Song",
      "Artist A",
      "New Album",
      "test-album:New Album",
      3000,
      3000,
    );

    assert.deepEqual(
      getAlbumList({ type: "starred" }, user).map((album) => album.name),
      ["New Album"],
    );
    db.prepare(
      "INSERT INTO subsonic_stars (user_id, entity_kind, entity_key, created_at) VALUES (?, 'album', 'test-album:Old Album', ?)",
    ).run(user.id, Date.now() + 60_000);
    assert.deepEqual(
      getAlbumList({ type: "starred" }, user).map((album) => album.name),
      ["Old Album", "New Album"],
    );
    assert.deepEqual(
      getAlbumList({ type: "frequent" }, user).map((album) => album.name),
      ["Old Album", "New Album"],
    );
    assert.deepEqual(
      getAlbumList({ type: "frequent", size: "1", offset: "1" }, user).map((album) => album.name),
      ["New Album"],
    );
    assert.deepEqual(getAlbumList({ type: "highest" }, user), []);
    assert.deepEqual(getAlbumList({ musicFolderId: "2" }, user), []);
  } finally {
    db.prepare("DELETE FROM users WHERE id = ?").run(user.id);
  }
});

test("recent albums follow each user's latest plays of available albums", () => {
  const insertUser = { get: createTestUser };
  const listener = insertUser.get("subsonic-recent-listener");
  const otherListener = insertUser.get("subsonic-recent-other");
  const quietListener = insertUser.get("subsonic-recent-quiet");
  const insertPlay = db.prepare(`
    INSERT INTO play_events
      (user_id, track_id, title, artist, album, album_key, played_at, source, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'subsonic', ?)
  `);
  const play = (
    user: ReturnType<typeof testUser>,
    trackTitle: string,
    albumTitle: string,
    playedAt: number,
  ) =>
    insertPlay.run(
      user.id,
      idFor("song", `test-track:${trackTitle}`),
      trackTitle,
      "Artist A",
      albumTitle,
      `test-album:${albumTitle}`,
      playedAt,
      playedAt,
    );
  const recentTitles = (
    user: ReturnType<typeof testUser>,
    options: { size?: string; offset?: string } = {},
  ) => getAlbumList({ type: "recent", ...options }, user).map((album) => album.name);
  const setAvailable = db.prepare(
    "UPDATE library_media_files SET available = ? WHERE path LIKE '%/Other Artist Song.flac'",
  );

  try {
    play(listener, "Old Song", "Old Album", 1000);
    play(listener, "New Song", "New Album", 2000);
    play(listener, "Other Artist Song", "Artist A Collection", 3000);
    play(otherListener, "Other Artist Song", "Artist A Collection", 9000);
    play(otherListener, "New Song", "New Album", 8000);

    assert.deepEqual(recentTitles(listener), ["Artist A Collection", "New Album", "Old Album"]);

    play(listener, "Old Song", "Old Album", 4000);
    assert.deepEqual(recentTitles(listener), ["Old Album", "Artist A Collection", "New Album"]);
    assert.deepEqual(recentTitles(listener, { size: "1", offset: "1" }), ["Artist A Collection"]);
    assert.deepEqual(recentTitles(otherListener), ["Artist A Collection", "New Album"]);

    setAvailable.run(0);
    assert.deepEqual(recentTitles(listener), ["Old Album", "New Album"]);

    assert.deepEqual(recentTitles(quietListener), []);
  } finally {
    setAvailable.run(1);
    db.prepare("DELETE FROM users WHERE id IN (?, ?, ?)").run(
      listener.id,
      otherListener.id,
      quietListener.id,
    );
  }
});

test("returns top songs only for the requested artist, most played first", () => {
  const songs = getTopSongs("Artist A", { count: "10" });
  assert.deepEqual(
    songs.map((song) => song.title),
    ["New Song", "Old Song"],
  );
  assert.equal(
    songs.every((song) => song.artist === "Artist A"),
    true,
  );
  assert.deepEqual(
    getTopSongs("  test-artist:artist-a  ", { count: "10" }).map((song) => song.title),
    ["New Song", "Old Song"],
  );
  const listener = createTestUser("subsonic-top-songs-listener");
  const topTitles = () =>
    getTopSongs("Artist A", { count: "10" }, listener).map((song) => song.title);
  try {
    assert.deepEqual(topTitles(), ["Old Song", "New Song"]);
    db.prepare(
      "INSERT INTO play_events (user_id, track_id, title, artist, played_at, source, created_at) VALUES (?, 'x', 'New Song', 'Artist A', 1, 'subsonic', 1)",
    ).run(listener.id);
    assert.deepEqual(topTitles(), ["New Song", "Old Song"]);
  } finally {
    db.prepare("DELETE FROM users WHERE id = ?").run(listener.id);
  }
});

test("marks album entries as directories in artist music directories", () => {
  const directory = getMusicDirectory(`artist:${encodeURIComponent("test-artist:artist-a")}`);

  assert.ok(directory);
  assert.equal(directory.child.length, 2);
  assert.equal(
    directory.child.every((album) => album.isDir === true),
    true,
  );
});

test("resolves playlist descriptors to library tracks in bulk", () => {
  const artistB = upsertLibraryArtist({
    identityKey: "test-artist:artist-b-mbid",
    name: "Artist B",
  });
  const album = upsertLibraryAlbum({
    identityKey: "test-album:Mbid Album",
    artistId: artistB.id,
    title: "Mbid Album",
    albumArtist: artistB.name,
  });
  const track = upsertLibraryTrack({
    identityKey: "test-track:Mbid Song",
    mbid: "44444444-4444-4444-8444-444444444444",
    title: "Mbid Song",
    artistName: artistB.name,
  });
  linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  upsertLibraryMediaFile({
    trackId: track.id,
    source: "lidarr",
    path: "/test/Mbid Album/Mbid Song.flac",
    format: "flac",
    available: true,
  });
  // Its title starts with "Mbid Song", but the MBID already identifies the track it stands for.
  const decoy = upsertLibraryTrack({
    identityKey: "test-track:Mbid Song (Live)",
    title: "Mbid Song (Live)",
    artistName: artistB.name,
  });
  linkLibraryAlbumTrack({ albumId: album.id, trackId: decoy.id, trackNumber: 3 });
  upsertLibraryMediaFile({
    trackId: decoy.id,
    albumId: album.id,
    source: "aurral",
    path: "/test/Mbid Album/Mbid Song (Live).flac",
    format: "flac",
    available: true,
  });
  const retagged = upsertLibraryTrack({
    identityKey: "test-track:Retagged Song",
    title: "Retagged Song",
    artistName: "Artist B feat. Guest",
  });
  linkLibraryAlbumTrack({ albumId: album.id, trackId: retagged.id, trackNumber: 2 });
  const retaggedPath = "/test/Mbid Album/Retagged Song.flac";
  upsertLibraryMediaFile({
    trackId: retagged.id,
    albumId: album.id,
    source: "aurral",
    path: retaggedPath,
    format: "flac",
    available: true,
  });

  const descriptors = [
    { artistName: "Artist A", trackName: "Old Song" },
    {
      artistName: "Artist B",
      trackName: "Mbid Song",
      trackMbid: "44444444-4444-4444-8444-444444444444",
    },
    { artistName: "Artist B", trackName: "Old Song" },
    null,
    {
      artistName: "Artist B",
      trackName: "Mbid Song (Remaster)",
      trackMbid: "44444444-4444-4444-8444-444444444444",
    },
    ...Array.from({ length: 1000 }, (_, index) => ({
      artistName: "Artist A",
      trackName: `Missing ${index}`,
    })),
    // Saved before its file was retagged: the file it links to still identifies it.
    { artistName: "Saved Artist", trackName: "Saved Title", filePath: retaggedPath },
  ];
  const prepare = db.prepare;
  let statements = 0;
  vi.spyOn(db, "prepare").mockImplementation(function spy(this: typeof db, ...args) {
    statements += 1;
    return prepare.apply(this, args);
  });
  let resolved;
  try {
    resolved = resolveLibraryTracks(descriptors);
  } finally {
    db.prepare = prepare;
  }
  assert.equal(resolved.length, descriptors.length);
  assert.equal(resolved[0]!.track.title, "Old Song");
  assert.equal(resolved[0]!.track.artistName, "Artist A");
  assert.equal(resolved[1]!.track.identityKey, "test-track:Mbid Song");
  // A track an MBID or file identifies is not looked up by title, so look-alike titles stay unread.
  assert.equal(
    resolved[1]!.library.tracks.some((entry) => entry.id === decoy.id),
    false,
  );
  assert.equal(resolved[2], null);
  assert.equal(resolved[3], null);
  // Same recording MBID, different title: the canonical track (and its playlist id) still wins.
  assert.equal(resolved[4]!.track.identityKey, "test-track:Mbid Song");
  assert.equal(
    resolved.slice(5, -1).every((entry) => entry === null),
    true,
  );
  assert.equal(resolved.at(-1)!.track.identityKey, "test-track:Retagged Song");
  assert.ok(statements <= 4, `expected a handful of statements, ran ${statements}`);

  assert.deepEqual(
    Object.fromEntries(libraryTagsByPath([retaggedPath, "/test/missing.flac", null])),
    {
      [retaggedPath]: {
        trackName: "Retagged Song",
        artistName: "Artist B feat. Guest",
        albumName: "Mbid Album",
        libraryTrackId: retagged.id,
        libraryAlbumId: album.id,
        libraryArtistId: artistB.id,
      },
    },
  );
  upsertLibraryMediaFile({
    trackId: retagged.id,
    albumId: album.id,
    source: "aurral",
    path: retaggedPath,
    format: "flac",
    available: false,
  });
  assert.equal(libraryTagsByPath([retaggedPath]).size, 0);
});

test("playlist entries resolve library tracks across punctuation, Deezer suffixes, credits, and album scope", () => {
  const addLookupTrack = ({
    key,
    artistName,
    title,
    albumTitle,
    trackArtistName = artistName,
  }: {
    key: string;
    artistName: string;
    title: string;
    albumTitle: string;
    trackArtistName?: string;
  }) => {
    const artist = upsertLibraryArtist({
      identityKey: `lookup-artist:${key}`,
      name: artistName,
    });
    const album = upsertLibraryAlbum({
      identityKey: `lookup-album:${key}`,
      artistId: artist.id,
      title: albumTitle,
      albumArtist: artistName,
    });
    const track = upsertLibraryTrack({
      identityKey: `lookup-track:${key}`,
      title,
      artistName: trackArtistName,
    });
    linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
    const filePath = `/lookup/${key}.flac`;
    upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "aurral",
      path: filePath,
      format: "flac",
      available: true,
    });
    return filePath;
  };
  const cases = [
    {
      key: "curly-apostrophe",
      artistName: "Lookup Tracy Chapman",
      libraryTitle: "Talkin’ Bout a Revolution",
      requestedTitle: "Talkin' Bout a Revolution",
      requestedArtist: "Lookup Tracy Chapman",
    },
    {
      key: "missing-apostrophe",
      artistName: "Lookup Bee Gees",
      libraryTitle: "Stayin' Alive",
      requestedTitle: "Stayin Alive",
      requestedArtist: "Lookup Bee Gees",
    },
    {
      key: "diacritic-artist",
      artistName: "Beéle",
      libraryTitle: "Frente al Mar",
      requestedTitle: "Frente al Mar",
      requestedArtist: "Beele",
    },
    {
      key: "punctuation-artist",
      artistName: "J. Balvin",
      libraryTitle: "Punctuation Lookup Song",
      requestedTitle: "Punctuation Lookup Song",
      requestedArtist: "J Balvin",
    },
    {
      key: "unicode-hyphen",
      artistName: "Lookup Rudolph",
      libraryTitle: "Red‐Nosed Lookup",
      requestedTitle: "Red-Nosed Lookup",
      requestedArtist: "Lookup Rudolph",
    },
    {
      key: "library-featured-title",
      artistName: "Lookup Heaven Artist",
      libraryTitle: "Heaven Baby (feat. ZAYN)",
      requestedTitle: "Heaven Baby",
      requestedArtist: "Lookup Heaven Artist",
    },
    {
      key: "requested-featured-title",
      artistName: "Lookup Feature Artist",
      libraryTitle: "Feature Lookup Song",
      requestedTitle: "Feature Lookup Song (feat. ZAYN)",
      requestedArtist: "Lookup Feature Artist",
    },
    {
      key: "deezer-with-title",
      artistName: "Lookup With Artist",
      libraryTitle: "With Lookup Song",
      requestedTitle: "With Lookup Song (with Guest)",
      requestedArtist: "Lookup With Artist",
    },
    {
      key: "deezer-remaster-title",
      artistName: "Lookup Remaster Artist",
      libraryTitle: "Remaster Lookup Song",
      requestedTitle: "Remaster Lookup Song (Remastered 1999)",
      requestedArtist: "Lookup Remaster Artist",
    },
    {
      key: "deezer-soundtrack-title",
      artistName: "Lookup Footloose Artist",
      libraryTitle: "Footloose Lookup Song",
      requestedTitle: 'Footloose Lookup Song (From "Footloose" Soundtrack)',
      requestedArtist: "Lookup Footloose Artist",
    },
    {
      key: "combined-credit",
      artistName: "Enra & Sleepermane",
      libraryTitle: "Combined Credit Lookup",
      requestedTitle: "Combined Credit Lookup",
      requestedArtist: "Enra",
    },
  ];
  for (const testCase of cases) {
    addLookupTrack({
      key: testCase.key,
      artistName: testCase.artistName,
      title: testCase.libraryTitle,
      albumTitle: `Lookup Album ${testCase.key}`,
    });
  }

  const resolved = resolveLibraryTracks(
    cases.map((testCase) => ({
      artistName: testCase.requestedArtist,
      trackName: testCase.requestedTitle,
      albumName: `Lookup Album ${testCase.key}`,
    })),
  );

  assert.deepEqual(
    resolved.map((match) => match?.file?.path ?? null),
    cases.map((testCase) => `/lookup/${testCase.key}.flac`),
  );

  const compilationPath = addLookupTrack({
    key: "compilation-only",
    artistName: "Lookup Compilation Artist",
    title: "Compilation Lookup Song",
    albumTitle: "Original Lookup Album",
  });
  const [compilationMatch] = resolveLibraryTracks([
    {
      artistName: "Lookup Compilation Artist",
      trackName: "Compilation Lookup Song",
      albumName: "Best of Lookup",
    },
  ]);
  assert.equal(compilationMatch?.file?.path, compilationPath);

  const seriesPaths = ["series-one", "series-two"].map((key, index) =>
    addLookupTrack({
      key,
      artistName: "Lookup Series Artist",
      title: "Series Lookup Song",
      albumTitle: `Lookup Episode ${index + 1}`,
    }),
  );
  const [episodeMatch, missingEpisode] = resolveLibraryTracks([
    {
      artistName: "Lookup Series Artist",
      trackName: "Series Lookup Song",
      albumName: "Lookup Episode 2",
    },
    {
      artistName: "Lookup Series Artist",
      trackName: "Series Lookup Song",
      albumName: "Lookup Episode 3",
    },
  ]);
  assert.equal(episodeMatch?.file?.path, seriesPaths[1]);
  assert.equal(missingEpisode, null);

  const versionedArtist = upsertLibraryArtist({
    identityKey: "lookup-artist:versioned-feature",
    name: "Lookup Versioned Artist",
  });
  const addVersionedTrack = (key: string, title: string, albumTitle: string) => {
    const album = upsertLibraryAlbum({
      identityKey: `lookup-album:${key}`,
      artistId: versionedArtist.id,
      title: albumTitle,
      albumArtist: versionedArtist.name,
    });
    const track = upsertLibraryTrack({
      identityKey: `lookup-track:${key}`,
      title,
      artistName: versionedArtist.name,
    });
    linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
    const filePath = `/lookup/${key}.flac`;
    upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "aurral",
      path: filePath,
      format: "flac",
      available: true,
    });
    return filePath;
  };
  addVersionedTrack(
    "versioned-feature-studio",
    "Versioned Lookup Song",
    "Versioned Lookup Studio Album",
  );
  const livePath = addVersionedTrack(
    "versioned-feature-live",
    "Versioned Lookup Song (Live)",
    "Versioned Lookup Live Album",
  );
  const [liveMatch] = resolveLibraryTracks([
    {
      artistName: versionedArtist.name,
      trackName: "Versioned Lookup Song feat. Lookup Guest (Live)",
    },
  ]);
  assert.equal(liveMatch?.file?.path, livePath);

  addVersionedTrack(
    "exact-versioned-feature-studio",
    "Exact Versioned Lookup Song",
    "Exact Versioned Lookup Studio Album",
  );
  addVersionedTrack(
    "exact-versioned-feature-live",
    "Exact Versioned Lookup Song (Live)",
    "Exact Versioned Lookup Live Album",
  );
  const exactFeatureLivePath = addVersionedTrack(
    "exact-versioned-feature-exact-live",
    "Exact Versioned Lookup Song (feat. Lookup Guest) (Live)",
    "Exact Versioned Lookup Feature Live Album",
  );
  const [exactFeatureLiveMatch] = resolveLibraryTracks([
    {
      artistName: versionedArtist.name,
      trackName: "Exact Versioned Lookup Song (feat. Lookup Guest) (Live)",
    },
  ]);
  assert.equal(exactFeatureLiveMatch?.file?.path, exactFeatureLivePath);

  const rawExactPath = addLookupTrack({
    key: "raw-exact-credit-title",
    artistName: "Lookup Raw Exact Artist",
    title: "\u{2661} (Remastered 2011)",
    albumTitle: "Raw Exact Lookup Album",
  });
  const [rawExactMatch] = resolveLibraryTracks([
    {
      artistName: "Lookup Raw Exact Artist",
      trackName: "\u{2661} (Remastered 2011)",
    },
  ]);
  assert.equal(rawExactMatch?.file?.path, rawExactPath);
});

test("playlist entries resolve a featured library track by its performer or album owner", async (t: import("vite-plus/test").TestContext) => {
  const { scanMusicRoot } = await import("../../backend/services/libraryFileScanner.ts");
  const { getLibrary } = await import("../../backend/services/libraryQueryService.ts");
  const { downloadTracker } =
    await import("../../backend/services/downloadJobs/downloadTracker.ts");
  const { flowPlaylistConfig } =
    await import("../../backend/services/playlists/flowPlaylistConfig.ts");
  const root = await mkdtemp(path.join(tmpdir(), "aurral-subsonic-featured-"));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "01.flac");
  await writeAudioFixture(file, {
    seconds: 0.1,
    tags: {
      album_artist: "Featured Owner",
      artist: "Featured Owner feat. Guest",
      album: "Featured Album",
      title: "Featured Song",
    },
  });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const libraryTrack = getLibrary({ availableOnly: true }).tracks.find((entry) =>
    entry.files.some((media) => media.path === file),
  );
  assert.ok(libraryTrack != null);
  assert.equal(libraryTrack.artistName, "Featured Owner feat. Guest");

  const user = createTestUser("subsonic-featured-resolution", "admin");
  const playlistId = "subsonic-featured-resolution";
  const artistNames = ["Featured Owner", "Featured Owner feat. Guest", "Another Artist"];
  const jobIds = artistNames.map((artistName) => {
    const jobId = downloadTracker.addJob({ artistName, trackName: "Featured Song" }, "library");
    assert.ok(jobId != null);
    downloadTracker.setDone(jobId, path.join(root, `${artistName}.flac`), "Featured Album");
    return jobId;
  });
  flowPlaylistConfig.createStaticPlaylist({
    id: playlistId,
    name: "Featured Resolution",
    ownerUserId: user.id,
    tracks: artistNames.map((artistName, index) => ({
      artistName,
      trackName: "Featured Song",
      canonicalJobId: jobIds[index],
    })),
  });

  const entries = subsonic.getSubsonicPlaylist(`shared:${playlistId}`, user)!.entry;

  assert.deepEqual(entries.map((entry) => entry.id).sort(), [
    idFor("shared-song", `${playlistId}:${jobIds[2]}`),
    idFor("song", libraryTrack.identityKey),
    idFor("song", libraryTrack.identityKey),
  ]);
  const jobs = jobIds.map((jobId) => requireFixture(downloadTracker.getJob(jobId)));
  assert.deepEqual(
    subsonic.playlistTrackFavoriteIds(playlistId, jobs).sort(),
    entries.map((entry) => entry.id).sort(),
  );

  const storedId = idFor("shared-song", `${playlistId}:${jobIds[0]}`);
  assert.equal(await starMany(user, [storedId]), true);
  const favorite = (viewer: typeof user) =>
    subsonic.getTrackFavorites(viewer, [libraryTrack.id])[libraryTrack.id];
  assert.deepEqual(favorite(user), { id: idFor("song", libraryTrack.identityKey), active: true });
  assert.equal(favorite(createTestUser("subsonic-other-listener"))?.active, false);
  const { getTrackUsage } = await import("../../backend/services/library/read.ts");
  const usage = () => getTrackUsage(String(libraryTrack.id), user.id);
  assert.equal(usage()?.favoritedByMe, true);
  assert.deepEqual(
    subsonic.getStarredWithLibrary(user).songIds.sort(),
    [idFor("song", libraryTrack.identityKey), storedId].sort(),
  );

  const { playlistManager } = await import("../../backend/services/playlists/playlistManager.ts");
  await playlistManager.weeklyReset([playlistId]);
  assert.equal(usage()?.favoritedByMe, true);
  assert.deepEqual(subsonic.getStarredWithLibrary(user).songIds, [
    idFor("song", libraryTrack.identityKey),
  ]);
});

test("only visible Flow songs supply missing Subsonic artists", async () => {
  const { downloadTracker } =
    await import("../../backend/services/downloadJobs/downloadTracker.ts");
  const { flowPlaylistConfig } =
    await import("../../backend/services/playlists/flowPlaylistConfig.ts");
  const user = createTestUser("subsonic-flow-artist", "admin");
  const flow = flowPlaylistConfig.createFlow({
    name: "Artist Flow",
    size: 1,
    ownerUserId: user.id,
  });
  flowPlaylistConfig.setEnabled(flow.id, true);
  const jobId = requireFixture(
    downloadTracker.addJob(
      { artistName: "Flow Only Artist", albumName: "Flow Album", trackName: "Flow Song" },
      flow.id,
    ),
  );
  const id = idFor("artist", "name:artist:flow only artist");
  assert.equal(subsonic.getArtist(id, user), null);
  downloadTracker.setDone(jobId, "/flows/artist.flac", "Flow Album");
  const song = subsonic.getSubsonicPlaylist(`flow:${flow.id}`, user)?.entry[0];
  assert.ok(song);
  assert.equal(song.artistId, id);
  const artist = subsonic.getArtist(song.artistId, user);
  assert.ok(artist);
  assert.equal(artist.id, id);
  assert.equal(artist.name, "Flow Only Artist");
  assert.equal(artist.albumCount, 0);
  assert.deepEqual(artist.album, []);
  assert.equal(subsonic.getArtist(id), null);
  assert.equal(subsonic.getArtist(idFor("artist", "name:artist:missing"), user), null);
  flowPlaylistConfig.setEnabled(flow.id, false);
  assert.equal(subsonic.getArtist(id, user), null);
});

test("a flow song keeps its Subsonic id when the next flow run replaces its job", async () => {
  const { downloadTracker } =
    await import("../../backend/services/downloadJobs/downloadTracker.ts");
  const { flowPlaylistConfig } =
    await import("../../backend/services/playlists/flowPlaylistConfig.ts");
  const user = createTestUser("subsonic-flow-stable-id", "admin");
  const flow = flowPlaylistConfig.createFlow({
    name: "Stable Id Flow",
    size: 1,
    ownerUserId: user.id,
  });
  flowPlaylistConfig.setEnabled(flow.id, true);
  const runWith = (filePath: string) => {
    const jobId = requireFixture(
      downloadTracker.addJob(
        {
          artistName: "Stable Artist",
          albumName: "Stable Album",
          trackName: "Stable Song",
          trackMbid: "5f3f2d1a-1f14-4e2b-9c3a-6d1a2f6a0c11",
        },
        flow.id,
      ),
    );
    downloadTracker.setDone(jobId, filePath, "Stable Album");
    return jobId;
  };

  const firstJobId = runWith("/flows/stable-first.flac");
  const firstEntry = subsonic.getSubsonicPlaylist(`flow:${flow.id}`, user)?.entry[0];
  assert.ok(firstEntry != null);
  assert.equal(subsonic.getSong(firstEntry.id, user)?.title, "Stable Song");

  // The next run picks the same song again and replaces the run's jobs.
  runWith("/flows/stable-second.flac");
  downloadTracker.removeJob(firstJobId);
  assert.ok(downloadTracker.getJob(firstJobId) == null);

  const secondEntry = subsonic.getSubsonicPlaylist(`flow:${flow.id}`, user)?.entry[0];
  assert.ok(secondEntry != null);
  assert.equal(secondEntry.id, firstEntry.id);
  assert.equal(subsonic.getSong(firstEntry.id, user)?.title, "Stable Song");
});

test("keeping a flow track moves its file into the Library, even under another playlist's locks", async () => {
  const { downloadTracker } =
    await import("../../backend/services/downloadJobs/downloadTracker.ts");
  const { downloadWorker } = await import("../../backend/services/downloadJobs/downloadWorker.ts");
  const { flowPlaylistConfig } =
    await import("../../backend/services/playlists/flowPlaylistConfig.ts");
  const { playlistManager } = await import("../../backend/services/playlists/playlistManager.ts");
  const { AURRAL_FLOWS_DIR } = await import("../../backend/services/downloadPaths.ts");
  const user = createTestUser("subsonic-flow-keep", "admin");
  const flow = flowPlaylistConfig.createFlow({ name: "Keep Flow", size: 1, ownerUserId: user.id });
  const root = downloadWorker.downloadRoot;
  const flowPath = path.join(
    root,
    AURRAL_FLOWS_DIR,
    flow.id,
    "Keep Artist",
    "Keep Album",
    "Keep.flac",
  );
  await mkdir(path.dirname(flowPath), { recursive: true });
  await writeFile(flowPath, "audio");
  const flowJobId = requireFixture(
    downloadTracker.addJob(
      { artistName: "Keep Artist", albumName: "Keep Album", trackName: "Keep" },
      flow.id,
    ),
  );
  downloadTracker.setDone(flowJobId, flowPath, "Keep Album");
  const otherFlow = flowPlaylistConfig.createFlow({
    name: "Other Keep Flow",
    size: 1,
    ownerUserId: user.id,
  });
  const otherJobId = requireFixture(
    downloadTracker.addJob(
      { artistName: "Keep Artist", albumName: "Keep Album", trackName: "Keep" },
      otherFlow.id,
    ),
  );
  downloadTracker.setDone(otherJobId, flowPath, "Keep Album");
  let resolveSynced!: () => void;
  const syncDone = new Promise<void>((resolve) => {
    resolveSynced = resolve;
  });
  const synced = vi.spyOn(playlistManager, "requestPlaylistSync").mockImplementation(() => {
    resolveSynced();
  });
  const scheduleScanLibrary = vi.spyOn(playlistManager, "scheduleScanLibrary");

  const { withPlaylistMutationLock } =
    await import("../../backend/services/downloadJobs/downloadLocks.ts");
  const kept = await withPlaylistMutationLock("subsonic-keep-playlist", () =>
    starMany(user, [idFor("flow-song", `${flow.id}:${flowJobId}`)]),
  );
  assert.equal(kept, true);
  await syncDone;

  const libraryPath = path.join(root, "Keep Artist", "Keep Album", "Keep.flac");
  assert.equal(existsSync(flowPath), false);
  assert.equal(existsSync(libraryPath), true);
  assert.equal(downloadTracker.getJob(flowJobId)?.finalPath, libraryPath);
  assert.equal(downloadTracker.getJob(otherJobId)?.finalPath, libraryPath);
  assert.equal(
    downloadTracker
      .getAll()
      .find((job) => job.playlistType === "library" && job.trackName === "Keep")?.finalPath,
    libraryPath,
  );
  const syncedIds = synced.mock.calls.flatMap(([ids]) => ids ?? []);
  assert.ok(syncedIds.includes(flow.id) && syncedIds.includes(otherFlow.id));
  assert.equal(scheduleScanLibrary.mock.calls.length, 0);
});

test("keeping a favorited playlist song carries over its album track count and titles", async (t: import("vite-plus/test").TestContext) => {
  const { downloadTracker } =
    await import("../../backend/services/downloadJobs/downloadTracker.ts");
  const { flowPlaylistConfig } =
    await import("../../backend/services/playlists/flowPlaylistConfig.ts");
  const root = await mkdtemp(path.join(tmpdir(), "aurral-subsonic-favorite-album-"));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "song.flac");
  await writeFile(file, "audio");
  const user = createTestUser("subsonic-favorite-album", "admin");
  const playlistId = "subsonic-favorite-album";
  flowPlaylistConfig.createStaticPlaylist({
    id: playlistId,
    name: "Favorite Album",
    ownerUserId: user.id,
    tracks: [],
  });
  const albumTrackTitles = ["Album Opener", "Album Closer"];
  const jobId = downloadTracker.addJob(
    { artistName: "Album Artist", trackName: "Album Closer", albumTrackCount: 2, albumTrackTitles },
    playlistId,
  );
  assert.ok(jobId != null);
  downloadTracker.setDone(jobId, file, "Album");

  assert.equal(
    await starMany({ ...user, role: "admin" }, [idFor("shared-song", `${playlistId}:${jobId}`)]),
    true,
  );

  const libraryJob = downloadTracker
    .getAll()
    .find((job) => job.playlistType === "library" && job.trackName === "Album Closer");
  assert.equal(libraryJob?.albumTrackCount, 2);
  assert.deepEqual(libraryJob?.albumTrackTitles, albumTrackTitles);
});

test("a Subsonic playlist reuses the album owner's Library job for a featured song", async (t: import("vite-plus/test").TestContext) => {
  const { scanMusicRoot } = await import("../../backend/services/libraryFileScanner.ts");
  const { getLibrary } = await import("../../backend/services/libraryQueryService.ts");
  const { downloadTracker } =
    await import("../../backend/services/downloadJobs/downloadTracker.ts");
  const { playlistManager } = await import("../../backend/services/playlists/playlistManager.ts");
  vi.spyOn(playlistManager, "requestPlaylistSync").mockImplementation(() => {});
  vi.spyOn(playlistManager, "scheduleScanLibrary").mockReturnValue(0);
  const root = await mkdtemp(path.join(tmpdir(), "aurral-subsonic-featured-job-"));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "01.flac");
  await writeAudioFixture(file, {
    seconds: 0.1,
    tags: {
      album_artist: "Job Owner",
      artist: "Job Owner feat. Guest",
      album: "Job Album",
      title: "Job Song",
    },
  });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const libraryTrack = getLibrary({ availableOnly: true }).tracks.find((entry) =>
    entry.files.some((media) => media.path === file),
  );
  assert.ok(libraryTrack != null);
  const libraryJobId = downloadTracker.addJob(
    { artistName: "Job Owner", trackName: "Job Song", albumName: "Job Album" },
    "library",
  );
  assert.ok(libraryJobId != null);
  downloadTracker.setDone(libraryJobId, file, "Job Album");
  const libraryJobs = () =>
    downloadTracker
      .getAll()
      .filter((job) => job.playlistType === "library" && job.trackName === "Job Song");

  const playlist = await subsonic.createSubsonicPlaylist(testUser(76, { role: "admin" }), {
    name: "Featured Job",
    songIds: [idFor("song", libraryTrack.identityKey)],
  });
  assert.ok(playlist != null);

  assert.deepEqual(
    libraryJobs().map((job) => [job.id, job.artistName]),
    [[libraryJobId, "Job Owner"]],
  );
  assert.deepEqual(
    playlist.tracks.map((track) => [track.artistName, track.libraryTrackId, track.canonicalJobId]),
    [["Job Owner", libraryTrack.id, undefined]],
  );
});

test("a Subsonic playlist reuses a Library file tagged with release and release group MBIDs", async (t: import("vite-plus/test").TestContext) => {
  const { scanMusicRoot } = await import("../../backend/services/libraryFileScanner.ts");
  const { getLibrary } = await import("../../backend/services/libraryQueryService.ts");
  const { playlistManager } = await import("../../backend/services/playlists/playlistManager.ts");
  vi.spyOn(playlistManager, "requestPlaylistSync").mockImplementation(() => {});
  vi.spyOn(playlistManager, "scheduleScanLibrary").mockReturnValue(0);
  const root = await mkdtemp(path.join(tmpdir(), "aurral-subsonic-release-mbid-"));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "01.flac");
  await writeAudioFixture(file, {
    seconds: 0.1,
    tags: {
      album_artist: "Release Owner",
      artist: "Release Owner",
      album: "Release Album",
      title: "Release Song",
      MUSICBRAINZ_ALBUMID: "7d0e4c34-5f0c-4c55-8f5e-1a2b3c4d5e6f",
      MUSICBRAINZ_RELEASEGROUPID: "0a9b8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d",
    },
  });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const libraryTrack = getLibrary({ availableOnly: true }).tracks.find((entry) =>
    entry.files.some((media) => media.path === file),
  );
  assert.ok(libraryTrack != null);

  const playlist = await subsonic.createSubsonicPlaylist(testUser(77, { role: "admin" }), {
    name: "Release Song",
    songIds: [idFor("song", libraryTrack.identityKey)],
  });
  assert.ok(playlist != null);

  const { staticPlaylistJobs } = await import("../../backend/services/playlists/playlistJobs.ts");
  const job = staticPlaylistJobs(playlist)[0];
  assert.deepEqual([job?.status, job?.finalPath], ["done", file]);
  assert.equal(playlist.tracks[0]?.libraryTrackId, libraryTrack.id);
  assert.equal(playlist.tracks[0]?.canonicalJobId, undefined);
});

test("favorite reads preserve shared relationships, media filters, and user isolation", async () => {
  const { getLibrary } = await import("../../backend/services/libraryQueryService.ts");
  const existing = db
    .prepare<
      unknown[],
      {
        id: import("../../backend/db/rows.ts").LibraryTracksRow["id"];
        identity_key: import("../../backend/db/rows.ts").LibraryTracksRow["identity_key"];
      }
    >("SELECT id, identity_key FROM library_tracks WHERE title = 'Old Song'")
    .get();
  const guest = upsertLibraryArtist({ identityKey: "favorite:guest", name: "Guest Artist" });
  const guestAlbum = upsertLibraryAlbum({
    identityKey: "favorite:guest-album",
    artistId: guest.id,
    title: "Guest Album",
  });
  assert.ok(existing != null);
  linkLibraryAlbumTrack({ albumId: guestAlbum.id, trackId: existing.id });
  const missing = upsertLibraryTrack({
    identityKey: "favorite:no-media",
    title: "Unfinished Song",
  });
  linkLibraryAlbumTrack({ albumId: guestAlbum.id, trackId: missing.id });
  assert.ok(existing != null);
  const scoped = upsertLibraryMediaFile({
    albumId: guestAlbum.id,
    trackId: existing.id,
    source: "aurral",
    path: "/test/favorite/guest.flac",
    available: false,
  });
  assert.ok(scoped != null);
  const createUser = { get: createTestUser };
  const first = createUser.get("favorite-reader-first");
  const second = createUser.get("favorite-reader-second");
  const star = db.prepare(
    "INSERT INTO subsonic_stars (user_id, entity_kind, entity_key, created_at) VALUES (?, ?, ?, ?)",
  );
  assert.ok(existing != null);
  star.run(first.id, "song", existing.identity_key, 1000);
  star.run(first.id, "album", "favorite:guest-album", 2000);
  star.run(second.id, "song", "favorite:no-media", 3000);
  const starsBefore = db
    .prepare<unknown[], import("../../backend/db/rows.ts").SubsonicStarsRow>(
      "SELECT * FROM subsonic_stars ORDER BY user_id, entity_kind, entity_key",
    )
    .all();
  const jobsBefore = db
    .prepare<unknown[], { count: number }>("SELECT COUNT(*) AS count FROM download_jobs")
    .get();

  try {
    const result = subsonic.getStarredWithLibrary(first, { availableOnly: true });
    assert.ok(existing != null);
    assert.deepEqual(
      result.starred.song.map((song) => song.id),
      [
        idFor("song", existing.identity_key),
        idFor("album-song", `${guestAlbum.id}:${existing.identity_key}`),
      ],
    );
    assert.deepEqual(
      result.starred.album.map((album) => album.id),
      [idFor("album", "favorite:guest-album")],
    );
    assert.equal(result.starred.song[0]?.starred, new Date(1000).toISOString());
    assert.equal(result.library.tracks.length, 1);
    assert.equal(result.library.tracks[0]?.albums.length, 2);
    assert.equal(result.library.tracks[0]?.files.length, 1);
    assert.equal(result.library.tracks[0]?.files[0]?.available, true);
    assert.deepEqual(subsonic.getStarred(second), { artist: [], album: [], song: [] });
    assert.deepEqual(
      [...subsonic.getStarredWithLibrary(second, { availableOnly: true }).library.tracks],
      [],
    );

    assert.ok(existing != null);
    const favoriteKeys = [
      { kind: "song", key: existing.identity_key },
      { kind: "song", key: existing.identity_key },
      { kind: "album", key: "favorite:guest-album" },
      { kind: "song", key: "removed-target" },
    ];
    const filtered = getLibrary({ source: "aurral", favoriteKeys });
    assert.deepEqual(
      filtered.albums.map((album) => album.title),
      ["Guest Album"],
    );
    assert.ok(existing != null);
    assert.deepEqual(
      filtered.tracks.map((track) => track.id),
      [existing.id],
    );
    assert.deepEqual(
      filtered.tracks[0]?.files.map((file) => file.path),
      ["/test/favorite/guest.flac"],
    );
    assert.deepEqual(
      getLibrary({
        source: "aurral",
        availableOnly: true,
        favoriteKeys,
      }),
      { artists: [], albums: [], tracks: [] },
    );
    assert.deepEqual(getLibrary({ favoriteKeys: [] }), { artists: [], albums: [], tracks: [] });
    assert.deepEqual(
      db
        .prepare<unknown[], import("../../backend/db/rows.ts").SubsonicStarsRow>(
          "SELECT * FROM subsonic_stars ORDER BY user_id, entity_kind, entity_key",
        )
        .all(),
      starsBefore,
    );
    assert.deepEqual(
      db.prepare<unknown[], { count: number }>("SELECT COUNT(*) AS count FROM download_jobs").get(),
      jobsBefore,
    );
  } finally {
    db.prepare("DELETE FROM users WHERE id IN (?, ?)").run(first.id, second.id);
    db.prepare("DELETE FROM library_media_files WHERE id = ?").run(scoped.id);
    db.prepare("DELETE FROM library_album_tracks WHERE album_id = ?").run(guestAlbum.id);
    db.prepare("DELETE FROM library_albums WHERE id = ?").run(guestAlbum.id);
    db.prepare("DELETE FROM library_artists WHERE id = ?").run(guest.id);
    db.prepare("DELETE FROM library_tracks WHERE id = ?").run(missing.id);
  }
});

test("frequent albums keep same-titled releases separated by library identity", () => {
  const artist = db
    .prepare<
      unknown[],
      {
        id: import("../../backend/db/rows.ts").LibraryArtistsRow["id"];
        name: import("../../backend/db/rows.ts").LibraryArtistsRow["name"];
      }
    >("SELECT id, name FROM library_artists WHERE identity_key = ?")
    .get("test-artist:artist-a");
  assert.ok(artist != null);
  const duplicate = upsertLibraryAlbum({
    identityKey: "test-album:Old Album alternate release",
    artistId: artist.id,
    title: "Old Album",
    albumArtist: artist.name,
  });
  assert.ok(artist != null);
  const duplicateTrack = upsertLibraryTrack({
    identityKey: "test-track:Old Song alternate release",
    title: "Old Song Alternate",
    artistName: artist.name,
  });
  linkLibraryAlbumTrack({ albumId: duplicate.id, trackId: duplicateTrack.id, trackNumber: 1 });
  upsertLibraryMediaFile({
    albumId: duplicate.id,
    trackId: duplicateTrack.id,
    source: "lidarr",
    path: "/test/Old Album Alternate/Old Song Alternate.flac",
    available: true,
  });
  const user = createTestUser("subsonic-same-title-albums", "user");

  try {
    assert.ok(artist != null);
    db.prepare(`
      INSERT INTO play_events
        (user_id, track_id, title, artist, album, album_key, played_at, source, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'subsonic', ?)
    `).run(
      user.id,
      idFor("song", "test-track:Old Song"),
      "Old Song",
      artist.name,
      "Old Album",
      "test-album:Old Album",
      1000,
      1000,
    );
    assert.deepEqual(
      getAlbumList({ type: "frequent" }, user).map((album) => album.id),
      [idFor("album", "test-album:Old Album")],
    );
  } finally {
    db.prepare("DELETE FROM users WHERE id = ?").run(user.id);
  }
});

test("streams the available release when a recording belongs to multiple albums", () => {
  const artist = upsertLibraryArtist({
    identityKey: "stream-release:artist",
    name: "Fit For A King",
  });
  const single = upsertLibraryAlbum({
    identityKey: "stream-release:single",
    artistId: artist.id,
    title: "Breaking the Mirror",
    albumArtist: artist.name,
  });
  const album = upsertLibraryAlbum({
    identityKey: "stream-release:album",
    artistId: artist.id,
    title: "The Path",
    albumArtist: artist.name,
  });
  const track = upsertLibraryTrack({
    identityKey: "recording:031614e6-57d0-4444-a6b4-fadbb16defb2",
    mbid: "031614e6-57d0-4444-a6b4-fadbb16defb2",
    title: "Breaking the Mirror",
    artistName: artist.name,
  });
  linkLibraryAlbumTrack({ albumId: single.id, trackId: track.id, trackNumber: 1 });
  linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 2 });
  const file = upsertLibraryMediaFile({
    albumId: album.id,
    trackId: track.id,
    source: "lidarr",
    path: "/test/The Path/02 - Breaking the Mirror.flac",
    format: "flac",
    available: true,
  });
  assert.ok(file != null);
  const songId = idFor("song", track.identity_key);

  try {
    assert.equal(subsonic.getSong(songId)!.album, "The Path");
    assert.equal(resolveStreamPath(songId, undefined), file.path);
  } finally {
    db.prepare("DELETE FROM library_media_files WHERE id = ?").run(file.id);
    db.prepare("DELETE FROM library_album_tracks WHERE track_id = ?").run(track.id);
    db.prepare("DELETE FROM library_tracks WHERE id = ?").run(track.id);
    db.prepare("DELETE FROM library_albums WHERE id IN (?, ?)").run(single.id, album.id);
    db.prepare("DELETE FROM library_artists WHERE id = ?").run(artist.id);
  }
});

test("reports registered audio types for library song formats", () => {
  const artist = upsertLibraryArtist({ identityKey: "mime:artist", name: "MIME Artist" });
  const album = upsertLibraryAlbum({
    identityKey: "mime:album",
    artistId: artist.id,
    title: "MIME Album",
    albumArtist: artist.name,
  });
  for (const [format, expected] of [
    ["flac", "audio/flac"],
    ["m4a", "audio/mp4"],
    ["opus", "audio/ogg"],
    ["ogg", "audio/ogg"],
    ["oga", "audio/ogg"],
    ["aiff", "audio/x-aiff"],
    ["mp3", "audio/mpeg"],
  ]) {
    const track = upsertLibraryTrack({
      identityKey: `mime:${format}`,
      title: `MIME ${format}`,
      artistName: "MIME Artist",
    });
    linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
    upsertLibraryMediaFile({
      trackId: track.id,
      source: "lidarr",
      path: `/test/mime.${format}`,
      format,
      available: true,
    });
    assert.equal(getSong(idFor("song", `mime:${format}`))!.contentType, expected);
  }
});

test.each(["Various Artists", "Album Owner"])(
  "keeps track artists separate from the album artist %s",
  (artistName) => {
    const artist = upsertLibraryArtist({
      identityKey: `track-artists:${artistName}`,
      name: artistName,
      mbid: "11111111-1111-4111-8111-111111111111",
    });
    const album = upsertLibraryAlbum({
      identityKey: `track-artists:album:${artistName}`,
      artistId: artist.id,
      title: "Compilation",
      albumArtist: artist.name,
    });
    const artistValue = {
      id: idFor("artist", artist.identity_key),
      name: artist.name,
      musicBrainzId: artist.mbid,
    };
    const tracks = ["The Premiers", "Another Performer", artistName, null, "   "].map(
      (trackArtist, index) => {
        const track = upsertLibraryTrack({
          identityKey: `track-artists:${artistName}:${index}`,
          title: `Compilation Song ${index}`,
          artistName: trackArtist,
        });
        linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: index + 1 });
        upsertLibraryMediaFile({
          albumId: album.id,
          trackId: track.id,
          source: "aurral",
          path: `/test/track-artists/${artistName}/${index}.flac`,
          available: true,
        });
        return track;
      },
    );

    try {
      const result = getAlbum(idFor("album", album.identity_key));
      assert.ok(result);
      assert.equal(result.artist, artistName);
      assert.deepEqual(result.artists, [artistValue]);

      for (const [index, track] of tracks.entries()) {
        const expectedName = track.artist_name?.trim() || artistName;
        const expectedArtist =
          expectedName === artistName
            ? artistValue
            : {
                id: idFor("artist", `name:artist:${expectedName.toLocaleLowerCase()}`),
                name: expectedName,
                musicBrainzId: "",
              };
        const songs: (ReturnType<typeof getSong> | undefined)[] = [
          result.song[index],
          getSong(idFor("song", track.identity_key)),
          subsonic
            .searchLibrary(track.title)
            .song.find((entry) => entry.id === idFor("song", track.identity_key)),
        ];
        for (const song of songs) {
          assert.ok(song);
          assert.equal(song.artist, expectedName);
          assert.deepEqual(song.artists, [expectedArtist]);
          assert.deepEqual(song.albumArtists, [artistValue]);
          assert.equal(song.artistId, artistValue.id);
        }
      }
    } finally {
      db.prepare("DELETE FROM library_media_files WHERE album_id = ?").run(album.id);
      db.prepare("DELETE FROM library_album_tracks WHERE album_id = ?").run(album.id);
      for (const track of tracks) {
        db.prepare("DELETE FROM library_tracks WHERE id = ?").run(track.id);
      }
      db.prepare("DELETE FROM library_albums WHERE id = ?").run(album.id);
      db.prepare("DELETE FROM library_artists WHERE id = ?").run(artist.id);
    }
  },
);

test.each([
  ["a name", () => "The Performers"],
  ["another artist's record ID", (decoyId: number) => String(decoyId)],
])("opens a compilation track artist named %s from the library", (_, performerName) => {
  const various = upsertLibraryArtist({
    identityKey: "performer:various",
    name: "Various Artists",
  });
  const compilation = upsertLibraryAlbum({
    identityKey: "performer:compilation",
    artistId: various.id,
    title: "Performer Compilation",
    albumArtist: various.name,
  });
  const performer = upsertLibraryArtist({
    identityKey: "performer:artist",
    name: performerName(various.id),
    mbid: "22222222-2222-4222-8222-222222222222",
  });
  const ownAlbum = upsertLibraryAlbum({
    identityKey: "performer:own-album",
    artistId: performer.id,
    title: "Performer Album",
    albumArtist: performer.name,
  });
  const tracks = [
    { album: compilation, artistName: performerName(various.id).toLowerCase() },
    { album: ownAlbum, artistName: performer.name },
  ].map(({ album, artistName }, index) => {
    const track = upsertLibraryTrack({
      identityKey: `performer:track:${index}`,
      title: `Performer Song ${index}`,
      artistName,
    });
    linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
    upsertLibraryMediaFile({
      albumId: album.id,
      trackId: track.id,
      source: "aurral",
      path: `/test/performer/${index}.flac`,
      available: true,
    });
    return track;
  });

  try {
    const song = getSong(idFor("song", requireFixture(tracks[0]).identity_key));
    const opened = getArtist(requireFixture(song?.artists[0]).id);
    assert.equal(opened?.id, idFor("artist", performer.identity_key));
    assert.equal(opened?.name, performer.name);
    assert.equal(getArtist(idFor("artist", "name:artist:nobody here")), null);
  } finally {
    for (const album of [compilation, ownAlbum]) {
      db.prepare("DELETE FROM library_media_files WHERE album_id = ?").run(album.id);
      db.prepare("DELETE FROM library_album_tracks WHERE album_id = ?").run(album.id);
      db.prepare("DELETE FROM library_albums WHERE id = ?").run(album.id);
    }
    for (const track of tracks) db.prepare("DELETE FROM library_tracks WHERE id = ?").run(track.id);
    for (const artist of [various, performer]) {
      db.prepare("DELETE FROM library_artists WHERE id = ?").run(artist.id);
    }
  }
});

test("reports known file bitrates in kbps and omits unknown ones", () => {
  const artist = upsertLibraryArtist({ identityKey: "bitrate:artist", name: "Bitrate Artist" });
  const album = upsertLibraryAlbum({
    identityKey: "bitrate:album",
    artistId: artist.id,
    title: "Bitrate Album",
    albumArtist: artist.name,
  });
  const files = [
    {
      title: "Lidarr FLAC",
      source: "lidarr",
      format: "flac",
      quality: { audioFormat: "FLAC", audioBitRate: "1012 kbps" },
    },
    {
      title: "Scanned MP3",
      source: "aurral",
      format: "mp3",
      quality: { format: "MPEG 1 Layer 3", bitrate: 128000 },
    },
    {
      title: "Lidarr Unknown",
      source: "lidarr",
      format: "mp3",
      quality: { audioFormat: "MP3", audioBitRate: "0 kbps" },
    },
    { title: "No Quality", source: "aurral", format: "ogg", quality: null },
  ];
  files.forEach((file, index) => {
    const track = upsertLibraryTrack({
      identityKey: `bitrate:${file.title}`,
      title: file.title,
      artistName: artist.name,
    });
    linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: index + 1 });
    upsertLibraryMediaFile({
      trackId: track.id,
      source: file.source,
      path: `/test/bitrate/${file.title}.${file.format}`,
      format: file.format,
      quality: file.quality,
      available: true,
    });
  });

  const songs = getAlbum(idFor("album", "bitrate:album"))!.song;
  assert.deepEqual(
    songs.map((song) => [song.title, song.bitRate]),
    [
      ["Lidarr FLAC", 1012],
      ["Scanned MP3", 128],
      ["Lidarr Unknown", undefined],
      ["No Quality", undefined],
    ],
  );
  assert.equal(Object.hasOwn(requireFixture(songs[2]), "bitRate"), false);
  assert.equal(Object.hasOwn(requireFixture(songs[3]), "bitRate"), false);
});

test("splits and resolves ranked Subsonic genres with album-first precedence", () => {
  const artist = upsertLibraryArtist({
    identityKey: "split-genre:artist",
    name: "Split Genre Artist",
  });
  const album = upsertLibraryAlbum({
    identityKey: "split-genre:album",
    artistId: artist.id,
    title: "Split Genre Album",
    albumArtist: artist.name,
    metadata: { genre: "Metalcore;Melodic Metalcore; Rock;;Rock" },
  });
  const track = upsertLibraryTrack({
    identityKey: "split-genre:track",
    title: "Split Genre Song",
    artistName: artist.name,
    metadata: { genres: ["Alt/Indie", "Folk, World, & Country"] },
  });
  linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "lidarr",
    path: "/test/split-genre.flac",
    format: "flac",
    available: true,
  });

  const result = getAlbum(idFor("album", "split-genre:album"));
  assert.ok(result != null);
  const expected = ["Metalcore", "Melodic Metalcore", "Rock"];
  assert.equal(result.genre, "Metalcore");
  assert.deepEqual(
    result.genres,
    expected.map((name) => ({ name })),
  );
  assert.equal(result.song[0]?.genre, "Metalcore");
  assert.deepEqual(
    result.song[0]?.genres,
    expected.map((name) => ({ name })),
  );
  assert.deepEqual(
    getGenres().filter((genre) => expected.includes(genre.value) || genre.value.includes(";")),
    [...expected]
      .sort((left, right) => left.localeCompare(right))
      .map((value) => ({ value, albumCount: 1, songCount: 1 })),
  );

  const fallbackAlbum = upsertLibraryAlbum({
    identityKey: "split-genre:fallback-album",
    artistId: artist.id,
    title: "Fallback Genre Album",
    albumArtist: artist.name,
  });
  const fallbackTrack = upsertLibraryTrack({
    identityKey: "split-genre:fallback-track",
    title: "Fallback Genre Song",
    artistName: artist.name,
    metadata: { tags: { genre: ["[Dz] Alt/Indie", "www.junk.example"] } },
  });
  linkLibraryAlbumTrack({ albumId: fallbackAlbum.id, trackId: fallbackTrack.id, trackNumber: 1 });
  upsertLibraryMediaFile({
    trackId: fallbackTrack.id,
    albumId: fallbackAlbum.id,
    source: "lidarr",
    path: "/test/split-genre-fallback.flac",
    format: "flac",
    available: true,
  });
  const fallbackResult = getAlbum(idFor("album", "split-genre:fallback-album"));
  assert.ok(fallbackResult != null);
  assert.equal(fallbackResult.genre, "Alternative Rock");
  assert.deepEqual(fallbackResult.genres, [{ name: "Alternative Rock" }, { name: "Indie Rock" }]);
  assert.deepEqual(fallbackResult.song[0]?.genres, [
    { name: "Alternative Rock" },
    { name: "Indie Rock" },
  ]);
});

test("albums report the disc titles their files agree on", () => {
  const artist = upsertLibraryArtist({ identityKey: "disc-titles:artist", name: "Box Artist" });
  const album = upsertLibraryAlbum({
    identityKey: "disc-titles:album",
    artistId: artist.id,
    title: "Box Set",
    albumArtist: artist.name,
  });
  [
    [1, "Tone Poems"],
    [1, "Tone Poems"],
    [2, "Bruckner"],
    [2, "Mahler"],
    [3, null],
  ].forEach(([discNumber, discsubtitle], index) => {
    const track = upsertLibraryTrack({
      identityKey: `disc-titles:track-${index}`,
      title: `Track ${index}`,
      artistName: artist.name,
      metadata: { tags: { discsubtitle: discsubtitle ? [discsubtitle] : [] } },
    });
    linkLibraryAlbumTrack({
      albumId: album.id,
      trackId: track.id,
      discNumber: Number(discNumber),
      trackNumber: index + 1,
    });
    upsertLibraryMediaFile({
      trackId: track.id,
      source: "lidarr",
      path: `/test/disc-titles/${index}.flac`,
      format: "flac",
      available: true,
    });
  });

  assert.deepEqual(getAlbum(idFor("album", "disc-titles:album"))?.discTitles, [
    { disc: 1, title: "Tone Poems" },
  ]);
});

test("albums report their release types, preferring MusicBrainz over the file's tag", () => {
  const artist = upsertLibraryArtist({ identityKey: "release-types:artist", name: "Types Artist" });
  const releaseTypes = (key: string, metadata: Record<string, unknown> | null) => {
    const album = upsertLibraryAlbum({
      identityKey: `release-types:${key}`,
      artistId: artist.id,
      title: key,
      albumArtist: artist.name,
      metadata,
    });
    const track = upsertLibraryTrack({
      identityKey: `release-types:${key}:track`,
      title: `${key} Song`,
      artistName: artist.name,
    });
    linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
    upsertLibraryMediaFile({
      trackId: track.id,
      source: "lidarr",
      path: `/test/release-types/${key}.flac`,
      format: "flac",
      available: true,
    });
    return getAlbum(idFor("album", `release-types:${key}`))?.releaseTypes;
  };

  assert.deepEqual(
    releaseTypes("downloaded", {
      albumType: "Album",
      secondaryTypes: ["Compilation", "DJ-mix"],
      tags: { releasetype: ["single"] },
    }),
    ["album", "compilation", "dj-mix"],
  );
  assert.deepEqual(releaseTypes("tagged", { tags: { releasetype: ["EP", "live; remix", "ep"] } }), [
    "ep",
    "live",
    "remix",
  ]);
  assert.equal(releaseTypes("untyped", null), undefined);
});

const compilationArtist = "Compilation Copies";

function addSharedRecording({ root = "/test/copies" }: { root?: string } = {}) {
  const artist = upsertLibraryArtist({
    identityKey: "copies:artist",
    name: compilationArtist,
  });
  const addCopies = (
    title: string,
    songs: { key: string; title: string; track: number }[],
    genre: string | null = null,
  ) => {
    const album = upsertLibraryAlbum({
      metadata: genre ? { genre } : null,
      identityKey: `copies:album:${title}`,
      releaseGroupMbid: `copies-release-group-${title}`,
      artistId: artist.id,
      title,
      albumArtist: artist.name,
    });
    for (const song of songs) {
      const track = upsertLibraryTrack({
        identityKey: song.key,
        title: song.title,
        artistName: artist.name,
      });
      linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: song.track });
      upsertLibraryMediaFile({
        albumId: album.id,
        trackId: track.id,
        source: "lidarr",
        path: `${root}/${title}/${song.title}.flac`,
        format: "flac",
        available: true,
      });
    }
    return album;
  };
  const shared = { key: "copies:me @ the zoo/1: part 1", title: "Copied Anthem" };
  const studio = addCopies("Zenith", [
    { ...shared, track: 2 },
    { key: "copies:studio-only", title: "Copied Ballad", track: 1 },
  ]);
  const compilation = addCopies("Anthology", [{ ...shared, track: 9 }], "Copied Jazz");
  const unowned = upsertLibraryAlbum({
    identityKey: "copies:album:unowned",
    artistId: artist.id,
    title: "Missing",
  });
  const sharedTrack = upsertLibraryTrack({ identityKey: shared.key, title: shared.title });
  linkLibraryAlbumTrack({ albumId: unowned.id, trackId: sharedTrack.id, trackNumber: 4 });
  linkLibraryAlbumTrack({
    albumId: studio.id,
    trackId: sharedTrack.id,
    discNumber: 2,
    trackNumber: 5,
  });
  return {
    studio,
    compilation,
    artist,
    plainId: idFor("song", shared.key),
    key: shared.key,
    remove: () => {
      const albums = [studio.id, compilation.id, unowned.id];
      for (const id of albums) {
        db.prepare("DELETE FROM library_media_files WHERE album_id = ?").run(id);
        db.prepare("DELETE FROM library_albums WHERE id = ?").run(id);
      }
      db.prepare("DELETE FROM library_tracks WHERE identity_key LIKE 'copies:%'").run();
      db.prepare("DELETE FROM library_artists WHERE id = ?").run(artist.id);
      db.prepare("DELETE FROM users WHERE username = 'subsonic-album-copies'").run();
    },
  };
}

const songsOf = (album: { identity_key: string }, user?: ReturnType<typeof createTestUser>) =>
  requireFixture(getAlbum(idFor("album", album.identity_key), user)).song;

test("a recording on several albums has its own song id on each, and every id resolves to its album", () => {
  const { studio, compilation, plainId, key, remove } = addSharedRecording();
  try {
    const onStudio = songsOf(studio);
    const onCompilation = songsOf(compilation);
    assert.deepEqual(
      onStudio.map((song) => song.title),
      ["Copied Ballad", "Copied Anthem"],
    );
    const studioCopy = requireFixture(onStudio[1]);
    const compilationCopy = requireFixture(onCompilation[0]);
    assert.deepEqual(
      onStudio.map((song) => song.id),
      [idFor("song", "copies:studio-only"), plainId],
    );
    assert.equal(compilationCopy.id, idFor("album-song", `${compilation.id}:${key}`));
    assert.equal(compilationCopy.path, compilationCopy.id);
    assert.equal(new Set([...onStudio, ...onCompilation].map((song) => song.id)).size, 3);

    for (const [copy, album, track] of [
      [studioCopy, studio, 2],
      [compilationCopy, compilation, 9],
    ] as const) {
      assert.deepEqual(getSong(copy.id), copy);
      assert.equal(copy.albumId, idFor("album", album.identity_key));
      assert.equal(copy.parent, copy.albumId);
      assert.equal(copy.coverArt, copy.albumId);
      assert.equal(copy.track, track);
      assert.equal(
        resolveStreamPath(copy.id, undefined),
        `/test/copies/${album.title}/Copied Anthem.flac`,
      );
      assert.equal(getSong(decodeURIComponent(copy.id))?.id, copy.id);
    }
    assert.equal(getSong(`song:${encodeURIComponent(key)}`)?.id, plainId);

    const albumOf = new Map([studioCopy, compilationCopy].map((copy) => [copy.id, copy.albumId]));
    const elsewhere = [
      ...subsonic.getRandomSongs({ size: "500" }),
      ...subsonic.getTopSongs(compilationArtist, { count: "500" }),
    ].filter((song) => song.title === "Copied Anthem");
    assert.equal(elsewhere.length, 2);
    for (const song of elsewhere) assert.equal(song.albumId, albumOf.get(song.id));
    assert.deepEqual(subsonic.getSongsByGenre("Copied Jazz"), [compilationCopy]);
    assert.deepEqual(subsonic.getRandomSongs({ size: "500", genre: "Copied Jazz" }), [
      compilationCopy,
    ]);

    db.prepare("UPDATE library_media_files SET available = 0 WHERE album_id = ?").run(studio.id);
    assert.equal(songsOf(compilation)[0]?.id, plainId);
    assert.equal(getSong(plainId)?.album, "Anthology");
    assert.equal(getSong(compilationCopy.id)?.album, "Anthology");
    db.prepare("UPDATE library_media_files SET available = 1 WHERE album_id = ?").run(studio.id);
    db.prepare("UPDATE library_media_files SET available = 0 WHERE album_id = ?").run(
      compilation.id,
    );
    assert.equal(getSong(compilationCopy.id)?.id, plainId);
    assert.equal(
      resolveStreamPath(compilationCopy.id, undefined),
      "/test/copies/Zenith/Copied Anthem.flac",
    );
    for (const id of ["album-song:", "album-song:1", "album-song:x:y", "album-song:1:copies:none"])
      assert.equal(getSong(id), null);
  } finally {
    remove();
  }
});

test.each(["", "Copied", "Copied Anthem", "copied ballad"])(
  "searching %j pages through each song once, or each album copy with no query",
  (query) => {
    const { studio, compilation, remove } = addSharedRecording();
    const copies = [...songsOf(studio), ...songsOf(compilation)].filter(
      (song) => query !== "copied ballad" || song.title === "Copied Ballad",
    );
    const expected = copies
      .filter((song) => query !== "Copied Anthem" || song.title === "Copied Anthem")
      .filter((song) => !query || song.id.startsWith("song:"))
      .map((song) => song.id)
      .sort();
    try {
      const search = (songCount: number, songOffset: number) =>
        subsonic
          .searchLibrary(query, { songCount: String(songCount), songOffset: String(songOffset) })
          .song.map((song) => song.id);
      const all = search(500, 0);
      assert.deepEqual(all.filter((id) => copies.some((song) => song.id === id)).sort(), expected);
      assert.equal(new Set(all).size, all.length);
      for (const pageSize of [1, 2]) {
        const paged: string[] = [];
        for (let offset = 0; ; offset += pageSize) {
          const page = search(pageSize, offset);
          paged.push(...page);
          if (page.length < pageSize) break;
        }
        assert.deepEqual(paged, all);
      }
      for (const song of subsonic.searchLibrary(query, { songCount: "500" }).song) {
        assert.deepEqual(getSong(song.id), song);
      }
    } finally {
      remove();
    }
  },
);

test("stars, ratings, and radio stay on the recording whichever copy a client names", async () => {
  const { studio, compilation, plainId, key, remove } = addSharedRecording();
  const user = createTestUser("subsonic-album-copies");
  try {
    const scopedId = requireFixture(songsOf(compilation)[0]).id;
    const copies = () => [songsOf(studio, user)[1], songsOf(compilation, user)[0]];
    const starRows = () =>
      db
        .prepare("SELECT entity_kind, entity_key FROM subsonic_stars WHERE user_id = ?")
        .all(user.id);
    for (const [starred, unstarred] of [
      [scopedId, plainId],
      [plainId, scopedId],
    ] as const) {
      assert.equal(await starMany(user, [starred]), true);
      assert.deepEqual(starRows(), [{ entity_kind: "song", entity_key: key }]);
      assert.equal(
        copies().every((song) => song?.starred),
        true,
      );
      assert.deepEqual(
        subsonic.getStarred(user).song,
        copies().map((song) => song),
      );
      const favorites = subsonic.getLibraryFavorites(user);
      assert.deepEqual(favorites.songIds, [plainId]);
      assert.equal(favorites.library.tracks.length, 1);
      assert.deepEqual(favorites.playlistSongs, []);
      assert.ok(subsonic.unstarMany(user, [unstarred]));
      assert.deepEqual(starRows(), []);
    }
    assert.equal(subsonic.setRating(user, scopedId, 4), true);
    assert.deepEqual(
      copies().map((song) => song?.userRating),
      [4, 4],
    );
    assert.equal(subsonic.setRating(user, plainId, 0), true);
    assert.deepEqual(
      copies().map((song) => song?.userRating),
      [undefined, undefined],
    );
    assert.deepEqual(
      (await subsonic.getSimilarSongs(scopedId, {}, user)).map((song) => song.id).sort(),
      (await subsonic.getSimilarSongs(plainId, {}, user)).map((song) => song.id).sort(),
    );
    const listed = new Map(
      [...songsOf(studio, user), ...songsOf(compilation, user)].map((song) => [song.id, song]),
    );
    for (const song of [
      ...subsonic.getRandomSongs({ size: "500" }, user),
      ...getTopSongs(compilationArtist, {}, user),
    ]) {
      if (song.artist === compilationArtist) assert.deepEqual(song, listed.get(song.id));
    }
  } finally {
    remove();
  }
});

test("play queues and playlists keep the album copy a client put in them", async () => {
  const { playlistManager } = await import("../../backend/services/playlists/playlistManager.ts");
  vi.spyOn(playlistManager, "requestPlaylistSync").mockImplementation(() => {});
  vi.spyOn(playlistManager, "scheduleScanLibrary").mockReturnValue(0);
  const copiesRoot = path.join(isolatedState.dataDir, "copies");
  for (const albumTitle of ["Anthology", "Zenith"]) {
    await mkdir(path.join(copiesRoot, albumTitle), { recursive: true });
    await writeFile(path.join(copiesRoot, albumTitle, "Copied Anthem.flac"), "audio");
  }
  const { compilation, plainId, remove, key } = addSharedRecording({ root: copiesRoot });
  const user = createTestUser("subsonic-album-copies", "admin");
  const { savePlayQueue, getPlayQueue, getPlayQueueByIndex } =
    await import("../../backend/services/playQueueService.ts");
  let playlistId: string | undefined;
  try {
    const scopedId = requireFixture(songsOf(compilation)[0]).id;
    const save = () =>
      savePlayQueue(user, {
        ids: [plainId, scopedId],
        current: scopedId,
        position: 1000,
        changedBy: "test",
      });
    save();
    const queue = getPlayQueue(user);
    assert.deepEqual(
      queue.entry.map((song) => [song.id, song.album]),
      [
        [plainId, "Zenith"],
        [scopedId, "Anthology"],
      ],
    );
    assert.equal(queue.current, scopedId);

    const playlist = requireFixture(
      await subsonic.createSubsonicPlaylist(user, {
        name: "Album Copies",
        songIds: [scopedId, plainId],
      }),
    );
    playlistId = playlist.id;
    assert.deepEqual(
      playlist.tracks.map((track) => track.albumName),
      ["Anthology", "Zenith"],
    );
    assert.deepEqual(
      requireFixture(subsonic.getSubsonicPlaylist(idFor("shared", playlist.id), user)).entry.map(
        (song) => [song.id, song.album],
      ),
      [
        [scopedId, "Anthology"],
        [plainId, "Zenith"],
      ],
    );

    const trackId = requireFixture(
      db
        .prepare<[string], { id: number }>("SELECT id FROM library_tracks WHERE identity_key = ?")
        .get(key),
    ).id;
    libraryStore.rekeyLibraryTrack(trackId, "copies:rekeyed");
    assert.deepEqual(
      getPlayQueue(user).entry.map((song) => song.id),
      [idFor("song", "copies:rekeyed"), idFor("album-song", `${compilation.id}:copies:rekeyed`)],
    );

    db.prepare("UPDATE library_media_files SET available = 0 WHERE album_id = ?").run(
      compilation.id,
    );
    const fallback = getPlayQueueByIndex(user);
    assert.equal(fallback.entry[1]?.album, "Zenith");
    assert.equal(fallback.currentIndex, 1);
  } finally {
    if (playlistId) await subsonic.deleteSubsonicPlaylist(user, `shared:${playlistId}`);
    remove();
  }
});

test("Subsonic compilation songs resolve the performer's real artist ID and playlist tag refresh updates performer MBIDs", () => {
  const vaMbid = "89ad4ac3-39f7-470e-963a-56509c546377";
  const cartiMbid = "2baf3276-ed6a-4349-8d2e-f4601e7b2167";
  const va = libraryStore.upsertLibraryArtist({
    identityKey: `mbid:${vaMbid}`,
    mbid: vaMbid,
    name: "Various Artists",
  });
  const carti = libraryStore.upsertLibraryArtist({
    identityKey: "artist:custom-carti",
    mbid: cartiMbid,
    name: "Playboi Carti",
  });
  const cartiAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: "release-group:55555555-5555-4555-8555-555555555554",
    artistId: carti.id,
    title: "Whole Lotta Red",
  });
  const cartiOwnTrack = libraryStore.upsertLibraryTrack({
    identityKey: "recording:66666666-6666-4666-8666-666666666665",
    title: "Rockstar Made",
    artistName: "Playboi Carti",
    artistMbids: [cartiMbid],
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: cartiAlbum.id,
    trackId: cartiOwnTrack.id,
    trackNumber: 1,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: cartiOwnTrack.id,
    albumId: cartiAlbum.id,
    source: "aurral",
    path: "/test/subsonic-carti/01.flac",
    format: "flac",
    available: true,
  });
  const comp = libraryStore.upsertLibraryAlbum({
    identityKey: "release-group:55555555-5555-4555-8555-555555555555",
    artistId: va.id,
    title: "GTA VI Soundtrack",
    albumArtist: "Various Artists",
  });
  const track = libraryStore.upsertLibraryTrack({
    identityKey: "recording:66666666-6666-4666-8666-666666666666",
    mbid: "66666666-6666-4666-8666-666666666666",
    title: "AHH YEA",
    artistName: "Playboi Carti",
    artistMbids: [cartiMbid],
  });
  const untagged = libraryStore.upsertLibraryTrack({
    identityKey: "recording:77777777-7777-4777-8777-777777777777",
    title: "Untagged Cut",
    artistName: "Mystery Performer",
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: comp.id, trackId: track.id, trackNumber: 1 });
  libraryStore.linkLibraryAlbumTrack({ albumId: comp.id, trackId: untagged.id, trackNumber: 2 });
  const taggedPath = "/test/subsonic-va/01.flac";
  const untaggedPath = "/test/subsonic-va/02.flac";
  libraryStore.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: comp.id,
    source: "aurral",
    path: taggedPath,
    format: "flac",
    available: true,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: untagged.id,
    albumId: comp.id,
    source: "aurral",
    path: untaggedPath,
    format: "flac",
    available: true,
  });

  const resolved = subsonic.resolveSong(idFor("song", track.identity_key));
  assert.ok(resolved != null);
  assert.equal(resolved.song.artist, "Playboi Carti");
  assert.equal(resolved.song.artists[0]?.musicBrainzId, cartiMbid);
  assert.equal(resolved.song.artists[0]?.id, idFor("artist", carti.identity_key));
  assert.equal(resolved.artistMbid, cartiMbid);
  const artistPage = subsonic.getArtist(resolved.song.artists[0].id);
  assert.equal(artistPage?.name, "Playboi Carti");

  assert.deepEqual(Object.fromEntries(libraryTagsByPath([taggedPath, untaggedPath])), {
    [taggedPath]: {
      trackName: "AHH YEA",
      artistName: "Playboi Carti",
      albumName: "GTA VI Soundtrack",
      libraryTrackId: track.id,
      libraryAlbumId: comp.id,
      libraryArtistId: va.id,
      artistMbid: cartiMbid,
      artistMbids: [cartiMbid],
    },
    [untaggedPath]: {
      trackName: "Untagged Cut",
      artistName: "Mystery Performer",
      albumName: "GTA VI Soundtrack",
      libraryTrackId: untagged.id,
      libraryAlbumId: comp.id,
      libraryArtistId: va.id,
      artistMbid: null,
    },
  });
});

test("Subsonic songs expose each credited artist separately with resolvable artist IDs", () => {
  const adiMbid = "12121212-1212-4121-8121-121212121212";
  const screwMbid = "34343434-3434-4343-8343-343434343434";
  const sharedMbid = "56565656-5656-4565-8565-565656565656";
  const tylerMbid = "78787878-7878-4787-8787-787878787878";
  const simonMbid = "90909090-9090-4909-8909-909090909090";
  const missingGuestMbid = "91919191-9191-4919-8919-919191919191";
  const missingDuoMbid = "92929292-9292-4929-8929-929292929292";
  const bjorkMbid = "93939393-9393-4939-8939-939393939393";
  const scannedLeftMbid = "94949494-9494-4949-8949-949494949494";
  const scannedRightMbid = "95959595-9595-4959-8959-959595959595";
  const unopenableMbid = "96969696-9696-4969-8969-969696969696";
  const conflictingScrewMbid = "97979797-9797-4979-8979-979797979797";
  const albumTagOnlyLeftMbid = "98989898-9898-4989-8989-989898989898";
  const albumTagOnlyRightMbid = "99999999-9999-4999-8999-999999999998";

  const adi = libraryStore.upsertLibraryArtist({
    identityKey: `mbid:${adiMbid}`,
    mbid: adiMbid,
    name: "Adi T",
  });
  const screw = libraryStore.upsertLibraryArtist({
    identityKey: "artist:custom-screw",
    mbid: screwMbid,
    name: "SCREW",
  });
  const sharedOnly = libraryStore.upsertLibraryArtist({
    identityKey: `mbid:${sharedMbid}`,
    mbid: sharedMbid,
    name: "Shared Co-Artist",
  });
  const tyler = libraryStore.upsertLibraryArtist({
    identityKey: `mbid:${tylerMbid}`,
    mbid: tylerMbid,
    name: "Tyler, the Creator",
  });
  const simonGarfunkel = libraryStore.upsertLibraryArtist({
    identityKey: `mbid:${simonMbid}`,
    mbid: simonMbid,
    name: "Simon & Garfunkel",
  });
  const bjork = libraryStore.upsertLibraryArtist({
    identityKey: `mbid:${bjorkMbid}`,
    mbid: bjorkMbid,
    name: "Björk",
  });
  const scannedJoint = libraryStore.upsertLibraryArtist({
    identityKey: "artist:scanned-collab-duo",
    name: "Scanned One & Scanned Two",
  });
  const unopenableShadow = libraryStore.upsertLibraryArtist({
    identityKey: "artist:unopenable-scanned-one",
    name: "Scanned One",
  });
  const unopenableMbidArtist = libraryStore.upsertLibraryArtist({
    identityKey: "artist:custom-unopenable-mbid",
    mbid: unopenableMbid,
    name: "Empty MBID Artist",
  });

  const adiAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: "multi-artist:album:adi",
    artistId: adi.id,
    title: "Liquor Store EP",
    albumArtist: "Adi T",
  });
  libraryStore.setLibraryAlbumCredits(adiAlbum.id, [adiMbid, sharedMbid]);

  const screwAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: "multi-artist:album:screw",
    artistId: screw.id,
    title: "Screw Solo",
    albumArtist: "SCREW",
  });
  const tylerAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: "multi-artist:album:tyler",
    artistId: tyler.id,
    title: "IGOR",
    albumArtist: "Tyler, the Creator",
  });
  const simonAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: "multi-artist:album:simon",
    artistId: simonGarfunkel.id,
    title: "Bridge Over Troubled Water",
    albumArtist: "Simon & Garfunkel",
  });
  const bjorkAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: "multi-artist:album:bjork",
    artistId: bjork.id,
    title: "Homogenic",
    albumArtist: "Björk",
  });
  const scannedCollabAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: "multi-artist:album:scanned-collab",
    artistId: scannedJoint.id,
    title: "Collab Tape",
    albumArtist: "Scanned One & Scanned Two",
    metadata: {
      tags: {
        albumArtists: ["Scanned One", "Scanned Two"],
        mbAlbumArtistId: [scannedLeftMbid, scannedRightMbid],
      },
    },
  });
  libraryStore.setLibraryAlbumCredits(scannedCollabAlbum.id, [scannedLeftMbid, scannedRightMbid]);
  const unnamedCreditsAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: "multi-artist:album:unnamed-credits",
    artistId: scannedJoint.id,
    title: "Unnamed Credits Comp",
    albumArtist: "Scanned One & Scanned Two",
    metadata: { tags: { mbAlbumArtistId: [scannedLeftMbid, scannedRightMbid] } },
  });
  libraryStore.setLibraryAlbumCredits(unnamedCreditsAlbum.id, [scannedLeftMbid, scannedRightMbid]);
  const singleTrackCreditCollabAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: "multi-artist:album:album-tags-only",
    artistId: scannedJoint.id,
    title: "Album Tag Duo",
    albumArtist: "Alpha & Beta",
    metadata: {
      tags: {
        albumArtists: ["Alpha", "Beta"],
        mbAlbumArtistId: [albumTagOnlyLeftMbid, albumTagOnlyRightMbid],
      },
    },
  });
  libraryStore.setLibraryAlbumCredits(singleTrackCreditCollabAlbum.id, [
    albumTagOnlyLeftMbid,
    albumTagOnlyRightMbid,
  ]);

  const addPlayableTrack = (
    albumId: number,
    trackNumber: number,
    options: Parameters<typeof libraryStore.upsertLibraryTrack>[0],
  ) => {
    const track = libraryStore.upsertLibraryTrack(options);
    libraryStore.linkLibraryAlbumTrack({ albumId, trackId: track.id, trackNumber });
    libraryStore.upsertLibraryMediaFile({
      albumId,
      trackId: track.id,
      source: "aurral",
      path: `/test/multi-artist/${options.identityKey}.flac`,
      format: "flac",
      available: true,
    });
    return track;
  };

  const taggedTrack = addPlayableTrack(adiAlbum.id, 1, {
    identityKey: "multi-artist:track:tagged",
    title: "LIQUOR STORE",
    artistName: "Adi T, SCREW",
    artistMbids: [adiMbid, screwMbid],
    metadata: { tags: { artist: "Adi T", artists: ["Adi T", "SCREW"] } },
  });
  const creditsNoMbidTrack = addPlayableTrack(adiAlbum.id, 2, {
    identityKey: "multi-artist:track:credits",
    title: "AFTER HOURS",
    artistName: "Adi T & SCREW",
    metadata: { credits: ["Adi T", "SCREW"] },
  });
  const combinedCreditTrack = addPlayableTrack(adiAlbum.id, 13, {
    identityKey: "multi-artist:track:combined-credit",
    title: "DAYBREAK",
    artistName: "Adi T & SCREW",
    metadata: { credits: ["Adi T; SCREW"] },
  });
  const partialMbidTrack = addPlayableTrack(adiAlbum.id, 3, {
    identityKey: "multi-artist:track:guest",
    title: "GUEST VERSE",
    artistName: "Adi T feat. Guest MC",
    artistMbids: [adiMbid],
    metadata: { tags: { artists: ["Adi T", "Guest MC"] } },
  });
  const mbidsOnlyTrack = addPlayableTrack(adiAlbum.id, 4, {
    identityKey: "multi-artist:track:mbids-only",
    title: "MBIDS ONLY",
    artistName: "Adi T, Shared Co-Artist",
    artistMbids: [adiMbid, sharedMbid],
  });
  const screwSoloTrack = addPlayableTrack(screwAlbum.id, 1, {
    identityKey: "multi-artist:track:screw-solo",
    title: "Solo Cut",
    artistName: "SCREW",
    artistMbids: [screwMbid],
  });
  const tylerTrack = addPlayableTrack(tylerAlbum.id, 1, {
    identityKey: "multi-artist:track:tyler",
    title: "EARFQUAKE",
    artistName: "Tyler, the Creator",
    artistMbids: [tylerMbid],
  });
  const reversedMbidsTrack = addPlayableTrack(adiAlbum.id, 5, {
    identityKey: "multi-artist:track:reversed-mbids",
    title: "REVERSED ORDER",
    artistName: "Adi T, SCREW",
    artistMbids: [screwMbid, adiMbid],
    metadata: { tags: { artists: ["Adi T", "SCREW"] } },
  });
  const knownAmpersandTrack = addPlayableTrack(adiAlbum.id, 6, {
    identityKey: "multi-artist:track:simon-guest",
    title: "KNOWN DUO GUEST",
    artistName: "Simon & Garfunkel, Guest",
    artistMbids: [simonMbid, missingGuestMbid],
  });
  const ambiguousAmpersandTrack = addPlayableTrack(adiAlbum.id, 7, {
    identityKey: "multi-artist:track:ambiguous-duo",
    title: "AMBIGUOUS DUO GUEST",
    artistName: "Hall & Oates, Guest",
    artistMbids: [missingDuoMbid, missingGuestMbid],
  });
  const unicodeNameTrack = addPlayableTrack(adiAlbum.id, 8, {
    identityKey: "multi-artist:track:unicode-case",
    title: "UNICODE COLLAB",
    artistName: "Adi T, björk",
    metadata: { credits: ["Adi T", "björk"] },
  });
  const bjorkSoloTrack = addPlayableTrack(bjorkAlbum.id, 1, {
    identityKey: "multi-artist:track:bjork-solo",
    title: "Jóga",
    artistName: "Björk",
    artistMbids: [bjorkMbid],
  });
  const simonSoloTrack = addPlayableTrack(simonAlbum.id, 1, {
    identityKey: "multi-artist:track:simon-solo",
    title: "The Boxer",
    artistName: "Simon & Garfunkel",
    artistMbids: [simonMbid],
  });
  const blankArtistNameTrack = addPlayableTrack(adiAlbum.id, 9, {
    identityKey: "multi-artist:track:blank-artist-name",
    title: "NO ARTIST NAME",
    artistName: null,
    metadata: { credits: ["Adi T", "SCREW"] },
  });
  const unopenableMbidTrack = addPlayableTrack(adiAlbum.id, 10, {
    identityKey: "multi-artist:track:unopenable-mbid",
    title: "UNOPENABLE MBID",
    artistName: "Adi T, Empty MBID Artist",
    artistMbids: [adiMbid, unopenableMbid],
  });
  const conflictingMbidTrack = addPlayableTrack(adiAlbum.id, 11, {
    identityKey: "multi-artist:track:conflicting-mbid",
    title: "CONFLICTING MBID",
    artistName: "Adi T, SCREW",
    artistMbids: [adiMbid, conflictingScrewMbid],
    metadata: { tags: { artists: ["Adi T", "SCREW"] } },
  });
  const conflictingPartialMbidTrack = addPlayableTrack(adiAlbum.id, 12, {
    identityKey: "multi-artist:track:conflicting-partial-mbid",
    title: "CONFLICTING PARTIAL MBID",
    artistName: "Adi T, SCREW",
    artistMbids: [conflictingScrewMbid],
    metadata: { tags: { artists: ["Adi T", "SCREW"] } },
  });
  const scannedCollabTrack = addPlayableTrack(scannedCollabAlbum.id, 1, {
    identityKey: "multi-artist:track:scanned-collab",
    title: "SCANNED COLLAB",
    artistName: "Scanned One, Scanned Two",
    artistMbids: [scannedLeftMbid, scannedRightMbid],
    metadata: { tags: { artists: ["Scanned One", "Scanned Two"] } },
  });
  const scannedAlbumCreditOnlyTrack = addPlayableTrack(scannedCollabAlbum.id, 2, {
    identityKey: "multi-artist:track:scanned-collab-no-track-mbids",
    title: "SCANNED ALBUM CREDITS ONLY",
    artistName: "Scanned One, Scanned Two",
    metadata: { tags: { artists: ["Scanned One", "Scanned Two"] } },
  });
  const scannedPartialTrackMbidTrack = addPlayableTrack(scannedCollabAlbum.id, 3, {
    identityKey: "multi-artist:track:scanned-collab-partial-mbid",
    title: "SCANNED PARTIAL TRACK MBID",
    artistName: "Scanned One, Scanned Two",
    artistMbids: [scannedLeftMbid],
    metadata: { tags: { artists: ["Scanned One", "Scanned Two"] } },
  });
  const scannedReversedTrackMbidTrack = addPlayableTrack(scannedCollabAlbum.id, 5, {
    identityKey: "multi-artist:track:scanned-collab-reversed-mbids",
    title: "SCANNED REVERSED MBIDS",
    artistName: "Scanned One, Scanned Two",
    artistMbids: [scannedRightMbid, scannedLeftMbid],
    metadata: { tags: { artists: ["Scanned One", "Scanned Two"] } },
  });
  const albumTagOnlyTrack = addPlayableTrack(singleTrackCreditCollabAlbum.id, 1, {
    identityKey: "multi-artist:track:album-tag-only",
    title: "SINGLE CREDIT TRACK",
    artistName: "Alpha & Beta",
  });
  const unmatchedPartialTrackMbidTrack = addPlayableTrack(scannedCollabAlbum.id, 4, {
    identityKey: "multi-artist:track:scanned-collab-unmatched-mbid",
    title: "SCANNED UNMATCHED PARTIAL MBID",
    artistName: "Scanned One, Scanned Two",
    artistMbids: [conflictingScrewMbid],
    metadata: { tags: { artists: ["Scanned One", "Scanned Two"] } },
  });
  const unrelatedPerformersTrack = addPlayableTrack(unnamedCreditsAlbum.id, 1, {
    identityKey: "multi-artist:track:unrelated-performers",
    title: "UNRELATED PERFORMERS",
    artistName: "Other One, Other Two",
    metadata: { tags: { artists: ["Other One", "Other Two"] } },
  });

  try {
    const expectedAdiScrew = [
      { id: idFor("artist", adi.identity_key), name: "Adi T", musicBrainzId: adiMbid },
      { id: idFor("artist", screw.identity_key), name: "SCREW", musicBrainzId: screwMbid },
    ];

    const album = getAlbum(idFor("album", adiAlbum.identity_key));
    assert.ok(album);
    const taggedFromAlbum = album.song.find(
      (song) => song.id === idFor("song", taggedTrack.identity_key),
    );
    const taggedFromSong = getSong(idFor("song", taggedTrack.identity_key));
    for (const song of [taggedFromAlbum, taggedFromSong]) {
      assert.ok(song);
      assert.equal(song.artist, "Adi T, SCREW");
      assert.deepEqual(song.artists, expectedAdiScrew);
    }
    assert.equal(getArtist(expectedAdiScrew[0]!.id)?.name, "Adi T");
    assert.equal(getArtist(expectedAdiScrew[1]!.id)?.name, "SCREW");

    for (const track of [creditsNoMbidTrack, combinedCreditTrack]) {
      const creditsSong = getSong(idFor("song", track.identity_key));
      assert.ok(creditsSong);
      assert.equal(creditsSong.artist, "Adi T & SCREW");
      assert.deepEqual(creditsSong.artists, expectedAdiScrew);
    }

    const guestSong = getSong(idFor("song", partialMbidTrack.identity_key));
    assert.ok(guestSong);
    assert.equal(guestSong.artist, "Adi T feat. Guest MC");
    assert.deepEqual(guestSong.artists, [
      expectedAdiScrew[0],
      { id: idFor("artist", "name:artist:guest mc"), name: "Guest MC", musicBrainzId: "" },
    ]);

    const mbidsOnlySong = getSong(idFor("song", mbidsOnlyTrack.identity_key));
    assert.ok(mbidsOnlySong);
    assert.equal(mbidsOnlySong.artist, "Adi T, Shared Co-Artist");
    assert.deepEqual(mbidsOnlySong.artists, [
      expectedAdiScrew[0],
      {
        id: idFor("artist", sharedOnly.identity_key),
        name: "Shared Co-Artist",
        musicBrainzId: sharedMbid,
      },
    ]);
    const openedShared = getArtist(mbidsOnlySong.artists[1]!.id);
    assert.equal(openedShared?.id, idFor("artist", sharedOnly.identity_key));
    assert.equal(openedShared?.name, "Shared Co-Artist");
    assert.deepEqual(
      openedShared?.album.map((entry) => entry.name),
      ["Liquor Store EP"],
    );

    const tylerSong = getSong(idFor("song", tylerTrack.identity_key));
    assert.ok(tylerSong);
    assert.deepEqual(tylerSong.artists, [
      {
        id: idFor("artist", tyler.identity_key),
        name: "Tyler, the Creator",
        musicBrainzId: tylerMbid,
      },
    ]);

    const reversedSong = getSong(idFor("song", reversedMbidsTrack.identity_key));
    assert.ok(reversedSong);
    assert.deepEqual(reversedSong.artists, expectedAdiScrew);

    const knownAmpersandSong = getSong(idFor("song", knownAmpersandTrack.identity_key));
    assert.ok(knownAmpersandSong);
    assert.deepEqual(knownAmpersandSong.artists, [
      {
        id: idFor("artist", simonGarfunkel.identity_key),
        name: "Simon & Garfunkel",
        musicBrainzId: simonMbid,
      },
      {
        id: idFor("artist", `mbid:${missingGuestMbid}`),
        name: "Guest",
        musicBrainzId: missingGuestMbid,
      },
    ]);
    assert.equal(getArtist(knownAmpersandSong.artists[0]!.id)?.name, "Simon & Garfunkel");
    assert.equal(getArtist(knownAmpersandSong.artists[1]!.id), null);

    const ambiguousSong = getSong(idFor("song", ambiguousAmpersandTrack.identity_key));
    assert.ok(ambiguousSong);
    assert.deepEqual(ambiguousSong.artists, [
      {
        id: idFor("artist", "name:artist:hall & oates, guest"),
        name: "Hall & Oates, Guest",
        musicBrainzId: missingDuoMbid,
      },
    ]);

    const unicodeSong = getSong(idFor("song", unicodeNameTrack.identity_key));
    assert.ok(unicodeSong);
    assert.deepEqual(unicodeSong.artists, [
      expectedAdiScrew[0],
      {
        id: idFor("artist", bjork.identity_key),
        name: "björk",
        musicBrainzId: bjorkMbid,
      },
    ]);
    assert.equal(getArtist(unicodeSong.artists[1]!.id)?.name, "Björk");

    const blankArtistSong = getSong(idFor("song", blankArtistNameTrack.identity_key));
    assert.ok(blankArtistSong);
    assert.equal(blankArtistSong.artist, "Adi T");
    assert.deepEqual(blankArtistSong.artists, expectedAdiScrew);

    const unopenableMbidSong = getSong(idFor("song", unopenableMbidTrack.identity_key));
    assert.ok(unopenableMbidSong);
    assert.deepEqual(unopenableMbidSong.artists, [
      expectedAdiScrew[0],
      {
        id: idFor("artist", `mbid:${unopenableMbid}`),
        name: "Empty MBID Artist",
        musicBrainzId: unopenableMbid,
      },
    ]);
    assert.equal(getArtist(unopenableMbidSong.artists[1]!.id), null);

    const conflictingMbidSong = getSong(idFor("song", conflictingMbidTrack.identity_key));
    assert.ok(conflictingMbidSong);
    assert.deepEqual(conflictingMbidSong.artists, [
      expectedAdiScrew[0],
      {
        id: idFor("artist", `mbid:${conflictingScrewMbid}`),
        name: "SCREW",
        musicBrainzId: conflictingScrewMbid,
      },
    ]);
    assert.equal(getArtist(conflictingMbidSong.artists[1]!.id), null);

    const conflictingPartialSong = getSong(idFor("song", conflictingPartialMbidTrack.identity_key));
    assert.ok(conflictingPartialSong);
    assert.deepEqual(conflictingPartialSong.artists, [
      { id: idFor("artist", "name:artist:adi t"), name: "Adi T", musicBrainzId: "" },
      { id: idFor("artist", "name:artist:screw"), name: "SCREW", musicBrainzId: "" },
    ]);

    for (const track of [
      scannedCollabTrack,
      scannedAlbumCreditOnlyTrack,
      scannedPartialTrackMbidTrack,
      scannedReversedTrackMbidTrack,
    ]) {
      const scannedCollabSong = getSong(idFor("song", track.identity_key));
      assert.ok(scannedCollabSong);
      assert.deepEqual(scannedCollabSong.artists, [
        {
          id: idFor("artist", `mbid:${scannedLeftMbid}`),
          name: "Scanned One",
          musicBrainzId: scannedLeftMbid,
        },
        {
          id: idFor("artist", `mbid:${scannedRightMbid}`),
          name: "Scanned Two",
          musicBrainzId: scannedRightMbid,
        },
      ]);
      for (const [entry, expectedName] of [
        [scannedCollabSong.artists[0]!, "Scanned One"],
        [scannedCollabSong.artists[1]!, "Scanned Two"],
      ] as const) {
        const opened = getArtist(entry.id);
        assert.equal(opened?.id, entry.id);
        assert.equal(opened?.name, expectedName);
        assert.deepEqual(
          opened?.album.map((item) => item.name),
          ["Collab Tape", "Unnamed Credits Comp"],
        );
      }
    }

    const unmatchedPartialSong = getSong(
      idFor("song", unmatchedPartialTrackMbidTrack.identity_key),
    );
    assert.ok(unmatchedPartialSong);
    assert.deepEqual(unmatchedPartialSong.artists, [
      { id: idFor("artist", "name:artist:scanned one"), name: "Scanned One", musicBrainzId: "" },
      { id: idFor("artist", "name:artist:scanned two"), name: "Scanned Two", musicBrainzId: "" },
    ]);

    assert.equal(getArtist(idFor("artist", `mbid:${albumTagOnlyLeftMbid}`))?.name, "Alpha");
    assert.equal(getArtist(idFor("artist", `mbid:${albumTagOnlyRightMbid}`))?.name, "Beta");

    const unrelatedSong = getSong(idFor("song", unrelatedPerformersTrack.identity_key));
    assert.ok(unrelatedSong);
    assert.deepEqual(unrelatedSong.artists, [
      { id: idFor("artist", "name:artist:other one"), name: "Other One", musicBrainzId: "" },
      { id: idFor("artist", "name:artist:other two"), name: "Other Two", musicBrainzId: "" },
    ]);
  } finally {
    for (const album of [
      adiAlbum,
      screwAlbum,
      tylerAlbum,
      simonAlbum,
      bjorkAlbum,
      scannedCollabAlbum,
      unnamedCreditsAlbum,
      singleTrackCreditCollabAlbum,
    ]) {
      db.prepare("DELETE FROM library_media_files WHERE album_id = ?").run(album.id);
      db.prepare("DELETE FROM library_album_tracks WHERE album_id = ?").run(album.id);
      db.prepare("DELETE FROM library_album_credits WHERE album_id = ?").run(album.id);
      db.prepare("DELETE FROM library_albums WHERE id = ?").run(album.id);
    }
    for (const track of [
      taggedTrack,
      creditsNoMbidTrack,
      partialMbidTrack,
      mbidsOnlyTrack,
      screwSoloTrack,
      tylerTrack,
      reversedMbidsTrack,
      knownAmpersandTrack,
      ambiguousAmpersandTrack,
      unicodeNameTrack,
      bjorkSoloTrack,
      simonSoloTrack,
      blankArtistNameTrack,
      unopenableMbidTrack,
      conflictingMbidTrack,
      conflictingPartialMbidTrack,
      scannedCollabTrack,
      scannedAlbumCreditOnlyTrack,
      scannedPartialTrackMbidTrack,
      scannedReversedTrackMbidTrack,
      albumTagOnlyTrack,
      unmatchedPartialTrackMbidTrack,
      unrelatedPerformersTrack,
    ]) {
      db.prepare("DELETE FROM library_tracks WHERE id = ?").run(track.id);
    }
    for (const artist of [
      adi,
      screw,
      sharedOnly,
      tyler,
      simonGarfunkel,
      bjork,
      scannedJoint,
      unopenableShadow,
      unopenableMbidArtist,
    ]) {
      db.prepare("DELETE FROM library_artists WHERE id = ?").run(artist.id);
    }
  }
});

test("loads each playlist once per viewer when resolving library stars", async (t) => {
  const { downloadTracker } =
    await import("../../backend/services/downloadJobs/downloadTracker.ts");
  const { flowPlaylistConfig } =
    await import("../../backend/services/playlists/flowPlaylistConfig.ts");
  const owner = createTestUser("star-owner", "admin");
  const other = createTestUser("star-other");
  const playlistId = "star-playlist";
  addAlbum({
    artist: upsertLibraryArtist({ identityKey: "test-artist:artist-a", name: "Artist A" }),
    title: "Private Album",
    trackTitle: "Private Song",
    releaseDate: "2024-01-01",
  });
  const tracks = ["Private Song", "New Song"].map((trackName) => {
    const track = { artistName: "Artist A", trackName };
    return { ...track, canonicalJobId: requireFixture(downloadTracker.addJob(track, playlistId)) };
  });
  flowPlaylistConfig.createStaticPlaylist({
    id: playlistId,
    name: "Star playlist",
    ownerUserId: owner.id,
    tracks,
  });
  const insert = db.prepare(
    "INSERT INTO subsonic_stars (user_id, entity_kind, entity_key, created_at) VALUES (?, ?, ?, ?)",
  );
  for (const viewer of [owner, other]) {
    tracks.forEach((track, index) => {
      insert.run(viewer.id, "shared-song", `${playlistId}:${track.canonicalJobId}`, 100 + index);
    });
  }
  const flow = flowPlaylistConfig.createFlow({ name: "Star flow", size: 1, ownerUserId: owner.id });
  const job = requireFixture(
    downloadTracker.addJob({ artistName: "Artist B", trackName: "Other Artist Song" }, flow.id),
  );
  insert.run(owner.id, "flow-song", `${flow.id}:${job}`, 102);

  const lookup = vi.spyOn(flowPlaylistConfig, "getStaticPlaylistForUser");
  t.onTestFinished(() => {
    lookup.mockRestore();
  });
  assert.deepEqual(
    subsonic.getLibraryStars(owner).favorites.song,
    new Map([
      ["test-track:Private Song", 100],
      ["test-track:New Song", 101],
      ["test-track:Other Artist Song", 102],
    ]),
  );
  assert.equal(lookup.mock.calls.length, 1);
  insert.run(owner.id, "album", "on-page", 103);
  insert.run(owner.id, "album", "off-page", 104);
  const page = { artists: [], albums: [{ identityKey: "on-page" }] };
  assert.deepEqual(subsonic.getLibraryPageStars(owner, page), new Set(["album:on-page"]));
  assert.equal(lookup.mock.calls.length, 1);
  const withTracks = { ...page, tracks: [{ identityKey: "test-track:Private Song" }] };
  const key = "song:test-track:Private Song";
  assert.ok(subsonic.getLibraryPageStars(owner, withTracks)?.has(key));
  assert.deepEqual(subsonic.getLibraryPageStars(other, withTracks), new Set());
  lookup.mockClear();
  assert.deepEqual(subsonic.getTrackFavoriteCounts("test-track:Private Song", owner.id), {
    favoritedByMe: true,
    otherFavorites: 0,
  });
  assert.equal(lookup.mock.calls.filter(([, id]) => id === playlistId).length, 2);
});

test("exposes per-user playCount and played across Subsonic song responses without double-counting", async () => {
  const listenerA = createTestUser("play-listener-a");
  const listenerB = createTestUser("play-listener-b");
  const artist = upsertLibraryArtist({
    identityKey: "play-stats:artist",
    name: "Play Stats Artist",
  });
  const album1 = upsertLibraryAlbum({
    identityKey: "play-stats:album-1",
    artistId: artist.id,
    title: "Play Stats Album 1",
    albumArtist: artist.name,
    metadata: { genres: ["Post-Rock"] },
  });
  const album2 = upsertLibraryAlbum({
    identityKey: "play-stats:album-2",
    artistId: artist.id,
    title: "Play Stats Album 2",
    albumArtist: artist.name,
    metadata: { genres: ["Post-Rock"] },
  });
  const track = upsertLibraryTrack({
    identityKey: "recording:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    mbid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    title: "Shared Recording",
    artistName: artist.name,
  });
  const unplayed = upsertLibraryTrack({
    identityKey: "play-stats:unplayed",
    title: "Never Played",
    artistName: artist.name,
  });
  linkLibraryAlbumTrack({ albumId: album1.id, trackId: track.id, trackNumber: 1 });
  linkLibraryAlbumTrack({ albumId: album2.id, trackId: track.id, trackNumber: 1 });
  linkLibraryAlbumTrack({ albumId: album1.id, trackId: unplayed.id, trackNumber: 2 });
  upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album1.id,
    source: "aurral",
    path: "/test/play-stats-1.flac",
    format: "flac",
    available: true,
  });
  upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album2.id,
    source: "aurral",
    path: "/test/play-stats-2.flac",
    format: "flac",
    available: true,
  });
  upsertLibraryMediaFile({
    trackId: unplayed.id,
    albumId: album1.id,
    source: "aurral",
    path: "/test/play-stats-unplayed.flac",
    format: "flac",
    available: true,
  });

  const insertPlay = db.prepare(
    `INSERT INTO play_events
      (user_id, track_id, title, artist, album, track_mbid, played_at, source, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const t1 = Date.UTC(2026, 0, 10, 12, 0, 0);
  const t2 = Date.UTC(2026, 1, 15, 18, 30, 0);
  const t3 = Date.UTC(2026, 2, 20, 9, 15, 0);
  insertPlay.run(
    listenerA.id,
    idFor("song", track.identity_key),
    track.title,
    artist.name,
    album1.title,
    track.mbid,
    t1,
    "subsonic",
    t1,
  );
  insertPlay.run(
    listenerA.id,
    `library-track-${track.id}`,
    track.title,
    artist.name,
    album1.title,
    null,
    t2,
    "native-player",
    t2,
  );
  insertPlay.run(
    listenerA.id,
    "listenbrainz:ext-1",
    "Shared Recording (Remaster)",
    artist.name,
    album1.title,
    track.mbid,
    t3,
    "listenbrainz",
    t3,
  );

  const primaryId = idFor("song", track.identity_key);
  const secondCopyId = idFor("album-song", `${album2.id}:${track.identity_key}`);
  const songA = subsonic.getSong(primaryId, listenerA);
  assert.equal(songA?.playCount, 3);
  assert.equal(songA?.played, new Date(t3).toISOString());

  const secondCopyA = subsonic.getSong(secondCopyId, listenerA);
  assert.equal(secondCopyA?.playCount, 3);
  assert.equal(secondCopyA?.played, new Date(t3).toISOString());

  const unplayedA = subsonic.getSong(idFor("song", unplayed.identity_key), listenerA);
  assert.equal(unplayedA?.playCount, undefined);
  assert.equal(unplayedA?.played, undefined);

  const songB = subsonic.getSong(primaryId, listenerB);
  assert.equal(songB?.playCount, undefined);
  assert.equal(songB?.played, undefined);

  const albumSongs = subsonic.getAlbum(idFor("album", album1.identity_key), listenerA)?.song ?? [];
  assert.equal(albumSongs[0]?.playCount, 3);
  assert.equal(albumSongs[0]?.played, new Date(t3).toISOString());
  assert.equal(albumSongs[1]?.playCount, undefined);

  const searched = subsonic.searchLibrary("Shared Recording", { songCount: "5" }, listenerA).song;
  assert.equal(searched[0]?.playCount, 3);
  assert.equal(searched[0]?.played, new Date(t3).toISOString());

  const byGenre = subsonic.getSongsByGenre("Post-Rock", { count: "5" }, listenerA);
  assert.equal(byGenre.find((entry) => entry.id === primaryId)?.playCount, 3);
});

test("populates ReplayGain from embedded tags with fallback to fresh measured loudness", () => {
  const artist = upsertLibraryArtist({ identityKey: "rg:artist", name: "RG Artist" });
  const album = upsertLibraryAlbum({
    identityKey: "rg:album",
    artistId: artist.id,
    title: "RG Album",
    albumArtist: artist.name,
  });
  const taggedTrack = upsertLibraryTrack({
    identityKey: "rg:tagged",
    title: "Tagged RG",
    artistName: artist.name,
    metadata: {
      tags: {
        replayGainTrackGain: { dB: -5.25, ratio: 0.2985 },
        replayGainAlbumGain: { dB: -6.1, ratio: 0.2455 },
        replayGainTrackPeak: { dB: -0.2, ratio: 0.955 },
        replayGainAlbumPeak: { dB: 0, ratio: 1 },
      },
    },
  });
  const legacyTaggedTrack = upsertLibraryTrack({
    identityKey: "rg:legacy",
    title: "Legacy RG",
    artistName: artist.name,
    metadata: {
      tags: {
        replaygain_track_gain: "-4.50 dB",
        replaygain_track_peak: "0.912",
      },
    },
  });
  const measuredTrack = upsertLibraryTrack({
    identityKey: "rg:measured",
    title: "Measured Loudness",
    artistName: artist.name,
  });
  const staleTrack = upsertLibraryTrack({
    identityKey: "rg:stale",
    title: "Stale Loudness",
    artistName: artist.name,
  });
  const plainTrack = upsertLibraryTrack({
    identityKey: "rg:plain",
    title: "Plain Track",
    artistName: artist.name,
  });

  for (const [index, entry] of [
    taggedTrack,
    legacyTaggedTrack,
    measuredTrack,
    staleTrack,
    plainTrack,
  ].entries()) {
    linkLibraryAlbumTrack({ albumId: album.id, trackId: entry.id, trackNumber: index + 1 });
  }
  upsertLibraryMediaFile({
    trackId: taggedTrack.id,
    albumId: album.id,
    source: "aurral",
    path: "/test/rg-tagged.flac",
    size: 1000,
    mtimeMs: 2000,
    available: true,
  });
  upsertLibraryMediaFile({
    trackId: legacyTaggedTrack.id,
    albumId: album.id,
    source: "aurral",
    path: "/test/rg-legacy.flac",
    size: 1000,
    mtimeMs: 2000,
    available: true,
  });
  upsertLibraryMediaFile({
    trackId: measuredTrack.id,
    albumId: album.id,
    source: "aurral",
    path: "/test/rg-measured.flac",
    size: 1500,
    mtimeMs: 3000,
    available: true,
  });
  upsertLibraryMediaFile({
    trackId: staleTrack.id,
    albumId: album.id,
    source: "aurral",
    path: "/test/rg-stale.flac",
    size: 1600,
    mtimeMs: 4000,
    available: true,
  });
  upsertLibraryMediaFile({
    trackId: plainTrack.id,
    albumId: album.id,
    source: "aurral",
    path: "/test/rg-plain.flac",
    size: 1000,
    mtimeMs: 2000,
    available: true,
  });

  const insertLoudness = db.prepare(
    "INSERT INTO audio_loudness (path, size, mtime_ms, lufs, measured_at) VALUES (?, ?, ?, ?, ?)",
  );
  insertLoudness.run("/test/rg-tagged.flac", 1000, 2000, -10, 1);
  insertLoudness.run("/test/rg-measured.flac", 1500, 3000, -23.5, 1);
  insertLoudness.run("/test/rg-stale.flac", 999, 4000, -12, 1);

  const albumResult = subsonic.getAlbum(idFor("album", album.identity_key));
  assert.ok(albumResult);
  const byTitle = new Map(albumResult.song.map((entry) => [entry.title, entry.replayGain]));
  assert.deepEqual(byTitle.get("Tagged RG"), {
    trackGain: -5.25,
    albumGain: -6.1,
    trackPeak: 0.955,
    albumPeak: 1,
  });
  assert.deepEqual(byTitle.get("Legacy RG"), {
    trackGain: -4.5,
    trackPeak: 0.912,
  });
  assert.deepEqual(byTitle.get("Measured Loudness"), {
    trackGain: 5.5,
  });
  assert.deepEqual(byTitle.get("Stale Loudness"), {});
  assert.deepEqual(byTitle.get("Plain Track"), {});
});

test("getAlbumInfo resolves album metadata from album or song ID without external calls", async () => {
  const { dbOps } = await import("../../backend/db/helpers/index.ts");
  const { getMetadataBaseUrl } =
    await import("../../backend/services/providers/metadataProvider.ts");
  const artist = upsertLibraryArtist({ identityKey: "album-info:artist", name: "Info Artist" });
  const rgMbid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const releaseMbid = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const album = upsertLibraryAlbum({
    identityKey: `release-group:${rgMbid}`,
    mbid: releaseMbid,
    releaseGroupMbid: rgMbid,
    artistId: artist.id,
    title: "Info Album",
    albumArtist: artist.name,
  });
  const track = upsertLibraryTrack({
    identityKey: "album-info:track",
    title: "Info Track",
    artistName: artist.name,
  });
  linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "aurral",
    path: "/test/album-info.flac",
    available: true,
  });
  await dbOps.setMetadataResponseAsync(`${getMetadataBaseUrl()}/v1/album/${rgMbid}:{}`, {
    value: { id: rgMbid, title: "Info Album", overview: "Cached liner notes." },
    freshUntil: Date.now() + 3_600_000,
    staleUntil: Date.now() + 7_200_000,
  });

  const byAlbum = await subsonic.getAlbumInfo(idFor("album", album.identity_key));
  const bySong = await subsonic.getAlbumInfo(idFor("song", track.identity_key));
  assert.deepEqual(byAlbum, {
    coverArt: idFor("album", album.identity_key),
    notes: "Cached liner notes.",
    musicBrainzId: releaseMbid,
    lastFmUrl: "https://www.last.fm/music/Info%20Artist/Info%20Album",
  });
  assert.deepEqual(bySong, byAlbum);
  assert.equal(await subsonic.getAlbumInfo("album:missing"), null);
});

// A Show in Library flow holding one downloaded and indexed song.
const starredFlowSong = async (name: string, { libraryAlbum = "" } = {}) => {
  const { scanConfiguredLibrary } = await import("../../backend/services/libraryIndexService.ts");
  const { getLibrary } = await import("../../backend/services/libraryQueryService.ts");
  const { downloadTracker } =
    await import("../../backend/services/downloadJobs/downloadTracker.ts");
  const { flowPlaylistConfig } =
    await import("../../backend/services/playlists/flowPlaylistConfig.ts");
  const { playlistManager } = await import("../../backend/services/playlists/playlistManager.ts");
  const user = createTestUser(`subsonic-starred-flow-${name}`, "admin");
  const flow = flowPlaylistConfig.createFlow({
    name: `${name} Flow`,
    size: 1,
    ownerUserId: user.id,
  });
  flowPlaylistConfig.updateFlow(flow.id, { showInLibrary: true });
  const flowDir = path.join(playlistManager.downloadRoot, "_flows", flow.id);
  const names = {
    artistName: `${name} Artist`,
    albumName: `${name} Album`,
    trackName: `${name} Song`,
  };
  const file = path.join(flowDir, names.artistName, names.albumName, `${names.trackName}.flac`);
  await mkdir(path.dirname(file), { recursive: true });
  await writeAudioFixture(file, {
    seconds: 0.1,
    tags: { artist: names.artistName, album: names.albumName, title: names.trackName },
  });
  await writeFile(file.replace(/\.flac$/, ".lrc"), `[00:00.00]${name} lyrics`);
  const jobId = requireFixture(downloadTracker.addJob(names, flow.id));
  downloadTracker.setDone(jobId, file, names.albumName);
  const changedPaths = [file];
  if (libraryAlbum) {
    const copy = path.join(
      playlistManager.downloadRoot,
      names.artistName,
      libraryAlbum,
      `${names.trackName}.flac`,
    );
    await mkdir(path.dirname(copy), { recursive: true });
    await writeAudioFixture(copy, {
      seconds: 0.1,
      tags: { artist: names.artistName, album: libraryAlbum, title: names.trackName },
    });
    changedPaths.push(copy);
  }
  await scanConfiguredLibrary({ musicRoot: playlistManager.downloadRoot, changedPaths });
  const song = requireFixture(
    getLibrary({ availableOnly: true }).tracks.find((entry) =>
      entry.files.some((media) => media.path === file),
    ),
  );
  assert.equal(await starMany(user, [idFor("song", song.identityKey)]), true);
  const libraryJobs = () =>
    downloadTracker.getByPlaylistType("library").filter((job) => job.trackName === names.trackName);
  return { flow, flowDir, file, names, downloadTracker, playlistManager, libraryJobs };
};

test("a starred library song survives the reset of the flow that downloaded it", async () => {
  const { flow, flowDir, playlistManager, libraryJobs } = await starredFlowSong("Kept");

  await playlistManager.weeklyReset([flow.id]);

  const [kept] = libraryJobs();
  assert.ok(kept?.finalPath);
  assert.equal(existsSync(kept.finalPath), true);
  assert.equal(kept.finalPath.startsWith(flowDir), false);
});

test("later resets do not add more Library jobs for a kept favorite", async () => {
  const { flow, names, downloadTracker, playlistManager, libraryJobs } =
    await starredFlowSong("Repeat");
  await playlistManager.weeklyReset([flow.id]);
  const [kept] = libraryJobs();
  assert.ok(kept?.finalPath);

  for (let reset = 0; reset < 2; reset += 1) {
    const linked = requireFixture(downloadTracker.addJob(names, flow.id));
    downloadTracker.setDone(linked, kept.finalPath, names.albumName);
    await playlistManager.weeklyReset([flow.id]);
  }

  assert.equal(libraryJobs().length, 1);
  assert.equal(existsSync(kept.finalPath), true);
});

test("a favorite survives a reset while another flow is still downloading it", async () => {
  const { flow, names, downloadTracker, playlistManager, libraryJobs } =
    await starredFlowSong("Pending");
  const { flowPlaylistConfig } =
    await import("../../backend/services/playlists/flowPlaylistConfig.ts");
  const other = flowPlaylistConfig.createFlow({ name: "Other Pending Flow", size: 1 });
  requireFixture(downloadTracker.addJob(names, other.id));

  await playlistManager.weeklyReset([flow.id]);

  const [kept] = libraryJobs();
  assert.ok(kept?.finalPath);
  assert.equal(existsSync(kept.finalPath), true);
});

test("a favorite that cannot be moved stays and is moved at the next reset", async () => {
  const { flow, flowDir, file, names, playlistManager, libraryJobs } =
    await starredFlowSong("Blocked");
  const blocker = path.join(playlistManager.downloadRoot, names.artistName);
  await writeFile(blocker, "a file where the artist folder belongs");

  await playlistManager.weeklyReset([flow.id]);
  assert.equal(existsSync(file), true);

  await rm(blocker);
  await playlistManager.weeklyReset([flow.id]);

  const [kept] = libraryJobs();
  assert.ok(kept?.finalPath);
  assert.equal(existsSync(kept.finalPath), true);
  assert.equal(kept.finalPath.startsWith(flowDir), false);
});

test("a starred flow song keeps its lyrics sidecar when the reset moves it into the Library", async () => {
  const { flow, playlistManager, libraryJobs } = await starredFlowSong("Lyrics");

  await playlistManager.weeklyReset([flow.id]);

  const [kept] = libraryJobs();
  assert.ok(kept?.finalPath);
  assert.equal(
    await (
      await import("node:fs/promises")
    ).readFile(kept.finalPath.replace(/\.flac$/, ".lrc"), "utf8"),
    "[00:00.00]Lyrics lyrics",
  );
});

test("a Library copy on another album does not cost a favorite its own file", async () => {
  const { flow, playlistManager, libraryJobs } = await starredFlowSong("Twin", {
    libraryAlbum: "Twin Greatest Hits",
  });

  await playlistManager.weeklyReset([flow.id]);

  const [kept] = libraryJobs();
  assert.ok(kept?.finalPath);
  assert.equal(existsSync(kept.finalPath), true);
});
