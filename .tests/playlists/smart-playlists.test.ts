import assert from "node:assert/strict";
import { test, beforeEach, afterAll } from "vite-plus/test";
import {
  setupIsolatedBackend,
  resetDatabase,
  cleanupIsolatedState,
} from "../helpers/backendTestHarness.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import { requireFixture } from "./fixtures.ts";
import type { SmartRecipe, SmartRule } from "../../lib/smartPlaylist.ts";

const [
  state,
  { db },
  store,
  { dbOps, userOps },
  { flowPlaylistConfig: config, invalidateFlowPlaylistConfigCache },
  { smartTracks, smartOptions, smartValues },
  { getMetadataBaseUrl },
  { api },
  { syncStaticPlaylistImportHere },
] = await setupIsolatedBackend(
  "smart-playlists",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/smartPlaylists/query.ts"),
  () => import("../../backend/services/providers/metadataProvider.ts"),
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/services/importLists/importListSync.ts"),
);

function listener(username: string, accessPlaylists = true) {
  const { id, permissions } = requireFixture(
    userOps.createUser(username, "hash", "user", { accessPlaylists, addAlbum: false }),
  );
  return { id, username, permissions, role: "user" };
}
let user: ReturnType<typeof listener>;
beforeEach(() => {
  resetDatabase(db);
  invalidateFlowPlaylistConfigCache();
  user = listener("lee");
});
afterAll(() => cleanupIsolatedState(state));

function song(title: string, source = "aurral", artistName = "Radiohead", bpm = 0) {
  const artist = store.upsertLibraryArtist({
    identityKey: artistName,
    name: artistName,
    mbid: artistName,
    metadata: { genres: ["Art rock"] },
  });
  const album = store.upsertLibraryAlbum({
    identityKey: "album" + artistName,
    artistId: artist.id,
    title: "Kid A",
    releaseDate: "2000-10-02",
    releaseGroupMbid: "abc",
    mbid: "edition",
  });
  const track = store.upsertLibraryTrack({
    identityKey: title,
    title,
    artistName,
    mbid: "track-" + title,
    metadata: { tags: { mood: "Mellow", producers: ["Nigel Godrich"] } },
  });
  store.linkLibraryAlbumTrack({ trackId: track.id, albumId: album.id, trackNumber: 1 });
  store.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source,
    path: "/music/" + title + ".flac",
    format: "flac",
    durationMs: 215000,
    quality: { format: "FLAC", sampleRate: 48000, bitsPerSample: 24 },
  });
  if (bpm)
    db.prepare(
      "UPDATE audio_profiles SET bpm=?,features=zeroblob(192) WHERE file_id=(SELECT id FROM library_media_files WHERE track_id=?)",
    ).run(bpm, track.id);
  return track.id;
}

const recipe: SmartRecipe = {
  match: "all",
  rules: [],
  sort: "Recently added",
  seeds: [],
  limit: 25,
};
const list = (...rules: SmartRule[]) =>
  smartTracks(user.id, { ...recipe, rules }).map((t) => t.title);
const route = (as = user) => signedInAs(as).route("/", api);
const base = "/playlists/smart-playlists";
const post = (body: unknown, path = base, as = user) =>
  route(as).request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

test("rules intersect indexed tags, local catalog data, measured audio and this listener's history", async () => {
  song("Everything", "readonly", "Radiohead", 92);
  song("Idioteque", "aurral", "Radiohead", 133);
  const other = listener("other");
  db.prepare(
    "INSERT INTO play_events(user_id,track_id,title,artist,played_at,source,created_at) VALUES(?,?,?,'Radiohead',?,'test',0)",
  ).run(other.id, "1", "Everything", Date.now());
  db.prepare(
    "INSERT INTO subsonic_stars(user_id,entity_kind,entity_key,created_at) VALUES(?,'song','Everything',?)",
  ).run(user.id, Date.now());
  for (const [path, value] of [
    [
      "artist/Radiohead",
      {
        id: "Radiohead",
        topTracks: [{ recordingId: "track-Idioteque" }],
        similar: [{ name: "Muse", id: "muse" }],
      },
    ],
    [
      "album/abc",
      {
        id: "abc",
        releases: [
          {
            id: "edition",
            labels: [{ name: "XL" }],
            tracks: [{ recordingId: "track-Everything", popular: true }],
          },
        ],
      },
    ],
  ] as const)
    await dbOps.setMetadataResponseAsync(getMetadataBaseUrl() + "/v1/" + path + ":{}", {
      value,
      freshUntil: Date.now() + 10000,
      staleUntil: Date.now() + 20000,
    });
  const { hidden } = smartOptions(user.id);
  assert.deepEqual(smartValues({ field: "similar" }).values, ["Muse"]);
  assert.deepEqual(smartValues({ field: "label" }).values, ["XL"]);
  assert(!hidden.includes("mood"));
  assert(hidden.includes("key"));
  assert.deepEqual(
    list(
      { field: "year", op: "between", value: "1990", to: "2000" },
      { field: "genre", op: "is", value: "art rock" },
      { field: "bpm", op: "under", value: "95" },
      { field: "favorite", op: "is", value: "Favorite track" },
      { field: "lastPlayed", op: "never", value: "" },
      { field: "top", op: "outside top", value: "1" },
      { field: "label", op: "is", value: "XL" },
      { field: "similar", op: "similar to", value: "Muse" },
      { field: "popular", op: "is", value: "Highlighted" },
      { field: "credits", op: "contains", value: "Nigel" },
    ),
    ["Everything"],
  );
  assert.deepEqual(list({ field: "key", op: "is not", value: "A" }), []);
  assert.deepEqual(list({ field: "plays", op: "at least", value: "1" }), []);
  assert.deepEqual(
    list(
      { field: "format", op: "is", value: "FLAC" },
      { field: "rate", op: "at least", value: "48" },
    ).sort(),
    ["Everything", "Idioteque"],
  );
});

test("rule choices search local values, split individual credits and respect playlist access", async () => {
  const id = song("Everything");
  song("Idioteque");
  song("Shared", "friend", "Remote");
  song("Unavailable", "readonly", "Offline");
  db.prepare(
    "UPDATE library_media_files SET available=0 WHERE path='/music/Unavailable.flac'",
  ).run();
  db.prepare("UPDATE library_tracks SET metadata_json=? WHERE id=?").run(
    JSON.stringify({ tags: { producers: ["Nigel Godrich", "Radiohead"], releaseCountry: "GB" } }),
    id,
  );
  const values = async (query: string) => {
    const response = await route().request(base + "/values?" + query);
    assert.equal(response.status, 200);
    return (await response.json()).values;
  };
  assert.deepEqual(await values("field=artist"), ["Radiohead"]);
  assert.deepEqual(await values("field=title&q=THIN"), ["Everything"]);
  assert.deepEqual(await values("field=genre&q=rock"), ["Art Rock"]);
  assert.deepEqual(await values("field=credits&role=producers"), ["Nigel Godrich", "Radiohead"]);
  assert.deepEqual(await values("field=credits&role=lyricists"), []);
  assert.deepEqual(await values("field=country&q=kingdom"), ["GB"]);
  assert.deepEqual(await values("field=artist&q=zz"), []);
  assert.equal((await route().request(base + "/values?field=plays")).status, 400);
  assert.equal((await route().request(base + "/values?field=credits&role=unknown")).status, 400);
  assert.equal(
    (await route(listener("blocked", false)).request(base + "/values?field=artist")).status,
    403,
  );
});

test("value pages preserve names and only split fields that support multiple selections", () => {
  song("Bachelorette", "readonly", "Björk");
  song("Let's Eat Grandma", "aurral", "Tyler, The Creator");
  assert.deepEqual(smartValues({ field: "artist", q: "bjork" }).values, ["Björk"]);
  assert.deepEqual(smartValues({ field: "artist", offset: 1 }), {
    values: ["Tyler, The Creator"],
    more: false,
  });
  assert.deepEqual(
    list(
      { field: "artist", op: "is", value: "Tyler, The Creator" },
      { field: "format", op: "is", value: "mp3, flac" },
    ),
    ["Let's Eat Grandma"],
  );
});

test("sound orders eligible tracks and applies artist caps before the final limit", () => {
  const seed = song("Seed", "aurral", "Radiohead", 100);
  song("Far", "aurral", "Radiohead", 155);
  const different = song("Different sound", "aurral", "Radiohead", 100);
  const profile = Buffer.alloc(192);
  for (let i = 0; i < profile.length; i += 4) profile.writeFloatLE(1, i);
  db.prepare(
    "UPDATE audio_profiles SET features=? WHERE file_id=(SELECT id FROM library_media_files WHERE track_id=?)",
  ).run(profile, different);
  song("Near", "aurral", "Radiohead", 101);
  song("Next", "readonly", "Björk", 108);
  song("Pending");
  song("Shared", "friend", "Artist", 100);
  assert.deepEqual(
    smartTracks(user.id, { ...recipe, seeds: [different], limit: 1 }).map((t) => t.title),
    ["Seed"],
  );
  const picks = smartTracks(user.id, { ...recipe, seeds: [seed], perArtist: 1, limit: 2 });
  assert.deepEqual(
    picks.map((t) => t.title),
    ["Near", "Next"],
  );
});

test("match any combines play windows with accessible playlist membership", () => {
  const id = song("Airbag");
  song("Lucky");
  song("Electioneering");
  const source = config.createStaticPlaylist({
    name: "Road trip",
    ownerUserId: user.id,
    tracks: [{ artistName: "Radiohead", trackName: "Airbag", libraryTrackId: id }],
  });
  const event = db.prepare(
    "INSERT INTO play_events(user_id,track_id,title,artist,played_at,source,created_at) VALUES(?,?,?,'Radiohead',?,'test',0)",
  );
  event.run(user.id, "2", "Lucky", Date.now());
  event.run(user.id, "3", "Electioneering", Date.now() - 30 * 86400000);
  const inPlaylist: SmartRule = { field: "playlist", op: "in", value: source.id };
  const recent: SmartRule = { field: "plays", op: "over", value: "0", days: 7 };
  assert.deepEqual(list(recent, inPlaylist), []);
  const any: SmartRecipe = { ...recipe, match: "any", rules: [recent, inPlaylist], sort: "Title" };
  assert.deepEqual(
    smartTracks(user.id, any).map((t) => t.title),
    ["Airbag", "Lucky"],
  );
  const other = listener("another");
  assert.deepEqual(smartTracks(other.id, any), []);
  assert.deepEqual(
    smartTracks(other.id, { ...recipe, rules: [{ ...inPlaylist, op: "not in" }] }),
    [],
  );
  assert.deepEqual(list({ ...inPlaylist, op: "not in" }).sort(), ["Electioneering", "Lucky"]);
});

test("preview, save, edit and refresh only reference local files and never queue downloads", async () => {
  const id = song("Owned");
  song("Other", "friend");
  song("Temporary", "flow");
  const preview = await post(recipe, base + "/preview");
  assert.equal(preview.status, 200);
  const data = await preview.json();
  assert.deepEqual(
    data.tracks.map((t: { title: string }) => t.title),
    ["Owned"],
  );
  const response = await post({ name: "Smart", recipe });
  assert.equal(response.status, 200);
  const { playlistId } = await response.json();
  const saved = () => requireFixture(config.getStaticPlaylist(playlistId));
  assert.equal(saved().tracks[0]?.libraryTrackId, id);
  assert.deepEqual(await syncStaticPlaylistImportHere({ playlistId, user }), {
    skipped: true,
    reason: "not-due",
  });
  assert.equal((await route(listener("outsider")).request(base + "?id=" + playlistId)).status, 404);
  assert(!smartOptions(user.id).playlists.some((p) => p.id === playlistId));
  assert.deepEqual(saved().importSource?.recipe, recipe);
  assert.equal(
    (await post({ id: playlistId, name: "Other", recipe }, base, listener("other"))).status,
    404,
  );
  assert.equal((await post({ name: "No", recipe }, base, listener("blocked", false))).status, 403);
  assert.equal(
    (await post({ ...recipe, rules: [{ field: "bad", value: "a", op: "is" }] }, base + "/preview"))
      .status,
    400,
  );
  assert.equal(
    (
      await post({
        id: playlistId,
        name: "Edited",
        recipe: { ...recipe, rules: [{ field: "title", op: "is", value: "Later" }] },
      })
    ).status,
    200,
  );
  assert.equal(saved().tracks.length, 0);
  const later = song("Later", "readonly");
  await syncStaticPlaylistImportHere({ playlistId, user, force: true });
  assert.equal(saved().tracks[0]?.libraryTrackId, later);
  const revision = config.getRevision();
  await syncStaticPlaylistImportHere({ playlistId, user, force: true });
  assert.equal(config.getRevision(), revision);
  db.prepare("UPDATE library_media_files SET available=0 WHERE track_id=?").run(later);
  await syncStaticPlaylistImportHere({ playlistId, user, force: true });
  assert.equal(saved().tracks.length, 0);
  assert.deepEqual(db.prepare("SELECT id FROM download_jobs").all(), []);
});

test("library facets summarize genres, decades and listener history and group multiple artists or decades", () => {
  const now = Date.now();
  const old = now - 60 * 86400000;
  function addTrack(
    title: string,
    artistName: string,
    genre: string,
    releaseDate: string,
    createdAt: number,
  ) {
    const artist = store.upsertLibraryArtist({
      identityKey: artistName,
      name: artistName,
      mbid: artistName,
      metadata: { genres: [genre] },
    });
    const album = store.upsertLibraryAlbum({
      identityKey: artistName + releaseDate,
      artistId: artist.id,
      title: artistName + " LP",
      releaseDate,
    });
    const track = store.upsertLibraryTrack({
      identityKey: title,
      title,
      artistName,
    });
    store.linkLibraryAlbumTrack({ trackId: track.id, albumId: album.id, trackNumber: 1 });
    store.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "aurral",
      path: "/music/" + title + ".flac",
      format: "flac",
      durationMs: 210000,
    });
    db.prepare("UPDATE library_media_files SET created_at=? WHERE track_id=?").run(
      createdAt,
      track.id,
    );
    return track.id;
  }

  addTrack("Disorder", "Joy Division", "Post-Punk", "1980-05-01", old);
  addTrack("Alison", "Slowdive", "Shoegaze", "1993-06-01", old);
  addTrack("Souvlaki", "Slowdive", "Shoegaze", "1993-06-01", now);
  addTrack("Archangel", "Burial", "Electronic", "2007-11-05", now);
  song("FriendSong", "friend", "Remote");

  db.prepare(
    "INSERT INTO subsonic_stars(user_id,entity_kind,entity_key,created_at) VALUES(?,'song','Alison',?)",
  ).run(user.id, now);
  db.prepare(
    "INSERT INTO play_events(user_id,track_id,title,artist,played_at,source,created_at) VALUES(?,?,?,'Slowdive',?,'test',0)",
  ).run(user.id, "1", "Alison", now);
  db.prepare(
    "INSERT INTO play_events(user_id,track_id,title,artist,played_at,source,created_at) VALUES(?,?,?,'Joy Division',?,'test',0)",
  ).run(user.id, "2", "Disorder", old);

  const { library } = smartOptions(user.id, now);
  assert.equal(library.total, 4);
  assert.deepEqual(library.genres, [
    { name: "Shoegaze", count: 2 },
    { name: "Electronic", count: 1 },
    { name: "Post-Punk", count: 1 },
  ]);
  assert.equal(library.genreTotal, 3);
  assert.deepEqual(library.decades, [
    { decade: 1980, count: 1 },
    { decade: 1990, count: 2 },
    { decade: 2000, count: 1 },
  ]);
  assert.deepEqual(library.yearRange, [1980, 2007]);
  assert.deepEqual(library.listening, {
    favorites: 1,
    notPlayedRecently: 3,
    neverPlayed: 2,
    addedRecently: 2,
  });

  assert.deepEqual(
    list(
      { field: "year", op: "between", value: "1980", to: "1989" },
      { field: "year", op: "between", value: "2000", to: "2009" },
    ).sort(),
    ["Archangel", "Disorder"],
  );
  assert.deepEqual(
    list(
      { field: "artist", op: "is", value: "Joy Division" },
      { field: "artist", op: "is", value: "Burial" },
    ).sort(),
    ["Archangel", "Disorder"],
  );
  assert.deepEqual(
    list(
      { field: "artist", op: "is", value: "Slowdive" },
      { field: "artist", op: "is", value: "Burial" },
      { field: "year", op: "between", value: "1990", to: "1999" },
    ).sort(),
    ["Alison", "Souvlaki"],
  );
});
