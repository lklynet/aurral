import assert from "node:assert/strict";
import * as v from "valibot";
import { trackTasteKey } from "../../lib/tasteProfile.ts";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";

import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { requireFixture } from "../playlists/fixtures.ts";
import { stubFetch } from "../helpers/stubFetch.ts";

const [isolatedState, playEvents, scrobbleStore] = await setupIsolatedBackend(
  "play-events",
  () => import("../../backend/services/playEventService.ts"),
  () => import("../../backend/services/scrobbleConnectionStore.ts"),
);
const { db } = await import("../../backend/config/db-sqlite.ts");
const media = await import("../../backend/services/libraryMediaStore.ts");
const taste = await import("../../backend/services/tasteExclusions.ts");
const { logger } = await import("../../backend/services/logger.ts");

beforeEach(() => {
  resetDatabase(db);
  db.prepare("INSERT INTO users (username, password_hash) VALUES (?, ?)").run("listener", "test");
});

afterAll(async () => cleanupIsolatedState(isolatedState));

test("records local plays and aggregates artists without provider access", () => {
  const first = playEvents.recordPlayEvent(1, {
    trackId: "song:one",
    title: "One",
    artist: "Artist A",
    album: "Album",
    albumKey: "history-album",
    durationMs: 180000,
    playedAt: 1700000000,
    source: "subsonic",
  });
  assert.ok(first != null);
  playEvents.recordPlayEvent(1, {
    trackId: "song:two",
    title: "Two",
    artist: "Artist A",
    playedAt: 1700000001,
    source: "native-player",
  });

  assert.equal(first.playedAt, 1700000000000);
  assert.equal(playEvents.getPlayHistory(1).length, 2);
  assert.deepEqual(playEvents.getTopPlayedArtists(1)[0], {
    artistName: "Artist A",
    mbid: null,
    playcount: 2,
    lastPlayedAt: 1700000001000,
  });
  assert.deepEqual(
    db
      .prepare<
        unknown[],
        {
          album_key: import("../../backend/db/rows.ts").PlayAlbumStatsRow["album_key"];
          play_count: import("../../backend/db/rows.ts").PlayAlbumStatsRow["play_count"];
        }
      >("SELECT album_key, play_count FROM play_album_stats WHERE user_id = ?")
      .all(1),
    [{ album_key: "history-album", play_count: 1 }],
  );

  playEvents.recordPlayEvent(1, {
    trackId: "song:three",
    title: "Three",
    artist: "Artist B",
    playedAt: Date.now(),
    source: "native-player",
  });
  const month = 30 * 24 * 60 * 60 * 1000;
  assert.equal(playEvents.getTopPlayedArtists(1, { limit: 1 })[0]?.artistName, "Artist A");
  assert.equal(
    playEvents.getTopPlayedArtists(1, { limit: 1, halfLifeMs: month })[0]?.artistName,
    "Artist B",
  );
});

test("taste exclusions affect only future recommendations for the listener who set them", async () => {
  const { readLocalWrappedHistory } = await import("../../backend/services/wrapped/history.ts");
  const { wrappedPeriod } = await import("../../backend/services/wrapped/metrics.ts");
  const userId = db
    .prepare<[], { id: number }>("SELECT id FROM users WHERE username = 'listener'")
    .get()!.id;
  const other = Number(
    db.prepare("INSERT INTO users (username, password_hash) VALUES ('other', 'test')").run()
      .lastInsertRowid,
  );
  const song = { trackId: "123", artist: "Artist", title: "Song", playedAt: 1700000000000 };
  const playlistKey = "playlist:shared";
  const key = trackTasteKey("ARTIST", "song")!;
  const play = (from?: string) =>
    playEvents.recordPlayEvent(userId, { ...song, playlistKey: from });
  play(playlistKey);
  taste.setTasteExclusion(userId, playlistKey, true);
  play(playlistKey);
  play();
  assert.equal(playEvents.getTopPlayedArtists(userId)[0]?.playcount, 2);
  taste.setTasteExclusion(userId, key, true);
  taste.setTasteExclusion(userId, playlistKey, false);
  play(playlistKey);
  playEvents.recordPlayEvent(userId, { ...song, trackId: "song:123", source: "subsonic" });
  playEvents.recordPlayEvent(other, { ...song, playlistKey });
  assert.equal(playEvents.getTopPlayedArtists(other)[0]?.playcount, 1);
  assert.deepEqual(taste.tasteExclusions(userId), [key]);
  taste.setTasteExclusion(userId, key, false);
  play();
  assert.equal(playEvents.getTopPlayedArtists(userId)[0]?.playcount, 3);
  assert.equal(playEvents.getPlayHistory(userId).length, 6);
  assert.equal(readLocalWrappedHistory(userId, wrappedPeriod(2023, "UTC")).length, 6);
});

test("a delivered scrobble cannot feed an excluded play back into Discover", async (t: import("vite-plus/test").TestContext) => {
  const userId = db
    .prepare<[], { id: number }>("SELECT id FROM users WHERE username = 'listener'")
    .get()!.id;
  const connection = requireFixture(
    scrobbleStore.scrobbleConnectionStore.saveConnection(userId, "listenbrainz", {
      token: "session-token",
      displayName: "listener",
    }),
  );
  taste.setTasteExclusion(userId, "flow:night", true);
  const event = requireFixture(
    playEvents.recordPlayEvent(userId, {
      playlistKey: "flow:night",
      trackId: "song:one",
      title: "One",
      artist: "Artist A",
    }),
  );
  const totals = (account: string, playcount: number) =>
    taste.adjustScrobbleCounts(userId, "listenbrainz", account, [
      { artistName: "Artist A", mbid: null, playcount },
    ]);
  assert.equal(totals("listener", 1).length, 1);
  stubFetch(t, () => new Response("{}", { status: 200 }));
  await playEvents.deliverPlayEvent({
    eventId: event.id,
    userId,
    provider: "listenbrainz",
    connectionRevision: requireFixture(connection.connectionRevision),
  });
  assert.deepEqual(totals("listener", 1), []);
  assert.equal(totals("listener", 4)[0]?.playcount, 3);
  assert.equal(totals("other", 4)[0]?.playcount, 4);
});

test("pins each scrobble delivery to the connection active when the play was recorded", async () => {
  const userId = db
    .prepare<unknown[], { id: import("../../backend/db/rows.ts").UsersRow["id"] }>(
      "SELECT id FROM users WHERE username = ?",
    )
    .get("listener")!.id;
  const connection = scrobbleStore.scrobbleConnectionStore.saveConnection(userId, "listenbrainz", {
    token: "session-token",
    displayName: "listener",
  });
  assert.ok(connection != null);
  const event = playEvents.recordPlayEvent(userId, {
    trackId: "song:one",
    title: "One",
    artist: "Artist A",
  });
  assert.ok(event != null);
  const row = requireFixture(
    db
      .prepare<[], { payload: string }>("SELECT payload FROM jobs WHERE queue = 'play-events'")
      .get(),
  );

  assert.equal(JSON.parse(row.payload).eventId, event.id);
  assert.equal(JSON.parse(row.payload).connectionRevision, connection.connectionRevision);

  const info = vi.spyOn(logger, "info").mockImplementation(() => {});
  const delivery = v.parse(playEvents.playEventDeliverySchema, JSON.parse(row.payload));
  const skipped = () =>
    info.mock.calls
      .filter(([category, message]) => category === "scrobbling" && /was not sent/.test(message))
      .map(([, , data]) => data);
  const because = (...reasons: string[]) =>
    reasons.map((reason) => ({ eventId: event.id, userId, reason }));

  scrobbleStore.scrobbleConnectionStore.saveConnection(userId, "listenbrainz", {
    token: connection.token,
    displayName: "listener",
  });
  await playEvents.deliverPlayEvent(delivery);
  assert.deepEqual(skipped(), because("the connection was saved again after the play"));

  scrobbleStore.scrobbleConnectionStore.deleteConnection(userId, "listenbrainz");
  await playEvents.deliverPlayEvent(delivery);
  assert.deepEqual(
    skipped(),
    because(
      "the connection was saved again after the play",
      "the connection is gone or incomplete",
    ),
  );

  db.prepare("DELETE FROM play_events WHERE id = ?").run(event.id);
  await playEvents.deliverPlayEvent(delivery);
  assert.deepEqual(
    skipped(),
    because(
      "the connection was saved again after the play",
      "the connection is gone or incomplete",
      "the play no longer exists",
    ),
  );
});

test("a Library play credits the song's own artists and the release it was played from", async (t: import("vite-plus/test").TestContext) => {
  const VARIOUS_ARTISTS = "89ad4ac3-39f7-470e-963a-56509c546377";
  const RELEASE_GROUP = "b942e690-bcc2-4bb2-a1b7-a779b20ad406";
  const RELEASE = "5c0b54fe-d8ad-46aa-a29e-25c2077fc835";
  const credits = [
    ["Lead Artist", "11111111-1111-4111-8111-111111111111"],
    ["Second Artist", "22222222-2222-4222-8222-222222222222"],
    ["Third Artist", "33333333-3333-4333-8333-333333333333"],
  ];
  const artist = media.upsertLibraryArtist({
    identityKey: `mbid:${VARIOUS_ARTISTS}`,
    mbid: VARIOUS_ARTISTS,
    name: "Various Artists",
  });
  const album = media.upsertLibraryAlbum({
    identityKey: `release-group:${RELEASE_GROUP}`,
    mbid: RELEASE,
    releaseGroupMbid: RELEASE_GROUP,
    artistId: artist.id,
    title: "The Compilation",
  });
  const track = media.upsertLibraryTrack({
    identityKey: "recording:compilation-song",
    title: "Compilation Song",
    artistName: "Lead Artist, Second Artist, Third Artist",
    metadata: {
      tags: {
        artists: credits.map(([name]) => name),
        mbArtistId: credits.map(([, mbid]) => mbid),
      },
    },
  });
  media.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  const userId = requireFixture(
    db.prepare<[], { id: number }>("SELECT id FROM users WHERE username = 'listener'").get(),
  ).id;
  scrobbleStore.scrobbleConnectionStore.saveConnection(userId, "koito", {
    token: "koito-token",
    baseUrl: "http://koito.local:4110",
  });
  const submitted: { listen_type: string; info: unknown }[] = [];
  stubFetch(t, (_url, init) => {
    const body = v.parse(
      v.object({
        listen_type: v.string(),
        payload: v.tuple([
          v.object({ track_metadata: v.object({ additional_info: v.unknown() }) }),
        ]),
      }),
      JSON.parse(String(init?.body)),
    );
    submitted.push({
      listen_type: body.listen_type,
      info: body.payload[0].track_metadata.additional_info,
    });
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  });
  const play = {
    title: "Compilation Song",
    artist: "Lead Artist, Second Artist, Third Artist",
    album: "The Compilation",
    artistMbid: VARIOUS_ARTISTS,
    albumMbid: RELEASE_GROUP,
  };

  playEvents.recordPlayEvent(userId, { ...play, trackId: String(track.id), albumId: album.id });
  const job = requireFixture(
    db
      .prepare<[], { payload: string }>("SELECT payload FROM jobs WHERE queue = 'play-events'")
      .get(),
  );
  await playEvents.deliverPlayEvent(
    v.parse(playEvents.playEventDeliverySchema, JSON.parse(job.payload)),
  );
  await playEvents.sendNowPlaying(userId, {
    ...play,
    trackId: "song:recording%3Acompilation-song",
    albumId: `album:${encodeURIComponent(album.identity_key)}`,
  });

  const expected = {
    submission_client: "Aurral",
    release_mbid: RELEASE,
    release_group_mbid: RELEASE_GROUP,
    artist_mbids: credits.map(([, mbid]) => mbid),
    artist_names: credits.map(([name]) => name),
  };
  assert.deepEqual(submitted, [
    { listen_type: "single", info: expected },
    { listen_type: "playing_now", info: expected },
  ]);
});

test("one unreadable user entry keeps every other user's scrobble connections", () => {
  const { scrobbleConnectionStore } = scrobbleStore;
  scrobbleConnectionStore.saveConnection(1, "koito", {
    token: "first-token",
    baseUrl: "https://koito.example",
  });
  const stored = db
    .prepare<[], { value: string }>("SELECT value FROM settings WHERE key = 'scrobbleConnections'")
    .get();
  db.prepare("UPDATE settings SET value = ? WHERE key = 'scrobbleConnections'").run(
    JSON.stringify({ ...JSON.parse(stored!.value), 2: null }),
  );

  assert.equal(scrobbleConnectionStore.getConnection(1, "koito")?.token, "first-token");
  scrobbleConnectionStore.saveConnection(3, "listenbrainz", { token: "third-token" });
  assert.equal(scrobbleConnectionStore.getConnection(1, "koito")?.token, "first-token");
  assert.equal(scrobbleConnectionStore.getConnection(3, "listenbrainz")?.token, "third-token");
});

test("now playing reaches a linked scrobbler without recording a play", async (t: import("vite-plus/test").TestContext) => {
  const originalFetch = globalThis.fetch;
  const bodies = new Map<string, string>();
  globalThis.fetch = async (url, options) => {
    bodies.set(new URL(String(url)).host, String(options?.body));
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
  t.onTestFinished(() => {
    globalThis.fetch = originalFetch;
  });
  const { scrobbleConnectionStore } = scrobbleStore;
  scrobbleConnectionStore.saveConnection(1, "listenbrainz", { token: "listenbrainz-token" });

  await playEvents.sendNowPlaying(1, { trackId: "song:one", title: "One", artist: "Artist A" });

  const listenbrainz = v.parse(
    v.object({ listen_type: v.string(), payload: v.array(v.looseObject({})) }),
    JSON.parse(requireFixture(bodies.get("api.listenbrainz.org"))),
  );
  assert.equal(listenbrainz.listen_type, "playing_now");
  assert.equal("listened_at" in requireFixture(listenbrainz.payload[0]), false);
  assert.equal(playEvents.getPlayHistory(1).length, 0);
  assert.equal(
    db.prepare<[], { count: number }>("SELECT COUNT(*) AS count FROM jobs").get()?.count,
    0,
  );
});

test("a ListenBrainz connection with a custom server sends listens and now playing there", async (t: import("vite-plus/test").TestContext) => {
  const originalFetch = globalThis.fetch;
  const bodies = new Map<string, string[]>();
  globalThis.fetch = async (url, options) => {
    const host = new URL(String(url)).host;
    bodies.set(host, [...(bodies.get(host) ?? []), String(options?.body)]);
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
  t.onTestFinished(() => {
    globalThis.fetch = originalFetch;
  });
  const { scrobbleConnectionStore } = scrobbleStore;
  const userId = requireFixture(
    db.prepare<[], { id: number }>("SELECT id FROM users WHERE username = 'listener'").get(),
  ).id;
  scrobbleConnectionStore.saveConnection(userId, "listenbrainz", {
    token: "listenbrainz-token",
    baseUrl: "http://listenbrainz.local:8080",
  });

  playEvents.recordPlayEvent(userId, { trackId: "song:one", title: "One", artist: "Artist A" });
  const job = requireFixture(
    db
      .prepare<[], { payload: string }>("SELECT payload FROM jobs WHERE queue = 'play-events'")
      .get(),
  );
  await playEvents.deliverPlayEvent(
    v.parse(playEvents.playEventDeliverySchema, JSON.parse(job.payload)),
  );
  await playEvents.sendNowPlaying(userId, {
    trackId: "song:one",
    title: "One",
    artist: "Artist A",
  });

  assert.equal(bodies.has("api.listenbrainz.org"), false);
  const listenTypes = requireFixture(bodies.get("listenbrainz.local:8080")).map(
    (body) =>
      v.parse(
        v.object({ listen_type: v.string(), payload: v.array(v.looseObject({})) }),
        JSON.parse(body),
      ).listen_type,
  );
  assert.deepEqual(listenTypes, ["single", "playing_now"]);
});

test("a scrobble shows as now playing only when the app never said what is playing", async () => {
  const NOW = Date.UTC(2026, 10, 5, 12);
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  const userId = Number(
    db.prepare("INSERT INTO users (username, password_hash) VALUES (?, ?)").run("phone", "test")
      .lastInsertRowid,
  );
  const { localNowPlaying } = await import("../../backend/services/localNowPlaying.ts");
  const scrobble = (title: string, playedAt: number) =>
    playEvents.showScrobbleAsNowPlaying(
      userId,
      requireFixture(
        playEvents.recordPlayEvent(userId, {
          trackId: `song:${title}`,
          title,
          artist: "Radiohead",
          durationMs: 60_000,
          playedAt,
          source: "subsonic",
        }),
      ),
      null,
    );
  const nowPlaying = () => localNowPlaying(userId)?.title ?? null;

  scrobble("Airbag", NOW - 61_000);
  assert.equal(nowPlaying(), null);
  scrobble("Nude", NOW);
  assert.equal(nowPlaying(), "Nude");
  scrobble("Reckoner", NOW);
  assert.equal(nowPlaying(), "Reckoner");
  await playEvents.sendNowPlaying(userId, { title: "Lucky", artist: "Radiohead" });
  scrobble("Reckoner", NOW);
  assert.equal(nowPlaying(), "Lucky");
});

test("a Koito connection without a server URL is not connected, so its plays never reach the public ListenBrainz", () => {
  const { scrobbleConnectionStore } = scrobbleStore;
  for (const baseUrl of [null, "invalid", "ftp://koito.local"]) {
    scrobbleConnectionStore.saveConnection(1, "koito", { token: "koito-token", baseUrl });

    assert.equal(scrobbleConnectionStore.getConnection(1, "koito"), null);
    assert.deepEqual(scrobbleConnectionStore.getConnections(1), {});
    assert.equal(scrobbleConnectionStore.getPublicStatus(1).koito.connected, false);
  }
  scrobbleConnectionStore.saveConnection(1, "koito", {
    token: "koito-token",
    baseUrl: "http://koito.local:4110",
  });
  assert.equal(
    scrobbleConnectionStore.getConnection(1, "koito")?.baseUrl,
    "http://koito.local:4110",
  );
});

test("now playing strips Various Artists MBID even when legacy track metadata tags carry it", async (t: import("vite-plus/test").TestContext) => {
  const store = await import("../../backend/services/libraryMediaStore.ts");
  const vaMbid = "89ad4ac3-39f7-470e-963a-56509c546377";
  const va = store.upsertLibraryArtist({
    identityKey: `mbid:${vaMbid}`,
    mbid: vaMbid,
    name: "Various Artists",
  });
  const album = store.upsertLibraryAlbum({
    identityKey: "release-group:eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    releaseGroupMbid: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    artistId: va.id,
    title: "Compilation",
    albumArtist: "Various Artists",
  });
  const track = store.upsertLibraryTrack({
    identityKey: "recording:ffffffff-ffff-4fff-8fff-ffffffffffff",
    title: "VA Track",
    artistName: "Performer",
    metadata: { tags: { mbArtistId: [vaMbid] } },
  });
  store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });

  const originalFetch = globalThis.fetch;
  const bodies = new Map<string, string>();
  globalThis.fetch = async (url, options) => {
    bodies.set(new URL(String(url)).host, String(options?.body));
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
  t.onTestFinished(() => {
    globalThis.fetch = originalFetch;
  });
  scrobbleStore.scrobbleConnectionStore.saveConnection(1, "listenbrainz", {
    token: "listenbrainz-token",
  });

  await playEvents.sendNowPlaying(1, {
    trackId: `song:${track.id}`,
    title: "VA Track",
    artist: "Performer",
    album: "Compilation",
    albumKey: album.identity_key,
    artistMbid: vaMbid,
  });

  const sent = JSON.parse(requireFixture(bodies.get("api.listenbrainz.org"))) as {
    payload: { track_metadata: { additional_info?: { artist_mbids?: string[] } } }[];
  };
  assert.equal(sent.payload[0]?.track_metadata.additional_info?.artist_mbids, undefined);

  bodies.clear();
  const userId = Number(
    db.prepare("INSERT INTO users (username, password_hash) VALUES (?, ?)").run("va-scrobble", "pw")
      .lastInsertRowid,
  );
  scrobbleStore.scrobbleConnectionStore.saveConnection(userId, "listenbrainz", {
    token: "listenbrainz-token",
  });
  const persisted = db
    .prepare(
      `INSERT INTO play_events
         (user_id, track_id, title, artist, album, artist_mbid, played_at, source, created_at)
       VALUES (?, 'song:old', 'Old VA Song', 'Performer', 'Unmatched Comp', ?, ?, 'aurral', ?)`,
    )
    .run(userId, vaMbid, Date.now(), Date.now());
  const connection = requireFixture(
    scrobbleStore.scrobbleConnectionStore.getConnection(userId, "listenbrainz"),
  );
  await playEvents.deliverPlayEvent({
    eventId: Number(persisted.lastInsertRowid),
    userId,
    provider: "listenbrainz",
    connectionRevision: requireFixture(connection.connectionRevision),
  });
  const delivered = JSON.parse(requireFixture(bodies.get("api.listenbrainz.org"))) as {
    payload: { track_metadata: { additional_info?: { artist_mbids?: string[] } } }[];
  };
  assert.equal(delivered.payload[0]?.track_metadata.additional_info?.artist_mbids, undefined);

  const performerMbid = "11111111-1111-4111-8111-111111111111";
  db.prepare(
    `INSERT INTO play_events
       (user_id, track_id, title, artist, album, artist_mbid, played_at, source, created_at)
     VALUES (?, 'song:real', 'Real Song', 'Performer', 'Solo Album', ?, ?, 'aurral', ?),
            (?, 'song:va', 'VA Only', 'Various Artists', 'Comp', ?, ?, 'aurral', ?)`,
  ).run(userId, performerMbid, Date.now(), Date.now(), userId, vaMbid, Date.now(), Date.now());
  assert.deepEqual(
    playEvents.getTopPlayedArtists(userId).map((row) => [row.artistName, row.mbid, row.playcount]),
    [["Performer", performerMbid, 2]],
  );
});
