import { test, beforeEach, afterAll, afterEach } from "vite-plus/test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const previousGroup = process.env.AURRAL_BACKGROUND_WORKER_GROUP;
const [
  state,
  { db },
  { dbOps, userOps },
  { playbackTaskQueue },
  { playlistManager },
  { flowPlaylistConfig, invalidateFlowPlaylistConfigCache },
  { downloadTracker },
  { playlistDisplayNames },
  plex,
  { systemTask },
] = await setupIsolatedBackend(
  "playlist-files",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/services/playlists/playlistManager.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/playlists/playlistFiles.ts"),
  () => import("../../backend/services/plex.ts"),
  () => import("../../backend/services/jobs/systemTasks.ts"),
);
process.env.AURRAL_BACKGROUND_WORKER_GROUP = "library";

const originalFetch = globalThis.fetch;

const { downloadRoot, libraryRoot } = playlistManager;

beforeEach(async () => {
  resetDatabase(db);
  invalidateFlowPlaylistConfigCache();
  downloadTracker.clearAll();
  dbOps.updateSettings({ onboardingComplete: true, flows: [], staticPlaylists: [] });
  await fs.rm(downloadRoot, { recursive: true, force: true });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  if (previousGroup === undefined) delete process.env.AURRAL_BACKGROUND_WORKER_GROUP;
  else process.env.AURRAL_BACKGROUND_WORKER_GROUP = previousGroup;
  await cleanupIsolatedState(state);
});

async function addDownloadedTrack(playlistId: string, title: string) {
  const file = path.join(downloadRoot, "Artist", "Album", `${title}.flac`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, title);
  const track = { artistName: "Artist", trackName: title, albumName: "Album", durationMs: 61_400 };
  const jobId = downloadTracker.addJob(track, "library");
  assert.ok(jobId != null);
  downloadTracker.setDone(jobId, file, "Album");
  assert.ok(
    flowPlaylistConfig.appendStaticPlaylistTracks(playlistId, [
      { ...track, canonicalJobId: jobId },
    ]),
  );
}

const playlistFiles = async () =>
  (await fs.readdir(libraryRoot).catch(() => [])).filter((file) => file.endsWith(".m3u")).sort();

function pendingSyncs() {
  const now = Date.now();
  return playbackTaskQueue.list().flatMap(({ kind, run_at: runAt, payload }) =>
    kind === "playback-playlist-sync" && payload
      ? [
          {
            delaySeconds: Math.round((runAt - now) / 1000),
            entityIds: payload.entityIds,
            rewrite: payload.rewrite,
          },
        ]
      : [],
  );
}

test("writes relative paths for Library tracks, keeps external paths absolute, and rewrites once later", async () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Road: Trip" });
  await addDownloadedTrack(playlist.id, "Song A");

  const externalDir = path.join(state.baseDir, "readonly-music");
  const externalFile = path.join(externalDir, "Band", "External.flac");
  await fs.mkdir(path.dirname(externalFile), { recursive: true });
  await fs.writeFile(externalFile, "External");
  const externalTrack = {
    artistName: "Band",
    trackName: "External",
    albumName: "Album",
    durationMs: 120_000,
  };
  const externalJobId = downloadTracker.addJob(externalTrack, "library");
  assert.ok(externalJobId != null);
  downloadTracker.setDone(externalJobId, externalFile, "Album");
  assert.ok(
    flowPlaylistConfig.appendStaticPlaylistTracks(playlist.id, [
      { ...externalTrack, canonicalJobId: externalJobId },
    ]),
  );

  await playlistManager.syncPlaylists({ entityIds: [playlist.id] });

  assert.deepEqual(await playlistFiles(), ["Road_ Trip.m3u"]);
  assert.equal(
    await fs.readFile(path.join(libraryRoot, "Road_ Trip.m3u"), "utf8"),
    `#EXTM3U\n#EXTINF:61,Artist - Song A\n../Artist/Album/Song A.flac\n#EXTINF:120,Band - External\n${externalFile}\n`,
  );
  const [rewrite] = pendingSyncs();
  assert.ok(rewrite);
  assert.deepEqual([rewrite.entityIds, rewrite.rewrite], [[playlist.id], true]);
  assert.ok(rewrite.delaySeconds >= 170);

  db.prepare("DELETE FROM jobs").run();
  await playlistManager.syncPlaylists({ entityIds: [playlist.id], rewrite: true });
  await playlistManager.syncPlaylists({ entityIds: [playlist.id] });
  assert.deepEqual(pendingSyncs(), []);
});

test("a later change pushes the pending rewrite out again", async () => {
  const first = flowPlaylistConfig.createStaticPlaylist({ name: "First" });
  const second = flowPlaylistConfig.createStaticPlaylist({ name: "Second" });
  await addDownloadedTrack(first.id, "Song A");
  await playlistManager.syncPlaylists({ entityIds: [first.id] });
  db.prepare("UPDATE jobs SET run_at = ?").run(Date.now() + 5000);

  await addDownloadedTrack(second.id, "Song B");
  await playlistManager.syncPlaylists({ entityIds: [second.id] });

  const [rewrite, ...rest] = pendingSyncs();
  assert.ok(rewrite);
  assert.deepEqual(rest, []);
  assert.deepEqual(rewrite.entityIds, [first.id, second.id]);
  assert.ok(rewrite.delaySeconds >= 170);
});

test("more tracks joining a pending sync keep its deadline", () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Busy" });
  playlistManager.requestPlaylistSync([playlist.id]);
  const deadline = Date.now() + 500;
  db.prepare("UPDATE jobs SET run_at = ?").run(deadline);
  playlistManager.requestPlaylistSync([playlist.id]);
  const [merged, ...rest] = playbackTaskQueue.list();
  assert.deepEqual(rest, []);
  assert.equal(merged?.run_at, deadline);
});

test("renaming, disabling, or deleting removes the old file", async () => {
  const flow = flowPlaylistConfig.createFlow({ name: "Morning", size: 10 });
  flowPlaylistConfig.setEnabled(flow.id, true);
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Keep" });
  await playlistManager.syncPlaylists();
  assert.deepEqual(await playlistFiles(), ["Keep.m3u", "Morning.m3u"]);

  flowPlaylistConfig.updateFlow(flow.id, { name: "Evening" });
  await playlistManager.syncPlaylists({ entityIds: [flow.id] });
  assert.deepEqual(await playlistFiles(), ["Evening.m3u", "Keep.m3u"]);

  flowPlaylistConfig.setEnabled(flow.id, false);
  await playlistManager.syncPlaylists({ entityIds: [flow.id] });
  assert.deepEqual(await playlistFiles(), ["Keep.m3u"]);

  flowPlaylistConfig.deleteStaticPlaylist(playlist.id);
  await playlistManager.syncPlaylists();
  assert.deepEqual(await playlistFiles(), []);
});

test("a rename that takes another playlist's file name moves that playlist's file too", async () => {
  const renamed = flowPlaylistConfig.createStaticPlaylist({ name: "Old" });
  const other = flowPlaylistConfig.createStaticPlaylist({ name: "Mix?" });
  await addDownloadedTrack(other.id, "Song B");
  await playlistManager.syncPlaylists();

  flowPlaylistConfig.updateStaticPlaylist(renamed.id, { name: "Mix:" });
  await playlistManager.syncPlaylists({ entityIds: [renamed.id] });

  assert.deepEqual(await playlistFiles(), ["Mix_ (2).m3u", "Mix_.m3u"]);
  assert.match(await fs.readFile(path.join(libraryRoot, "Mix_ (2).m3u"), "utf8"), /Song B/);
  assert.doesNotMatch(await fs.readFile(path.join(libraryRoot, "Mix_.m3u"), "utf8"), /Song B/);
});

test("names stay unique, and the oldest owner of a name keeps it bare", () => {
  const ana = userOps.createUser("ana", "hash")!.id;
  const bo = userOps.createUser("bo", "hash")!.id;
  const entities = [
    { id: "1", name: "mix", ownerUserId: bo, createdAt: 2 },
    { id: "2", name: "Mix", ownerUserId: ana, createdAt: 1 },
    { id: "3", name: "Solo", ownerUserId: ana, createdAt: 3 },
    { id: "4", name: "Solo", ownerUserId: ana, createdAt: 4 },
    { id: "5", name: "Solo (2)", ownerUserId: ana, createdAt: 5 },
  ];
  const names = playlistDisplayNames(entities);

  assert.deepEqual(
    entities.map((entity) => names.get(entity.id)),
    ["bo - mix", "Mix", "Solo", "Solo (2)", "Solo (2) (2)"],
  );
  assert.equal(playlistDisplayNames(entities.slice(0, 1)).get("1"), "mix");
});

const defaultSections = () => [
  { key: "2", type: "movie", Location: [{ path: downloadRoot }] },
  { key: "3", type: "artist", Location: [{ path: downloadRoot }] },
];

type FakePlaylist = { title: string; guid: string };

function fakePlex({
  uploadStatus = 200,
  sections = defaultSections(),
  playlists: existing = [],
}: {
  uploadStatus?: number;
  sections?: ReturnType<typeof defaultSections>;
  playlists?: FakePlaylist[];
} = {}) {
  const requests: string[] = [];
  const uploadPaths: string[] = [];
  const uploadedContents = new Map<string, string>();
  const playlists = new Map<string, FakePlaylist>();
  const fail = { deletes: false, unscanned: new Set<string>() };
  let playlistReads = 0;
  let nextKey = 1;
  for (const playlist of existing) playlists.set(String(nextKey++), playlist);
  // Plex keys an uploaded playlist by the file path it reads, which it stores as the guid.
  const store = (title: string, file: string) => {
    const guid = `com.plexapp.agents.none:///${file.replaceAll("\\", "/")}`;
    if ([...playlists.values()].some((playlist) => playlist.guid === guid)) return;
    playlists.set(String(nextKey++), { title, guid });
  };
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";
    if (url.href === "https://plex.tv/api/v2/user") return Response.json({ id: 5, username: "b" });
    if (url.pathname === "/accounts") return Response.json({ MediaContainer: { Account: [] } });
    if (url.pathname === "/library/sections")
      return Response.json({ MediaContainer: { Directory: sections } });
    if (url.pathname === "/playlists/upload") {
      const file = url.searchParams.get("path") ?? "";
      const title = path.basename(file, ".m3u");
      const status = fail.unscanned.has(title) ? 500 : uploadStatus;
      requests.push(`upload ${url.searchParams.get("sectionID")} ${path.basename(file)}`);
      uploadPaths.push(file);
      if (file) uploadedContents.set(title, await fs.readFile(file, "utf8"));
      if (status === 200) store(title, file);
      return new Response(null, { status });
    }
    if (url.pathname === "/playlists" && method === "GET") {
      playlistReads += 1;
      return Response.json({
        MediaContainer: {
          Metadata: [...playlists].map(([ratingKey, playlist]) => ({
            ...playlist,
            ratingKey,
            smart: false,
          })),
        },
      });
    }
    if (method === "DELETE") {
      if (fail.deletes) return new Response(null, { status: 503 });
      const key = url.pathname.split("/").pop() ?? "";
      requests.push(`delete ${playlists.get(key)?.title}`);
      playlists.delete(key);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  };
  return {
    requests,
    uploadPaths,
    uploadedContents,
    playlists,
    playlistReads: () => playlistReads,
    titles: () => [...playlists.values()].map((playlist) => playlist.title),
    fail,
  };
}

test("Plex gets each changed playlist file and loses renamed or emptied ones", async () => {
  plex.savePlexServer({ url: "http://plex.test", token: "token", sendPlaylists: true });
  const fake = fakePlex();
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Old" });
  flowPlaylistConfig.createStaticPlaylist({ name: "Empty" });
  await addDownloadedTrack(playlist.id, "Song A");

  await playlistManager.syncPlaylists();
  await playlistManager.syncPlaylists();
  flowPlaylistConfig.updateStaticPlaylist(playlist.id, { name: "New" });
  await playlistManager.syncPlaylists({ entityIds: [playlist.id] });

  assert.deepEqual(fake.requests, ["upload 3 Old.m3u", "delete Old", "upload 3 New.m3u"]);
  assert.deepEqual(fake.titles(), ["New"]);
  assert.equal(
    fake.uploadedContents.get("New"),
    `#EXTM3U\n#EXTINF:61,Artist - Song A\n${path.join(downloadRoot, "Artist", "Album", "Song A.flac")}\n`,
  );
  await assert.rejects(fs.access(path.join(libraryRoot, ".plex")));
  assert.equal(plex.plexPlaylistStatus().error, null);
});

test("a playlist keeps one Plex guid when its entries change shape", async () => {
  plex.savePlexServer({ url: "http://plex.test", token: "token", sendPlaylists: true });
  const fake = fakePlex();
  const filePath = path.join(libraryRoot, "Mix.m3u");
  const upload = { title: "Mix", path: filePath, empty: false };
  await fs.mkdir(libraryRoot, { recursive: true });
  const absolute = path.join(downloadRoot, "Artist", "Album", "Absolute.flac");
  await fs.writeFile(filePath, `#EXTM3U\n#EXTINF:1,Artist - Absolute\n${absolute}\n`, "utf8");

  await plex.sendPlaylistsToPlex(downloadRoot, { upload: [upload], remove: [] });
  assert.deepEqual(fake.titles(), ["Mix"]);
  assert.equal(fake.uploadPaths[0], path.join(libraryRoot, ".plex", "Mix.m3u"));

  await fs.writeFile(
    filePath,
    `#EXTM3U\n#EXTINF:1,Artist - Relative\n../Artist/Album/Relative.flac\n`,
    "utf8",
  );
  await plex.sendPlaylistsToPlex(downloadRoot, { upload: [upload], remove: [] });

  assert.deepEqual(fake.titles(), ["Mix"]);
  assert.equal(fake.playlists.size, 1);
  assert.equal(fake.uploadPaths[1], path.join(libraryRoot, ".plex", "Mix.m3u"));
});

test("an old unstaged Plex playlist is removed and hand-made copies stay", async () => {
  plex.savePlexServer({ url: "http://plex.test", token: "token", sendPlaylists: true });
  const oldGuid = `com.plexapp.agents.none:///${libraryRoot.replaceAll("\\", "/")}/Mix.m3u`;
  const handMade = "com.plexapp.agents.none:///music/Handmade/Mix.m3u";
  const bareGuid = "com.plexapp.agents.none://Mix.m3u";
  const fake = fakePlex({
    playlists: [
      { title: "Mix", guid: oldGuid },
      { title: "Mix", guid: handMade },
      { title: "Mix", guid: bareGuid },
    ],
  });
  const filePath = path.join(libraryRoot, "Mix.m3u");
  const secondPath = path.join(libraryRoot, "Other.m3u");
  await fs.mkdir(libraryRoot, { recursive: true });
  const m3u = `#EXTM3U\n#EXTINF:1,Artist - Relative\n../Artist/Album/Relative.flac\n`;
  await fs.writeFile(filePath, m3u, "utf8");
  await fs.writeFile(secondPath, m3u, "utf8");

  await plex.sendPlaylistsToPlex(downloadRoot, {
    upload: [
      { title: "Mix", path: filePath, empty: false },
      { title: "Other", path: secondPath, empty: false },
    ],
    remove: [],
  });

  assert.deepEqual(fake.requests, ["upload 3 Mix.m3u", "upload 3 Other.m3u", "delete Mix"]);
  assert.equal(fake.playlistReads(), 1);
  const guids = [...fake.playlists.values()].map((playlist) => playlist.guid);
  assert.ok(guids.some((guid) => guid.endsWith("/.plex/Mix.m3u")));
  assert.ok(guids.includes(handMade));
  assert.ok(guids.includes(bareGuid));
  assert.ok(!guids.includes(oldGuid));
});

test("Plex playlists go to the music library closest to the Library folder", async () => {
  plex.savePlexServer({ url: "http://plex.test", token: "token", sendPlaylists: true });
  const library = (key: string, title: string, folder: string) => ({
    key,
    title,
    type: "artist",
    Location: [{ path: "/elsewhere" }, { path: folder }],
  });
  const fake = fakePlex({
    sections: [
      library("3", "Everything", path.dirname(downloadRoot)),
      library("4", "Music", `${downloadRoot}/`),
    ],
  });
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Mix" });
  await addDownloadedTrack(playlist.id, "Song A");

  await playlistManager.syncPlaylists();
  assert.deepEqual(fake.requests, ["upload 4 Mix.m3u"]);
  assert.equal(plex.plexPlaylistStatus().note, null);

  fakePlex({
    sections: [
      library("3", "Everything", path.dirname(downloadRoot)),
      library("4", "Music", `${downloadRoot}/`),
      library("5", "Music 2", downloadRoot),
    ],
  });
  await playlistManager.syncPlaylists({ rewrite: true });
  assert.equal(
    plex.plexPlaylistStatus().note,
    `Plex libraries "Music" and "Music 2" share ${downloadRoot}. Playlists go to "Music".`,
  );
});

test("a playlist Plex can't match shows an error until an upload works", async () => {
  plex.savePlexServer({ url: "http://plex.test", token: "token", sendPlaylists: true });
  fakePlex({ uploadStatus: 500 });
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Mix" });
  await addDownloadedTrack(playlist.id, "Song A");

  await playlistManager.syncPlaylists();
  assert.match(plex.plexPlaylistStatus().error ?? "", /Plex found none of the tracks in Mix/);

  fakePlex();
  await playlistManager.syncPlaylists({ rewrite: true });
  assert.equal(plex.plexPlaylistStatus().error, null);
});

test("a rename Plex couldn't apply removes the old playlist on the next sync", async () => {
  plex.savePlexServer({ url: "http://plex.test", token: "token", sendPlaylists: true });
  const fake = fakePlex();
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Old" });
  await addDownloadedTrack(playlist.id, "Song A");
  await playlistManager.syncPlaylists();

  fake.fail.deletes = true;
  flowPlaylistConfig.updateStaticPlaylist(playlist.id, { name: "New" });
  await playlistManager.syncPlaylists({ entityIds: [playlist.id] });
  assert.deepEqual(fake.titles(), ["Old"]);

  fake.fail.deletes = false;
  await playlistManager.syncPlaylists({ entityIds: [playlist.id], rewrite: true });
  assert.deepEqual(fake.titles(), ["New"]);
});

test("removals left from one Plex server never reach the next one", async () => {
  plex.savePlexServer({ url: "http://plex.test", token: "token", sendPlaylists: true });
  const fake = fakePlex();
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Old" });
  await addDownloadedTrack(playlist.id, "Song A");
  await playlistManager.syncPlaylists();
  fake.fail.deletes = true;
  flowPlaylistConfig.updateStaticPlaylist(playlist.id, { name: "New" });
  await playlistManager.syncPlaylists({ entityIds: [playlist.id] });

  fake.fail.deletes = false;
  await plex.connectPlexServer("http://plex.test", "other-token");
  fake.requests.length = 0;
  await playlistManager.syncPlaylists({ entityIds: [playlist.id], rewrite: true });

  assert.deepEqual(fake.requests, ["upload 3 New.m3u"]);
});

async function runHourlyPlexRetry() {
  db.prepare("DELETE FROM jobs").run();
  await systemTask("history-server-sync").run({}, { job: null });
  const retries = playbackTaskQueue.list().filter(({ kind }) => kind === "plex-playlist-retry");
  for (const { payload } of retries)
    await systemTask("plex-playlist-retry").run(payload ?? {}, { job: null });
  return retries.length;
}

test("a playlist Plex hasn't scanned yet is sent again until Plex takes it", async () => {
  plex.savePlexServer({ url: "http://plex.test", token: "token", sendPlaylists: true });
  const fake = fakePlex();
  const fresh = flowPlaylistConfig.createStaticPlaylist({ name: "Fresh" });
  const healthy = flowPlaylistConfig.createStaticPlaylist({ name: "Healthy" });
  await addDownloadedTrack(fresh.id, "Song A");
  await addDownloadedTrack(healthy.id, "Song B");
  fake.fail.unscanned.add("Fresh");

  await playlistManager.syncPlaylists();
  assert.deepEqual(fake.requests, ["upload 3 Fresh.m3u", "upload 3 Healthy.m3u"]);
  assert.match(plex.plexPlaylistStatus().error ?? "", /Plex found none of the tracks in Fresh/);

  fake.requests.length = 0;
  const later = flowPlaylistConfig.createStaticPlaylist({ name: "Later" });
  await addDownloadedTrack(later.id, "Song C");
  await playlistManager.syncPlaylists({ entityIds: [later.id] });
  assert.deepEqual(fake.requests, ["upload 3 Fresh.m3u", "upload 3 Later.m3u"]);

  fake.requests.length = 0;
  const written = await fs.readFile(path.join(libraryRoot, "Fresh.m3u"), "utf8");
  assert.equal(await runHourlyPlexRetry(), 1);
  assert.deepEqual(fake.requests, ["upload 3 Fresh.m3u"]);
  assert.equal(await fs.readFile(path.join(libraryRoot, "Fresh.m3u"), "utf8"), written);

  fake.fail.unscanned.clear();
  fake.requests.length = 0;
  assert.equal(await runHourlyPlexRetry(), 1);
  assert.deepEqual(fake.requests, ["upload 3 Fresh.m3u"]);
  assert.equal(plex.plexPlaylistStatus().error, null);
  assert.equal(await runHourlyPlexRetry(), 0);
});

test("a pending Plex upload stops once its playlist is removed or Send playlists is off", async () => {
  plex.savePlexServer({ url: "http://plex.test", token: "token", sendPlaylists: true });
  const fake = fakePlex();
  const renamed = flowPlaylistConfig.createStaticPlaylist({ name: "Old" });
  const deleted = flowPlaylistConfig.createStaticPlaylist({ name: "Gone" });
  const kept = flowPlaylistConfig.createStaticPlaylist({ name: "Kept" });
  await addDownloadedTrack(renamed.id, "Song A");
  await addDownloadedTrack(deleted.id, "Song B");
  await addDownloadedTrack(kept.id, "Song C");
  fake.fail.unscanned = new Set(["Old", "Gone", "Kept"]);
  await playlistManager.syncPlaylists();

  fake.requests.length = 0;
  flowPlaylistConfig.updateStaticPlaylist(renamed.id, { name: "New" });
  flowPlaylistConfig.deleteStaticPlaylist(deleted.id);
  await playlistManager.syncPlaylists({ entityIds: [renamed.id, deleted.id] });
  assert.deepEqual(fake.requests, ["upload 3 Kept.m3u", "upload 3 New.m3u"]);

  fake.requests.length = 0;
  await fs.rm(path.join(libraryRoot, "Kept.m3u"));
  assert.equal(await runHourlyPlexRetry(), 1);
  assert.equal(await runHourlyPlexRetry(), 0);
  assert.deepEqual(fake.requests, []);
  assert.equal(plex.plexPlaylistStatus().error, null);

  await playlistManager.syncPlaylists({ entityIds: [kept.id], rewrite: true });
  assert.deepEqual(fake.requests, ["upload 3 Kept.m3u"]);
  plex.savePlexServer({ url: "http://plex.test", token: "token", sendPlaylists: false });
  plex.savePlexServer({ url: "http://plex.test", token: "token", sendPlaylists: true });
  assert.equal(await runHourlyPlexRetry(), 0);
});
