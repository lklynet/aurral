import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, test } from "vite-plus/test";
import { testUser } from "../helpers/userFixtures.ts";
import { listen, signedInAs } from "../helpers/honoApp.ts";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { dbOps, userOps },
  { hashPassword },
  libraryStore,
  { default: sonos },
  { api },
] = await setupIsolatedBackend(
  "sonos",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/passwordHash.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/routes/sonos.ts"),
  () => import("../../backend/routes/api.ts"),
);

const HOST = "aurral.test";
let aliceId = 0;
let server: Server;
let origin = "";

beforeAll(async () => {
  server = await listen(app);
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  resetDatabase(db);
  dbOps.updateSettings({ integrations: {}, onboardingComplete: true });
  aliceId = userOps.createUser("alice", hashPassword("password123"), "user")!.id;
  const artist = libraryStore.upsertLibraryArtist({ identityKey: "artist:cure", name: "The Cure" });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: "album:disintegration",
    artistId: artist.id,
    title: "Disintegration",
    albumArtist: "The Cure",
  });
  const track = libraryStore.upsertLibraryTrack({
    identityKey: "track:lovesong",
    title: "Lovesong",
    artistName: "The Cure",
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  libraryStore.upsertLibraryMediaFile({
    trackId: track.id,
    source: "lidarr",
    path: "/test/lovesong.wma",
    format: "wma",
    available: true,
  });
  const audioPath = path.join(mkdtempSync(path.join(tmpdir(), "sonos-audio-")), "pictures.flac");
  writeFileSync(audioPath, Buffer.alloc(4096, 7));
  const flacTrack = libraryStore.upsertLibraryTrack({
    identityKey: "track:pictures",
    title: "Pictures of You",
    artistName: "The Cure",
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: flacTrack.id, trackNumber: 2 });
  libraryStore.upsertLibraryMediaFile({
    trackId: flacTrack.id,
    source: "lidarr",
    path: audioPath,
    format: "flac",
    available: true,
  });
});

afterAll(async () => {
  server.close();
  await cleanupIsolatedState(isolatedState);
});

const app = signedInAs(undefined).route("/", sonos).route("/", api);

const call = async (method: string, params: Record<string, string> = {}, token = "") => {
  const body = Object.entries(params)
    .map(([key, value]) => `<${key}>${value}</${key}>`)
    .join("");
  const response = await app.request("/sonos/ws", {
    method: "POST",
    headers: { host: HOST, "content-type": "text/xml" },
    body: `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Header><credentials xmlns="http://www.sonos.com/Services/1.1">${
      token ? `<loginToken><token>${token}</token><householdId>h</householdId></loginToken>` : ""
    }</credentials></s:Header><s:Body><${method} xmlns="http://www.sonos.com/Services/1.1">${body}</${method}></s:Body></s:Envelope>`,
  });
  return { status: response.status, text: await response.text() };
};

const tag = (text: string, name: string) =>
  new RegExp(`<${name}>([^<]*)</${name}>`).exec(text)?.[1];

async function link(username = "alice", password = "password123") {
  const { text } = await call("getAppLink");
  const linkCode = tag(text, "linkCode")!;
  const regUrl = tag(text, "regUrl")!;
  assert.equal(regUrl, `http://${HOST}/sonos/login?linkCode=${linkCode}`);
  const waiting = await call("getDeviceAuthToken", { linkCode });
  assert.equal(waiting.status, 500);
  assert.match(waiting.text, /NOT_LINKED_RETRY/);
  const form = new URLSearchParams({ linkCode, username, password });
  const login = await app.request("/sonos/login", {
    method: "POST",
    headers: { host: HOST, "content-type": "application/x-www-form-urlencoded" },
    body: form,
  });
  return { linkCode, login };
}

test("links a Sonos household through the link code flow and issues a token", async () => {
  const { linkCode, login } = await link();
  assert.equal(login.status, 200);
  const issued = await call("getDeviceAuthToken", { linkCode });
  assert.equal(issued.status, 200);
  const token = tag(issued.text, "authToken")!;
  assert.ok(token.length >= 40);
  // The token is handed over once.
  assert.equal((await call("getDeviceAuthToken", { linkCode })).status, 500);
  assert.equal((await call("getLastUpdate", {}, token)).status, 200);
});

test("rejects a wrong password and an unknown link code without issuing a token", async () => {
  const { linkCode, login } = await link("alice", "wrong");
  assert.equal(login.status, 401);
  assert.match((await call("getDeviceAuthToken", { linkCode })).text, /NOT_LINKED_RETRY/);

  const stale = await app.request("/sonos/login", {
    method: "POST",
    headers: { host: HOST, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      linkCode: "0".repeat(32),
      username: "alice",
      password: "password123",
    }),
  });
  assert.equal(stale.status, 400);
});

test("requires a valid token for browsing", async () => {
  const response = await call("getMetadata", { id: "root", index: "0", count: "10" }, "nope");
  assert.equal(response.status, 500);
  assert.match(response.text, /Client\.LoginUnauthorized/);
  assert.equal((await call("getMetadata", { id: "root" })).status, 500);
});

test("browses the library and serves a stream URL that needs the link token", async () => {
  const { linkCode } = await link();
  const token = tag((await call("getDeviceAuthToken", { linkCode })).text, "authToken")!;

  const root = await call("getMetadata", { id: "root", index: "0", count: "20" }, token);
  assert.equal(tag(root.text, "total"), "6");

  const artists = await call("getMetadata", { id: "artists", index: "0", count: "20" }, token);
  const artistId = tag(artists.text, "id")!;
  assert.match(artists.text, /<title>The Cure<\/title>/);

  const albums = await call("getMetadata", { id: artistId, index: "0", count: "20" }, token);
  const albumId = tag(albums.text, "id")!;
  assert.match(albums.text, /<itemType>album<\/itemType>/);

  const tracks = await call("getMetadata", { id: albumId, index: "0", count: "20" }, token);
  const trackId = tag(tracks.text, "id")!;
  assert.match(tracks.text, /<title>Lovesong<\/title>/);

  const search = await call(
    "search",
    { id: "tracks", term: "lovesong", index: "0", count: "5" },
    token,
  );
  assert.match(search.text, /<title>Lovesong<\/title>/);

  const uri = await call("getMediaURI", { id: trackId }, token);
  const stream = tag(uri.text, "getMediaURIResult")!;
  assert.match(stream, new RegExp(`^http://${HOST}/sonos/stream/`));
  // A format Sonos cannot play is transcoded.
  assert.match(stream, /\?format=mp3$/);
  assert.equal(tag(uri.text, "value"), `Bearer ${token}`);

  const url = origin + new URL(stream).pathname;
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { authorization: "Bearer nope" } })).status, 401);
  const authorised = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(authorised.status, 404, "the seeded file does not exist on disk");

  const pictures = [...tracks.text.matchAll(/<id>([^<]*)<\/id>[^]*?<title>([^<]*)<\/title>/g)].find(
    (match) => match[2] === "Pictures of You",
  )![1]!;
  const flacUri = await call("getMediaURI", { id: pictures }, token);
  const flacUrl = tag(flacUri.text, "getMediaURIResult")!;
  assert.doesNotMatch(flacUrl, /format=/, "FLAC plays natively");
  assert.match(tracks.text, /<mimeType>audio\/flac<\/mimeType>/);
  const headers = { authorization: `Bearer ${token}`, range: "bytes=0-99" };
  const partial = await fetch(origin + new URL(flacUrl).pathname, { headers });
  assert.equal(partial.status, 206);
  assert.equal((await partial.arrayBuffer()).byteLength, 100);

  const missing = await call("getMetadata", { id: "album:missing" }, token);
  assert.match(missing.text, /Client\.ItemNotFound/);
});

test("signs artwork URLs so they cannot be forged for another user", async () => {
  const { linkCode } = await link();
  const token = tag((await call("getDeviceAuthToken", { linkCode })).text, "authToken")!;
  const artists = await call("getMetadata", { id: "artists", index: "0", count: "5" }, token);
  const artUrl = tag(artists.text, "albumArtURI")!.replaceAll("&amp;", "&");
  const { pathname, search } = new URL(artUrl);
  const signed = await fetch(origin + pathname + search);
  assert.equal(
    await signed.text(),
    "Cover art not found",
    "a valid signature reaches artwork lookup",
  );
  const forged = pathname.replace(`/art/${aliceId}/`, `/art/${aliceId + 1}/`);
  assert.equal(await (await fetch(origin + forged + search)).text(), "Not found");
  assert.equal(await (await fetch(origin + pathname + "?sig=bad")).text(), "Not found");
});

test("lists and revokes links for the signed-in user only", async () => {
  const { linkCode } = await link();
  const token = tag((await call("getDeviceAuthToken", { linkCode })).text, "authToken")!;
  const mine = signedInAs(testUser(aliceId)).route("/", api);
  const { links } = await (await mine.request("/sonos", { headers: { host: HOST } })).json();
  assert.ok(links.length >= 1);

  const stranger = signedInAs(testUser(aliceId + 100)).route("/", api);
  const id = links[0].id;
  assert.equal((await stranger.request(`/sonos/links/${id}`, { method: "DELETE" })).status, 404);

  for (const entry of links) {
    assert.equal(
      (await mine.request(`/sonos/links/${entry.id}`, { method: "DELETE" })).status,
      200,
    );
  }
  const revoked = await call("getLastUpdate", {}, token);
  assert.match(revoked.text, /Client\.LoginUnauthorized/);

  assert.equal((await signedInAs(undefined).route("/", api).request("/sonos")).status, 401);
});

test("records a play only once Sonos reports enough listening", async () => {
  const { linkCode } = await link();
  const token = tag((await call("getDeviceAuthToken", { linkCode })).text, "authToken")!;
  const albums = await call("getMetadata", { id: "albums", index: "0", count: "5" }, token);
  const album = await call("getMetadata", { id: tag(albums.text, "id")!, count: "5" }, token);
  const trackId = tag(album.text, "id")!;
  const plays = () =>
    db
      .prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM play_events WHERE source = 'sonos'")
      .get()!.n;

  const before = plays();
  await call("reportPlaySeconds", { id: trackId, seconds: "5" }, token);
  assert.equal(plays(), before);
  assert.equal(
    (await call("reportPlaySeconds", { id: trackId, seconds: "45" }, token)).status,
    200,
  );
  assert.equal(plays(), before + 1);
});

test("records plays Sonos reports to the reporting endpoint", async () => {
  const { linkCode } = await link();
  const token = tag((await call("getDeviceAuthToken", { linkCode })).text, "authToken")!;
  const albums = await call("getMetadata", { id: "albums", index: "0", count: "5" }, token);
  const album = await call("getMetadata", { id: tag(albums.text, "id")!, count: "5" }, token);
  const objectId = tag(album.text, "id")!;
  const plays = () =>
    db
      .prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM play_events WHERE source = 'sonos'")
      .get()!.n;
  const report = (
    items: object[],
    authorization = `Bearer ${token}`,
    path = "/sonos/report/timePlayed",
  ) =>
    fetch(origin + path, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ items }),
    });

  const before = plays();
  assert.equal(
    (await report([{ type: "final", objectId, durationPlayedMillis: 45000 }], "nope")).status,
    401,
  );
  assert.equal(plays(), before);
  await report([{ type: "update", objectId, durationPlayedMillis: 45000 }]);
  await report([{ type: "final", objectId, durationPlayedMillis: 4000 }]);
  assert.equal(plays(), before, "only a final report with enough listening counts");
  assert.equal(
    (
      await report(
        [{ type: "final", objectId, durationPlayedMillis: 45000 }],
        token,
        "/sonos/report/v2.1/timePlayed",
      )
    ).status,
    200,
  );
  assert.equal(
    plays(),
    before + 1,
    "the token works with or without Bearer, and with a version in the path",
  );
});
