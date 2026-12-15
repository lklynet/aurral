import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import * as v from "valibot";
import { afterAll, afterEach, beforeEach, test, vi } from "vite-plus/test";
import type { RequestUser } from "../../backend/middleware/requestUser.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { testUser } from "../helpers/userFixtures.ts";
import { writeFlacFixture } from "../helpers/flacFixture.ts";

const [
  state,
  { db },
  { default: pluginRoutes },
  { pluginsDir, pluginDataFolder },
  { stopAllPlugins },
  { refreshInstalledPlugins, listPlugins },
  { flowPlaylistConfig },
  { websocketService },
  { deliverPluginEvent, emitPluginEvent, pluginEventDeliverySchema },
  { notificationQueue },
  { deliverQueuedNotification, queuedNotificationSchema },
  { scanMusicRoot },
  { getLibrary },
  { runDuePluginSchedules },
  { activePlugin, pluginInput, setSafeMode, whilePluginTests },
  { resolveRequestUser },
  { playlistOperationQueue },
  { logger },
  { default: importRoutes },
  libraryStore,
  { buildRadio },
  { addDiscoveryFeedback },
  { FlowTrackSource },
] = await setupIsolatedBackend(
  "plugins",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/routes/plugins.ts"),
  () => import("../../backend/services/plugins/pluginManifest.ts"),
  () => import("../../backend/services/plugins/pluginHost.ts"),
  () => import("../../backend/services/plugins/pluginService.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/websocketService.ts"),
  () => import("../../backend/services/plugins/pluginEvents.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/services/notificationService.ts"),
  () => import("../../backend/services/libraryFileScanner.ts"),
  () => import("../../backend/services/libraryQueryService.ts"),
  () => import("../../backend/services/plugins/pluginSchedule.ts"),
  () => import("../../backend/services/plugins/pluginStore.ts"),
  () => import("../../backend/services/auth.ts"),
  () => import("../../backend/services/playlists/playlistOperationQueue.ts"),
  () => import("../../backend/services/logger.ts"),
  () => import("../../backend/routes/playlists/handlers/imports.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/radio.ts"),
  () => import("../../backend/services/discovery/feedback.ts"),
  () => import("../../backend/services/flows/flowTrackSource.ts"),
);

const admin = testUser(1, { username: "admin", role: "admin" });
const owner = testUser(2, { username: "owner", permissions: { accessPlaylists: true } });
const stranger = testUser(3, { username: "stranger", permissions: { accessPlaylists: true } });

const routes = (user: RequestUser) =>
  signedInAs(user).route("/", pluginRoutes).route("/", importRoutes);
const json = (method: string, body: unknown) => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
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
  routes(admin).request(`/plugins/${id}`, json("PUT", { enabled: true, ...body }));
const actionsFor = async (user: RequestUser) =>
  (await (await routes(user).request("/plugins/actions")).json()).actions;
const run = (user: RequestUser, id: string, action: string, playlistId: string) =>
  routes(user).request(`/plugins/${id}/actions/${action}`, json("POST", { playlistId }));

let playlists = 0;
function ownedPlaylist() {
  playlists += 1;
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: `Road trip ${playlists}`,
    ownerUserId: owner.id,
  });
  assert.ok(playlist);
  return playlist.id;
}

const sendAction = { actions: [{ id: "send", label: "Send to Box", target: "playlist" }] };

beforeEach(() => resetDatabase(db));

afterEach(async () => {
  vi.restoreAllMocks();
  stopAllPlugins();
  await rm(pluginsDir(), { recursive: true, force: true });
  await rm(path.dirname(pluginDataFolder("any")), { recursive: true, force: true });
});

afterAll(async () => {
  await cleanupIsolatedState(state);
});

test("a playlist action shows once its plugin is on and set up, and gets the playlist", async () => {
  await install(
    "box",
    {
      ...sendAction,
      settings: [{ key: "token", label: "Token", type: "password", required: true }],
    },
    `export default { actions: { send: ({ settings, user, playlist }) => ({
      message: \`\${playlist.name} (\${playlist.kind}, \${playlist.tracks.length} tracks) for \${user.username} with \${settings.token}\`,
    }) } };`,
  );
  const playlistId = ownedPlaylist();

  assert.deepEqual(await actionsFor(owner), []);
  assert.equal((await turnOn("box")).status, 200);
  assert.deepEqual(await actionsFor(owner), []);
  assert.equal((await turnOn("box", { settings: { token: "secret" } })).status, 200);
  assert.deepEqual(await actionsFor(owner), [
    {
      pluginId: "box",
      pluginName: "Plugin box",
      id: "send",
      label: "Send to Box",
      target: "playlist",
      input: null,
    },
  ]);
  const ignored = await routes(owner).request(
    "/plugins/box/actions/send",
    json("POST", { playlistId, input: "not asked for" }),
  );
  assert.equal(ignored.status, 200);

  const response = await run(owner, "box", "send", playlistId);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    message: `Road trip ${playlists} (playlist, 0 tracks) for owner with secret`,
  });
  assert.equal((await run(stranger, "box", "send", playlistId)).status, 404);
  assert.notEqual(db.prepare("SELECT settings FROM plugins").pluck().get(), '{"token":"secret"}');
});

const gameAction = {
  actions: [
    {
      id: "game",
      label: "Playlist for a game",
      target: "playlists",
      input: { label: "Game", placeholder: "Gloomhaven", suggest: true },
    },
  ],
};
const suggest = (query: string) =>
  routes(owner).request("/plugins/games/actions/game/suggest", json("POST", { query }));
const suggestionsFor = async (query: string) => (await (await suggest(query)).json()).suggestions;

test("an action can ask for text, and the plugin can suggest values while it's typed", async () => {
  await install(
    "games",
    gameAction,
    `const started = Math.random();
    export default {
      actions: { game: ({ user, input, ...rest }) => ({
        message: \`\${input} for \${user.username} \${Object.keys(rest).includes("playlist")} \${started}\`,
      }) },
      suggest: { game: ({ query }) => {
        if (query === "boom") throw new Error("down");
        if (query === "odd") return [{ name: "Gloomhaven" }];
        if (query === "many") return ["x".repeat(201), ...Array.from({ length: 60 }, (_, i) => \`Game \${i}\`)];
        return ["Gloomhaven", " Gloomhaven ", "", "Gloomhaven: Jaws of the Lion"].map((name) => name + (query === "glo" ? "" : query));
      } },
    };`,
  );
  await turnOn("games");
  assert.deepEqual((await actionsFor(owner))[0], {
    pluginId: "games",
    pluginName: "Plugin games",
    id: "game",
    label: "Playlist for a game",
    target: "playlists",
    input: { label: "Game", placeholder: "Gloomhaven", suggest: true },
  });

  const play = (body: Record<string, unknown>) =>
    routes(owner).request("/plugins/games/actions/game", json("POST", body));
  const empty = await play({ input: "   " });
  assert.equal(empty.status, 400);
  assert.deepEqual(await empty.json(), { error: "Enter Game" });
  const ran = await (await play({ input: "  Gloomhaven " })).json();
  assert.match(ran.message, /^Gloomhaven for owner false /);

  assert.deepEqual(await suggestionsFor("glo"), ["Gloomhaven", "Gloomhaven: Jaws of the Lion"]);
  assert.deepEqual(await suggestionsFor("  "), []);
  assert.deepEqual(
    await suggestionsFor("many"),
    Array.from({ length: 10 }, (_, i) => `Game ${i}`),
  );
  // A failing or malformed answer only means no suggestions, however often.
  for (let attempt = 0; attempt < 4; attempt++) {
    assert.deepEqual(await suggestionsFor("boom"), []);
    assert.deepEqual(await suggestionsFor("odd"), []);
  }
  const [listed] = (await listPlugins()).plugins;
  assert.equal(listed?.enabled, true);
  assert.equal(listed?.lastError, null);
  assert.equal(
    (await (await play({ input: "Citadels" })).json()).message.split(" ").at(-1),
    ran.message.split(" ").at(-1),
  );

  await install(
    "box",
    sendAction,
    `export default { actions: { send: () => ({}) }, suggest: { send: () => ["x"] } };`,
  );
  await turnOn("box");
  const unasked = await routes(owner).request(
    "/plugins/box/actions/send/suggest",
    json("POST", { playlistId: ownedPlaylist(), query: "x" }),
  );
  assert.equal(unasked.status, 404);
});

test("a slow suggestion gives up without restarting the plugin", async () => {
  await install(
    "games",
    gameAction,
    `const started = Math.random();
    export default {
      actions: { game: () => ({ message: String(started) }) },
      suggest: { game: () => new Promise(() => {}) },
    };`,
  );
  await turnOn("games");
  const started = async () =>
    (
      await (
        await routes(owner).request("/plugins/games/actions/game", json("POST", { input: "x" }))
      ).json()
    ).message;
  const before = await started();

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    let answer: string[] | undefined;
    const pending = suggestionsFor("glo").then((found) => (answer = found));
    for (let waited = 0; !answer && waited < 15_000; waited += 500) {
      await vi.advanceTimersByTimeAsync(500);
    }
    await pending;
    assert.deepEqual(answer, []);
  } finally {
    vi.useRealTimers();
  }
  assert.equal(await started(), before);
  assert.equal((await listPlugins()).plugins[0]?.lastError, null);
});

test("a plugin runs its new code once its file changes, even when no one restarted it", async () => {
  const code = (message: string) =>
    `export default { actions: { send: () => ({ message: "${message}" }) } };`;
  await install("box", sendAction, code("first"));
  await turnOn("box");
  const playlistId = ownedPlaylist();
  const answer = async () => (await (await run(owner, "box", "send", playlistId)).json()).message;

  assert.equal(await answer(), "first");
  await writeFile(path.join(pluginsDir(), "box", "index.js"), code("second version"));
  assert.equal(await answer(), "second version");
});

test("saving one setting keeps the others, and an empty value clears it", async () => {
  await install(
    "box",
    {
      settings: [
        { key: "url", label: "URL", type: "text" },
        { key: "token", label: "Token", type: "password" },
      ],
    },
    "export default {};",
  );
  const save = (settings: Record<string, unknown>) =>
    routes(admin).request("/plugins/box", json("PUT", { settings }));
  const stored = async () =>
    (await listPlugins()).plugins.find((plugin) => plugin.id === "box")?.settings;

  await save({ url: "https://box.test" });
  await save({ token: "secret" });
  assert.deepEqual(await stored(), { url: "https://box.test", token: "secret" });
  await save({ url: "" });
  assert.deepEqual(await stored(), { token: "secret" });
});

test("a new plugin starts at the priority its manifest asks for, and an admin's choice outlasts an update", async () => {
  const priorityOf = async (id: string) =>
    (await listPlugins()).plugins.find((plugin) => plugin.id === id)?.priority;
  const lastResort = (extra: Record<string, unknown> = {}) => ({
    priority: 60,
    settings: [{ key: "gap", label: "Gap", type: "number", placeholder: "5" }],
    ...extra,
  });

  await install("plain", {}, "export default {};");
  await install("late", lastResort(), "export default {};");
  assert.equal(await priorityOf("plain"), 30);
  assert.equal(await priorityOf("late"), 60);
  assert.equal(
    (await listPlugins()).plugins.find((plugin) => plugin.id === "late")?.manifest?.settings[0]
      ?.placeholder,
    "5",
  );

  await routes(admin).request("/plugins/late", json("PUT", { priority: 40 }));
  await install("late", lastResort({ priority: 70, version: "1.1.0" }), "export default {};");
  assert.equal(await priorityOf("late"), 40);

  await install("loud", { priority: 5000 }, "export default {};");
  await install(
    "hint",
    { settings: [{ key: "a", label: "A", type: "text", placeholder: "x".repeat(61) }] },
    "export default {};",
  );
  const errors = Object.fromEntries(
    (await listPlugins()).plugins
      .filter((plugin) => ["loud", "hint"].includes(plugin.id))
      .map((plugin) => [plugin.id, plugin.error]),
  );
  assert.match(errors.loud ?? "", /priority/);
  assert.match(errors.hint ?? "", /placeholder/);
});

test("an admin-only action is hidden from other users and refused for them", async () => {
  await install(
    "retag",
    { actions: [{ id: "fix", label: "Fix tags", target: "playlist", admin: true }] },
    `export default { actions: { fix: () => ({ message: "Fixed" }) } };`,
  );
  await turnOn("retag");
  const playlistId = ownedPlaylist();

  assert.equal((await actionsFor(owner)).length, 0);
  assert.equal((await actionsFor(admin)).length, 1);
  assert.equal((await run(owner, "retag", "fix", playlistId)).status, 403);
  assert.equal((await run(admin, "retag", "fix", playlistId)).status, 200);
});

test("a plugin that answers wrongly or keeps crashing is blamed and turned off", async () => {
  await install(
    "flaky",
    sendAction,
    `let runs = 0;
    export default { actions: { send: () => {
      runs += 1;
      if (runs === 1) return { message: 5 };
      process.exit(3);
    } } };`,
  );
  await turnOn("flaky");
  const playlistId = ownedPlaylist();

  const invalid = await run(owner, "flaky", "send", playlistId);
  assert.equal(invalid.status, 502);
  assert.match(
    (await invalid.json()).error,
    /^Plugin flaky: returned something Aurral can't read at message/,
  );

  const crashed = await run(owner, "flaky", "send", playlistId);
  assert.match((await crashed.json()).error, /^Plugin flaky: its process stopped with exit code 3/);
  await run(owner, "flaky", "send", playlistId);

  const [flaky] = (await listPlugins()).plugins;
  assert.equal(flaky?.enabled, false);
  assert.match(String(flaky?.lastError), /Turned off after 3 failures in a row/);
  assert.equal((await run(owner, "flaky", "send", playlistId)).status, 404);
});

test("an error the plugin throws is reported without turning it off", async () => {
  await install(
    "down",
    sendAction,
    `export default { actions: { send: () => { throw new Error("Box is unreachable"); } } };`,
  );
  await turnOn("down");
  const playlistId = ownedPlaylist();
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await run(owner, "down", "send", playlistId);
      assert.equal((await response.json()).error, "Plugin down: Box is unreachable");
    }
    assert.deepEqual(
      warn.mock.calls.map(([category, message]) => [category, message]),
      Array.from({ length: 3 }, () => ["plugin:down", "Box is unreachable"]),
    );
  } finally {
    warn.mockRestore();
  }
  const [down] = (await listPlugins()).plugins;
  assert.equal(down?.enabled, true);
  assert.equal(down?.lastError, "Box is unreachable");
});

async function whileDatabaseIsLocked<T>(work: () => T) {
  const other = new Database(db.name);
  db.pragma("busy_timeout = 0");
  try {
    other.exec("BEGIN IMMEDIATE");
    return await work();
  } finally {
    other.exec("ROLLBACK");
    other.close();
    db.pragma("busy_timeout = 5000");
  }
}

test("a plugin's answer is kept when its status can't be saved because the database is busy", async () => {
  await install(
    "busy",
    sendAction,
    `export default { actions: { send: () => ({ message: "sent" }) } };`,
  );
  await turnOn("busy");
  const playlistId = ownedPlaylist();

  const response = await whileDatabaseIsLocked(() => run(owner, "busy", "send", playlistId));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { message: "sent" });
});

test("an error the plugin throws is reported as it is while the database is busy", async () => {
  await install(
    "unreachable",
    sendAction,
    `export default { actions: { send: () => { throw new Error("Box is unreachable"); } } };`,
  );
  await turnOn("unreachable");
  const playlistId = ownedPlaylist();
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

  const response = await whileDatabaseIsLocked(() => run(owner, "unreachable", "send", playlistId));

  assert.deepEqual(await response.json(), { error: "Plugin unreachable: Box is unreachable" });
  warn.mockRestore();
});

test("safe mode hides plugin actions and refuses to run them", async () => {
  await install(
    "box",
    { ...sendAction, test: true },
    `export default { test: () => null, actions: { send: () => null } };`,
  );
  await turnOn("box");
  const playlistId = ownedPlaylist();

  await routes(admin).request("/plugins/safe-mode", json("PUT", { enabled: true }));
  assert.deepEqual(await actionsFor(owner), []);
  assert.equal((await run(owner, "box", "send", playlistId)).status, 404);
  assert.equal((await routes(admin).request("/plugins/box/test", { method: "POST" })).status, 409);

  await routes(admin).request("/plugins/safe-mode", json("PUT", { enabled: false }));
  assert.deepEqual(await (await run(owner, "box", "send", playlistId)).json(), {
    message: "Send to Box finished",
  });
});

test("plugin folders that can't load are listed with the reason", async () => {
  await install("renamed", { id: "other" }, "");
  await install("future", { api: 2 }, "");
  await install("nothing", { downloadSource: { tracks: false } }, "");
  await install("fileless", { downloadSource: { files: true } }, "");
  await mkdir(path.join(pluginsDir(), "broken"), { recursive: true });
  await writeFile(path.join(pluginsDir(), "broken", "manifest.json"), "{");

  const listed = Object.fromEntries(
    (await listPlugins()).plugins.map((plugin) => [plugin.id, plugin.error]),
  );
  assert.deepEqual(listed, {
    broken: "manifest.json is not valid JSON",
    fileless: "manifest.json downloadSource: files needs albums",
    nothing: "manifest.json downloadSource: needs tracks or albums",
    future: "Needs plugin API 2. This Aurral runs plugin API 1.",
    renamed: "The folder has to be named other",
  });
  assert.equal(
    (await routes(admin).request("/plugins/renamed", json("PUT", { enabled: true }))).status,
    404,
  );
  assert.equal((await routes(admin).request("/plugins/broken", { method: "DELETE" })).status, 200);
  assert.deepEqual(
    (await listPlugins()).plugins.map((plugin) => plugin.id),
    ["fileless", "future", "nothing", "renamed"],
  );
});

test("only admins see and change plugins", async () => {
  await install("box", sendAction, `export default { actions: { send: () => null } };`);

  assert.equal((await routes(owner).request("/plugins")).status, 403);
  assert.equal(
    (await routes(owner).request("/plugins/box", json("PUT", { enabled: true }))).status,
    403,
  );
});

test("a turned-off capability is hidden and refused while the rest of the plugin works", async () => {
  await install(
    "box",
    {
      actions: [
        { id: "send", label: "Send to Box", target: "playlist" },
        { id: "share", label: "Share on Box", target: "playlist" },
      ],
    },
    `export default { actions: { send: () => null, share: () => null } };`,
  );
  await turnOn("box", { capabilities: { "action:send": false } });
  const playlistId = ownedPlaylist();

  assert.deepEqual(
    (await actionsFor(owner)).map((action: { id: string }) => action.id),
    ["share"],
  );
  assert.equal((await run(owner, "box", "send", playlistId)).status, 404);
  assert.equal((await run(owner, "box", "share", playlistId)).status, 200);
  assert.equal((await turnOn("box", { capabilities: { "action:nope": false } })).status, 400);

  await turnOn("box", { capabilities: { "action:send": true } });
  assert.equal((await actionsFor(owner)).length, 2);
});

test("Library actions receive their targets and can return safe links", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-plugin-library-"));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  for (const [index, title] of ["Night Drive", "Morning Run"].entries())
    await writeFlacFixture(path.join(root, `0${index + 1}.flac`), {
      title,
      artist: "Glass Coast",
      album_artist: "Glass Coast",
      album: "Lowlands",
      track: index + 1,
    });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const library = getLibrary({ availableOnly: true });
  const album = library.albums.find((entry) => entry.title === "Lowlands");
  assert.ok(album);
  const trackIds = library.tracks.map((track) => track.id);

  await install(
    "tags",
    {
      actions: [
        { id: "links", label: "Links", target: "artist" },
        { id: "unsafe", label: "Unsafe", target: "artist" },
        { id: "open", label: "Open", target: "artist" },
        { id: "unsafeOpen", label: "Unsafe open", target: "artist" },
        { id: "album", label: "Album", target: "album" },
        { id: "tracks", label: "Tracks", target: "track" },
      ],
    },
    `export default { actions: {
      links: ({ artist }) => ({ message: artist.name, links: [{ title: artist.albums[0].title, url: "https://example.org/", subtitle: "Label", timestamp: 1234 }] }),
      unsafe: () => ({ links: [{ title: "Click", url: "javascript:alert(1)" }] }),
      open: ({ artist }) => ({ message: artist.name, open: "https://example.org/release", links: [{ title: "Ignored", url: "https://example.org/" }] }),
      unsafeOpen: () => ({ open: "http://user:pass@example.org/" }),
      album: ({ album }) => ({ message: album.artist + " / " + album.title + ": " + album.tracks.map((track) => track.trackNumber + " " + track.title).join(", ") }),
      tracks: ({ tracks }) => ({ message: tracks.map((track) => track.title + " @ " + track.album + " " + (track.path !== null)).sort().join(", ") }),
    } };`,
  );
  await turnOn("tags");
  const runOn = (action: string, body: object) =>
    routes(owner).request(`/plugins/tags/actions/${action}`, json("POST", body));

  assert.deepEqual(await (await runOn("album", { albumId: album.id })).json(), {
    message: "Glass Coast / Lowlands: 1 Night Drive, 2 Morning Run",
  });
  assert.deepEqual(await (await runOn("tracks", { trackIds })).json(), {
    message: "Morning Run @ Lowlands true, Night Drive @ Lowlands true",
  });
  assert.equal((await runOn("album", { albumId: "missing" })).status, 404);
  const artistId = album.artistId;
  const linked = await runOn("links", { artistId });
  assert.deepEqual(await linked.json(), {
    message: "Glass Coast",
    artistMbid: library.artists.find((artist) => artist.id === artistId)?.mbid ?? null,
    links: [{ title: "Lowlands", url: "https://example.org/", subtitle: "Label", timestamp: 1234 }],
  });
  assert.equal((await runOn("unsafe", { artistId })).status, 502);
  assert.deepEqual(await (await runOn("open", { artistId })).json(), {
    message: "Glass Coast",
    open: "https://example.org/release",
  });
  assert.equal((await runOn("unsafeOpen", { artistId })).status, 502);
});

test("a background action answers right away and reports its result to the user who ran it", async () => {
  await install(
    "slow",
    { actions: [{ id: "sync", label: "Sync", target: "playlist", background: true }] },
    `export default { actions: { sync: async () => ({ message: "Synced 12 tracks" }) } };`,
  );
  await turnOn("slow");
  const playlistId = ownedPlaylist();
  const finished = new Promise<unknown[]>((resolve) => {
    vi.spyOn(websocketService, "broadcast").mockImplementation((...args) => {
      resolve(args);
      return 1;
    });
  });

  assert.deepEqual(await (await run(owner, "slow", "sync", playlistId)).json(), {
    message: "Sync started",
  });
  assert.deepEqual(await finished, [
    "plugins",
    { type: "plugin_action_finished", ok: true, message: "Synced 12 tracks" },
    { userId: owner.id },
  ]);
});

test("an event is queued for each subscribed plugin and delivered with its data", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "aurral-plugin-event-"));
  t.onTestFinished(() => rm(folder, { recursive: true, force: true }));
  const out = path.join(folder, "played.json");
  await install(
    "scrobble",
    { events: ["track.played"], settings: [{ key: "out", label: "Out", type: "text" }] },
    `export default { events: { "track.played": async (input) => {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(input.settings.out, JSON.stringify(input));
    } } };`,
  );
  const queued = () =>
    notificationQueue
      .list()
      .filter((job) => v.parse(queuedNotificationSchema, job.payload).kind === "plugin");
  const played = { track: { title: "Night Drive" }, playedAt: 5 };

  emitPluginEvent("track.played", played);
  assert.equal(queued().length, 0);

  await turnOn("scrobble", { settings: { out }, capabilities: { "event:track.played": false } });
  emitPluginEvent("track.played", played);
  assert.equal(queued().length, 0);

  await turnOn("scrobble", { capabilities: { "event:track.played": true } });
  emitPluginEvent("track.played", played);
  const [job] = queued();
  assert.ok(job);
  await deliverPluginEvent(v.parse(pluginEventDeliverySchema, job.payload));
  const input = JSON.parse(await readFile(out, "utf8"));
  assert.equal(input.event, "track.played");
  assert.deepEqual(input.track, { title: "Night Drive" });
  assert.equal(input.playedAt, 5);
  assert.equal(typeof input.libraryFolder, "string");

  emitPluginEvent("track.played", played);
  const [stale] = queued();
  assert.ok(stale);
  await install(
    "scrobble",
    { settings: [{ key: "out", label: "Out", type: "text" }] },
    "export default {};",
  );
  for (let attempt = 0; attempt < 3; attempt += 1)
    await deliverPluginEvent(v.parse(pluginEventDeliverySchema, stale.payload));
  assert.equal((await listPlugins()).plugins[0]?.enabled, true);
});

test("a plugin that never answers an event doesn't hold up Aurral's notifications", async () => {
  await install(
    "stuck",
    { events: ["track.played"] },
    `export default { events: { "track.played": () => new Promise(() => {}) } };`,
  );
  await turnOn("stuck");
  emitPluginEvent("track.played", { playedAt: 1 });
  const [job] = notificationQueue.list();
  assert.ok(job);

  await deliverQueuedNotification(v.parse(queuedNotificationSchema, job.payload));
});

test("an import list previews links on its hosts and refuses others", async () => {
  await install(
    "camp",
    { importList: { label: "Bandcamp", hosts: ["bandcamp.com"] } },
    `export default { importList: { fetch: ({ url }) => ({
      name: "Picks from " + new URL(url).hostname,
      tracks: [{ artist: "Glass Coast", title: "Night Drive" }, { artist: "", title: "" }],
    }) } };`,
  );
  await turnOn("camp");
  const preview = (url: string) =>
    routes(owner).request(
      "/playlists/import/preview",
      json("POST", { provider: "plugin:camp", externalId: url }),
    );

  const response = await preview("https://glasscoast.bandcamp.com/album/lowlands");
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.playlist.name, "Picks from glasscoast.bandcamp.com");
  assert.equal(body.trackCount, 1);
  assert.equal(body.skipped, 1);
  assert.equal((await preview("https://example.com/list")).status, 400);
  assert.equal((await preview("http://glasscoast.bandcamp.com/album/lowlands")).status, 400);
});

test("a canonical Deezer link reuses the owner's original sync across providers", async () => {
  await install(
    "deezer",
    { importList: { label: "Deezer", hosts: ["deezer.com"] } },
    `export default { importList: { fetch: ({ url }) => ({
      name: "Hits", canonicalUrl: url.includes("/bad") ? "https://unrelated.com/" : "https://www.deezer.com/playlist/123",
      tracks: [{ artist: "Example", title: "Hit" }],
    }) } };`,
  );
  await turnOn("deezer");
  const existing = flowPlaylistConfig.createStaticPlaylist({
    ownerUserId: owner.id,
    name: "Favorites",
    importSource: {
      provider: "deezer-playlist",
      externalId: "123",
      syncEnabled: true,
      syncIntervalHours: 12,
    },
  });
  const submit = (externalId: string) =>
    routes(owner).request(
      "/playlists/import",
      json("POST", { name: "Hits", provider: "plugin:deezer", externalId }),
    );
  const response = await submit("https://link.deezer.com/s/demo");
  assert.deepEqual(await response.json(), {
    success: true,
    alreadyAdded: true,
    playlistId: existing.id,
  });
  assert.equal((await submit("https://www.deezer.com/bad")).status, 502);
});

test("an import list that never changes imports once, whatever sync the request asks for", async () => {
  await install(
    "trip",
    { importList: { label: "Road Trip", hosts: ["maps.example.com"], sync: false } },
    `export default { importList: { fetch: () => ({
      name: "Portland to Boise",
      tracks: [{ artist: "Laura Gibson", title: "La Grande" }],
    }) } };`,
  );
  await turnOn("trip");
  const enqueue = vi
    .spyOn(playlistOperationQueue, "enqueuePayload")
    .mockImplementation(async () => ({ queued: true, operationId: 1 }));

  const lists = await (await routes(owner).request("/plugins/import-lists")).json();
  assert.equal(lists.importLists[0].sync, false);
  const response = await routes(owner).request(
    "/playlists/import",
    json("POST", {
      provider: "plugin:trip",
      externalId: "https://maps.example.com/dir/portland/boise",
      name: "Portland to Boise",
      syncEnabled: true,
      syncIntervalHours: 24,
    }),
  );

  assert.equal(response.status, 200);
  assert.partialDeepStrictEqual(enqueue.mock.calls[0]?.[0], {
    importSource: null,
    importProvider: "plugin:trip",
  });
});

test("a scheduled plugin runs once its interval passes and keeps files in its data folder", async () => {
  await install(
    "ticker",
    { schedule: "1h" },
    `import { readFile, writeFile } from "node:fs/promises";
    export default { async scheduled({ dataFolder }) {
      const file = dataFolder + "/runs";
      await writeFile(file, String(Number(await readFile(file, "utf8").catch(() => "0")) + 1));
    } };`,
  );
  const start = Date.now();
  const hours = (count: number) => start + count * 60 * 60_000;

  assert.deepEqual(await runDuePluginSchedules(start), []);
  await turnOn("ticker");
  assert.deepEqual(await runDuePluginSchedules(start), ["ticker"]);
  assert.deepEqual(await runDuePluginSchedules(hours(0.5)), []);
  assert.deepEqual(await runDuePluginSchedules(hours(1)), ["ticker"]);
  assert.equal(await readFile(path.join(pluginDataFolder("ticker"), "runs"), "utf8"), "2");

  await turnOn("ticker", { capabilities: { schedule: false } });
  assert.deepEqual(await runDuePluginSchedules(hours(3)), []);
  await routes(admin).request("/plugins/ticker", { method: "DELETE" });
  await assert.rejects(access(pluginDataFolder("ticker")));
});

test("a plugin's API key acts as an admin only while the plugin can run", async () => {
  await install("helper", { apiAccess: true }, "export default {};");
  await turnOn("helper");
  const plugin = activePlugin("helper");
  assert.ok(plugin);
  const key = pluginInput(plugin).api?.key ?? "";
  const userFor = (apiKey: string) => resolveRequestUser({ headers: { "x-api-key": apiKey } });

  assert.deepEqual(
    { username: userFor(key)?.username, role: userFor(key)?.role },
    { username: "plugin:helper", role: "admin" },
  );
  assert.equal(userFor(`${key}x`), null);

  await routes(admin).request("/plugins/helper", json("PUT", { enabled: false }));
  assert.equal(userFor(key), null);
  assert.equal((await whilePluginTests("helper", async () => userFor(key)))?.role, "admin");

  await turnOn("helper", { capabilities: { api: false } });
  assert.equal(userFor(key), null);
  await turnOn("helper", { capabilities: { api: true } });
  setSafeMode(true);
  assert.equal(userFor(key), null);
});

function libraryTracks(artistName: string, count: number) {
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: `artist:${artistName}`,
    name: artistName,
    mbid: null,
    metadata: null,
  });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: `album:${artistName}`,
    artistId: artist.id,
    title: `${artistName} LP`,
    metadata: null,
  });
  return Array.from({ length: count }, (_, index) => {
    const track = libraryStore.upsertLibraryTrack({
      identityKey: `track:${artistName}:${index}`,
      title: `${artistName} ${index}`,
      artistName,
      metadata: null,
    });
    libraryStore.linkLibraryAlbumTrack({
      albumId: album.id,
      trackId: track.id,
      trackNumber: index + 1,
    });
    libraryStore.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "aurral",
      path: `/music/${artistName}/${index}.flac`,
      format: "flac",
      durationMs: 60_000,
    });
    return track.id;
  });
}

const albumOf = (trackId: number) =>
  db
    .prepare<[number], { albumId: number }>(
      "SELECT album_id AS albumId FROM library_media_files WHERE track_id = ?",
    )
    .get(trackId)?.albumId;
const albumGroupsFor = (albumId: number | undefined) =>
  routes(owner).request(`/plugins/album-groups/${albumId}`);

test("an album groups plugin gets the user and album, and its groups reach the page", async () => {
  const [first, second] = libraryTracks("Portishead", 2);
  const groups = [
    {
      label: "Above",
      title: "Opening",
      detail: "Below",
      tracks: [
        { trackId: first },
        { trackId: second, title: "Part two", number: " II ", artist: " Orchestra " },
      ],
    },
  ];
  await install(
    "groups",
    { albumGroups: true },
    `export default { albumGroups: ({ user, album }) =>
      user.id === ${owner.id} && album.tracks.length === 2 ? { tab: " By work ", groups: ${JSON.stringify(groups)} } : null };`,
  );
  await turnOn("groups");

  const response = await albumGroupsFor(albumOf(first!));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    tab: "By work",
    groups: [
      {
        ...groups[0],
        tracks: [
          { trackId: first },
          { trackId: second, title: "Part two", number: "II", artist: "Orchestra" },
        ],
      },
    ],
  });
});

test("an album shows no groups when no plugin groups it, and an error when the plugin fails", async () => {
  const [track] = libraryTracks("Portishead", 2);
  const albumId = albumOf(track!);
  await install(
    "groups",
    { albumGroups: true },
    `export default { albumGroups() { throw new Error("down") } };`,
  );

  assert.equal((await (await routes(owner).request("/plugins/actions")).json()).albumGroups, false);
  assert.deepEqual(await (await albumGroupsFor(albumId)).json(), { tab: null, groups: [] });
  await turnOn("groups");
  assert.equal((await (await routes(owner).request("/plugins/actions")).json()).albumGroups, true);
  assert.equal((await albumGroupsFor(albumId)).status, 502);
  assert.equal((await albumGroupsFor(999_999)).status, 404);
  await turnOn("groups", { capabilities: { albumGroups: false } });
  assert.equal((await (await routes(owner).request("/plugins/actions")).json()).albumGroups, false);
  assert.deepEqual(await (await albumGroupsFor(albumId)).json(), { tab: null, groups: [] });

  await install(
    "empty-groups",
    { albumGroups: true },
    `export default { albumGroups: () => ({ tab: "By work", groups: [] }) };`,
  );
  await turnOn("empty-groups");
  assert.deepEqual(await (await albumGroupsFor(albumId)).json(), { tab: null, groups: [] });
});

const radioReturning = (body: string) => `export default { radio: (input) => ${body} };`;
const radioFor = (trackId: number, extra: { exclude?: string[]; limit?: number } = {}) =>
  buildRadio({
    userId: owner.id,
    user: owner,
    seed: { trackIds: [String(trackId)] },
    limit: 4,
    similarArtists: async () => [],
    ...extra,
  });

test("a radio plugin picks a song's radio, minus tracks Aurral can't play there", async () => {
  const [seed, queued, first, second, third] = libraryTracks("Portishead", 5);
  const [blocked] = libraryTracks("Morcheeba", 1);
  addDiscoveryFeedback(owner.id, { action: "block_artist", artistName: "Morcheeba" });
  const answer = [third, seed, queued, 999_999, first, third, blocked, second];
  await install(
    "mix",
    { radio: true },
    radioReturning(
      `input.seed.trackId === ${seed} && input.count === 4 && input.user.id === ${owner.id}
        ? { trackIds: ${JSON.stringify(answer)} }
        : null`,
    ),
  );
  await turnOn("mix");

  assert.deepEqual(await radioFor(seed!, { exclude: [String(queued)] }), [third, first, second]);
});

for (const [name, body] of [
  ["returns null", "null"],
  ["returns too few tracks", "({ trackIds: [] })"],
  ["throws", "{ throw new Error('server is down') }"],
]) {
  test(`song radio falls back to Aurral's own when the plugin ${name}`, async () => {
    const [seed, ...others] = libraryTracks("Portishead", 5);
    const code = name === "throws" ? `export default { radio() ${body} };` : radioReturning(body!);
    await install("mix", { radio: true }, code);
    await turnOn("mix");

    assert.deepEqual((await radioFor(seed!)).sort(), others.sort());
  });
}

test("song radio doesn't wait for a slow plugin", async () => {
  const [seed, ...others] = libraryTracks("Portishead", 5);
  await install("mix", { radio: true }, radioReturning("new Promise(() => {})"));
  await turnOn("mix");

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    let picks: number[] | undefined;
    const radio = radioFor(seed!).then((trackIds) => (picks = trackIds));
    for (let waited = 0; !picks && waited < 3000; waited += 100) {
      await vi.advanceTimersByTimeAsync(100);
    }
    await radio;
    assert.deepEqual(picks?.sort(), others.sort());
  } finally {
    vi.useRealTimers();
  }
});

test("artist radio and a turned-off radio capability don't call the plugin", async () => {
  const [seed] = libraryTracks("Portishead", 5);
  await install("mix", { radio: true }, radioReturning("{ throw new Error('called') }"));
  await turnOn("mix");
  const lastError = () =>
    db.prepare<[], { error: string | null }>("SELECT last_error AS error FROM plugins").get()
      ?.error;

  await buildRadio({
    userId: owner.id,
    user: owner,
    seed: { artists: [{ name: "Portishead" }] },
    similarArtists: async () => [],
  });
  await turnOn("mix", { capabilities: { radio: false } });
  await radioFor(seed!);

  assert.equal(lastError(), null);
});

const flowSourceReturning = (body: string) => `export default { flowSource: (input) => ${body} };`;
const seedFlowOwner = () =>
  db
    .prepare("INSERT INTO users (id, username, password_hash) VALUES (?, ?, '')")
    .run(owner.id, owner.username);
const flowFor = (mix: Record<string, number>, size = 4) =>
  new FlowTrackSource().buildFlowRunPlan({ size, mix, ownerUserId: owner.id });

test("a flow-source plugin's tracks join the flow, in order, with the plugin's name as the reason", async () => {
  seedFlowOwner();
  const [portishead] = libraryTracks("Portishead", 1);
  const [monologue] = libraryTracks("Monologue", 1);
  const [morcheeba] = libraryTracks("Morcheeba", 1);
  addDiscoveryFeedback(owner.id, { action: "block_artist", artistName: "Morcheeba" });
  await install(
    "similar",
    { flowSource: true },
    flowSourceReturning(
      `input.user.id === ${owner.id} && input.user.username === "owner" && input.count >= 4 && Array.isArray(input.artists)
        ? { trackIds: [${morcheeba}, ${monologue}, ${portishead}, ${portishead}, 999_999] }
        : null`,
    ),
  );
  await turnOn("similar");

  const plan = await flowFor({ plugins: 1 });

  assert.deepEqual(
    plan.primaryTracks.map((track) => [track.artistName, track.albumName, track.reason]),
    [
      ["Monologue", "Monologue LP", "From Plugin similar"],
      ["Portishead", "Portishead LP", "From Plugin similar"],
    ],
  );
});

for (const [name, body] of [
  ["returns null", "null"],
  ["throws", "{ throw new Error('service is down') }"],
]) {
  test(`a flow fill leaves the plugin's share empty when it ${name}`, async () => {
    seedFlowOwner();
    libraryTracks("Portishead", 2);
    const code =
      name === "throws" ? `export default { flowSource() ${body} };` : flowSourceReturning(body!);
    await install("similar", { flowSource: true }, code);
    await turnOn("similar");
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      assert.deepEqual((await flowFor({ plugins: 1 })).primaryTracks, []);
    } finally {
      warn.mockRestore();
    }
    const [similar] = (await listPlugins()).plugins;
    assert.equal(similar?.enabled, true);
  });
}

test("flows never call a plugin whose capability is off, in safe mode, or with a zero share", async () => {
  seedFlowOwner();
  libraryTracks("Portishead", 1);
  await install(
    "similar",
    { flowSource: true },
    flowSourceReturning("{ throw new Error('called') }"),
  );
  await turnOn("similar", { capabilities: { flowSource: false } });
  assert.deepEqual((await flowFor({ plugins: 1 })).primaryTracks, []);

  await turnOn("similar", { capabilities: { flowSource: true } });
  setSafeMode(true);
  assert.deepEqual((await flowFor({ plugins: 1 })).primaryTracks, []);
  setSafeMode(false);

  // A zero plugin share is never asked about, even with the capability on.
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
  try {
    assert.deepEqual((await flowFor({ discover: 100 })).primaryTracks, []);
  } finally {
    warn.mockRestore();
  }
  const lastError = () =>
    db.prepare<[], { error: string | null }>("SELECT last_error AS error FROM plugins").get()
      ?.error;
  assert.equal(lastError(), null);
});

test("splitPluginBudgets honors per-plugin selections and falls back to even", async () => {
  const { splitPluginBudgets } = await import("../../backend/services/plugins/pluginFlowSource.ts");
  const fake = (id: string) => ({ manifest: { id, name: id } }) as never;
  const plugins = [fake("alpha"), fake("beta")];
  assert.deepEqual(splitPluginBudgets(5, plugins, { alpha: 3, beta: 2 }), [3, 2]);
  // No stored per-plugin data (legacy flows): the old even split.
  assert.deepEqual(splitPluginBudgets(5, plugins, null), [3, 2]);
  assert.deepEqual(splitPluginBudgets(5, plugins, { alpha: 0, beta: 0 }), [3, 2]);
  // A plugin with no weight gets none of the share.
  assert.deepEqual(splitPluginBudgets(5, plugins, { alpha: 1, beta: 0 }), [5, 0]);
  // Largest-remainder: 4 tracks across three equally weighted plugins.
  assert.deepEqual(
    splitPluginBudgets(4, [fake("a"), fake("b"), fake("c")], { a: 1, b: 1, c: 1 }),
    [2, 1, 1],
  );
  assert.deepEqual(splitPluginBudgets(0, plugins, { alpha: 1 }), []);
});

test("per-plugin selections decide each plugin's share, not an even split", async () => {
  seedFlowOwner();
  const idsOf = (names: string[]) => names.flatMap((name) => libraryTracks(name, 1));
  const alphaIds = idsOf(["Alpha One", "Alpha Two", "Alpha Three"]);
  const betaIds = idsOf(["Beta One", "Beta Two"]);
  await install(
    "alpha",
    { flowSource: true },
    flowSourceReturning(`input.count === 3 ? { trackIds: ${JSON.stringify(alphaIds)} } : null`),
  );
  await install(
    "beta",
    { flowSource: true },
    flowSourceReturning(`input.count === 2 ? { trackIds: ${JSON.stringify(betaIds)} } : null`),
  );
  await turnOn("alpha");
  await turnOn("beta");

  const tracks = await new FlowTrackSource().getPluginSourceTracks(
    5,
    { pluginCounts: { alpha: 3, beta: 2 } },
    { ownerUserId: owner.id },
  );

  assert.deepEqual(
    tracks.map((track) => [track.artistName, track.reason]),
    [
      ["Alpha One", "From Plugin alpha"],
      ["Beta One", "From Plugin beta"],
      ["Alpha Two", "From Plugin alpha"],
      ["Beta Two", "From Plugin beta"],
      ["Alpha Three", "From Plugin alpha"],
    ],
  );
});

test("every flow-source plugin gets an even share of the plugin tracks", async () => {
  seedFlowOwner();
  const idsOf = (names: string[]) => names.flatMap((name) => libraryTracks(name, 1));
  const alphaIds = idsOf(["Alpha One", "Alpha Two", "Alpha Three"]);
  const betaIds = idsOf(["Beta One", "Beta Two", "Beta Three"]);
  await install(
    "alpha",
    { flowSource: true },
    flowSourceReturning(`input.count === 3 ? { trackIds: ${JSON.stringify(alphaIds)} } : null`),
  );
  await install(
    "beta",
    { flowSource: true },
    flowSourceReturning(`input.count === 3 ? { trackIds: ${JSON.stringify(betaIds)} } : null`),
  );
  await turnOn("alpha");
  await turnOn("beta");

  const tracks = await new FlowTrackSource().getPluginSourceTracks(
    6,
    {},
    { ownerUserId: owner.id },
  );

  assert.deepEqual(
    tracks.map((track) => [track.artistName, track.reason]),
    [
      ["Alpha One", "From Plugin alpha"],
      ["Beta One", "From Plugin beta"],
      ["Alpha Two", "From Plugin alpha"],
      ["Beta Two", "From Plugin beta"],
      ["Alpha Three", "From Plugin alpha"],
      ["Beta Three", "From Plugin beta"],
    ],
  );
});

test("a flow doesn't wait past ten seconds for a slow plugin", async () => {
  seedFlowOwner();
  libraryTracks("Portishead", 1);
  await install("similar", { flowSource: true }, flowSourceReturning("new Promise(() => {})"));
  await turnOn("similar");
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
  try {
    // Real timers: the 10s answer deadline only exists once the plugin
    // process is up, and fake timers starve that handshake.
    const tracks = await new FlowTrackSource().getPluginSourceTracks(
      4,
      {},
      { ownerUserId: owner.id },
    );
    assert.deepEqual(tracks, []);
  } finally {
    warn.mockRestore();
  }
  const [similar] = (await listPlugins()).plugins;
  assert.equal(similar?.enabled, true);
}, 20_000);
