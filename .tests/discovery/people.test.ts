import assert from "node:assert/strict";
import { testClient } from "hono/testing";
import { test, vi } from "vite-plus/test";
import { setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { signedInAs } from "../helpers/honoApp.ts";

const [
  ,
  { db },
  { userOps },
  { default: peopleRoutes },
  playEvents,
  { setBlendSetting },
  libraryStore,
] = await setupIsolatedBackend(
  "local-people",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/routes/people.ts"),
  () => import("../../backend/services/playEventService.ts"),
  () => import("../../backend/services/discovery/mixes.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
);

const NOW = Date.UTC(2026, 10, 5, 12);

test("people on this server see each other's listening only while both share", async () => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  const person = (name: string) => {
    const user = userOps.createUser(name, "hash");
    assert.ok(user);
    return user;
  };
  const lee = person("lee");
  const mia = person("mia");
  const kit = person("kit");
  const play = db.prepare<[number, string, number]>(
    "INSERT INTO play_events (user_id, track_id, title, artist, played_at, source, created_at) VALUES (?, 'x', ?, 'Radiohead', ?, 'test', 0)",
  );
  for (const user of [lee, mia]) play.run(user.id, "Nude", NOW - 60_000);
  play.run(mia.id, "Airbag", NOW - 120_000);
  const as = (user: typeof lee) =>
    testClient(signedInAs(userOps.getUserById(user.id) || undefined).route("/", peopleRoutes))
      .people;
  const profile = async (user: typeof lee, username: string) =>
    (await as(user)[":username"].$get({ param: { username }, query: {} })).status;
  const people = async (user: typeof lee) => {
    const body = await (await as(user).$get()).json();
    return {
      sharing: body.sharing,
      people: body.people.map((each) => [
        each.username,
        each.nowPlaying?.title ?? null,
        `${each.lastPlayed.title} ${each.lastPlayed.at}`,
      ]),
    };
  };

  await playEvents.sendNowPlaying(mia.id, {
    title: "Reckoner",
    artist: "Radiohead",
    durationMs: 60_000,
  });
  const nude = `Nude ${NOW - 60_000}`;
  assert.deepEqual(await people(lee), { sharing: true, people: [["mia", "Reckoner", nude]] });
  assert.equal(await profile(lee, "MIA"), 200);
  const radiohead = libraryStore.upsertLibraryArtist({
    identityKey: "artist:radiohead",
    name: "Radiohead",
  });
  const inRainbows = libraryStore.upsertLibraryAlbum({
    identityKey: "album:in-rainbows",
    artistId: radiohead.id,
    title: "In Rainbows",
  });
  const nudeTrack = libraryStore.upsertLibraryTrack({
    identityKey: "track:nude",
    title: "Nude",
    artistName: "Radiohead",
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: inRainbows.id,
    trackId: nudeTrack.id,
    trackNumber: 3,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: nudeTrack.id,
    albumId: inRainbows.id,
    source: "aurral",
    path: "/music/nude.flac",
    format: "flac",
  });
  const miaProfileRes = await as(lee)[":username"].$get({ param: { username: "MIA" }, query: {} });
  assert.equal(miaProfileRes.status, 200);
  const miaProfile = await miaProfileRes.json();
  assert.deepEqual(
    miaProfile.topPlays.tracks.map((track) => [track.title, track.owned?.libraryTrackId ?? null]),
    [
      ["Airbag", null],
      ["Nude", nudeTrack.id],
    ],
  );
  const ownedNude = miaProfile.topPlays.tracks.find((track) => track.title === "Nude");
  assert.match(ownedNude?.owned?.streamPath ?? "", /^\/library\/stream\//);
  assert.equal(await profile(lee, "kit"), 404);
  const link = db.prepare<[number, string, string]>(
    "INSERT OR REPLACE INTO hub_links (user_id, origin, token, handle, linked_at) VALUES (?, ?, 't', ?, 1)",
  );
  const miasHandle = async () => (await (await as(lee).$get()).json()).people[0]?.handle;
  link.run(lee.id, "https://aurral.org", "lee_k");
  link.run(mia.id, "https://other.hub", "mia_k");
  assert.equal(await miasHandle(), null);
  link.run(mia.id, "https://aurral.org", "mia_k");
  assert.equal(await miasHandle(), "mia_k");
  vi.spyOn(Date, "now").mockReturnValue(NOW + 60_000);
  assert.deepEqual(await people(lee), { sharing: true, people: [["mia", null, nude]] });

  await setBlendSetting(lee.id, false);
  assert.deepEqual(await people(lee), { sharing: false, people: [] });
  assert.equal(await profile(mia, "lee"), 404);
  assert.equal(await profile(lee, "Lee"), 200);
  assert.deepEqual(await people(kit), { sharing: true, people: [["mia", null, nude]] });
});

test("a profile opens when the server's TZ is blank", async (t) => {
  vi.stubEnv("TZ", "");
  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const user = userOps.createUser("blank-zone", "hash");
  assert.ok(user);
  const { people } = testClient(
    signedInAs(userOps.getUserById(user.id) || undefined).route("/", peopleRoutes),
  );
  const res = await people[":username"].$get({ param: { username: "blank-zone" }, query: {} });
  assert.equal(res.status, 200);
});

test("a profile matches imported plays to the Library using album and duration", async () => {
  const user = userOps.createUser("listener", "hash");
  assert.ok(user);
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "artist:chariot",
    name: "The Chariot",
  });
  const group = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: `release-group:${group}`,
    releaseGroupMbid: group,
    artistId: artist.id,
    title: "Long Live",
  });
  const play = db.prepare<[number, string, string, number, number]>(
    `INSERT INTO play_events (user_id, track_id, title, artist, album, track_mbid, duration_ms, played_at, source, created_at)
     VALUES (?, ?, ?, 'The Chariot', 'Long Live', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', ?, ?, 'navidrome', 0)`,
  );
  for (const [index, title] of ["Evan Perks", "Cheek."].entries()) {
    const track = libraryStore.upsertLibraryTrack({
      identityKey: `track:${index}`,
      mbid: `eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee${index}`,
      title,
      artistName: artist.name,
    });
    libraryStore.linkLibraryAlbumTrack({
      albumId: album.id,
      trackId: track.id,
      trackNumber: index + 1,
    });
    libraryStore.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "readonly",
      path: `/music/${title}.flac`,
      durationMs: 120_000,
    });
    play.run(user.id, `navidrome:${index}`, title, index ? 240_000 : 120_000, Date.now() - 60_000);
  }
  const client = testClient(
    signedInAs(userOps.getUserById(user.id) || undefined).route("/", peopleRoutes),
  );
  const res = await client.people[":username"].$get({
    param: { username: user.username },
    query: {},
  });
  assert.equal(res.status, 200);
  const { topPlays } = await res.json();
  const matched = topPlays.tracks.find((track) => track.title === "Evan Perks");
  const other = topPlays.tracks.find((track) => track.title === "Cheek.");
  assert.equal(topPlays.albums[0]?.mbid, group);
  assert.equal(matched?.owned?.libraryAlbumId, album.id);
  assert.ok(matched.owned.artworkUrl);
  assert.equal(other?.owned, null);
  assert.match(other?.artworkUrl ?? "", /album=Long\+Live/);
});

test("profile tempo counts each play once and leaves unanalyzed tracks out of medians", async () => {
  const user = userOps.createUser("tempo", "hash");
  assert.ok(user);
  const artist = libraryStore.upsertLibraryArtist({ identityKey: "artist:tempo", name: "Tempo" });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: "album:tempo",
    artistId: artist.id,
    title: "Beats",
  });
  libraryStore.upsertLibraryAlbum({
    identityKey: "album:other-edition",
    artistId: artist.id,
    title: "Beats",
  });
  const play = db.prepare<[number, string, string, string, number]>(
    `INSERT INTO play_events (user_id,track_id,title,artist,album,album_key,played_at,source,created_at)
     VALUES (?, ?, ?, 'Tempo', 'Beats', ?, ?, 'subsonic', 0)`,
  );
  const morning = new Date(Date.now() - 86400000).setHours(9, 0, 0, 0);
  for (const [i, bpm] of [97, 141, 0].entries()) {
    const song = libraryStore.upsertLibraryTrack({
      identityKey: "track:beat" + i,
      artistName: artist.name,
      title: "Song " + i,
    });
    libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: song.id, trackNumber: i + 1 });
    for (const copy of [1, 2]) {
      libraryStore.upsertLibraryMediaFile({
        albumId: album.id,
        trackId: song.id,
        source: "readonly",
        path: `/music/beat${i}-${copy}.flac`,
      });
    }
    db.prepare(
      "UPDATE audio_profiles SET bpm=? WHERE file_id IN (SELECT id FROM library_media_files WHERE track_id=?)",
    ).run(bpm, song.id);
    play.run(
      user.id,
      i ? String(song.id) : "song:" + encodeURIComponent(song.identity_key),
      song.title,
      album.identity_key,
      morning + i * 300000,
    );
    if (i === 0)
      play.run(user.id, String(song.id), song.title, album.identity_key, morning + 12 * 3600000);
  }
  const client = testClient(
    signedInAs(userOps.getUserById(user.id) || undefined).route("/", peopleRoutes),
  );
  const res = await client.people[":username"].$get({
    param: { username: user.username },
    query: {},
  });
  assert.equal(res.status, 200);
  const { topPlays } = await res.json();
  assert.equal(topPlays.albums[0]?.libraryKey, album.identity_key);
  assert.equal(topPlays.albums[0]?.bpm, 97);
  assert.equal(topPlays.listening?.medianBpm, 97);
  assert.equal(topPlays.listening?.analyzedPlays, 3);
  assert.deepEqual(
    topPlays.listening?.periods.map((p) => [p.startHour, p.plays, p.medianBpm, p.album?.title]),
    [
      [6, 3, 119, "Beats"],
      [18, 1, 97, "Beats"],
    ],
  );
  const { sharedTopPlaysOf } = await import("../../backend/services/wrapped/topPlays.ts");
  assert.ok(!("listening" in (await sharedTopPlaysOf(user.id))));
});
