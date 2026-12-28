import assert from "node:assert/strict";
import { beforeEach, test, vi } from "vite-plus/test";
import { profileFromBeats } from "../../backend/services/audioProfiles/profile.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import { seedPlaylistOwner, testUser } from "../helpers/userFixtures.ts";
import { resetDatabase, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";

const [
  ,
  { db },
  store,
  { addDiscoveryFeedback },
  { buildRadio, selectTracks, withDiscoverLinks },
  { getSimilarSongs },
  { dbOps },
  { api },
  { flowPlaylistConfig },
  { downloadTracker },
  { getMetadataBaseUrl },
] = await setupIsolatedBackend(
  "library-radio",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/discovery/feedback.ts"),
  () => import("../../backend/services/radio.ts"),
  () => import("../../backend/services/subsonicLibraryService.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/providers/metadataProvider.ts"),
);

const seeded = (seed: number) => () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};

function addArtist(
  name: string,
  trackCount: number,
  genres: string[] = [],
  albumGenres: string[] = [],
  trackGenres: string[][] = [],
  mbid: string | null = null,
) {
  const artist = store.upsertLibraryArtist({
    identityKey: `artist:${name}`,
    name,
    mbid,
    metadata: genres.length ? { genres } : null,
  });
  const album = store.upsertLibraryAlbum({
    identityKey: `album:${name}`,
    artistId: artist.id,
    title: `${name} LP`,
    metadata: albumGenres.length ? { genres: albumGenres } : null,
  });
  const tracks = Array.from({ length: trackCount }, (_, index) => {
    const track = store.upsertLibraryTrack({
      identityKey: `track:${name}:${index}`,
      title: `${name} ${index}`,
      artistName: name,
      metadata: trackGenres[index]?.length ? { genres: trackGenres[index] } : null,
    });
    store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: index + 1 });
    store.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "aurral",
      path: `/music/${name}/${index}.flac`,
      format: "flac",
    });
    return track;
  });
  return { artist, tracks };
}

const artistOf = (trackId: number) =>
  db
    .prepare<[number], { name: string }>(
      `SELECT artist.name FROM library_tracks AS track
       JOIN library_album_tracks AS link ON link.track_id = track.id
       JOIN library_albums AS album ON album.id = link.album_id
       JOIN library_artists AS artist ON artist.id = album.artist_id
       WHERE track.id = ?`,
    )
    .get(trackId)!.name;

const countByArtist = (trackIds: number[]) =>
  trackIds.map(artistOf).reduce<Record<string, number>>((counts, name) => {
    counts[name] = (counts[name] ?? 0) + 1;
    return counts;
  }, {});

let userId = 0;

beforeEach(() => {
  resetDatabase(db);
  userId = db
    .prepare<[], { id: number }>(
      "INSERT INTO users (username, password_hash) VALUES ('listener', 'x') RETURNING id",
    )
    .get()!.id;
  dbOps.invalidateDiscoveryCache(`user:${userId}`);
});

function analyze(trackId: number, bright: boolean, bpm = 120) {
  const beats = profileFromBeats(
    Array.from({ length: 64 }, (_, i) => ({
      time: (i * 60) / bpm,
      level: -6,
      band: Array.from({ length: 13 }, (_, j) => (bright ? j : 12 - j) * 2 - 32),
      tone: Array.from({ length: 12 }, (_, j) => Number(j === 4)),
      pulse: bright ? [1, 0, 1, 0] : [1, 0, 0, 0],
      contour: [-6, -9, -8, -9],
    })),
  );
  assert.ok(beats);
  db.prepare(
    "UPDATE audio_profiles SET bpm=?, features=? WHERE file_id IN (SELECT id FROM library_media_files WHERE track_id=?)",
  ).run(beats.bpm, beats.data, trackId);
}

test("song radio gently favors similar sound at the same tempo", async () => {
  const seed = addArtist("Seed", 1).tracks[0]!;
  const [dark, bright] = addArtist("Similar", 2).tracks;
  const radio = (first = 0.5) => {
    const draws = [first, 0.5];
    return buildRadio({
      userId,
      seed: { trackIds: [seed.identity_key] },
      limit: 1,
      fill: "none",
      random: () => draws.shift() ?? 0.5,
      similarArtists: async () => [{ mbid: null, name: "Similar", match: 1 }],
    });
  };
  analyze(dark!.id, false);
  analyze(bright!.id, true);
  assert.deepEqual(await radio(), [dark!.id]);
  analyze(seed.id, true);
  assert.deepEqual(await radio(), [bright!.id]);
  assert.deepEqual(await radio(0.99), [dark!.id]);
});

test("radio spaces out artists even when the seed artist has the closest match", async () => {
  const [seed, match] = addArtist("Seed", 2).tracks;
  const close = addArtist("Close", 1).tracks[0]!;
  const far = addArtist("Far", 1).tracks[0]!;
  for (const track of [seed!, match!, close]) analyze(track.id, true);
  analyze(far.id, false);
  const picks = await buildRadio({
    userId,
    seed: { trackIds: [String(seed!.id)] },
    limit: 3,
    fill: "none",
    random: () => 0.5,
    similarArtists: async () => ["Far", "Close"].map((name) => ({ name, mbid: null, match: 1 })),
  });
  assert.deepEqual(picks, [close.id, match!.id, far.id]);
});

test("autoplay follows the most recent track first and keeps unanalyzed songs playable", async () => {
  const slow = addArtist("Slow", 1).tracks[0]!.id;
  const fast = addArtist("Fast", 1).tracks[0]!.id;
  const a = addArtist("A", 1).tracks[0]!.id;
  const b = addArtist("B", 1).tracks[0]!.id;
  const unknown = addArtist("C", 1).tracks[0]!.id;
  for (const trackId of [slow, a]) analyze(trackId, false, 90);
  for (const trackId of [fast, b]) analyze(trackId, true, 128);
  const play = (ids: number[]) =>
    buildRadio({
      userId,
      seed: { trackIds: ids.map(String) },
      limit: 3,
      fill: "none",
      random: () => 0.5,
      similarArtists: async () => ["A", "B", "C"].map((name) => ({ name, mbid: null, match: 1 })),
    });
  const fastFirst = await play([fast, slow]);
  assert.deepEqual(new Set(fastFirst), new Set([a, b, unknown]));
  assert.equal(fastFirst[0], b);
  assert.equal((await play([slow, fast]))[0], a);
});

test("a track radio mixes the seed artist with similar and same-genre artists, never blocked ones", async () => {
  const seed = addArtist("Massive Attack", 8, ["trip hop"]);
  addArtist("Portishead", 4);
  addArtist("Tricky", 4, ["Trip-Hop"]);
  addArtist("Morcheeba", 4, ["trip hop"]);
  addArtist("Metallica", 4, ["metal"]);
  addDiscoveryFeedback(userId, { action: "block_artist", artistName: "Morcheeba" });
  const [seedTrack, excludedTrack] = seed.tracks;

  const picks = await buildRadio({
    userId,
    seed: { trackIds: [String(seedTrack!.id)] },
    exclude: [String(excludedTrack!.id)],
    limit: 6,
    random: seeded(7),
    similarArtists: async () => [
      { mbid: null, name: "Portishead", match: 1 },
      { mbid: null, name: "Morcheeba", match: 0.9 },
    ],
  });

  assert.deepEqual(countByArtist(picks), { "Massive Attack": 2, Portishead: 2, Tricky: 2 });
  assert.ok(!picks.includes(seedTrack!.id));
  assert.ok(!picks.includes(excludedTrack!.id));
  const artists = picks.map(artistOf);
  assert.ok(artists.every((name, index) => name !== artists[index - 1]));
});

test("a radio follows the main genres of releases, not the broad or stray tags of their artists", async () => {
  const seed = addArtist("Daft Punk", 8, ["house", "r&b"], ["house"]);
  addArtist("Chance the Rapper", 4, ["r&b"]);
  const kendrick = addArtist("Kendrick Lamar", 2, ["house", "hip hop"], ["house"]);
  const kendrickRapAlbum = store.upsertLibraryAlbum({
    identityKey: "album:Kendrick Lamar:rap",
    artistId: kendrick.artist.id,
    title: "Kendrick Lamar Rap LP",
    metadata: { genres: ["hip hop"] },
  });
  for (let index = 0; index < 4; index += 1) {
    const track = store.upsertLibraryTrack({
      identityKey: `track:Kendrick Lamar:rap:${index}`,
      title: `Kendrick Rap ${index}`,
      artistName: "Kendrick Lamar",
    });
    store.linkLibraryAlbumTrack({
      albumId: kendrickRapAlbum.id,
      trackId: track.id,
      trackNumber: index + 1,
    });
    store.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: kendrickRapAlbum.id,
      source: "aurral",
      path: `/music/Kendrick Lamar/rap-${index}.flac`,
      format: "flac",
    });
  }
  const travis = addArtist("Travis Scott", 1, ["hip hop"], ["house"]);
  const travisRapAlbum = store.upsertLibraryAlbum({
    identityKey: "album:Travis Scott:rap",
    artistId: travis.artist.id,
    title: "Travis Scott Rap LP",
    metadata: { genres: ["hip hop"] },
  });
  for (let index = 0; index < 5; index += 1) {
    const track = store.upsertLibraryTrack({
      identityKey: `track:Travis Scott:rap:${index}`,
      title: `Travis Rap ${index}`,
      artistName: "Travis Scott",
    });
    store.linkLibraryAlbumTrack({
      albumId: travisRapAlbum.id,
      trackId: track.id,
      trackNumber: index + 1,
    });
    store.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: travisRapAlbum.id,
      source: "aurral",
      path: `/music/Travis Scott/rap-${index}.flac`,
      format: "flac",
    });
  }

  const picks = await buildRadio({
    userId,
    seed: { trackIds: [String(seed.tracks[0]!.id)] },
    limit: 4,
    random: seeded(9),
    similarArtists: async () => [],
  });

  assert.deepEqual(countByArtist(picks), { "Daft Punk": 2, "Kendrick Lamar": 2 });
  const houseTracks = kendrick.tracks.map((track) => track.id);
  const shortPool = await buildRadio({
    userId,
    seed: { trackIds: [String(seed.tracks[0]!.id)] },
    limit: 5,
    random: seeded(9),
    similarArtists: async () => [],
  });
  for (const ids of [picks, shortPool]) {
    const kendricks = ids.filter((id) => artistOf(id) === "Kendrick Lamar");
    assert.ok(kendricks.every((id) => houseTracks.includes(id)));
  }

  const artistRadio = await buildRadio({
    userId,
    seed: { artists: [{ id: String(seed.artist.id) }] },
    limit: 4,
    random: seeded(9),
    similarArtists: async () => [],
  });
  assert.deepEqual(Object.keys(countByArtist(artistRadio)).sort(), ["Daft Punk", "Kendrick Lamar"]);

  const spread = addArtist(
    "Bonobo",
    6,
    [],
    [],
    [["house"], ["downtempo"], ["jazz"], ["ambient"], ["soul"], ["breaks"]],
  );
  const spreadRadio = await buildRadio({
    userId,
    seed: { artists: [{ id: String(spread.artist.id) }] },
    limit: 8,
    random: seeded(9),
    similarArtists: async () => [],
  });
  assert.ok(
    Object.keys(countByArtist(spreadRadio)).every((name) =>
      ["Bonobo", "Daft Punk", "Kendrick Lamar"].includes(name),
    ),
  );
  const rap = Array.from({ length: 5 }, () => ["rap"]);
  for (let index = 0; index < 300; index += 1) {
    addArtist(`Rapper ${index}`, 6, [], [], [["house"], ...rap]);
  }
  addArtist(
    "Justice",
    4,
    [],
    [],
    Array.from({ length: 4 }, () => ["house"]),
  );
  const crowded = await buildRadio({
    userId,
    seed: { trackIds: [String(seed.tracks[0]!.id)] },
    limit: 8,
    random: seeded(9),
    similarArtists: async () => [],
  });
  assert.ok(crowded.some((id) => artistOf(id) === "Justice"));

  const featured = store.upsertLibraryArtist({
    identityKey: "artist:Romanthony",
    name: "Romanthony",
    metadata: { genres: ["house"] },
  });
  const featuredRadio = await buildRadio({
    userId,
    seed: { artists: [{ id: String(featured.id) }] },
    limit: 8,
    random: seeded(9),
    similarArtists: async () => [],
  });
  const fromHouse = featuredRadio.filter((id) =>
    ["Daft Punk", "Kendrick Lamar", "Justice"].includes(artistOf(id)),
  );
  assert.ok(fromHouse.length >= 2, `${fromHouse.length} of ${featuredRadio.length}`);
});

test("a radio stays among similar artists, from the music source or Discover, while enough of them can play", async () => {
  const french = ["Alpha Wann", "Josman", "Laylow", "Ärsenik"];
  const seed = addArtist("Nekfeu", 6, ["hip hop"]);
  for (const name of [...french, "Kendrick Lamar", "Common"]) addArtist(name, 3, ["hip hop"]);
  addArtist("Drake", 20);
  const linkInDiscover = (sourceArtists: string[]) =>
    dbOps.updateDiscoveryCache(
      {
        recommendations: ["Damso", "Booba"].map((name) => ({ name, sourceArtists })),
      },
      `user:${userId}`,
    );
  const artists = async (
    limit = 12,
    similarArtists = withDiscoverLinks(userId, async () =>
      french.slice(0, 2).map((name) => ({ mbid: null, name, match: 1 })),
    ),
  ) =>
    Object.keys(
      countByArtist(
        await buildRadio({
          userId,
          seed: { artists: [{ id: String(seed.artist.id) }] },
          limit,
          random: seeded(4),
          similarArtists,
        }),
      ),
    ).sort();
  const playsGenre = (names: string[]) =>
    names.some((name) => ["Kendrick Lamar", "Common"].includes(name));

  linkInDiscover(["Nekfeu", ...french]);
  assert.ok(playsGenre(await artists(12, async () => [])));
  linkInDiscover(["Nekfeu", "Laylow", "Ärsenik"]);
  assert.deepEqual(await artists(), ["Nekfeu", ...french].sort());
  assert.ok(playsGenre(await artists(40)));
  addDiscoveryFeedback(userId, { action: "block_artist", artistName: "Josman" });
  assert.ok(playsGenre(await artists()));
});

test("a station takes at most a few tracks from one album and plays an artist's albums in turn", async () => {
  const seed = addArtist("Daft Punk", 8);
  const homework = store.upsertLibraryAlbum({
    identityKey: "album:Homework",
    artistId: seed.artist.id,
    title: "Homework",
  });
  for (const index of [0, 1]) {
    const track = store.upsertLibraryTrack({
      identityKey: `track:Homework:${index}`,
      title: `Homework ${index}`,
      artistName: "Daft Punk",
    });
    store.linkLibraryAlbumTrack({
      albumId: homework.id,
      trackId: track.id,
      trackNumber: index + 1,
    });
    store.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: homework.id,
      source: "aurral",
      path: `/music/Homework/${index}.flac`,
    });
  }
  const similar = ["Justice", "Modjo", "Cassius", "Stardust", "Kavinsky"];
  for (const name of similar) addArtist(name, 3);
  const albumOf = (trackId: number) =>
    db
      .prepare<[number], { title: string }>(
        `SELECT album.title FROM library_album_tracks AS link
         JOIN library_albums AS album ON album.id = link.album_id WHERE link.track_id = ?`,
      )
      .get(trackId)!.title;

  for (let run = 1; run <= 10; run += 1) {
    const trackIds = await buildRadio({
      userId,
      seed: { artists: [{ id: String(seed.artist.id) }] },
      limit: 12,
      random: seeded(run),
      similarArtists: async () => similar.map((name) => ({ mbid: null, name, match: 1 })),
    });
    const albums = trackIds.map(albumOf);
    for (const album of new Set(albums)) {
      assert.ok(albums.filter((each) => each === album).length <= 2, `run ${run}: ${album}`);
    }
    const seedAlbums = trackIds.filter((id) => artistOf(id) === "Daft Punk").map(albumOf);
    const most = Math.max(
      ...[...new Set(seedAlbums)].map(
        (album) => seedAlbums.filter((each) => each === album).length,
      ),
    );
    const repeats = seedAlbums.filter((album, index) => album === seedAlbums[index + 1]).length;
    assert.equal(
      repeats,
      Math.max(0, 2 * most - seedAlbums.length - 1),
      `run ${run}: ${seedAlbums.join(", ")}`,
    );
  }
});

test("a blocked similar artist with a big catalog doesn't leave the station empty", async () => {
  const seed = addArtist("Massive Attack", 1);
  addArtist("Morcheeba", 20);
  addArtist("Tricky", 3);
  addDiscoveryFeedback(userId, { action: "block_artist", artistName: "Morcheeba" });

  const picks = await buildRadio({
    userId,
    seed: { trackIds: [String(seed.tracks[0]!.id)] },
    limit: 4,
    random: seeded(5),
    similarArtists: async () => [{ mbid: null, name: "Morcheeba", match: 1 }],
  });

  assert.deepEqual(countByArtist(picks), { Tricky: 3 });
});

test("an artist radio still plays when similar artists can't be reached", async () => {
  addArtist("Massive Attack", 8, [], ["trip hop"]);
  addArtist("Portishead", 4);
  addArtist("Tricky", 4, ["trip hop"]);

  const picks = await buildRadio({
    userId,
    seed: { artists: [{ name: "massive attack" }] },
    limit: 6,
    random: seeded(3),
    similarArtists: () => Promise.reject(new Error("offline")),
  });

  assert.equal(picks.length, 6);
  assert.deepEqual(Object.keys(countByArtist(picks)).sort(), ["Massive Attack", "Tricky"]);
});

test("a radio for an artist outside the library plays its similar artists from the library, not a namesake", async () => {
  const beth = "00000000-0000-4000-8000-0000000000b1";
  addArtist("Portishead", 3);
  addArtist("Tricky", 3);
  addArtist("Beth Gibbons", 3, [], [], [], "00000000-0000-4000-8000-0000000000b2");

  const askedFor: (string | null | undefined)[] = [];
  const picks = await buildRadio({
    userId,
    seed: { artists: [{ name: "Beth Gibbons", mbid: beth }] },
    limit: 4,
    random: seeded(11),
    similarArtists: async (artist) => {
      askedFor.push(artist.mbid);
      return artist.mbid === beth ? [{ mbid: null, name: "Portishead", match: 1 }] : [];
    },
  });

  assert.deepEqual(askedFor, [beth]);
  assert.equal(countByArtist(picks).Portishead, 2);
});

test("Subsonic similar songs follow the song id and leave out the song itself", async () => {
  const seed = addArtist("Massive Attack", 3, ["trip hop"]);
  addArtist("Tricky", 3, ["trip hop"]);
  const user = { id: userId, username: "listener", role: "user" as const, permissions: {} };
  const seedId = store.subsonicId("song", seed.tracks[0]!.identity_key);

  const songs = await getSimilarSongs(seedId, { count: "10" }, user);

  assert.equal(songs?.length, 5);
  assert.ok(songs?.every((song) => song.id !== seedId));
  assert.deepEqual(await getSimilarSongs(seedId, { artistOnly: true }, user), []);
  assert.deepEqual(await getSimilarSongs("song:missing", {}, user), []);
});

test("selectTracks counts reserved seed tracks once against seedCap and clamps seedFloor to limit", () => {
  const candidates = [
    ...Array.from({ length: 6 }, (_, index) => ({
      trackId: index + 1,
      artistId: 1,
      albumId: index + 1,
    })),
    ...Array.from({ length: 6 }, (_, index) => ({
      trackId: 100 + index,
      artistId: 2,
      albumId: 100 + index,
    })),
  ];

  const picks = selectTracks({
    candidates,
    weightOf: (candidate) => (candidate.artistId === 1 ? 1000 : 1),
    limit: 8,
    random: seeded(7),
    artistCap: 6,
    albumCap: 6,
    seedArtistIds: new Set([1]),
    seedFloor: 3,
    seedCap: 5,
  });

  assert.equal(picks.length, 8);
  assert.equal(picks.filter((pick) => pick.artistId === 1).length, 5);

  const clamped = selectTracks({
    candidates,
    weightOf: () => 1,
    limit: 2,
    random: seeded(7),
    artistCap: 6,
    albumCap: 6,
    seedArtistIds: new Set([1]),
    seedFloor: 5,
    seedCap: 5,
  });

  assert.equal(clamped.length, 2);
});

test("song radio can find a close sound outside a full station without bypassing blocks or exclusions", async () => {
  const seed = addArtist("Seed", 1).tracks[0]!;
  const peers = ["A", "B", "C", "D"];
  for (const name of peers)
    for (const track of addArtist(name, 4).tracks) analyze(track.id, false, 95);
  const song = (name: string) => addArtist(name, 1).tracks[0]!.id;
  const match = song("Match");
  const blocked = song("Blocked");
  const excluded = song("Excluded");
  const far = song("Far");
  for (const id of [seed.id, match, blocked, excluded]) analyze(id, true);
  analyze(far, false, 95);
  addDiscoveryFeedback(userId, { action: "block_artist", artistName: "Blocked" });
  const picks = await buildRadio({
    userId,
    seed: { trackIds: [String(seed.id)] },
    exclude: [String(excluded)],
    limit: 8,
    random: () => 0.5,
    similarArtists: async () => peers.map((name) => ({ name, mbid: null, match: 1 })),
  });
  assert.ok(picks.includes(match));
  assert.ok(!picks.some((id) => [blocked, excluded, far].includes(id)));
});

test("radio favors a fitting old favorite only from the listener's taste history", async () => {
  const seed = addArtist("Seed", 1).tracks[0]!.id;
  const [current, favorite] = addArtist("Similar", 2).tracks;
  for (const id of [seed, current!.id, favorite!.id]) analyze(id, true);
  const now = Date.now();
  const pick = () =>
    buildRadio({
      userId,
      now,
      seed: { trackIds: [String(seed)] },
      limit: 1,
      random: () => 0.5,
      similarArtists: async () => [{ name: "Similar", mbid: null, match: 1 }],
    });
  const play = db.prepare(`INSERT INTO play_events
    (user_id,track_id,title,artist,played_at,source,created_at,include_in_taste)
    VALUES (?,?,?,'Similar',?,'test',0,?)`);
  const listen = (track: { id: number; title: string }, daysAgo: number, inTaste = 1) =>
    play.run(userId, String(track.id), track.title, now - daysAgo * 86400000, inTaste);
  for (let i = 0; i < 3; i++) {
    listen(current!, 5 + i);
    listen(favorite!, 50 + i, 0);
  }
  assert.deepEqual(await pick(), [current!.id]);
  db.exec("UPDATE play_events SET include_in_taste=1");
  assert.deepEqual(await pick(), [favorite!.id]);
  listen(current!, 2);
  listen(favorite!, 2);
  assert.deepEqual(await pick(), [current!.id]);
});

test("radio leans to songs the listener plays and each artist's popular ones, but still digs deeper", async () => {
  const mbid = "056e4f3e-d505-4dad-8ec1-d04f521cbb56";
  const seed = addArtist("Seed", 1);
  const played = addArtist("Played", 10).tracks;
  const known = addArtist("Known", 10, [], [], [], mbid).tracks;
  const now = Date.now();
  const play = db.prepare(`INSERT INTO play_events
    (user_id, track_id, title, artist, played_at, source, created_at)
    VALUES (?, 'elsewhere', ?, 'played', ?, 'test', 0)`);
  for (let i = 0; i < 12; i++) play.run(userId, "PLAYED 7", now - (i + 3) * 86400000);
  await dbOps.setMetadataResponseAsync(`${getMetadataBaseUrl()}/v1/artist/${mbid}:{}`, {
    value: {
      id: mbid,
      name: "Known",
      topTracks: [
        "Known 4 (Remastered)",
        "Known 8",
        ...Array.from({ length: 14 }, (_, index) => `Not in the Library ${index}`),
      ].map((title) => ({ recordingId: title, title })),
    },
    freshUntil: now + 86400000,
    staleUntil: now + 86400000,
  });
  const random = seeded(11);
  const heard = new Map<number, number>();
  const stations = 400;
  for (let i = 0; i < stations; i++) {
    const station = await buildRadio({
      userId,
      now,
      seed: { artists: [{ id: String(seed.artist.id) }] },
      limit: 3,
      random,
      similarArtists: async () =>
        ["Played", "Known"].map((name) => ({ name, mbid: null, match: 1 })),
    });
    for (const id of station) heard.set(id, (heard.get(id) ?? 0) + 1);
  }
  const share = (track: { id: number }) => (heard.get(track.id) ?? 0) / stations;
  const others = (tracks: { id: number }[], leads: number[]) =>
    tracks.filter((_, index) => !leads.includes(index)).map(share);
  assert.ok(share(played[7]!) > 2 * Math.max(...others(played, [7])));
  assert.ok(share(known[4]!) > Math.max(...others(known, [4])));
  assert.ok(share(known[8]!) > Math.max(...others(known, [4, 8])));
  assert.ok(Math.min(...others(played, [7]), ...others(known, [4, 8])) > 0);
  const total = (tracks: { id: number }[]) => tracks.map(share).reduce((sum, value) => sum + value);
  assert.ok(total(played) > total(known), "an artist they play comes up more");
});

test("a song bridge moves toward the destination and can replace its middle without using blocked artists", async () => {
  const { songBridge, canBridge, bridgeSongs } =
    await import("../../backend/services/songBridge.ts");
  const add = (name: string, bpm: number) => {
    const id = addArtist(name, 1).tracks[0]!.id;
    analyze(id, true, bpm);
    return id;
  };
  const first = add("Start", 90);
  const last = add("End", 130);
  assert.equal(canBridge(), false);
  add("Blocked", 99);
  addDiscoveryFeedback(userId, { action: "block_artist", artistName: "Blocked" });
  const middle = [100, 110, 120].map((bpm) => add(String(bpm), bpm));
  assert.equal(canBridge(), true);
  assert.deepEqual(bridgeSongs(userId, "Blocked"), []);
  assert.equal(bridgeSongs(userId, "").length, 5);
  db.prepare("UPDATE library_tracks SET title = 'Holocene' WHERE id = ?").run(first);
  assert.equal(bridgeSongs(userId, "Start Holocene").length, 1);
  assert.equal(bridgeSongs(userId, "Holocene Start").length, 1);

  const now = Date.now();
  const play = db.prepare(`INSERT INTO play_events
    (user_id,track_id,title,artist,played_at,source,created_at,include_in_taste)
    VALUES (?,?,'Track 1','Recent',?,'test',0,1)`);
  play.run(userId, String(middle[1]!), now - 2000);
  play.run(userId, String(last), now - 1000);
  assert.deepEqual(
    bridgeSongs(userId, "")
      .slice(0, 2)
      .map((track) => track.libraryTrackId),
    [last, middle[1]!],
  );

  const route = (from: number, to: number, avoid: number[] = [], length?: number) =>
    songBridge(userId, { from, to, avoid, length }).map((track) => track.libraryTrackId);
  assert.deepEqual(route(first, last), [first, ...middle, last]);
  assert.deepEqual(route(last, first), [last, ...middle.toReversed(), first]);
  assert.deepEqual(route(first, last, [], 8), []);
  const alternate = [102, 112, 122].map((bpm) => add(String(bpm), bpm));
  assert.deepEqual(route(first, last, middle), [first, ...alternate, last]);
  const longer = route(first, last, [], 8);
  assert.equal(longer.length, 8);
  assert.equal(longer[0], first);
  assert.equal(longer.at(-1), last);
  assert.equal(new Set(longer).size, 8);
  db.prepare("UPDATE library_media_files SET available=0 WHERE track_id=?").run(last);
  assert.deepEqual(route(first, last), []);
});

test("song bridge scores the final transition into the destination", async () => {
  const { songBridge } = await import("../../backend/services/songBridge.ts");
  const add = (name: string, bpm: number) => {
    const id = addArtist(name, 1).tracks[0]!.id;
    analyze(id, true, bpm);
    return id;
  };
  const first = add("Start", 100);
  const last = add("End", 120);
  add("Mid1", 100);
  add("Mid2", 100);
  const pulledBack = add("PulledBack", 110);
  const smoothToEnd = add("SmoothToEnd", 118.5);
  const tracks = songBridge(userId, { from: first, to: last, avoid: [], length: 5 }).map(
    (track) => track.libraryTrackId,
  );
  assert.equal(tracks.length, 5);
  assert.equal(tracks[3], smoothToEnd);
  assert.notEqual(tracks[3], pulledBack);
});

test("playlist and flow radio play Library songs that aren't in them, for people who can open them", async () => {
  const { tracks } = addArtist("Slowdive", 8);
  const outside = tracks.slice(5).map(({ id }) => id);
  const permissions = { accessPlaylists: true, accessFlows: true };
  const listener = testUser(1, { permissions });
  seedPlaylistOwner(db, listener.id);
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Shoegaze",
    ownerUserId: listener.id,
    tracks: [
      ...tracks.slice(0, 5).map(({ id, title }) => ({
        artistName: "Slowdive",
        trackName: title,
        libraryTrackId: id,
      })),
      { artistName: "Ride", trackName: "Not downloaded" },
    ],
  });
  const flow = flowPlaylistConfig.createFlow({ name: "Flow", size: 5, ownerUserId: listener.id });
  for (const [index, { title }] of tracks.slice(0, 5).entries()) {
    const job = downloadTracker.addJob({ artistName: "Slowdive", trackName: title }, flow.id);
    downloadTracker.setDone(String(job), `/music/Slowdive/${index}.flac`);
  }
  const radio = (playlistId: string, user = listener) =>
    signedInAs(user)
      .route("/", api)
      .request("/library/radio", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ playlistId, exclude: [String(outside[0])] }),
      });

  for (const { id } of [playlist, flow]) {
    const { tracks: queue } = (await (await radio(id)).json()) as {
      tracks: { libraryTrackId: number }[];
    };
    assert.deepEqual(queue.map((track) => track.libraryTrackId).sort(), outside.slice(1));
  }
  assert.equal((await radio(playlist.id, testUser(2, { permissions }))).status, 404);
  assert.equal((await radio("missing")).status, 404);
});

test("every fifth radio song is new, more fill a small Library, and nothing blocked or owned comes back", async () => {
  const metadata = await import("../../backend/services/providers/metadataProvider.ts");
  const { getDownloadClient } =
    await import("../../backend/services/download/downloadClientSettings.ts");
  const ytdlp = vi.spyOn(getDownloadClient("ytdlp"), "canStream").mockReturnValue(true);
  const uuid = (kind: number, n: number) =>
    `${String(kind).padStart(8, "0")}-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const { tracks } = addArtist("Slowdive", 3, ["shoegaze"]);
  const seed = String(tracks[0]!.id);
  db.prepare("UPDATE library_tracks SET mbid = ? WHERE id = ?").run(uuid(1, 0), seed);
  addDiscoveryFeedback(userId, { action: "block_artist", artistName: "Artist 1" });
  const song = (n: number, artistName = `Artist ${n}`, title = `Song ${n}`) => ({
    recordingId: uuid(2, n),
    title,
    artistId: uuid(3, n),
    artistName,
    albumId: uuid(4, n),
    albumTitle: "Album",
    durationMs: 200_000,
    genres: [],
    cover: null,
  });
  const related = vi
    .spyOn(metadata, "getRelatedTracks")
    .mockResolvedValue([
      song(0, "Slowdive", tracks[1]!.title),
      ...Array.from({ length: 30 }, (_, n) => song(n + 1)),
      { ...song(40, "Artist 3", "Another"), artistId: uuid(3, 3) },
    ]);
  const play = async (body: object, user = testUser(userId)) => {
    const response = await signedInAs(user)
      .route("/", api)
      .request("/library/radio", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ trackIds: [seed], ...body }),
      });
    return (await response.json()) as {
      tracks: { libraryTrackId: number }[];
      newSongs: { artist: string; trackMbid: string; streamPath: string }[];
    };
  };

  const small = await play({ limit: 10, newSongs: true, heard: [uuid(2, 2)] });
  assert.equal(small.tracks.length, 2);
  assert.equal(small.newSongs.length, 8);
  const artists = small.newSongs.map(({ artist }) => artist);
  assert.equal(new Set(artists).size, 8);
  // Every song the station may offer, so a wrong one can't hide behind the draw.
  const all = await play({ limit: 60, newSongs: true, heard: [uuid(2, 2)] });
  assert.equal(all.newSongs.length, 28);
  artists.push(...all.newSongs.map(({ artist }) => artist));
  for (const name of ["Slowdive", "Artist 1", "Artist 2"]) assert.ok(!artists.includes(name));
  assert.match(small.newSongs[0]!.streamPath, /^\/previews\?artistName=Artist.*trackMbid=/);

  // Songs that barely fit still keep a station going when no new song can play.
  addArtist("Polka Trio", 6, ["polka"]);
  const unrelated = await play({
    limit: 10,
    newSongs: true,
    exclude: tracks.map(({ id }) => String(id)),
  });
  assert.deepEqual([unrelated.tracks.length, unrelated.newSongs.length], [2, 8]);

  // A playlist or flow has its missing songs and temporary files already.
  const owner = testUser(userId, { permissions: { accessPlaylists: true, accessFlows: true } });
  const saved = { artistName: "Slowdive", trackName: tracks[0]!.title };
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Shoegaze",
    ownerUserId: userId,
    tracks: [
      { ...saved, libraryTrackId: tracks[0]!.id },
      { artistName: "Artist 5", trackName: "Song 5" },
    ],
  });
  const flow = flowPlaylistConfig.createFlow({ name: "Flow", size: 5, ownerUserId: userId });
  for (const [track, file] of [
    [saved, "/music/Slowdive/0.flac"],
    [{ artistName: "Someone", trackName: "Else", trackMbid: uuid(2, 6) }, "/flow/6.flac"],
  ] as const) {
    downloadTracker.setDone(String(downloadTracker.addJob(track, flow.id)), file);
  }
  for (const [playlistId, missing] of [
    [playlist.id, "Artist 5"],
    [flow.id, "Artist 6"],
  ] as const) {
    const { newSongs } = await play({ playlistId, limit: 60, newSongs: true }, owner);
    const offered = newSongs.map(({ artist }) => artist);
    assert.ok(offered.includes("Artist 7"));
    assert.ok(!offered.includes(missing), missing);
  }

  for (let n = 0; n < 8; n++) addArtist(`Band ${n}`, 6, ["shoegaze"]);
  const full = await play({ newSongs: true });
  assert.deepEqual([full.tracks.length, full.newSongs.length], [20, 5]);

  related.mockRejectedValue(new Error("offline"));
  const offline = await play({ newSongs: true });
  assert.deepEqual([offline.tracks.length, offline.newSongs.length], [25, 0]);

  related.mockClear();
  assert.deepEqual((await play({})).newSongs, []);
  ytdlp.mockReturnValue(false);
  assert.deepEqual((await play({ newSongs: true })).newSongs, []);
  assert.equal(related.mock.calls.length, 0);
});

test("large-library fallback samples playable tracks and skips blocked artists", async () => {
  const seed = addArtist("Seed", 1);
  const outside = addArtist("Outside", 600);
  addArtist("Blocked", 20);
  addDiscoveryFeedback(userId, { action: "block_artist", artistName: "Blocked" });
  const unavailable = outside.tracks[0]!.id;
  db.prepare("UPDATE library_media_files SET available = 0 WHERE track_id = ?").run(unavailable);
  const draws = vi.spyOn(Math, "random").mockImplementation(seeded(51));
  try {
    const picks = await buildRadio({
      userId,
      seed: { trackIds: [String(seed.tracks[0]!.id)] },
      limit: 4,
      random: seeded(9),
      similarArtists: async () => [],
      fill: "fallback",
    });
    assert.deepEqual(countByArtist(picks), { Outside: 4 });
    assert.equal(new Set(picks).size, 4);
    assert.ok(!picks.includes(unavailable));
    assert.equal(draws.mock.calls.length, 48);
  } finally {
    draws.mockRestore();
  }
});
