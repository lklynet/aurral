import assert from "node:assert/strict";
import { afterAll, afterEach, beforeEach, test, vi } from "vite-plus/test";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { createFakeNavidrome } from "../helpers/fakeNavidrome.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import type { RequestUser } from "../../backend/middleware/requestUser.ts";

const [
  state,
  { db },
  { userOps },
  servers,
  { getPlayHistory },
  plex,
  libraryStore,
  { default: historyServersRoute },
] = await setupIsolatedBackend(
  "history-servers",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/historyServers.ts"),
  () => import("../../backend/services/playEventService.ts"),
  () => import("../../backend/services/plex.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/routes/historyServers.ts"),
);

const originalFetch = globalThis.fetch;
const DAY = 24 * 60 * 60;
let userId: number;

beforeEach(async () => {
  resetDatabase(db);
  userId = userOps.createUser("listener", "hash")!.id;
  const discovery = await import("../../backend/services/discovery/index.ts");
  vi.spyOn(discovery, "requestUserDiscoveryRefresh").mockReturnValue({
    enqueued: false,
    reason: "test",
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

afterAll(async () => {
  await cleanupIsolatedState(state);
});

const importedPlays = () =>
  db
    .prepare<[number], { title: string; source: string; track_id: string; played_at: number }>(
      "SELECT title, source, track_id, played_at FROM play_events WHERE user_id = ? ORDER BY played_at",
    )
    .all(userId);

test("Navidrome plays import once, stay out of the app's play list, and stay on disconnect unless deleted", async () => {
  const now = Math.floor(Date.now() / 1000);
  const navidrome = createFakeNavidrome({
    songs: [{ id: "song-1", title: "Roygbiv", artist: "Boards of Canada", duration: 151 }],
    scrobbles: [
      { id: 1, mediaFileId: "song-1", submissionTime: now - 2 * DAY },
      { id: 2, mediaFileId: "song-1", submissionTime: now - DAY / 2 },
    ],
  });
  globalThis.fetch = navidrome.fetch;
  const connection = { url: "http://navidrome.test", username: "listener", secret: "wrong" };

  await assert.rejects(
    servers.connectHistoryServer(userId, "navidrome", connection),
    servers.HistoryServerError,
  );
  await servers.connectHistoryServer(userId, "navidrome", { ...connection, secret: "password" });
  assert.deepEqual(await servers.syncHistoryServer(userId, "navidrome"), { imported: 2 });
  assert.deepEqual(await servers.syncHistoryServer(userId, "navidrome"), { imported: 0 });

  assert.deepEqual(
    importedPlays().map((play) => [play.title, play.source, play.track_id]),
    [
      ["Roygbiv", "navidrome", "navidrome:song-1"],
      ["Roygbiv", "navidrome", "navidrome:song-1"],
    ],
  );
  assert.deepEqual(getPlayHistory(userId), []);
  assert.equal(servers.listHistoryServers(userId)[0]?.plays, 2);

  await servers.disconnectHistoryServer(userId, "navidrome");
  assert.equal(importedPlays().length, 2);
  assert.deepEqual(servers.listHistoryServers(userId), []);

  await servers.connectHistoryServer(userId, "navidrome", { ...connection, secret: "password" });
  assert.deepEqual(await servers.syncHistoryServer(userId, "navidrome"), { imported: 0 });
  assert.equal(importedPlays().length, 2);

  await servers.disconnectHistoryServer(userId, "navidrome", { deletePlays: true });
  assert.deepEqual(importedPlays(), []);
  assert.deepEqual(servers.listHistoryServers(userId), []);
});

test("Navidrome favorites become the user's stars by MusicBrainz ID or name, and missing ones are counted", async () => {
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "boc",
    mbid: "69158f97-4c07-4c4e-baf8-4e4ab1ed666e",
    name: "Boards of Canada",
  });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: "mhtrtc",
    artistId: artist.id,
    title: "Music Has the Right to Children",
    albumArtist: artist.name,
  });
  ["Roygbiv", "Aquarius"].forEach((title, index) => {
    const track = libraryStore.upsertLibraryTrack({
      identityKey: title.toLowerCase(),
      mbid: index === 0 ? "a1b2c3d4-0000-4000-8000-000000000001" : null,
      title,
      artistName: artist.name,
    });
    libraryStore.linkLibraryAlbumTrack({
      albumId: album.id,
      trackId: track.id,
      trackNumber: index + 1,
    });
    libraryStore.upsertLibraryMediaFile({
      trackId: track.id,
      source: "aurral",
      path: `/library/Boards of Canada/MHTRTC/${title}.flac`,
      format: "flac",
      available: true,
    });
  });
  const navidrome = createFakeNavidrome({
    starred: {
      artist: [
        {
          name: "BoC",
          musicBrainzId: "69158F97-4C07-4C4E-BAF8-4E4AB1ED666E",
          starred: "2024-01-01T00:00:00Z",
        },
      ],
      album: [
        {
          name: "Music Has The Right To Children",
          artist: "Boards Of Canada",
          starred: "2024-01-02T00:00:00Z",
        },
      ],
      song: [
        {
          title: "Roygbiv (single edit)",
          artist: "Boards of Canada",
          album: "Music Has the Right to Children",
          musicBrainzId: "a1b2c3d4-0000-4000-8000-000000000001",
          starred: "2024-01-03T00:00:00Z",
        },
        {
          title: "Aquarius",
          artist: "Boards of Canada",
          album: "Music Has the Right to Children",
          duration: 359,
          starred: "2024-01-04T00:00:00Z",
        },
        { title: "Not Here", artist: "Nobody", album: "Nowhere", starred: "2024-01-05T00:00:00Z" },
      ],
    },
  });
  globalThis.fetch = navidrome.fetch;
  await servers.connectHistoryServer(userId, "navidrome", {
    url: "http://navidrome.test",
    username: "listener",
    secret: "password",
  });

  assert.deepEqual(await servers.importHistoryServerFavorites(userId, "navidrome"), {
    added: 4,
    missing: 1,
  });
  assert.deepEqual(await servers.importHistoryServerFavorites(userId, "navidrome"), {
    added: 0,
    missing: 1,
  });
  assert.deepEqual(
    db
      .prepare<[number], { entity_kind: string; entity_key: string; created_at: number }>(
        "SELECT entity_kind, entity_key, created_at FROM subsonic_stars WHERE user_id = ? ORDER BY created_at",
      )
      .all(userId),
    [
      { entity_kind: "artist", entity_key: "boc", created_at: Date.parse("2024-01-01T00:00:00Z") },
      {
        entity_kind: "album",
        entity_key: "mhtrtc",
        created_at: Date.parse("2024-01-02T00:00:00Z"),
      },
      {
        entity_kind: "song",
        entity_key: "roygbiv",
        created_at: Date.parse("2024-01-03T00:00:00Z"),
      },
      {
        entity_kind: "song",
        entity_key: "aquarius",
        created_at: Date.parse("2024-01-04T00:00:00Z"),
      },
    ],
  );

  await servers.disconnectHistoryServer(userId, "navidrome");
  assert.equal(
    db
      .prepare<[number], { stars: number }>(
        "SELECT COUNT(*) AS stars FROM subsonic_stars WHERE user_id = ?",
      )
      .get(userId)?.stars,
    4,
  );
});

test("a Navidrome too old to export listening history says so and keeps the error visible", async () => {
  const navidrome = createFakeNavidrome({ scrobbleHistory: false });
  globalThis.fetch = navidrome.fetch;
  await servers.connectHistoryServer(userId, "navidrome", {
    url: "http://navidrome.test",
    username: "listener",
    secret: "password",
  });

  await assert.rejects(
    servers.syncHistoryServer(userId, "navidrome"),
    (error: unknown) =>
      error instanceof servers.HistoryServerUnsupportedError &&
      /GET \/api\/scrobble returned 404/.test(error.message) &&
      /0\.64\.0 or newer/.test(error.message),
  );
  assert.deepEqual(importedPlays(), []);
  assert.match(servers.listHistoryServers(userId)[0]?.lastError ?? "", /0\.64\.0 or newer/);
});

test("an unsupported history server fails its sync job instead of retrying", async () => {
  const { resolveSystemTaskRetry } = await import("../../backend/services/systemTaskWorker.ts");
  assert.deepEqual(resolveSystemTaskRetry(new servers.HistoryServerUnsupportedError("Too old")), {
    action: "fail",
    message: "Too old",
  });
  assert.equal(
    resolveSystemTaskRetry(new servers.HistoryServerError("Navidrome history is unavailable")),
    undefined,
  );
});

test("Jellyfin play times convert from the server's local clock on their own date", async () => {
  const requests: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    requests.push(url.pathname);
    const body = (value: unknown) => Response.json(value);
    if (url.pathname === "/Users") return body([{ Name: "Listener", Id: "user-1" }]);
    if (url.pathname === "/Items") {
      return body({
        Items: [{ Id: "song", Name: "Song", Artists: ["Artist"], RunTimeTicks: 1_800_000_000 }],
      });
    }
    const sql = String(JSON.parse(String(init?.body)).CustomQueryString);
    if (sql.includes("localtime")) return body({ results: [["-18000"]] });
    return body({
      results: [
        ["2026-01-01 07:00:00.1234567", "song", "1767268800"],
        ["2026-07-01 08:00:00.1234567", "song", "1782907200"],
      ],
    });
  };

  await servers.connectHistoryServer(userId, "jellyfin", {
    url: "http://jellyfin.test",
    username: "listener",
    secret: "key",
  });
  await servers.syncHistoryServer(userId, "jellyfin");

  assert.deepEqual(
    importedPlays().map((play) => play.played_at),
    [Date.parse("2026-01-01T12:00:00Z"), Date.parse("2026-07-01T12:00:00Z")],
  );
  assert.ok(requests.includes("/user_usage_stats/submit_custom_query"));
});

test("a Jellyfin server without Playback Reporting says so and keeps the error visible", async () => {
  globalThis.fetch = async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/Users") return Response.json([{ Name: "listener", Id: "user-1" }]);
    return new Response("Not found", { status: 404 });
  };

  await assert.rejects(
    servers.connectHistoryServer(userId, "jellyfin", {
      url: "http://jellyfin.test",
      username: "listener",
      secret: "key",
    }),
    /Install the Playback Reporting plugin/,
  );
});

test("Plex imports only the signed-in account's tracks, using the server owner's token", async () => {
  const seen: (string | null)[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    seen.push(
      `${new Headers(init?.headers).get("x-plex-token")} ${url.searchParams.get("accountID")}`,
    );
    if (url.searchParams.has("type")) return Response.json({ MediaContainer: { size: 0 } });
    return Response.json({
      MediaContainer: {
        size: 2,
        Metadata: [
          {
            type: "track",
            historyKey: "/status/sessions/history/9",
            ratingKey: "42",
            viewedAt: 1_767_268_800,
            title: "Song",
            grandparentTitle: "Artist",
            parentTitle: "Album",
          },
          { type: "episode", historyKey: "/status/sessions/history/10", title: "Podcast" },
        ],
      },
    });
  };

  plex.savePlexServer({ url: "http://plex.test", token: "owner-token", sendPlaylists: false });
  await servers.connectPlexHistory(userId, {
    url: "http://plex.test",
    username: "listener",
    accountId: "7",
  });
  await servers.syncHistoryServer(userId, "plex");

  assert.deepEqual(seen, ["owner-token 7"]);
  assert.deepEqual(
    importedPlays().map((play) => [play.title, play.track_id, play.played_at]),
    [["Song", "plex:42", 1_767_268_800_000]],
  );
});

test("a Plex reply without history fails the sync instead of skipping it", async () => {
  globalThis.fetch = async () => Response.json({});
  plex.savePlexServer({ url: "http://plex.test", token: "owner-token", sendPlaylists: false });
  await servers.connectPlexHistory(userId, {
    url: "http://plex.test",
    username: "owner",
    accountId: "1",
  });

  await assert.rejects(servers.syncHistoryServer(userId, "plex"));
});

test("Plex history says so when the server is disconnected", async () => {
  plex.savePlexServer({ url: "http://plex.test", token: "owner-token", sendPlaylists: false });
  await servers.connectPlexHistory(userId, {
    url: "http://plex.test",
    username: "owner",
    accountId: "1",
  });
  plex.removePlexServer();

  await assert.rejects(servers.syncHistoryServer(userId, "plex"), /Plex isn't connected/);
});

test("Plex history stops when the admin connects a server, even at the same URL", async () => {
  const seen: string[] = [];
  globalThis.fetch = async (input) => {
    seen.push(String(input));
    return Response.json({ MediaContainer: { size: 0 } });
  };
  plex.savePlexServer({ url: "http://plex.test", token: "owner-token", sendPlaylists: false });
  await servers.connectPlexHistory(userId, {
    url: "http://plex.test",
    username: "owner",
    accountId: "1",
  });
  plex.savePlexServer({ url: "http://plex.test", token: "other-token", sendPlaylists: false });
  servers.forgetPlexHistoryServer();

  await assert.rejects(servers.syncHistoryServer(userId, "plex"), /The Plex server changed/);
  assert.deepEqual(seen, []);
});

test("connecting another account replaces the previous account's plays", async () => {
  const now = Math.floor(Date.now() / 1000);
  const navidrome = createFakeNavidrome({
    songs: [{ id: "song-1", title: "Roygbiv", artist: "Boards of Canada" }],
    scrobbles: [{ id: 1, mediaFileId: "song-1", submissionTime: now - 30 * DAY }],
  });
  globalThis.fetch = navidrome.fetch;
  const connection = { url: "http://navidrome.test", username: "first", secret: "password" };
  await servers.connectHistoryServer(userId, "navidrome", connection);
  await servers.syncHistoryServer(userId, "navidrome");

  await servers.connectHistoryServer(userId, "navidrome", { ...connection, username: "second" });
  assert.deepEqual(importedPlays(), []);
  assert.deepEqual(await servers.syncHistoryServer(userId, "navidrome"), { imported: 1 });
});

test("a disconnect during an import keeps the imported plays removed", async () => {
  const now = Math.floor(Date.now() / 1000);
  const navidrome = createFakeNavidrome({
    songs: [{ id: "song-1", title: "Roygbiv", artist: "Boards of Canada" }],
    scrobbles: [{ id: 1, mediaFileId: "song-1", submissionTime: now - DAY }],
  });
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/api/song") await servers.disconnectHistoryServer(userId, "navidrome");
    return navidrome.fetch(input, init);
  };
  await servers.connectHistoryServer(userId, "navidrome", {
    url: "http://navidrome.test",
    username: "listener",
    secret: "password",
  });

  assert.deepEqual(await servers.syncHistoryServer(userId, "navidrome"), { imported: 0 });
  assert.deepEqual(importedPlays(), []);
  assert.deepEqual(servers.listHistoryServers(userId), []);
});

test("admins configure the Navidrome/Jellyfin server URL and regular users connect their own account against it (#2483)", async () => {
  const adminUser = userOps.createUser("admin", "hash", "admin")!;
  const regularAccount: RequestUser = {
    id: userId,
    username: "listener",
    role: "user",
    permissions: {},
  };
  const adminAccount: RequestUser = {
    id: adminUser.id,
    username: "admin",
    role: "admin",
    permissions: {},
  };
  let currentUser: RequestUser = regularAccount;
  const app = signedInAs(() => currentUser).route("/", historyServersRoute);

  const outbound: string[] = [];
  const navidrome = createFakeNavidrome({
    songs: [{ id: "song-1", title: "Roygbiv", artist: "Boards of Canada" }],
    scrobbles: [
      { id: 1, mediaFileId: "song-1", submissionTime: Math.floor(Date.now() / 1000) - 60 },
    ],
  });
  globalThis.fetch = async (input, init) => {
    outbound.push(input instanceof Request ? input.url : String(input));
    return navidrome.fetch(input, init);
  };

  assert.equal(
    (
      await historyServersRoute.request("/history-servers/navidrome/server", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: "http://navidrome.test" }),
      })
    ).status,
    401,
  );
  assert.equal(
    (await historyServersRoute.request("/history-servers/navidrome/server", { method: "DELETE" }))
      .status,
    401,
  );

  assert.equal(
    (
      await app.request("/history-servers/navidrome/server", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: "http://127.0.0.1:4533" }),
      })
    ).status,
    403,
  );
  assert.equal(
    (await app.request("/history-servers/navidrome/server", { method: "DELETE" })).status,
    403,
  );
  assert.equal(
    (
      await app.request("/history-servers/navidrome", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          url: "http://169.254.169.254",
          username: "listener",
          secret: "password",
        }),
      })
    ).status,
    403,
  );
  assert.equal(outbound.length, 0);

  assert.equal(
    (
      await app.request("/history-servers/navidrome", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "listener", secret: "password" }),
      })
    ).status,
    400,
  );
  assert.equal(outbound.length, 0);

  currentUser = adminAccount;
  const saveServer = await app.request("/history-servers/navidrome/server", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: "http://navidrome.test" }),
  });
  assert.equal(saveServer.status, 200);

  const adminListing = await (await app.request("/history-servers")).json();
  assert.deepEqual(adminListing.configured.navidrome, {
    configured: true,
    url: "http://navidrome.test",
  });

  currentUser = regularAccount;
  const userListing = await (await app.request("/history-servers")).json();
  assert.deepEqual(userListing.configured.navidrome, { configured: true, url: null });

  const connect = await app.request("/history-servers/navidrome", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "listener", secret: "password" }),
  });
  assert.equal(connect.status, 200);
  const connectedBody = await connect.json();
  assert.equal(connectedBody.server.username, "listener");
  assert.equal(connectedBody.server.url, "");
  assert.ok(outbound.length > 0);
  assert.ok(outbound.every((target) => target.startsWith("http://navidrome.test/")));

  assert.deepEqual(await servers.syncHistoryServer(userId, "navidrome"), { imported: 1 });

  const update = await app.request("/history-servers/navidrome", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "listener" }),
  });
  assert.equal(update.status, 200);

  currentUser = adminAccount;
  assert.equal(
    (
      await app.request("/history-servers/navidrome/server", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: "http://navidrome-next.test" }),
      })
    ).status,
    200,
  );
  await assert.rejects(servers.syncHistoryServer(userId, "navidrome"), /server changed/i);

  outbound.length = 0;
  currentUser = regularAccount;
  const reconnectWithoutSecret = await app.request("/history-servers/navidrome", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "listener" }),
  });
  assert.equal(reconnectWithoutSecret.status, 400);
  assert.equal(outbound.length, 0);

  currentUser = adminAccount;
  assert.equal(
    (await app.request("/history-servers/navidrome/server", { method: "DELETE" })).status,
    204,
  );
  await assert.rejects(servers.syncHistoryServer(userId, "navidrome"), /isn't configured/i);
});

test("an existing admin Navidrome connection makes the server URL available to regular users until removed", async () => {
  const adminUser = userOps.createUser("admin", "hash", "admin")!;
  const navidrome = createFakeNavidrome();
  globalThis.fetch = navidrome.fetch;
  await servers.connectHistoryServer(adminUser.id, "navidrome", {
    url: "http://navidrome.legacy.test",
    username: "admin",
    secret: "password",
  });

  const app = signedInAs({
    id: userId,
    username: "listener",
    role: "user",
    permissions: {},
  }).route("/", historyServersRoute);
  const listing = await (await app.request("/history-servers")).json();
  assert.deepEqual(listing.configured.navidrome, { configured: true, url: null });

  const connect = await app.request("/history-servers/navidrome", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "listener", secret: "password" }),
  });
  assert.equal(connect.status, 200);
});
