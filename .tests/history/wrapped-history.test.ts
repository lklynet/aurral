import assert from "node:assert/strict";
import { afterAll, afterEach, beforeEach, test, vi } from "vite-plus/test";
import type { RequestUser } from "../../backend/middleware/requestUser.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { wrappedPeriod, type WrappedPlay } from "../../backend/services/wrapped/metrics.ts";

vi.mock("../../backend/services/apiClients/rateLimiter.ts", async (importOriginal) => {
  const { default: createRateLimiter } =
    await importOriginal<typeof import("../../backend/services/apiClients/rateLimiter.ts")>();
  return {
    default: (_minTime: number, options: Parameters<typeof createRateLimiter>[1]) =>
      createRateLimiter(0, options),
  };
});

const [state, { db }, { userOps }, history, reports, { default: wrapped }] =
  await setupIsolatedBackend(
    "wrapped-history",
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/db/helpers/index.ts"),
    () => import("../../backend/services/wrapped/history.ts"),
    () => import("../../backend/services/wrapped/reports.ts"),
    () => import("../../backend/routes/wrapped.ts"),
  );
process.env.AURRAL_BACKGROUND_WORKER_GROUP = "library";

const period = wrappedPeriod(2026, "UTC", Date.parse("2027-01-01T00:00:00Z"));
const LAUNCHED = Date.parse("2026-12-02T15:00:00Z");
const json = (body: unknown, method = "POST") => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

let one: RequestUser;
let two: RequestUser;

const listen = (userId: number, playedAt: number, title = "Song") =>
  db
    .prepare(
      "INSERT INTO play_events (user_id, track_id, title, artist, duration_ms, played_at, source, created_at) VALUES (?, 'track', ?, 'Artist', 180000, ?, 'native-player', ?)",
    )
    .run(userId, title, playedAt, playedAt);

const pendingBuilds = () =>
  db
    .prepare<[], { count: number }>(
      "SELECT COUNT(*) AS count FROM jobs WHERE kind = 'wrapped-build' AND state IN ('pending', 'running')",
    )
    .get()?.count;

beforeEach(async () => {
  const matches = await import("../../backend/services/artistMatch.ts");
  vi.spyOn(matches, "guessArtistMbid").mockResolvedValue(null);
  resetDatabase(db);
  vi.useFakeTimers({ toFake: ["Date"], now: LAUNCHED });
  for (const name of ["one", "two"]) userOps.createUser(name, "hash");
  const [first, second] = ["one", "two"].map((name) => userOps.getUserByUsername(name)!);
  assert.ok(first && second);
  one = { id: first.id, username: "one", role: "user", permissions: { accessPlaylists: true } };
  two = { id: second.id, username: "two", role: "user", permissions: {} };
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(async () => {
  delete process.env.AURRAL_BACKGROUND_WORKER_GROUP;
  await cleanupIsolatedState(state);
});

test("Wrapped stays hidden before release and requires a signed-in user account", async () => {
  vi.setSystemTime(Date.parse("2026-11-30T23:59:59Z"));
  assert.equal(
    (await signedInAs(one).route("/", wrapped).request("/wrapped?timeZone=UTC")).status,
    404,
  );
  vi.setSystemTime(LAUNCHED);
  assert.equal(
    (await signedInAs(undefined).route("/", wrapped).request("/wrapped?timeZone=UTC")).status,
    401,
  );
  const service = { id: -1, username: "api", role: "admin", permissions: {} } as const;
  assert.equal(
    (await signedInAs(service).route("/", wrapped).request("/wrapped?timeZone=UTC")).status,
    403,
  );
  assert.equal(
    (await signedInAs(one).route("/", wrapped).request("/wrapped?timeZone=Not/AZone")).status,
    400,
  );
});

test("opening Wrapped starts one build and shows only the listener's own recap", async () => {
  listen(one.id, Date.parse("2026-06-01T12:00:00Z"));
  listen(two.id, Date.parse("2026-06-02T12:00:00Z"), "Other");
  const app = signedInAs(one).route("/", wrapped);

  const first = await (await app.request("/wrapped?timeZone=UTC")).json();
  assert.equal(first.building, true);
  assert.equal(first.summary, null);
  await app.request("/wrapped?timeZone=UTC");
  assert.equal(pendingBuilds(), 1);

  await reports.processWrappedBuild(one.id, "UTC");
  const ready = await (await app.request("/wrapped?timeZone=UTC")).json();
  assert.equal(ready.summary.totalPlays, 1);
  assert.equal(ready.summary.topSongs[0].name, "Song");
  assert.equal(ready.summary.end, Date.parse("2026-12-01T00:00:00Z"));
});

test("hiding the banner sticks to the account and resets for the next year's Wrapped", async () => {
  listen(one.id, Date.parse("2026-06-01T12:00:00Z"));
  await reports.processWrappedBuild(one.id, "UTC");
  await reports.processWrappedBuild(two.id, "UTC");
  const app = signedInAs(one).route("/", wrapped);

  const hidden = await app.request(
    "/wrapped/banner",
    json({ hidden: true, timeZone: "UTC" }, "PUT"),
  );
  assert.equal((await hidden.json()).bannerHidden, true);
  const other = await signedInAs(two).route("/", wrapped).request("/wrapped?timeZone=UTC");
  assert.equal((await other.json()).bannerHidden, false);

  vi.setSystemTime(Date.parse("2027-12-01T00:00:00Z"));
  await reports.processWrappedBuild(one.id, "UTC");
  const nextYear = await (await app.request("/wrapped?timeZone=UTC")).json();
  assert.equal(nextYear.year, 2027);
  assert.equal(nextYear.bannerHidden, false);
});

test("a recap built on another release channel is rebuilt with this channel's cutoff", async () => {
  listen(one.id, Date.parse("2026-06-01T12:00:00Z"));
  await reports.processWrappedBuild(one.id, "UTC");
  db.prepare("UPDATE wrapped_reports SET cutoff = ? WHERE user_id = ?").run(
    Date.parse("2026-10-27T00:00:00Z"),
    one.id,
  );
  const response = await signedInAs(one).route("/", wrapped).request("/wrapped?timeZone=UTC");
  const body = await response.json();
  assert.equal(body.summary, null);
  assert.equal(body.building, true);
});

test("a recap saved by an older build is rebuilt instead of shown", async () => {
  db.prepare(
    "INSERT INTO wrapped_reports (user_id, year, cutoff, time_zone, summary, built_at) VALUES (?, 2026, ?, 'UTC', '{\"totalPlays\":1}', 0)",
  ).run(one.id, Date.parse("2026-12-01T00:00:00Z"));
  const body = await (
    await signedInAs(one).route("/", wrapped).request("/wrapped?timeZone=UTC")
  ).json();
  assert.equal(body.summary, null);
  assert.equal(body.building, true);
});

test.each(["libraryTrackId", "libraryAlbumId"])(
  "a recap with a damaged %s is rebuilt instead of shown or saved as a playlist",
  async (field) => {
    listen(one.id, Date.parse("2026-06-01T12:00:00Z"));
    await reports.processWrappedBuild(one.id, "UTC");
    db.prepare(
      "UPDATE wrapped_reports SET summary = json_set(summary, ?, json('{}')) WHERE user_id = ?",
    ).run(`$.topSongs[0].${field}`, one.id);
    const app = signedInAs(one).route("/", wrapped);
    const body = await (await app.request("/wrapped?timeZone=UTC")).json();
    assert.equal(body.summary, null);
    assert.equal(body.building, true);
    const playlist = await app.request("/wrapped/playlist", json({ timeZone: "UTC" }));
    assert.match((await playlist.json()).error, /Build your recap first/);
  },
);

test("a saved recap serves cached covers from Aurral and keeps the link for one that is not cached", async () => {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(
      async () => new Response(png, { headers: { "content-type": "image/png" } }),
    );
  const { warmImageProxy } = await import("../../backend/services/imageProxyService.ts");
  const cached = await warmImageProxy("https://covers.example/cached.png");
  fetch.mockRejectedValue(new Error("offline"));
  listen(one.id, Date.parse("2026-06-01T12:00:00Z"));
  await reports.processWrappedBuild(one.id, "UTC");
  db.prepare(
    "UPDATE wrapped_reports SET summary = json_set(summary, '$.topSongs[0].artwork', ?, '$.topArtists[0].artwork', ?) WHERE user_id = ?",
  ).run("https://covers.example/cached.png", "https://covers.example/missing.png", one.id);
  const body = await (
    await signedInAs(one).route("/", wrapped).request("/wrapped?timeZone=UTC")
  ).json();
  assert.equal(body.summary.topSongs[0].artwork, cached.localUrl);
  assert.equal(body.summary.topArtists[0].artwork, "https://covers.example/missing.png");
});

test("a failed rebuild keeps the recap the listener already has", async () => {
  listen(one.id, Date.parse("2026-06-01T12:00:00Z"));
  await reports.processWrappedBuild(one.id, "UTC");
  const build = vi
    .spyOn(history, "buildWrappedSummary")
    .mockRejectedValueOnce(new Error("ListenBrainz is down"));
  await reports.processWrappedBuild(one.id, "UTC");
  build.mockRestore();
  const body = await (
    await signedInAs(one).route("/", wrapped).request("/wrapped?timeZone=UTC")
  ).json();
  assert.equal(body.summary.totalPlays, 1);
  assert.match(body.error, /could not be collected/);
});

test("saving the playlist reports songs that are not in the Library", async () => {
  listen(one.id, Date.parse("2026-06-01T12:00:00Z"));
  await reports.processWrappedBuild(one.id, "UTC");
  const response = await signedInAs(one)
    .route("/", wrapped)
    .request("/wrapped/playlist", json({ timeZone: "UTC" }));
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /Library/);
});

test("local history stays scoped to the listener and the calendar year", () => {
  listen(one.id, period.start);
  listen(two.id, period.start);
  listen(one.id, period.end);
  assert.equal(history.readLocalWrappedHistory(one.id, period).length, 1);
});

test("plays imported from a media server keep their source", () => {
  db.prepare(
    "INSERT INTO play_events (user_id, track_id, title, artist, played_at, source, external_id, created_at) VALUES (?, 'navidrome:1', 'Song', 'Artist', ?, 'navidrome', '1', ?)",
  ).run(one.id, period.start, period.start);
  listen(one.id, period.start + 1);
  assert.deepEqual(
    history.readLocalWrappedHistory(one.id, period).map((play) => play.source),
    ["navidrome", "aurral"],
  );
});

test("a source that fails partway keeps the pages it already read", async () => {
  const play: WrappedPlay = {
    source: "listenbrainz",
    account: "one",
    id: "one",
    title: "Song",
    artist: "Artist",
    playedAt: period.start,
  };
  const result = await history.readWrappedSource("listenbrainz", async (page) => {
    if (page === 2) throw new Error("unavailable");
    return { plays: [play], more: true };
  });
  assert.equal(result.status.state, "partial");
  assert.equal(result.plays.length, 1);
});

test("ListenBrainz paging keeps listens that share the boundary second", async () => {
  const listenbrainz = await import("../../backend/services/apiClients/listenbrainz.ts");
  const end = Math.floor(period.end / 1000) - 1;
  const row = (timestamp: number) => ({
    listened_at: timestamp,
    recording_msid: String(timestamp),
    track_metadata: { track_name: "Song", artist_name: "Artist" },
  });
  vi.spyOn(listenbrainz, "listenbrainzRequest")
    .mockResolvedValueOnce({
      payload: { listens: Array.from({ length: 1000 }, (_, index) => row(end - index * 600)) },
    })
    .mockResolvedValueOnce({ payload: { listens: [row(end - 999 * 600), row(end - 1000 * 600)] } });
  const result = await history.readWrappedSource(
    "listenbrainz",
    history.listenbrainzWrappedReader("one", period),
  );
  const { mergeWrappedPlays } = await import("../../backend/services/wrapped/metrics.ts");
  assert.equal(mergeWrappedPlays(result.plays).length, 1001);
});

test("a cover's color favors its vivid area over a larger plain background", () => {
  const pixels = [
    ...Array.from({ length: 60 }, () => [12, 12, 12]),
    ...Array.from({ length: 30 }, () => [240, 40, 120]),
  ].flat();
  assert.equal(history.vividColor(Uint8Array.from(pixels)), "#f02878");
  assert.equal(history.vividColor(Uint8Array.from([12, 12, 12, 12, 12, 12])), "#0c0c0c");
});

test("artist photos resolve from the Library or metadata match and skip broken images", async () => {
  const images = await import("../../backend/services/imageService.ts");
  const proxy = await import("../../backend/services/imageProxyService.ts");
  const deezer = await import("../../backend/services/apiClients/deezer.ts");
  db.prepare(
    "INSERT INTO library_artists (identity_key, mbid, name, created_at, updated_at) VALUES ('artist', 'artist-mbid', 'ARTIST', 1, 1)",
  ).run();
  const photos = vi.spyOn(images, "getArtistImage").mockImplementation(async (mbid) => ({
    url: mbid === "artist-mbid" ? "https://img.test/artist.jpg" : "https://img.test/broken.jpg",
    images: [],
  }));
  const matches = await import("../../backend/services/artistMatch.ts");
  vi.spyOn(matches, "guessArtistMbid").mockResolvedValue("other-mbid");
  vi.spyOn(proxy, "warmPublicImageUrl").mockImplementation(async (url) =>
    url === "https://img.test/broken.jpg" ? null : "/api/image-proxy/cached.webp",
  );
  vi.spyOn(deezer, "deezerGetTrackPreview").mockResolvedValue(null);
  listen(one.id, period.start + 1000);
  db.prepare(
    "INSERT INTO play_events (user_id, track_id, title, artist, duration_ms, played_at, source, created_at) VALUES (?, 'other', 'Tune', 'Other', 180000, ?, 'native-player', ?)",
  ).run(one.id, period.start + 2000, period.start + 2000);

  const summary = await history.buildWrappedSummary(one.id, period);
  const artwork = Object.fromEntries(summary.topArtists.map((row) => [row.name, row.artwork]));

  assert.deepEqual(photos.mock.calls.map(([mbid]) => mbid).sort(), ["artist-mbid", "other-mbid"]);
  assert.equal(artwork.Artist, "https://img.test/artist.jpg");
  assert.equal(artwork.Other, null);
});

test("custom artwork set in the Library replaces the covers and colors in a recap", async () => {
  const store = await import("../../backend/services/libraryMediaStore.ts");
  const artwork = await import("../../backend/services/customArtworkService.ts");
  const deezer = await import("../../backend/services/apiClients/deezer.ts");
  const beats = await import("../../backend/services/wrapped/beats.ts");
  const { default: sharp } = await import("sharp");
  vi.spyOn(deezer, "deezerGetTrackPreview").mockResolvedValue(null);
  vi.spyOn(beats, "songBeats").mockResolvedValue(null);
  const artist = store.upsertLibraryArtist({ identityKey: "artist", name: "Artist" });
  const album = store.upsertLibraryAlbum({
    identityKey: "album",
    artistId: artist.id,
    title: "LP",
  });
  const track = store.upsertLibraryTrack({
    identityKey: "song",
    title: "Song",
    artistName: "Artist",
  });
  store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  store.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "lidarr",
    path: "/library/song.flac",
    available: true,
  });
  const image = (r: number, g: number, b: number) =>
    sharp({ create: { width: 24, height: 24, channels: 3, background: { r, g, b } } })
      .png()
      .toBuffer();
  const albumArt = await artwork.saveCustomArtworkUpload(
    "album",
    album.id,
    await image(240, 40, 120),
    "image/png",
  );
  listen(one.id, period.start + 1000);

  const before = await history.buildWrappedSummary(one.id, period);
  const albumUrl = artwork.buildCustomArtworkUrl("album", album.id, albumArt.updatedAt);
  assert.equal(before.topSongs[0]?.artwork, albumUrl);
  assert.equal(before.topAlbums[0]?.artwork, albumUrl);
  assert.match(before.topAlbums[0].color ?? "", /^#f028/);

  const trackArt = await artwork.saveCustomArtworkUpload(
    "track",
    track.id,
    await image(40, 200, 80),
    "image/png",
  );
  const after = await history.buildWrappedSummary(one.id, period);
  assert.equal(
    after.topSongs[0]?.artwork,
    artwork.buildCustomArtworkUrl("track", track.id, trackArt.updatedAt),
  );
  assert.equal(after.topAlbums[0]?.artwork, albumUrl);
});

test("ListenBrainz release MBIDs stay distinct from release-group MBIDs and resolve to the Library group", async () => {
  const listenbrainz = await import("../../backend/services/apiClients/listenbrainz.ts");
  const store = await import("../../backend/services/libraryMediaStore.ts");
  const deezer = await import("../../backend/services/apiClients/deezer.ts");
  const beats = await import("../../backend/services/wrapped/beats.ts");
  const { updateListenHistory } = await import("../../backend/services/listeningHistory.ts");
  vi.spyOn(deezer, "deezerGetTrackPreview").mockResolvedValue(null);
  vi.spyOn(beats, "songBeats").mockResolvedValue(null);

  const artistMbid = "11111111-1111-4111-8111-111111111111";
  const releaseMbid = "22222222-2222-4222-8222-222222222222";
  const groupMbid = "33333333-3333-4333-8333-333333333333";
  const recordingMbid = "44444444-4444-4444-8444-444444444444";

  const artist = store.upsertLibraryArtist({
    identityKey: `mbid:${artistMbid}`,
    mbid: artistMbid,
    name: "Artist",
  });
  const album = store.upsertLibraryAlbum({
    identityKey: `release:${releaseMbid}`,
    artistId: artist.id,
    mbid: releaseMbid,
    releaseGroupMbid: groupMbid,
    title: "Edition Title",
  });
  const track = store.upsertLibraryTrack({
    identityKey: `recording:${recordingMbid}`,
    mbid: recordingMbid,
    title: "Song",
    artistName: "Artist",
  });
  store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  store.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "aurral",
    path: "/library/artist/edition/song.flac",
    available: true,
  });

  updateListenHistory(one.id, { listenbrainz: "listener-one" });
  vi.spyOn(listenbrainz, "listenbrainzRequest").mockResolvedValue({
    payload: {
      listens: [
        {
          listened_at: Math.floor((period.start + 1000) / 1000),
          recording_msid: "msid-1",
          track_metadata: {
            track_name: "Song",
            artist_name: "Artist",
            release_name: "Different Edition Title",
            additional_info: {
              recording_mbid: recordingMbid,
              artist_mbids: [artistMbid],
              release_mbid: releaseMbid,
            },
          },
        },
        {
          listened_at: Math.floor((period.start + 600_000) / 1000),
          recording_msid: "msid-2",
          track_metadata: {
            track_name: "Unowned Song",
            artist_name: "Other Artist",
            release_name: "Unowned Edition",
            additional_info: {
              release_mbid: "55555555-5555-4555-8555-555555555555",
            },
          },
        },
      ],
    },
  });

  const summary = await history.buildWrappedSummary(one.id, period);
  const ownedAlbum = summary.topAlbums.find((entry) => entry.name === "Different Edition Title");
  const unownedAlbum = summary.topAlbums.find((entry) => entry.name === "Unowned Edition");
  assert.equal(ownedAlbum?.mbid, groupMbid);
  assert.equal(unownedAlbum?.mbid, null);
});

test("Wrapped and topPlays credit Various Artists plays to track performers while keeping one compilation album", async () => {
  const store = await import("../../backend/services/libraryMediaStore.ts");
  const { topPlaysOf } = await import("../../backend/services/wrapped/topPlays.ts");
  const vaMbid = "89ad4ac3-39f7-470e-963a-56509c546377";
  const blueSwedeMbid = "f98a61b4-0000-4000-8000-000000000001";
  const redboneMbid = "f98a61b4-0000-4000-8000-000000000002";
  const albumMbid = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const recordingMbid1 = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
  const recordingMbid2 = "cccccccc-cccc-4ccc-8ccc-ccccccccccc2";
  const va = store.upsertLibraryArtist({
    identityKey: `mbid:${vaMbid}`,
    mbid: vaMbid,
    name: "Various Artists",
  });
  const album = store.upsertLibraryAlbum({
    identityKey: `release-group:${albumMbid}`,
    releaseGroupMbid: albumMbid,
    artistId: va.id,
    title: "Awesome Mix",
    albumArtist: "Various Artists",
  });
  const track1 = store.upsertLibraryTrack({
    identityKey: `recording:${recordingMbid1}`,
    mbid: recordingMbid1,
    title: "Hooked on a Feeling",
    artistName: "Blue Swede",
    artistMbid: blueSwedeMbid,
  });
  const track2 = store.upsertLibraryTrack({
    identityKey: `recording:${recordingMbid2}`,
    mbid: recordingMbid2,
    title: "Come and Get Your Love",
    artistName: "Redbone",
    artistMbid: redboneMbid,
  });
  for (const [index, track] of [track1, track2].entries()) {
    store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: index + 1 });
    store.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "aurral",
      path: `/library/Various Artists/Awesome Mix/0${index + 1}.flac`,
      available: true,
    });
  }

  db.prepare(
    `INSERT INTO play_events
      (user_id, track_id, title, artist, album, artist_mbid, album_mbid, track_mbid, played_at, source, created_at)
     VALUES (?, 't1', 'Hooked on a Feeling', 'Various Artists', 'Awesome Mix', ?, ?, ?, ?, 'aurral', ?),
            (?, 't2', 'Come and Get Your Love', 'Various Artists', 'Awesome Mix', ?, ?, ?, ?, 'aurral', ?)`,
  ).run(
    one.id,
    vaMbid,
    albumMbid,
    recordingMbid1,
    period.start + 1000,
    period.start + 1000,
    one.id,
    vaMbid,
    albumMbid,
    recordingMbid2,
    period.start + 2000,
    period.start + 2000,
  );

  const summary = await history.buildWrappedSummary(one.id, period);
  assert.deepEqual(
    summary.topArtists.map((artist) => [artist.name, artist.mbid]),
    [
      ["Blue Swede", blueSwedeMbid],
      ["Redbone", redboneMbid],
    ],
  );
  assert.equal(summary.uniqueAlbums, 1);
  assert.equal(summary.topAlbums[0]?.name, "Awesome Mix");
  assert.equal(summary.topAlbums[0]?.artist, "Various Artists");
  assert.equal(summary.topAlbums[0]?.songs, 2);

  const stats = topPlaysOf(one.id, period.start + 5000);
  assert.deepEqual(
    stats.artists.map((artist) => [artist.name, artist.mbid]),
    [
      ["Blue Swede", blueSwedeMbid],
      ["Redbone", redboneMbid],
    ],
  );
  assert.equal(stats.albums.length, 1);
  assert.equal(stats.albums[0]?.title, "Awesome Mix");
  assert.equal(stats.albums[0]?.artist, "Various Artists");

  db.prepare("DELETE FROM play_events WHERE user_id = ?").run(one.id);
  db.prepare(
    `INSERT INTO play_events
      (user_id, track_id, title, artist, album, artist_mbid, track_mbid, played_at, source, created_at)
     VALUES (?, 't1', 'Hooked on a Feeling', 'Blue Swede', 'Awesome Mix', ?, ?, ?, 'aurral', ?),
            (?, 't2', 'Come and Get Your Love', 'Redbone', 'Awesome Mix', ?, ?, ?, 'aurral', ?)`,
  ).run(
    one.id,
    blueSwedeMbid,
    recordingMbid1,
    period.start + 1000,
    period.start + 1000,
    one.id,
    redboneMbid,
    recordingMbid2,
    period.start + 2000,
    period.start + 2000,
  );
  const performerCreditedStats = topPlaysOf(one.id, period.start + 5000);
  assert.equal(performerCreditedStats.albums.length, 1);
  assert.equal(performerCreditedStats.albums[0]?.title, "Awesome Mix");
  assert.equal(performerCreditedStats.albums[0]?.artist, "Various Artists");

  db.prepare("DELETE FROM play_events WHERE user_id = ?").run(one.id);
  db.prepare(
    `INSERT INTO play_events
      (user_id, track_id, title, artist, album, album_key, artist_mbid, track_mbid, played_at, source, created_at)
     VALUES (?, 't1', 'Hooked on a Feeling', 'Blue Swede', 'Awesome Mix', ?, ?, ?, ?, 'aurral', ?),
            (?, 't2', 'Come and Get Your Love', 'Redbone', 'Awesome Mix', NULL, ?, ?, ?, 'aurral', ?)`,
  ).run(
    one.id,
    album.identity_key,
    blueSwedeMbid,
    recordingMbid1,
    period.start + 1000,
    period.start + 1000,
    one.id,
    redboneMbid,
    recordingMbid2,
    period.start + 2000,
    period.start + 2000,
  );
  const mixedStats = topPlaysOf(one.id, period.start + 5000);
  assert.equal(mixedStats.albums.length, 1);
  assert.equal(mixedStats.albums[0]?.title, "Awesome Mix");
  assert.equal(mixedStats.albums[0]?.artist, "Various Artists");
  assert.equal(mixedStats.stats?.albumPlayRate, 1);
  assert.equal(mixedStats.stats?.discoveryRate, 1);
  assert.equal(mixedStats.stats?.uniqueTracks, 2);
  assert.equal(mixedStats.stats?.heatmap?.length, 168);
});
