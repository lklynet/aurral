import { test, afterAll, beforeEach } from "vite-plus/test";
import assert from "node:assert/strict";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [isolatedState, { db }, , { spotifyConnectionStore }, { spotifyClient }, spotifyConfig] =
  await setupIsolatedBackend(
    "spotify-connect",
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/db/helpers/index.ts"),
    () => import("../../backend/services/spotify/spotifyConnectionStore.ts"),
    () => import("../../backend/services/spotify/spotifyClient.ts"),
    () => import("../../backend/services/spotify/spotifyConfig.ts"),
  );

const originalFetch = globalThis.fetch;
const LOOKUP = "https://data.aurral.org/spotify/renew";
const RELAY = "https://relay.example.test/renew";

beforeEach(() => resetDatabase(db));

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await cleanupIsolatedState(isolatedState);
});

test("sign-in starts at Aurral's server and returns to this server", () => {
  const callback = "https://home.example/oauth.html";
  assert.equal(
    spotifyConfig.buildSpotifyOAuthUrl(callback),
    `https://data.aurral.org/spotify/connect?callback=${encodeURIComponent(callback)}`,
  );
});

test("each server renews its own login, survives a lookup outage and stops when Spotify is off", async () => {
  let lookup = () => Response.json({ url: "http://insecure.example.test/renew" });
  let requests: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith("https://api.spotify.com/")) return Response.json({ items: [], next: null });
    requests.push(url);
    assert.equal(init?.body, undefined);
    return url === LOOKUP ? lookup() : Response.json({ access_token: "renewed" });
  };
  const renew = async () => {
    requests = [];
    spotifyConnectionStore.saveConnection(7, {
      accessToken: "expired",
      refreshToken: "secret",
      expiresAt: Date.now() - 1000,
    });
    await spotifyClient.listPlaylists(7);
    return requests;
  };
  const unavailable = { code: "SPOTIFY_RENEW_UNAVAILABLE", message: /unavailable right now/ };
  const renewed = [LOOKUP, `${RELAY}?refresh_token=secret`];

  await assert.rejects(renew(), unavailable);
  lookup = () => Response.json({ url: RELAY });
  assert.deepEqual(await renew(), renewed);
  lookup = () => new Response("<html>Bad gateway</html>", { status: 502 });
  assert.deepEqual(await renew(), renewed);
  lookup = () => {
    throw new TypeError("fetch failed");
  };
  assert.deepEqual(await renew(), renewed);

  lookup = () => Response.json({ error: "spotify_off" }, { status: 503 });
  await assert.rejects(renew(), unavailable);
  assert.deepEqual(requests, [LOOKUP]);
  assert.equal(spotifyConnectionStore.getConnection(7)?.refreshToken, "secret");
});

test("a rejected renewal reports the reason without the page it came from", async () => {
  let rejection = () =>
    new Response("<html><title>Access denied | relay.example.test</title></html>", { status: 403 });
  globalThis.fetch = async (input) =>
    String(input) === LOOKUP ? Response.json({ url: RELAY }) : rejection();
  spotifyConnectionStore.saveConnection(7, {
    accessToken: "expired",
    refreshToken: "secret",
    expiresAt: Date.now() - 1000,
  });
  await assert.rejects(spotifyClient.listPlaylists(7), {
    message: "Spotify token refresh failed (403)",
  });
  rejection = () => Response.json({ error: "invalid_client", from: RELAY }, { status: 400 });
  await assert.rejects(spotifyClient.listPlaylists(7), {
    message: "Spotify token refresh failed (400: invalid_client)",
  });
});
