import { requireFixture } from "../playlists/fixtures.ts";
import { asAppError } from "../../lib/errors.ts";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  ,
  { spotifyConnectionStore },
  { spotifyClient },
  { buildSpotifyOAuthUrl },
] = await setupIsolatedBackend(
  "spotify-client",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/spotify/spotifyConnectionStore.ts"),
  () => import("../../backend/services/spotify/spotifyClient.ts"),
  () => import("../../backend/services/spotify/spotifyConfig.ts"),
);

const originalFetch = globalThis.fetch;

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const rejectedAccessToken = () =>
  jsonResponse(401, { error: { status: 401, message: "Invalid access token" } });
const endedRefreshToken = () =>
  jsonResponse(400, { error: "invalid_grant", error_description: "Refresh token revoked" });
const isAuthRequired = (error: unknown) =>
  asAppError(error)?.code === "SPOTIFY_AUTH_REQUIRED" && asAppError(error)?.statusCode === 401;

beforeEach(() => {
  resetDatabase(db);
  spotifyClient.clearPlaylistTrackCache();
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await cleanupIsolatedState(isolatedState);
});

test("Spotify rejecting a refreshed token asks for a reconnect until a request succeeds", async () => {
  spotifyConnectionStore.saveConnection(7, {
    accessToken: "rejected-access-token",
    refreshToken: "valid-refresh-token",
    expiresAt: Date.now() + 60 * 60 * 1000,
  });
  const responses = [
    rejectedAccessToken(),
    jsonResponse(200, { access_token: "refreshed-access-token", expires_in: 3600 }),
    rejectedAccessToken(),
  ];
  globalThis.fetch = async () => responses.shift()!;

  await assert.rejects(spotifyClient.listPlaylists(7), isAuthRequired);
  assert.equal(spotifyConnectionStore.getPublicStatus(7).connected, false);
  assert.equal(spotifyConnectionStore.getConnection(7)!.accessToken, "refreshed-access-token");

  globalThis.fetch = async () => jsonResponse(200, { items: [], next: null });
  await spotifyClient.listPlaylists(7);
  assert.equal(spotifyConnectionStore.getPublicStatus(7).connected, true);
});

test("Spotify ending the sign-in disconnects Spotify", async () => {
  spotifyConnectionStore.saveConnection(7, {
    accessToken: "expired-access-token",
    refreshToken: "ended-refresh-token",
    expiresAt: Date.now() - 1000,
  });
  globalThis.fetch = async () => endedRefreshToken();

  await assert.rejects(spotifyClient.listPlaylists(7), isAuthRequired);
  assert.equal(spotifyConnectionStore.getConnection(7), null);
});

test("pending track requests cannot repopulate cache after invalidation", async () => {
  spotifyConnectionStore.saveConnection(7, {
    accessToken: "expired-access-token",
    refreshToken: "expired-refresh-token",
    expiresAt: Date.now() + 60 * 60 * 1000,
  });

  let resolveTracks!: (value: Response) => void;
  let resolveTracksStarted!: () => void;
  const tracksStarted = new Promise<void>((resolve) => {
    resolveTracksStarted = resolve;
  });
  const pendingTracks = new Promise<Response>((resolve) => {
    resolveTracks = resolve;
  });
  let requestCount = 0;
  globalThis.fetch = async () => {
    requestCount += 1;
    if (requestCount === 1) {
      resolveTracksStarted();
      return pendingTracks;
    }
    return requestCount === 2 ? rejectedAccessToken() : endedRefreshToken();
  };

  const pendingRequest = spotifyClient.listPlaylistTracks(7, "playlist");
  await tracksStarted;
  await assert.rejects(
    spotifyClient.listPlaylists(7),
    (error) =>
      asAppError(error)?.code === "SPOTIFY_AUTH_REQUIRED" && asAppError(error)?.statusCode === 401,
  );
  resolveTracks(
    new Response(JSON.stringify({ items: [], next: null }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  await assert.rejects(
    pendingRequest,
    (error) =>
      asAppError(error)?.code === "SPOTIFY_AUTH_REQUIRED" && asAppError(error)?.statusCode === 401,
  );
  await assert.rejects(
    spotifyClient.listPlaylistTracks(7, "playlist"),
    (error) =>
      asAppError(error)?.code === "SPOTIFY_AUTH_REQUIRED" && asAppError(error)?.statusCode === 401,
  );
  assert.equal(requestCount, 3);
});

test("playlist fetch follows every current Spotify page without a client-side size cap", async () => {
  spotifyConnectionStore.saveConnection(7, {
    accessToken: "valid-access-token",
    refreshToken: "valid-refresh-token",
    expiresAt: Date.now() + 60 * 60 * 1000,
  });
  const urls: string[] = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    const offset = Number(new URL(String(url)).searchParams.get("offset") || 0);
    const total = 10_001;
    const pageSize = Math.min(50, total - offset);
    return new Response(
      JSON.stringify({
        items: Array.from({ length: pageSize }, (_, index) => ({
          item: { name: `Song ${offset + index}` },
        })),
        total,
        offset,
        next:
          offset + pageSize < total
            ? `https://api.spotify.com/v1/playlists/playlist/items?offset=${offset + pageSize}&limit=50`
            : null,
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  };

  const items = await spotifyClient.listPlaylistTracks(7, "playlist", { forceRefresh: true });
  assert.equal(items.length, 10_001);
  assert.equal(requireFixture(items.at(-1)!.item).name, "Song 10000");
  assert.equal(urls.length, 201);
  assert.equal(new URL(requireFixture(urls[0])).pathname, "/v1/playlists/playlist/items");
  assert.equal(new URL(requireFixture(urls[0])).searchParams.get("limit"), "50");
  assert.match(
    new URL(requireFixture(urls[0])).searchParams.get("fields")!,
    /items\(added_at,item\(/,
  );
  assert.equal(new URL(requireFixture(urls[0])).searchParams.get("additional_types"), "episode");
  assert.match(new URL(requireFixture(urls[0])).searchParams.get("fields")!, /\btotal\b/);
  assert.match(new URL(requireFixture(urls[0])).searchParams.get("fields")!, /\boffset\b/);
});

test("playlist fetch rejects a response that stops before Spotify's declared total", async () => {
  spotifyConnectionStore.saveConnection(7, {
    accessToken: "valid-access-token",
    refreshToken: "valid-refresh-token",
    expiresAt: Date.now() + 60 * 60 * 1000,
  });
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        items: [{ item: { name: "Only Song" } }],
        total: 1001,
        offset: 0,
        next: null,
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );

  await assert.rejects(
    spotifyClient.listPlaylistTracks(7, "playlist", { forceRefresh: true }),
    (error: Error) =>
      asAppError(error)?.code === "SPOTIFY_INCOMPLETE_PLAYLIST" &&
      asAppError(error)?.statusCode === 502 &&
      /1 of 1001/.test(error.message),
  );
});

const saveConnection = (scope: string | null) =>
  spotifyConnectionStore.saveConnection(7, {
    accessToken: "valid-access-token",
    refreshToken: "valid-refresh-token",
    expiresAt: Date.now() + 60 * 60 * 1000,
    scope,
  });

test("playlist listing puts Liked Songs first and counts it only when the connection can read it", async () => {
  const paths: string[] = [];
  globalThis.fetch = async (url) => {
    const path = new URL(String(url)).pathname;
    paths.push(path);
    return path === "/v1/me/tracks"
      ? jsonResponse(200, { items: [], total: 2400, next: null })
      : jsonResponse(200, {
          items: [{ id: "playlist", name: "Large Playlist", items: { total: 1001 } }],
          next: null,
        });
  };

  saveConnection("playlist-read-private user-library-read");
  assert.deepEqual((await spotifyClient.listPlaylists(7)).playlists, [
    { id: "liked", name: "Liked Songs", trackCount: 2400 },
    { id: "playlist", name: "Large Playlist", trackCount: 1001 },
  ]);

  saveConnection(null);
  paths.length = 0;
  assert.deepEqual((await spotifyClient.listPlaylists(7)).playlists, [
    { id: "liked", name: "Liked Songs", trackCount: undefined },
    { id: "playlist", name: "Large Playlist", trackCount: 1001 },
  ]);
  assert.deepEqual(paths, ["/v1/me/playlists"]);
});

test("Liked Songs reads saved tracks, and an older connection is asked to reconnect without calling Spotify", async () => {
  const urls: string[] = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return jsonResponse(200, {
      items: [{ added_at: "2026-01-01T00:00:00Z", track: { type: "track", name: "Song" } }],
      total: 1,
      offset: 0,
      next: null,
    });
  };

  saveConnection("playlist-read-private user-library-read");
  const items = await spotifyClient.listPlaylistTracks(7, "liked", { forceRefresh: true });
  assert.equal(requireFixture(items[0]?.track).name, "Song");
  assert.equal(new URL(requireFixture(urls[0])).pathname, "/v1/me/tracks");
  assert.equal(await spotifyClient.getPlaylistArtworkUrl(7, "liked"), null);
  assert.equal(urls.length, 1);

  saveConnection(null);
  await assert.rejects(
    spotifyClient.listPlaylistTracks(7, "liked", { forceRefresh: true }),
    (error: Error) => isAuthRequired(error) && /Liked Songs/.test(error.message),
  );
  assert.equal(urls.length, 1);
  assert.equal(spotifyConnectionStore.getPublicStatus(7).connected, true);
});

test("stale refresh failures cannot clear a newly connected account", async () => {
  spotifyConnectionStore.saveConnection(7, {
    accessToken: "old-access-token",
    refreshToken: "old-refresh-token",
    expiresAt: Date.now() + 60 * 60 * 1000,
  });

  let resolveRefresh!: (value: Response) => void;
  let resolveRefreshStarted!: () => void;
  const refreshStarted = new Promise<void>((resolve) => {
    resolveRefreshStarted = resolve;
  });
  const pendingRefresh = new Promise<Response>((resolve) => {
    resolveRefresh = resolve;
  });
  let requestCount = 0;
  globalThis.fetch = async () => {
    requestCount += 1;
    if (requestCount === 1) {
      return new Response(
        JSON.stringify({
          error: { status: 401, message: "Missing/invalid/expired access token" },
        }),
        {
          status: 401,
          headers: { "content-type": "application/json" },
        },
      );
    }
    resolveRefreshStarted();
    return pendingRefresh;
  };

  const request = spotifyClient.listPlaylists(7);
  await refreshStarted;
  spotifyConnectionStore.saveConnection(7, {
    accessToken: "new-access-token",
    refreshToken: "new-refresh-token",
    expiresAt: Date.now() + 60 * 60 * 1000,
  });
  resolveRefresh(endedRefreshToken());

  await assert.rejects(request, isAuthRequired);
  assert.equal(spotifyConnectionStore.getConnection(7)!.refreshToken, "new-refresh-token");
  assert.equal(spotifyConnectionStore.getPublicStatus(7).connected, true);
  assert.equal(requestCount, 2);
});

test("Spotify playlist artwork uses the largest available source image", async () => {
  spotifyConnectionStore.saveConnection(7, {
    accessToken: "valid-access-token",
    refreshToken: "valid-refresh-token",
    expiresAt: Date.now() + 3_600_000,
  });
  globalThis.fetch = async () =>
    jsonResponse(200, {
      images: [
        { url: "https://images.example.test/small.jpg", width: 100 },
        { url: "https://images.example.test/original.jpg", width: 1000 },
      ],
    });
  assert.equal(
    await spotifyClient.getPlaylistArtworkUrl(7, "playlist"),
    "https://images.example.test/original.jpg",
  );
  globalThis.fetch = async () => jsonResponse(200, { images: [] });
  assert.equal(await spotifyClient.getPlaylistArtworkUrl(7, "playlist"), null);
});

test("Spotify asking for a short pause is waited out once, and a long one fails without retrying", async () => {
  spotifyConnectionStore.saveConnection(7, {
    accessToken: "valid-access-token",
    refreshToken: "valid-refresh-token",
    expiresAt: Date.now() + 3_600_000,
  });
  const slowDown = (seconds: number) =>
    new Response("Too many requests", { status: 429, headers: { "retry-after": String(seconds) } });
  const responses = [
    slowDown(2),
    jsonResponse(200, { images: [{ url: "https://images.example.test/a.jpg", width: 10 }] }),
  ];
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    return requireFixture(responses.shift());
  };
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  try {
    const artwork = spotifyClient.getPlaylistArtworkUrl(7, "paused");
    await vi.advanceTimersByTimeAsync(2000);
    assert.equal(await artwork, "https://images.example.test/a.jpg");
  } finally {
    vi.useRealTimers();
  }
  assert.equal(requests, 2);

  requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    return slowDown(3600);
  };
  await assert.rejects(
    spotifyClient.getPlaylistArtworkUrl(7, "banned"),
    (error) => asAppError(error)?.statusCode === 429,
  );
  assert.equal(requests, 1);
});

test("Spotify rejects a repeated continuation before accepting duplicate pages", async () => {
  saveConnection("playlist-read-private");
  const next = "https://api.spotify.com/v1/playlists/playlist/items?offset=1";
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      jsonResponse(200, { items: [{ item: { name: "First" } }], offset: 0, total: 3, next }),
    )
    .mockResolvedValueOnce(
      jsonResponse(200, { items: [{ item: { name: "Second" } }], offset: 1, total: 3, next }),
    )
    .mockResolvedValueOnce(
      jsonResponse(200, { items: [{ item: { name: "Second" } }], offset: 1, total: 3 }),
    );
  try {
    await assert.rejects(spotifyClient.listPlaylistTracks(7, "playlist"), {
      code: "SPOTIFY_INCOMPLETE_PLAYLIST",
    });
    assert.equal(fetch.mock.calls.length, 2);
  } finally {
    fetch.mockRestore();
  }
});

test("a slow login renewal is waited for, then gives up after two minutes", async () => {
  spotifyConnectionStore.saveConnection(7, {
    accessToken: "expired-access-token",
    refreshToken: "valid-refresh-token",
    expiresAt: Date.now() - 1000,
  });
  let renewalTakesMs = Infinity;
  globalThis.fetch = async (input, init) => {
    if (String(input).startsWith("https://api.spotify.com/")) {
      return jsonResponse(200, { items: [], next: null });
    }
    return new Promise<Response>((resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
      if (renewalTakesMs === Infinity) return;
      setTimeout(
        () => resolve(jsonResponse(200, { access_token: "renewed", expires_in: 3600 })),
        renewalTakesMs,
      );
    });
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms);
    return controller.signal;
  });
  try {
    const failed = assert.rejects(spotifyClient.listPlaylists(7), {
      code: "SPOTIFY_RENEW_UNAVAILABLE",
    });
    await vi.advanceTimersByTimeAsync(120_000);
    await failed;
    renewalTakesMs = 60_000;
    const playlists = spotifyClient.listPlaylists(7);
    await vi.advanceTimersByTimeAsync(renewalTakesMs);
    await playlists;
    assert.equal(spotifyConnectionStore.getConnection(7)!.accessToken, "renewed");
  } finally {
    timeout.mockRestore();
    vi.useRealTimers();
  }
});

test("sign-in and renewal go through Aurral, with the login kept out of the address", async () => {
  const callback = "https://home.example/oauth.html";
  assert.equal(
    buildSpotifyOAuthUrl(callback),
    `https://data.aurral.org/spotify/connect?callback=${encodeURIComponent(callback)}`,
  );

  const expire = () =>
    spotifyConnectionStore.saveConnection(7, {
      accessToken: "expired-access-token",
      refreshToken: "valid-refresh-token",
      expiresAt: Date.now() - 1000,
    });
  expire();
  const renewals: { url: string; method?: string; body: unknown }[] = [];
  let renewal = () => jsonResponse(200, { access_token: "renewed", expires_in: 3600 });
  globalThis.fetch = async (input, init) => {
    if (String(input).startsWith("https://api.spotify.com/")) {
      return jsonResponse(200, { items: [], next: null });
    }
    renewals.push({ url: String(input), method: init?.method, body: init?.body });
    return renewal();
  };
  await spotifyClient.listPlaylists(7);
  assert.deepEqual(renewals, [
    {
      url: "https://data.aurral.org/spotify/renew",
      method: "POST",
      body: JSON.stringify({ refresh_token: "valid-refresh-token" }),
    },
  ]);

  expire();
  renewal = () => new Response("<html>Bad gateway</html>", { status: 503 });
  await assert.rejects(spotifyClient.listPlaylists(7), (error: Error) => {
    assert.equal(asAppError(error)?.code, "SPOTIFY_RENEW_UNAVAILABLE");
    assert.match(error.message, /unavailable right now/);
    return true;
  });
  assert.equal(spotifyConnectionStore.getConnection(7)!.refreshToken, "valid-refresh-token");
});
