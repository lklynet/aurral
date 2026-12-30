import { requireFixture } from "./fixtures.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import { testUser } from "../helpers/userFixtures.ts";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import fs from "node:fs/promises";
import path from "node:path";

import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { dbOps, userOps },
  playlistConfigModule,
  { api },
  libraryScanWorker,
  { downloadTracker },
  { playlistManager },
  { tracksShareMembership },
] = await setupIsolatedBackend(
  "playlist-config",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/services/libraryScanWorker.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/playlists/playlistManager.ts"),
  () => import("../../backend/services/playlists/playlistTracks.ts"),
);
const { flowPlaylistConfig, normalizeImportSource, invalidateFlowPlaylistConfigCache } =
  playlistConfigModule;
const sendAs = (user: ReturnType<typeof testUser>, method: string, path: string, body: object) =>
  signedInAs(user)
    .route("/", api)
    .request(`/playlists${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
const { clearScheduledLibraryScan, getScheduledLibraryScanJobId } = libraryScanWorker;

beforeEach(() => {
  resetDatabase(db);
  invalidateFlowPlaylistConfigCache();
  dbOps.updateSettings({
    integrations: {},
    onboardingComplete: true,
    flows: [],
    staticPlaylists: [],
  });
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("removing and readding a library membership renews its incarnation", () => {
  const track = { artistName: "Artist", trackName: "Track", canonicalJobId: "canonical-job" };
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Membership", tracks: [track] });
  const first = requireFixture(playlist.tracks[0]).membershipId;
  assert.ok(first);
  const renamed = flowPlaylistConfig.updateStaticPlaylist(playlist.id, { name: "Renamed" });
  assert.ok(renamed != null);
  assert.equal(renamed.tracks[0]?.membershipId, first);
  flowPlaylistConfig.updateStaticPlaylist(playlist.id, { tracks: [] });
  const readded = flowPlaylistConfig.appendStaticPlaylistTracks(playlist.id, [
    { ...track, membershipId: first },
  ]);
  assert.ok(readded != null);
  assert.notEqual(requireFixture(readded.tracks[0]).membershipId, first);
});

test("playlist changes wait for another process's write instead of failing as locked", async () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Busy Database", tracks: [] });
  const writing = new Int32Array(new SharedArrayBuffer(4));
  const writer = new Worker(
    `
    const { parentPort, workerData } = require("node:worker_threads");
    const Database = require("better-sqlite3");
    const db = new Database(workerData.dbPath);
    db.exec("BEGIN IMMEDIATE");
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('otherProcess', '1')").run();
    parentPort.postMessage("locked");
    Atomics.wait(workerData.writing, 0, 0, 5000);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    db.exec("COMMIT");
    db.close();
  `,
    { eval: true, workerData: { dbPath: isolatedState.dbPath, writing } },
  );
  const exited = once(writer, "exit");
  await once(writer, "message");

  Atomics.store(writing, 0, 1);
  Atomics.notify(writing, 0);
  flowPlaylistConfig.appendStaticPlaylistTracks(playlist.id, [
    { artistName: "Artist", trackName: "Track" },
  ]);
  await exited;

  invalidateFlowPlaylistConfigCache();
  dbOps.invalidateSettingsCache();
  assert.deepEqual(
    requireFixture(flowPlaylistConfig.getStaticPlaylist(playlist.id)).tracks.map(
      (track) => track.trackName,
    ),
    ["Track"],
  );
  assert.equal(
    db
      .prepare<unknown[], { value: import("../../backend/db/rows.ts").SettingsRow["value"] }>(
        "SELECT value FROM settings WHERE key = 'otherProcess'",
      )
      .get()?.value,
    "1",
  );
});

test("creates flows with normalized scheduling", () => {
  const flow = flowPlaylistConfig.createFlow({
    name: "Late Night",
    size: 25,
    mix: { discover: 60, mix: 25, trending: 15 },
    scheduleDays: [5, 1, 5],
    scheduleTime: "6:30",
  });

  assert.equal(flow.name, "Late Night");
  assert.deepEqual(flow.scheduleDays, [1, 5]);
  assert.equal(flow.scheduleTime, "06:00");
  assert.equal(flow.enabled, false);
  assert.equal(flow.lastRunAt, null);
  assert.equal(flow.yearFrom, null);
  assert.equal(flow.yearTo, null);
});

test("normalizes invalid playlist owners to null", () => {
  const flow = flowPlaylistConfig.createFlow({ name: "Unowned Flow", ownerUserId: 0 });
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Unowned Playlist",
    ownerUserId: "0",
  });
  const fractional = flowPlaylistConfig.createFlow({
    name: "Fractional Owner",
    ownerUserId: 7.9,
  });
  const unsafe = flowPlaylistConfig.createFlow({
    name: "Unsafe Owner",
    ownerUserId: Number.MAX_SAFE_INTEGER + 1,
  });
  const unowned = flowPlaylistConfig.createFlow({
    name: "Invalid Owner",
    ownerUserId: "not-a-user",
  });
  const unownedPlaylist = flowPlaylistConfig.createStaticPlaylist({
    name: "Invalid Playlist Owner",
    ownerUserId: "not-a-user",
  });
  const owned = flowPlaylistConfig.createFlow({ name: "Owned Flow", ownerUserId: 7 });

  assert.equal(flow.ownerUserId, null);
  assert.equal(playlist.ownerUserId, null);
  assert.equal(fractional.ownerUserId, null);
  assert.equal(unsafe.ownerUserId, null);
  assert.equal(owned.ownerUserId, 7);
  assert.equal(unowned.ownerUserId, null);
  assert.equal(unownedPlaylist.ownerUserId, null);

  flowPlaylistConfig.deleteFlow(flow.id);
  flowPlaylistConfig.deleteStaticPlaylist(playlist.id);
  flowPlaylistConfig.deleteFlow(fractional.id);
  flowPlaylistConfig.deleteFlow(unsafe.id);
  flowPlaylistConfig.deleteFlow(unowned.id);
  flowPlaylistConfig.deleteStaticPlaylist(unownedPlaylist.id);
  flowPlaylistConfig.deleteFlow(owned.id);
});

test("rejects flow creation without a real user owner", async () => {
  const beforeFlowIds = flowPlaylistConfig.getFlows().map((flow) => flow.id);
  const response = await sendAs(testUser(-1, { role: "admin" }), "POST", "/flows", {});

  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "Flow ownership requires a real user");
  assert.deepEqual(
    flowPlaylistConfig.getFlows().map((flow) => flow.id),
    beforeFlowIds,
  );
});

test("flow saves and settings saves leave each other's newer values alone", () => {
  const flow = flowPlaylistConfig.createFlow({ name: "Stale Copy", size: 20 });
  const staleSettings = dbOps.getSettings();
  db.prepare(
    "INSERT INTO settings (key, value) VALUES ('dateTimeFormat', 'day-first') ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run();

  flowPlaylistConfig.markLastRunAt(flow.id, 1234);
  dbOps.invalidateSettingsCache();
  assert.equal(dbOps.getSettings().dateTimeFormat, "day-first");

  dbOps.updateSettings({ ...staleSettings, dateTimeFormat: "browser" });
  invalidateFlowPlaylistConfigCache();
  assert.equal(flowPlaylistConfig.getFlow(flow.id)?.lastRunAt, 1234);
});

test("defaults listening history on and persists a flow opt-out", () => {
  const flow = flowPlaylistConfig.createFlow({
    name: "No History",
    size: 20,
  });

  assert.equal(flow.recordHistory, true);

  const updated = flowPlaylistConfig.updateFlow(flow.id, {
    recordHistory: false,
  });

  assert.equal(updated?.recordHistory, false);
  assert.equal(flowPlaylistConfig.getFlow(flow.id)?.recordHistory, false);
});

test("keeps flow tracks out of the library until a flow opts in", async () => {
  const flow = flowPlaylistConfig.createFlow({
    name: "Library Opt In",
    size: 20,
    mix: { discover: 100 },
    scheduleDays: [1],
  });
  assert.equal(flow.showInLibrary, false);

  const send = async (
    body: { showInLibrary: string } | { showInLibrary: boolean } | { name: string },
  ) => {
    const response = await sendAs(testUser(1, { role: "admin" }), "PUT", `/flows/${flow.id}`, body);
    return { status: response.status, body: await response.json() };
  };

  clearScheduledLibraryScan();
  const rejected = await send({ showInLibrary: "true" });
  assert.equal(rejected.status, 400);
  assert.equal(requireFixture(flowPlaylistConfig.getFlow(flow.id)).showInLibrary, false);
  assert.equal(getScheduledLibraryScanJobId(), null);

  const enabled = await send({ showInLibrary: true });
  assert.equal(enabled.status, 200);
  assert.equal(enabled.body.flow.showInLibrary, true);
  assert.equal(requireFixture(flowPlaylistConfig.getFlow(flow.id)).showInLibrary, true);
  assert.notEqual(getScheduledLibraryScanJobId(), null);

  clearScheduledLibraryScan();
  const renamed = await send({ name: "Library Opt In Renamed" });
  assert.equal(renamed.status, 200);
  assert.equal(requireFixture(flowPlaylistConfig.getFlow(flow.id)).showInLibrary, true);
  assert.equal(getScheduledLibraryScanJobId(), null);

  await send({ showInLibrary: false });
  assert.equal(requireFixture(flowPlaylistConfig.getFlow(flow.id)).showInLibrary, false);
  assert.notEqual(getScheduledLibraryScanJobId(), null);
  clearScheduledLibraryScan();
});

test("saving a flow keeps its cover design and each track's release and disc", async () => {
  vi.spyOn(playlistManager, "requestPlaylistSync").mockImplementation(() => null);
  vi.spyOn(playlistManager, "scheduleScanLibrary").mockImplementation(() => 1);
  const flow = flowPlaylistConfig.createFlow({
    name: "Weekly Keep",
    size: 20,
    mix: { discover: 100 },
    scheduleDays: [1],
  });
  const file = path.join(
    requireFixture(process.env.LIBRARY_FOLDER),
    "aurral-weekly-flow",
    flow.id,
    "Keep.flac",
  );
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, "disposable audio");
  const releaseMbid = "7e3f2c61-4b5d-4f60-9b7c-8d9e0f1a2b3c";
  const flowJobId = downloadTracker.addJob(
    {
      artistName: "Flow Artist",
      trackName: "Keep",
      albumName: "Kept",
      albumMbid: "8f4a3d72-5c6e-4071-8c8d-9e0f1a2b3c4d",
      releaseMbid,
      trackNumber: 4,
      discNumber: 2,
    },
    flow.id,
  );
  assert.ok(flowJobId != null);
  downloadTracker.setDone(flowJobId, file);
  await playlistManager.generateArtwork(flow.id, "simple");
  const response = await sendAs(
    testUser(1, { role: "admin" }),
    "POST",
    `/flows/${flow.id}/static-playlist`,
    { name: "Kept Mix" },
  );

  assert.equal(response.status, 200);
  const playlistId = (await response.json()).playlist.id;
  const pick = requireFixture(playlistManager.getArtworkPick(flow.id));
  assert.deepEqual(playlistManager.getArtworkPick(playlistId), pick);
  const artwork = requireFixture(await playlistManager.resolveArtworkFile(playlistId));
  assert.deepEqual(
    await fs.readFile(artwork.safePath),
    await playlistManager.previewArtwork(playlistId, "Kept Mix", pick),
  );
  const [track] = requireFixture(flowPlaylistConfig.getStaticPlaylist(playlistId)).tracks;
  assert.ok(track);
  assert.deepEqual(
    [track.trackName, track.releaseMbid, track.discNumber, track.trackNumber],
    ["Keep", releaseMbid, 2, 4],
  );
  assert.deepEqual(
    db
      .prepare<
        unknown[],
        {
          release_mbid: import("../../backend/db/rows.ts").DownloadJobsRow["release_mbid"];
          track_number: import("../../backend/db/rows.ts").DownloadJobsRow["track_number"];
          disc_number: import("../../backend/db/rows.ts").DownloadJobsRow["disc_number"];
        }
      >("SELECT release_mbid, track_number, disc_number FROM download_jobs WHERE id = ?")
      .all(track.canonicalJobId),
    [{ release_mbid: releaseMbid, track_number: 4, disc_number: 2 }],
  );
});

test("an edit that turns on Focus checks the flow's saved seeds", async () => {
  const flow = flowPlaylistConfig.createFlow({
    name: "Seedless",
    size: 20,
    mix: { discover: 100 },
    scheduleDays: [1],
  });
  const focusOnly = { mix: { discover: 0, focus: 20 } };

  const rejected = await sendAs(
    testUser(1, { role: "admin" }),
    "PUT",
    `/flows/${flow.id}`,
    focusOnly,
  );
  assert.equal(rejected.status, 400);
  assert.equal(
    (await rejected.json()).message,
    "Focus needs a tag, a similar artist, or recent listening",
  );

  flowPlaylistConfig.updateFlow(flow.id, { tags: ["jazz"] });
  const accepted = await sendAs(
    testUser(1, { role: "admin" }),
    "PUT",
    `/flows/${flow.id}`,
    focusOnly,
  );
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).flow.mix.focus, 100);
});

test("stores and swaps optional release year range", () => {
  const flow = flowPlaylistConfig.createFlow({
    name: "Eighties",
    size: 20,
    yearFrom: 1989,
    yearTo: 1980,
  });
  assert.equal(flow.yearFrom, 1980);
  assert.equal(flow.yearTo, 1989);

  const updated = flowPlaylistConfig.updateFlow(flow.id, {
    yearFrom: 2020,
    yearTo: null,
  });
  assert.equal(updated?.yearFrom, 2020);
  assert.equal(updated?.yearTo, null);
});

test("partial year updates do not silently swap the untouched bound", () => {
  const flow = flowPlaylistConfig.createFlow({
    name: "Nineties",
    size: 20,
    yearFrom: 1980,
    yearTo: 1989,
  });

  const raisedFrom = flowPlaylistConfig.updateFlow(flow.id, {
    yearFrom: 2020,
  });
  assert.equal(raisedFrom?.yearFrom, 2020);
  assert.equal(raisedFrom?.yearTo, null);

  const loweredTo = flowPlaylistConfig.updateFlow(flow.id, {
    yearFrom: 1980,
    yearTo: 1989,
  });
  assert.equal(loweredTo?.yearFrom, 1980);
  assert.equal(loweredTo?.yearTo, 1989);

  const earlyTo = flowPlaylistConfig.updateFlow(flow.id, {
    yearTo: 1970,
  });
  assert.equal(earlyTo?.yearFrom, null);
  assert.equal(earlyTo?.yearTo, 1970);
});

test("allows flows and static playlists to share a name", () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Discover Weekly" });
  const flow = flowPlaylistConfig.createFlow({ name: "discover weekly" });
  const twin = flowPlaylistConfig.createFlow({ name: "Discover Weekly" });
  const renamed = flowPlaylistConfig.updateStaticPlaylist(playlist.id, { name: "Discover Weekly" });

  assert.equal(flow.name, "discover weekly");
  assert.equal(twin.name, "Discover Weekly");
  assert.equal(renamed?.name, "Discover Weekly");

  flowPlaylistConfig.deleteFlow(flow.id);
  flowPlaylistConfig.deleteFlow(twin.id);
  flowPlaylistConfig.deleteStaticPlaylist(playlist.id);
});

test("stores full static playlists but exposes trackless summaries for hot paths", () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Road Trip",
    sourceName: "Discover Weekly",
    sourceFlowId: "flow-123",
    tracks: [
      {
        artistName: "Artist One",
        trackName: "Track One",
        albumName: "Album One",
      },
      {
        artistName: "Artist Two",
        trackName: "Track Two",
      },
    ],
  });

  const stored = flowPlaylistConfig.getStaticPlaylist(playlist.id);
  const summaries = flowPlaylistConfig
    .getStaticPlaylists()
    .map(
      ({ id, name, ownerUserId, sourceName, sourceFlowId, importedAt, createdAt, trackCount }) => ({
        id,
        name,
        ownerUserId,
        sourceName,
        sourceFlowId,
        importedAt,
        createdAt,
        trackCount,
      }),
    );

  assert.equal(stored?.tracks?.length, 2);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0]?.trackCount, 2);
  assert.equal("tracks" in summaries[0], false);
  assert.equal(summaries[0]?.sourceName, "Discover Weekly");
});

test("updates static playlists and keeps summaries in sync", () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Gym Mix",
    tracks: [
      { artistName: "A", trackName: "One" },
      { artistName: "B", trackName: "Two" },
    ],
  });

  const updated = flowPlaylistConfig.updateStaticPlaylist(playlist.id, {
    name: "Gym Mix Updated",
    tracks: [{ artistName: "C", trackName: "Three" }],
  });
  const summary = flowPlaylistConfig
    .getStaticPlaylists()
    .map(
      ({ id, name, ownerUserId, sourceName, sourceFlowId, importedAt, createdAt, trackCount }) => ({
        id,
        name,
        ownerUserId,
        sourceName,
        sourceFlowId,
        importedAt,
        createdAt,
        trackCount,
      }),
    )
    .find((entry) => entry.id === playlist.id);

  assert.equal(updated?.name, "Gym Mix Updated");
  assert.equal(updated?.tracks?.length, 1);
  assert.equal(summary?.name, "Gym Mix Updated");
  assert.equal(summary?.trackCount, 1);
});

test("marks a playlist edited only when its name, description, or tracks change", () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_000 });
  try {
    const playlist = flowPlaylistConfig.createStaticPlaylist({
      name: "Gym Mix",
      tracks: [
        { artistName: "A", trackName: "One" },
        { artistName: "B", trackName: "Two" },
      ],
    });
    const editedAt = (at: number, edit: () => void) => {
      vi.setSystemTime(at);
      edit();
      return flowPlaylistConfig.getStaticPlaylist(playlist.id)?.updatedAt;
    };

    assert.equal(playlist.updatedAt, 1_000);
    assert.equal(
      editedAt(2_000, () =>
        flowPlaylistConfig.updateStaticPlaylist(playlist.id, { recordHistory: false }),
      ),
      1_000,
    );
    assert.equal(
      editedAt(3_000, () =>
        flowPlaylistConfig.updateStaticPlaylist(playlist.id, {
          tracks: [
            {
              artistName: "A",
              trackName: "One",
              trackMbid: "11111111-1111-4111-8111-111111111111",
            },
            { artistName: "B", trackName: "Two" },
          ],
        }),
      ),
      1_000,
    );
    assert.equal(
      editedAt(4_000, () =>
        flowPlaylistConfig.appendStaticPlaylistTracks(playlist.id, [
          { artistName: "B", trackName: "Two" },
        ]),
      ),
      1_000,
    );
    assert.equal(
      editedAt(5_000, () =>
        flowPlaylistConfig.updateStaticPlaylist(playlist.id, {
          tracks: [
            { artistName: "B", trackName: "Two" },
            { artistName: "A", trackName: "One" },
          ],
        }),
      ),
      5_000,
    );
    assert.equal(
      editedAt(6_000, () => flowPlaylistConfig.updateStaticPlaylist(playlist.id, { name: "Run" })),
      6_000,
    );

    dbOps.updateSettings({ staticPlaylists: [{ id: "legacy", name: "Old", createdAt: 500 }] });
    invalidateFlowPlaylistConfigCache();
    assert.equal(flowPlaylistConfig.getStaticPlaylist("legacy")?.updatedAt, 500);
  } finally {
    vi.useRealTimers();
  }
});

test("a saved sidebar order keeps only playlists and flows the user can see", async () => {
  const owner = userOps.createUser("order-owner", "hash");
  const other = userOps.createUser("order-other", "hash");
  assert.ok(owner && other);
  const mine = flowPlaylistConfig.createStaticPlaylist({ name: "Mine", ownerUserId: owner.id });
  const theirs = flowPlaylistConfig.createStaticPlaylist({ name: "Theirs", ownerUserId: other.id });
  const flow = flowPlaylistConfig.createFlow({ name: "Weekly", ownerUserId: owner.id });
  const app = signedInAs(owner).route("/", api);

  const saved = await app.request("/users/me/playlist-order", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids: [flow.id, theirs.id, mine.id, flow.id, "deleted"] }),
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { ids: [flow.id, mine.id] });

  const loaded = await app.request("/users/me/playlist-order");
  assert.deepEqual(await loaded.json(), { ids: [flow.id, mine.id] });

  const url = "/users/me/playlist-order";
  const save = (folders?: unknown) =>
    app.request(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: [], folders }),
    });
  const mixes = { name: "Mixes", collapsed: true, ids: [flow.id, mine.id] };
  const empty = { name: "Later", collapsed: false, ids: [] };
  const grouped = await save([
    { ...mixes, name: " Mixes ", ids: [flow.id, theirs.id, mine.id, flow.id] },
    { ...empty, ids: [mine.id, "deleted"] },
  ]);
  assert.deepEqual(await grouped.json(), { ids: [], folders: [mixes, empty] });
  assert.equal((await save([{ ...mixes, name: "  " }])).status, 400);
  assert.equal((await save([mixes, { ...empty, name: "mixes" }])).status, 400);
  await save();
  assert.deepEqual(await (await app.request(url)).json(), { ids: [], folders: [mixes, empty] });
  const second = signedInAs(other).route("/", api);
  assert.deepEqual(await (await second.request(url)).json(), { ids: [] });
  assert.deepEqual(await (await save([])).json(), { ids: [] });
  assert.ok(flowPlaylistConfig.getStaticPlaylist(mine.id));
  assert.ok(flowPlaylistConfig.getFlow(flow.id));
});

test("defaults Spotify removed-track retention on and preserves an explicit opt-out", () => {
  const source = normalizeImportSource({
    provider: "spotify-playlist",
    externalId: "playlist-id",
    syncEnabled: true,
    syncIntervalHours: 24,
  });
  assert.ok(source != null);
  const optedOut = normalizeImportSource({
    ...source,
    keepRemovedTracks: false,
  });
  assert.ok(optedOut != null);

  assert.equal(source.keepRemovedTracks, true);
  assert.equal(optedOut.keepRemovedTracks, false);
});

test("normalizes YouTube Music import sources without a schema migration", () => {
  const source = normalizeImportSource({
    provider: "youtube-music-playlist",
    externalId: "PLabcdefghij_123",
    externalName: "Public playlist",
    artworkUrl: "https://images.example.test/original.jpg",
    syncEnabled: true,
    syncIntervalHours: 12,
    keepRemovedTracks: false,
    lastSyncAt: 1234,
    lastSyncTrackCount: 8,
  });

  assert.deepEqual(source, {
    provider: "youtube-music-playlist",
    externalId: "PLabcdefghij_123",
    externalName: "Public playlist",
    artworkUrl: "https://images.example.test/original.jpg",
    syncEnabled: true,
    syncIntervalHours: 12,
    keepRemovedTracks: false,
    lastSyncAt: 1234,
    lastSyncFailedAt: null,
    lastSyncError: null,
    lastSyncTrackCount: 8,
    sourceVersion: null,
  });
});

test("Spotify playlists sync at most every 12 hours, including ones saved with less", () => {
  const hours = (provider: string, syncIntervalHours: number) =>
    normalizeImportSource({ provider, externalId: "id", syncEnabled: true, syncIntervalHours })
      ?.syncIntervalHours;

  assert.equal(hours("spotify-playlist", 1), 12);
  assert.equal(hours("spotify-playlist", 6), 12);
  assert.equal(hours("spotify-playlist", 72), 72);
  assert.equal(hours("spotify-playlist", 0), 0);
  assert.equal(hours("youtube-music-playlist", 6), 6);
});

test("rejects unsupported playlist import providers", () => {
  assert.equal(
    normalizeImportSource({
      provider: "unknown-provider",
      externalId: "playlist-id",
      syncEnabled: true,
      syncIntervalHours: 24,
    }),
    null,
  );
});

test("preserves rich track metadata when static playlists are updated", () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Metadata Mix",
    tracks: [
      {
        artistName: "Artist A",
        trackName: "Song A",
        albumName: "Album A",
        artistMbid: "artist-mbid",
        albumMbid: "album-mbid",
        trackMbid: "track-mbid",
        releaseYear: "1999",
        durationMs: 185000,
        artistAliases: ["Artist Alias"],
      },
    ],
  });

  const updated = flowPlaylistConfig.updateStaticPlaylist(playlist.id, {
    tracks: [
      {
        artistName: "Artist B",
        trackName: "Song B",
        albumName: "Album B",
        artistMbid: "artist-b",
        albumMbid: "album-b",
        trackMbid: "track-b",
        releaseYear: "2004",
        durationMs: 201000,
        artistAliases: ["Alias B"],
      },
    ],
  });
  assert.ok(updated != null);

  const { membershipId, addedAt, ...metadata } = requireFixture(updated.tracks[0]);
  assert.ok(membershipId);
  assert.ok(addedAt);
  assert.deepEqual(metadata, {
    artistName: "Artist B",
    trackName: "Song B",
    albumName: "Album B",
    artistMbid: "artist-b",
    albumMbid: "album-b",
    trackMbid: "track-b",
    releaseYear: "2004",
    durationMs: 201000,
    artistAliases: ["Alias B"],
    reason: null,
  });
});

test("playlist edits keep the first matching membership for the same job and recording", () => {
  const track = { artistName: "Artist", trackName: "Song" };
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Recordings",
    tracks: [
      { ...track, canonicalJobId: "job" },
      { ...track, trackMbid: "live" },
      { ...track, trackMbid: "studio", albumName: "First" },
      { ...track, trackMbid: "studio", albumName: "Second" },
      { ...track, trackName: "Other\u0001Title", albumName: "Album" },
    ],
  });
  const updated = requireFixture(
    flowPlaylistConfig.updateStaticPlaylist(playlist.id, {
      tracks: [
        { ...track, trackName: "Other", albumName: "Title\u0001Album" },
        { ...track, trackName: "SONG", trackMbid: "studio", albumName: "Second" },
        { ...track, canonicalJobId: "job" },
      ],
    }),
  );
  assert.deepEqual(
    updated.tracks.map((entry) => entry.membershipId),
    [4, 2, 0].map((index) => requireFixture(playlist.tracks[index]).membershipId),
  );
});

test("tracksShareMembership matches artist and song across album differences", () => {
  assert.equal(
    tracksShareMembership(
      {
        artistName: "Zao",
        trackName: "Lies Of Serpents, A River Of Tears",
        albumName: "Where Blood And Fire Bring Rest",
      },
      {
        artistName: "Zao",
        trackName: "Lies Of Serpents, A River Of Tears",
        albumName: "Where Blood and Fir...",
        trackMbid: "different-source-id",
      },
    ),
    true,
  );
});

test("tracks keep the date they were added through edits, reorders and rewrites", () => {
  const before = Date.now();
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Dates",
    tracks: [
      { artistName: "Artist", trackName: "Imported", sourceAddedAt: 1_000 },
      { artistName: "Artist", trackName: "Unknown to source", sourceAddedAt: "unknown" },
      { artistName: "Artist", trackName: "No source date" },
    ],
  });
  const appended = requireFixture(
    flowPlaylistConfig.appendStaticPlaylistTracks(playlist.id, [
      { artistName: "Artist", trackName: "Added later", addedAt: 2_000 },
    ]),
  );
  const dates = () =>
    Object.fromEntries(
      (flowPlaylistConfig.getStaticPlaylist(playlist.id, true)?.tracks ?? []).map((track) => [
        track.trackName,
        track.addedAt,
      ]),
    );
  const created = dates();
  assert.equal(created.Imported, 1_000);
  assert.equal(created["Unknown to source"], undefined);
  assert.ok(Number(created["No source date"]) >= before);
  assert.ok(Number(created["Added later"]) >= before);

  const reversed = [...appended.tracks].reverse().map((track) => ({
    ...track,
    ...(track.trackName === "Imported" && { sourceAddedAt: 9_000 }),
  }));
  flowPlaylistConfig.updateStaticPlaylist(playlist.id, { tracks: reversed });
  assert.deepEqual(dates(), created);

  db.prepare("UPDATE playlist_tracks SET added_at = NULL WHERE playlist_id = ?").run(playlist.id);
  invalidateFlowPlaylistConfigCache();
  const legacy = requireFixture(flowPlaylistConfig.getStaticPlaylist(playlist.id, true)).tracks;
  flowPlaylistConfig.updateStaticPlaylist(playlist.id, {
    tracks: legacy.map((track) =>
      track.trackName === "Imported" ? { ...track, sourceAddedAt: 3_000 } : track,
    ),
  });
  assert.deepEqual(dates(), {
    Imported: 3_000,
    "Unknown to source": undefined,
    "No source date": undefined,
    "Added later": undefined,
  });
});

test("playlist tracks report when they were added, or null before dates were recorded", async () => {
  const track = (trackName: string, sourceAddedAt: number) => ({
    artistName: "Artist",
    trackName,
    sourceAddedAt,
    canonicalJobId: requireFixture(
      downloadTracker.addJob({ artistName: "Artist", trackName }, "library"),
    ),
  });
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Dated",
    tracks: [track("Recorded", 1_000), track("Before upgrade", 2_000)],
  });
  db.prepare("UPDATE playlist_tracks SET added_at = NULL WHERE track_name = ?").run(
    "Before upgrade",
  );
  invalidateFlowPlaylistConfigCache();

  const response = await signedInAs(testUser(1, { role: "admin" }))
    .route("/", api)
    .request(`/playlists/jobs/${playlist.id}`);
  const jobs = (await response.json()) as { trackName: string; addedAt: number | null }[];
  assert.deepEqual(
    jobs.map((job) => [job.trackName, job.addedAt]),
    [
      ["Recorded", 1_000],
      ["Before upgrade", null],
    ],
  );
});
