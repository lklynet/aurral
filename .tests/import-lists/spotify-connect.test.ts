import { test, afterAll, beforeEach } from "vite-plus/test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
  { spotifyClient, completeSpotifySignIn },
  spotifyConfig,
  { startSpotifySignIn },
] = await setupIsolatedBackend(
  "spotify-connect",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/spotify/spotifyConnectionStore.ts"),
  () => import("../../backend/services/spotify/spotifyClient.ts"),
  () => import("../../backend/services/spotify/spotifyConfig.ts"),
  () => import("../../backend/services/spotify/spotifyLogin.ts"),
);

const originalFetch = globalThis.fetch;
const LOOKUP = "https://data.aurral.org/spotify/renew";
const TOKENS = "https://accounts.example.test/token";
const APP = {
  url: TOKENS,
  clientId: "client",
  redirectUrl: "https://app.example.test/callback",
};

beforeEach(() => resetDatabase(db));

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await cleanupIsolatedState(isolatedState);
});

test("sign-in starts at Aurral's server and returns to this server", () => {
  const callback = "https://home.example/callback/spotify";
  assert.equal(
    spotifyConfig.buildSpotifyOAuthUrl(callback, "challenge"),
    `https://data.aurral.org/spotify/connect?callback=${encodeURIComponent(callback)}&challenge=challenge`,
  );
});

test("each server renews its own login, survives a lookup outage and stops when Spotify is off", async () => {
  let lookup = () => Response.json({ ...APP, url: "http://insecure.example.test/token" });
  let requests: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith("https://api.spotify.com/")) return Response.json({ items: [], next: null });
    requests.push(init?.body instanceof URLSearchParams ? `${url} ${init.body}` : url);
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
  const renewed = [
    LOOKUP,
    `${TOKENS} grant_type=refresh_token&refresh_token=secret&client_id=client`,
  ];

  await assert.rejects(renew(), unavailable);
  lookup = () => Response.json(APP);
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

test("a sign-in code is exchanged once, with the secret this server kept", async () => {
  const challenge = startSpotifySignIn(7);
  const sent: URLSearchParams[] = [];
  globalThis.fetch = async (input, init) => {
    if (String(input) === LOOKUP) return Response.json(APP);
    assert.ok(init?.body instanceof URLSearchParams);
    sent.push(init.body);
    return Response.json({ access_token: "access", refresh_token: "refresh", expires_in: 3600 });
  };
  const login = await completeSpotifySignIn(7, "one-time");
  assert.equal(login.refreshToken, "refresh");
  const { code_verifier: verifier = "", ...fields } = Object.fromEntries(sent[0] ?? []);
  assert.equal(createHash("sha256").update(verifier).digest("base64url"), challenge);
  assert.deepEqual(fields, {
    grant_type: "authorization_code",
    code: "one-time",
    client_id: "client",
    redirect_uri: APP.redirectUrl,
  });
  await assert.rejects(completeSpotifySignIn(7, "one-time"), /sign-in expired/);
  assert.equal(sent.length, 1);
});

test("a rejected renewal reports the reason without the page it came from", async () => {
  let rejection = () =>
    new Response("<html><title>Access denied | relay.example.test</title></html>", { status: 403 });
  globalThis.fetch = async (input) => (String(input) === LOOKUP ? Response.json(APP) : rejection());
  spotifyConnectionStore.saveConnection(7, {
    accessToken: "expired",
    refreshToken: "secret",
    expiresAt: Date.now() - 1000,
  });
  await assert.rejects(spotifyClient.listPlaylists(7), {
    message: "Spotify token refresh failed (403)",
  });
  rejection = () =>
    Response.json({ error: "unsupported_grant_type", from: TOKENS }, { status: 400 });
  await assert.rejects(spotifyClient.listPlaylists(7), {
    message: "Spotify token refresh failed (400: unsupported_grant_type)",
  });
});

test("a login from the previous Spotify app asks for a reconnect and is kept", async () => {
  globalThis.fetch = async (input) =>
    String(input) === LOOKUP
      ? Response.json(APP)
      : Response.json({ error: "invalid_client" }, { status: 400 });
  spotifyConnectionStore.saveConnection(7, {
    accessToken: "expired",
    refreshToken: "previous-app",
    expiresAt: Date.now() - 1000,
  });
  await assert.rejects(spotifyClient.listPlaylists(7), {
    code: "SPOTIFY_AUTH_REQUIRED",
    statusCode: 401,
  });
  assert.equal(spotifyConnectionStore.getPublicStatus(7).connected, false);
  assert.equal(spotifyConnectionStore.getConnection(7)?.refreshToken, "previous-app");
});
