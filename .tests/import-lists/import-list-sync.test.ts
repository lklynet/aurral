import { seedPlaylistOwner } from "../helpers/userFixtures.ts";
import { requireFixture } from "../playlists/fixtures.ts";
import { test, beforeEach, afterAll, afterEach, vi, type MockInstance } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { dbOps },
  { flowPlaylistConfig, invalidateFlowPlaylistConfigCache },
  { spotifyConnectionStore },
  { spotifyClient },
  { logger },
  { downloadWorker },
  { downloadTracker },
  { syncStaticPlaylistImport },
  { processSystemTask },
] = await setupIsolatedBackend(
  "import-list-sync",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/spotify/spotifyConnectionStore.ts"),
  () => import("../../backend/services/spotify/spotifyClient.ts"),
  () => import("../../backend/services/logger.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/importLists/importListSync.ts"),
  () => import("../../backend/services/systemTaskWorker.ts"),
);

const DAY_MS = 24 * 60 * 60 * 1000;
const originalFetch = globalThis.fetch;
const originalStart = downloadWorker.start;
const lastSyncAt = Date.now() - 3 * DAY_MS;
const oldTrack = { artistName: "Old Artist", trackName: "Old Song", albumName: "Old Album" };

const databaseChanges = () =>
  requireFixture(db.prepare<[], { changes: number }>("SELECT total_changes() AS changes").get())
    .changes;
const runScheduledSync = () => processSystemTask({ kind: "import-list-sync" });
const importLogs = (mock: MockInstance<typeof logger.warn>): { playlistId?: string }[] =>
  mock.mock.calls.filter((call) => call[0] === "playlist-import").map((call) => call[2] ?? {});

const createSyncedPlaylist = (
  name: string,
  ownerUserId: number,
  provider: string,
  externalId: string,
) =>
  flowPlaylistConfig.createStaticPlaylist({
    name,
    ownerUserId,
    tracks: [oldTrack],
    importSource: {
      provider,
      externalId,
      syncEnabled: true,
      syncIntervalHours: 24,
      lastSyncAt,
    },
  });

const connectSpotify = (userId: number, accessToken: string) =>
  spotifyConnectionStore.saveConnection(userId, {
    accessToken,
    refreshToken: `${accessToken}-refresh`,
    expiresAt: Date.now() + DAY_MS,
  });

const jsonResponse = (body: unknown, status: number = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const playlistPage = (externalId: string | null) => ({
  items: [
    {
      item: {
        type: "track",
        name: `Song from ${externalId}`,
        artists: [{ name: "New Artist" }],
        album: { name: "New Album" },
      },
    },
  ],
  next: null,
  total: 1,
  offset: 0,
});

const SPOTIFY_HOSTS = new Set(["api.spotify.com", "relay.example.test"]);

const stubSpotify = (
  respond: (request: { url: string; token: string }) => Response | Promise<Response>,
) => {
  const requests: { url: string; token: string }[] = [];
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) === "https://data.aurral.org/spotify/renew") {
      return jsonResponse({
        url: "https://relay.example.test/renew",
        clientId: "client",
        redirectUrl: "https://app.example.test/callback",
      });
    }
    if (!SPOTIFY_HOSTS.has(new URL(String(url)).hostname)) return originalFetch(url, init);
    const request = {
      url: String(url),
      token: (new Headers(init.headers).get("Authorization") ?? "").replace(/^Bearer /, ""),
    };
    requests.push(request);
    // Pacing has its own tests, so requests here do not wait for a turn.
    db.exec("DELETE FROM spotify_request_pace");
    return respond(request);
  };
  return requests;
};

const playlistItemsId = (url: string) => url.match(/\/playlists\/([^/]+)\/items/)?.[1] || null;

beforeEach(() => {
  resetDatabase(db);
  db.exec("DELETE FROM spotify_request_pace");
  seedPlaylistOwner(db, 7);
  seedPlaylistOwner(db, 8);
  dbOps.updateSettings({
    integrations: {},
    onboardingComplete: true,
    flows: [],
    staticPlaylists: [],
    playlistWorker: { concurrency: 1 },
  });
  invalidateFlowPlaylistConfigCache();
  downloadTracker.clearAll();
  spotifyClient.clearPlaylistTrackCache();
  downloadWorker.start = async () => {};
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  downloadWorker.start = originalStart;
  downloadWorker.stop();
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("disconnected providers pause synced playlists without touching them until Spotify reconnects", async () => {
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
  const error = vi.spyOn(logger, "error").mockImplementation(() => {});
  vi.spyOn(logger, "info").mockImplementation(() => {});
  const requests = stubSpotify(({ url }) => jsonResponse(playlistPage(playlistItemsId(url))));
  const spotifyPlaylists = [
    createSyncedPlaylist("2024", 7, "spotify-playlist", "spotify-2024"),
    createSyncedPlaylist("2025", 7, "spotify-playlist", "spotify-2025"),
  ];
  const listenbrainzPlaylist = createSyncedPlaylist(
    "Weekly Jams",
    7,
    "listenbrainz-createdfor",
    "weekly-jams",
  );
  const before = databaseChanges();

  await runScheduledSync();

  assert.equal(databaseChanges(), before);
  assert.deepEqual([...requests], []);
  assert.deepEqual(importLogs(error), []);
  assert.deepEqual(importLogs(warn), [
    { provider: "Spotify", ownerUserId: 7, playlistCount: 2 },
    { provider: "ListenBrainz", ownerUserId: 7, playlistCount: 1 },
  ]);
  for (const playlist of [...spotifyPlaylists, listenbrainzPlaylist]) {
    const stored = flowPlaylistConfig.getStaticPlaylist(playlist.id);
    assert.ok(stored != null);
    assert.ok(stored.importSource != null);
    assert.equal(stored.importSource.lastSyncAt, lastSyncAt);
    assert.ok(stored.importSource != null);
    assert.equal(stored.importSource.lastSyncError, null);
    assert.deepEqual(
      stored.tracks.map((track) => track.trackName),
      ["Old Song"],
    );
  }

  await assert.rejects(
    syncStaticPlaylistImport({
      playlistId: requireFixture(spotifyPlaylists[0]).id,
      user: { id: 7 },
      force: true,
    }),
    (rejection: { statusCode?: number; message: string }) =>
      rejection.statusCode === 401 && /Spotify is not connected/.test(rejection.message),
  );

  connectSpotify(7, "reconnected-token");
  warn.mockClear();
  error.mockClear();
  await runScheduledSync();

  assert.deepEqual(
    requests
      .map(({ url }) => playlistItemsId(url))
      .filter(Boolean)
      .sort(),
    ["spotify-2024", "spotify-2025"],
  );
  assert.deepEqual(importLogs(error), []);
  assert.deepEqual(importLogs(warn), [
    { provider: "ListenBrainz", ownerUserId: 7, playlistCount: 1 },
  ]);
  for (const playlist of spotifyPlaylists) {
    const stored = flowPlaylistConfig.getStaticPlaylist(playlist.id);
    assert.ok(stored != null);
    assert.ok(stored.importSource != null);
    assert.ok(stored.importSource.lastSyncAt != null);
    assert.ok(stored.importSource.lastSyncAt > lastSyncAt);
    assert.ok(stored.importSource != null);
    assert.equal(stored.importSource.lastSyncError, null);
    assert.ok(playlist.importSource != null);
    assert.deepEqual(
      stored.tracks.map((track) => track.trackName),
      [`Song from ${playlist.importSource.externalId}`],
    );
  }
  assert.equal(
    requireFixture(flowPlaylistConfig.getStaticPlaylist(listenbrainzPlaylist.id)!.importSource)
      .lastSyncAt,
    lastSyncAt,
  );
});

test("a Spotify rejection pauses that owner's remaining playlists until Spotify accepts them again", async () => {
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
  const error = vi.spyOn(logger, "error").mockImplementation(() => {});
  vi.spyOn(logger, "info").mockImplementation(() => {});
  connectSpotify(7, "revoked-token");
  connectSpotify(8, "working-token");
  let spotifyAcceptsEveryToken = false;
  const requests = stubSpotify(({ url, token }) => {
    if (token === "working-token" || spotifyAcceptsEveryToken) {
      return jsonResponse(playlistPage(playlistItemsId(url)));
    }
    return jsonResponse({ error: { status: 401, message: "Invalid access token" } }, 401);
  });
  const revoked = [
    createSyncedPlaylist("Revoked A", 7, "spotify-playlist", "revoked-a"),
    createSyncedPlaylist("Revoked B", 7, "spotify-playlist", "revoked-b"),
    createSyncedPlaylist("Revoked C", 7, "spotify-playlist", "revoked-c"),
  ];
  const otherOwner = createSyncedPlaylist("Other Owner", 8, "spotify-playlist", "other-owner");

  await runScheduledSync();

  assert.equal(spotifyConnectionStore.getPublicStatus(7).connected, false);
  assert.equal(requests.filter(({ token }) => token !== "working-token").length, 2);
  assert.deepEqual(
    importLogs(error).map((details) => details.playlistId),
    [requireFixture(revoked[0]).id],
  );
  assert.deepEqual(importLogs(warn), [{ provider: "Spotify", ownerUserId: 7, playlistCount: 2 }]);
  for (const playlist of revoked.slice(1)) {
    assert.equal(
      requireFixture(flowPlaylistConfig.getStaticPlaylist(playlist.id)!.importSource).lastSyncError,
      null,
    );
  }
  const synced = flowPlaylistConfig.getStaticPlaylist(otherOwner.id);
  assert.ok(synced != null);
  assert.ok(synced.importSource != null);
  assert.ok(synced.importSource.lastSyncAt != null);
  assert.ok(synced.importSource.lastSyncAt > lastSyncAt);
  assert.deepEqual(
    synced.tracks.map((track) => track.trackName),
    ["Song from other-owner"],
  );

  spotifyAcceptsEveryToken = true;
  await runScheduledSync();

  assert.equal(spotifyConnectionStore.getPublicStatus(7).connected, true);
  for (const playlist of revoked) {
    assert.deepEqual(
      flowPlaylistConfig.getStaticPlaylist(playlist.id)!.tracks.map((track) => track.trackName),
      [`Song from ${requireFixture(playlist.importSource).externalId}`],
    );
  }
});

test("a login renewal that times out holds back only that owner's playlists until the next run", async () => {
  vi.spyOn(logger, "warn").mockImplementation(() => {});
  vi.spyOn(logger, "error").mockImplementation(() => {});
  vi.spyOn(logger, "info").mockImplementation(() => {});
  spotifyConnectionStore.saveConnection(7, {
    accessToken: "expired-token",
    refreshToken: "refresh",
    expiresAt: Date.now() - 1000,
  });
  connectSpotify(8, "working-token");
  let relayAnswers = false;
  const requests = stubSpotify(({ url }) => {
    if (!url.includes("/renew")) return jsonResponse(playlistPage(playlistItemsId(url)));
    if (relayAnswers) return jsonResponse({ access_token: "renewed", expires_in: 3600 });
    throw new DOMException("Timed out", "TimeoutError");
  });
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    if (ms === 120_000 && !relayAnswers) controller.abort(new DOMException("x", "TimeoutError"));
    return controller.signal;
  });
  const waiting = [
    createSyncedPlaylist("Waiting A", 7, "spotify-playlist", "waiting-a"),
    createSyncedPlaylist("Waiting B", 7, "spotify-playlist", "waiting-b"),
  ];
  createSyncedPlaylist("Other Owner", 8, "spotify-playlist", "other-owner");
  const syncedIds = () => requests.map(({ url }) => playlistItemsId(url)).filter(Boolean);
  try {
    await runScheduledSync();
    assert.deepEqual(syncedIds(), ["other-owner"]);
    const stored = waiting.map(({ id }) =>
      requireFixture(flowPlaylistConfig.getStaticPlaylist(id)?.importSource),
    );
    assert.match(String(stored[0]?.lastSyncError), /took too long/);
    assert.equal(stored[1]?.lastSyncError, null);

    relayAnswers = true;
    await runScheduledSync();
    assert.deepEqual(syncedIds(), ["other-owner", "waiting-a", "waiting-b"]);
  } finally {
    timeout.mockRestore();
  }
});

test("Spotify asking to slow down holds back only that owner's playlists until the next run", async () => {
  vi.spyOn(logger, "warn").mockImplementation(() => {});
  vi.spyOn(logger, "error").mockImplementation(() => {});
  connectSpotify(7, "limited-token");
  const requests = stubSpotify(
    () => new Response("Slow down", { status: 429, headers: { "retry-after": "3600" } }),
  );
  const playlists = [
    createSyncedPlaylist("Limited A", 7, "spotify-playlist", "limited-a"),
    createSyncedPlaylist("Limited B", 7, "spotify-playlist", "limited-b"),
  ];
  await runScheduledSync();
  assert.equal(requests.length, 1);
  const stored = playlists.map(({ id }) =>
    requireFixture(flowPlaylistConfig.getStaticPlaylist(id)?.importSource),
  );
  assert.match(String(stored[0]?.lastSyncError), /slow down/);
  assert.equal(stored[0]?.lastSyncFailedAt ?? null, null);
  assert.equal(stored[1]?.lastSyncError, null);
});

test("a failing sync waits out its interval before asking the provider again", async () => {
  vi.spyOn(logger, "error").mockImplementation(() => {});
  vi.spyOn(logger, "warn").mockImplementation(() => {});
  connectSpotify(7, "access-token");
  const requests = stubSpotify(() => new Response("Spotify is unavailable", { status: 503 }));
  const playlist = createSyncedPlaylist("Unavailable", 7, "spotify-playlist", "unavailable");

  await runScheduledSync();
  const stored = requireFixture(flowPlaylistConfig.getStaticPlaylist(playlist.id)?.importSource);
  assert.equal(stored.lastSyncError, "Spotify is unavailable");
  assert.equal(stored.lastSyncAt, lastSyncAt);
  const asked = requests.length;
  const before = databaseChanges();

  await runScheduledSync();

  assert.equal(requests.length, asked);
  assert.equal(databaseChanges(), before);

  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.now() + DAY_MS);
    await runScheduledSync();
  } finally {
    vi.useRealTimers();
  }
  assert.ok(requests.length > asked);
});

test("a synced Aurral share follows the sender's latest snapshot until they stop sharing", async () => {
  vi.spyOn(logger, "error").mockImplementation(() => {});
  vi.spyOn(logger, "info").mockImplementation(() => {});
  const shareUrl = "https://aurral.org/s/sAbCdEfGhIjKlMnO";
  let shared = true;
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith("https://aurral.org/api/shares/resolve?"))
      return originalFetch(url, init);
    return shared
      ? jsonResponse({
          manifest: {
            kind: "playlist",
            title: "Friend's mix",
            tracks: [{ title: "New Song", artistName: "New Artist", albumTitle: "New Album" }],
          },
          files: null,
        })
      : new Response(null, { status: 404 });
  };
  const playlist = createSyncedPlaylist("Friend's mix", 7, "aurral-share", shareUrl);

  await runScheduledSync();
  const synced = flowPlaylistConfig.getStaticPlaylist(playlist.id);
  assert.deepEqual(
    synced?.tracks.map((track) => [track.artistName, track.trackName, track.albumName]),
    [["New Artist", "New Song", "New Album"]],
  );

  shared = false;
  await assert.rejects(
    syncStaticPlaylistImport({ playlistId: playlist.id, user: { id: 7 }, force: true }),
    /This share was stopped/,
  );
  const stopped = flowPlaylistConfig.getStaticPlaylist(playlist.id);
  assert.equal(
    stopped?.importSource?.lastSyncError,
    "This share was stopped or could not be found.",
  );
  assert.deepEqual(
    stopped?.tracks.map((track) => track.trackName),
    ["New Song"],
  );
});

test("a synced mix keeps its tracks without an error while its slot is empty", async () => {
  const errors = vi.spyOn(logger, "error").mockImplementation(() => {});
  vi.spyOn(logger, "info").mockImplementation(() => {});
  const playlist = createSyncedPlaylist("Best of Gone", 7, "aurral-mix", "artist-999");

  await runScheduledSync();

  const kept = flowPlaylistConfig.getStaticPlaylist(playlist.id);
  assert.deepEqual(
    kept?.tracks.map((track) => track.trackName),
    [oldTrack.trackName],
  );
  assert.equal(kept?.importSource?.lastSyncError, null);
  assert.ok(Number(kept?.importSource?.lastSyncAt) > lastSyncAt);
  assert.equal(errors.mock.calls.length, 0);
});

test("a sync keeps the IDs Aurral already found for tracks still in the playlist", async () => {
  const info = vi.spyOn(logger, "info").mockImplementation(() => {});
  connectSpotify(7, "working-token");
  let albumName = "New Album";
  stubSpotify(({ url }) => {
    const page = playlistPage(playlistItemsId(url));
    return jsonResponse({
      ...page,
      items: page.items.map(({ item }) => ({ item: { ...item, album: { name: albumName } } })),
    });
  });
  const playlist = createSyncedPlaylist("Weekly", 7, "spotify-playlist", "weekly");
  await syncStaticPlaylistImport({ playlistId: playlist.id, user: { id: 7 }, force: true });
  const [track] = flowPlaylistConfig.getStaticPlaylist(playlist.id)?.tracks ?? [];
  const found = {
    artistMbid: "a1b2c3d4-0000-4000-8000-000000000001",
    albumMbid: "a1b2c3d4-0000-4000-8000-000000000002",
    trackMbid: "a1b2c3d4-0000-4000-8000-000000000003",
    releaseYear: "2026",
  };
  flowPlaylistConfig.updateStaticPlaylist(playlist.id, {
    tracks: [{ ...requireFixture(track), ...found }],
  });
  info.mockClear();

  await syncStaticPlaylistImport({ playlistId: playlist.id, user: { id: 7 }, force: true });

  const [synced] = flowPlaylistConfig.getStaticPlaylist(playlist.id)?.tracks ?? [];
  assert.deepEqual(
    {
      artistMbid: synced?.artistMbid,
      albumMbid: synced?.albumMbid,
      trackMbid: synced?.trackMbid,
      releaseYear: synced?.releaseYear,
    },
    found,
  );
  assert.equal(synced?.canonicalJobId, track?.canonicalJobId);
  const completed = info.mock.calls.find((call) => call[1] === "Playlist import sync completed");
  assert.partialDeepStrictEqual(completed?.[2], {
    tracksAdded: 0,
    tracksRemoved: 0,
    acceptedNotStoredCount: 0,
  });

  albumName = "New Album (Live)";
  spotifyClient.clearPlaylistTrackCache();
  await syncStaticPlaylistImport({ playlistId: playlist.id, user: { id: 7 }, force: true });

  const [live] = flowPlaylistConfig.getStaticPlaylist(playlist.id)?.tracks ?? [];
  assert.equal(live?.albumName, "New Album (Live)");
  assert.deepEqual([live?.albumMbid, live?.trackMbid, live?.releaseYear], [null, null, null]);

  albumName = "";
  spotifyClient.clearPlaylistTrackCache();
  flowPlaylistConfig.updateStaticPlaylist(playlist.id, {
    tracks: [{ ...requireFixture(live), albumName: "Found Album", ...found }],
  });
  info.mockClear();
  await syncStaticPlaylistImport({ playlistId: playlist.id, user: { id: 7 }, force: true });

  const [albumless] = flowPlaylistConfig.getStaticPlaylist(playlist.id)?.tracks ?? [];
  assert.deepEqual(
    [albumless?.albumName, albumless?.albumMbid, albumless?.trackMbid],
    ["Found Album", found.albumMbid, found.trackMbid],
  );
  const albumlessSync = info.mock.calls.find(
    (call) => call[1] === "Playlist import sync completed",
  );
  assert.partialDeepStrictEqual(albumlessSync?.[2], {
    tracksAdded: 0,
    tracksRemoved: 0,
    acceptedNotStoredCount: 0,
  });
});

test("a Spotify sync records when tracks were added, fills missing dates and keeps stored ones", async () => {
  connectSpotify(7, "working-token");
  const entry = (name: string, addedAt: string) => ({
    added_at: addedAt,
    item: { type: "track", name, artists: [{ name: "New Artist" }], album: { name: "New Album" } },
  });
  const placeholder = entry("Before Spotify recorded dates", "1970-01-01T00:00:00Z");
  let items = [entry("Kept", "2024-01-02T03:04:05Z"), placeholder];
  stubSpotify(() => jsonResponse({ items, next: null, total: items.length, offset: 0 }));
  const playlist = createSyncedPlaylist("Dated", 7, "spotify-playlist", "dated");
  const sync = async () => {
    spotifyClient.clearPlaylistTrackCache();
    await syncStaticPlaylistImport({ playlistId: playlist.id, user: { id: 7 }, force: true });
  };
  const dates = () =>
    Object.fromEntries(
      (flowPlaylistConfig.getStaticPlaylist(playlist.id, true)?.tracks ?? []).map((track) => [
        track.trackName,
        track.addedAt,
      ]),
    );

  await sync();
  assert.partialDeepStrictEqual(dates(), {
    Kept: Date.parse("2024-01-02T03:04:05Z"),
    "Before Spotify recorded dates": undefined,
  });

  db.prepare("UPDATE playlist_tracks SET added_at = NULL WHERE track_name = 'Kept'").run();
  invalidateFlowPlaylistConfigCache();
  items = [
    entry("Kept", "2025-01-02T00:00:00Z"),
    entry("Added", "2025-06-07T00:00:00Z"),
    placeholder,
  ];
  await sync();
  const synced = {
    Kept: Date.parse("2025-01-02T00:00:00Z"),
    Added: Date.parse("2025-06-07T00:00:00Z"),
    "Before Spotify recorded dates": undefined,
  };
  assert.partialDeepStrictEqual(dates(), synced);

  items = [
    entry("Kept", "2026-01-01T00:00:00Z"),
    entry("Added", "2026-01-01T00:00:00Z"),
    placeholder,
  ];
  await sync();
  assert.partialDeepStrictEqual(dates(), synced);
});

test("a scheduled sync reads a Spotify playlist again only when it changed or is missing songs", async () => {
  vi.spyOn(logger, "info").mockImplementation(() => {});
  connectSpotify(7, "access-token");
  spotifyConnectionStore.saveConnection(7, {
    accessToken: "access-token",
    refreshToken: "refresh",
    expiresAt: Date.now() + 365 * DAY_MS,
    scope: "user-library-read",
  });
  let snapshot = "one";
  let liked = ["Liked A", "Liked B"];
  const requests = stubSpotify(({ url }) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === "/v1/me/tracks") {
      return jsonResponse({
        items: liked.map((name) => ({
          added_at: "2026-01-01T00:00:00Z",
          track: { type: "track", name, artists: [{ name: "Artist" }] },
        })),
        next: null,
        total: liked.length,
        offset: 0,
      });
    }
    if (searchParams.get("fields") === "snapshot_id")
      return jsonResponse({ snapshot_id: snapshot });
    if (searchParams.get("fields") === "images") return jsonResponse({ images: [] });
    return jsonResponse(playlistPage(playlistItemsId(url)));
  });
  const playlist = createSyncedPlaylist("Mix", 7, "spotify-playlist", "mix");
  const likedSongs = createSyncedPlaylist("Liked Songs", 7, "spotify-playlist", "liked");
  const stored = (id: string) => requireFixture(flowPlaylistConfig.getStaticPlaylist(id));
  let now = Date.now();
  const nextDay = async () => {
    now += DAY_MS;
    vi.setSystemTime(now);
    requests.length = 0;
    await runScheduledSync();
    return {
      mix: requests.filter(({ url }) => url.includes("/playlists/mix")).length,
      liked: requests.filter(({ url }) => url.includes("/me/tracks")).length,
    };
  };

  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    assert.deepEqual(await nextDay(), { mix: 3, liked: 2 });
    assert.equal(stored(playlist.id).importSource?.sourceVersion, "one");

    assert.deepEqual(await nextDay(), { mix: 1, liked: 1 });
    assert.equal(stored(playlist.id).importSource?.lastSyncAt, now);
    assert.equal(stored(playlist.id).tracks[0]?.trackName, "Song from mix");

    snapshot = "two";
    liked = ["Liked C", "Liked A"];
    assert.deepEqual(await nextDay(), { mix: 3, liked: 2 });
    assert.deepEqual(
      stored(likedSongs.id).tracks.map((track) => track.trackName),
      ["Liked C", "Liked A"],
    );

    flowPlaylistConfig.updateStaticPlaylist(playlist.id, { tracks: [] });
    assert.deepEqual(await nextDay(), { mix: 3, liked: 1 });
    assert.equal(stored(playlist.id).tracks.length, 1);

    requests.length = 0;
    await syncStaticPlaylistImport({ playlistId: playlist.id, user: { id: 7 }, force: true });
    assert.equal(requests.length, 3);
  } finally {
    vi.useRealTimers();
  }
});
