import assert from "node:assert/strict";
import crypto from "node:crypto";
import * as v from "valibot";
import { test, beforeAll, afterAll } from "vite-plus/test";
import { requireFixture } from "../playlists/fixtures.ts";
import { subsonicPayload } from "./subsonicPayload.ts";

import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
  startServerProcess,
} from "../helpers/backendTestHarness.ts";

const [isolatedState, { db }, { dbOps, userOps }, { hashPassword }, libraryStore] =
  await setupIsolatedBackend(
    "subsonic-contract",
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/db/helpers/index.ts"),
    () => import("../../backend/services/passwordHash.ts"),
    () => import("../../backend/services/libraryMediaStore.ts"),
  );

let aurral: {
  child: import("node:child_process").ChildProcessByStdio<
    null,
    import("node:stream").Readable,
    import("node:stream").Readable
  >;
  port: number;
  logs: () => string;
  stop(): Promise<void>;
};

function subsonicUrl(method: string, params: Record<string, string> = {}) {
  const query = new URLSearchParams({
    u: "alice",
    p: "password123",
    v: "1.16.1",
    c: "contract-test",
    ...params,
  });
  return `http://127.0.0.1:${aurral.port}/rest/${method}.view?${query}`;
}

async function request(method: string, params: Record<string, string> = {}) {
  const response = await fetch(subsonicUrl(method, params));
  const contentType = response.headers.get("content-type") || "";
  const body = await response.text();
  return {
    response,
    contentType,
    body,
    get json() {
      return subsonicPayload(body);
    },
  };
}

beforeAll(async () => {
  resetDatabase(db);
  dbOps.updateSettings({ integrations: {}, onboardingComplete: true });
  userOps.createUser("alice", hashPassword("password123"), "user");
  userOps.createUser("bob", hashPassword("bob-password"), "user");
  for (const name of [
    "The Cure",
    "Los Lobos",
    "2Pac",
    "Cure Tribute",
    "Alpha",
    "Theater",
    "!Bang",
    "El Bicho",
    "éclair",
  ]) {
    const artist = libraryStore.upsertLibraryArtist({ identityKey: `index-artist:${name}`, name });
    const album = libraryStore.upsertLibraryAlbum({
      identityKey: `index-album:${name}`,
      artistId: artist.id,
      title: name,
      albumArtist: name,
    });
    const track = libraryStore.upsertLibraryTrack({
      identityKey: `index-track:${name}`,
      title: name,
      artistName: name,
    });
    libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
    libraryStore.upsertLibraryMediaFile({
      trackId: track.id,
      source: "lidarr",
      path: `/test/${name}.flac`,
      format: "flac",
      available: true,
    });
  }
  aurral = await startServerProcess({ extraEnv: { CORS_ORIGIN: "" } });
});

afterAll(async () => {
  await aurral?.stop();
  await cleanupIsolatedState(isolatedState);
});

test("authenticates an Aurral user and returns JSON or XML envelopes", async () => {
  const json = await request("ping", { f: "json" });
  assert.equal(json.response.status, 200);
  assert.equal(json.json.status, "ok");
  assert.equal(json.json.version, "1.16.1");
  assert.equal(json.json.type, "Aurral");
  assert.equal(typeof json.json.serverVersion, "string");
  assert.equal(json.json.openSubsonic, true);
  assert.equal(Object.hasOwn(json.json, "error"), false);

  const encoded = await request("ping", {
    p: `enc:${Buffer.from("password123").toString("hex")}`,
    f: "json",
  });
  assert.equal(encoded.json.status, "ok");

  const xml = await request("ping");
  assert.equal(xml.response.status, 200);
  assert.match(xml.contentType, /application\/xml/);
  assert.match(xml.body, /<subsonic-response[^>]+status="ok"/);
  assert.match(xml.body, /xmlns="http:\/\/subsonic\.org\/restapi"/);
  assert.match(xml.body, /\stype="Aurral"\sserverVersion="[^"]+"\sopenSubsonic="true">/);
});

test("supports token auth for every local user and syncs password changes", async () => {
  const loginResponse = await fetch(`http://127.0.0.1:${aurral.port}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "bob", password: "bob-password" }),
  });
  assert.equal(loginResponse.status, 200);
  const login = v.parse(v.object({ token: v.string() }), await loginResponse.json());

  const storedSecret = db
    .prepare<
      unknown[],
      { subsonic_password: import("../../backend/db/rows.ts").UsersRow["subsonic_password"] }
    >("SELECT subsonic_password FROM users WHERE username = ?")
    .get("bob");
  assert.ok(storedSecret != null);
  assert.ok(storedSecret.subsonic_password != null);
  assert.match(storedSecret.subsonic_password, /^AURRAL_ENC:/);
  assert.ok(storedSecret != null);
  assert.ok(storedSecret.subsonic_password != null);
  assert.equal(storedSecret.subsonic_password.includes("bob-password"), false);

  const salt = "bob-salt";
  const token = (password: string) =>
    crypto.createHash("md5").update(`${password}${salt}`).digest("hex");
  const initialToken = await request("ping", {
    u: "bob",
    p: "",
    t: token("bob-password"),
    s: salt,
    f: "json",
  });
  assert.equal(initialToken.json.status, "ok");

  const passwordChange = await fetch(`http://127.0.0.1:${aurral.port}/api/users/me/password`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${login.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      currentPassword: "bob-password",
      newPassword: "bob-new-password",
    }),
  });
  assert.equal(passwordChange.status, 200);

  const oldToken = await request("ping", {
    u: "bob",
    p: "",
    t: token("bob-password"),
    s: salt,
    f: "json",
  });
  assert.equal(oldToken.json.error.code, 41);
  const oldPassword = await request("ping", { u: "bob", p: "bob-password", f: "json" });
  assert.equal(oldPassword.json.error.code, 40);

  const newToken = await request("ping", {
    u: "bob",
    p: "",
    t: token("bob-new-password"),
    s: salt,
    f: "json",
  });
  assert.equal(newToken.json.status, "ok");
  const newPassword = await request("ping", { u: "bob", p: "bob-new-password", f: "json" });
  assert.equal(newPassword.json.status, "ok");
});

test("allows browser Subsonic clients without CORS configuration", async () => {
  const response = await fetch(subsonicUrl("ping", { f: "json" }), {
    headers: { Origin: "http://feishin.example" },
  });
  assert.equal(response.headers.get("access-control-allow-origin"), "*");

  const preflight = await fetch(subsonicUrl("ping", { f: "json" }), {
    method: "OPTIONS",
    headers: {
      Origin: "http://feishin.example",
      "Access-Control-Request-Method": "GET",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
});

test("allows browser clients to read redirected artwork without CORS configuration", async () => {
  const response = await fetch(
    `http://127.0.0.1:${aurral.port}/api/image-proxy/missing-cache-key.webp`,
    {
      headers: { Origin: "http://feishin.example" },
    },
  );
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal(response.headers.get("cross-origin-resource-policy"), "cross-origin");
});

test("exposes getOpenSubsonicExtensions without authentication", async () => {
  const anonymous = await fetch(
    `http://127.0.0.1:${aurral.port}/rest/getOpenSubsonicExtensions.view?f=json`,
  );
  const body = subsonicPayload(await anonymous.text());
  assert.equal(body.status, "ok");
  assert.equal(body.openSubsonic, true);
  assert.deepEqual(body.openSubsonicExtensions, [
    { name: "apiKeyAuthentication", versions: [1] },
    { name: "formPost", versions: [1] },
    { name: "topSongsByArtistId", versions: [1] },
    { name: "songLyrics", versions: [1] },
    { name: "transcodeOffset", versions: [1] },
    { name: "indexBasedQueue", versions: [1] },
  ]);

  const anonymousXml = await fetch(
    `http://127.0.0.1:${aurral.port}/rest/getOpenSubsonicExtensions`,
  );
  assert.match(
    await anonymousXml.text(),
    /<openSubsonicExtensions name="formPost"><versions>1<\/versions><\/openSubsonicExtensions>/,
  );

  const authenticated = await request("getOpenSubsonicExtensions", { f: "json" });
  assert.deepEqual(authenticated.json.openSubsonicExtensions, body.openSubsonicExtensions);
});

test("accepts form-encoded POST requests", async () => {
  const response = await fetch(`http://127.0.0.1:${aurral.port}/rest/getUser.view`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      u: "alice",
      p: "password123",
      v: "1.16.1",
      c: "form-test",
      f: "json",
    }),
  });
  const body = subsonicPayload(await response.text());
  assert.equal(body.status, "ok");
  assert.equal(body.user.username, "alice");

  const mixed = await fetch(`http://127.0.0.1:${aurral.port}/rest/ping.view?f=json&c=form-test`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ u: "alice", p: "password123", v: "1.16.1" }),
  });
  assert.equal(subsonicPayload(await mixed.text()).status, "ok");
});

test("returns the Subsonic invalid-credentials error", async () => {
  const result = await request("ping", { p: "wrong-password", f: "json" });
  assert.equal(result.response.status, 200);
  assert.deepEqual(result.json.error, {
    code: 40,
    message: "Wrong username or password",
  });
  assert.equal(result.json.status, "failed");
});

test("returns protocol errors for unsupported authentication and requests", async () => {
  const token = await request("ping", { p: "", t: "token", s: "salt", f: "json" });
  assert.equal(token.json.error.code, 41);
  assert.match(token.json.error.helpUrl ?? "", /^https:\/\/docs\.aurral\.org\//);
  const tokenXml = await request("ping", { p: "", t: "token", s: "salt" });
  assert.match(tokenXml.body, /<error code="41" message="[^"]+" helpUrl="https:[^"]+"\/>/);

  const unsupported = await request("getVideos", { f: "json" });
  assert.deepEqual(unsupported.json.error, {
    code: 0,
    message: "Unsupported request: getvideos",
  });

  const unsupportedFormat = await request("ping", { f: "jsonp" });
  assert.match(unsupportedFormat.contentType, /application\/xml/);
  assert.match(unsupportedFormat.body, /code="0"/);
});

test("sorts both artist indexes using their advertised ignored articles", async () => {
  for (const [method, payload] of [
    ["getArtists", "artists"],
    ["getIndexes", "indexes"],
  ] as const) {
    const result = await request(method, { f: "json" });
    const sections = result.json[payload].index;
    assert.deepEqual(
      sections.map((section) => section.name),
      ["A", "B", "C", "L", "T", "É", "#"],
    );
    assert.deepEqual(
      requireFixture(sections.find((section) => section.name === "C")).artist.map(
        (artist) => artist.name,
      ),
      ["The Cure", "Cure Tribute"],
    );
    assert.deepEqual(
      requireFixture(sections.find((section) => section.name === "L")).artist.map(
        (artist) => artist.name,
      ),
      ["Los Lobos"],
    );
    assert.deepEqual(
      requireFixture(sections.at(-1)).artist.map((artist) => artist.name),
      ["!Bang", "2Pac"],
    );
  }
});

test("preserves name-based ID escapes when repairing double encoding", async () => {
  const name = "artist:foo%20bar 雪";
  const identityKey = `name:artist:${name}`;
  const artist = libraryStore.upsertLibraryArtist({ identityKey, name });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: `name:album:${name}`,
    artistId: artist.id,
    title: name,
    albumArtist: name,
  });
  const track = libraryStore.upsertLibraryTrack({
    identityKey: `name:track:${name}`,
    title: name,
    artistName: name,
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  libraryStore.upsertLibraryMediaFile({
    trackId: track.id,
    source: "lidarr",
    path: `/test/${name}.flac`,
    format: "flac",
    available: true,
  });
  const canonicalId = libraryStore.subsonicId("artist", identityKey);
  assert.match(canonicalId, /%2520/);
  for (const id of [
    canonicalId,
    encodeURIComponent(canonicalId),
    encodeURIComponent(canonicalId).replaceAll("%3A", "%3a"),
  ]) {
    const result = await request("getArtist", { id, f: "json" });
    assert.equal(result.json.status, "ok");
    assert.equal(result.json.artist.id, canonicalId);
    assert.equal(result.json.artist.name, name);
  }
});

test("limits Subsonic requests per account, so accounts behind one client address do not share a budget", async () => {
  userOps.createUser("carol", hashPassword("carol-password"), "user");
  userOps.createUser("dave", hashPassword("dave-password"), "user");
  const send = async (u: string, p: string, count: number) => {
    const statuses: number[] = [];
    for (let sent = 0; sent < count; sent += 100) {
      const batch = Array.from({ length: Math.min(100, count - sent) }, async () => {
        const response = await fetch(subsonicUrl("ping", { u, p }));
        await response.arrayBuffer();
        return response.status;
      });
      statuses.push(...(await Promise.all(batch)));
    }
    return statuses;
  };

  const carol = await send("carol", "carol-password", 3000);
  const dave = await send("dave", "dave-password", 3000);
  assert.deepEqual([...new Set([...carol, ...dave])], [200]);

  const carolAgain = await send("carol", "carol-password", 2100);
  assert.equal(carolAgain.at(-1), 429);
  assert.equal((await request("ping", { u: "dave", p: "dave-password" })).response.status, 200);
}, 120_000);
