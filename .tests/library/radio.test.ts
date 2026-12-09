import assert from "node:assert/strict";
import { beforeEach, test } from "vite-plus/test";
import { resetDatabase, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";

const [
  ,
  { db },
  store,
  { addDiscoveryFeedback },
  { buildRadio, selectTracks, withDiscoverLinks },
  { getSimilarSongs },
  { dbOps },
] = await setupIsolatedBackend(
  "library-radio",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/discovery/feedback.ts"),
  () => import("../../backend/services/radio.ts"),
  () => import("../../backend/services/subsonicLibraryService.ts"),
  () => import("../../backend/db/helpers/index.ts"),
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

test("a radio follows the main genres of tracks, not the broad or stray tags of their artists", async () => {
  const house = Array.from({ length: 8 }, () => ["house"]);
  const seed = addArtist("Daft Punk", 8, ["house", "r&b"], ["house"], house);
  addArtist("Chance the Rapper", 4, ["r&b"]);
  const kendrick = addArtist(
    "Kendrick Lamar",
    6,
    ["house", "hip hop"],
    ["hip hop"],
    [["house"], ["house"], ["rap"], ["rap"], ["rap"], ["rap"]],
  );
  addArtist(
    "Travis Scott",
    6,
    ["rap"],
    ["rap"],
    [["house"], ...Array.from({ length: 5 }, () => ["rap"])],
  );

  const picks = await buildRadio({
    userId,
    seed: { trackIds: [String(seed.tracks[0]!.id)] },
    limit: 4,
    random: seeded(9),
    similarArtists: async () => [],
  });

  assert.deepEqual(countByArtist(picks), { "Daft Punk": 2, "Kendrick Lamar": 2 });
  const houseTracks = kendrick.tracks.slice(0, 2).map((track) => track.id);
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
