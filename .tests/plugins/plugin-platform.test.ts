import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import * as v from "valibot";
import { afterAll, afterEach, beforeEach, test, vi } from "vite-plus/test";
import type { AppEnv, RequestUser } from "../../backend/middleware/requestUser.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { testUser } from "../helpers/userFixtures.ts";

const [
  state,
  { db },
  { dbOps },
  { api },
  { authenticate },
  { default: pluginRoutes },
  { default: importRoutes },
  { default: playerRoutes },
  { pluginsDir, pluginDataFolder },
  { stopAllPlugins },
  { refreshInstalledPlugins },
  { flowPlaylistConfig },
  { websocketService },
  { setSafeMode, forgetPlugin },
  { issuePluginUserToken },
  { searchPlugins },
  { readPlugin },
  { userOps },
  { callPluginTool },
  { createSession },
  { notificationQueue, playlistOperationQueue },
  { playlistOperationSchema, processPlaylistOperation },
  { deliverPluginEvent, pluginEventDeliverySchema },
  { PlayerConnectRegistry },
  { handlePlaybackStateChanged, resetPluginPlaybackObserver, waitForPluginPlaybackIdle },
  { deleteAlbum },
  { setLibraryManagement },
  { downloadTracker },
  libraryStore,
] = await setupIsolatedBackend(
  "plugin-platform",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/middleware/guards.ts"),
  () => import("../../backend/routes/plugins.ts"),
  () => import("../../backend/routes/playlists/handlers/imports.ts"),
  () => import("../../backend/routes/player.ts"),
  () => import("../../backend/services/plugins/pluginManifest.ts"),
  () => import("../../backend/services/plugins/pluginHost.ts"),
  () => import("../../backend/services/plugins/pluginService.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/websocketService.ts"),
  () => import("../../backend/services/plugins/pluginStore.ts"),
  () => import("../../backend/services/plugins/pluginUserTokens.ts"),
  () => import("../../backend/services/plugins/pluginSearch.ts"),
  () => import("../../backend/services/plugins/pluginStore.ts"),
  () => import("../../backend/db/helpers/users.ts"),
  () => import("../../backend/services/plugins/pluginMcp.ts"),
  () => import("../../backend/config/session-helpers.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/services/playlists/playlistOperations.ts"),
  () => import("../../backend/services/plugins/pluginEvents.ts"),
  () => import("../../backend/services/playerConnectService.ts"),
  () => import("../../backend/services/plugins/pluginPlayback.ts"),
  () => import("../../backend/services/library/deletion.ts"),
  () => import("../../backend/services/libraryManagementStore.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
);

const httpApp = new Hono<AppEnv>();
httpApp.use("/api/*", authenticate);
httpApp.route("/api", api);

const originalPort = process.env.PORT;
const server = serve({ fetch: httpApp.fetch, hostname: "127.0.0.1", port: 0 });
await new Promise<void>((resolve) => {
  if (server.listening) return resolve();
  server.once("listening", () => resolve());
});
const serverAddress = server.address();
assert.ok(serverAddress && typeof serverAddress === "object");
const serverPort = serverAddress.port;
process.env.PORT = String(serverPort);
const apiBaseUrl = `http://127.0.0.1:${serverPort}/api`;

const adminUser = testUser(1, { username: "admin", role: "admin" });

const routes = (user: RequestUser) =>
  signedInAs(user).route("/", pluginRoutes).route("/", importRoutes).route("/", playerRoutes);

const json = (method: string, body?: unknown) => ({
  method,
  headers: { "Content-Type": "application/json" },
  ...(body !== undefined && { body: JSON.stringify(body) }),
});

async function install(id: string, manifest: Record<string, unknown>, code: string) {
  const folder = path.join(pluginsDir(), id);
  await mkdir(folder, { recursive: true });
  await writeFile(
    path.join(folder, "manifest.json"),
    JSON.stringify({ id, name: `Plugin ${id}`, version: "1.0.0", api: 1, ...manifest }),
  );
  await writeFile(path.join(folder, "index.js"), code);
  await refreshInstalledPlugins();
}

const turnOn = (id: string, body: Record<string, unknown> = {}) =>
  routes(adminUser).request(`/plugins/${id}`, json("PUT", { enabled: true, ...body }));

async function saveQueuedPlaylist(playlistId: string) {
  const job = playlistOperationQueue.claim();
  assert.ok(job);
  const payload = v.parse(playlistOperationSchema, job.payload);
  assert.equal(payload.playlistId, playlistId);
  await processPlaylistOperation(payload);
  assert.ok(job.ack());
  const playlist = flowPlaylistConfig.getStaticPlaylist(playlistId);
  assert.ok(playlist);
  return playlist;
}

function seedAccounts() {
  dbOps.updateSettings({ onboardingComplete: true });
  const adminRow = userOps.createUser("admin", "hash", "admin", {
    accessPlaylists: true,
    accessFlows: true,
    addAlbum: true,
  });
  const aliceRow = userOps.createUser("alice", "hash", "user", {
    accessPlaylists: true,
    accessFlows: true,
    addAlbum: true,
  });
  const bobRow = userOps.createUser("bob", "hash", "user", {
    accessPlaylists: false,
    accessFlows: false,
    addAlbum: false,
  });
  assert.ok(adminRow && aliceRow && bobRow);
  return {
    admin: adminRow,
    alice: aliceRow,
    bob: bobRow,
    adminToken: createSession(adminRow.id).token,
    aliceToken: createSession(aliceRow.id).token,
    bobToken: createSession(bobRow.id).token,
  };
}

function seedClassicalAlbum() {
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "artist:beethoven",
    name: "Ludwig van Beethoven",
    mbid: null,
    metadata: null,
  });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: "album:beethoven:symphonies",
    artistId: artist.id,
    title: "Symphonies 1 & 2",
    albumArtist: "Ludwig van Beethoven",
    releaseDate: "1978",
    metadata: null,
  });
  const titles = [
    "Symphony No. 1 - I. Adagio molto",
    "Symphony No. 1 - II. Andante",
    "Symphony No. 2 - I. Adagio",
  ];
  const tracks = titles.map((title, index) => {
    const track = libraryStore.upsertLibraryTrack({
      identityKey: `track:beethoven:${index + 1}`,
      title,
      artistName: "Ludwig van Beethoven",
      metadata: null,
    });
    libraryStore.linkLibraryAlbumTrack({
      albumId: album.id,
      trackId: track.id,
      trackNumber: index + 1,
      discNumber: 1,
    });
    libraryStore.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "aurral",
      path: `/music/Beethoven/0${index + 1}.flac`,
      format: "flac",
      durationMs: 240_000,
    });
    return track;
  });
  const [t1, t2, t3] = tracks;
  assert.ok(t1 && t2 && t3);
  return { album, tracks: [t1, t2, t3] as const };
}

beforeEach(() => {
  resetDatabase(db);
  resetPluginPlaybackObserver();
});

afterEach(async () => {
  vi.restoreAllMocks();
  setSafeMode(false);
  stopAllPlugins();
  await rm(pluginsDir(), { recursive: true, force: true });
  await rm(path.dirname(pluginDataFolder("any")), { recursive: true, force: true });
});

afterAll(async () => {
  process.env.PORT = originalPort;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await cleanupIsolatedState(state);
});

test("Stage 0: manifest requires accepts supported host features and rejects unknown ones", async () => {
  await install(
    "modern",
    {
      api: 2,
      requires: ["pages", "userAccess", "sections", "search", "playerControl"],
      test: true,
    },
    `export default { test: ({ hostFeatures }) => ({ message: hostFeatures.join(",") }) };`,
  );
  await install(
    "future",
    {
      api: 2,
      requires: ["holographicUi"],
      test: true,
    },
    `export default { test: () => ({ message: "ok" }) };`,
  );

  const listResponse = await routes(adminUser).request("/plugins");
  assert.equal(listResponse.status, 200);
  const { plugins } = await listResponse.json();
  const modern = plugins.find((entry: { id: string }) => entry.id === "modern");
  const future = plugins.find((entry: { id: string }) => entry.id === "future");
  assert.ok(modern.manifest);
  assert.equal(future.manifest, null);
  assert.match(future.error, /holographicUi/);

  assert.equal((await turnOn("modern")).status, 200);
  const testRes = await routes(adminUser).request("/plugins/modern/test", { method: "POST" });
  assert.equal(testRes.status, 200);
  const { message } = await testRes.json();
  assert.match(message, /pages/);
  assert.match(message, /playerControl/);
});

test("Stage 1: album groups expose pluginId and page links, and Classical & Setlists pages resolve cleanly", async () => {
  const { album, tracks } = await seedClassicalAlbum();
  const [t1, t2, t3] = tracks;
  const listener = testUser(2, { username: "claire", permissions: { accessPlaylists: true } });

  await install(
    "classical",
    {
      albumGroups: true,
      pages: { home: { title: "Classical", page: "home", description: "Works & recordings" } },
      actions: [
        { id: "favorite", label: "Save as favorite", target: "page" },
        { id: "reindex", label: "Rebuild catalog", target: "page", admin: true },
      ],
    },
    `export default {
      albumGroups: ({ album }) => ({
        tab: "By work",
        groups: [
          {
            label: "Ludwig van Beethoven",
            title: "Symphony No. 1 in C Major",
            page: "works/beethoven-1",
            tracks: [
              { trackId: ${t1.id}, number: "I", title: "Adagio molto" },
              { trackId: ${t2.id}, number: "II", title: "Andante" },
            ],
          },
        ],
      }),
      page: ({ page }) => {
        if (page === "works/beethoven-1") {
          return {
            header: {
              title: "Symphony No. 1 in C Major",
              label: "Ludwig van Beethoven",
              artworkUrl: "https://example.com/beethoven.jpg",
              artworkAlbumId: 999999,
              trackIds: [${t1.id}, ${t2.id}],
            },
            sections: [
              {
                type: "recordings",
                title: "In your Library",
                items: [
                  {
                    id: "performance-1",
                    title: "Vienna Philharmonic",
                    detail: "Leonard Bernstein",
                    artworkUrl: "https://example.com/bernstein.jpg",
                    artworkAlbumId: ${album.id},
                    trackIds: [${t1.id}, ${t2.id}, 999999],
                    actions: [
                      { id: "favorite", label: "Save as favorite", payload: { perf: "vienna" } },
                      { id: "reindex", label: "Rebuild" },
                    ],
                  },
                ],
              },
              {
                type: "text",
                title: "Notes",
                body: "Premiered in Vienna in 1800.",
                items: [{ label: "Opus", value: "Op. 21" }],
              },
            ],
          };
        }
        if (page === "broken") throw new Error("catalog offline");
        return null;
      },
      actions: {
        favorite: ({ page, itemId, payload }) => ({
          message: \`Saved \${page}:\${itemId}:\${payload?.perf}\`,
          refresh: "page",
        }),
        reindex: () => ({ message: "Rebuilt" }),
      },
    };`,
  );
  await install(
    "setlists",
    {
      pages: true,
      importList: { label: "Setlist.fm", hosts: ["setlist.fm"] },
    },
    `export default {
      page: ({ page }) => {
        if (page !== "tours/radiohead-2025") return null;
        return {
          header: { title: "Radiohead", detail: "2025 tour" },
          sections: [
            {
              type: "links",
              title: "Shows",
              items: [
                {
                  id: "34cc517",
                  title: "Royal Arena",
                  detail: "Copenhagen, Denmark",
                  destination: {
                    type: "playlistPreview",
                    url: "https://www.setlist.fm/setlist/radiohead/2025/royal-arena.html",
                  },
                },
                {
                  id: "bad-host",
                  title: "Untrusted host",
                  destination: {
                    type: "playlistPreview",
                    url: "https://evil.example/setlist.html",
                  },
                },
              ],
            },
          ],
        };
      },
      importList: {
        fetch: () => ({ name: "Royal Arena", tracks: [{ artist: "Radiohead", title: "Let Down" }] }),
      },
    };`,
  );

  assert.equal((await turnOn("classical")).status, 200);
  assert.equal((await turnOn("setlists")).status, 200);

  const groupsRes = await routes(listener).request(`/plugins/album-groups/${album.id}`);
  assert.equal(groupsRes.status, 200);
  const groupsBody = await groupsRes.json();
  assert.equal(groupsBody.pluginId, "classical");
  assert.equal(groupsBody.groups[0].page, "works/beethoven-1");

  const workRes = await routes(listener).request("/plugins/classical/page?key=works/beethoven-1");
  assert.equal(workRes.status, 200);
  const work = await workRes.json();
  assert.equal(work.header.title, "Symphony No. 1 in C Major");
  assert.equal(work.header.artworkUrl, "https://example.com/beethoven.jpg");
  assert.equal(work.header.tracks.length, 2);
  const recording = work.sections[0].items[0];
  assert.match(recording.artworkUrl, new RegExp(`^/api/library/albums/${album.id}/cover\\?v=`));
  assert.equal(recording.totalTracks, 3);
  assert.equal(recording.availableTracks, 2);
  assert.equal(recording.unavailableTracks, 1);
  assert.deepEqual(
    recording.tracks.map((t: { libraryTrackId: number }) => t.libraryTrackId),
    [t1.id, t2.id],
  );
  // Non-admin listener should not see admin-only row action.
  assert.deepEqual(
    recording.actions.map((a: { id: string }) => a.id),
    ["favorite"],
  );

  // Triggering the row action passes page, itemId, and payload and returns refresh: "page".
  const favRes = await routes(listener).request(
    "/plugins/classical/actions/favorite",
    json("POST", {
      page: "works/beethoven-1",
      itemId: "performance-1",
      payload: { perf: "vienna" },
    }),
  );
  assert.equal(favRes.status, 200);
  assert.deepEqual(await favRes.json(), {
    message: "Saved works/beethoven-1:performance-1:vienna",
    refresh: "page",
  });

  // Setlists playlistPreview allows declared host and strips disallowed host.
  const tourRes = await routes(listener).request("/plugins/setlists/page?key=tours/radiohead-2025");
  assert.equal(tourRes.status, 200);
  const tour = await tourRes.json();
  assert.deepEqual(tour.sections[0].items[0].destination, {
    type: "playlistPreview",
    provider: "plugin:setlists",
    sourceLabel: "Setlist.fm",
    url: "https://www.setlist.fm/setlist/radiohead/2025/royal-arena.html",
  });
  assert.equal(tour.sections[0].items[1].destination, null);

  // Missing page -> 404; thrown error -> 502; pages capability off strips album group page link and 404s page route.
  assert.equal((await routes(listener).request("/plugins/classical/page?key=missing")).status, 404);
  const brokenRes = await routes(listener).request("/plugins/classical/page?key=broken");
  assert.equal(brokenRes.status, 502);
  assert.match((await brokenRes.json()).error, /Plugin classical: catalog offline/);

  assert.equal((await turnOn("classical", { capabilities: { pages: false } })).status, 200);
  const groupsNoPages = await (
    await routes(listener).request(`/plugins/album-groups/${album.id}`)
  ).json();
  assert.equal(groupsNoPages.groups[0].page, undefined);
  assert.equal(
    (await routes(listener).request("/plugins/classical/page?key=works/beethoven-1")).status,
    404,
  );
  assert.ok(t3.id > 0);
});

test("Stage 2: userAccess scopes playlists & history to the active listener, blocks admin/secret routes, enforces read-only on pages, revokes immediately, and never leaks into test_plugin", async () => {
  const { admin, alice, bob, adminToken, aliceToken, bobToken } = seedAccounts();
  vi.spyOn(playlistOperationQueue, "start").mockResolvedValue(undefined);

  // Seed distinct play history for alice and bob so read separation is proven.
  const now = Date.now();
  db.prepare(
    "INSERT INTO play_events (user_id, track_id, title, artist, album, played_at, created_at, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(alice.id, "t-a", "Alice Song", "Alice Artist", "Alice Album", now, now, "web");
  db.prepare(
    "INSERT INTO play_events (user_id, track_id, title, artist, album, played_at, created_at, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(bob.id, "t-b", "Bob Song", "Bob Artist", "Bob Album", now, now, "web");

  await install(
    "user-scope",
    {
      userAccess: true,
      pages: true,
      test: true,
      actions: [{ id: "probe", label: "Probe user access", target: "playlists" }],
    },
    `import { writeFile } from "node:fs/promises";
    export default {
      test: ({ userApi }) => ({ message: userApi ? "LEAKED" : "no-user-api" }),
      page: async ({ userApi }) => {
        const readRes = await fetch(\`\${userApi.url}/play-events?limit=10\`, {
          headers: { "X-Api-Key": userApi.key },
        });
        const readBody = await readRes.json();
        const writeRes = await fetch(\`\${userApi.url}/playlists/static-playlists\`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Api-Key": userApi.key },
          body: JSON.stringify({ name: "Should fail" }),
        });
        return {
          header: { title: readBody.events[0]?.title || "none" },
          sections: [
            {
              type: "text",
              items: [
                { label: "scope", value: userApi.scope },
                { label: "writeStatus", value: String(writeRes.status) },
              ],
            },
          ],
        };
      },
      actions: {
        probe: async ({ user, userApi, dataFolder }) => {
          await writeFile(\`\${dataFolder}/last-token.txt\`, userApi.key);
          const createRes = await fetch(\`\${userApi.url}/playlists/static-playlists\`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Api-Key": userApi.key },
            body: JSON.stringify({ name: \`\${user.username} Mix\` }),
          });
          const adminSettingsRes = await fetch(\`\${userApi.url}/settings\`, {
            headers: { "X-Api-Key": userApi.key },
          });
          const apiKeyRes = await fetch(\`\${userApi.url}/users/me/api-key\`, {
            headers: { "X-Api-Key": userApi.key },
          });
          const sessionsRes = await fetch(\`\${userApi.url}/auth/sessions\`, {
            headers: { "X-Api-Key": userApi.key },
          });
          const personalRes = await fetch(\`\${userApi.url}/plugins/personal\`, {
            headers: { "X-Api-Key": userApi.key },
          });
          const created = createRes.ok ? await createRes.json() : null;
          return {
            message: JSON.stringify({
              scope: userApi.scope,
              createStatus: createRes.status,
              playlistId: created?.playlistId ?? null,
              adminSettingsStatus: adminSettingsRes.status,
              apiKeyStatus: apiKeyRes.status,
              sessionsStatus: sessionsRes.status,
              personalStatus: personalRes.status,
            }),
          };
        },
      },
    };`,
  );

  // Before turning on, test MCP test_plugin cannot turn sample identity into live userApi.
  const mcpAnswer = JSON.parse(
    await callPluginTool("test_plugin", {
      id: "user-scope",
      path: "test",
      input: { user: { id: alice.id, username: "alice", role: "user" } },
    }),
  );
  assert.equal(mcpAnswer.ok, true);
  assert.equal(mcpAnswer.answer.message, "no-user-api");

  assert.equal((await turnOn("user-scope")).status, 200);

  // Alice creates a playlist -> owned by alice.id, blocked from admin/secret routes.
  const aliceRun = await fetch(`${apiBaseUrl}/plugins/user-scope/actions/probe`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
    body: "{}",
  });
  assert.equal(aliceRun.status, 200);
  const aliceReport = JSON.parse((await aliceRun.json()).message);
  assert.equal(aliceReport.scope, "act");
  assert.equal(aliceReport.createStatus, 200);
  assert.ok(aliceReport.playlistId);
  const alicePlaylist = await saveQueuedPlaylist(aliceReport.playlistId);
  assert.equal(alicePlaylist.ownerUserId, alice.id);
  assert.equal(aliceReport.adminSettingsStatus, 403);
  assert.equal(aliceReport.apiKeyStatus, 403);
  assert.equal(aliceReport.sessionsStatus, 403);
  assert.equal(aliceReport.personalStatus, 403);

  // Captured invocation token is revoked immediately once the action finishes!
  const leakedToken = (
    await readFile(path.join(pluginDataFolder("user-scope"), "last-token.txt"), "utf8")
  ).trim();
  assert.match(leakedToken, /^aurral_listener_/);
  const replayRes = await fetch(`${apiBaseUrl}/play-events`, {
    headers: { "X-Api-Key": leakedToken },
  });
  assert.equal(replayRes.status, 401);

  // Bob lacks accessPlaylists -> 403 when trying to create a playlist.
  const bobRun = await fetch(`${apiBaseUrl}/plugins/user-scope/actions/probe`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
    body: "{}",
  });
  assert.equal(bobRun.status, 200);
  const bobReport = JSON.parse((await bobRun.json()).message);
  assert.equal(bobReport.createStatus, 403);

  // Even when ADMIN triggers the action, userApi is downgraded to non-admin (admin routes return 403).
  const adminRun = await fetch(`${apiBaseUrl}/plugins/user-scope/actions/probe`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
    body: "{}",
  });
  assert.equal(adminRun.status, 200);
  const adminReport = JSON.parse((await adminRun.json()).message);
  assert.equal(adminReport.createStatus, 200);
  assert.ok(adminReport.playlistId);
  const adminPlaylist = await saveQueuedPlaylist(adminReport.playlistId);
  assert.equal(adminPlaylist.ownerUserId, admin.id);
  assert.equal(adminReport.adminSettingsStatus, 403);
  assert.equal(adminReport.apiKeyStatus, 403);

  // Passive page read uses scope "read": alice & bob each see ONLY their own play history, and POST is 403.
  const alicePageRes = await fetch(`${apiBaseUrl}/plugins/user-scope/page?key=home`, {
    headers: { Authorization: `Bearer ${aliceToken}` },
  });
  assert.equal(alicePageRes.status, 200);
  const alicePage = await alicePageRes.json();
  assert.equal(alicePage.header.title, "Alice Song");
  assert.deepEqual(alicePage.sections[0].items, [
    { label: "scope", value: "read" },
    { label: "writeStatus", value: "403" },
  ]);

  const bobPageRes = await fetch(`${apiBaseUrl}/plugins/user-scope/page?key=home`, {
    headers: { Authorization: `Bearer ${bobToken}` },
  });
  assert.equal(bobPageRes.status, 200);
  const bobPage = await bobPageRes.json();
  assert.equal(bobPage.header.title, "Bob Song");
  assert.deepEqual(bobPage.sections[0].items, [
    { label: "scope", value: "read" },
    { label: "writeStatus", value: "403" },
  ]);

  // Mid-flight revocation: suspending the user or enabling safe mode immediately invalidates an active token.
  const activeToken = issuePluginUserToken({
    pluginId: "user-scope",
    userId: alice.id,
    scope: "act",
    ttlMs: 30_000,
  });
  assert.ok(activeToken);
  const callHistory = () =>
    fetch(`${apiBaseUrl}/play-events`, { headers: { "X-Api-Key": activeToken.token } });
  try {
    assert.equal((await callHistory()).status, 200);
    userOps.updateUser(alice.id, { status: "suspended" });
    assert.equal((await callHistory()).status, 401);
    userOps.updateUser(alice.id, { status: "active" });
    assert.equal((await callHistory()).status, 200);
    setSafeMode(true);
    assert.equal((await callHistory()).status, 401);
    setSafeMode(false);
  } finally {
    activeToken.revoke();
  }
});

test("Stage 3: unified ActionAnswer, forms, folder restriction, and per-user encrypted personalSettings", async () => {
  const { tracks } = await seedClassicalAlbum();
  const { alice, bob } = seedAccounts();
  const aliceReq = testUser(alice.id, {
    username: "alice",
    permissions: { accessPlaylists: true },
  });
  const bobReq = testUser(bob.id, { username: "bob", permissions: { accessPlaylists: true } });

  // Folder type is valid in admin settings, invalid in personalSettings.
  await install(
    "bad-personal-folder",
    {
      personalSettings: [{ key: "dir", label: "Folder", type: "folder" }],
    },
    `export default {};`,
  );
  await install(
    "prefs",
    {
      settings: [{ key: "exportDir", label: "Export folder", type: "folder" }],
      personalSettings: [
        { key: "handle", label: "Handle", type: "text" },
        { key: "token", label: "API token", type: "password" },
        {
          key: "mode",
          label: "Mode",
          type: "select",
          options: [
            { value: "compact", label: "Compact" },
            { value: "full", label: "Full" },
          ],
        },
      ],
      pages: { home: { title: "Prefs", page: "home" } },
      actions: [
        {
          id: "playPick",
          label: "Play pick",
          target: "playlists",
          fields: [
            { key: "limit", label: "Limit", type: "number", required: true, min: 1, max: 10 },
          ],
        },
        { id: "bgSync", label: "Background sync", target: "playlists", background: true },
        { id: "dualBad", label: "Invalid dual effect", target: "playlists" },
      ],
    },
    `export default {
      page: ({ userSettings }) => ({
        header: { title: \`Hi \${userSettings.handle || "guest"} (\${userSettings.mode || "none"})\` },
        sections: [
          {
            type: "text",
            items: [{ label: "hasToken", value: String(Boolean(userSettings.token)) }],
          },
        ],
      }),
      actions: {
        playPick: ({ values, userSettings }) => ({
          message: \`Playing \${values.limit} for \${userSettings.handle || "guest"}\`,
          playback: { mode: "play", trackIds: [${tracks[0].id}, ${tracks[1].id}], label: "My Pick" },
          refresh: "page",
        }),
        bgSync: () => ({
          message: "Background done",
          destination: { type: "page", page: "home" },
          refresh: "playlists",
        }),
        dualBad: () => ({
          destination: { type: "page", page: "home" },
          playback: { mode: "play", trackIds: [${tracks[0].id}] },
        }),
      },
    };`,
  );

  const listBody = await (await routes(adminUser).request("/plugins")).json();
  const badFolder = listBody.plugins.find(
    (entry: { id: string }) => entry.id === "bad-personal-folder",
  );
  assert.equal(badFolder.manifest, null);

  assert.equal((await turnOn("prefs", { settings: { exportDir: "/tmp/exports" } })).status, 200);

  // Alice and Bob save isolated personal settings; secrets encrypted in SQLite and redacted in responses.
  assert.equal(
    (
      await routes(aliceReq).request(
        "/plugins/prefs/personal-settings",
        json("PUT", {
          settings: { handle: "alice-fm", token: "alice-super-secret", mode: "full" },
        }),
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await routes(bobReq).request(
        "/plugins/prefs/personal-settings",
        json("PUT", { settings: { handle: "bob-fm", mode: "compact" } }),
      )
    ).status,
    200,
  );

  const rawRow = db
    .prepare("SELECT settings FROM plugin_user_settings WHERE plugin_id = ? AND user_id = ?")
    .get("prefs", alice.id) as { settings: string };
  assert.ok(rawRow);
  assert.equal(rawRow.settings.includes("alice-super-secret"), false);

  const alicePersonal = await (await routes(aliceReq).request("/plugins/personal")).json();
  assert.equal(alicePersonal.plugins[0].values.handle, "alice-fm");
  assert.equal(alicePersonal.plugins[0].values.token, undefined);
  assert.deepEqual(alicePersonal.plugins[0].configuredSecrets, ["token"]);

  const bobPersonal = await (await routes(bobReq).request("/plugins/personal")).json();
  assert.equal(bobPersonal.plugins[0].values.handle, "bob-fm");
  assert.deepEqual(bobPersonal.plugins[0].configuredSecrets, []);

  // Pages reflect each listener's own personalSettings without leaking across users.
  const alicePage = await (await routes(aliceReq).request("/plugins/prefs/page?key=home")).json();
  assert.equal(alicePage.header.title, "Hi alice-fm (full)");
  assert.equal(alicePage.sections[0].items[0].value, "true");

  const bobPage = await (await routes(bobReq).request("/plugins/prefs/page?key=home")).json();
  assert.equal(bobPage.header.title, "Hi bob-fm (compact)");
  assert.equal(bobPage.sections[0].items[0].value, "false");

  await turnOn("prefs", { capabilities: { personalSettings: false } });
  const disabled = await (await routes(aliceReq).request("/plugins/prefs/page?key=home")).json();
  assert.equal(disabled.sections[0].items[0].value, "false");
  assert.equal(disabled.header.title, "Hi guest (none)");
  await turnOn("prefs", { capabilities: { personalSettings: true } });
  const restored = await (await routes(aliceReq).request("/plugins/prefs/page?key=home")).json();
  assert.deepEqual(restored, alicePage);

  // Field validation rejects out-of-range numbers; valid call returns resolved playback tracks + refresh.
  const badField = await routes(aliceReq).request(
    "/plugins/prefs/actions/playPick",
    json("POST", { values: { limit: 99 } }),
  );
  assert.equal(badField.status, 400);

  const playRes = await routes(aliceReq).request(
    "/plugins/prefs/actions/playPick",
    json("POST", { values: { limit: 2 } }),
  );
  assert.equal(playRes.status, 200);
  const playBody = await playRes.json();
  assert.equal(playBody.message, "Playing 2 for alice-fm");
  assert.equal(playBody.playback.mode, "play");
  assert.equal(playBody.playback.tracks.length, 2);
  assert.equal(playBody.refresh, "page");

  // Dual primary effects (destination + playback) rejected as invalid answer.
  const dualRes = await routes(aliceReq).request(
    "/plugins/prefs/actions/dualBad",
    json("POST", {}),
  );
  assert.equal(dualRes.status, 502);

  // Background action never steals focus with destination/playback; broadcasts only message + refresh.
  const events: unknown[] = [];
  const spy = vi.spyOn(websocketService, "broadcast").mockImplementation((_channel, event) => {
    events.push(event);
    return 1;
  });
  const bgRes = await routes(aliceReq).request("/plugins/prefs/actions/bgSync", json("POST", {}));
  assert.equal(bgRes.status, 200);
  await vi.waitFor(() => assert.equal(events.length, 1));
  assert.deepEqual(events[0], {
    type: "plugin_action_finished",
    ok: true,
    message: "Background done",
    refresh: "playlists",
  });
  spy.mockRestore();

  // Disconnect clears Alice's personal settings without touching Bob's or shared admin settings.
  assert.equal(
    (await routes(aliceReq).request("/plugins/prefs/personal-settings", { method: "DELETE" }))
      .status,
    200,
  );
  const aliceAfterClear = await (await routes(aliceReq).request("/plugins/personal")).json();
  assert.deepEqual(aliceAfterClear.plugins[0].values, {});
  const bobStillHas = await (await routes(bobReq).request("/plugins/personal")).json();
  assert.equal(bobStillHas.plugins[0].values.handle, "bob-fm");

  // Forgetting (uninstalling) plugin removes all remaining per-user data.
  forgetPlugin("prefs");
  const remaining = db
    .prepare("SELECT COUNT(*) AS count FROM plugin_user_settings WHERE plugin_id = ?")
    .get("prefs") as { count: number };
  assert.equal(remaining.count, 0);
});

test("embedded actions and suggestions receive their placement without a plugin page", async () => {
  await install(
    "embedded",
    {
      sections: ["artist"],
      actions: [{ id: "pick", label: "Pick", target: "page" }],
    },
    `export default {
    actions: { pick: ({ placement, sectionId, itemId, payload, values }) => ({
      message: [placement, sectionId, itemId, payload?.artist, values?.note].join("/")
    }) },
    suggest: { pick: ({ placement, sectionId, query }) => [placement + "/" + sectionId + "/" + query] },
  };`,
  );
  await turnOn("embedded");
  const path = "/plugins/embedded/actions/pick";
  const context = { placement: "artist", sectionId: "recent" };
  const post = (body: object, suffix = "") =>
    routes(adminUser).request(path + suffix, json("POST", body));
  const row = await post({ ...context, itemId: "first", payload: { artist: "Air" } });
  assert.equal(row.status, 200);
  assert.equal((await row.json()).message, "artist/recent/first/Air/");
  const form = await post({ ...context, values: { note: "Hello" } });
  assert.equal((await form.json()).message, "artist/recent///Hello");
  const suggestions = await post({ ...context, query: "Hi" }, "/suggest");
  assert.deepEqual((await suggestions.json()).suggestions, ["artist/recent/Hi"]);
  assert.equal((await post({ ...context, page: "home" })).status, 400);
  assert.equal((await post({ placement: "album" })).status, 404);
  await turnOn("embedded", { capabilities: { "section:artist": false } });
  assert.equal((await post(context)).status, 404);
});

test("Stage 4: contextual sections coexist, fail silently, and respect per-user hiding and home pinning", async () => {
  const { album } = await seedClassicalAlbum();
  const { alice, bob } = seedAccounts();
  const aliceReq = testUser(alice.id, {
    username: "alice",
    permissions: { accessPlaylists: true },
  });
  const bobReq = testUser(bob.id, { username: "bob", permissions: { accessPlaylists: true } });

  await install(
    "classical-sec",
    {
      pages: { home: { title: "Classical", page: "home" } },
      sections: ["artist", "album", "discover"],
    },
    `export default {
      page: () => ({ header: { title: "Classical Home" }, sections: [] }),
      sections: {
        artist: ({ artist }) => ({
          sections: [{ type: "links", title: "Works", items: [{ id: "w1", title: \`Works by \${artist.name}\` }] }],
        }),
        album: ({ album }) => ({
          sections: [{ type: "text", title: "Program notes", body: \`Notes for \${album.title}\` }],
        }),
        discover: () => ({
          sections: [{ type: "cards", title: "Featured composers", items: [{ id: "c1", title: "Beethoven" }] }],
        }),
      },
    };`,
  );
  await install(
    "setlists-sec",
    {
      sections: ["artist"],
    },
    `export default {
      sections: {
        artist: ({ artist }) => {
          if (artist.name === "Failing Artist") throw new Error("upstream down");
          return {
            sections: [{ type: "links", title: "Recent shows", items: [{ id: "s1", title: \`Show for \${artist.name}\` }] }],
          };
        },
      },
    };`,
  );

  assert.equal((await turnOn("classical-sec")).status, 200);
  assert.equal((await turnOn("setlists-sec")).status, 200);

  // Both plugins coexist on an artist page.
  const bothRes = await routes(aliceReq).request(
    `/plugins/sections/artist?artistId=${album.artist_id}`,
  );
  assert.equal(bothRes.status, 200);
  const both = await bothRes.json();
  assert.deepEqual(both.groups.map((g: { pluginId: string }) => g.pluginId).sort(), [
    "classical-sec",
    "setlists-sec",
  ]);

  // Failing plugin disappears silently while healthy plugin still renders.
  const partialRes = await routes(aliceReq).request(
    "/plugins/sections/artist?artistName=Failing%20Artist",
  );
  assert.equal(partialRes.status, 200);
  const partial = await partialRes.json();
  assert.deepEqual(
    partial.groups.map((g: { pluginId: string }) => g.pluginId),
    ["classical-sec"],
  );

  // Album and Discover sections work too.
  const albumSec = await (
    await routes(aliceReq).request(`/plugins/sections/album?albumId=${album.id}`)
  ).json();
  assert.equal(albumSec.groups[0].sections[0].body, "Notes for Symphonies 1 & 2");

  const discoverSec = await (await routes(aliceReq).request("/plugins/sections/discover")).json();
  assert.equal(discoverSec.groups[0].sections[0].items[0].title, "Beethoven");

  // Alice hides setlists-sec on artist pages and pins classical-sec home; Bob is unaffected.
  assert.equal(
    (
      await routes(aliceReq).request(
        "/plugins/setlists-sec/preferences",
        json("PUT", { hiddenPlacements: ["artist"] }),
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await routes(aliceReq).request(
        "/plugins/classical-sec/preferences",
        json("PUT", { pinned: true }),
      )
    ).status,
    200,
  );

  const aliceArtistAfterHide = await (
    await routes(aliceReq).request(`/plugins/sections/artist?artistId=${album.artist_id}`)
  ).json();
  assert.deepEqual(
    aliceArtistAfterHide.groups.map((g: { pluginId: string }) => g.pluginId),
    ["classical-sec"],
  );

  const bobArtist = await (
    await routes(bobReq).request(`/plugins/sections/artist?artistId=${album.artist_id}`)
  ).json();
  assert.equal(bobArtist.groups.length, 2);

  const aliceActions = await (await routes(aliceReq).request("/plugins/actions")).json();
  assert.equal(aliceActions.placements.homes[0].pinned, true);
  const bobActions = await (await routes(bobReq).request("/plugins/actions")).json();
  assert.equal(bobActions.placements.homes[0].pinned, false);

  // Admin turning off section:artist overrides for everyone.
  assert.equal(
    (await turnOn("classical-sec", { capabilities: { "section:artist": false } })).status,
    200,
  );
  const aliceNone = await (
    await routes(aliceReq).request(`/plugins/sections/artist?artistId=${album.artist_id}`)
  ).json();
  assert.equal(aliceNone.groups.length, 0);
});

test("Stage 5: unified plugin search deduplicates native matches, keeps provenance, cancels stale requests, and playlist preview/import supports maxTracks without premature downloads", async () => {
  const { tracks } = await seedClassicalAlbum();
  const listener = testUser(2, { username: "sam", permissions: { accessPlaylists: true } });
  const sharedArtistMbid = "11111111-1111-4111-8111-111111111111";
  vi.spyOn(playlistOperationQueue, "start").mockResolvedValue(undefined);

  await install(
    "search-a",
    {
      pages: true,
      search: { label: "Classical" },
      importList: { label: "Setlist.fm", hosts: ["setlist.fm"] },
    },
    `export default {
      page: () => ({ header: { title: "Work" }, sections: [] }),
      importList: {
        fetch: () => ({
          name: "Royal Arena Setlist",
          tracks: [
            { artist: "Radiohead", title: "Track 1" },
            { artist: "Radiohead", title: "Track 2" },
            { artist: "Radiohead", title: "Track 3" },
            { artist: "Radiohead", title: "Track 4" },
          ],
        }),
      },
      search: () => [
        { type: "page", id: "p1", title: "Beethoven Symphony No. 1", page: "works/beethoven-1" },
        { type: "track", id: "tr1", title: "Outside Catalog Song", artist: "Indie Band", trackId: ${tracks[0].id} },
        { type: "artist", id: "ar1", name: "Radiohead", mbid: "${sharedArtistMbid}" },
        { type: "playlist", id: "pl1", name: "Royal Arena", url: "https://www.setlist.fm/setlist/royal.html", trackCount: 4 },
        { type: "playlist", id: "pl-bad", name: "Bad host", url: "https://evil.example/list" },
      ],
    };`,
  );
  await install(
    "search-b",
    {
      search: { label: "Alt Catalog" },
    },
    `export default {
      search: () => [
        { type: "artist", id: "ar-dup", name: "Radiohead", mbid: "${sharedArtistMbid}" },
        { type: "album", id: "al1", title: "OK Computer", artist: "Radiohead", year: 1997 },
      ],
    };`,
  );

  assert.equal((await turnOn("search-a")).status, 200);
  assert.equal((await turnOn("search-b")).status, 200);

  const searchRes = await routes(listener).request("/plugins/search?q=radiohead");
  assert.equal(searchRes.status, 200);
  const { results } = await searchRes.json();

  // Duplicate artist MBID collapsed to 1; bad-host playlist dropped; valid playlist, track (with owned info), page, album kept with provenance.
  const artists = results.filter((r: { type: string }) => r.type === "artist");
  assert.equal(artists.length, 1);
  const playlists = results.filter((r: { type: string }) => r.type === "playlist");
  assert.equal(playlists.length, 1);
  assert.equal(playlists[0].provider, "plugin:search-a");
  assert.equal(playlists[0].sourceLabel, "Classical");
  const trackHit = results.find((r: { type: string }) => r.type === "track");
  assert.equal(trackHit.owned.libraryTrackId, tracks[0].id);
  assert.equal(
    results.some((r: { type: string }) => r.type === "page"),
    true,
  );
  assert.equal(
    results.some((r: { type: string }) => r.type === "album"),
    true,
  );

  // Previewing the playlist creates zero playlists and zero download jobs.
  const playlistsBefore = flowPlaylistConfig.getStaticPlaylists().length;
  const jobsBefore = (
    db.prepare("SELECT COUNT(*) AS count FROM download_jobs").get() as { count: number }
  ).count;
  const previewRes = await routes(listener).request(
    "/playlists/import/preview",
    json("POST", {
      provider: "plugin:search-a",
      externalId: "https://www.setlist.fm/setlist/royal.html",
      previewLimit: 2,
    }),
  );
  assert.equal(previewRes.status, 200);
  const previewBody = await previewRes.json();
  assert.equal(previewBody.trackCount, 4);
  assert.equal(previewBody.previewTracks.length, 2);
  assert.equal(flowPlaylistConfig.getStaticPlaylists().length, playlistsBefore);
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS count FROM download_jobs").get() as { count: number }).count,
    jobsBefore,
  );

  // Importing with maxTracks: 2 caps the imported tracks to 2.
  const importRes = await routes(listener).request(
    "/playlists/import",
    json("POST", {
      provider: "plugin:search-a",
      externalId: "https://www.setlist.fm/setlist/royal.html",
      name: "Top 2 Only",
      maxTracks: 2,
    }),
  );
  assert.equal(importRes.status, 200);
  const imported = await importRes.json();
  assert.ok(imported.playlistId);
  const saved = await saveQueuedPlaylist(imported.playlistId);
  assert.equal(saved.tracks.length, 2);

  // Stale search cancelled via AbortSignal does not mark plugin failed or turn it off.
  await install(
    "slow-search",
    { search: true },
    `export default {
      search: async () => {
        await new Promise((r) => setTimeout(r, 1500));
        return [{ type: "page", id: "late", title: "Late", page: "late" }];
      },
    };`,
  );
  assert.equal((await turnOn("slow-search")).status, 200);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 40);
  const aborted = await searchPlugins(listener, "late", { signal: controller.signal });
  assert.equal(
    aborted.results.some((entry) => entry.pluginId === "slow-search"),
    false,
  );
  const slowRecord = readPlugin("slow-search");
  assert.equal(slowRecord?.enabled, true);
  assert.equal(slowRecord?.lastError, null);
});

test("Stage 6: lifecycle events fire on writes, playback.changed coalesces slow subscribers with monotonic revisions, and playerControl gates /api/player/commands", async () => {
  const { album, tracks } = await seedClassicalAlbum();
  const { alice, aliceToken } = seedAccounts();

  await install(
    "events-watcher",
    {
      events: [
        "album.added",
        "album.removed",
        "playlist.created",
        "download.queued",
        "download.failed",
        "playback.changed",
      ],
      userAccess: true,
      actions: [{ id: "tryControl", label: "Try control without permission", target: "playlists" }],
    },
    `import { appendFile } from "node:fs/promises";
    const log = async (dataFolder, item) => {
      await appendFile(\`\${dataFolder}/events.ndjson\`, JSON.stringify(item) + "\\n");
    };
    export default {
      events: {
        "album.added": async ({ dataFolder, album }) => log(dataFolder, { event: "album.added", title: album.title }),
        "album.removed": async ({ dataFolder, album }) => log(dataFolder, { event: "album.removed", id: album.id }),
        "playlist.created": async ({ dataFolder, playlist }) => log(dataFolder, { event: "playlist.created", name: playlist.name }),
        "download.queued": async ({ dataFolder, track }) => log(dataFolder, { event: "download.queued", title: track.title }),
        "download.failed": async ({ dataFolder, error }) => log(dataFolder, { event: "download.failed", error }),
        "playback.changed": async ({ dataFolder, revision, status, device, position }) => {
          await new Promise((r) => setTimeout(r, 60));
          await log(dataFolder, { event: "playback.changed", revision, status, deviceId: device?.id ?? null, position });
        },
      },
      actions: {
        tryControl: async ({ userApi }) => {
          const res = await fetch(\`\${userApi.url}/player/commands\`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Api-Key": userApi.key },
            body: JSON.stringify({ command: { type: "pause" } }),
          });
          return { message: String(res.status) };
        },
      },
    };`,
  );

  await install(
    "remote-ctrl",
    {
      userAccess: true,
      playerControl: true,
      actions: [{ id: "queueTrack", label: "Queue via player API", target: "playlists" }],
    },
    `export default {
      actions: {
        queueTrack: async ({ userApi }) => {
          const devicesRes = await fetch(\`\${userApi.url}/player/devices\`, {
            headers: { "X-Api-Key": userApi.key },
          });
          const stateRes = await fetch(\`\${userApi.url}/player/state\`, {
            headers: { "X-Api-Key": userApi.key },
          });
          const cmdRes = await fetch(\`\${userApi.url}/player/commands\`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Api-Key": userApi.key },
            body: JSON.stringify({
              command: { type: "play_tracks", trackIds: [${tracks[0].id}], label: "Remote Pick" },
            }),
          });
          return {
            message: JSON.stringify({
              devices: (await devicesRes.json()).devices.length,
              status: (await stateRes.json()).state.status,
              cmdStatus: cmdRes.status,
              cmdOk: (await cmdRes.json()).ok,
            }),
          };
        },
      },
    };`,
  );

  // Zero playback subscribers before turning on -> handlePlaybackStateChanged does zero work.
  const sentMessages: { clientId: string; payload: unknown }[] = [];
  const registry = new PlayerConnectRegistry((clientId, payload) => {
    sentMessages.push({ clientId, payload });
    return true;
  });
  assert.equal(handlePlaybackStateChanged(alice.id, registry, 1000), false);

  assert.equal((await turnOn("events-watcher")).status, 200);
  assert.equal((await turnOn("remote-ctrl")).status, 200);

  // 1) Lifecycle events: playlist.created, download.queued, download.failed, album.added, album.removed.
  const createdPlaylist = flowPlaylistConfig.createStaticPlaylist({
    name: "Evening Jazz",
    ownerUserId: alice.id,
  });
  assert.ok(createdPlaylist);
  const jobId = downloadTracker.addJob(
    { artistName: "Miles Davis", trackName: "So What", albumName: "Kind of Blue" },
    `playlist:${createdPlaylist.id}`,
    { playlistId: createdPlaylist.id },
  );
  assert.ok(jobId);
  downloadTracker.setFailed(jobId, "no match found");
  const addedAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: "evt:album:new",
    artistId: album.artist_id,
    title: "Fresh Addition",
    metadata: { librarySource: "aurral", trackListComplete: true, monitored: true },
  });
  setLibraryManagement({ entityKind: "album", entityId: addedAlbum.id, monitorMode: "monitored" });
  const extraTrack = libraryStore.upsertLibraryTrack({
    identityKey: "evt:track:new",
    title: "Opening Track",
    artistName: "Ludwig van Beethoven",
    metadata: null,
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: addedAlbum.id,
    trackId: extraTrack.id,
    trackNumber: 1,
    discNumber: 1,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: extraTrack.id,
    albumId: addedAlbum.id,
    source: "aurral",
    path: path.join(state.baseDir, "downloads", "Beethoven", "fresh-01.flac"),
    format: "flac",
    durationMs: 120_000,
  });
  const removedResult = await deleteAlbum(addedAlbum.id, false);
  assert.equal("success" in removedResult && removedResult.success, true);

  // Drain queued plugin events directly using the real delivery function.
  const queuedJobs = notificationQueue.list();
  const pluginDeliveries = queuedJobs.filter(
    (entry) => (entry.payload as { kind?: string }).kind === "plugin",
  );
  for (const entry of pluginDeliveries) {
    assert.ok(pluginEventDeliverySchema);
    await deliverPluginEvent(entry.payload as Parameters<typeof deliverPluginEvent>[0]);
  }

  // 2) Live playback coalescing: play, normal 1s progress tick (suppressed), seek, pause, handoff, disconnect.
  const makeTrack = (id: string, title: string) => ({
    entryId: `e-${id}`,
    id,
    title,
    artist: "Beethoven",
    album: "Symphonies",
    src: `/api/library/stream/${id}`,
    artwork: null,
    durationMs: 240_000,
    isPreview: false,
    recordHistory: true,
  });

  const sendState = (
    clientId: string,
    overrides: Partial<{
      revision: number;
      isPlaying: boolean;
      position: number;
      updatedAt: number;
      currentTrack: ReturnType<typeof makeTrack> | null;
    }>,
  ) =>
    registry.handleMessage(clientId, alice.id, {
      type: "player_state",
      state: {
        revision: overrides.revision ?? 1,
        queueIncluded: true,
        currentTrack:
          overrides.currentTrack === undefined ? makeTrack("1", "Adagio") : overrides.currentTrack,
        currentIndex: 0,
        isPlaying: overrides.isPlaying ?? true,
        isStarting: false,
        isLoading: false,
        position: overrides.position ?? 10,
        duration: 240,
        volume: 0.8,
        muted: false,
        canSetVolume: true,
        outputLabel: "Speakers",
        playbackError: null,
        isShuffleEnabled: false,
        repeatMode: "off",
        updatedAt: overrides.updatedAt ?? 10_000,
      },
    });

  assert.equal(
    registry.handleMessage("dev-1", alice.id, {
      type: "player_hello",
      version: 1,
      writerId: "w1",
      name: "Desk",
      kind: "desktop",
      canSetVolume: true,
      outputLabel: "Speakers",
    }),
    true,
  );
  assert.equal(sendState("dev-1", { revision: 1, position: 10, updatedAt: 10_000 }), true);
  assert.equal(handlePlaybackStateChanged(alice.id, registry, 10_000), true);

  // Regular 1s tick -> suppressed!
  assert.equal(sendState("dev-1", { revision: 2, position: 11, updatedAt: 11_000 }), true);
  assert.equal(handlePlaybackStateChanged(alice.id, registry, 11_000), false);

  // Rapid burst while slow subscriber is still handling revision 1: seek -> pause -> device handoff -> disconnect.
  assert.equal(sendState("dev-1", { revision: 3, position: 95, updatedAt: 12_000 }), true);
  assert.equal(handlePlaybackStateChanged(alice.id, registry, 12_000), true);

  assert.equal(
    sendState("dev-1", { revision: 4, isPlaying: false, position: 95, updatedAt: 12_500 }),
    true,
  );
  assert.equal(handlePlaybackStateChanged(alice.id, registry, 12_500), true);

  // Device handoff to dev-2 playing -> new monotonic revision with dev-2.
  assert.equal(
    registry.handleMessage("dev-2", alice.id, {
      type: "player_hello",
      version: 1,
      writerId: "w2",
      name: "Phone",
      kind: "mobile",
      canSetVolume: false,
      outputLabel: "Headphones",
    }),
    true,
  );
  assert.equal(
    sendState("dev-2", { revision: 1, isPlaying: true, position: 96, updatedAt: 12_700 }),
    true,
  );
  assert.equal(handlePlaybackStateChanged(alice.id, registry, 12_700), true);

  await waitForPluginPlaybackIdle();

  registry.handleDisconnect("dev-1");
  registry.handleDisconnect("dev-2");
  assert.equal(handlePlaybackStateChanged(alice.id, registry, 13_000), true);

  await waitForPluginPlaybackIdle();

  const logged = (
    await readFile(path.join(pluginDataFolder("events-watcher"), "events.ndjson"), "utf8")
  )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

  assert.equal(
    logged.some((e) => e.event === "playlist.created" && e.name === "Evening Jazz"),
    true,
  );
  assert.equal(
    logged.some((e) => e.event === "download.queued" && e.title === "So What"),
    true,
  );
  assert.equal(
    logged.some((e) => e.event === "download.failed" && e.error === "no match found"),
    true,
  );
  assert.equal(
    logged.some((e) => e.event === "album.added" && e.title === "Fresh Addition"),
    true,
  );
  assert.equal(
    logged.some((e) => e.event === "album.removed" && e.id === addedAlbum.id),
    true,
  );

  const playbackEvents = logged.filter((e) => e.event === "playback.changed");
  // Coalesced: skipped intermediate stale states, saw dev-2 handoff, ended disconnected with monotonic revisions!
  assert.ok(playbackEvents.length >= 3 && playbackEvents.length < 5);
  assert.equal(playbackEvents[0].revision, 1);
  assert.equal(playbackEvents[0].status, "playing");
  assert.equal(playbackEvents[0].deviceId, "dev-1");
  assert.equal(
    playbackEvents.some((e) => e.deviceId === "dev-2" && e.status === "playing"),
    true,
  );
  const lastPlayback = playbackEvents[playbackEvents.length - 1];
  assert.equal(lastPlayback.status, "disconnected");
  assert.equal(lastPlayback.deviceId, null);
  assert.equal(lastPlayback.revision, 5);
  for (let i = 1; i < playbackEvents.length; i += 1) {
    assert.ok(playbackEvents[i].revision > playbackEvents[i - 1].revision);
  }

  // 3) Read-only playback.changed plugin WITHOUT playerControl is rejected with 403 on /api/player/commands!
  const forbiddenRes = await fetch(`${apiBaseUrl}/plugins/events-watcher/actions/tryControl`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
    body: "{}",
  });
  assert.equal(forbiddenRes.status, 200);
  assert.equal((await forbiddenRes.json()).message, "403");

  // 4) Plugin WITH playerControl inspects devices/state and dispatches play_tracks through PlayerConnectRegistry!
  const originalSend = websocketService.playerConnect.sendToClient;
  const dispatchedCommands: unknown[] = [];
  websocketService.playerConnect.sendToClient = (clientId, payload) => {
    const msg = payload as Record<string, unknown>;
    if (msg.type === "player_command") {
      dispatchedCommands.push(msg.command);
      queueMicrotask(() => {
        websocketService.playerConnect.handleMessage(clientId, alice.id, {
          type: "player_command_result",
          requestId: String(msg.requestId),
          toClientId: String(msg.fromClientId),
          ok: true,
          revision: 9,
        });
      });
    }
    return true;
  };
  try {
    assert.equal(
      websocketService.playerConnect.handleMessage("live-dev", alice.id, {
        type: "player_hello",
        version: 1,
        writerId: "w-live",
        name: "Living Room",
        kind: "desktop",
        canSetVolume: true,
        outputLabel: "DAC",
      }),
      true,
    );
    const ctrlRes = await fetch(`${apiBaseUrl}/plugins/remote-ctrl/actions/queueTrack`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
      body: "{}",
    });
    assert.equal(ctrlRes.status, 200);
    const ctrlReport = JSON.parse((await ctrlRes.json()).message);
    assert.equal(ctrlReport.devices, 1);
    assert.equal(ctrlReport.status, "stopped");
    assert.equal(ctrlReport.cmdStatus, 200);
    assert.equal(ctrlReport.cmdOk, true);
    assert.equal(dispatchedCommands.length, 1);
    const cmd = dispatchedCommands[0] as { type: string; tracks: { libraryTrackId: number }[] };
    assert.equal(cmd.type, "play_queue");
    assert.equal(cmd.tracks[0]?.libraryTrackId, tracks[0].id);
  } finally {
    websocketService.playerConnect.handleDisconnect("live-dev");
    websocketService.playerConnect.sendToClient = originalSend;
  }
});
