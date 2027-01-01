import * as v from "valibot";
import { playlistTrack, requireFixture } from "./fixtures.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import { json, stubFetch } from "../helpers/stubFetch.ts";
import { seedPlaylistOwner, testUser } from "../helpers/userFixtures.ts";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import fs from "fs/promises";
import path from "path";

import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { dbOps, userOps },
  trackerModule,
  playlistConfigModule,
  operationsModule,
  workerModule,
  flowTrackSourceModule,
  playlistManagerModule,
  spotifyClientModule,
  importSyncModule,
  importPlaylistModule,
  operationQueueModule,
  loggerModule,
  listenbrainzPlaylistsModule,
  lastfmStationsModule,
  youtubeMusicPlaylistsModule,
  { api },
  { staticPlaylistJobs },
  { orderJobsByPlaylistTracks },
  { playlistOperationQueue: playlistOperationJobs },
  { clearDeezerCaches },
] = await setupIsolatedBackend(
  "playlist-import-order",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/playlists/playlistOperations.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
  () => import("../../backend/services/flows/flowTrackSource.ts"),
  () => import("../../backend/services/playlists/playlistManager.ts"),
  () => import("../../backend/services/spotify/spotifyClient.ts"),
  () => import("../../backend/services/importLists/importListSync.ts"),
  () => import("../../backend/services/importLists/importPlaylist.ts"),
  () => import("../../backend/services/playlists/playlistOperationQueue.ts"),
  () => import("../../backend/services/logger.ts"),
  () => import("../../backend/services/importLists/listenbrainzPlaylists.ts"),
  () => import("../../backend/services/importLists/lastfmStations.ts"),
  () => import("../../backend/services/importLists/youtubeMusicPlaylists.ts"),
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/services/playlists/playlistJobs.ts"),
  () => import("../../backend/services/playlists/playlistTracks.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/services/apiClients/deezer.ts"),
);

const { downloadTracker } = trackerModule;
const { flowPlaylistConfig, invalidateFlowPlaylistConfigCache } = playlistConfigModule;
const {
  markLatestPlaylistOperationToken,
  processPlaylistOperation,
  reorderStaticPlaylistTracks,
  updateStaticPlaylist,
} = operationsModule;
const { downloadWorker, DownloadWorker } = workerModule;
assert.ok(downloadWorker instanceof DownloadWorker);
const { flowTrackSource } = flowTrackSourceModule;
const { playlistManager } = playlistManagerModule;
const { spotifyClient } = spotifyClientModule;
const { listenbrainzPlaylistClient } = listenbrainzPlaylistsModule;
const { lastfmStationClient } = lastfmStationsModule;
const { youtubeMusicPlaylistClient } = youtubeMusicPlaylistsModule;
const { syncStaticPlaylistImport } = importSyncModule;
const { enqueueImportedPlaylist } = importPlaylistModule;
const { playlistOperationQueue } = operationQueueModule;
const { logger } = loggerModule;

const requestAs = async (userId: number, path: string, body?: object) => {
  const response = await signedInAs(testUser(userId, { permissions: { accessPlaylists: true } }))
    .route("/", api)
    .request(
      `/playlists${path}`,
      body
        ? {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }
        : {},
    );
  return { status: response.status, body: await response.json() };
};

const downloadRoot = process.env.LIBRARY_FOLDER;
assert.ok(downloadRoot != null);

test("import sync delegates to the flow owner without blocking the web event loop", async () => {
  const { configureDownloadOwnerClient } =
    await import("../../backend/services/downloadJobs/downloadOwnerClient.ts");
  const originalNodeEnv = process.env.NODE_ENV;
  const originalTestServer = process.env.AURRAL_TEST_SERVER;
  const requests: { method: string; args: unknown[]; options: { timeoutMs: number } }[] = [];
  const worker = Promise.withResolvers<unknown>();
  configureDownloadOwnerClient({
    request: (method, args, options) => {
      requests.push({ method, args, options });
      return worker.promise;
    },
    getStatus: () => null,
  });
  process.env.NODE_ENV = "production";
  delete process.env.AURRAL_TEST_SERVER;
  try {
    const user = { id: 7, role: "admin", token: "not-for-worker" };
    const sync = syncStaticPlaylistImport({ playlistId: "playlist-id", user, force: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const [request] = requests;
    assert.ok(request);
    assert.equal(request.method, "syncStaticPlaylistImport");
    assert.deepEqual(request.args, [
      {
        playlistId: "playlist-id",
        user: { id: 7, role: "admin" },
        force: true,
      },
    ]);
    assert.equal(request.options.timeoutMs, 5 * 60 * 1000);
    worker.resolve({ ok: true, result: { trackCount: 1001, tracksQueued: 1 } });
    assert.deepEqual(await sync, { trackCount: 1001, tracksQueued: 1 });

    configureDownloadOwnerClient({
      request: async () => ({
        ok: false,
        error: {
          message: "Spotify connection expired",
          code: "SPOTIFY_AUTH_REQUIRED",
          statusCode: 401,
        },
      }),
      getStatus: () => null,
    });
    await assert.rejects(
      syncStaticPlaylistImport({ playlistId: "playlist-id", user: { id: 7 }, force: true }),
      { code: "SPOTIFY_AUTH_REQUIRED", statusCode: 401 },
    );
  } finally {
    configureDownloadOwnerClient({ request: null, getStatus: () => null });
    process.env.NODE_ENV = originalNodeEnv;
    if (originalTestServer === undefined) delete process.env.AURRAL_TEST_SERVER;
    else process.env.AURRAL_TEST_SERVER = originalTestServer;
  }
});

test("mutation release unblocks every playlist and prunes after an unblock error", async () => {
  const { beginPlaylistMutation } =
    await import("../../backend/services/downloadJobs/mutationGuards.ts");
  const calls: string[] = [];
  vi.spyOn(downloadWorker, "blockPlaylist").mockImplementation(() => true);
  vi.spyOn(downloadWorker, "waitForPlaylistIdle").mockImplementation(async () => {});
  vi.spyOn(downloadWorker, "unblockPlaylist").mockImplementation((id) => {
    calls.push(`unblock:${id}`);
    if (id === "first") throw new Error("unblock failed");
    return true;
  });
  vi.spyOn(downloadWorker, "pruneOrphanedJobState").mockImplementation(async () => {
    calls.push("prune");
  });

  const release = await beginPlaylistMutation(["first", "second"], { clearPending: false });
  await assert.rejects(release(), /unblock failed/);
  assert.deepEqual(calls, ["unblock:first", "unblock:second", "prune"]);
});

test("flow settings locks serialize with playlist mutations", async () => {
  const { withPlaylistMutation } =
    await import("../../backend/services/downloadJobs/mutationGuards.ts");
  const { withPlaylistMutationLock } =
    await import("../../backend/services/downloadJobs/downloadLocks.ts");
  const mutationEntered = Promise.withResolvers<void>();
  const mutationGate = Promise.withResolvers<void>();
  let updateEntered = false;
  let update: Promise<void> | undefined;
  const mutation = withPlaylistMutation(
    "flow-settings-lock",
    async () => {
      mutationEntered.resolve();
      await mutationGate.promise;
    },
    { clearPending: false },
  );

  try {
    await mutationEntered.promise;
    update = withPlaylistMutationLock("flow-settings-lock", async () => {
      updateEntered = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(updateEntered, false);
    mutationGate.resolve();
    await Promise.all([mutation, update]);
    assert.equal(updateEntered, true);
  } finally {
    mutationGate.resolve();
    await Promise.allSettled([mutation, update]);
  }
});

async function writeReusableTrack(
  track: { artistName: string; trackName: string; albumName: string },
  playlistType = "library",
) {
  const sourcePath = path.join(
    requireFixture(downloadRoot),
    "aurral-weekly-flow",
    playlistType,
    track.artistName,
    track.albumName || "Unknown Album",
    `${track.trackName}.flac`,
  );
  await fs.mkdir(path.dirname(sourcePath), { recursive: true });
  await fs.writeFile(sourcePath, "audio");
  const jobId = downloadTracker.addJob(track, playlistType);
  assert.ok(jobId);
  downloadTracker.setDone(jobId, sourcePath, track.albumName);
  return { jobId, sourcePath };
}

beforeEach(async () => {
  await resetDatabase(db);
  seedPlaylistOwner(db, 7);
  dbOps.updateSettings({
    integrations: {},
    onboardingComplete: true,
    flows: [],
    staticPlaylists: [],
    playlistWorker: { concurrency: 1 },
  });
  invalidateFlowPlaylistConfigCache();
  downloadTracker.clearAll();
  downloadWorker.stop();
  await fs.rm(downloadRoot, { recursive: true, force: true });
  vi.spyOn(spotifyClient, "getPlaylistVersion").mockResolvedValue(null);
});

const libraryJob = (
  track: Parameters<typeof downloadTracker.addJob>[0],
  startedByPlaylist?: string,
) => {
  const jobId = downloadTracker.addJob(track, "library", { startedByPlaylist });
  assert.ok(jobId);
  return jobId;
};

const linkTracks = <T extends Parameters<typeof downloadTracker.addJob>[0]>(
  tracks: T[],
  startedByPlaylist?: string,
) => tracks.map((track) => ({ ...track, canonicalJobId: libraryJob(track, startedByPlaylist) }));

const playlistJobs = (playlistId: string) =>
  staticPlaylistJobs(requireFixture(flowPlaylistConfig.getStaticPlaylist(playlistId)));

const appendTracks = (playlistId: string, tracks: object[]) =>
  processPlaylistOperation({ kind: "static-playlist-append-tracks", playlistId, tracks });

const importSourceOf = (playlistId: string) => {
  const playlist = flowPlaylistConfig.getStaticPlaylist(playlistId);
  assert.ok(playlist?.importSource);
  return playlist.importSource;
};

const emptyPlan = () => ({ primaryTracks: [] });

const captureLog = (level: "info" | "warn", message: string) => {
  const logged = Promise.withResolvers<Record<string, unknown>>();
  const spy = vi.spyOn(logger, level).mockImplementation((_scope, entry, details) => {
    if (entry === message) logged.resolve({ ...details });
  });
  return { spy, logged: logged.promise };
};

test("background import logs completion only after the playlist exists", async () => {
  const { spy: info, logged: importCompleted } = captureLog(
    "info",
    "Playlist import job completed",
  );
  const { stopPlaylistOperationWorker } =
    await import("../../backend/services/playlists/playlistOperationWorker.ts");
  try {
    await enqueueImportedPlaylist({
      ownerUserId: 7,
      name: "Completed Import",
      provider: "spotify-playlist",
      sourceName: "Test Source",
      externalId: "external-playlist",
      externalName: "External Playlist",
      tracks: [],
      syncEnabled: false,
      syncIntervalHours: 0,
      keepRemovedTracks: true,
    });
    const completed = await importCompleted;
    const started = info.mock.calls.find((call) => call[1] === "Playlist import job started");
    assert.ok(started);
    assert.partialDeepStrictEqual(started[2], { operationId: completed.operationId });
    assert.equal(completed.provider, "spotify-playlist");
    assert.equal(completed.playlistName, "Completed Import");
    assert.ok(flowPlaylistConfig.getStaticPlaylist(String(completed.playlistId)));
    assert.ok(completed.operationId);
    assert.equal(completed.trackCount, 0);
    assert.equal(
      flowPlaylistConfig.getStaticPlaylist(String(completed.playlistId))?.importSource,
      null,
    );
  } finally {
    await stopPlaylistOperationWorker();
  }
});

test("background import logs a failed attempt with its reason", async () => {
  const { logged: importFailed } = captureLog("warn", "Playlist import attempt failed; retrying");
  vi.spyOn(flowPlaylistConfig, "createStaticPlaylist").mockImplementation(() => {
    throw new Error("Settings are read-only");
  });
  const { stopPlaylistOperationWorker } =
    await import("../../backend/services/playlists/playlistOperationWorker.ts");
  try {
    await enqueueImportedPlaylist({
      ownerUserId: 7,
      name: "Failing Import",
      provider: "listenbrainz-playlist",
      sourceName: "Test Source",
      externalId: "external-playlist",
      externalName: "External Playlist",
      tracks: [],
      syncEnabled: false,
      syncIntervalHours: 0,
      keepRemovedTracks: true,
    });
    const failed = await importFailed;
    assert.equal(failed.provider, "listenbrainz-playlist");
    assert.equal(failed.reason, "Settings are read-only");
    assert.ok(failed.operationId);
  } finally {
    await stopPlaylistOperationWorker();
  }
});

test("external import routes log fetch failures with the provider reason", async () => {
  const failures = vi.spyOn(logger, "error").mockImplementation(() => {});
  const providers = [
    {
      provider: "spotify-playlist",
      reason: "Spotify timed out",
      fail: (reason: string) =>
        vi.spyOn(spotifyClient, "listPlaylistTracks").mockRejectedValue(new Error(reason)),
    },
    {
      provider: "listenbrainz-playlist",
      reason: "ListenBrainz timed out",
      fail: (reason: string) =>
        vi
          .spyOn(listenbrainzPlaylistClient, "getPlaylistTracks")
          .mockRejectedValue(new Error(reason)),
    },
    {
      provider: "lastfm-station",
      reason: "Last.fm timed out",
      fail: (reason: string) =>
        vi.spyOn(lastfmStationClient, "getStationTracks").mockRejectedValue(new Error(reason)),
    },
  ];

  for (const { provider, reason, fail } of providers) {
    fail(reason);
    const response = await requestAs(7, "/import", {
      provider,
      externalId: "external-playlist",
      externalUsername: "listener",
      name: "Test Mix",
    });
    assert.equal(response.status, 500);
    const logged = failures.mock.calls.at(-1);
    assert.partialDeepStrictEqual(logged?.[2], {
      playlistName: "Test Mix",
      stage: "fetch",
      reason,
    });
  }
});

test("YouTube Music preview and import trust the refetched source title", async () => {
  const sourceTracks = [
    playlistTrack({ artistName: "Artist A", trackName: "Track A", albumName: "Album A" }),
    playlistTrack({ artistName: "Artist B", trackName: "Track B" }),
  ];
  const getPlaylist = vi
    .spyOn(youtubeMusicPlaylistClient, "getPlaylist")
    .mockImplementation(async () => ({
      id: "PLabcdefghij_123",
      artworkUrl: "https://images.example.test/playlist.jpg",
      name: "Refetched source title",
      description: "From the source",
      tracks: sourceTracks,
      stats: { sourceItems: 3, unavailable: 1, podcast: 0, incomplete: 0, duplicate: 0 },
      excluded: [{ position: 3, reason: "unavailable" }],
    }));
  const enqueue = vi
    .spyOn(playlistOperationQueue, "enqueuePayload")
    .mockImplementation(async () => ({
      queued: true,
      operationId: 71,
    }));
  const previewResponse = await requestAs(7, "/import/preview", {
    provider: "youtube-music-playlist",
    externalId: "https://music.youtube.com/playlist?list=PLabcdefghij_123",
  });
  assert.equal(previewResponse.status, 200);
  assert.deepEqual(previewResponse.body, {
    playlist: { id: "PLabcdefghij_123", name: "Refetched source title" },
    trackCount: 2,
    skipped: 1,
    previewTracks: sourceTracks,
  });

  const importResponse = await requestAs(7, "/import", {
    provider: "youtube-music-playlist",
    externalId: "PLabcdefghij_123",
    name: "My imported mix",
    externalName: "Spoofed client title",
    syncEnabled: true,
    syncIntervalHours: 12,
    keepRemovedTracks: false,
  });
  assert.equal(importResponse.status, 200);
  assert.equal(getPlaylist.mock.calls.length, 2);
  assert.equal(enqueue.mock.calls.length, 1);
  const queued = enqueue.mock.calls[0]?.[0];
  assert.partialDeepStrictEqual(queued, {
    sourceName: "YouTube Music",
    description: "From the source",
    importSource: {
      provider: "youtube-music-playlist",
      externalId: "PLabcdefghij_123",
      externalName: "Refetched source title",
      artworkUrl: "https://images.example.test/playlist.jpg",
      syncIntervalHours: 12,
      keepRemovedTracks: false,
    },
  });
  assert.equal(JSON.stringify(queued).includes("Spoofed client title"), false);

  const invalidIntervalResponse = await requestAs(7, "/import", {
    provider: "youtube-music-playlist",
    externalId: "PLabcdefghij_123",
    name: "Invalid schedule",
    syncIntervalHours: "not-a-number",
  });
  assert.equal(invalidIntervalResponse.status, 400);
  assert.deepEqual(invalidIntervalResponse.body, {
    error: "syncIntervalHours must be zero or greater",
  });
  assert.equal(getPlaylist.mock.calls.length, 2);
  assert.equal(enqueue.mock.calls.length, 1);
});

test("YouTube Music route maps provider failures without logging submitted references", async () => {
  const error = Object.assign(new Error("YouTube Music took too long to respond"), {
    code: "YOUTUBE_PLAYLIST_TIMEOUT",
    statusCode: 504,
  });
  vi.spyOn(youtubeMusicPlaylistClient, "getPlaylist").mockImplementation(async () => {
    throw error;
  });
  const warnings = vi.spyOn(logger, "warn").mockImplementation(() => {});
  const failures = vi.spyOn(logger, "error").mockImplementation(() => {});
  const response = await requestAs(7, "/import/preview", {
    provider: "youtube-music-playlist",
    externalId: "https://music.youtube.com/playlist?list=PLsecretUnlisted_123",
  });

  assert.equal(response.status, 504);
  assert.deepEqual(response.body, {
    error: "Failed to preview YouTube Music playlist",
    message: "YouTube Music took too long to respond",
    code: "YOUTUBE_PLAYLIST_TIMEOUT",
  });
  const logs = JSON.stringify([warnings.mock.calls, failures.mock.calls]);
  assert.equal(logs.includes("PLsecretUnlisted_123"), false);
  assert.equal(logs.includes("music.youtube.com/playlist"), false);
});

const importBody = v.looseObject({ alreadyAdded: v.boolean(), playlistId: v.string() });

const importAs = async (userId: number, body: object) => {
  const response = await requestAs(userId, "/import", body);
  return { status: response.status, body: v.parse(importBody, response.body) };
};

const importSpotifyAs = (userId: number, body: { externalId: string; name: string }) =>
  importAs(userId, { provider: "spotify-playlist", ...body });

const importFixture = (overrides: Partial<Parameters<typeof enqueueImportedPlaylist>[0]> = {}) =>
  enqueueImportedPlaylist({
    ownerUserId: 7,
    name: "Liked Songs",
    provider: "spotify-playlist",
    sourceName: "Spotify",
    externalId: "liked",
    externalName: "Liked Songs",
    tracks: [],
    syncEnabled: true,
    syncIntervalHours: 24,
    keepRemovedTracks: true,
    ...overrides,
  });

test("importing an external playlist whose import is still queued reuses that import", async () => {
  vi.spyOn(playlistOperationJobs, "start").mockResolvedValue(undefined);

  const first = await importFixture();
  const second = await importFixture({ name: "Liked Songs 2" });
  assert.equal(second.alreadyQueued, true);
  assert.equal(second.playlistId, first.playlistId);
  assert.equal(second.operationId, first.operationId);
  assert.equal(playlistOperationJobs.list().length, 1);

  await importFixture({ ownerUserId: 8 });
  await importFixture({ externalId: "other" });
  await importFixture({
    provider: "lastfm-station",
    externalId: "library",
    externalUsername: "ann",
  });
  await importFixture({
    provider: "lastfm-station",
    externalId: "library",
    externalUsername: "bob",
  });
  assert.equal(playlistOperationJobs.list().length, 5);

  const repeat = await importFixture({
    provider: "lastfm-station",
    externalId: "library",
    externalUsername: "BOB",
  });
  assert.equal(repeat.alreadyQueued, true);
  assert.equal(playlistOperationJobs.list().length, 5);

  const oneTimeCopy = await importFixture({ syncEnabled: false, syncIntervalHours: 0 });
  assert.equal(oneTimeCopy.alreadyQueued, false);
  assert.equal(playlistOperationJobs.list().length, 6);
});

test("importing a playlist the owner already has answers alreadyAdded and queues nothing", async () => {
  vi.spyOn(playlistOperationJobs, "start").mockResolvedValue(undefined);
  vi.spyOn(spotifyClient, "listPlaylistTracks").mockResolvedValue([]);
  vi.spyOn(spotifyClient, "getPlaylistArtworkUrl").mockResolvedValue(null);

  const first = await importSpotifyAs(7, { externalId: "liked", name: "Liked Songs" });
  assert.equal(first.status, 200);
  assert.equal(first.body.alreadyAdded, false);
  assert.equal(playlistOperationJobs.list().length, 1);

  const whileQueued = await importSpotifyAs(7, { externalId: "liked", name: "Liked Songs 2" });
  assert.deepEqual(whileQueued, {
    status: 200,
    body: { success: true, alreadyAdded: true, playlistId: first.body.playlistId },
  });

  flowPlaylistConfig.createStaticPlaylist({
    id: "existing-playlist",
    name: "Road trip",
    ownerUserId: 7,
    importSource: {
      provider: "spotify-playlist",
      externalId: "road",
      syncEnabled: true,
      syncIntervalHours: 24,
    },
  });
  const existing = await importSpotifyAs(7, { externalId: "road", name: "Road trip 2" });
  assert.deepEqual(existing, {
    status: 200,
    body: { success: true, alreadyAdded: true, playlistId: "existing-playlist" },
  });
  assert.equal(playlistOperationJobs.list().length, 1);

  const otherOwner = await importSpotifyAs(8, { externalId: "road", name: "Road trip" });
  assert.equal(otherOwner.body.alreadyAdded, false);
  assert.equal(playlistOperationJobs.list().length, 2);
});

test("every import provider skips a playlist it already queued, and a Last.fm station is told apart by its username", async () => {
  vi.spyOn(playlistOperationJobs, "start").mockResolvedValue(undefined);
  const stats = { incomplete: 0, duplicate: 0 };
  vi.spyOn(spotifyClient, "listPlaylistTracks").mockResolvedValue([]);
  vi.spyOn(spotifyClient, "getPlaylistArtworkUrl").mockResolvedValue(null);
  vi.spyOn(listenbrainzPlaylistClient, "getPlaylistTracks").mockResolvedValue({
    tracks: [],
    stats,
  });
  vi.spyOn(lastfmStationClient, "getStationTracks").mockImplementation(async (_station, user) => ({
    tracks: [],
    stats,
    user: String(user),
  }));

  const rows = [
    { provider: "spotify-playlist", externalId: "mix" },
    { provider: "listenbrainz-playlist", externalId: "mbid-1" },
    { provider: "lastfm-station", externalId: "library", externalUsername: "ann" },
    { provider: "lastfm-station", externalId: "library", externalUsername: "bob" },
  ];
  for (const row of rows) {
    const first = await importAs(7, { ...row, name: "Mix" });
    assert.equal(first.body.alreadyAdded, false, `${row.provider} ${row.externalUsername ?? ""}`);
  }
  assert.equal(playlistOperationJobs.list().length, rows.length);
  for (const row of rows) {
    const repeat = await importAs(7, { ...row, name: "Mix 2" });
    assert.equal(repeat.body.alreadyAdded, true, `${row.provider} ${row.externalUsername ?? ""}`);
  }
  assert.equal(playlistOperationJobs.list().length, rows.length);
});

afterAll(async () => {
  downloadWorker.stop();
  await cleanupIsolatedState(isolatedState);
});

test("orderJobsByPlaylistTracks follows config order over createdAt", () => {
  const tracks = [
    { artistName: "A", trackName: "One", albumName: "Album" },
    { artistName: "B", trackName: "Two", albumName: "Album" },
    { artistName: "C", trackName: "Three", albumName: "Album" },
  ];
  const jobs = [
    { id: "2", createdAt: 20, ...tracks[1] },
    { id: "3", createdAt: 30, ...tracks[2] },
    { id: "1", createdAt: 10, ...tracks[0] },
  ];
  const ordered = orderJobsByPlaylistTracks(jobs, tracks);
  assert.deepEqual(
    ordered.map((job) => job.id),
    ["1", "2", "3"],
  );
});

test("mixed reuse seeding keeps import job order", async () => {
  const originalStart = downloadWorker.start;
  downloadWorker.start = async () => {};
  try {
    const reusableA = {
      artistName: "Artist A",
      trackName: "Owned",
      albumName: "Album",
    };
    const missingB = {
      artistName: "Artist B",
      trackName: "Missing",
      albumName: "Album",
    };
    const reusableC = {
      artistName: "Artist C",
      trackName: "Also Owned",
      albumName: "Album",
    };
    const missingD = {
      artistName: "Artist D",
      trackName: "Also Missing",
      albumName: "Album",
    };
    await writeReusableTrack(reusableA);
    await writeReusableTrack(reusableC);

    const playlist = flowPlaylistConfig.createStaticPlaylist({
      name: "Import Order",
      ownerUserId: 7,
      tracks: [],
    });
    const imported = [reusableA, missingB, reusableC, missingD];
    const result = await appendTracks(playlist.id, imported);
    assert.ok(result != null && typeof result === "object" && "tracksReused" in result);

    assert.equal(result.tracksReused, 2);
    assert.equal(result.tracksQueued, 2);

    const jobs = playlistJobs(playlist.id);
    const { getTrackJobRequesterId } =
      await import("../../backend/services/aurralHistoryService.ts");
    assert.equal(getTrackJobRequesterId(requireFixture(jobs[1]).id), 7);
    assert.deepEqual(
      jobs.map((job) => `${job.artistName}:${job.trackName}:${job.status}`),
      [
        "Artist A:Owned:done",
        "Artist B:Missing:pending",
        "Artist C:Also Owned:done",
        "Artist D:Also Missing:pending",
      ],
    );
  } finally {
    downloadWorker.start = originalStart;
    downloadWorker.stop();
  }
});

test("flow refresh clears playback before downloads finish", async () => {
  const originalBuildPlan = flowTrackSource.buildFlowRunPlan;
  const originalSync = playlistManager.requestPlaylistSync;
  const originalScheduleNextRun = flowPlaylistConfig.scheduleNextRun;
  const events: string[][] = [];
  try {
    dbOps.updateSettings({
      ...dbOps.getSettings(),
      integrations: {
        slskd: { enabled: true, url: "http://slskd", apiKey: "test" },
      },
    });
    const flow = flowPlaylistConfig.createFlow({
      name: "Refresh Before Download",
      mix: { discover: 100, mix: 0, trending: 0, focus: 0 },
      size: 1,
      scheduleDays: [1],
    });
    flowPlaylistConfig.setEnabled(flow.id, true);
    flowTrackSource.buildFlowRunPlan = async () => emptyPlan();
    playlistManager.requestPlaylistSync = (playlistIds) => {
      if (playlistIds?.includes(flow.id)) events.push(["sync", flow.id]);
      return null;
    };
    flowPlaylistConfig.scheduleNextRun = (playlistId) => {
      if (playlistId === flow.id) events.push(["schedule", playlistId]);
      return null;
    };

    await processPlaylistOperation({
      kind: "scheduled-flow-refresh",
      flowId: flow.id,
    });

    assert.deepEqual(events, [
      ["sync", flow.id],
      ["schedule", flow.id],
    ]);
  } finally {
    flowTrackSource.buildFlowRunPlan = originalBuildPlan;
    playlistManager.requestPlaylistSync = originalSync;
    flowPlaylistConfig.scheduleNextRun = originalScheduleNextRun;
    downloadWorker.stop();
  }
});

test("a failed flow plan leaves the current playlist and jobs untouched", async () => {
  const originalBuildPlan = flowTrackSource.buildFlowRunPlan;
  const originalReset = playlistManager.weeklyReset;
  let resets = 0;
  try {
    dbOps.updateSettings({
      ...dbOps.getSettings(),
      integrations: {
        slskd: { enabled: true, url: "http://slskd", apiKey: "test" },
      },
    });
    const flow = flowPlaylistConfig.createFlow({
      name: "Plan Failure",
      mix: { discover: 100, mix: 0, trending: 0, focus: 0 },
      size: 1,
      scheduleDays: [1],
    });
    flowPlaylistConfig.setEnabled(flow.id, true);
    const jobId = downloadTracker.addJob({ artistName: "Artist", trackName: "Track" }, flow.id);
    flowTrackSource.buildFlowRunPlan = async () => {
      throw new Error("Planning unavailable");
    };
    playlistManager.weeklyReset = async () => {
      resets += 1;
    };

    await assert.rejects(
      processPlaylistOperation({ kind: "scheduled-flow-refresh", flowId: flow.id }),
      /Planning unavailable/,
    );
    assert.equal(resets, 0);
    assert.ok(downloadTracker.getJob(jobId));
  } finally {
    flowTrackSource.buildFlowRunPlan = originalBuildPlan;
    playlistManager.weeklyReset = originalReset;
    downloadWorker.stop();
  }
});

test("a stale flow plan does not cancel jobs when settings change during planning", async () => {
  const originalBuildPlan = flowTrackSource.buildFlowRunPlan;
  const planningStarted = Promise.withResolvers<void>();
  const deferredPlan = Promise.withResolvers<ReturnType<typeof emptyPlan>>();
  try {
    dbOps.updateSettings({
      ...dbOps.getSettings(),
      integrations: {
        slskd: { enabled: true, url: "http://slskd", apiKey: "test" },
      },
    });
    const flow = flowPlaylistConfig.createFlow({
      name: "Settings Change During Planning",
      mix: { discover: 100, mix: 0, trending: 0, focus: 0 },
      size: 1,
      scheduleDays: [1],
    });
    flowPlaylistConfig.setEnabled(flow.id, true);
    const jobId = downloadTracker.addJob({ artistName: "Artist", trackName: "Track" }, flow.id);
    const { getPlaylistDownloadGeneration, isDownloadJobCancelled } =
      await import("../../backend/services/downloadJobs/downloadCancellation.ts");
    const generationBeforePlanning = getPlaylistDownloadGeneration(flow.id);
    flowTrackSource.buildFlowRunPlan = async () => {
      planningStarted.resolve();
      return deferredPlan.promise;
    };

    const refresh = processPlaylistOperation({
      kind: "scheduled-flow-refresh",
      flowId: flow.id,
    });
    await planningStarted.promise;
    flowPlaylistConfig.updateFlow(flow.id, { tags: ["jazz"] });
    deferredPlan.resolve(emptyPlan());

    await assert.rejects(refresh, /Flow settings changed while planning/);
    assert.equal(isDownloadJobCancelled(jobId), false);
    assert.equal(getPlaylistDownloadGeneration(flow.id), generationBeforePlanning);
    assert.equal(downloadTracker.getJob(jobId)?.status, "pending");
  } finally {
    flowTrackSource.buildFlowRunPlan = originalBuildPlan;
    downloadWorker.stop();
  }
});

test("renaming a flow while it plans still applies the plan", async () => {
  const originalBuildPlan = flowTrackSource.buildFlowRunPlan;
  const planningStarted = Promise.withResolvers<void>();
  const deferredPlan = Promise.withResolvers<ReturnType<typeof emptyPlan>>();
  try {
    dbOps.updateSettings({
      ...dbOps.getSettings(),
      integrations: {
        slskd: { enabled: true, url: "http://slskd", apiKey: "test" },
      },
    });
    const flow = flowPlaylistConfig.createFlow({
      name: "Renamed During Planning",
      mix: { discover: 100, mix: 0, trending: 0, focus: 0 },
      size: 1,
      scheduleDays: [1],
    });
    flowPlaylistConfig.setEnabled(flow.id, true);
    flowTrackSource.buildFlowRunPlan = async () => {
      planningStarted.resolve();
      return deferredPlan.promise;
    };

    const refresh = processPlaylistOperation({ kind: "scheduled-flow-refresh", flowId: flow.id });
    await planningStarted.promise;
    flowPlaylistConfig.updateFlow(flow.id, { name: "New Name" });
    deferredPlan.resolve(emptyPlan());

    assert.deepEqual(await refresh, {
      jobIds: [],
      tracksQueued: 0,
      empty: true,
      flowName: "New Name",
    });
  } finally {
    flowTrackSource.buildFlowRunPlan = originalBuildPlan;
    downloadWorker.stop();
  }
});

test("a playlist edit queued while a flow plans runs without waiting for the plan", async () => {
  const originalBuildPlan = flowTrackSource.buildFlowRunPlan;
  const planningStarted = Promise.withResolvers<void>();
  const deferredPlan = Promise.withResolvers<ReturnType<typeof emptyPlan>>();
  const flowFinished = Promise.withResolvers<void>();
  const edited = Promise.withResolvers<void>();
  const { stopFlowRunWorker, stopPlaylistOperationWorker } =
    await import("../../backend/services/playlists/playlistOperationWorker.ts");
  try {
    dbOps.updateSettings({
      ...dbOps.getSettings(),
      integrations: {
        slskd: { enabled: true, url: "http://slskd", apiKey: "test" },
      },
    });
    const flow = flowPlaylistConfig.createFlow({
      name: "Planning Slowly",
      mix: { discover: 100, mix: 0, trending: 0, focus: 0 },
      size: 1,
      scheduleDays: [1],
    });
    const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Mine", tracks: [] });
    flowTrackSource.buildFlowRunPlan = async () => {
      planningStarted.resolve();
      return deferredPlan.promise;
    };
    const updateStaticPlaylist = flowPlaylistConfig.updateStaticPlaylist.bind(flowPlaylistConfig);
    vi.spyOn(flowPlaylistConfig, "updateStaticPlaylist").mockImplementation((id, updates) => {
      const updated = updateStaticPlaylist(id, updates);
      if (id === playlist.id) edited.resolve();
      return updated;
    });
    const markLastRunAt = flowPlaylistConfig.markLastRunAt.bind(flowPlaylistConfig);
    vi.spyOn(flowPlaylistConfig, "markLastRunAt").mockImplementation((id) => {
      const marked = markLastRunAt(id);
      if (id === flow.id) flowFinished.resolve();
      return marked;
    });

    await playlistOperationQueue.enqueuePayload({ kind: "manual-start-flow", flowId: flow.id });
    await planningStarted.promise;
    await playlistOperationQueue.enqueuePayload({
      kind: "static-playlist-update",
      playlistId: playlist.id,
      name: "Edited",
      hasNameUpdate: true,
      tracks: [],
      hasTracksUpdate: false,
    });
    await edited.promise;

    assert.equal(flowPlaylistConfig.getStaticPlaylist(playlist.id)?.name, "Edited");
    deferredPlan.resolve(emptyPlan());
    await flowFinished.promise;
  } finally {
    deferredPlan.resolve(emptyPlan());
    await Promise.all([stopFlowRunWorker(), stopPlaylistOperationWorker()]);
    flowTrackSource.buildFlowRunPlan = originalBuildPlan;
    vi.restoreAllMocks();
    downloadWorker.stop();
  }
});

test("a queued flow stops before mutation when its owner becomes suspended", async () => {
  const originalBuildPlan = flowTrackSource.buildFlowRunPlan;
  const originalReset = playlistManager.weeklyReset;
  let resets = 0;
  try {
    dbOps.updateSettings({
      ...dbOps.getSettings(),
      integrations: {
        slskd: { enabled: true, url: "http://slskd", apiKey: "test" },
      },
    });
    const owner = userOps.createUser("queued-flow-owner", "unused", "user");
    assert.ok(owner != null);
    const flow = flowPlaylistConfig.createFlow({
      name: "Queued Before Suspension",
      mix: { discover: 100, mix: 0, trending: 0, focus: 0 },
      size: 1,
      scheduleDays: [1],
      ownerUserId: owner.id,
    });
    flowPlaylistConfig.setEnabled(flow.id, true);
    flowTrackSource.buildFlowRunPlan = async () => {
      userOps.updateUser(owner.id, { status: "suspended" });
      return emptyPlan();
    };
    playlistManager.weeklyReset = async () => {
      resets += 1;
    };

    const result = await processPlaylistOperation({
      kind: "scheduled-flow-refresh",
      flowId: flow.id,
    });

    assert.deepEqual(result, { skipped: true, inactiveOwner: true });
    assert.equal(resets, 0);
  } finally {
    flowTrackSource.buildFlowRunPlan = originalBuildPlan;
    playlistManager.weeklyReset = originalReset;
    downloadWorker.stop();
  }
});

test("download pipeline work is deferred while its playlist owner is suspended", async () => {
  const owner = userOps.createUser("suspended-pipeline-owner", "unused", "user");
  assert.ok(owner != null);
  const flow = flowPlaylistConfig.createFlow({
    name: "Suspended Pipeline",
    mix: { discover: 100, mix: 0, trending: 0, focus: 0 },
    size: 1,
    scheduleDays: [1],
    ownerUserId: owner.id,
  });
  const jobId = downloadTracker.addJob({ artistName: "Artist", trackName: "Track" }, flow.id);
  userOps.updateUser(owner.id, { status: "suspended" });
  const { processPipelinePayload } = await import("../../backend/services/downloadPipeline.ts");

  assert.ok(jobId);
  const payload = { phase: "search", source: "slskd", jobId } as const;
  assert.deepEqual(await processPipelinePayload(payload), {
    ...payload,
    delaySeconds: 30,
  });

  userOps.updateUser(owner.id, { status: "active" });
  const { isPlaylistOwnerActive } =
    await import("../../backend/services/downloadJobs/playlistOwnerStatus.ts");
  assert.equal(isPlaylistOwnerActive(flow.id), true);
});

test("flow operation tokens are stored separately for each playlist", () => {
  markLatestPlaylistOperationToken("flow:one", "first");
  markLatestPlaylistOperationToken("flow:two", "second");
  assert.equal(dbOps.getJSONSetting("playlistOperationTokens:flow%3Aone", v.string()), "first");
  assert.equal(dbOps.getJSONSetting("playlistOperationTokens:flow%3Atwo", v.string()), "second");
});

test("deleting a track keeps remaining import order in config", async () => {
  const originalStart = downloadWorker.start;
  downloadWorker.start = async () => {};
  try {
    const tracks = [
      { artistName: "A", trackName: "One", albumName: "Album" },
      { artistName: "B", trackName: "Two", albumName: "Album" },
      { artistName: "C", trackName: "Three", albumName: "Album" },
      { artistName: "D", trackName: "Four", albumName: "Album" },
    ];
    await writeReusableTrack(requireFixture(tracks[0]));
    await writeReusableTrack(requireFixture(tracks[2]));

    const playlist = flowPlaylistConfig.createStaticPlaylist({
      name: "Delete Order",
      tracks: [],
    });
    await appendTracks(playlist.id, tracks);

    const jobsBefore = playlistJobs(playlist.id);
    const removedJobId = requireFixture(jobsBefore[1]).id;

    const deleted = await processPlaylistOperation({
      kind: "static-playlist-delete-track",
      playlistId: playlist.id,
      jobId: removedJobId,
    });
    assert.ok(deleted != null);
    assert.partialDeepStrictEqual(deleted, { success: true });

    const updated = flowPlaylistConfig.getStaticPlaylist(playlist.id);
    assert.ok(updated != null);
    assert.deepEqual(
      updated.tracks.map((track) => track.trackName),
      ["One", "Three", "Four"],
    );

    const jobsAfter = playlistJobs(playlist.id);
    assert.deepEqual(
      jobsAfter.map((job) => job.trackName),
      ["One", "Three", "Four"],
    );
  } finally {
    downloadWorker.start = originalStart;
    downloadWorker.stop();
  }
});

test("reordering moves only the listed tracks, within the slots they held", async () => {
  const originalStart = downloadWorker.start;
  downloadWorker.start = async () => {};
  try {
    const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Reorder", tracks: [] });
    await appendTracks(
      playlist.id,
      ["One", "Two", "Three", "Four"].map((trackName) => ({
        artistName: "A",
        trackName,
        albumName: "Album",
      })),
    );
    const [one, two, three] = playlistJobs(playlist.id).map((job) => job.id);
    assert.ok(one && two && three);

    await reorderStaticPlaylistTracks(playlist.id, [three, "removed-elsewhere", one, two]);

    assert.deepEqual(
      playlistJobs(playlist.id).map((job) => job.trackName),
      ["Three", "One", "Two", "Four"],
    );
  } finally {
    downloadWorker.start = originalStart;
    downloadWorker.stop();
  }
});

test("replacing a static playlist removes Spotify tracks and honors file retention", async () => {
  const originalStart = downloadWorker.start;
  downloadWorker.start = async () => {};
  try {
    const track = {
      artistName: "A",
      trackName: "Removed",
      albumName: "Album",
    };
    const keepTracks = linkTracks([track], "keep");
    const keepPlaylist = flowPlaylistConfig.createStaticPlaylist({
      id: "keep",
      name: "Keep Removed",
      tracks: keepTracks,
      importSource: {
        provider: "spotify-playlist",
        externalId: "keep-id",
        syncEnabled: true,
        syncIntervalHours: 24,
      },
    });
    await fs.mkdir(downloadRoot, { recursive: true });
    const keepPath = path.join(downloadRoot, "keep-removed.flac");
    await fs.writeFile(keepPath, "audio");
    downloadTracker.setDone(keepTracks[0]!.canonicalJobId, keepPath, track.albumName);

    await updateStaticPlaylist({
      playlistId: keepPlaylist.id,
      tracks: [],
      hasTracksUpdate: true,
      hasImportSourceUpdate: true,
      importSource: keepPlaylist.importSource,
      mergeImportSource: true,
    });
    assert.deepEqual(
      [...requireFixture(flowPlaylistConfig.getStaticPlaylist(keepPlaylist.id)).tracks],
      [],
    );
    await fs.access(keepPath);

    const deleteTracks = linkTracks([track], "delete");
    const deletePlaylist = flowPlaylistConfig.createStaticPlaylist({
      id: "delete",
      name: "Delete Removed",
      tracks: deleteTracks,
      importSource: {
        provider: "spotify-playlist",
        externalId: "delete-id",
        syncEnabled: true,
        syncIntervalHours: 24,
        keepRemovedTracks: false,
      },
    });
    const deletePath = path.join(downloadRoot, "delete-removed.flac");
    await fs.writeFile(deletePath, "audio");
    downloadTracker.setDone(deleteTracks[0]!.canonicalJobId, deletePath, track.albumName);

    await updateStaticPlaylist({
      playlistId: deletePlaylist.id,
      tracks: [],
      hasTracksUpdate: true,
      hasImportSourceUpdate: true,
      importSource: deletePlaylist.importSource,
      mergeImportSource: true,
    });
    assert.deepEqual(
      [...requireFixture(flowPlaylistConfig.getStaticPlaylist(deletePlaylist.id)).tracks],
      [],
    );
    await assert.rejects(fs.access(deletePath));
  } finally {
    downloadWorker.start = originalStart;
    downloadWorker.stop();
  }
});

test("renaming or changing sync settings leaves queued downloads alone", async () => {
  const tracks = ["Done", "Queued", "Held", "Failed"].map((trackName) => ({
    artistName: "A",
    trackName,
    albumName: "Album",
  }));
  const linked = linkTracks(tracks);
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Imported",
    tracks: linked,
    importSource: {
      provider: "deezer-playlist",
      externalId: "123",
      syncEnabled: true,
      syncIntervalHours: 24,
      keepRemovedTracks: true,
      lastSyncError: "Deezer didn't answer",
    },
  });
  const [doneId, queuedId, heldId, failedId] = linked.map((track) => track.canonicalJobId);
  assert.ok(doneId && queuedId && heldId && failedId);
  downloadTracker.setDone(doneId, path.join(downloadRoot, "done.flac"), "Album");
  downloadTracker.setBlocked(heldId, "Held for review");
  downloadTracker.setFailed(failedId, "No source");

  await processPlaylistOperation({
    kind: "static-playlist-update",
    playlistId: playlist.id,
    name: "Renamed",
    tracks: playlist.tracks,
    hasNameUpdate: true,
    hasTracksUpdate: false,
    hasImportSourceUpdate: true,
    importSource: { ...playlist.importSource, syncIntervalHours: 72, keepRemovedTracks: false },
  });

  const updated = flowPlaylistConfig.getStaticPlaylist(playlist.id);
  assert.ok(updated != null);
  assert.equal(updated.name, "Renamed");
  assert.equal(updated.importSource?.syncIntervalHours, 72);
  assert.equal(updated.importSource?.keepRemovedTracks, false);
  assert.equal(updated.importSource?.lastSyncError, "Deezer didn't answer");
  assert.equal(updated.tracks.length, 4);
  assert.deepEqual(
    Object.fromEntries(playlistJobs(playlist.id).map((job) => [job.id, job.status])),
    {
      [doneId]: "done",
      [queuedId]: "pending",
      [heldId]: "blocked",
      [failedId]: "failed",
    },
  );

  await processPlaylistOperation({
    kind: "static-playlist-update",
    playlistId: playlist.id,
    hasImportSourceUpdate: true,
    importSource: { ...updated.importSource, syncEnabled: false },
  });
  assert.equal(flowPlaylistConfig.getStaticPlaylist(playlist.id)?.importSource, null);
});

test("imported playlist sync preserves enriched jobs while replacing removed tracks", async () => {
  const originalStart = downloadWorker.start;
  downloadWorker.start = async () => {};
  try {
    const pending = {
      artistName: "Artist",
      trackName: "Pending",
      albumName: "Album",
      artistMbid: "11111111-1111-1111-1111-111111111111",
    };
    const completed = {
      artistName: "Artist",
      trackName: "Completed",
      albumName: "Album",
      albumMbid: "22222222-2222-2222-2222-222222222222",
    };
    const removed = {
      artistName: "Artist",
      trackName: "Switched Recording",
      albumName: "Album",
      trackMbid: "33333333-3333-4333-8333-333333333333",
    };
    const replacement = {
      ...removed,
      trackMbid: "44444444-4444-4444-8444-444444444444",
    };
    const retitled = { artistName: "Artist", trackName: "Retitled", albumName: "Album" };
    const [pendingJobId, completedJobId, removedJobId, retitledJobId] = [
      pending,
      completed,
      removed,
      retitled,
    ].map((track) => libraryJob(track, "retention"));
    assert.ok(completedJobId && retitledJobId);
    const playlist = flowPlaylistConfig.createStaticPlaylist({
      id: "retention",
      name: "Imported Job Retention",
      ownerUserId: 7,
      tracks: [
        { ...pending, canonicalJobId: pendingJobId },
        { ...completed, canonicalJobId: completedJobId },
        { ...removed, canonicalJobId: removedJobId },
        { ...retitled, canonicalJobId: retitledJobId },
      ],
      importSource: {
        provider: "spotify-playlist",
        externalId: "imported-id",
        syncEnabled: true,
        syncIntervalHours: 24,
      },
    });
    await fs.mkdir(downloadRoot, { recursive: true });
    const completedPath = path.join(downloadRoot, "imported-retained-completed.flac");
    await fs.writeFile(completedPath, "audio");
    downloadTracker.setDone(completedJobId, completedPath, completed.albumName);
    downloadTracker.updateMetadata(retitledJobId, { albumName: "Album (Deluxe Edition)" });
    downloadTracker.setDone(retitledJobId, completedPath, "Album (Deluxe Edition)");

    const result = await updateStaticPlaylist({
      playlistId: playlist.id,
      tracks: [
        { artistName: "Artist", trackName: "Pending", albumName: "Album" },
        { artistName: "Artist", trackName: "Completed", albumName: "Album" },
        replacement,
        { artistName: "Artist", trackName: "Retitled", albumName: "Album" },
      ],
      hasTracksUpdate: true,
      mergeImportSource: true,
    });
    assert.ok(result != null);

    assert.equal(result.tracksQueued, 1);
    assert.equal(downloadTracker.getJob(retitledJobId)?.status, "done");
    assert.ok(downloadTracker.getJob(pendingJobId));
    assert.equal(downloadTracker.getJob(completedJobId)?.status, "done");
    await fs.access(completedPath);
    assert.equal(downloadTracker.getJob(removedJobId), null);
    assert.ok(playlistJobs(playlist.id).some((job) => job.trackMbid === replacement.trackMbid));
  } finally {
    downloadWorker.start = originalStart;
    downloadWorker.stop();
  }
});

test("ListenBrainz sync uses the shared import update path", async () => {
  const originalStart = downloadWorker.start;
  const originalGetGeneratedPlaylistTracks = listenbrainzPlaylistClient.getGeneratedPlaylistTracks;
  const info = vi.spyOn(logger, "info").mockImplementation(() => {});
  downloadWorker.start = async () => {};
  try {
    const playlist = flowPlaylistConfig.createStaticPlaylist({
      name: "ListenBrainz Mix",
      ownerUserId: 7,
      tracks: [{ artistName: "Old Artist", trackName: "Old Song" }],
      importSource: {
        provider: "listenbrainz-createdfor",
        externalId: "weekly-jams",
        syncEnabled: true,
        syncIntervalHours: 24,
      },
    });
    const releaseMbid = "6d2e1b50-3a4c-4e5f-8a6b-7c8d9e0f1a2b";
    listenbrainzPlaylistClient.getGeneratedPlaylistTracks = async () => ({
      tracks: [
        playlistTrack({
          artistName: "New Artist",
          trackName: "New Song",
          releaseMbid,
          trackNumber: 3,
          discNumber: 2,
        }),
      ],
      stats: { incomplete: 0, duplicate: 0 },
    });

    await syncStaticPlaylistImport({
      playlistId: playlist.id,
      user: { id: 7 },
      force: true,
    });

    const syncedTracks = requireFixture(flowPlaylistConfig.getStaticPlaylist(playlist.id)).tracks;
    assert.ok(syncedTracks[0]?.membershipId);
    assert.notEqual(syncedTracks[0].membershipId, requireFixture(playlist.tracks[0]).membershipId);
    assert.ok(Number(syncedTracks[0].addedAt) >= Number(playlist.createdAt));
    assert.deepEqual(
      syncedTracks.map(
        ({ membershipId: _membershipId, canonicalJobId: _jobId, addedAt: _addedAt, ...track }) =>
          track,
      ),
      [
        {
          artistName: "New Artist",
          trackName: "New Song",
          albumName: null,
          artistMbid: null,
          albumMbid: null,
          trackMbid: null,
          releaseYear: null,
          durationMs: null,
          artistAliases: [],
          reason: null,
          releaseMbid,
          trackNumber: 3,
          discNumber: 2,
        },
      ],
    );
    assert.deepEqual(
      db
        .prepare<
          unknown[],
          {
            track_name: import("../../backend/db/rows.ts").DownloadJobsRow["track_name"];
            release_mbid: import("../../backend/db/rows.ts").DownloadJobsRow["release_mbid"];
            track_number: import("../../backend/db/rows.ts").DownloadJobsRow["track_number"];
            disc_number: import("../../backend/db/rows.ts").DownloadJobsRow["disc_number"];
          }
        >(
          "SELECT track_name, release_mbid, track_number, disc_number FROM download_jobs WHERE id = ?",
        )
        .all(syncedTracks[0].canonicalJobId),
      [{ track_name: "New Song", release_mbid: releaseMbid, track_number: 3, disc_number: 2 }],
    );
    const completed = info.mock.calls.find((call) => call[1] === "Playlist import sync completed");
    assert.partialDeepStrictEqual(completed?.[2], {
      playlistId: playlist.id,
      playlistTrackCount: 1,
      tracksAdded: 1,
      tracksRemoved: 1,
    });
  } finally {
    listenbrainzPlaylistClient.getGeneratedPlaylistTracks = originalGetGeneratedPlaylistTracks;
    downloadWorker.start = originalStart;
    downloadWorker.stop();
  }
});

test("YouTube Music sync uses the shared import path without logging its external ID", async () => {
  const originalStart = downloadWorker.start;
  const info = vi.spyOn(logger, "info").mockImplementation(() => {});
  const getPlaylist = vi
    .spyOn(youtubeMusicPlaylistClient, "getPlaylist")
    .mockImplementation(async () => ({
      id: "PLsecretUnlisted_123",
      artworkUrl: null,
      name: "Source title",
      tracks: [
        playlistTrack({ artistName: "New Artist", trackName: "New Song", durationMs: 180_000 }),
      ],
      stats: { sourceItems: 1, unavailable: 0, podcast: 0, incomplete: 0, duplicate: 0 },
      excluded: [],
    }));
  downloadWorker.start = async () => {};
  try {
    const playlist = flowPlaylistConfig.createStaticPlaylist({
      name: "YouTube Mix",
      ownerUserId: 7,
      tracks: [{ artistName: "Old Artist", trackName: "Old Song" }],
      importSource: {
        provider: "youtube-music-playlist",
        externalId: "PLsecretUnlisted_123",
        externalName: "Source title",
        syncEnabled: true,
        syncIntervalHours: 24,
      },
    });

    const result = await syncStaticPlaylistImport({
      playlistId: playlist.id,
      user: { id: 7 },
      force: true,
    });

    assert.equal(getPlaylist.mock.calls.length, 1);
    assert.deepEqual(getPlaylist.mock.calls[0], ["PLsecretUnlisted_123", { forceRefresh: true }]);
    assert.equal(result.trackCount, 1);
    assert.equal(
      requireFixture(flowPlaylistConfig.getStaticPlaylist(playlist.id)).tracks[0]?.trackName,
      "New Song",
    );
    assert.equal(JSON.stringify(info.mock.calls).includes("PLsecretUnlisted_123"), false);
  } finally {
    downloadWorker.start = originalStart;
    downloadWorker.stop();
  }
});

test("YouTube Music sync credits a new video to its performer and keeps the credit", async (t) => {
  clearDeezerCaches();
  const searches: (string | null)[] = [];
  stubFetch(t, (url) => {
    if (url.hostname !== "api.deezer.com") return json({}, 404);
    searches.push(url.searchParams.get("q"));
    return json({
      data: [{ id: 1, title: "Skyline", artist: { name: "Nora Vale" }, duration: 200 }],
    });
  });
  vi.spyOn(downloadWorker, "start").mockImplementation(async () => {});
  vi.spyOn(youtubeMusicPlaylistClient, "getPlaylist").mockImplementation(async () => ({
    id: "PLvideoCredit1",
    artworkUrl: null,
    name: "Uploads",
    tracks: [
      playlistTrack({
        artistName: "Radio Garden",
        trackName: "Nora Vale - Skyline",
        durationMs: 200_000,
        sourceVideoId: "aaaaaaaaaaa",
      }),
    ],
    stats: { sourceItems: 1, unavailable: 0, podcast: 0, incomplete: 0, duplicate: 0 },
    excluded: [],
  }));
  const { id } = flowPlaylistConfig.createStaticPlaylist({
    name: "Uploads",
    ownerUserId: 7,
    tracks: [],
    importSource: {
      provider: "youtube-music-playlist",
      externalId: "PLvideoCredit1",
      syncEnabled: true,
      syncIntervalHours: 24,
    },
  });
  for (let run = 0; run < 2; run += 1) {
    clearDeezerCaches();
    await syncStaticPlaylistImport({ playlistId: id, user: { id: 7 }, force: true });
    const [track] = requireFixture(flowPlaylistConfig.getStaticPlaylist(id)).tracks;
    assert.equal(track?.artistName, "Nora Vale");
    assert.equal(track?.trackName, "Skyline");
    assert.equal(track?.sourceVideoId, "aaaaaaaaaaa");
    assert.equal(downloadTracker.getJob(track?.canonicalJobId)?.artistName, "Nora Vale");
  }
  assert.deepEqual(searches, ["Nora Vale Skyline"]);
});

test("YouTube Music sync gives an earlier import and its download their video ID", async () => {
  const originalStart = downloadWorker.start;
  downloadWorker.start = async () => {};
  const sourceVideoId = "aaaaaaaaaaa";
  vi.spyOn(youtubeMusicPlaylistClient, "getPlaylist").mockImplementation(async () => ({
    id: "PLsourceVideo1",
    artworkUrl: null,
    name: "Source video sync",
    tracks: [
      playlistTrack({
        artistName: "Artist",
        trackName: "Song",
        albumName: "Album",
        durationMs: 180_000,
        sourceVideoId,
      }),
    ],
    stats: { sourceItems: 1, unavailable: 0, podcast: 0, incomplete: 0, duplicate: 0 },
    excluded: [],
  }));
  try {
    const playlistId = "source-video-backfill";
    const legacyJobId = libraryJob(
      { artistName: "Artist", trackName: "Song", albumName: "Album" },
      playlistId,
    );
    const playlist = flowPlaylistConfig.createStaticPlaylist({
      id: playlistId,
      name: "Source video backfill",
      ownerUserId: 7,
      tracks: [
        {
          artistName: "Artist",
          trackName: "Song",
          albumName: "Album",
          durationMs: 180_000,
          canonicalJobId: legacyJobId,
        },
      ],
      importSource: {
        provider: "youtube-music-playlist",
        externalId: "PLsourceVideo1",
        syncEnabled: true,
        syncIntervalHours: 24,
      },
    });

    await syncStaticPlaylistImport({
      playlistId: playlist.id,
      user: { id: 7 },
      force: true,
    });

    const synced = requireFixture(
      requireFixture(flowPlaylistConfig.getStaticPlaylist(playlist.id)).tracks[0],
    );
    assert.equal(synced.sourceVideoId, sourceVideoId);
    assert.equal(synced.canonicalJobId, legacyJobId);
    assert.equal(downloadTracker.getJob(legacyJobId)?.sourceVideoId, sourceVideoId);
  } finally {
    downloadWorker.start = originalStart;
    downloadWorker.stop();
  }
});

test("YouTube Music sync keeps an earlier download for the first of two same-named videos", async () => {
  const originalStart = downloadWorker.start;
  downloadWorker.start = async () => {};
  vi.spyOn(youtubeMusicPlaylistClient, "getPlaylist").mockImplementation(async () => ({
    id: "PLsourceVideo2",
    artworkUrl: null,
    name: "Ambiguous source video sync",
    tracks: [
      playlistTrack({
        artistName: "Artist",
        trackName: "Remix",
        albumName: "Album",
        durationMs: 180_000,
        sourceVideoId: "aaaaaaaaaaa",
      }),
      playlistTrack({
        artistName: "Artist",
        trackName: "Remix",
        albumName: "Album",
        durationMs: 180_000,
        sourceVideoId: "bbbbbbbbbbb",
      }),
    ],
    stats: { sourceItems: 2, unavailable: 0, podcast: 0, incomplete: 0, duplicate: 0 },
    excluded: [],
  }));
  try {
    const playlistId = "source-video-ambiguous";
    const legacyJobId = libraryJob(
      { artistName: "Artist", trackName: "Remix", albumName: "Album" },
      playlistId,
    );
    const legacyMembershipId = "legacy-remix-membership";
    const playlist = flowPlaylistConfig.createStaticPlaylist({
      id: playlistId,
      name: "Ambiguous source video backfill",
      ownerUserId: 7,
      tracks: [
        {
          artistName: "Artist",
          trackName: "Remix",
          albumName: "Album",
          durationMs: 180_000,
          canonicalJobId: legacyJobId,
          membershipId: legacyMembershipId,
        },
      ],
      importSource: {
        provider: "youtube-music-playlist",
        externalId: "PLsourceVideo2",
        syncEnabled: true,
        syncIntervalHours: 24,
      },
    });

    await syncStaticPlaylistImport({
      playlistId: playlist.id,
      user: { id: 7 },
      force: true,
    });

    const synced = requireFixture(flowPlaylistConfig.getStaticPlaylist(playlist.id)).tracks;
    assert.deepEqual(
      synced.map((track) => [
        track.sourceVideoId,
        track.canonicalJobId === legacyJobId,
        track.membershipId === legacyMembershipId,
      ]),
      [
        ["aaaaaaaaaaa", true, true],
        ["bbbbbbbbbbb", false, false],
      ],
    );
    assert.deepEqual(
      synced.map((track) =>
        track.canonicalJobId ? downloadTracker.getJob(track.canonicalJobId)?.sourceVideoId : null,
      ),
      ["aaaaaaaaaaa", "bbbbbbbbbbb"],
    );
  } finally {
    downloadWorker.start = originalStart;
    downloadWorker.stop();
  }
});

test("Spotify sync logs replacement tracks and excluded entries separately from download jobs", async () => {
  const originalStart = downloadWorker.start;
  const originalListPlaylistTracks = spotifyClient.listPlaylistTracks;
  const info = vi.spyOn(logger, "info").mockImplementation(() => {});
  downloadWorker.start = async () => {};
  try {
    const keep = { artistName: "Artist", trackName: "Keep", albumName: "Album" };
    const removed = { artistName: "Artist", trackName: "Removed", albumName: "Album" };
    const playlist = flowPlaylistConfig.createStaticPlaylist({
      name: "Spotify Replacement",
      ownerUserId: 7,
      tracks: [keep, removed],
      importSource: {
        provider: "spotify-playlist",
        externalId: "replacement-id",
        syncEnabled: true,
        syncIntervalHours: 24,
      },
    });
    spotifyClient.listPlaylistTracks = async () => [
      {
        item: {
          type: "track",
          name: "Keep",
          artists: [{ name: "Artist" }],
          album: { name: "Album" },
        },
      },
      {
        item: {
          type: "track",
          name: "New",
          artists: [{ name: "Artist" }],
          album: { name: "Album" },
        },
      },
      { item: null },
    ];

    const result = await syncStaticPlaylistImport({
      playlistId: playlist.id,
      user: { id: 7 },
      force: true,
    });

    assert.equal(result.trackCount, 2);
    assert.equal(result.tracksQueued, 2);
    assert.equal(requireFixture(flowPlaylistConfig.getStaticPlaylist(playlist.id)).trackCount, 2);
    const completed = info.mock.calls.find((call) => call[1] === "Playlist import sync completed");
    assert.partialDeepStrictEqual(completed?.[2], {
      previousTrackCount: 2,
      sourceEntryCount: 3,
      acceptedTrackCount: 2,
      playlistTrackCount: 2,
      tracksAdded: 1,
      tracksRemoved: 1,
      acceptedNotStoredCount: 0,
      sourceSkipped: { unavailable: 1 },
    });
  } finally {
    spotifyClient.listPlaylistTracks = originalListPlaylistTracks;
    downloadWorker.start = originalStart;
    downloadWorker.stop();
  }
});

test("Spotify sync identifies source tracks dropped before playlist storage", async () => {
  const originalStart = downloadWorker.start;
  const originalListPlaylistTracks = spotifyClient.listPlaylistTracks;
  const { addDiscoveryFeedback } = await import("../../backend/services/discovery/feedback.ts");
  const info = vi.spyOn(logger, "info").mockImplementation(() => {});
  downloadWorker.start = async () => {};
  try {
    addDiscoveryFeedback("7", { artistName: "Blocked Artist", action: "block_artist" });
    const playlist = flowPlaylistConfig.createStaticPlaylist({
      name: "Filtered Spotify Import",
      ownerUserId: 7,
      tracks: [],
      importSource: {
        provider: "spotify-playlist",
        externalId: "filtered-id",
        syncEnabled: true,
        syncIntervalHours: 24,
      },
    });
    spotifyClient.listPlaylistTracks = async () => [
      { item: { type: "track", name: "Excluded", artists: [{ name: "Blocked Artist" }] } },
      { item: { type: "track", name: "Included", artists: [{ name: "Allowed Artist" }] } },
    ];

    const result = await syncStaticPlaylistImport({
      playlistId: playlist.id,
      user: { id: 7 },
      force: true,
    });

    assert.equal(result.trackCount, 2);
    const completed = info.mock.calls.find((call) => call[1] === "Playlist import sync completed");
    assert.partialDeepStrictEqual(completed?.[2], {
      sourceEntryCount: 2,
      acceptedTrackCount: 2,
      acceptedNotStoredCount: 1,
      playlistTrackCount: 1,
    });
  } finally {
    spotifyClient.listPlaylistTracks = originalListPlaylistTracks;
    downloadWorker.start = originalStart;
    downloadWorker.stop();
  }
});

test("failed import sync logs the reason and preserves it on the playlist", async () => {
  const originalGetGeneratedPlaylistTracks = listenbrainzPlaylistClient.getGeneratedPlaylistTracks;
  const errors = vi.spyOn(logger, "error").mockImplementation(() => {});
  try {
    const playlist = flowPlaylistConfig.createStaticPlaylist({
      name: "Unavailable Mix",
      ownerUserId: 7,
      tracks: [{ artistName: "Old Artist", trackName: "Old Song" }],
      importSource: {
        provider: "listenbrainz-createdfor",
        externalId: "weekly-jams",
        syncEnabled: true,
        syncIntervalHours: 24,
      },
    });
    listenbrainzPlaylistClient.getGeneratedPlaylistTracks = async () => {
      throw new Error("ListenBrainz request timed out");
    };

    await assert.rejects(
      syncStaticPlaylistImport({ playlistId: playlist.id, user: { id: 7 }, force: true }),
      /ListenBrainz request timed out/,
    );

    const failed = errors.mock.calls.find((call) => call[1] === "Playlist import sync failed");
    assert.partialDeepStrictEqual(failed?.[2], {
      playlistId: playlist.id,
      reason: "ListenBrainz request timed out",
    });
    assert.equal(importSourceOf(playlist.id).lastSyncError, "ListenBrainz request timed out");
  } finally {
    listenbrainzPlaylistClient.getGeneratedPlaylistTracks = originalGetGeneratedPlaylistTracks;
  }
});

test("Last.fm station sync refreshes the saved station and username", async () => {
  const originalStart = downloadWorker.start;
  const originalGetStationTracks = lastfmStationClient.getStationTracks;
  downloadWorker.start = async () => {};
  try {
    const playlist = flowPlaylistConfig.createStaticPlaylist({
      name: "Last.fm Mix",
      ownerUserId: 7,
      tracks: [{ artistName: "Old Artist", trackName: "Old Song" }],
      importSource: {
        provider: "lastfm-station",
        externalId: "mix",
        externalUsername: "station-user",
        syncEnabled: true,
        syncIntervalHours: 24,
      },
    });
    const requests: { station: unknown; username: unknown }[] = [];
    lastfmStationClient.getStationTracks = async (station, username) => {
      requests.push({ station, username });
      return {
        tracks: [playlistTrack({ artistName: "New Artist", trackName: "New Song" })],
        stats: { incomplete: 0, duplicate: 0 },
        user: "station-user",
      };
    };

    await syncStaticPlaylistImport({
      playlistId: playlist.id,
      user: { id: 7 },
      force: true,
    });

    assert.deepEqual(requests, [{ station: "mix", username: "station-user" }]);
    assert.deepEqual(
      requireFixture(flowPlaylistConfig.getStaticPlaylist(playlist.id)).tracks.map(
        ({ artistName, trackName }) => ({
          artistName,
          trackName,
        }),
      ),
      [{ artistName: "New Artist", trackName: "New Song" }],
    );
    assert.equal(importSourceOf(playlist.id).externalUsername, "station-user");
  } finally {
    lastfmStationClient.getStationTracks = originalGetStationTracks;
    downloadWorker.start = originalStart;
    downloadWorker.stop();
  }
});

test("Spotify sync keeps a retention change made while Spotify is pending", async () => {
  const originalStart = downloadWorker.start;
  const originalListPlaylistTracks = spotifyClient.listPlaylistTracks;
  downloadWorker.start = async () => {};
  try {
    const track = {
      artistName: "A",
      trackName: "Removed",
      albumName: "Album",
    };
    const [linked] = linkTracks([track], "pending-retention");
    const playlist = flowPlaylistConfig.createStaticPlaylist({
      id: "pending-retention",
      name: "Pending Retention",
      ownerUserId: 7,
      tracks: [requireFixture(linked)],
      importSource: {
        provider: "spotify-playlist",
        externalId: "pending-id",
        syncEnabled: true,
        syncIntervalHours: 24,
      },
    });
    await fs.mkdir(downloadRoot, { recursive: true });
    const finalPath = path.join(downloadRoot, "pending-retention.flac");
    await fs.writeFile(finalPath, "audio");
    downloadTracker.setDone(requireFixture(linked).canonicalJobId, finalPath, track.albumName);

    let resolveSpotifyTracks!: (value: never[]) => void;
    spotifyClient.listPlaylistTracks = () =>
      new Promise<never[]>((resolve) => {
        resolveSpotifyTracks = resolve;
      });
    const syncPromise = syncStaticPlaylistImport({
      playlistId: playlist.id,
      user: { id: 7 },
      force: true,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    flowPlaylistConfig.updateStaticPlaylist(playlist.id, {
      importSource: {
        ...playlist.importSource,
        keepRemovedTracks: false,
      },
    });
    resolveSpotifyTracks([]);
    await syncPromise;

    const updated = flowPlaylistConfig.getStaticPlaylist(playlist.id);
    assert.ok(updated != null);
    assert.equal(updated.importSource?.keepRemovedTracks, false);
    assert.equal(updated.tracks.length, 0);
    await assert.rejects(fs.access(finalPath));
  } finally {
    spotifyClient.listPlaylistTracks = originalListPlaylistTracks;
    downloadWorker.start = originalStart;
    downloadWorker.stop();
  }
});

test("in-flight sync does not reattach or overwrite a playlist detached while fetching", async () => {
  const originalStart = downloadWorker.start;
  const originalListPlaylistTracks = spotifyClient.listPlaylistTracks;
  downloadWorker.start = async () => {};
  try {
    const createPendingSynced = (id: string) =>
      flowPlaylistConfig.createStaticPlaylist({
        id,
        name: `Detaching ${id}`,
        ownerUserId: 7,
        tracks: linkTracks([{ artistName: "A", trackName: "Original", albumName: "Album" }], id),
        importSource: {
          provider: "spotify-playlist",
          externalId: `ext-${id}`,
          syncEnabled: true,
          syncIntervalHours: 24,
        },
      });

    const failing = createPendingSynced("detach-during-error");
    const errorFetch =
      Promise.withResolvers<Awaited<ReturnType<typeof spotifyClient.listPlaylistTracks>>>();
    spotifyClient.listPlaylistTracks = () => errorFetch.promise;
    const failedSync = syncStaticPlaylistImport({
      playlistId: failing.id,
      user: { id: 7 },
      force: true,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await updateStaticPlaylist({
      playlistId: failing.id,
      hasImportSourceUpdate: true,
      importSource: null,
    });
    errorFetch.reject(new Error("Spotify timed out"));
    await assert.rejects(failedSync, /Spotify timed out/);
    assert.equal(flowPlaylistConfig.getStaticPlaylist(failing.id)?.importSource, null);

    const succeeding = createPendingSynced("detach-during-success");
    const successFetch =
      Promise.withResolvers<Awaited<ReturnType<typeof spotifyClient.listPlaylistTracks>>>();
    spotifyClient.listPlaylistTracks = () => successFetch.promise;
    const okSync = syncStaticPlaylistImport({
      playlistId: succeeding.id,
      user: { id: 7 },
      force: true,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await updateStaticPlaylist({
      playlistId: succeeding.id,
      hasImportSourceUpdate: true,
      importSource: null,
    });
    await appendTracks(succeeding.id, [{ artistName: "B", trackName: "Manual Pick" }]);
    successFetch.resolve([]);
    const outcome = await okSync;
    assert.equal(outcome.skipped, true);
    const detached = flowPlaylistConfig.getStaticPlaylist(succeeding.id);
    assert.equal(detached?.importSource, null);
    assert.deepEqual(
      detached?.tracks.map((track) => track.trackName),
      ["Original", "Manual Pick"],
    );
  } finally {
    spotifyClient.listPlaylistTracks = originalListPlaylistTracks;
    downloadWorker.start = originalStart;
    downloadWorker.stop();
  }
});

test("Spotify cleanup serializes retention updates with file removal", async () => {
  const originalStart = downloadWorker.start;
  const originalListPlaylistTracks = spotifyClient.listPlaylistTracks;
  const originalRm = fs.rm;
  let resolveRemovalStarted!: () => void;
  let releaseRemoval!: () => void;
  const removalStarted = new Promise<void>((resolve) => {
    resolveRemovalStarted = resolve;
  });
  const removalBlocked = new Promise<void>((resolve) => {
    releaseRemoval = resolve;
  });
  downloadWorker.start = async () => {};
  try {
    const track = {
      artistName: "A",
      trackName: "Cleanup",
      albumName: "Album",
    };
    const [linked] = linkTracks([track], "serialized-retention");
    const playlist = flowPlaylistConfig.createStaticPlaylist({
      id: "serialized-retention",
      name: "Serialized Retention",
      ownerUserId: 7,
      tracks: [requireFixture(linked)],
      importSource: {
        provider: "spotify-playlist",
        externalId: "serialized-id",
        syncEnabled: true,
        syncIntervalHours: 24,
        keepRemovedTracks: false,
      },
    });
    await fs.mkdir(downloadRoot, { recursive: true });
    const finalPath = path.join(downloadRoot, "serialized-retention.flac");
    await fs.writeFile(finalPath, "audio");
    downloadTracker.setDone(requireFixture(linked).canonicalJobId, finalPath, track.albumName);

    spotifyClient.listPlaylistTracks = async () => [];
    fs.rm = async (...args) => {
      resolveRemovalStarted();
      await removalBlocked;
      return originalRm(...args);
    };
    const syncPromise = syncStaticPlaylistImport({
      playlistId: playlist.id,
      user: { id: 7 },
      force: true,
    });
    await removalStarted;

    let retentionUpdated = false;
    const retentionPromise = updateStaticPlaylist({
      playlistId: playlist.id,
      hasImportSourceUpdate: true,
      importSource: {
        ...playlist.importSource,
        keepRemovedTracks: true,
      },
    }).then(() => {
      retentionUpdated = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(retentionUpdated, false);

    releaseRemoval();
    await syncPromise;
    await retentionPromise;
    assert.equal(importSourceOf(playlist.id).keepRemovedTracks, true);
    await assert.rejects(fs.access(finalPath));
  } finally {
    fs.rm = originalRm;
    spotifyClient.listPlaylistTracks = originalListPlaylistTracks;
    downloadWorker.start = originalStart;
    downloadWorker.stop();
  }
});

test("Spotify status asks the owner to reconnect only when synced imports lost their connection", async () => {
  const { spotifyConnectionStore } =
    await import("../../backend/services/spotify/spotifyConnectionStore.ts");
  const statusFor = async (userId: number) =>
    (await requestAs(userId, "/import/spotify/status")).body;
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Synced Spotify Mix",
    ownerUserId: 41,
    tracks: [],
    importSource: {
      provider: "spotify-playlist",
      externalId: "spotify-mix",
      syncEnabled: true,
      syncIntervalHours: 24,
    },
  });
  try {
    assert.equal((await statusFor(41)).reconnectRequired, true);
    assert.equal((await statusFor(42)).reconnectRequired, false);

    spotifyConnectionStore.saveConnection(41, { accessToken: "access", refreshToken: "refresh" });
    const reconnected = await statusFor(41);
    assert.deepEqual([reconnected.connected, reconnected.reconnectRequired], [true, false]);
  } finally {
    spotifyConnectionStore.clearConnection(41);
    flowPlaylistConfig.deleteStaticPlaylist(playlist.id);
  }
});
