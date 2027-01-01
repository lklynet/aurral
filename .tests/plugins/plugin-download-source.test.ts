import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseFile, updateFile } from "music-metadata/node";
import * as v from "valibot";
import { afterAll, afterEach, beforeEach, test, vi, type TestContext } from "vite-plus/test";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { VARIOUS_ARTISTS_MBID } from "../../lib/artistCredit.ts";
import { pipelinePayloadSchema } from "../../backend/services/pipelinePayloadSchema.ts";
import { writeFlacFixture } from "../helpers/flacFixture.ts";
import { brainzmashGroup, serveGroups } from "../helpers/releaseFixture.ts";
import { createTrackedJob, trackedJob } from "../download/fixtures.ts";
import { insertJob } from "../helpers/jobs.ts";

type Payload = Parameters<typeof processPluginPipelinePayload>[0];

const [
  state,
  { db },
  { dbOps },
  { downloadTracker },
  { processPluginPipelinePayload },
  { pluginsDir },
  { stopAllPlugins },
  { refreshInstalledPlugins, updatePlugin, listPlugins },
  { getEnabledDownloadSources, getSourceLabel, upgradeSourceIds },
  { cancelDownloadWorkForJobs },
  { logger },
  libraryStore,
  { clearScheduledLibraryScan, isLibraryScanActive, scheduleLibraryScan },
  manualSearch,
  { downloadPipelineQueue },
  { buildNextSourcePayload, processPipelinePayload },
  { processPlaylistOperation },
  { resolveDownloadRoot },
  { approveBlockedJob },
  { activePlugin, pluginInput },
  { readAurralIdentity },
] = await setupIsolatedBackend(
  "plugin-download-source",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/plugins/pluginDownloadSource.ts"),
  () => import("../../backend/services/plugins/pluginManifest.ts"),
  () => import("../../backend/services/plugins/pluginHost.ts"),
  () => import("../../backend/services/plugins/pluginService.ts"),
  () => import("../../backend/services/downloadSourceService.ts"),
  () => import("../../backend/services/downloadJobs/downloadCancellationService.ts"),
  () => import("../../backend/services/logger.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/libraryScanWorker.ts"),
  () => import("../../backend/services/manualMissingSearchService.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/services/downloadPipeline.ts"),
  () => import("../../backend/services/playlists/playlistOperations.ts"),
  () => import("../../backend/services/downloadPaths.ts"),
  () => import("../../backend/services/downloadJobs/blockedJobReview.ts"),
  () => import("../../backend/services/plugins/pluginStore.ts"),
  () => import("../../backend/services/downloadUtils.ts"),
);

const SOURCE = `let polls = 0;
const REVIEW = {
  reason: "Suspected upsampling",
  details: [{ label: "Sample rate", value: "96 kHz" }, { label: "Cutoff", value: "22.05 kHz" }],
};
export default { downloadSource: {
  search: ({ settings, track }) => [{ id: "t1", title: track.title, artist: track.artist, album: settings.otherAlbum || track.album, durationMs: 1000, format: "flac", source: "tape", data: { file: "t1.flac" } }],
  download: async ({ settings, result, directory }) => {
    const { copyFile } = await import("node:fs/promises");
    if (settings.escape) return { path: settings.fixture };
    if (settings.pending) return { pending: "client-7" };
    await copyFile(settings.fixture, directory + "/" + result.data.file);
    if (settings.review) return { path: result.data.file, review: REVIEW };
    return { path: result.data.file };
  },
  status: async ({ settings, id, directory, libraryFolder }) => {
    polls += 1;
    if (id !== "client-7" || !libraryFolder) throw new Error("wrong status input");
    if (settings.lost) throw new Error("the client lost it");
    if (polls < 2) return { done: false };
    const { copyFile } = await import("node:fs/promises");
    await copyFile(settings.fixture, directory + "/done.flac");
    return { done: true, path: "done.flac", ...(settings.review && { review: REVIEW }) };
  },
  discard: async ({ settings, id }) => {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(settings.fixture + ".discarded", id);
  },
} };`;

const ALBUM_SOURCE = `const kept = {};
export default { downloadSource: {
  searchAlbum: ({ album }) => ["a1", "a2"].map((id) => ({ id, title: album.title, artist: album.artist })),
  downloadAlbum: ({ result }) => ({ pending: result.id }),
  listFiles: () => [
    { path: "Lowlands/01 Tide.flac", size: 30000000 },
    { path: "Lowlands/02 Night Drive.flac", size: 30000000 },
  ],
  keepFiles: ({ id, paths }) => { kept[id] = paths; },
  status: async ({ settings, id, directory }) => {
    if (id === "a1") throw new Error("the client lost it");
    const { copyFile, mkdir } = await import("node:fs/promises");
    await mkdir(directory + "/Lowlands", { recursive: true });
    for (const path of kept[id]) await copyFile(settings.fixture, directory + "/" + path);
    return { done: true };
  },
  discard: () => {},
} };`;

const IN_PLACE_SOURCE = `export default { downloadSource: {
  search: ({ track }) => [{ id: "t1", title: track.title, artist: track.artist, album: track.album, durationMs: 1000, format: "flac" }],
  download: () => ({ pending: "t1" }),
  searchAlbum: ({ album }) => [{ id: "a1", title: album.title, artist: album.artist }],
  downloadAlbum: () => ({ pending: "a1" }),
  status: ({ settings }) => ({ done: true, filed: Number(settings.filed) }),
  discard: () => {},
} };`;

const LINK_SOURCE = `export default { downloadSource: {
  search: ({ track, input }) => [{ id: "t1", title: input ?? "No link", artist: track.artist }],
  download: () => ({ path: "t1.flac" }),
} };`;

let fixtureDir = "";

async function installSource(
  settings: Record<string, unknown>,
  downloadSource: Record<string, unknown> = {},
  code = SOURCE,
) {
  const folder = path.join(pluginsDir(), "tapes");
  await mkdir(folder, { recursive: true });
  await writeFile(
    path.join(folder, "manifest.json"),
    JSON.stringify({
      id: "tapes",
      name: "Tapes",
      version: "1.0.0",
      api: 1,
      downloadSource,
      settings: [
        { key: "fixture", label: "Fixture", type: "text" },
        { key: "escape", label: "Escape", type: "boolean" },
        { key: "pending", label: "Pending", type: "boolean" },
        { key: "review", label: "Review", type: "boolean" },
        { key: "lost", label: "Lost", type: "boolean" },
        { key: "filed", label: "Filed", type: "text" },
        { key: "otherAlbum", label: "Other album", type: "text" },
      ],
    }),
  );
  await writeFile(path.join(folder, "index.js"), code);
  await refreshInstalledPlugins();
  updatePlugin("tapes", { enabled: true, priority: 5, settings });
}

async function runSteps(jobId: string, until: string, start: Partial<Payload> = {}) {
  const fail = async (_payload: Payload, _job: unknown, message: string) => {
    throw new Error(message);
  };
  let payload: Payload | null = { jobId, phase: "search", source: "plugin:tapes", ...start };
  const phases: string[] = [];
  while (payload && payload.phase !== until) {
    phases.push(payload.phase);
    const next: unknown = await processPluginPipelinePayload(payload, {
      failOrTryNextSource: fail,
    });
    payload = next && typeof next === "object" && "phase" in next ? (next as Payload) : null;
  }
  return { phases, payload };
}

const runToEnd = async (jobId: string) => (await runSteps(jobId, "done")).phases;

async function step(payload: Payload) {
  const next: unknown = await processPluginPipelinePayload(payload, {
    failOrTryNextSource: async (_payload, _job, message) => {
      throw new Error(message);
    },
  });
  return next && typeof next === "object" && "phase" in next ? (next as Payload) : null;
}

function indexAlbum(
  artistId: number,
  title: string,
  files: Record<string, string>,
  releaseGroupMbid: string | null = null,
) {
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: `${title}:${releaseGroupMbid ?? "untagged"}`,
    releaseGroupMbid,
    artistId,
    title,
  });
  Object.entries(files).forEach(([song, filePath], index) => {
    const track = libraryStore.upsertLibraryTrack({
      identityKey: `${title}:${song}`,
      title: song,
      artistName: "Glass Coast",
    });
    libraryStore.linkLibraryAlbumTrack({
      albumId: album.id,
      trackId: track.id,
      trackNumber: index + 1,
    });
    libraryStore.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "readonly",
      path: filePath,
    });
  });
}

beforeEach(async () => {
  resetDatabase(db);
  fixtureDir = await mkdtemp(path.join(tmpdir(), "aurral-plugin-source-"));
});

afterEach(async () => {
  stopAllPlugins();
  await rm(pluginsDir(), { recursive: true, force: true });
  await rm(fixtureDir, { recursive: true, force: true });
});

afterAll(async () => {
  await cleanupIsolatedState(state);
});

test("a plugin source joins the download sources by its priority and name, upgrades when it says so, and serves only album requests when it keeps them", async () => {
  await installSource({});
  const plugin = getEnabledDownloadSources().find((source) => source.id === "plugin:tapes");
  assert.equal(plugin?.priority, 5);
  assert.equal(getSourceLabel("plugin:tapes"), "Tapes");
  assert.ok(!upgradeSourceIds().includes("plugin:tapes"));

  await installSource({}, { upgrades: true });
  assert.ok(upgradeSourceIds().includes("plugin:tapes"));

  await installSource({}, { tracks: false, albums: true, keeps: true }, ALBUM_SOURCE);
  const request = (playlist: string) =>
    createTrackedJob(
      downloadTracker,
      { artistName: "Glass Coast", trackName: "Night Drive", albumName: "Lowlands" },
      playlist,
    );
  const track = request("flow-track");
  const album = request("album-request");
  downloadTracker.setRequestKind(album, "album");
  const manual = (jobId: string, mode: "missing" | "replacement") =>
    manualSearch
      .getManualDownloadSources(trackedJob(downloadTracker, jobId), mode)
      .some((source) => source.id === "plugin:tapes");
  const served = (jobId: string) => [
    buildNextSourcePayload({ jobId, phase: "search", allowedSources: ["plugin:tapes"] })?.source,
    manual(jobId, "missing"),
    manual(jobId, "replacement"),
  ];
  assert.deepEqual(served(track), [undefined, false, false]);
  assert.deepEqual(served(album), ["plugin:tapes", true, false]);
});

test("a plugin's album priority orders it for albums only, and the plugin never sees it", async (t) => {
  const settings = dbOps.getSettings();
  t.onTestFinished(() => dbOps.updateSettings(settings));
  dbOps.updateSettings({
    ...settings,
    integrations: { slskd: { enabled: true, url: "http://127.0.0.1:9", priority: 10 } },
  });
  await installSource({}, { albums: true });
  updatePlugin("tapes", { priority: 20, settings: { "aurral.albumPriority": 3 } });
  const order = (kind: "track" | "album") =>
    getEnabledDownloadSources(kind)
      .map((source) => source.id)
      .filter((id) => id !== "ytdlp");
  assert.deepEqual(order("track"), ["slskd", "plugin:tapes"]);
  assert.deepEqual(order("album"), ["plugin:tapes", "slskd"]);
  const plugin = activePlugin("tapes");
  assert.ok(plugin);
  assert.equal("aurral.albumPriority" in pluginInput(plugin).settings, false);

  updatePlugin("tapes", { settings: { "aurral.albumPriority": "" } });
  assert.deepEqual(order("album"), ["slskd", "plugin:tapes"]);
});

test("exclusive albums bypass higher priorities without changing track sources", async (t) => {
  const settings = dbOps.getSettings();
  t.onTestFinished(() => dbOps.updateSettings(settings));
  dbOps.updateSettings({
    ...settings,
    integrations: {
      metadata: settings.integrations.metadata,
      slskd: { enabled: true, url: "http://127.0.0.1:9", priority: 1 },
    },
  });
  await installSource({}, { tracks: false, albums: true, keeps: true }, IN_PLACE_SOURCE);
  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "Glass Coast", trackName: "Night Drive", albumName: "Lowlands" },
    "library",
    { requestKind: "album" },
  );
  const request = { jobId, phase: "search", albumGrab: true };
  assert.equal(buildNextSourcePayload(request)?.source, "slskd");
  const plugin = (await listPlugins()).plugins.find((entry) => entry.id === "tapes");
  assert.ok(
    plugin?.manifest?.settings.some(
      (setting) => setting.label === "Use Tapes exclusively for albums",
    ),
  );
  const manual = (id: string) =>
    manualSearch
      .getManualDownloadSources(trackedJob(downloadTracker, id), "missing")
      .map((source) => source.id);
  const track = createTrackedJob(
    downloadTracker,
    { artistName: "Glass Coast", trackName: "Tide" },
    "flow",
  );
  const trackSources = manual(track);
  assert.ok(trackSources.includes("slskd"));
  updatePlugin("tapes", { settings: { "aurral.exclusiveAlbums": true } });
  assert.equal(buildNextSourcePayload(request)?.source, "plugin:tapes");
  assert.deepEqual(manual(jobId), ["plugin:tapes"]);
  assert.deepEqual(manual(track), trackSources);
  assert.equal(buildNextSourcePayload({ ...request, jobId: track })?.source, "slskd");
  updatePlugin("tapes", { settings: { "aurral.exclusiveAlbums": false } });
  assert.equal(buildNextSourcePayload(request, "plugin:tapes")?.source, "slskd");
  // Each source gets its own two album downloads for a track.
  const spent = { ...request, source: "plugin:tapes" as const, albumDownloads: 2 };
  assert.partialDeepStrictEqual(buildNextSourcePayload(spent, "plugin:tapes"), {
    source: "slskd",
    albumDownloads: 0,
  });
});

const lowlandsTracks = ["Tide", "Night Drive"];

function serveLowlands(t: TestContext) {
  return serveGroups(t, [
    brainzmashGroup({
      id: "lowlands-group",
      title: "Lowlands",
      artist: "Glass Coast",
      releases: [
        {
          id: "lowlands-release",
          tracks: lowlandsTracks.map((title) => ({ title, durationMs: 1000 })),
        },
      ],
    }),
  ]);
}

async function queueExclusiveAlbum(t: TestContext) {
  await serveLowlands(t);
  const ids = lowlandsTracks.map((trackName, index) =>
    createTrackedJob(
      downloadTracker,
      {
        artistName: "Glass Coast",
        trackName,
        albumName: "Lowlands",
        trackNumber: index + 1,
        albumMbid: "lowlands-group",
        releaseMbid: "lowlands-release",
        requestGroupId: "lowlands",
      },
      "library",
      { requestKind: "album" },
    ),
  );
  const [jobId] = ids;
  assert.ok(jobId);
  const { readReleaseManifest } = await import("../../backend/services/releaseResolver.ts");
  const { manifest } = await readReleaseManifest("lowlands-group", "lowlands-release");
  assert.ok(downloadTracker.enqueueDownloadPipeline(jobId, { release: manifest }));
  const payload = v.parse(
    pipelinePayloadSchema,
    downloadPipelineQueue.list().find((row) => row.payload?.jobId === jobId)?.payload,
  );
  assert.deepEqual(payload.albumGroupJobIds, ids);
  return { payload, ids };
}

test("an exclusive album miss ends the whole request with the source error", async (t) => {
  await installSource(
    { "aurral.exclusiveAlbums": true },
    { tracks: false, albums: true, keeps: true },
    `export default { downloadSource: { searchAlbum: () => [] } };`,
  );
  const { payload, ids } = await queueExclusiveAlbum(t);
  assert.equal(await processPipelinePayload(payload), null);
  for (const id of ids) {
    const job = trackedJob(downloadTracker, id);
    assert.equal(job.status, "failed");
    assert.match(job.error ?? "", /Tapes: No matching album/);
  }
});

test("an incomplete exclusive album never queues its missing tracks separately", async (t) => {
  const { music, artistId, tide } = await filedFixtures(t);
  dbOps.setJSONSetting("readOnlyFolders", [music]);
  indexAlbum(artistId, "Lowlands", { Tide: tide }, "lowlands-group");
  await installSource(
    { filed: "1", "aurral.exclusiveAlbums": true },
    { tracks: false, albums: true, keeps: true },
    IN_PLACE_SOURCE,
  );
  const { payload, ids } = await queueExclusiveAlbum(t);
  let next: v.InferOutput<typeof pipelinePayloadSchema> | null = payload;
  while (next) {
    assert.ok(next.albumGrab);
    next = await processPipelinePayload(next);
  }
  assert.deepEqual(
    ids.map((id) => trackedJob(downloadTracker, id).status),
    ["done", "failed"],
  );
});

test("a plugin source's download is checked and filed in the Library", async () => {
  const fixture = await writeFlacFixture(
    path.join(fixtureDir, "source.flac"),
    { title: "Night Drive", artist: "Glass Coast", album: "Lowlands" },
    { seconds: 1 },
  );
  await installSource({ fixture });
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Glass Coast",
      trackName: "Night Drive",
      albumName: "Lowlands",
      durationMs: 1000,
    },
    "plugin-source",
  );

  assert.deepEqual(await runToEnd(jobId), ["search", "download", "finalize"]);
  const job = trackedJob(downloadTracker, jobId);
  assert.equal(job.status, "done");
  assert.equal(job.downloadSource, "plugin:tapes");
  await access(String(job.finalPath));
});

test("a plugin source is asked for a compilation track by its own artist, on a search, a manual Search, and a search for a replacement", async (t) => {
  await installSource({});
  const group = brainzmashGroup({
    id: "game-album",
    title: "Game Album",
    artist: "Various Artists",
    artistId: VARIOUS_ARTISTS_MBID,
    trackArtists: [{ id: "justice", name: "Justice" }],
    releases: [
      {
        id: "game-release",
        tracks: [{ title: "Starting from Zero", recordingId: "game-1", artistId: "justice" }],
      },
    ],
  });
  const [various, ...artists] = group.artists;
  assert.ok(various);
  await serveGroups(t, [
    { ...group, artists: [{ ...various, aliases: ["V.V.A.A."] }, ...artists] },
  ]);
  const request = (playlist: string, artistAliases: string[]) =>
    createTrackedJob(
      downloadTracker,
      {
        artistName: "Various Artists",
        artistMbid: VARIOUS_ARTISTS_MBID,
        trackName: "Starting from Zero",
        albumName: "Game Album",
        albumMbid: "game-album",
        trackMbid: "game-1",
        durationMs: 1000,
        artistAliases,
      },
      playlist,
    );
  const { payload } = await runSteps(request("requested", ["Justice"]), "download");
  assert.equal(payload?.candidates?.[0]?.raw.artist, "Justice");

  const stored = request("stored", ["V.V.A.A."]);
  downloadTracker.setFailed(stored, "No suitable search results");
  const { query, results } = await manualSearch.createManualMissingSearch({
    job: trackedJob(downloadTracker, stored),
    sourceId: "plugin:tapes",
    actorId: "user",
  });
  assert.deepEqual(
    [query, results[0]?.subtitle],
    ["Justice Starting from Zero Game Album", "Justice · Game Album"],
  );

  const wrong = request("library", ["V.V.A.A."]);
  downloadTracker.setDone(wrong, path.join(resolveDownloadRoot(), "Wrong Song.flac"));
  assert.partialDeepStrictEqual(
    await processPlaylistOperation({
      kind: "static-playlist-research-track",
      playlistId: "library",
      jobId: wrong,
    }),
    { success: true, replacementSearch: true },
  );
  const replacement = downloadTracker.getAll().find((job) => job.upgradeForJobId === wrong);
  assert.deepEqual(replacement?.artistAliases, ["Justice"]);
});

test("a plugin source can hand a download to its client and finish once status says done", async () => {
  const fixture = await writeFlacFixture(
    path.join(fixtureDir, "source.flac"),
    { title: "Night Drive", artist: "Glass Coast", album: "Lowlands" },
    { seconds: 1 },
  );
  await installSource({ fixture, pending: true });
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Glass Coast",
      trackName: "Night Drive",
      albumName: "Lowlands",
      durationMs: 1000,
    },
    "plugin-source",
  );

  assert.deepEqual(await runToEnd(jobId), ["search", "download", "poll", "poll", "finalize"]);
  const job = trackedJob(downloadTracker, jobId);
  assert.equal(job.status, "done");
  await access(String(job.finalPath));
});

test("a plugin source can send a track that passes every check to review, and approving it files it", async () => {
  const fixture = await writeFlacFixture(
    path.join(fixtureDir, "source.flac"),
    { title: "Night Drive", artist: "Glass Coast", album: "Lowlands" },
    { seconds: 1 },
  );
  for (const pending of [false, true]) {
    await installSource({ fixture, review: true, pending });
    const jobId = createTrackedJob(
      downloadTracker,
      {
        artistName: "Glass Coast",
        trackName: "Night Drive",
        albumName: "Lowlands",
        durationMs: 1000,
      },
      `plugin-review-${pending}`,
    );
    let next: Parameters<typeof processPipelinePayload>[0] | null = {
      jobId,
      phase: "search",
      source: "plugin:tapes",
    };
    while (next) next = await processPipelinePayload(next);
    const held = trackedJob(downloadTracker, jobId);
    assert.equal(held.status, "blocked");
    assert.equal(
      held.error,
      "Tapes: Suspected upsampling · Sample rate: 96 kHz, Cutoff: 22.05 kHz",
    );
    assert.equal((await approveBlockedJob(jobId)).status, 200);
    const approved = trackedJob(downloadTracker, jobId);
    assert.equal(approved.status, "done");
    await access(String(approved.finalPath));
    downloadTracker.removeJob(jobId);
  }
});

test("a track a plugin took from another album keeps the tags of the album it came from, also when approved from review", async () => {
  const fixture = await writeFlacFixture(
    path.join(fixtureDir, "source.flac"),
    { title: "Night Drive", artist: "Glass Coast", album: "Road Songs" },
    { seconds: 1 },
  );
  await updateFile(fixture, {
    albumArtist: "Various Artists",
    compilation: true,
    date: "2020",
    trackNumber: 8,
    trackTotal: 12,
  });
  const trackMbid = "5d7d5e5b-3e0a-4b83-9a43-6b2fa2a1d6a1";
  for (const review of [false, true]) {
    await installSource({ fixture, review, otherAlbum: "Road Songs" });
    const jobId = createTrackedJob(
      downloadTracker,
      {
        artistName: "Glass Coast",
        trackName: "Night Drive",
        albumName: "Lowlands",
        releaseYear: "2024",
        trackNumber: 3,
        durationMs: 1000,
        trackMbid,
      },
      `plugin-other-album-${review}`,
    );
    let next: Parameters<typeof processPipelinePayload>[0] | null = {
      jobId,
      phase: "search",
      source: "plugin:tapes",
    };
    while (next) next = await processPipelinePayload(next);
    if (review) assert.equal((await approveBlockedJob(jobId)).status, 200);
    const job = trackedJob(downloadTracker, jobId);
    assert.equal(job.status, "done", String(job.error));
    assert.equal(job.albumName, "Lowlands");
    const parsed = await parseFile(job.finalPath);
    assert.partialDeepStrictEqual(parsed.common, {
      album: "Road Songs",
      albumArtist: "Various Artists",
      compilation: true,
      trackNumber: 8,
      trackTotal: 12,
      year: 2020,
      mbRecordingId: trackMbid,
    });
    assert.equal(readAurralIdentity(parsed)?.trackMbid, trackMbid);
    downloadTracker.removeJob(jobId);
  }
});

test("a plugin source is told to discard a pending download that failed or was cancelled", async () => {
  const fixture = await writeFlacFixture(path.join(fixtureDir, "source.flac"), {}, { seconds: 1 });
  await installSource({ fixture, pending: true, lost: true });
  const track = () =>
    createTrackedJob(
      downloadTracker,
      { artistName: "Glass Coast", trackName: "Night Drive", durationMs: 1000 },
      "plugin-source",
    );
  const jobId = track();
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

  try {
    await assert.rejects(runToEnd(jobId), /download failed: the client lost it/);
    assert.deepEqual(
      warn.mock.calls
        .filter((call) => JSON.stringify(call).includes("the client lost it"))
        .map(([category, message]) => [category, message]),
      [["plugin:tapes", "Download failed"]],
    );
  } finally {
    warn.mockRestore();
  }
  assert.equal(await readFile(`${fixture}.discarded`, "utf8"), "client-7");

  await rm(`${fixture}.discarded`);
  const cancelled = track();
  const { payload } = await runSteps(cancelled, "poll");
  assert.ok(payload);
  insertJob(db, "download-pipeline", payload);
  await cancelDownloadWorkForJobs([trackedJob(downloadTracker, cancelled)]);
  assert.equal(await readFile(`${fixture}.discarded`, "utf8"), "client-7");
});

test("a plugin source can't hand over a file outside its folder", async () => {
  const fixture = await writeFlacFixture(path.join(fixtureDir, "outside.flac"), {}, { seconds: 1 });
  await installSource({ fixture, escape: true });
  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "Glass Coast", trackName: "Night Drive", durationMs: 1000 },
    "plugin-source",
  );

  await assert.rejects(
    runToEnd(jobId),
    /download failed: returned a file outside the folder Aurral gave it/,
  );
  await access(fixture);
});

test("an album-only plugin source fills a track request with the one file it kept from the album", async () => {
  const fixture = await writeFlacFixture(
    path.join(fixtureDir, "source.flac"),
    { title: "Night Drive", artist: "Glass Coast", album: "Lowlands" },
    { seconds: 1 },
  );
  await installSource({ fixture }, { tracks: false, albums: true, files: true }, ALBUM_SOURCE);
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Glass Coast",
      trackName: "Night Drive",
      albumName: "Lowlands",
      durationMs: 1000,
    },
    "plugin-source",
  );

  assert.deepEqual(await runToEnd(jobId), [
    "search",
    "download",
    "poll",
    "download",
    "poll",
    "finalize",
  ]);
  const job = trackedJob(downloadTracker, jobId);
  assert.equal(job.status, "done");
  assert.equal(job.remoteFilename, "02 Night Drive.flac");
  await access(String(job.finalPath));
});

test("manual Search lists a plugin's results, passes the text a plugin asks for, or lists an album-only plugin's albums, and a chosen album fills the track", async () => {
  const fixture = await writeFlacFixture(
    path.join(fixtureDir, "source.flac"),
    { title: "Night Drive", artist: "Glass Coast", album: "Lowlands" },
    { seconds: 1 },
  );
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Glass Coast",
      trackName: "Night Drive",
      albumName: "Lowlands",
      durationMs: 1000,
    },
    "plugin-source",
  );
  downloadTracker.setFailed(jobId, "Automatic search found nothing");
  const search = (input?: string) =>
    manualSearch.createManualMissingSearch({
      job: trackedJob(downloadTracker, jobId),
      sourceId: "plugin:tapes",
      actorId: "user",
      input,
    });
  const tapes = () =>
    manualSearch
      .getManualDownloadSources(trackedJob(downloadTracker, jobId), "missing")
      .find((source) => source.id === "plugin:tapes");

  await installSource({ fixture });
  assert.deepEqual(tapes(), {
    id: "plugin:tapes",
    label: "Tapes",
    source: "plugin:tapes",
    kind: "track",
    defaultQuery: "",
    supportsUrl: false,
    input: null,
  });
  assert.deepEqual(
    (await search()).results.map(({ title, subtitle, details }) => [title, subtitle, details]),
    [["Night Drive", "Glass Coast · Lowlands", ["FLAC", "0:01"]]],
  );

  await installSource({ fixture }, {}, LINK_SOURCE);
  assert.equal((await search("https://youtu.be/x")).results[0]?.title, "No link");

  const link = { label: "YouTube link", placeholder: "https://youtu.be/…" };
  await installSource({ fixture }, { input: link }, LINK_SOURCE);
  assert.deepEqual(tapes()?.input, link);
  assert.deepEqual(
    [await search("  https://youtu.be/x  "), await search("   "), await search()].map(
      ({ results }) => results[0]?.title,
    ),
    ["https://youtu.be/x", "No link", "No link"],
  );

  await installSource({ fixture }, { tracks: false, albums: true, files: true }, ALBUM_SOURCE);
  const { sessionId, results } = await search();
  assert.deepEqual(
    results.map(({ title, subtitle }) => [title, subtitle]),
    [
      ["Lowlands", "Glass Coast"],
      ["Lowlands", "Glass Coast"],
    ],
  );
  const selection = manualSearch.getManualMissingSelection({
    sessionId,
    resultId: String(results[1]?.id),
    jobId,
    actorId: "user",
  });
  assert.ok(await downloadTracker.enqueueManualSelection(jobId, selection));
  let payload: v.InferOutput<typeof pipelinePayloadSchema> | null = v.parse(
    pipelinePayloadSchema,
    downloadPipelineQueue.list().find((row) => row.payload?.jobId === jobId)?.payload,
  );
  while (payload) payload = await processPipelinePayload(payload);
  const job = trackedJob(downloadTracker, jobId);
  assert.equal(job.status, "done");
  assert.equal(job.remoteFilename, "02 Night Drive.flac");
});

async function filedFixtures(t: { onTestFinished: (fn: () => void) => void }) {
  const music = await realpath(fixtureDir);
  const folder = path.join(music, "Glass Coast");
  await mkdir(folder, { recursive: true });
  const write = (name: string, title: string, album: string, track: number) =>
    writeFlacFixture(
      path.join(folder, name),
      { title, artist: "Glass Coast", album, track },
      { seconds: 1 },
    );
  const harbor = await write("01 Harbor.flac", "Harbor", "Breakwater", 1);
  const tide = await write("01 Tide.flac", "Tide", "Lowlands", 1);
  const nightDrive = await write("02 Night Drive.flac", "Night Drive", "Lowlands", 2);
  assert.ok(harbor && tide && nightDrive);
  t.onTestFinished(() => {
    dbOps.setJSONSetting("readOnlyFolders", []);
    clearScheduledLibraryScan();
  });
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "glass-coast",
    name: "Glass Coast",
  });
  const request = (trackName: string, trackNumber: number, playlist: string) =>
    createTrackedJob(
      downloadTracker,
      {
        artistName: "Glass Coast",
        trackName,
        albumName: "Lowlands",
        albumMbid: "lowlands-group",
        releaseMbid: "lowlands-release",
        trackNumber,
        durationMs: 1000,
      },
      playlist,
    );
  return { music, artistId: artist.id, harbor, tide, nightDrive, request };
}

test("a source that files its own album downloads has them found in a read-only folder and used where they are", async (t) => {
  const { music, artistId, harbor, tide, nightDrive, request } = await filedFixtures(t);
  indexAlbum(artistId, "Breakwater", { Harbor: harbor });
  indexAlbum(artistId, "Lowlands", { "Night Drive": nightDrive }, "lowlands-group");
  indexAlbum(artistId, "Lowlands (Deluxe)", { Tide: tide });
  const before = await Promise.all([readFile(tide), readFile(nightDrive)]);
  await installSource({ filed: "2" }, { tracks: false, albums: true }, IN_PLACE_SOURCE);
  await serveLowlands(t);

  await assert.rejects(
    runToEnd(request("Night Drive", 2, "no-read-only-folders")),
    /download failed: finished, but Aurral didn't find the album in a read-only folder/,
  );

  dbOps.setJSONSetting("readOnlyFolders", [music]);
  const track = request("Night Drive", 2, "track-request");
  assert.deepEqual(await runToEnd(track), ["search", "download", "poll", "finalize"]);
  clearScheduledLibraryScan();
  const album = request("Tide", 1, "album-request");
  await runSteps(album, "done", {
    albumGrab: true,
    albumGroupJobIds: [album],
    releaseMbid: "lowlands-release",
  });
  for (const [jobId, filePath] of [
    [track, nightDrive],
    [album, tide],
  ] as const) {
    const job = trackedJob(downloadTracker, jobId);
    assert.equal(job.status, "done");
    assert.equal(job.finalPath, filePath);
    assert.equal(job.externalPath, filePath);
  }

  const upgrade = downloadTracker.addUpgradeJob(trackedJob(downloadTracker, track));
  assert.ok(upgrade);
  await assert.rejects(runToEnd(upgrade), /download failed: filed an upgrade itself/);

  await installSource({ filed: "2" }, { albums: true }, IN_PLACE_SOURCE);
  await assert.rejects(
    runToEnd(request("Night Drive", 2, "track-source")),
    /download failed: finished a download without its path/,
  );
  assert.deepEqual(await Promise.all([readFile(tide), readFile(nightDrive)]), before);
});

test("a filed album waits for the Library index, and scans the read-only folders once before giving up", async (t) => {
  const { music, artistId, tide, nightDrive, request } = await filedFixtures(t);
  dbOps.setJSONSetting("readOnlyFolders", [music]);
  await installSource({ filed: "2" }, { tracks: false, albums: true }, IN_PLACE_SOURCE);
  await serveLowlands(t);

  indexAlbum(artistId, "Lowlands", { Tide: tide });
  scheduleLibraryScan({ changedPaths: [music] });
  const waiting = request("Night Drive", 2, "waits");
  let payload = await step((await runSteps(waiting, "poll")).payload!);
  assert.equal(payload?.phase, "poll");
  payload = await step(payload);
  assert.equal(payload?.filedPolls, 0);
  assert.ok(isLibraryScanActive());
  indexAlbum(artistId, "Lowlands", { Tide: tide, "Night Drive": nightDrive });
  assert.equal((await step(payload))?.phase, "finalize");
  assert.ok(isLibraryScanActive());
  clearScheduledLibraryScan();

  const missing = request("Night Drive", 2, "missing");
  payload = (await runSteps(missing, "poll")).payload!;
  db.prepare("UPDATE library_media_files SET available = 0").run();
  while (payload && Number(payload.filedPolls ?? 0) < 8) payload = await step(payload);
  assert.equal(payload?.fallbackScanned, true);
  assert.ok(isLibraryScanActive());
  payload = await step(payload);
  assert.equal(payload?.filedPolls, 8);
  clearScheduledLibraryScan();
  while (payload && Number(payload.filedPolls ?? 0) < 16) payload = await step(payload);
  await assert.rejects(
    step(payload!),
    /download failed: finished, but Aurral didn't find the album in a read-only folder/,
  );
});

test("an album plugin result titled after the release group matches even when the selected pressing has a different title", async (t) => {
  await installSource(
    {},
    { tracks: false, albums: true },
    `export default { downloadSource: {
      searchAlbum: ({ album }) => [
        { id: "wrong", title: "Woman", artist: album.artist },
        { id: album.releaseGroupMbid, title: "✝", artist: album.artist },
      ],
      downloadAlbum: ({ result }) => ({ pending: result.id }),
      status: () => ({ done: false }),
      discard: () => {},
    } };`,
  );
  await serveGroups(t, [
    brainzmashGroup({
      id: "cross-group",
      title: "✝",
      artist: "Justice",
      releases: [
        {
          id: "cross-digital",
          title: "Justice",
          tracks: ["Genesis", "D.A.N.C.E"].map((title) => ({ title, durationMs: 1000 })),
        },
      ],
    }),
  ]);
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Justice",
      trackName: "Genesis",
      albumName: "✝",
      albumMbid: "cross-group",
      releaseMbid: "cross-digital",
      trackNumber: 1,
      durationMs: 1000,
    },
    "library",
  );
  const { payload } = await runSteps(jobId, "download", {
    albumGrab: true,
    albumGroupJobIds: [jobId],
    releaseMbid: "cross-digital",
  });
  assert.equal(payload?.phase, "download");
  assert.deepEqual(
    payload?.candidates?.map((candidate) => candidate.raw.id),
    ["cross-group"],
  );
});
