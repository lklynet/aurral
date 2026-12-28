import "../helpers/unpacedMetadata.ts";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { beforeEach, test, vi } from "vite-plus/test";
import { resetDatabase, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { testUser } from "../helpers/userFixtures.ts";

const [
  ,
  { db },
  store,
  { getUserMixes, getUserMix, clearUserMixes },
  browse,
  covers,
  operations,
  { requireImportList },
  { dbOps },
  { getMetadataBaseUrl },
  { addDiscoveryFeedback },
  { saveCatalogFavorites, removeCatalogFavorite },
  { flowPlaylistConfig },
] = await setupIsolatedBackend(
  "discovery-mixes",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/discovery/mixes.ts"),
  () => import("../../backend/services/discovery/browsePlaylists.ts"),
  () => import("../../backend/services/discovery/browseCovers.ts"),
  () => import("../../backend/services/playlists/playlistOperationQueue.ts"),
  () => import("../../backend/services/importLists/importPlaylist.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/providers/metadataProvider.ts"),
  () => import("../../backend/services/discovery/feedback.ts"),
  () => import("../../backend/services/catalogFavorites.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
);

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 5, 12);

function addArtist(
  name: string,
  trackCount: number,
  genres: string[] = [],
  mbid: string | null = null,
  releaseDate: string | null = null,
) {
  const artist = store.upsertLibraryArtist({
    identityKey: `artist:${name}`,
    mbid,
    name,
    metadata: genres.length ? { genres } : null,
  });
  const album = store.upsertLibraryAlbum({
    identityKey: `album:${name}`,
    artistId: artist.id,
    title: `${name} LP`,
    releaseDate,
  });
  const tracks = Array.from({ length: trackCount }, (_, index) => {
    const track = store.upsertLibraryTrack({
      identityKey: `track:${name}:${index}`,
      title: `${name} ${index}`,
      artistName: name,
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

const insertPlay = db.prepare<[number, string, string, string, number]>(`
  INSERT INTO play_events (user_id, track_id, title, artist, played_at, source, created_at)
  VALUES (?, ?, ?, ?, ?, 'test', 0)
`);

function play(trackId: string, title: string, artist: string, times: number, daysAgo: number) {
  for (let index = 0; index < times; index += 1) {
    insertPlay.run(userId, trackId, title, artist, NOW - daysAgo * DAY - index * 1000);
  }
}

const artistOf = (trackId: number) =>
  db
    .prepare<[number], { name: string }>(
      "SELECT artist_name AS name FROM library_tracks WHERE id = ?",
    )
    .get(trackId)!.name;

const mbidOf = (name: string) => `mbid-${name.toLowerCase().replace(/[^a-z]/g, "")}`;
const cacheArtist = (name: string, similar: string[], topTracks: string[] = []) =>
  dbOps.setMetadataResponseAsync(`${getMetadataBaseUrl()}/v1/artist/${mbidOf(name)}:{}`, {
    value: {
      id: mbidOf(name),
      name,
      similar: similar.map((other) => ({ id: mbidOf(other), name: other, score: 1 })),
      topTracks: topTracks.map((title) => ({ recordingId: `recording-${title}`, title })),
    },
    freshUntil: Date.now() + DAY,
    staleUntil: Date.now() + 2 * DAY,
  });

let userId = 0;

beforeEach(() => {
  resetDatabase(db);
  clearUserMixes();
  userId = db
    .prepare<[], { id: number }>(
      "INSERT INTO users (username, password_hash) VALUES ('listener', 'x') RETURNING id",
    )
    .get()!.id;
  dbOps.invalidateDiscoveryCache(`user:${userId}`);
});

test("listening mixes rank Library tracks by when and how often they were played", async () => {
  const boards = addArtist("Boards", 12, ["idm"]);
  const caribou = addArtist("Caribou", 12, ["idm"]);
  const daft = addArtist("Daft", 12, ["idm"]);
  addArtist("Aphex", 6, ["idm"]);
  addArtist("Autechre", 6, ["idm"]);
  db.prepare("UPDATE library_tracks SET title = 'ÉCHO' WHERE id = ?").run(boards.tracks[2]!.id);
  boards.tracks.forEach((track, index) => {
    const id =
      index % 3 === 0
        ? String(track.id)
        : index % 3 === 1
          ? `song:${encodeURIComponent(`track:Boards:${index}`)}`
          : `plex:${index}`;
    play(id, index === 2 ? "Écho" : track.title.toUpperCase(), "Boards", 14 - index, 3);
  });
  caribou.tracks.forEach((track, index) =>
    play(index === 0 ? "999999" : String(track.id), track.title, "Caribou", 3, 120),
  );
  daft.tracks.forEach((track) => play(String(track.id), track.title, "Daft", 4, 400));
  play("history:gone", "Not In Library", "Boards", 20, 2);

  const historyIds = ["on-repeat", "rewind", "rediscover"];
  const details = await Promise.all(historyIds.map((id) => getUserMix(userId, id, NOW)));
  const mixes = await getUserMixes(userId, NOW);
  const byId = new Map(mixes.map((mix) => [mix.id, mix]));
  assert.deepEqual(
    details,
    historyIds.map((id) => byId.get(id)),
  );

  assert.deepEqual(
    byId.get("on-repeat")?.trackIds,
    boards.tracks.map((track) => track.id).slice(0, 12),
  );
  assert.ok(byId.get("rewind")?.trackIds.every((id) => artistOf(id) === "Caribou"));
  assert.equal(byId.get("rewind")?.trackIds.length, 12);
  assert.ok(byId.get("rediscover")?.trackIds.every((id) => artistOf(id) === "Daft"));
  assert.deepEqual(
    mixes.filter((mix) => mix.id.startsWith("radio-")).map((mix) => mix.name),
    ["Boards Radio"],
  );

  vi.spyOn(Date, "now").mockReturnValue(NOW);
  const radio = mixes.find((mix) => mix.id.startsWith("radio-"))!;
  const cover = await browse.getBrowseCover(testUser(userId), "mix", radio.id);
  assert.ok(cover);
  assert.partialDeepStrictEqual(cover, {
    title: "Boards Radio",
    layout: "radio",
    artist: { artistName: "Boards", artistMbid: null },
  });
  const artistMatch = await import("../../backend/services/artistMatch.ts");
  vi.spyOn(artistMatch, "guessArtistMbid").mockResolvedValue(null);
  const [drawn, reused] = await Promise.all([
    covers.browseCoverFile(cover),
    covers.browseCoverFile(cover),
  ]);
  assert.equal(drawn, reused);
  assert.ok((await fs.stat(drawn)).size > 0);

  const enqueue = vi.spyOn(operations.playlistOperationQueue, "enqueuePayload");
  const original = await browse.getBrowseCover(testUser(userId), "mix", "on-repeat");
  assert.ok(original);
  assert.equal(original.layout, "mix");
  const originalFile = await covers.browseCoverFile(original);
  const added = await browse.saveBrowsePlaylist(testUser(userId), "mix", "on-repeat");
  assert.partialDeepStrictEqual(enqueue.mock.calls[0]?.[0], {
    importSource: {
      provider: "aurral-mix",
      externalId: "on-repeat",
      syncEnabled: true,
      keepRemovedTracks: true,
    },
  });
  const { processPlaylistOperation } =
    await import("../../backend/services/playlists/playlistOperations.ts");
  const { playlistManager } = await import("../../backend/services/playlists/playlistManager.ts");
  await processPlaylistOperation(enqueue.mock.calls[0]![0]);
  const file = await playlistManager.resolveArtworkFile(added.playlistId);
  assert.ok(file);
  assert.ok((await fs.readFile(file.safePath)).equals(await fs.readFile(originalFile)));
  const saved = enqueue.mock.calls[0]?.[0]?.tracks;
  assert.ok(Array.isArray(saved));
  assert.deepEqual(
    saved
      .slice(0, 2)
      .map((track) => (track && typeof track === "object" && "path" in track ? track.path : null)),
    ["/music/Boards/0.flac", "/music/Boards/1.flac"],
  );

  caribou.tracks.forEach((track) => play(String(track.id), track.title, "Caribou", 30, 1));
  clearUserMixes();
  const synced = await requireImportList("aurral-mix").fetch({ userId, externalId: "on-repeat" });
  assert.equal(synced.tracks[0]?.artistName, "Caribou");
  flowPlaylistConfig.updateStaticPlaylist(added.playlistId, { tracks: synced.tracks });
  await playlistManager.syncPlaylists();
  assert.ok((await fs.readFile(file.safePath)).equals(await fs.readFile(originalFile)));

  flowPlaylistConfig.updateStaticPlaylist(added.playlistId, { name: "Repeat Later" });
  await playlistManager.syncPlaylists();
  const renamed = await playlistManager.resolveArtworkFile(added.playlistId);
  assert.ok(renamed);
  const expected = await covers.browseCoverFile({ ...original, title: "Repeat Later" });
  assert.ok((await fs.readFile(renamed.safePath)).equals(await fs.readFile(expected)));
});

test("Best of leads with Popular songs whatever was played, and ranks by plays without a Popular list", async () => {
  const boards = addArtist("Boards", 12, [], mbidOf("Boards"));
  const caribou = addArtist("Caribou", 12);
  const retitle = db.prepare("UPDATE library_tracks SET title = ? WHERE id = ?");
  const [, live, accented, remaster, duplicate] = boards.tracks.slice(6);
  const retitled = new Map([
    [live!.id, "Don't Stop (Live)"],
    [accented!.id, "ÉTOILE (feat. Caribou)"],
    [remaster!.id, "Don't Stop - 2011 Remaster"],
    [duplicate!.id, "Don't Stop"],
  ]);
  for (const [id, title] of retitled) retitle.run(title, id);
  for (const { tracks } of [boards, caribou]) {
    tracks.forEach((track, index) =>
      play(
        String(track.id),
        retitled.get(track.id) ?? track.title,
        track.artist_name!,
        14 - index,
        3,
      ),
    );
  }
  await cacheArtist("Boards", [], ["Étoile", "Not In Library", "Don’t Stop", "Boards 5"]);

  const bestOf = async ({ artist }: typeof boards) => {
    const mixes = await getUserMixes(userId, NOW);
    return mixes.find((mix) => mix.id === `artist-${artist.id}`)!.trackIds;
  };
  const popular = await bestOf(boards);

  assert.equal(popular[0], accented!.id);
  assert.ok([remaster!.id, duplicate!.id].includes(popular[1]!));
  assert.equal(popular[2], boards.tracks[5]!.id);
  assert.equal(new Set(popular).size, 12);
  assert.ok(popular.indexOf(live!.id) > 2);
  assert.notDeepEqual(
    popular.slice(3),
    popular.slice(3).sort((left, right) => left - right),
  );
  assert.deepEqual(
    await bestOf(caribou),
    caribou.tracks.map((track) => track.id),
  );
});

test("Right Now needs a habit on separate local days and changes with the listener's clock", async () => {
  const artists = ["Miles", "Bill", "Ella", "John", "Art", "Louis"];
  const requested: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    requested.push(String(url));
    return Response.json({}, { status: 404 });
  });
  const collection = artists.map((name, i) =>
    addArtist(name, 4, ["Jazz"], `abc00000-0000-4000-8000-00000000000${i}`),
  );
  for (const { artist, tracks } of collection)
    play(String(tracks[0]!.id), tracks[0]!.title, artist.name, 3, 1);
  const current = async (zone: string) =>
    (await getUserMixes(userId, NOW, zone)).find((mix) => mix.id.startsWith("time-"));
  assert.equal(await current("America/New_York"), undefined);
  for (const [i, { artist, tracks }] of collection.entries())
    play(String(tracks[1]!.id), tracks[1]!.title, artist.name, 1, i + 2);
  clearUserMixes();
  const morning = await current("America/New_York");
  assert.equal(morning?.id, "time-morning-jazz");
  assert.deepEqual(new Set(morning.trackIds.map(artistOf)), new Set(artists));
  assert.equal((await current("Asia/Tokyo"))?.id, "time-evening-jazz");
  assert.equal(
    (await getUserMixes(userId, NOW + 6 * 3600000, "Asia/Tokyo")).some((mix) =>
      mix.id.startsWith("time-"),
    ),
    false,
  );
  assert.deepEqual(requested, []);
});

test("a repeated weekday habit takes priority over the general morning mix", async () => {
  for (const [i, name] of ["Miles", "Bill", "Ella", "John", "Art", "Louis"].entries()) {
    const { tracks } = addArtist(name, 4, ["Jazz"]);
    play(String(tracks[0]!.id), tracks[0]!.title, name, 1, (i + 1) * 7);
  }
  const mixes = await getUserMixes(userId, NOW, "America/New_York");
  assert.equal(mixes[0]?.name, "Thursday Morning Jazz");
});

test("mixes follow UTC when the server's TZ is blank", async (t) => {
  vi.stubEnv("TZ", "");
  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  for (const [i, name] of ["Miles", "Bill", "Ella", "John", "Art", "Louis"].entries()) {
    const { tracks } = addArtist(name, 4, ["Jazz"]);
    play(String(tracks[0]!.id), tracks[0]!.title, name, 1, (i + 1) * 7);
  }
  const mixes = await getUserMixes(userId, NOW);
  assert.match(mixes[0]?.name ?? "", /^Thursday .+ Jazz$/);
  clearUserMixes();
  assert.deepEqual(mixes, await getUserMixes(userId, NOW, "UTC"));
});

test("a personal era mix needs a pattern of listening and stays inside the genre and dates", async () => {
  const artists = ["Coltrane", "Miles Davis", "Thelonious Monk", "Bill Evans", "Mingus", "Brubeck"];
  const jazz = artists.map((name) => addArtist(name, 4, ["Jazz"], null, "1964"));
  addArtist("Soul", 10, ["Soul"], null, "1964");
  addArtist("Later", 10, ["Jazz"], null, "1970");
  addArtist("Blocked", 10, ["Jazz"], null, "1969");
  addDiscoveryFeedback(userId, { action: "block_artist", artistName: "Blocked" });
  const mbid = "d767b4d4-1189-47b5-8c25-7fa858f351a1";
  addArtist("Alias", 4, ["Jazz"], mbid, "1964");
  addDiscoveryFeedback(userId, { action: "block_artist", artistId: mbid });
  const first = jazz[0]!.tracks[0]!;
  play(String(first.id), first.title, artists[0]!, 20, 2);
  const id = "era-1960-jazz";
  assert.equal(await getUserMix(userId, id, NOW), null);
  for (const { artist, tracks } of jazz.slice(1)) {
    const track = tracks[0]!;
    play(store.subsonicId("song", track.identity_key), track.title, artist.name, 2, 1);
  }
  clearUserMixes();
  const mix = await getUserMix(userId, id, NOW);
  assert.ok(mix);
  assert.equal(mix.trackIds.length, 12);
  assert.deepEqual(new Set(mix.trackIds.map(artistOf)), new Set(artists));
  assert.equal(await getUserMix(userId + 1, id, NOW), null);

  const later = NOW + 100 * DAY;
  const bookmark = { kind: "playlist", provider: "mix", id, name: mix.name } as const;
  saveCatalogFavorites(userId, [bookmark]);
  assert.ok(!(await getUserMixes(userId, later)).some((entry) => entry.id === id));
  const retained = await getUserMix(userId, id, later);
  assert.ok(retained);
  assert.equal(retained.name, mix.name);
  assert.deepEqual(new Set(retained.trackIds.map(artistOf)), new Set(artists));
  removeCatalogFavorite(userId, bookmark);
  assert.equal(await getUserMix(userId, id, later), null);

  flowPlaylistConfig.createStaticPlaylist({
    ownerUserId: userId,
    name: "My old favorites",
    importSource: {
      provider: "aurral-mix",
      externalId: id,
      syncEnabled: true,
      syncIntervalHours: 24,
    },
  });
  vi.spyOn(Date, "now").mockReturnValue(later);
  const refreshed = await requireImportList("aurral-mix").fetch({ userId, externalId: id });
  assert.equal(refreshed.tracks.length, 12);
  assert.equal(await getUserMix(userId + 1, id, later), null);
});

test("Daily Mixes group the most played artists by shared genre", async () => {
  for (const [name, genre, plays] of [
    ["Avalon", "deep house", 9],
    ["Bicep", "Deep-House", 8],
    ["Coltrane", "jazz", 7],
    ["Davis", "jazz", 6],
    ["Caribou", "Deep House", 5],
    ["Monk", "jazz", 4],
    ["Brubeck", "jazz", 3],
    ["Kerri Chandler", "deep house", 30],
    ["Mingus", "", 25],
  ] as const) {
    const { tracks } = addArtist(name, 12, genre ? [genre] : []);
    for (const track of tracks) play(String(track.id), track.title, name, plays, 5);
  }
  addDiscoveryFeedback(userId, { action: "block_artist", artistName: "Brubeck" });
  addArtist("Liked Jazz", 12, ["jazz"]);
  addArtist("Evans", 6, ["jazz"]);
  db.prepare(
    `INSERT INTO spotify_import_artists
       (user_id, artist, plays, score, liked_tracks, followed, imported_at)
     VALUES (?, 'Liked Jazz', 0, 3, 3, 0, ?)`,
  ).run(userId, NOW);
  const loners = Array.from({ length: 12 }, (_, index) => `Loner ${index}`);
  for (const name of loners) {
    const { tracks } = addArtist(name, 12, [`${name} genre`]);
    for (const track of tracks) play(String(track.id), track.title, name, 20, 5);
  }
  dbOps.updateDiscoveryCache(
    {
      recommendations: [
        ...loners.map((name) => ({ name: `${name} Friend`, sourceArtists: [name] })),
        ...["Larry Heard", "Moodymann"].map((name) => ({
          name,
          sourceArtists: ["Kerri Chandler", "Mingus"],
        })),
      ],
    },
    `user:${userId}`,
  );

  const daily = (await getUserMixes(userId, NOW)).filter((mix) => mix.id.startsWith("daily-"));

  assert.deepEqual(
    daily.map((mix) => [mix.name, mix.description]),
    [
      ["Daily Mix 1", "Kerri Chandler, Avalon, Bicep and Caribou"],
      ["Daily Mix 2", "Coltrane, Davis and Monk"],
    ],
  );
  const built = await getUserMixes(userId, NOW);
  const later = NOW + 31 * 60_000;
  assert.equal(await getUserMixes(userId, later), built);
  insertPlay.run(userId, "history:old", "Old Song", "Avalon", NOW - 90 * DAY);
  assert.notEqual(await getUserMixes(userId, later + 31 * 60_000), built);
});

test("Daily Mixes group artists AurralBrainz or Discover find similar, weigh this week, 90 days and all history equally, and skip weak or repeated mixes", async () => {
  const french = ["Alpha Wann", "Josman", "Laylow", "Dinos"];
  const american = ["Nas", "Pusha T", "Baby Keem", "Vince Staples"];
  const house = ["Justice", "Modjo", "Cassius", "Air"];
  const downtempo = ["Tycho", "Emancipator", "Four Tet", "Blockhead"];
  for (const name of [...french, ...american]) addArtist(name, 6, ["hip hop"]);
  for (const name of house) addArtist(name, 6, ["house"]);
  for (const name of downtempo) addArtist(name, 6, ["downtempo"]);
  for (const [name, plays, daysAgo] of [
    ["Nekfeu", 2, 3],
    ["Kendrick", 3, 30],
    ["PNL", 4, 400],
    ["Common", 1, 5],
  ] as const) {
    const { tracks } = addArtist(name, 12, ["hip hop"]);
    for (const track of tracks) play(String(track.id), track.title, name, plays, daysAgo);
  }
  addArtist("Daft Punk", 12, ["house"]);
  for (const [name, plays] of [
    ["Bonobo", 1],
    ["Ólafur Arnalds", 2],
  ] as const) {
    for (const track of addArtist(name, 12, ["downtempo"], mbidOf(name)).tracks) {
      play(String(track.id), track.title, name, plays, 30);
    }
  }
  await cacheArtist("Bonobo", ["Ólafur Arnalds", ...downtempo]);
  for (const [name, plays] of [
    ["Lianne La Havas", 3],
    ["Snoh Aalegra", 2],
    ["SiR", 1],
  ] as const) {
    for (const track of addArtist(name, 12, ["r&b"], mbidOf(name)).tracks) {
      play(String(track.id), track.title, name, plays, 3);
    }
  }
  for (const name of ["Masego", "Cleo Sol", "SAULT"]) addArtist(name, 12, ["r&b"], mbidOf(name));
  await cacheArtist("Lianne La Havas", ["Snoh Aalegra", "Masego", "Cleo Sol", "SAULT"]);
  await cacheArtist("SiR", ["Snoh Aalegra", "Masego", "Cleo Sol", "SAULT"]);
  for (const [name, trackCount] of [
    ["Pale Jay", 10],
    ["Gotts Street Park", 11],
  ] as const) {
    for (const track of addArtist(name, trackCount, ["soul"], mbidOf(name)).tracks) {
      play(String(track.id), track.title, name, 2, 3);
    }
  }
  await cacheArtist("Pale Jay", ["Gotts Street Park"]);
  await cacheArtist("Gotts Street Park", ["Pale Jay"]);
  for (const name of ["Birdie", "Coltrane", "Davis", "Monk"]) {
    for (const track of addArtist(name, 12, ["jazz"]).tracks) {
      play(String(track.id), track.title, name, 1, 3);
    }
  }
  addArtist("Evans", 6, ["jazz"]);
  db.prepare(
    `INSERT INTO spotify_import_artists
       (user_id, artist, plays, score, liked_tracks, followed, imported_at)
     VALUES (?, 'Daft Punk', 2000, 2000, 0, 0, ?), (?, 'Not In Library', 100, 100, 0, 0, ?)`,
  ).run(userId, NOW - 4 * 365 * DAY, userId, NOW);
  const likedOnly = db.prepare(
    `INSERT INTO spotify_import_artists
       (user_id, artist, plays, score, liked_tracks, followed, imported_at)
     VALUES (?, ?, 0, 3000, 3000, 0, ?)`,
  );
  for (let index = 0; index < 60; index += 1) likedOnly.run(userId, `Liked ${index}`, NOW);
  const recommended = (names: string[], sourceArtists: string[]) =>
    names.map((name) => ({ name, sourceArtists }));
  dbOps.updateDiscoveryCache(
    {
      recommendations: [
        ...recommended(["Damso", "Booba", "Vald", "SCH"], ["Nekfeu", "PNL", ...french.slice(0, 3)]),
        ...recommended(["J. Cole", "JAY-Z", "Mac Miller"], ["Kendrick", "Common", ...american]),
        ...recommended(["Drake"], ["Nekfeu", "Kendrick"]),
        ...recommended(["Pharrell"], ["Daft Punk", "Kendrick"]),
        ...recommended(["Kavinsky", "Stardust", "Breakbot"], ["Daft Punk", ...house]),
        ...recommended(["LEDOUBLE", "Futurprince"], ["Birdie"]),
      ],
    },
    `user:${userId}`,
  );

  const daily = (await getUserMixes(userId, NOW)).filter((mix) => mix.id.startsWith("daily-"));

  assert.deepEqual(
    daily.map((mix) => [mix.description, [...new Set(mix.trackIds.map(artistOf))].sort()]),
    [
      [
        "Lianne La Havas and Snoh Aalegra",
        ["Cleo Sol", "Lianne La Havas", "Masego", "SAULT", "Snoh Aalegra"],
      ],
      ["Nekfeu and PNL", ["Alpha Wann", "Josman", "Laylow", "Nekfeu", "PNL"]],
      ["Kendrick and Common", ["Common", "Kendrick", ...american].sort()],
      ["Daft Punk", ["Daft Punk", ...house].sort()],
      ["Bonobo and Ólafur Arnalds", ["Bonobo", "Ólafur Arnalds", ...downtempo].sort()],
      ["Birdie, Coltrane, Davis and Monk", ["Birdie", "Coltrane", "Davis", "Evans", "Monk"]],
    ],
  );
});

test("a Daily Mix reads every seed's similar artists and credits tracks on compilations to the artist it played", async () => {
  const various = store.upsertLibraryArtist({
    identityKey: "artist:Various",
    name: "Various Artists",
  });
  const compilation = store.upsertLibraryAlbum({
    identityKey: "album:Sampler",
    artistId: various.id,
    title: "Sampler",
  });
  const seeds = ["Khruangbin", "Men I Trust", "Mild High Club", "Hiatus Kaiyote"];
  let trackNumber = 0;
  for (const [rank, name] of seeds.entries()) {
    for (const track of addArtist(name, 6, [], mbidOf(name)).tracks) {
      play(String(track.id), track.title, name, 4 - rank, 3);
      trackNumber += 1;
      store.linkLibraryAlbumTrack({ albumId: compilation.id, trackId: track.id, trackNumber });
    }
  }
  addArtist("Tame Impala", 6, [], mbidOf("Tame Impala"));
  await cacheArtist("Khruangbin", seeds.slice(1));
  await cacheArtist("Hiatus Kaiyote", ["Tame Impala"]);

  const daily = (await getUserMixes(userId, NOW)).filter((mix) => mix.id.startsWith("daily-"));

  assert.deepEqual(
    daily.map((mix) => [...new Set(mix.trackIds.map(artistOf))].sort()),
    [[...seeds, "Tame Impala"].sort()],
  );
});

test("curated mixes enforce artist and album caps without padding from small pools or repeating artists back-to-back", async () => {
  const addMultiAlbumArtist = (
    name: string,
    albums: number,
    tracksPerAlbum: number,
    genres: string[],
    mbid: string | null = null,
    releaseDate: string | null = null,
  ) => {
    const artist = store.upsertLibraryArtist({
      identityKey: `artist:${name}`,
      mbid,
      name,
      metadata: genres.length ? { genres } : null,
    });
    const tracks = [];
    for (let albumIndex = 0; albumIndex < albums; albumIndex += 1) {
      const album = store.upsertLibraryAlbum({
        identityKey: `album:${name}:${albumIndex}`,
        artistId: artist.id,
        title: `${name} LP ${albumIndex}`,
        releaseDate,
      });
      for (let trackIndex = 0; trackIndex < tracksPerAlbum; trackIndex += 1) {
        const track = store.upsertLibraryTrack({
          identityKey: `track:${name}:${albumIndex}:${trackIndex}`,
          title: `${name} ${albumIndex}-${trackIndex}`,
          artistName: name,
        });
        store.linkLibraryAlbumTrack({
          albumId: album.id,
          trackId: track.id,
          trackNumber: trackIndex + 1,
        });
        store.upsertLibraryMediaFile({
          trackId: track.id,
          albumId: album.id,
          source: "aurral",
          path: `/music/${name}/${albumIndex}-${trackIndex}.flac`,
          format: "flac",
        });
        tracks.push(track);
      }
    }
    return { artist, tracks };
  };

  for (const name of ["Duo A", "Duo B"]) {
    const { tracks } = addMultiAlbumArtist(name, 4, 8, ["niche-duo"], mbidOf(name));
    for (const track of tracks.slice(0, 6)) play(String(track.id), track.title, name, 4, 2);
  }
  await cacheArtist("Duo A", ["Duo B"]);
  await cacheArtist("Duo B", ["Duo A"]);

  for (const name of ["Synth 1", "Synth 2"]) {
    const { tracks } = addMultiAlbumArtist(
      name,
      2,
      6,
      name === "Synth 1" ? ["synthwave", "metal"] : ["synthwave"],
      null,
      "2015-01-01",
    );
    for (const track of tracks.slice(0, 3)) play(String(track.id), track.title, name, 2, 2);
  }
  addMultiAlbumArtist("Unrelated Metal", 2, 6, ["metal"], null, "2015-01-01");
  for (const name of ["Synth 3", "Synth 4", "Synth 5", "Synth 6", "Synth 7", "Synth 8"]) {
    addMultiAlbumArtist(name, 2, 6, ["synthwave"], null, "2015-01-01");
  }

  const albumOf = (trackId: number) =>
    db
      .prepare<[number], { albumId: number }>(
        "SELECT MIN(album_id) AS albumId FROM library_album_tracks WHERE track_id = ?",
      )
      .get(trackId)!.albumId;

  const mixes = await getUserMixes(userId, NOW);
  const daily = mixes.filter((mix) => mix.id.startsWith("daily-"));
  const radios = mixes.filter((mix) => mix.id.startsWith("radio-"));
  const decade = mixes.find((mix) => mix.id === "decade-2010");

  assert.equal(
    daily.some((mix) => mix.trackIds.some((id) => ["Duo A", "Duo B"].includes(artistOf(id)))),
    false,
  );
  assert.equal(
    radios.some((mix) => ["Duo A Radio", "Duo B Radio"].includes(mix.name)),
    false,
  );
  assert.equal(daily.length, 1);
  assert.equal(
    daily[0]!.trackIds.some((id) => artistOf(id) === "Unrelated Metal"),
    false,
  );
  assert.ok(decade);

  for (const mix of [...daily, ...radios, decade]) {
    const artists = mix.trackIds.map(artistOf);
    const byArtist = new Map<string, number>();
    const byAlbum = new Map<number, number>();
    for (const [index, id] of mix.trackIds.entries()) {
      const artist = artists[index]!;
      byArtist.set(artist, (byArtist.get(artist) ?? 0) + 1);
      const album = albumOf(id);
      byAlbum.set(album, (byAlbum.get(album) ?? 0) + 1);
      if (index > 0) assert.notEqual(artist, artists[index - 1], `${mix.name} repeated ${artist}`);
    }
    assert.ok(Math.max(...byArtist.values()) <= 3, `${mix.name} exceeded artist cap`);
    assert.ok(Math.max(...byAlbum.values()) <= 2, `${mix.name} exceeded album cap`);
  }
});

test("a Daily Mix keeps its named artists when similar artists have deeper pools", async () => {
  const anchor = store.upsertLibraryArtist({
    identityKey: "artist:Anchor",
    mbid: mbidOf("Anchor"),
    name: "Anchor",
  });
  for (let albumIndex = 0; albumIndex < 10; albumIndex += 1) {
    const album = store.upsertLibraryAlbum({
      identityKey: `album:Anchor:${albumIndex}`,
      artistId: anchor.id,
      title: `Anchor LP ${albumIndex}`,
      releaseDate: null,
    });
    for (let trackIndex = 0; trackIndex < 40; trackIndex += 1) {
      const track = store.upsertLibraryTrack({
        identityKey: `track:Anchor:${albumIndex}:${trackIndex}`,
        title: `Anchor ${albumIndex}-${trackIndex}`,
        artistName: "Anchor",
      });
      store.linkLibraryAlbumTrack({
        albumId: album.id,
        trackId: track.id,
        trackNumber: trackIndex + 1,
      });
      store.upsertLibraryMediaFile({
        trackId: track.id,
        albumId: album.id,
        source: "aurral",
        path: `/music/Anchor/${albumIndex}-${trackIndex}.flac`,
        format: "flac",
      });
      if (trackIndex === 0) play(String(track.id), track.title, "Anchor", 6, 3);
    }
  }
  const neighbours: string[] = [];
  for (let index = 0; index < 100; index += 1) {
    const name = `Neighbour ${index}`;
    neighbours.push(name);
    addArtist(name, 50, [], mbidOf(name));
  }
  await cacheArtist("Anchor", neighbours);

  const daily = (await getUserMixes(userId, NOW)).filter((mix) => mix.id.startsWith("daily-"));

  assert.deepEqual(
    daily.map((mix) => mix.description),
    ["Anchor"],
  );
  assert.equal(daily[0]!.trackIds.length, 50);
  assert.equal(daily[0]!.trackIds.filter((id) => artistOf(id) === "Anchor").length, 3);
});

test("Daily Mixes rotate their cover artist and turn over most tracks across consecutive days", async () => {
  const seeds = ["Khruangbin", "Men I Trust", "Mild High Club", "Hiatus Kaiyote"];
  for (const [rank, name] of seeds.entries()) {
    const { tracks } = addArtist(name, 12, ["psychedelic soul"], mbidOf(name));
    for (const track of tracks.slice(0, 6)) play(String(track.id), track.title, name, 6 - rank, 3);
  }
  const neighbors = Array.from({ length: 26 }, (_, index) => `Neighbor ${index}`);
  for (const name of neighbors) addArtist(name, 12, ["psychedelic soul"], mbidOf(name));
  await cacheArtist("Khruangbin", [...seeds.slice(1), ...neighbors]);

  const dayOne = (await getUserMixes(userId, NOW)).find((mix) => mix.id === "daily-1");
  const dayTwo = (await getUserMixes(userId, NOW + DAY)).find((mix) => mix.id === "daily-1");
  assert.ok(dayOne && dayTwo);
  assert.equal(dayOne.trackIds.length, 50);
  assert.equal(dayTwo.trackIds.length, 50);
  assert.notEqual(dayOne.artistId, dayTwo.artistId);

  const dayOneTracks = new Set(dayOne.trackIds);
  const overlap = dayTwo.trackIds.filter((id) => dayOneTracks.has(id)).length;
  assert.ok(
    overlap <= 15,
    `expected Daily Mix 1 to turn over most tracks day to day, got ${overlap}/50 repeated`,
  );

  vi.spyOn(Date, "now").mockReturnValue(NOW);
  clearUserMixes();
  const detail = await browse.getBrowsePlaylist(testUser(userId), "mix", "daily-1");
  assert.equal(detail.updatedAt, new Date(NOW).toISOString());
  assert.equal(detail.updateCadence, "daily");
});

test("Blends mix two people's plays with their 3 closest listeners until either turns it off", async () => {
  const { setBlendSetting, getBlendSetting } =
    await import("../../backend/services/discovery/mixes.ts");
  const { addDiscoveryFeedback } = await import("../../backend/services/discovery/feedback.ts");
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  const person = (username: string) =>
    db
      .prepare<[string], { id: number }>(
        "INSERT INTO users (username, password_hash) VALUES (?, 'x') RETURNING id",
      )
      .get(username)!.id;
  const [lee, mia, kit, nova, sam, zed] = ["lee", "mia", "kit", "nova", "sam", "zed"].map(
    person,
  ) as [number, number, number, number, number, number];
  const plays = (listeners: number[], names: string[]) => {
    for (const name of names) {
      for (const track of addArtist(name, 3).tracks) {
        for (const listener of listeners) {
          insertPlay.run(listener, `history:${track.title}`, track.title, name, NOW - DAY);
        }
      }
    }
  };
  plays([lee, mia, nova, sam], ["Shared A"]);
  plays([lee, mia], ["Shared B"]);
  plays([lee], ["Lee A", "Lee B", "Lee C"]);
  plays([mia], ["Mia A", "Mia B", "Mia C", "Blocked"]);
  plays([nova], ["Nova"]);
  plays([sam], ["Sam"]);
  plays([kit], ["Kit", "Kit B"]);
  for (const track of addArtist("Mia Old", 3).tracks) {
    insertPlay.run(mia, `history:${track.title}`, track.title, "Mia Old", NOW - 40 * DAY);
  }
  insertPlay.run(zed, "history:Kit 0", "Kit 0", "Kit", NOW - DAY);
  for (let index = 0; index < 250; index += 1) {
    for (let time = 0; time < 3; time += 1) {
      insertPlay.run(mia, `history:ghost-${index}`, `Ghost ${index}`, "Ghost", NOW - DAY - time);
    }
  }
  addDiscoveryFeedback(lee, { action: "block_artist", artistName: "Blocked" });

  const blendOf = async (viewer: number, partner: number) =>
    (await getUserMixes(viewer, NOW)).find((mix) => mix.id === `blend-${partner}`);
  const blendNames = async (viewer: number) =>
    (await getUserMixes(viewer, NOW))
      .filter((mix) => mix.id.startsWith("blend-"))
      .map((mix) => mix.name);
  assert.deepEqual(await blendNames(lee), ["Blend with mia", "Blend with nova", "Blend with sam"]);
  assert.equal((await getUserMix(lee, `blend-${kit}`, NOW))?.name, "Blend with kit");
  assert.deepEqual(await getBlendSetting(kit), { enabled: true, waiting: ["zed"] });
  const forLee = await blendOf(lee, mia);
  const forMia = await blendOf(mia, lee);
  assert.deepEqual(forMia?.trackIds, forLee?.trackIds);
  const reasons = (blend: typeof forLee) =>
    new Set(
      blend?.trackIds.map((id) => `${artistOf(id).split(" ")[0]}: ${blend.reasons?.get(id)}`),
    );
  assert.deepEqual([...reasons(forLee)].sort(), [
    "Lee: From you",
    "Mia: From mia",
    "Shared: You both play this",
  ]);
  assert.deepEqual([...reasons(forMia)].sort(), [
    "Lee: From lee",
    "Mia: From you",
    "Shared: You both play this",
  ]);
  const saved = await requireImportList("aurral-mix").fetch({
    userId: lee,
    externalId: `blend-${mia}`,
  });
  assert.deepEqual(saved.tracks.length > 0 && saved.tracks.filter((track) => track.reason), []);
  const miasTracks = await getUserMix(lee, `listens-${mia}`, NOW);
  assert.equal(miasTracks?.name, "mia's tracks");
  assert.deepEqual(
    new Set(miasTracks?.trackIds.map(artistOf)),
    new Set(["Shared A", "Shared B", "Mia A", "Mia B", "Mia C"]),
  );
  assert.equal(await getUserMix(lee, `listens-${kit}`, NOW), null);
  addDiscoveryFeedback(mia, { action: "block_artist", artistName: "Lee A" });
  assert.ok((await blendOf(lee, mia))?.trackIds.every((id) => artistOf(id) !== "Lee A"));

  await setBlendSetting(mia, false);
  assert.equal(await getUserMix(lee, `blend-${mia}`, NOW), null);
  assert.equal(await getUserMix(lee, `listens-${mia}`, NOW), null);
  await setBlendSetting(mia, true);
  await setBlendSetting(lee, false);
  assert.equal(await getUserMix(mia, `blend-${lee}`, NOW), null);
  await setBlendSetting(lee, true);
  db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(mia);
  assert.equal(await blendOf(lee, mia), undefined);
});

test("a friend Blend mixes your plays with a friend's tracks, or their artists' when the track is missing", async () => {
  const { addDiscoveryFeedback } = await import("../../backend/services/discovery/feedback.ts");
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  db.prepare(
    "INSERT INTO hub_links (user_id, origin, token, handle, linked_at) VALUES (?, 'https://aurral.org', 't', 'lee_k', 1)",
  ).run(userId);
  const friendTracks = (handle: string, names: [string, string][]) =>
    db
      .prepare(
        "INSERT INTO hub_friend_tracks (user_id, handle, tracks, fetched_at) VALUES (?, ?, ?, 1)",
      )
      .run(userId, handle, JSON.stringify(names.map(([artist, title]) => ({ title, artist }))));
  const tracksOf = (name: string, count: number) =>
    addArtist(name, count).tracks.map((track): [string, string] => [name, track.title]);
  const shared = tracksOf("Shared", 3);
  for (const [artist, title] of [...shared, ...tracksOf("Mine A", 3), ...tracksOf("Mine B", 3)]) {
    play(`history:${title}`, title, artist, 2, 1);
  }
  friendTracks("nova_k", [
    ...shared,
    ...tracksOf("Élan", 3).slice(2),
    ["Élan", "Not in this Library"],
    ...tracksOf("Blocked", 3),
    ["Elsewhere", "Not in this Library"],
  ]);
  addDiscoveryFeedback(userId, { action: "block_artist", artistName: "Blocked" });
  const mia = db
    .prepare<[], { id: number }>(
      "INSERT INTO users (username, password_hash) VALUES ('mia', 'x') RETURNING id",
    )
    .get()!.id;
  db.prepare(
    "INSERT INTO hub_links (user_id, origin, token, handle, linked_at) VALUES (?, 'https://aurral.org', 'm', 'mia_k', 1)",
  ).run(mia);
  const mias = [...shared, ...tracksOf("Mia", 3)];
  for (const [artist, title] of mias)
    insertPlay.run(mia, `history:${title}`, title, artist, NOW - DAY);
  friendTracks("mia_k", mias);

  const blend = await getUserMix(userId, "friend-blend-nova_k", NOW);
  assert.equal(blend?.name, "Blend with @nova_k");
  assert.deepEqual(
    [
      ...new Set(
        blend?.trackIds.map((id) => `${artistOf(id).split(" ")[0]}: ${blend.reasons?.get(id)}`),
      ),
    ].sort(),
    ["Mine: From you", "Shared: You both play this", "Élan: From @nova_k"],
  );
  assert.deepEqual(blend?.trackIds.map(artistOf).filter((name) => name === "Élan").length, 2);
  assert.ok(
    blend?.trackIds.includes(
      db.prepare<[], { id: number }>("SELECT id FROM library_tracks WHERE title = 'Élan 2'").get()!
        .id,
    ),
  );
  assert.deepEqual(
    (await getUserMixes(userId, NOW))
      .filter((mix) => mix.id.includes("blend"))
      .map((mix) => mix.id),
    [`blend-${mia}`, "friend-blend-nova_k"],
  );

  db.prepare("UPDATE hub_links SET share_listening = 0").run();
  assert.equal(await getUserMix(userId, "friend-blend-nova_k", NOW), null);
});
