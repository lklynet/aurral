import "../helpers/unpacedMetadata.ts";
import assert from "node:assert/strict";
import { test, beforeAll, beforeEach, afterEach, afterAll, vi } from "vite-plus/test";
import {
  cleanupIsolatedState,
  listeningAddress,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { listen } from "../helpers/honoApp.ts";

const [
  state,
  { db },
  { dbOps, userOps },
  { app },
  { deezerGetArtistTopTracksById, deezerGetAlbumTracks },
  { http, HttpError },
  { createSession },
  { clearItunesCaches },
  { resumePausedServices },
] = await setupIsolatedBackend(
  "deezer-preview",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/app.ts"),
  () => import("../../backend/services/apiClients/index.ts"),
  () => import("../../lib/http.ts"),
  () => import("../../backend/config/session-helpers.ts"),
  () => import("../../backend/services/apiClients/itunes.ts"),
  () => import("../../backend/services/apiClients/outagePause.ts"),
);

let server: import("node:http").Server;
let baseUrl: string;

const signedLink = (trackId: string, issuedAt: number) =>
  `https://cdnt-preview.dzcdn.net/${trackId}.mp3?hdnea=exp=${Math.floor(issuedAt / 1000) + 900}`;

function stubDeezer(routes: Record<string, (query?: Record<string, unknown>) => unknown>) {
  const requests: string[] = [];
  vi.spyOn(http, "get").mockImplementation(async (url, config) => {
    requests.push(String(url));
    const route = routes[String(url)];
    if (!route) throw new Error(`unexpected request to ${url}`);
    return { status: 200, statusText: "OK", headers: {}, data: route(config?.query) };
  });
  return requests;
}

const requestPreview = (path: string) => fetch(`${baseUrl}${path}`, { redirect: "manual" });

beforeAll(async () => {
  server = await listen(app);
  baseUrl = `http://127.0.0.1:${listeningAddress(server).port}`;
});

beforeEach(() => {
  resetDatabase(db);
  clearItunesCaches();
  resumePausedServices();
  dbOps.updateSettings({
    onboardingComplete: true,
    integrations: { general: { authUser: "test", authPassword: "password" } },
    security: { localNetworkBypass: { enabled: false } },
  });
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  await cleanupIsolatedState(state);
});

test("a preview link from popular tracks still plays after Deezer's signed link expires", async () => {
  const requests = stubDeezer({
    "https://api.deezer.com/artist/101/top": () => ({
      data: [{ id: 7, title: "Song", preview: signedLink("7", Date.now()), duration: 30 }],
    }),
    "https://api.deezer.com/track/7": () => ({
      id: 7,
      title: "Song",
      preview: signedLink("7", Date.now()),
    }),
  });

  const [track] = await deezerGetArtistTopTracksById("101");
  assert.ok(track);
  assert.equal(track.preview_url, "/api/deezer/preview/7.mp3");

  const first = await requestPreview(track.preview_url);
  assert.equal(first.status, 302);
  assert.equal(first.headers.get("location"), signedLink("7", Date.now()));

  vi.advanceTimersByTime(20 * 60 * 1000);
  const later = await requestPreview(track.preview_url);
  assert.equal(later.status, 302);
  assert.equal(later.headers.get("location"), signedLink("7", Date.now()));
  assert.deepEqual(requests, [
    "https://api.deezer.com/artist/101/top",
    "https://api.deezer.com/track/7",
    "https://api.deezer.com/track/7",
  ]);
});

test("album tracks link only the tracks Deezer has a preview for", async () => {
  stubDeezer({
    "https://api.deezer.com/album/55/tracks": () => ({
      data: [
        { id: 8, title: "Playable", preview: signedLink("8", Date.now()) },
        { id: 9, title: "Silent", preview: "" },
      ],
    }),
  });

  const tracks = await deezerGetAlbumTracks("55");

  assert.deepEqual(
    tracks.map((track) => track.preview_url),
    ["/api/deezer/preview/8.mp3", null],
  );
});

test("a preview Deezer no longer has is a 404 and a Deezer outage is a 502", async () => {
  stubDeezer({
    "https://api.deezer.com/track/10": () => ({ error: { code: 800, message: "no data" } }),
    "https://api.deezer.com/track/11": () => ({ error: { code: 4, message: "Quota limit" } }),
  });

  assert.equal((await requestPreview("/api/deezer/preview/10.mp3")).status, 404);
  assert.equal((await requestPreview("/api/deezer/preview/11.mp3")).status, 502);
  assert.equal((await requestPreview("/api/deezer/preview/abc.mp3")).status, 404);
});

test("a downloaded preview comes from Aurral instead of redirecting to Deezer", async () => {
  const link = signedLink("12", Date.now());
  stubDeezer({
    "https://api.deezer.com/track/12": () => ({ id: 12, title: "Clip", preview: link }),
    [link]: () => Buffer.from("clip"),
  });

  const response = await requestPreview("/api/deezer/preview/12.mp3?download");

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "audio/mpeg");
  assert.equal(await response.text(), "clip");
});

test("a track found by artist and title plays its iTunes preview for a signed-in user", async () => {
  const link = "https://audio-ssl.itunes.apple.com/itunes-assets/preview-13.m4a";
  const requests: string[] = [];
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === baseUrl) return realFetch(input, init);
    requests.push(`${url.origin}${url.pathname}`);
    return Response.json(
      {
        results: [
          { trackId: 14, trackName: "Night Drive", artistName: "Someone Else", previewUrl: link },
          { trackId: 13, trackName: "Night Drive", artistName: "Neon Coast", previewUrl: link },
        ],
      },
      { headers: { "content-type": "text/javascript; charset=utf-8" } },
    );
  });
  const user = userOps.createUser("previewer", "password-hash");
  assert.ok(user);
  const path = "/api/deezer/preview?artist=Neon+Coast&track=Night+Drive";

  assert.equal((await requestPreview(path)).status, 401);
  const played = await requestPreview(`${path}&token=${createSession(user.id).token}`);

  assert.equal(played.status, 302);
  assert.equal(played.headers.get("location"), link);
  assert.deepEqual(requests, ["https://itunes.apple.com/search"]);
});

test("a preview request with a duration plays the copy of that length or none", async () => {
  const short = "https://audio-ssl.itunes.apple.com/itunes-assets/preview-15.m4a";
  const full = "https://audio-ssl.itunes.apple.com/itunes-assets/preview-16.m4a";
  const requests = stubDeezer({
    "https://itunes.apple.com/search": () => ({
      results: [
        {
          trackId: 15,
          trackName: "Slow Tide",
          trackTimeMillis: 180000,
          artistName: "Harbour",
          previewUrl: short,
        },
        {
          trackId: 16,
          trackName: "Slow Tide",
          trackTimeMillis: 242000,
          artistName: "Harbour",
          previewUrl: full,
        },
      ],
    }),
  });
  const user = userOps.createUser("lengthchecker", "password-hash");
  assert.ok(user);
  const path = `/api/deezer/preview?artist=Harbour&track=Slow+Tide&token=${createSession(user.id).token}`;

  const played = await requestPreview(`${path}&durationMs=242000`);
  assert.equal(played.status, 302);
  assert.equal(played.headers.get("location"), full);
  assert.equal((await requestPreview(`${path}&durationMs=300000`)).status, 404);
  assert.equal((await requestPreview(`${path}&durationMs=abc`)).status, 400);
  assert.equal((await requestPreview(`${path}&durationMs=0`)).status, 400);
  assert.deepEqual(requests, ["https://itunes.apple.com/search"]);
});

test("a friend's cover is looked up by name once, and a miss isn't asked again", async () => {
  const rawCover = "https://is1-ssl.mzstatic.com/image/thumb/Music/v4/ab/cd/100x100bb.jpg";
  const cover = "https://is1-ssl.mzstatic.com/image/thumb/Music/v4/ab/cd/600x600bb.jpg";
  const albumMbid = "11111111-1111-4111-8111-111111111111";
  const catalogueCover =
    "https://coverartarchive.org/release/22222222-2222-4222-8222-222222222222/front";
  const rawSoundtrack = "https://is1-ssl.mzstatic.com/image/thumb/Music/v4/ef/gh/100x100bb.jpg";
  const soundtrackCover = "https://is1-ssl.mzstatic.com/image/thumb/Music/v4/ef/gh/600x600bb.jpg";
  const requests = stubDeezer({
    [`https://data.aurral.org/v1/album/${albumMbid}`]: () => ({
      id: albumMbid,
      title: "In Rainbows",
      cover: catalogueCover,
    }),
    "https://data.aurral.org/v1/search/artist": () => ({ artists: [] }),
    "https://itunes.apple.com/search": (query) => {
      if (query?.entity === "album") {
        return {
          results: [
            {
              collectionId: 1,
              collectionName: "In Rainbows",
              artistName: "Radiohead",
              artworkUrl100: rawCover,
            },
          ],
        };
      }
      return {
        results: [
          {
            trackId: 2,
            trackName: "Overtown Lights",
            artistName: "Stanley Clarke",
            collectionName: "Grand Theft Auto VI: The Album",
            artworkUrl100: rawSoundtrack,
          },
          {
            trackId: 3,
            trackName: "雪 2026",
            artistName: "Bruno Wen-li",
            collectionName: "冬 2026",
            artworkUrl100: rawCover,
          },
        ],
      };
    },
  });
  const user = userOps.createUser("friend", "password-hash");
  assert.ok(user);
  const token = createSession(user.id).token;
  const art = (query: string) =>
    requestPreview(`/api/hub-link/friends/art?${query}&token=${token}`);

  const found = await art("artist=Radiohead&album=In+Rainbows");
  assert.equal(found.status, 302);
  assert.equal(found.headers.get("location"), cover);
  assert.equal((await art("artist=Nobody+Here")).status, 404);
  assert.equal((await art("artist=nobody+here")).status, 404);
  assert.equal(
    (await art("artist=Radiohead&album=In+Rainbows&w=96")).headers.get("location"),
    cover.replace("600x600", "100x100"),
  );
  const identified = await art(`artist=Radiohead&album=In+Rainbows&mbid=${albumMbid}`);
  assert.equal(identified.status, 302);
  assert.notEqual(identified.headers.get("location"), cover);
  const soundtrack = await art(
    "artist=Stanley+Clarke%2C+Robert+Glasper&album=Grand+Theft+Auto+VI%3A+The+Album&track=Overtown+Lights",
  );
  assert.equal(soundtrack.headers.get("location"), soundtrackCover);
  assert.equal(
    (await art("artist=Bruno+Wen-li&album=%E5%A4%8F+2026&track=%E5%A4%9C+2026")).status,
    404,
  );
  assert.deepEqual(requests, [
    "https://itunes.apple.com/search",
    "https://data.aurral.org/v1/search/artist",
    `https://data.aurral.org/v1/album/${albumMbid}`,
    "https://itunes.apple.com/search",
    "https://itunes.apple.com/search",
    "https://itunes.apple.com/search",
    "https://itunes.apple.com/search",
  ]);
});

test("profile artwork matches mixed-case Library MBIDs across aliases and skips caching transient metadata errors", async () => {
  const { db } = await import("../../backend/config/db-sqlite.ts");
  const releaseMbid = "33333333-3333-4333-8333-3333333333AA";
  const groupMbid = "44444444-4444-4444-8444-4444444444BB";
  const transientMbid = "55555555-5555-4555-8555-555555555555";
  const groupCover =
    "https://coverartarchive.org/release/66666666-6666-4666-8666-666666666666/front";
  const now = Date.now();
  const artistRow = db
    .prepare<[string, string, string, string, number, number], { id: number }>(
      `INSERT INTO library_artists (identity_key, mbid, name, sort_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(
      "mbid:mixed",
      "77777777-7777-4777-8777-7777777777CC",
      "Local Alias",
      "Local Alias",
      now,
      now,
    );
  assert.ok(artistRow);
  db.prepare(
    `INSERT INTO library_albums (identity_key, artist_id, mbid, release_group_mbid, title, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run("release:mixed", artistRow.id, releaseMbid, groupMbid, "Local Edition Title", now, now);

  let transientFails = true;
  const requests = stubDeezer({
    [`https://data.aurral.org/v1/album/${groupMbid.toLowerCase()}`]: () => ({
      id: groupMbid.toLowerCase(),
      title: "Canonical Album",
      cover: groupCover,
    }),
    [`https://data.aurral.org/v1/album/${transientMbid}`]: () => {
      if (transientFails) throw new Error("metadata outage");
      return { id: transientMbid, title: "Recovered", cover: groupCover };
    },
    "https://itunes.apple.com/search": () => ({ results: [] }),
  });

  const user = userOps.createUser("friend-mixed", "password-hash");
  assert.ok(user);
  const token = createSession(user.id).token;
  const art = (query: string) =>
    requestPreview(`/api/hub-link/friends/art?${query}&token=${token}`);

  const mapped = await art(
    `artist=Friend+Name&album=Friend+Title&mbid=${releaseMbid.toLowerCase()}`,
  );
  assert.equal(mapped.status, 302);
  assert.ok(requests.includes(`https://data.aurral.org/v1/album/${groupMbid.toLowerCase()}`));

  const duringOutage = await art(`artist=Outage+Artist&album=Outage+Album&mbid=${transientMbid}`);
  assert.equal(duringOutage.status, 404);
  transientFails = false;
  const recovered = await art(`artist=Outage+Artist&album=Outage+Album&mbid=${transientMbid}`);
  assert.equal(recovered.status, 302);
});

test("the authenticated clip fallback searches Deezer without retrying iTunes", async () => {
  const link = signedLink("53", Date.now());
  const requests = stubDeezer({
    "https://api.deezer.com/search/track": () => ({
      data: [{ id: 53, title: "Signal", artist: { name: "Beacon" }, duration: 231, preview: link }],
    }),
  });
  const user = userOps.createUser("fallback", "password-hash");
  assert.ok(user);
  const path = "/api/deezer/preview?artist=Beacon&track=Signal&durationMs=231200&provider=deezer";
  assert.equal((await requestPreview(path)).status, 401);
  const token = createSession(user.id).token;
  const result = await requestPreview(path + "&token=" + token);
  assert.equal(result.status, 302);
  assert.equal(result.headers.get("Location"), link);
  assert.equal(
    (await requestPreview(path.replace("231200", "120000") + "&token=" + token)).status,
    404,
  );
  assert.deepEqual(requests, ["https://api.deezer.com/search/track"]);
});

test("self-hosted previews pause rate-limited providers separately and recover", async () => {
  const user = userOps.createUser("throttle", "password-hash");
  assert.ok(user);
  const path = "/api/deezer/preview?artist=Beacon&track=Test&token=" + createSession(user.id).token;
  const get = vi.spyOn(http, "get").mockImplementation(async (url) => {
    if (String(url).includes("itunes.apple.com")) {
      throw new HttpError(
        "rate limited",
        { method: "GET", url: String(url) },
        {
          response: { status: 429, data: null, headers: {}, statusText: "Too Many Requests" },
        },
      );
    }
    return { status: 200, headers: {}, statusText: "OK", data: { error: { code: 4 } } };
  });
  for (const suffix of ["", "&provider=deezer"]) {
    await requestPreview(path + suffix);
    await requestPreview(path + suffix);
  }
  assert.equal(get.mock.calls.length, 2);
  vi.advanceTimersByTime(61000);
  await requestPreview(path);
  await requestPreview(path + "&provider=deezer");
  assert.equal(get.mock.calls.length, 4);
});
