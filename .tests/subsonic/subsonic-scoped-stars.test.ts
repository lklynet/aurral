import assert from "node:assert/strict";
import path from "node:path";
import { afterAll, test } from "vite-plus/test";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { testUser } from "../helpers/userFixtures.ts";

const [isolatedState, { db }, subsonic, libraryStore, { downloadTracker }, { flowPlaylistConfig }] =
  await setupIsolatedBackend(
    "subsonic-scoped-stars",
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/services/subsonicLibraryService.ts"),
    () => import("../../backend/services/libraryMediaStore.ts"),
    () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
    () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  );

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

const ARTIST_A_MBID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ARTIST_B_MBID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ALBUM_A1_RG = "11111111-1111-4111-8111-111111111111";
const ALBUM_A2_RG = "22222222-2222-4222-8222-222222222222";
const TRACK_1_MBID = "10000000-0000-4000-8000-000000000001";
const TRACK_2_MBID = "10000000-0000-4000-8000-000000000002";
const TRACK_3_MBID = "10000000-0000-4000-8000-000000000003";
const TRACK_4_MBID = "10000000-0000-4000-8000-000000000004";
const UNMATCHED_FLOW_MBID = "90000000-0000-4000-8000-000000000001";

const iso = (ms: number) => new Date(ms).toISOString();

function createAdminUser(username: string) {
  const row = db
    .prepare<[string], { id: number }>(
      "INSERT INTO users (username, password_hash, role, permissions) VALUES (?, '', 'admin', '{}') RETURNING id",
    )
    .get(username);
  assert.ok(row != null);
  return testUser(row.id, { username, role: "admin" });
}

function insertStar(userId: number, kind: string, key: string, createdAt: number) {
  db.prepare(
    "INSERT INTO subsonic_stars (user_id, entity_kind, entity_key, created_at) VALUES (?, ?, ?, ?)",
  ).run(userId, kind, key, createdAt);
}

function seedMedia(trackId: number, albumId: number, relPath: string) {
  libraryStore.upsertLibraryMediaFile({
    trackId,
    albumId,
    source: "aurral",
    path: path.join(isolatedState.dataDir, relPath),
    format: "flac",
    size: 500_000,
    durationMs: 210_000,
    available: true,
  });
}

function seedFixtureLibrary() {
  const artistA = libraryStore.upsertLibraryArtist({
    identityKey: `mbid:${ARTIST_A_MBID}`,
    mbid: ARTIST_A_MBID,
    name: "Scoped Artist A",
    metadata: { genres: ["Jazz"] },
  });
  const artistB = libraryStore.upsertLibraryArtist({
    identityKey: `mbid:${ARTIST_B_MBID}`,
    mbid: ARTIST_B_MBID,
    name: "Shared Credited Artist B",
  });
  const artistC = libraryStore.upsertLibraryArtist({
    identityKey: "local:artist:c",
    name: "Local Key Artist C",
    metadata: { genres: ["Jazz"] },
  });

  const albumA1 = libraryStore.upsertLibraryAlbum({
    identityKey: `release-group:${ALBUM_A1_RG}`,
    releaseGroupMbid: ALBUM_A1_RG,
    artistId: artistA.id,
    title: "Scoped Primary Album",
    albumArtist: artistA.name,
    releaseDate: "2022-03-01",
    metadata: { genres: ["Jazz"] },
  });
  libraryStore.setLibraryAlbumCredits(albumA1.id, [ARTIST_A_MBID, ARTIST_B_MBID]);

  const albumA2 = libraryStore.upsertLibraryAlbum({
    identityKey: `release-group:${ALBUM_A2_RG}`,
    releaseGroupMbid: ALBUM_A2_RG,
    artistId: artistA.id,
    title: "Scoped Compilation Copy",
    albumArtist: artistA.name,
    releaseDate: "2023-05-01",
    metadata: { genres: ["Jazz"] },
  });
  const albumC = libraryStore.upsertLibraryAlbum({
    identityKey: "local:album:c",
    artistId: artistC.id,
    title: "Local Key Album",
    albumArtist: artistC.name,
    releaseDate: "2021-01-01",
    metadata: { genres: ["Jazz"] },
  });

  const makeTrack = (
    identityKey: string,
    mbid: string | null,
    title: string,
    artistName: string,
    albumId: number,
    trackNumber: number,
    relPath: string,
  ) => {
    const track = libraryStore.upsertLibraryTrack({
      identityKey,
      mbid: mbid ?? undefined,
      title,
      artistName,
      metadata: { genres: ["Jazz"] },
    });
    libraryStore.linkLibraryAlbumTrack({ albumId, trackId: track.id, trackNumber });
    seedMedia(track.id, albumId, relPath);
    return track;
  };

  const track1 = makeTrack(
    `recording:${TRACK_1_MBID}`,
    TRACK_1_MBID,
    "Flow Matched Song",
    artistA.name,
    albumA1.id,
    1,
    "a1/01.flac",
  );
  const track2 = makeTrack(
    `recording:${TRACK_2_MBID}`,
    TRACK_2_MBID,
    "Dual Copy Dual Date Song",
    artistA.name,
    albumA1.id,
    2,
    "a1/02.flac",
  );
  // Second copy of track2 on albumA2 so album-song:<albumA2.id>:<key> is reached via another copy.
  libraryStore.linkLibraryAlbumTrack({ albumId: albumA2.id, trackId: track2.id, trackNumber: 1 });
  seedMedia(track2.id, albumA2.id, "a2/01.flac");

  const track3 = makeTrack(
    `recording:${TRACK_3_MBID}`,
    TRACK_3_MBID,
    "Song Older Than Flow Song",
    artistA.name,
    albumA1.id,
    3,
    "a1/03.flac",
  );
  const track4 = makeTrack(
    `recording:${TRACK_4_MBID}`,
    TRACK_4_MBID,
    "Shared Matched Song",
    artistA.name,
    albumA1.id,
    4,
    "a1/04.flac",
  );
  const trackC = makeTrack(
    "local:track:c",
    null,
    "Local Artist Track",
    artistC.name,
    albumC.id,
    1,
    "c/01.flac",
  );

  return {
    artistA,
    artistB,
    artistC,
    albumA1,
    albumA2,
    albumC,
    track1,
    track2,
    track3,
    track4,
    trackC,
  };
}

function seedPlaylistsAndJobs(userId: number, entities: ReturnType<typeof seedFixtureLibrary>) {
  const flow = flowPlaylistConfig.createFlow({
    name: "Scoped Star Flow",
    size: 10,
    ownerUserId: userId,
  });
  flowPlaylistConfig.setEnabled(flow.id, true);

  const addDoneJob = (
    playlistType: string,
    payload: {
      artistName: string;
      albumName: string;
      trackName: string;
      trackMbid?: string;
    },
    relPath: string,
  ) => {
    const jobId = downloadTracker.addJob(payload, playlistType);
    assert.ok(jobId != null);
    downloadTracker.setDone(jobId, path.join(isolatedState.dataDir, relPath), payload.albumName);
    return jobId;
  };

  const flowJobMatched1 = addDoneJob(
    flow.id,
    {
      artistName: entities.artistA.name,
      albumName: entities.albumA1.title,
      trackName: entities.track1.title,
      trackMbid: TRACK_1_MBID,
    },
    "flow/matched1.flac",
  );
  const flowJobMatched3 = addDoneJob(
    flow.id,
    {
      artistName: entities.artistA.name,
      albumName: entities.albumA1.title,
      trackName: entities.track3.title,
      trackMbid: TRACK_3_MBID,
    },
    "flow/matched3.flac",
  );
  const flowJobUnmatchedCurrent = addDoneJob(
    flow.id,
    {
      artistName: "Unmatched Flow Artist",
      albumName: "Unmatched Flow Album",
      trackName: "Unmatched Flow Current",
      trackMbid: UNMATCHED_FLOW_MBID,
    },
    "flow/unmatched-cur.flac",
  );
  const flowJobUnmatchedLegacy = addDoneJob(
    flow.id,
    {
      artistName: "Unmatched Flow Artist",
      albumName: "Unmatched Flow Album",
      trackName: "Unmatched Flow Legacy",
    },
    "flow/unmatched-leg.flac",
  );

  const sharedId = "scoped-star-shared";
  const sharedJobMatched2 = addDoneJob(
    sharedId,
    {
      artistName: entities.artistA.name,
      albumName: entities.albumA1.title,
      trackName: entities.track2.title,
      trackMbid: TRACK_2_MBID,
    },
    "shared/matched2.flac",
  );
  const sharedJobMatched4 = addDoneJob(
    sharedId,
    {
      artistName: entities.artistA.name,
      albumName: entities.albumA1.title,
      trackName: entities.track4.title,
      trackMbid: TRACK_4_MBID,
    },
    "shared/matched4.flac",
  );
  const sharedJobUnmatched = addDoneJob(
    sharedId,
    {
      artistName: "Unmatched Shared Artist",
      albumName: "Unmatched Shared Album",
      trackName: "Unmatched Shared Song",
    },
    "shared/unmatched.flac",
  );

  flowPlaylistConfig.createStaticPlaylist({
    id: sharedId,
    name: "Scoped Star Shared",
    ownerUserId: userId,
    tracks: [
      {
        artistName: entities.artistA.name,
        albumName: entities.albumA1.title,
        trackName: entities.track2.title,
        trackMbid: TRACK_2_MBID,
        canonicalJobId: sharedJobMatched2,
      },
      {
        artistName: entities.artistA.name,
        albumName: entities.albumA1.title,
        trackName: entities.track4.title,
        trackMbid: TRACK_4_MBID,
        canonicalJobId: sharedJobMatched4,
      },
      {
        artistName: "Unmatched Shared Artist",
        albumName: "Unmatched Shared Album",
        trackName: "Unmatched Shared Song",
        canonicalJobId: sharedJobUnmatched,
      },
    ],
  });

  return {
    flow,
    sharedId,
    flowJobMatched1,
    flowJobMatched3,
    flowJobUnmatchedCurrent,
    flowJobUnmatchedLegacy,
    sharedJobMatched2,
    sharedJobMatched4,
    sharedJobUnmatched,
  };
}

test("scoped star lookups match full-star resolution across every changed endpoint and edge case", async () => {
  const user = createAdminUser("scoped-star-user");
  const otherUser = createAdminUser("scoped-star-other");
  const e = seedFixtureLibrary();
  const p = seedPlaylistsAndJobs(user.id, e);

  const T = {
    artistA: 1_700_000_010_000,
    artistB: 1_700_000_015_000,
    artistC: 1_700_000_018_000,
    albumA1: 1_700_000_020_000,
    albumA2: 1_700_000_025_000,
    flowOnlyMatched1: 1_700_000_030_000,
    dualTrack2SharedOlder: 1_700_000_005_000,
    dualTrack2SongNewer: 1_700_000_090_000,
    dualTrack3SongOlder: 1_700_000_003_000,
    dualTrack3FlowNewer: 1_700_000_080_000,
    sharedOnlyMatched4: 1_700_000_040_000,
    unmatchedFlowCurrent: 1_700_000_050_000,
    unmatchedFlowLegacy: 1_700_000_055_000,
    unmatchedShared: 1_700_000_060_000,
  };

  insertStar(user.id, "artist", e.artistA.identity_key, T.artistA);
  insertStar(user.id, "artist", e.artistB.identity_key, T.artistB);
  insertStar(user.id, "artist", e.artistC.identity_key, T.artistC);
  insertStar(user.id, "album", e.albumA1.identity_key, T.albumA1);
  insertStar(user.id, "album", e.albumA2.identity_key, T.albumA2);
  // Starred ONLY via flow-song key (matched to track1)
  insertStar(user.id, "flow-song", `${p.flow.id}:recording:${TRACK_1_MBID}`, T.flowOnlyMatched1);
  // Dual-key star on track2: shared-song is OLDER than song -> oldest date must win
  insertStar(
    user.id,
    "shared-song",
    `${p.sharedId}:${p.sharedJobMatched2}`,
    T.dualTrack2SharedOlder,
  );
  insertStar(user.id, "song", e.track2.identity_key, T.dualTrack2SongNewer);
  // Dual-key star on track3: song is OLDER than legacy flow-song -> oldest date must win
  insertStar(user.id, "song", e.track3.identity_key, T.dualTrack3SongOlder);
  insertStar(user.id, "flow-song", `${p.flow.id}:${p.flowJobMatched3}`, T.dualTrack3FlowNewer);
  // Starred ONLY via shared-song key (matched to track4)
  insertStar(user.id, "shared-song", `${p.sharedId}:${p.sharedJobMatched4}`, T.sharedOnlyMatched4);
  // Unmatched flow-song (current identity key & legacy job-id key) and unmatched shared-song
  insertStar(
    user.id,
    "flow-song",
    `${p.flow.id}:recording:${UNMATCHED_FLOW_MBID}`,
    T.unmatchedFlowCurrent,
  );
  insertStar(
    user.id,
    "flow-song",
    `${p.flow.id}:${p.flowJobUnmatchedLegacy}`,
    T.unmatchedFlowLegacy,
  );
  insertStar(user.id, "shared-song", `${p.sharedId}:${p.sharedJobUnmatched}`, T.unmatchedShared);
  // Unrelated noise stars for this user and another user
  for (let i = 0; i < 20; i += 1) {
    insertStar(user.id, "song", `noise:song:${i}`, 1_700_000_000_000 + i);
  }
  insertStar(otherUser.id, "song", e.trackC.identity_key, 1_700_000_001_000);

  // Seed play events + play_album_stats for played album lists & getTopSongs
  const playAt = 1_700_001_000_000;
  db.prepare(
    "INSERT INTO play_album_stats (user_id, album_key, play_count, last_played_at) VALUES (?, ?, 5, ?)",
  ).run(user.id, e.albumA1.identity_key, playAt);
  db.prepare(
    "INSERT INTO play_album_stats (user_id, album_key, play_count, last_played_at) VALUES (?, ?, 2, ?)",
  ).run(user.id, e.albumA2.identity_key, playAt - 1000);
  for (const track of [e.track1, e.track2, e.track3, e.track4]) {
    db.prepare(
      "INSERT INTO play_events (user_id, track_id, track_mbid, title, artist, album, album_key, played_at, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'web', ?)",
    ).run(
      user.id,
      subsonic.idFor("song", track.identity_key),
      track.mbid,
      track.title,
      e.artistA.name,
      e.albumA1.title,
      e.albumA1.identity_key,
      playAt,
      playAt,
    );
  }

  // Full-star reference built via full-table starredRows + libraryStarRows (viewerFor semantics).
  const fullLibraryStars = subsonic.getLibraryStars(user);
  const fullStarred = subsonic.getStarredWithLibrary(user).starred;
  const expectedArtistStar = new Map(
    [...fullLibraryStars.favorites.artist].map(([key, at]) => [
      subsonic.idFor("artist", key),
      iso(at),
    ]),
  );
  const expectedAlbumStar = new Map(
    [...fullLibraryStars.favorites.album].map(([key, at]) => [
      subsonic.idFor("album", key),
      iso(at),
    ]),
  );
  const expectedSongStar = new Map(fullStarred.song.map((s) => [s.id, s.starred]));
  for (const [key, at] of fullLibraryStars.favorites.song) {
    expectedSongStar.set(subsonic.idFor("song", key), iso(at));
  }

  // Sanity-check oldest-date precedence in the full-star reference itself.
  assert.equal(
    expectedSongStar.get(subsonic.idFor("song", e.track1.identity_key)),
    iso(T.flowOnlyMatched1),
  );
  assert.equal(
    expectedSongStar.get(subsonic.idFor("song", e.track2.identity_key)),
    iso(T.dualTrack2SharedOlder),
  );
  assert.equal(
    expectedSongStar.get(subsonic.idFor("album-song", `${e.albumA2.id}:${e.track2.identity_key}`)),
    iso(T.dualTrack2SharedOlder),
  );
  assert.equal(
    expectedSongStar.get(subsonic.idFor("song", e.track3.identity_key)),
    iso(T.dualTrack3SongOlder),
  );
  assert.equal(
    expectedSongStar.get(subsonic.idFor("song", e.track4.identity_key)),
    iso(T.sharedOnlyMatched4),
  );
  assert.equal(expectedSongStar.get(subsonic.idFor("song", e.trackC.identity_key)), undefined);

  const checkArtists = (items: { id: string; starred?: string }[], label: string) => {
    for (const item of items) {
      assert.equal(item.starred, expectedArtistStar.get(item.id), `${label}: artist ${item.id}`);
    }
  };
  const checkAlbums = (items: { id: string; starred?: string }[], label: string) => {
    for (const item of items) {
      assert.equal(item.starred, expectedAlbumStar.get(item.id), `${label}: album ${item.id}`);
    }
  };
  const checkSongs = (items: { id: string; starred?: string }[], label: string) => {
    for (const item of items) {
      assert.equal(item.starred, expectedSongStar.get(item.id), `${label}: song ${item.id}`);
    }
  };

  // 1. listArtists
  const listed = subsonic.listArtists(user);
  assert.ok(listed.length >= 2);
  checkArtists(listed, "listArtists");

  // 2. getArtist: by MBID, by name, by non-MBID identity key, and shared-only credited artist by MBID & name
  for (const [label, id] of [
    ["getArtist(MBID)", subsonic.idFor("artist", e.artistA.identity_key)],
    ["getArtist(name)", subsonic.idFor("artist", `name:artist:${e.artistA.name.toLowerCase()}`)],
    ["getArtist(local id)", subsonic.idFor("artist", e.artistC.identity_key)],
    ["getArtist(shared MBID)", subsonic.idFor("artist", e.artistB.identity_key)],
    [
      "getArtist(shared name)",
      subsonic.idFor("artist", `name:artist:${e.artistB.name.toLowerCase()}`),
    ],
  ] as const) {
    const artist = subsonic.getArtist(id, user);
    assert.ok(artist != null, label);
    assert.equal(
      "starred" in artist ? artist.starred : undefined,
      expectedArtistStar.get(artist.id),
      `${label}: artist.starred`,
    );
    checkAlbums(artist.album, label);
  }

  // 3. getAlbum: primary album AND second-copy album (multi-copy song on albumA2)
  for (const album of [e.albumA1, e.albumA2, e.albumC]) {
    const detail = subsonic.getAlbum(subsonic.idFor("album", album.identity_key), user);
    assert.ok(detail != null);
    assert.equal(detail.starred, expectedAlbumStar.get(detail.id), `getAlbum(${album.title})`);
    checkSongs(detail.song, `getAlbum(${album.title})`);
  }

  // 4. getSong / resolveSong: library tracks (incl. 2nd copy) + matched & unmatched flow/shared songs
  const secondCopyId = subsonic.idFor("album-song", `${e.albumA2.id}:${e.track2.identity_key}`);
  for (const [label, id] of [
    ["getSong(flow-only matched)", subsonic.idFor("song", e.track1.identity_key)],
    ["getSong(dual-key copy 1)", subsonic.idFor("song", e.track2.identity_key)],
    ["getSong(dual-key copy 2)", secondCopyId],
    ["getSong(song-older dual-key)", subsonic.idFor("song", e.track3.identity_key)],
    ["getSong(shared-only matched)", subsonic.idFor("song", e.track4.identity_key)],
    ["getSong(unstarred)", subsonic.idFor("song", e.trackC.identity_key)],
    [
      "getSong(flow-song matched)",
      subsonic.idFor("flow-song", `${p.flow.id}:recording:${TRACK_1_MBID}`),
    ],
    [
      "getSong(flow-song unmatched current)",
      subsonic.idFor("flow-song", `${p.flow.id}:recording:${UNMATCHED_FLOW_MBID}`),
    ],
    [
      "getSong(flow-song unmatched legacy)",
      subsonic.idFor("flow-song", `${p.flow.id}:${p.flowJobUnmatchedLegacy}`),
    ],
    [
      "getSong(shared-song matched)",
      subsonic.idFor("shared-song", `${p.sharedId}:${p.sharedJobMatched4}`),
    ],
    [
      "getSong(shared-song unmatched)",
      subsonic.idFor("shared-song", `${p.sharedId}:${p.sharedJobUnmatched}`),
    ],
  ] as const) {
    const song = subsonic.getSong(id, user);
    assert.ok(song != null, label);
    assert.equal(song.starred, expectedSongStar.get(song.id), label);
  }

  // 5. getSimilarSongs
  const similar = await subsonic.getSimilarSongs(
    subsonic.idFor("song", e.track1.identity_key),
    { count: "10" },
    user,
  );
  assert.ok(similar.length > 0);
  checkSongs(similar, "getSimilarSongs");

  // 6. findUniqueLibrarySong
  for (const track of [e.track1, e.track2, e.track3, e.track4]) {
    const found = subsonic.findUniqueLibrarySong(e.artistA.name, track.title, user);
    assert.ok(found != null, track.title);
    assert.equal(
      found.starred,
      expectedSongStar.get(found.id),
      `findUniqueLibrarySong(${track.title})`,
    );
  }

  // 7. searchLibrary (with needle and empty browse)
  for (const query of ["Scoped", ""]) {
    const found = subsonic.searchLibrary(
      query,
      { artistCount: "20", albumCount: "20", songCount: "20" },
      user,
    );
    checkArtists(found.artist, `searchLibrary(${query})`);
    checkAlbums(found.album, `searchLibrary(${query})`);
    checkSongs(found.song, `searchLibrary(${query})`);
  }

  // 8. getRandomSongs
  const randomSongs = subsonic.getRandomSongs({ genre: "Jazz", size: "20" }, user);
  assert.ok(randomSongs.length >= 4);
  checkSongs(randomSongs, "getRandomSongs");

  // 9. getAlbumList (alphabeticalByName, recent, frequent)
  for (const type of ["alphabeticalByName", "recent", "frequent"]) {
    const albums = subsonic.getAlbumList({ type, size: "20" }, user);
    assert.ok(albums.length >= 2, `getAlbumList(${type})`);
    checkAlbums(albums, `getAlbumList(${type})`);
  }

  // 10. getSongsByGenre
  const genreSongs = subsonic.getSongsByGenre("Jazz", { count: "20" }, user);
  assert.ok(genreSongs.length >= 5);
  checkSongs(genreSongs, "getSongsByGenre");

  // 11. getTopSongs
  const topSongs = subsonic.getTopSongs(e.artistA.name, { count: "20" }, user);
  assert.equal(topSongs.length, 4);
  checkSongs(topSongs, "getTopSongs");

  // 12. getSubsonicPlaylist (both flow and static shared playlists, matched + unmatched songs)
  const flowPl = subsonic.getSubsonicPlaylist(subsonic.idFor("flow", p.flow.id), user);
  assert.ok(flowPl != null && flowPl.entry.length === 4);
  checkSongs(flowPl.entry, "getSubsonicPlaylist(flow)");

  const sharedPl = subsonic.getSubsonicPlaylist(subsonic.idFor("shared", p.sharedId), user);
  assert.ok(sharedPl != null && sharedPl.entry.length === 3);
  checkSongs(sharedPl.entry, "getSubsonicPlaylist(shared)");

  // 13. getLibraryPageStars vs full getLibraryStars
  const fullKeys = subsonic.getLibraryStars(user).keys;
  const toPageEntities = (rows: readonly { identity_key: string }[]) =>
    rows.map((row) => ({ identityKey: row.identity_key }));
  const pageInput = {
    artists: toPageEntities([e.artistA, e.artistB, e.artistC]),
    albums: toPageEntities([e.albumA1, e.albumA2, e.albumC]),
    tracks: toPageEntities([e.track1, e.track2, e.track3, e.track4, e.trackC]),
  };
  const pageStars = subsonic.getLibraryPageStars(user, pageInput);
  assert.ok(pageStars != null);
  const expectedPageStars = new Set(
    [
      ...pageInput.artists.map((a) => `artist:${a.identityKey}`),
      ...pageInput.albums.map((a) => `album:${a.identityKey}`),
      ...pageInput.tracks.map((t) => `song:${t.identityKey}`),
    ].filter((key) => fullKeys.has(key)),
  );
  assert.deepEqual(pageStars, expectedPageStars);
});
