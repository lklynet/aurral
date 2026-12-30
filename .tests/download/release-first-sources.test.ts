import * as v from "valibot";
import {
  isStepFrom,
  localDownloadWorker,
  sourceless,
  usenetCandidate,
  ytdlpResult,
} from "./fixtures.ts";
import type { PipelinePayload } from "../../backend/services/downloadPipeline.ts";
import { pipelinePayloadSchema } from "../../backend/services/pipelinePayloadSchema.ts";
import type { StoredIntegrations } from "../../backend/db/helpers/settings.ts";
import type { TestContext } from "vite-plus/test";
import { createTrackedJob, trackedJob } from "./fixtures.ts";
import { test, beforeEach, afterEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";
import { brainzmashGroup, serveGroups } from "../helpers/releaseFixture.ts";
import { writeAudioFixture } from "../helpers/flacFixture.ts";
import { requireFixture } from "../playlists/fixtures.ts";

const [
  state,
  { db },
  { dbOps, userOps },
  { downloadTracker, NO_RELEASE_REASON, OFF_RELEASE_REASON },
  { getDownloadClient },
  {
    processPipelinePayload: processStep,
    buildNextSourcePayload,
    enqueuePendingJobsWithoutBatch,
    failPipelineJob,
  },
  { prowlarrClient },
  { downloadWorker: workerInstance, DownloadWorker },
  { downloadPipelineQueue },
  { clearReleaseManifests },
  { logger },
  { cancelDownloadWorkForJobs },
  { clearApiCaches },
  libraryStore,
  { beginDownloadAttempt, setActiveDownloadAttemptId },
  { processPlaylistOperation },
  { stopDownloadPipelineWorker },
  { denyBlockedJob },
  { retryTrackDownload },
  { playlistManager },
  { SourceBusyError },
] = await setupIsolatedBackend(
  "release-first-sources",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/download/downloadClientSettings.ts"),
  () => import("../../backend/services/downloadPipeline.ts"),
  () => import("../../backend/services/prowlarrClient.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/services/releaseResolver.ts"),
  () => import("../../backend/services/logger.ts"),
  () => import("../../backend/services/downloadJobs/downloadCancellationService.ts"),
  () => import("../../backend/services/apiClients/clearCache.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/downloadJobs/downloadCancellation.ts"),
  () => import("../../backend/services/playlists/playlistOperations.ts"),
  () => import("../../backend/services/downloadPipelineWorker.ts"),
  () => import("../../backend/services/downloadJobs/blockedJobReview.ts"),
  () => import("../../backend/services/albumJobs.ts"),
  () => import("../../backend/services/playlists/playlistManager.ts"),
  () => import("../../backend/services/download/downloadSource.ts"),
);
const downloadWorker = localDownloadWorker(workerInstance);

async function processPipelinePayload(
  payload: PipelinePayload | null,
): Promise<PipelinePayload | null> {
  assert.ok(payload, "Expected a pipeline step to continue");
  return processStep(payload);
}

function enqueuePipelineStep(
  payload: object | null,
  options: Parameters<typeof downloadPipelineQueue.enqueue>[1] = {},
) {
  assert.ok(payload, "Expected a pipeline step to enqueue");
  return downloadPipelineQueue.enqueue(JSON.parse(JSON.stringify(payload)), options);
}

function soulseekReleaseCandidates(payload: PipelinePayload | null) {
  assert.ok(isStepFrom(payload, "slskd"));
  assert.ok(payload.candidates);
  return payload.candidates;
}

function deemixCandidates(payload: PipelinePayload | null) {
  assert.ok(isStepFrom(payload, "deemix"));
  assert.ok(payload.candidates);
  return payload.candidates;
}

// Metadata's retries and rate limit run on fake time that moves to each
// next timer. The rate limit remembers that time between tests, so the
// clock never goes back.
let now = Date.now();
afterAll(() => cleanupIsolatedState(state));
afterEach(() => {
  now = Date.now();
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now });
  vi.setTimerTickMode("nextTimerAsync");
  resetDatabase(db);
  // A released track wakes the worker, and a queued step would start the
  // pipeline worker; these tests drive both themselves.
  vi.spyOn(downloadWorker, "start").mockImplementation(async () => {});
  vi.spyOn(downloadPipelineQueue, "start").mockImplementation(async () => undefined);
  vi.spyOn(downloadTracker, "enqueuePipeline").mockImplementation((payload) =>
    enqueuePipelineStep(JSON.parse(JSON.stringify(payload)), {}),
  );
});

const slskd = getDownloadClient("slskd");
const deemix = getDownloadClient("deemix");
const ytdlp = getDownloadClient("ytdlp");

const torrentIndexer = {
  id: 7,
  name: "Torrents",
  protocol: "torrent",
  musicSearch: false,
  enabledInProwlarr: true,
  enabled: true,
  supportsSearch: true,
  priority: 25,
  categories: [3000],
};

function useSources(integrations: StoredIntegrations) {
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: { metadata: settings.integrations?.metadata, ...integrations },
  });
}

function album(
  name: string,
  artist: string,
  releases: { id: string; tracks: (string | { title: string; durationMs: number })[] }[],
) {
  return brainzmashGroup({ id: `${name}-group`, title: `${name} Album`, artist, releases });
}

// Tracks of one Library request, each pinned to the release the Library asks for.
function libraryJobs(
  group: ReturnType<typeof brainzmashGroup>,
  titles: string[],
  {
    releaseMbid = requireFixture(group.releases[0]).id,
    requestGroupId = group.id,
    requestKind,
    ...extra
  }: Partial<Parameters<typeof downloadTracker.addJob>[0]> & {
    requestKind?: "track" | "album";
  } = {},
) {
  const release = requireFixture(
    group.releases.find((entry) => entry.id === releaseMbid) || group.releases[0],
  );
  return titles.map((trackName) =>
    createTrackedJob(
      downloadTracker,
      {
        artistName: requireFixture(group.artists[0]).name,
        albumName: group.title,
        albumMbid: group.id,
        releaseMbid,
        requestGroupId,
        trackName,
        trackNumber:
          release.tracks.find((track) => track.title === trackName)?.trackPosition || null,
        durationMs: 200000,
        ...extra,
      },
      "library",
      { requestKind },
    ),
  );
}

// An attempt holding these tracks, as the tracker holds them when it queues one.
function albumAttempt(ids: string[], extra: Partial<PipelinePayload> = {}): PipelinePayload {
  const downloadAttemptId = beginDownloadAttempt(requireFixture(ids[0]));
  for (const id of ids) {
    setActiveDownloadAttemptId(id, downloadAttemptId);
    downloadTracker.setAlbumGrabAttempted(id, true);
  }
  for (const id of ids.slice(1)) downloadTracker.setDownloading(id);
  return {
    phase: "search",
    downloadAttemptId,
    jobId: requireFixture(ids[0]),
    albumGrab: true,
    albumGroupJobIds: ids,
    releaseMbid: trackedJob(downloadTracker, ids[0]).releaseMbid,
    ...extra,
  };
}

function queued(jobId: string) {
  const payload = downloadPipelineQueue
    .list()
    .find((entry) => entry.payload?.jobId === jobId)?.payload;
  if (payload == null) return undefined;
  return v.parse(pipelinePayloadSchema, payload);
}
function requireQueued(jobId: string) {
  const payload = queued(jobId);
  assert.ok(payload, `Expected a queued pipeline step for ${jobId}`);
  return payload;
}
const queuedFor = (ids: string[]) =>
  downloadPipelineQueue
    .list()
    .filter(
      (entry) => typeof entry.payload?.jobId === "string" && ids.includes(entry.payload.jobId),
    );

// The step the worker queued for a track, taken off the queue as the
// pipeline worker takes it.
function claimQueued(jobId: string) {
  const row = downloadPipelineQueue.list().find((entry) => entry.payload?.jobId === jobId);
  assert.ok(row != null);
  const payload = queued(jobId);
  downloadPipelineQueue.cancel(row.id);
  assert.ok(payload);
  return payload;
}

function soulseekFolder(username: string, directory: string, files: [string, number?][]) {
  return {
    username,
    hasFreeUploadSlot: true,
    uploadSpeed: 500000,
    files: files.map(([name, length = 200]) => ({
      filename: `Music\\${directory}\\${name}.flac`,
      size: 30000000,
      length,
    })),
  };
}

function soulseekFolders(artist: string, albumName: string, titles: string[]) {
  return ["one", "two", "three"].map((username) =>
    soulseekFolder(
      username,
      `${artist}\\${albumName}`,
      titles.map((title, index) => [`0${index + 1} - ${title}`]),
    ),
  );
}

function mockSoulseekSearch(t: TestContext, responses: ReturnType<typeof soulseekFolder>[]) {
  let searches = 0;
  const created = vi.spyOn(slskd, "createSearch").mockImplementation(async (query, options) => {
    const id = `release-first-${++searches}`;
    options?.onSearchCreated?.(id);
    return { id, searchText: query };
  });
  vi.spyOn(slskd, "getSearch").mockImplementation(async () => ({
    state: "Completed, Succeeded",
    fileCount: responses.reduce((count, response) => count + response.files.length, 0),
    responses,
  }));
  vi.spyOn(slskd, "deleteSearch").mockImplementation(async () => true);
  vi.spyOn(slskd, "cleanupAfterRun").mockImplementation(async () => ({
    searchesRemoved: 0,
    transfersRemoved: 0,
    downloadsRemoved: false,
    cleanedSearchIds: [],
  }));
  return created;
}

test("every album source is searched by release in priority order before any track search, and yt-dlp only searches tracks", async (t) => {
  useSources({
    ytdlp: { enabled: true, priority: 1 },
    slskd: { enabled: true, url: "http://127.0.0.1:9", priority: 10 },
    prowlarr: { enabled: true, url: "http://127.0.0.1:9", apiKey: "disposable" },
    nzbget: { enabled: true, url: "http://127.0.0.1:9", priority: 20 },
    qbittorrent: { enabled: true, url: "http://127.0.0.1:9", priority: 30 },
  });
  vi.spyOn(ytdlp, "isConfigured").mockImplementation(() => true);
  const ytdlpSearch = vi.spyOn(ytdlp, "search").mockImplementation(async () => []);
  const group = album("priority", "Priority Band", [
    { id: "priority-release", tracks: ["First", "Second", "Third"] },
  ]);
  await serveGroups(t, [group]);
  // Every folder holds the whole release plus a bonus song, so none is the requested release.
  mockSoulseekSearch(
    t,
    soulseekFolders("Priority Band", "priority Album", ["First", "Second", "Third", "Bonus"]),
  );
  vi.spyOn(prowlarrClient, "getEnabledUsenetIndexers").mockImplementation(async () => []);
  vi.spyOn(prowlarrClient, "getEnabledTorrentIndexers").mockImplementation(async () => [
    torrentIndexer,
  ]);
  const usenetSearch = vi.spyOn(prowlarrClient, "search").mockImplementation(async () => []);
  const [jobId] = libraryJobs(group, ["Second"]);
  assert.ok(jobId !== undefined);

  let payload: PipelinePayload | null = albumAttempt([jobId]);
  const sources: (string | null | undefined)[] = [];
  for (let step = 0; step < 60 && payload?.albumGrab === true; step += 1) {
    payload = await processPipelinePayload(payload);
    if (payload?.albumGrab === true && sources.at(-1) !== payload.source)
      sources.push(payload.source);
  }

  assert.deepEqual(sources, ["slskd", "usenet", "qbittorrent"]);
  assert.ok(usenetSearch.mock.calls.length > 0);
  assert.ok(usenetSearch.mock.calls.every((call) => !String(call[0]).includes("Second")));
  assert.equal(ytdlpSearch.mock.calls.length, 0);
  assert.ok(payload != null);
  assert.equal(payload.albumGrab, false);
  assert.equal(buildNextSourcePayload(payload)?.source, "ytdlp");
  assert.notEqual(trackedJob(downloadTracker, jobId).status, "failed");
});

test("album requests and upgrades of several tracks of a release try sources in album priority order", () => {
  useSources({
    slskd: { enabled: true, url: "http://127.0.0.1:9", priority: 10, albumPriority: 30 },
    prowlarr: { enabled: true, url: "http://127.0.0.1:9", apiKey: "disposable" },
    nzbget: { enabled: true, url: "http://127.0.0.1:9", priority: 20, albumPriority: 5 },
  });
  const group = album("order", "Order Band", [
    { id: "order-release", tracks: ["First", "Second", "Third"] },
  ]);
  const [track, sibling] = libraryJobs(group, ["First", "Second"]);
  const [whole] = libraryJobs(group, ["Third"], { requestKind: "album" });
  assert.ok(track !== undefined && sibling !== undefined && whole !== undefined);
  const firstSource = (payload: Parameters<typeof buildNextSourcePayload>[0]) =>
    buildNextSourcePayload(payload)?.source;
  const upgrade = { phase: "search", jobId: track, albumGrab: true, upgrade: true };

  assert.equal(firstSource({ phase: "search", jobId: track }), "slskd");
  assert.equal(firstSource({ phase: "search", jobId: whole }), "usenet");
  assert.equal(firstSource({ phase: "search", jobId: whole, albumGrab: true }), "usenet");
  assert.equal(firstSource({ ...upgrade, albumGroupJobIds: [track, sibling] }), "usenet");
  assert.equal(firstSource({ ...upgrade, albumGroupJobIds: [track] }), "slskd");
});

async function videoJob(channel: string, song = false, known = true) {
  const { flowPlaylistConfig } =
    await import("../../backend/services/playlists/flowPlaylistConfig.ts");

  const owner = requireFixture(
    userOps.createUser("owner", "hash", "user", { accessPlaylists: true, addAlbum: true }),
  );
  useSources({ slskd: { enabled: true, url: "http://127.0.0.1:9" } });
  const video = {
    artistName: channel,
    trackName: "Nora Vale - Skyline (Elm Remix)",
    sourceVideoId: "video000001",
    sourceIsVideo: !song,
    durationMs: 200_000,
  };
  const existing = libraryStore.upsertLibraryTrack({
    identityKey: "name:nora-vale",
    artistName: "Nora Vale",
    title: "Another Song",
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: existing.id,
    source: known ? "readonly" : "aurral",
    path: path.join(state.baseDir, "other.flac"),
  });
  const result = await processPlaylistOperation({
    kind: "static-playlist-create",
    name: "Videos",
    ownerUserId: owner.id,
    tracks: [video],
  });
  assert.ok(result && typeof result === "object" && "playlist" in result);
  const jobId = requireFixture(result.playlist?.tracks[0]?.canonicalJobId);
  return { jobId, video, owner, flowPlaylistConfig };
}

for (const reason of ["song", "unknown", "shared", "blocked", "blocked ID", "manual"] as const) {
  test(`Soulseek keeps the source credit for a ${reason} request`, async (t) => {
    const { jobId, video, owner, flowPlaylistConfig } = await videoJob(
      "Channel " + reason,
      reason === "song",
      reason !== "unknown",
    );
    if (reason === "shared") {
      flowPlaylistConfig.createStaticPlaylist({
        name: "Other",
        ownerUserId: owner.id,
        tracks: [{ ...video, canonicalJobId: jobId, sourceVideoId: "video000002" }],
      });
    }
    const { addDiscoveryFeedback } = await import("../../backend/services/discovery/feedback.ts");
    if (reason === "blocked") {
      addDiscoveryFeedback(owner.id, { action: "block_artist", artistName: "Nora Vale" });
    }
    if (reason === "blocked ID") {
      const artistId = "22bb806d-784a-4a69-9083-42c5f8631b45";
      const other = libraryStore.upsertLibraryTrack({
        identityKey: "name:another",
        artistName: "Nora Vale",
        artistMbid: artistId,
        title: "Another",
      });
      libraryStore.upsertLibraryMediaFile({
        trackId: other.id,
        source: "aurral",
        path: path.join(state.baseDir, "another.flac"),
      });
      addDiscoveryFeedback(owner.id, { action: "block_artist", artistId });
    }
    const created = mockSoulseekSearch(t, []);
    await processPipelinePayload({
      source: "slskd",
      jobId,
      phase: "search",
      manualSelection: reason === "manual",
    });
    assert.ok(created.mock.calls[0]?.[0].includes(video.artistName));
  });
}

test("Soulseek searches a corroborated video credit and leaves the source job alone", async (t) => {
  const { jobId, video } = await videoJob("Radio Garden");
  const created = mockSoulseekSearch(
    t,
    soulseekFolders("Nora Vale", "Mixes", ["Skyline (Elm Remix)"]),
  );
  let payload: PipelinePayload | null = { source: "slskd", jobId, phase: "search" };
  while (payload?.phase === "search") payload = await processPipelinePayload(payload);
  const queries = created.mock.calls.map(([query]) => query);
  assert.match(requireFixture(queries[0]), /Nora Vale Skyline.*Elm Remix/i);
  assert.ok(queries.every((query) => !query.includes("Radio Garden")));
  assert.equal(payload?.phase, "download");
  const file = await writeAudioFixture(path.join(state.baseDir, "slskd", "Skyline.flac"), {
    seconds: 200,
    tags: { artist: "Nora Vale", title: "Skyline (Elm Remix)" },
  });
  vi.spyOn(slskd, "getDownloadDirectory").mockResolvedValue(path.dirname(file));
  assert.ok(isStepFrom(payload, "slskd"));
  await processPipelinePayload({
    ...payload,
    phase: "finalize",
    batch: { localFilename: file },
    candidate: { raw: { user: "peer", file: "Skyline.flac" } },
  });
  assert.equal(trackedJob(downloadTracker, jobId).status, "done");
  assert.partialDeepStrictEqual(trackedJob(downloadTracker, jobId), {
    artistName: video.artistName,
    trackName: video.trackName,
    sourceVideoId: video.sourceVideoId,
  });
});

test("an imported video is tried first, then every other source in its own order", () => {
  const sources = {
    slskd: { enabled: true, url: "http://127.0.0.1:9", priority: 1 },
    prowlarr: { enabled: true, url: "http://127.0.0.1:9", apiKey: "disposable" },
    nzbget: { enabled: true, url: "http://127.0.0.1:9", priority: 2 },
    ytdlp: { enabled: true, priority: 3 },
  };
  useSources(sources);
  const configured = vi.spyOn(ytdlp, "isConfigured").mockImplementation(() => true);
  const song = { artistName: "Video Band", trackName: "Video Song" };
  const order = (sourceVideoId?: string) => {
    const jobId = downloadTracker.addJob({ ...song, sourceVideoId }, sourceVideoId ?? "plain");
    assert.ok(jobId);
    const tried: (string | null | undefined)[] = [];
    let payload = buildNextSourcePayload({ phase: "search", jobId });
    while (payload?.source) {
      tried.push(payload.source);
      payload = buildNextSourcePayload(payload, payload.source);
    }
    return tried;
  };
  assert.deepEqual(order(), ["slskd", "usenet", "ytdlp"]);
  assert.deepEqual(order("aaaaaaaaaaa"), ["ytdlp", "slskd", "usenet"]);
  configured.mockImplementation(() => false);
  assert.deepEqual(order("bbbbbbbbbbb"), ["slskd", "usenet"]);
});

// yt-dlp ranked above Soulseek, with every search logged in order and
// whether a release attempt made it.
function useQuickSources() {
  useSources({
    ytdlp: { enabled: true, priority: 1 },
    slskd: { enabled: true, url: "http://127.0.0.1:9", priority: 10 },
  });
  vi.spyOn(ytdlp, "isConfigured").mockImplementation(() => true);
  const searches: string[] = [];
  const log = { albumStep: false };
  const ytdlpSearch = vi.spyOn(ytdlp, "search").mockImplementation(async () => {
    searches.push("yt-dlp");
    return [];
  });
  vi.spyOn(slskd, "createSearch").mockImplementation(async (query, options) => {
    searches.push(log.albumStep ? "soulseek album" : "soulseek track");
    const id = `quick-${searches.length}`;
    options?.onSearchCreated?.(id);
    return { id, searchText: query };
  });
  vi.spyOn(slskd, "getSearch").mockImplementation(async () => ({
    state: "Completed, Succeeded",
    fileCount: 0,
    responses: [],
  }));
  vi.spyOn(slskd, "deleteSearch").mockImplementation(async () => true);
  vi.spyOn(slskd, "cleanupAfterRun").mockImplementation(async () => ({
    searchesRemoved: 0,
    transfersRemoved: 0,
    downloadsRemoved: false,
    cleanedSearchIds: [],
  }));
  return Object.assign(log, {
    ytdlpSearch,
    searched: () => searches.filter((entry, index) => entry !== searches[index - 1]),
    clear: () => {
      searches.length = 0;
    },
  });
}

async function runToEnd(payload: PipelinePayload | null, sources: { albumStep?: boolean } = {}) {
  for (let step = 0; step < 60 && payload; step += 1) {
    sources.albumStep = payload.albumGrab === true;
    payload = await processPipelinePayload(payload);
  }
  return payload;
}

const storedRequest = (jobId: string) =>
  db
    .prepare<[string], { request_kind: string; quick_searched_sources: string; status: string }>(
      "SELECT request_kind, quick_searched_sources, status FROM download_jobs WHERE id = ?",
    )
    .get(jobId)!;

test("a track MusicBrainz titles [unknown] fails without a search", async (t) => {
  useQuickSources();
  const group = album("untitled", "Untitled Band", [
    { id: "untitled-release", tracks: ["Named", "[unknown]"] },
  ]);
  await serveGroups(t, [group]);

  const [track] = libraryJobs(group, ["[unknown]"]);
  assert.ok(track !== undefined);
  await downloadWorker.processJob(trackedJob(downloadTracker, track));

  assert.equal(queued(track), undefined);
  assert.deepEqual(
    [trackedJob(downloadTracker, track).status, trackedJob(downloadTracker, track).error],
    ["failed", "MusicBrainz doesn't have this track's title yet"],
  );
});

test("a track request searches yt-dlp ranked first before its release, and never again after; a whole-album request starts on its release", async (t) => {
  const sources = useQuickSources();
  const group = album("quick", "Quick Band", [
    { id: "quick-release", tracks: ["First", "Second", "Third"] },
  ]);
  await serveGroups(t, [group]);

  const [track] = libraryJobs(group, ["Second"]);
  assert.ok(track !== undefined);
  await downloadWorker.processJob(trackedJob(downloadTracker, track));
  const quick = queued(track);
  assert.ok(quick != null);
  assert.deepEqual([quick.albumGrab, quick.allowedSources], [undefined, ["ytdlp"]]);
  assert.deepEqual(storedRequest(track), {
    request_kind: "track",
    quick_searched_sources: "[]",
    status: "downloading",
  });
  await runToEnd(claimQueued(track), sources);
  assert.deepEqual(sources.searched(), ["yt-dlp", "soulseek album", "soulseek track"]);
  assert.deepEqual(storedRequest(track), {
    request_kind: "track",
    quick_searched_sources: '["ytdlp"]',
    status: "failed",
  });

  sources.clear();
  const wholeGroup = album("whole", "Whole Band", [
    { id: "whole-release", tracks: ["First", "Second", "Third"] },
  ]);
  await serveGroups(t, [group, wholeGroup]);
  const [whole] = libraryJobs(wholeGroup, ["Second"], { requestKind: "album" });
  assert.ok(whole !== undefined);
  await downloadWorker.processJob(trackedJob(downloadTracker, whole));
  assert.deepEqual(requireQueued(whole).albumGroupJobIds, [whole]);
  await runToEnd(claimQueued(whole), sources);
  assert.deepEqual(sources.searched(), ["soulseek album", "yt-dlp", "soulseek track"]);
  assert.deepEqual(storedRequest(whole), {
    request_kind: "album",
    quick_searched_sources: "[]",
    status: "failed",
  });
});

test("a track request YouTube limits goes on to its release and Soulseek, then waits for YouTube off the search slots", async (t) => {
  const sources = useQuickSources();
  const retryAt = Date.now() + 15 * 60 * 1000;
  sources.ytdlpSearch.mockImplementation(async () => {
    throw new SourceBusyError("YouTube is limiting downloads right now", retryAt);
  });
  const group = album("limited", "Limited Band", [
    { id: "limited-release", tracks: ["First", "Second", "Third"] },
  ]);
  await serveGroups(t, [group]);
  const [track] = libraryJobs(group, ["Second"]);
  assert.ok(track !== undefined);
  await downloadWorker.processJob(trackedJob(downloadTracker, track));

  let payload: PipelinePayload | null = claimQueued(track);
  for (let step = 0; step < 60 && payload?.phase !== "waiting"; step += 1) {
    sources.albumStep = payload?.albumGrab === true;
    payload = await processPipelinePayload(payload);
  }
  assert.ok(payload?.delaySeconds);
  assert.deepEqual([payload.source, payload.phase], ["ytdlp", "waiting"]);
  assert.deepEqual(sources.searched(), ["soulseek album", "soulseek track"]);
  assert.equal(storedRequest(track).quick_searched_sources, "[]");
  assert.equal(trackedJob(downloadTracker, track).status, "downloading");

  sources.ytdlpSearch.mockImplementation(async () => [
    ytdlpResult({
      id: "found",
      title: "Limited Band - Second",
      channel: "Limited Band - Topic",
      durationSec: 200,
    }),
  ]);
  const found = await processPipelinePayload(payload);
  assert.deepEqual([found?.phase, found?.delaySeconds], ["download", 0]);
});

test("a track request starts on its release as before when an album source ranks above yt-dlp", async (t) => {
  const sources = useQuickSources();
  useSources({
    ytdlp: { enabled: true, priority: 20 },
    slskd: { enabled: true, url: "http://127.0.0.1:9", priority: 10 },
  });
  const group = album("album-first", "First Band", [
    { id: "album-first-release", tracks: ["First", "Second"] },
  ]);
  await serveGroups(t, [group]);
  const [track] = libraryJobs(group, ["Second"]);
  assert.ok(track !== undefined);
  await downloadWorker.processJob(trackedJob(downloadTracker, track));
  await runToEnd(claimQueued(track), sources);
  assert.deepEqual(sources.searched(), ["soulseek album", "soulseek track", "yt-dlp"]);
  assert.equal(storedRequest(track).quick_searched_sources, "[]");
});

test("a track request asked for again after its search ended searches yt-dlp first again", async (t) => {
  const sources = useQuickSources();
  const group = album("again", "Again Band", [
    { id: "again-release", tracks: ["First", "Second", "Third"] },
  ]);
  await serveGroups(t, [group]);
  const [failed, imported] = libraryJobs(group, ["Second", "Third"], { requestGroupId: null });
  assert.ok(failed !== undefined && imported !== undefined);
  await downloadWorker.processJob(trackedJob(downloadTracker, failed));
  await runToEnd(claimQueued(failed), sources);
  assert.equal(trackedJob(downloadTracker, failed).status, "failed");

  sources.clear();
  await processPlaylistOperation({
    kind: "static-playlist-research-track",
    playlistId: "library",
    jobId: failed,
  });
  await downloadWorker.processJob(trackedJob(downloadTracker, failed));
  await runToEnd(claimQueued(failed), sources);
  assert.equal(sources.searched()[0], "yt-dlp");

  await downloadWorker.processJob(trackedJob(downloadTracker, imported));
  claimQueued(imported);
  downloadTracker.setDone(imported, path.join(state.baseDir, "Third.m4a"));
  downloadTracker.setPending(imported, "Track file is missing");
  await downloadWorker.processJob(trackedJob(downloadTracker, imported));
  assert.deepEqual(
    [requireQueued(imported).quickSearch, requireQueued(imported).allowedSources],
    [true, ["ytdlp"]],
  );
});

test("an album request whose tracks the Library or a read-only folder already has completes them without searching", async (t) => {
  useSources({ slskd: { enabled: true, url: "http://127.0.0.1:9" } });
  const group = album("owned", "Owned Band", [
    { id: "owned-release", tracks: ["First", "Second", "Third"] },
  ]);
  await serveGroups(t, [group]);
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: `mbid:${group.artistId}`,
    mbid: group.artistId,
    name: "Owned Band",
  });
  const libraryAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: `release-group:${group.id}`,
    releaseGroupMbid: group.id,
    artistId: artist.id,
    title: group.title,
  });
  const files = [
    [
      "First",
      "aurral",
      path.join(state.baseDir, "music", "Owned Band", "Owned", "1-01 first.flac"),
    ],
    ["Second", "readonly", path.join(state.baseDir, "readonly", "Owned Band", "02 Second.flac")],
  ] as const;
  dbOps.setJSONSetting("readOnlyFolders", [path.join(state.baseDir, "readonly")]);
  for (const [index, [title, source, filePath]] of files.entries()) {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, "audio");
    const track = libraryStore.upsertLibraryTrack({
      identityKey: `recording:owned-release-recording-${index + 1}`,
      mbid: `owned-release-recording-${index + 1}`,
      title,
      artistName: "Owned Band",
    });
    libraryStore.linkLibraryAlbumTrack({
      albumId: libraryAlbum.id,
      trackId: track.id,
      trackNumber: index + 1,
    });
    libraryStore.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: libraryAlbum.id,
      source,
      path: filePath,
    });
  }
  const scheduleScanLibrary = vi.spyOn(playlistManager, "scheduleScanLibrary");
  const [pending, failed] = libraryJobs(group, ["First", "Second"]);
  assert.ok(pending !== undefined && failed !== undefined);
  downloadTracker.setFailed(failed, "No results");
  await retryTrackDownload(failed);
  for (const id of [pending, failed])
    await downloadWorker.processJob(trackedJob(downloadTracker, id));

  assert.deepEqual(
    [pending, failed].map((id) => {
      const job = trackedJob(downloadTracker, id);
      return [job.status, job.finalPath, job.externalPath ?? null];
    }),
    [
      ["done", files[0][2], null],
      ["done", files[1][2], files[1][2]],
    ],
  );
  assert.deepEqual(queuedFor([pending, failed]), []);
  assert.equal(scheduleScanLibrary.mock.calls.length, 0);
});

test("a retried playlist track uses the Library's copy on another album, and an album request does not", async (t) => {
  useSources({ slskd: { enabled: true, url: "http://127.0.0.1:9" } });
  const group = album("millennium", "Kate Bush", [
    { id: "millennium-release", tracks: ["Running Up That Hill"] },
  ]);
  await serveGroups(t, [group]);
  const filePath = path.join(state.baseDir, "music", "Kate Bush", "Hounds", "01.flac");
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, "audio");
  const artist = libraryStore.upsertLibraryArtist({ identityKey: "name:kate", name: "Kate Bush" });
  const owned = libraryStore.upsertLibraryAlbum({
    identityKey: "name:kate:hounds",
    artistId: artist.id,
    title: "Hounds of Love",
  });
  const song = { artistName: "Kate Bush", trackName: "Running Up That Hill" };
  const libraryTrack = libraryStore.upsertLibraryTrack({
    identityKey: "name:kate:hounds:hill",
    title: song.trackName,
    artistName: song.artistName,
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: owned.id, trackId: libraryTrack.id });
  libraryStore.upsertLibraryMediaFile({
    trackId: libraryTrack.id,
    albumId: owned.id,
    source: "aurral",
    path: filePath,
  });
  const wanted = { ...song, albumName: "Music of the Millennium II" };
  const [requested] = libraryJobs(group, [song.trackName]);
  const older = downloadTracker.addJob(wanted, "library", { startedByPlaylist: "playlist" });
  const newer = downloadTracker.addJob(wanted, "library", {
    cause: { kind: "playlist", playlistId: "playlist" },
  });
  assert.ok(requested !== undefined && older !== null && newer !== null);

  for (const id of [requested, older, newer]) {
    downloadTracker.setFailed(id, "No results");
    await retryTrackDownload(id);
    await downloadWorker.processJob(trackedJob(downloadTracker, id));
    const job = trackedJob(downloadTracker, id);
    assert.equal(job.status === "done", id !== requested);
    assert.equal(job.finalPath ?? null, id === requested ? null : filePath);
  }
});

test("a metadata outage does not link a playlist track to another recording on another album", async (t) => {
  useQuickSources();
  const [wanted, owned] = [
    "11111111-1111-4111-8111-111111111111",
    "22222222-2222-4222-8222-222222222222",
  ];
  const group = album("forgotten", "Forgetful Band", [
    { id: "forgotten-release", tracks: ["Song"] },
  ]);
  await serveGroups(t, [group], { unavailable: () => true });
  clearApiCaches();
  clearReleaseManifests();
  const filePath = path.join(state.baseDir, "music", "Forgetful Band", "Hits", "01.flac");
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, "audio");
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "name:forgetful",
    name: "Forgetful Band",
  });
  const hits = libraryStore.upsertLibraryAlbum({
    identityKey: "name:forgetful:hits",
    artistId: artist.id,
    title: "Hits",
  });
  const libraryTrack = libraryStore.upsertLibraryTrack({
    identityKey: `recording:${owned}`,
    mbid: owned,
    title: "Song",
    artistName: "Forgetful Band",
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: hits.id, trackId: libraryTrack.id });
  libraryStore.upsertLibraryMediaFile({
    trackId: libraryTrack.id,
    albumId: hits.id,
    source: "aurral",
    path: filePath,
  });
  const [id] = libraryJobs(group, ["Song"], {
    requestGroupId: null,
    requestKind: "track",
    trackMbid: wanted,
  });
  assert.ok(id !== undefined);
  downloadTracker.setStartedByPlaylist(id, "outage");

  for (const attempt of ["first", "retried"]) {
    await downloadWorker.processJob(trackedJob(downloadTracker, id));
    const { status, trackMbid } = trackedJob(downloadTracker, id);
    assert.deepEqual([status === "done", trackMbid], [false, null], attempt);
    downloadTracker.setFailed(id, "No results");
    await retryTrackDownload(id);
  }
});

test("a quick search cut off by a restart searches yt-dlp again", async (t) => {
  useQuickSources();
  const group = album("restart", "Restart Band", [
    { id: "restart-release", tracks: ["First", "Second"] },
  ]);
  await serveGroups(t, [group]);
  const [track] = libraryJobs(group, ["Second"]);
  assert.ok(track !== undefined);
  await downloadWorker.processJob(trackedJob(downloadTracker, track));
  assert.equal(claimQueued(track).quickSearch, true);

  downloadTracker.resetDownloadingToPending();
  await downloadWorker.processJob(trackedJob(downloadTracker, track));
  assert.deepEqual(
    [
      requireQueued(track).quickSearch,
      requireQueued(track).albumGrab,
      requireQueued(track).allowedSources,
    ],
    [true, undefined, ["ytdlp"]],
  );
});

test("yt-dlp stays searched once for a track request after the user ranks it below Soulseek mid-search", async (t) => {
  const sources = useQuickSources();
  const group = album("reranked", "Reranked Band", [
    { id: "reranked-release", tracks: ["First", "Second"] },
  ]);
  await serveGroups(t, [group]);
  const [track] = libraryJobs(group, ["Second"]);
  assert.ok(track !== undefined);
  await downloadWorker.processJob(trackedJob(downloadTracker, track));
  const attempt = await processPipelinePayload(claimQueued(track));
  assert.ok(attempt != null);
  assert.equal(attempt.albumGrab, true);

  useSources({
    metadata: dbOps.getSettings().integrations.metadata,
    ytdlp: { enabled: true, priority: 20 },
    slskd: { enabled: true, url: "http://127.0.0.1:9", priority: 10 },
  });
  await runToEnd(attempt, sources);
  assert.deepEqual(sources.searched(), ["yt-dlp", "soulseek album", "soulseek track"]);
  assert.equal(trackedJob(downloadTracker, track).status, "failed");
});

test("while metadata cannot be read, a track request of a known album starts its quick search, and a track whose album is not known yet waits", async (t) => {
  useQuickSources();
  const group = album("unread", "Unread Band", [
    { id: "unread-release", tracks: ["First", "Second", "Third"] },
  ]);
  await serveGroups(t, [group], { unavailable: () => true, searchable: true });
  clearApiCaches();
  clearReleaseManifests();
  const [track] = libraryJobs(group, ["Second"], { trackMbid: "unread-release-recording-2" });
  assert.ok(track !== undefined);
  const named = createTrackedJob(
    downloadTracker,
    { artistName: "Unread Band", trackName: "Third", albumName: "unread Album" },
    "library",
  );
  for (const id of [track, named]) await downloadWorker.processJob(trackedJob(downloadTracker, id));
  assert.deepEqual([queued(track)?.quickSearch, queued(track)?.allowedSources], [true, ["ytdlp"]]);
  assert.equal(trackedJob(downloadTracker, track).status, "downloading");
  assert.equal(queued(named), undefined);
  assert.equal(trackedJob(downloadTracker, named).status, "pending");
});

// The quick search's step after yt-dlp downloaded a song of the given
// length for a 15-second track, as its download step records it.
async function quickSearchDownloaded(
  t: TestContext,
  name: string,
  artist: string,
  seconds: number,
  { unavailable }: NonNullable<Parameters<typeof serveGroups>[2]> = {},
) {
  const sources = useQuickSources();
  const group = album(name, artist, [
    { id: `${name}-release`, tracks: ["First", { title: "Second", durationMs: 15000 }, "Third"] },
  ]);
  await serveGroups(t, [group], { unavailable });
  const [track] = libraryJobs(group, ["Second"], { durationMs: 15000 });
  assert.ok(track !== undefined);
  await downloadWorker.processJob(trackedJob(downloadTracker, track));
  const staged = path.join(
    getDownloadClient("ytdlp").stagingRoot(),
    track,
    `${artist} - Second.mp3`,
  );
  await mkdir(path.dirname(staged), { recursive: true });
  const written = spawnSync("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "anullsrc",
    "-t",
    String(seconds),
    "-c:a",
    "libmp3lame",
    "-b:a",
    "128k",
    "-metadata",
    "title=Second",
    "-metadata",
    `artist=${artist}`,
    staged,
  ]);
  assert.equal(written.status, 0);
  downloadTracker.updateDownloadMetadata(track, {
    downloadSource: "ytdlp",
    downloadClient: "ytdlp",
    releaseGuid: `${name}-video`,
  });
  const step = {
    ...sourceless(claimQueued(track)),
    source: "ytdlp" as const,
    phase: "finalize",
    downloadedPath: staged,
    candidates: [
      {
        raw: ytdlpResult({ id: `${name}-video`, title: "Second" }),
        resolvedAlbumName: "Second (Single)",
      },
    ],
    candidateIndex: 0,
  };
  assert.equal(step.quickSearch, true);
  return { sources, track, step };
}

test("a song the quick search imports ends the job before any release search", async (t) => {
  const { sources, track, step } = await quickSearchDownloaded(t, "imported", "Import Band", 15);
  assert.equal(await runToEnd(step, sources), null);
  assert.deepEqual(sources.searched(), []);
  const job = downloadTracker.getJob(track);
  assert.ok(job != null);
  assert.deepEqual(
    [job.status, job.downloadSource, job.albumName],
    ["done", "ytdlp", "imported Album"],
  );
  assert.ok(job.finalPath);
  assert.match(path.basename(job.finalPath), /Second\.mp3$/);
  await access(job.finalPath);
});

test("a file the quick search holds waits with it while the release cannot be read, then goes to review when the release attempt verifies nothing", async (t) => {
  let down = false;
  const { sources, track, step } = await quickSearchDownloaded(t, "held-wait", "Wait Band", 1, {
    unavailable: () => down,
  });
  down = true;
  clearApiCaches();
  clearReleaseManifests();

  let waiting = await processPipelinePayload(step);
  assert.ok(waiting != null);
  waiting = await processPipelinePayload(waiting);
  assert.ok(waiting);
  assert.ok(waiting.delaySeconds != null);
  assert.deepEqual(
    [waiting.quickSearch, waiting.releaseWaits, waiting.delaySeconds > 0],
    [true, 2, true],
  );
  assert.equal(trackedJob(downloadTracker, track).status, "downloading");
  assert.ok(waiting.heldForReview != null);
  assert.ok(waiting.heldForReview.sourcePath);
  await access(waiting.heldForReview.sourcePath);

  down = false;
  clearApiCaches();
  sources.albumStep = true;
  const attempt = await processPipelinePayload(waiting);
  assert.ok(attempt != null);
  assert.deepEqual([attempt.albumGrab, attempt.albumGroupJobIds], [true, [track]]);
  await runToEnd(attempt, sources);
  assert.deepEqual(sources.searched(), ["soulseek album", "soulseek track"]);
  assert.equal(sources.ytdlpSearch.mock.calls.length, 0);
  const job = downloadTracker.getJob(track);
  assert.ok(job != null);
  assert.deepEqual([job.status, job.downloadSource], ["blocked", "ytdlp"]);
  assert.ok(job.error);
  assert.match(job.error, /shorter than the requested track/);
  assert.ok(waiting.heldForReview != null);
  assert.equal(job.stagingPath, waiting.heldForReview.sourcePath);
  assert.ok(job.stagingPath);
  assert.equal(path.basename(job.stagingPath), `${track}-held.mp3`);
  await access(job.stagingPath);
});

test("a track waiting for its release after its quick search does not hold back another track's quick search", async (t) => {
  for (const job of downloadTracker.getAll()) downloadTracker.removeJob(job.id);
  for (const entry of downloadPipelineQueue.list()) downloadPipelineQueue.cancel(entry.id);
  useQuickSources();
  const group = album("slot", "Slot Band", [{ id: "slot-release", tracks: ["First", "Second"] }]);
  let down = false;
  await serveGroups(t, [group], { unavailable: () => down });
  const [waitingId, nextId] = libraryJobs(group, ["First", "Second"], { requestGroupId: null });
  assert.ok(waitingId !== undefined && nextId !== undefined);
  await downloadWorker.processJob(trackedJob(downloadTracker, waitingId));
  down = true;
  clearApiCaches();
  clearReleaseManifests();
  const waiting = await processPipelinePayload(claimQueued(waitingId));
  assert.ok(waiting != null);
  assert.deepEqual([waiting.quickSearch, waiting.releaseWaits], [true, 1]);
  enqueuePipelineStep(waiting, {});

  const worker = new DownloadWorker(state.baseDir);
  await worker.updateWorkerSettings({ concurrency: 1 });
  const dispatched = vi.spyOn(worker, "processJob").mockImplementation(async () => {});
  vi.spyOn(worker, "scheduleReuseLinkRepair").mockImplementation(() => {});
  await worker.start();
  try {
    assert.deepEqual(
      dispatched.mock.calls.map((call) => call[0].id),
      [nextId],
    );
  } finally {
    worker.stop();
    await stopDownloadPipelineWorker();
  }
});

test("a track the worker picked up before a pause stays pending instead of starting", async (t) => {
  useQuickSources();
  const group = album("paused", "Paused Band", [{ id: "paused-release", tracks: ["First"] }]);
  await serveGroups(t, [group]);
  const [track] = libraryJobs(group, ["First"]);
  assert.ok(track !== undefined);
  const pause = (paused: boolean) =>
    dbOps.updateSettings({ playlistWorker: { ...dbOps.getSettings().playlistWorker, paused } });
  pause(true);
  try {
    await downloadWorker.processJob(trackedJob(downloadTracker, track));
    assert.equal(queued(track), undefined);
    assert.equal(trackedJob(downloadTracker, track).status, "pending");
  } finally {
    pause(false);
  }
});

test("a track request whose release cannot be read through every wait after its quick search searches for the track", async (t) => {
  const sources = useQuickSources();
  const group = album("long-unread", "Unread Band", [
    { id: "long-unread-release", tracks: ["First", "Second"] },
  ]);
  let down = false;
  await serveGroups(t, [group], { unavailable: () => down });
  const [track] = libraryJobs(group, ["Second"]);
  assert.ok(track !== undefined);
  await downloadWorker.processJob(trackedJob(downloadTracker, track));
  down = true;
  clearApiCaches();
  clearReleaseManifests();

  let payload: PipelinePayload | null = claimQueued(track);
  assert.ok(payload != null);
  let steps = 0;
  for (; payload?.quickSearch === true && steps < 100; steps += 1)
    payload = await processPipelinePayload(payload);
  assert.ok(steps > 2 && steps < 100, `${steps} steps`);
  assert.ok(payload != null);
  assert.deepEqual(
    [payload.albumGrab, payload.source, payload.triedSources],
    [undefined, "slskd", ["ytdlp"]],
  );
  assert.equal(trackedJob(downloadTracker, track).error, NO_RELEASE_REASON);
  await runToEnd(payload, sources);
  assert.deepEqual(sources.searched(), ["yt-dlp", "soulseek track"]);
});

const storedHold = (jobId: string) =>
  JSON.parse(
    db
      .prepare<[string], { held_for_review: string }>(
        "SELECT held_for_review FROM download_jobs WHERE id = ?",
      )
      .get(jobId)!.held_for_review,
  )?.sourcePath;

test("a file the quick search holds stays with its track when its release attempt fails, goes into the next attempt, and goes to review only after the track search finds nothing", async (t) => {
  const { sources, track, step } = await quickSearchDownloaded(
    t,
    "held-given-back",
    "Given Band",
    1,
  );
  const attempt = await processPipelinePayload(step);
  assert.ok(attempt != null);
  assert.deepEqual([attempt.albumGrab, attempt.albumGroupJobIds], [true, [track]]);
  assert.ok(attempt.heldForReview != null);
  const held = attempt.heldForReview.sourcePath;
  assert.ok(held != null);

  assert.equal(
    await failPipelineJob(
      { ...sourceless(attempt), source: "slskd" as const },
      "Request failed with status code 500",
    ),
    null,
  );
  const waiting = downloadTracker.getJob(track);
  assert.ok(waiting != null);
  assert.deepEqual([waiting.status, waiting.retryCycle], ["pending", true]);
  await access(held);
  assert.equal(storedHold(track), held);

  await downloadWorker.processJob(trackedJob(downloadTracker, track));
  const next = claimQueued(track);
  assert.ok(next != null);
  assert.deepEqual([next.albumGrab, next.heldForReview?.sourcePath], [true, held]);
  await runToEnd(next, sources);
  assert.deepEqual(sources.searched(), ["soulseek album", "soulseek track"]);
  const job = downloadTracker.getJob(track);
  assert.ok(job != null);
  assert.deepEqual(
    [job.status, job.stagingPath, job.downloadSource, storedHold(track)],
    ["blocked", held, "ytdlp", undefined],
  );
  assert.ok(job.error);
  assert.match(job.error, /shorter than the requested track/);
  await access(held);

  // A denial asks for the track again, release attempt included.
  assert.equal((await denyBlockedJob(track)).status, 200);
  sources.clear();
  await downloadWorker.processJob(trackedJob(downloadTracker, track));
  const again = await processPipelinePayload(claimQueued(track));
  assert.ok(again != null);
  assert.deepEqual(sources.searched(), ["yt-dlp"]);
  assert.deepEqual([again.albumGrab, again.albumGroupJobIds], [true, [track]]);
});

test("a file the quick search holds stays with its track when its release attempt is dropped because the release cannot be read", async (t) => {
  let down = false;
  const { sources, track, step } = await quickSearchDownloaded(
    t,
    "held-dropped",
    "Dropped Band",
    1,
    { unavailable: () => down },
  );
  const attempt = await processPipelinePayload(step);
  assert.ok(attempt != null);
  assert.equal(attempt.albumGrab, true);
  down = true;
  clearApiCaches();
  clearReleaseManifests();

  assert.equal(await processPipelinePayload(attempt), null);
  assert.equal(trackedJob(downloadTracker, track).status, "pending");
  assert.ok(attempt.heldForReview != null);
  assert.ok(attempt.heldForReview.sourcePath);
  await access(attempt.heldForReview.sourcePath);
  assert.ok(attempt.heldForReview != null);
  assert.equal(storedHold(track), attempt.heldForReview.sourcePath);
  assert.deepEqual(sources.searched(), []);
});

test("a file the quick search holds survives a restart while it waits for the release, and the track's next attempt carries it", async (t) => {
  let down = false;
  const { sources, track, step } = await quickSearchDownloaded(
    t,
    "held-restart",
    "Restart Band",
    1,
    { unavailable: () => down },
  );
  down = true;
  clearApiCaches();
  clearReleaseManifests();
  const waiting = await processPipelinePayload(step);
  assert.ok(waiting != null);
  assert.deepEqual([waiting.phase, waiting.releaseWaits], ["release", 1]);
  assert.ok(waiting.heldForReview != null);
  const held = waiting.heldForReview.sourcePath;
  assert.ok(held != null);

  assert.ok(downloadTracker.resetDownloadingToPending() >= 1);
  assert.equal(trackedJob(downloadTracker, track).status, "pending");
  down = false;
  clearApiCaches();
  clearReleaseManifests();
  await downloadWorker.processJob(trackedJob(downloadTracker, track));
  const next = claimQueued(track);
  assert.ok(next != null);
  assert.deepEqual([next.albumGrab, next.heldForReview?.sourcePath], [true, held]);
  assert.equal(await processPipelinePayload(waiting), null);
  await access(held);
  assert.equal(storedHold(track), held);

  await runToEnd(next, sources);
  const job = downloadTracker.getJob(track);
  assert.ok(job != null);
  assert.deepEqual([job.status, job.stagingPath], ["blocked", held]);
  await access(held);
});

test("one wanted track of an exact Soulseek release downloads only that track's file", async (t) => {
  useSources({ slskd: { enabled: true, url: "http://127.0.0.1:9" } });
  const group = album("single", "Single Band", [
    { id: "single-soulseek", tracks: ["First", "Second", "Third"] },
  ]);
  await serveGroups(t, [group]);
  mockSoulseekSearch(
    t,
    soulseekFolders("Single Band", "single Album", ["First", "Second", "Third"]),
  );
  const enqueue = vi
    .spyOn(slskd, "enqueueBatch")
    .mockImplementation(async ({ files, username }) => ({
      username,
      transferId: null,
      response: null,
      transfers: files.map((_, index) => ({ id: `transfer-${index}` })),
    }));
  const [jobId] = libraryJobs(group, ["Second"]);
  assert.ok(jobId !== undefined);

  let payload: PipelinePayload | null = albumAttempt([jobId], { source: "slskd" });
  while (payload?.phase === "search") payload = await processPipelinePayload(payload);

  assert.equal(payload?.phase, "download");
  assert.ok(soulseekReleaseCandidates(payload).length > 0);
  for (const candidate of soulseekReleaseCandidates(payload)) {
    assert.equal(candidate.releaseVerified, true);
    assert.ok(candidate.raw.files);
    assert.deepEqual(
      candidate.raw.files.map((file) => [file.jobId, file.file!.split("\\").at(-1)]),
      [[jobId, "02 - Second.flac"]],
    );
  }
  const polling = await processPipelinePayload(payload);
  assert.ok(polling != null);
  assert.ok(isStepFrom(polling, "slskd"));
  assert.equal(polling.phase, "poll");
  assert.deepEqual(polling.candidate, soulseekReleaseCandidates(payload)[0]);
  assert.equal(enqueue.mock.calls.length, 1);
  assert.deepEqual(
    enqueue.mock.calls[0]?.[0].files.map((file) => file.filename!.split("\\").at(-1)),
    ["02 - Second.flac"],
  );
});

// A deemix that saves each queued item as a file once Aurral queues it.
function mockDeemix(tracks: string[]) {
  vi.spyOn(deemix, "searchAlbums").mockImplementation(async () => [
    {
      id: "42",
      title: "deezer Album",
      artist: "Deezer Band",
      url: "https://www.deezer.com/album/42",
    },
  ]);
  vi.spyOn(deemix, "getAlbum").mockImplementation(async () => ({
    title: "deezer Album",
    artist: "Deezer Band",
    tracks: tracks.map((title, index) => ({
      id: `${index + 1}`,
      title,
      artist: "Deezer Band",
      durationSec: 200,
      trackNumber: index + 1,
      discNumber: 1,
      url: `https://www.deezer.com/track/${index + 1}`,
      readable: true,
      album: "deezer Album",
      albumId: "42",
      albumUrl: "https://www.deezer.com/album/42",
    })),
  }));
  const queue: Awaited<ReturnType<typeof deemix.getQueue>> = {};
  const save = async (uuid: string) => {
    const file = path.join(state.baseDir, "deemix-saved", `${uuid}.flac`);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "audio");
    queue[uuid] = { status: "completed", files: [{ path: file }] };
    return uuid;
  };
  vi.spyOn(deemix, "getQueue").mockImplementation(async () => queue);
  return {
    queue,
    track: vi
      .spyOn(deemix, "addToQueue")
      .mockImplementation(async (_url, id) => save(deemix.queueId("track", id))),
    album: vi
      .spyOn(deemix, "addAlbumToQueue")
      .mockImplementation(async (_url, id) => save(deemix.queueId("album", id))),
    removed: vi.spyOn(deemix, "removeFromQueue").mockImplementation(async (uuid) => {
      delete queue[String(uuid)];
      return true;
    }),
  };
}

test("an exact deemix release queues each wanted track by its own URL, and the album URL only when every track is wanted", async (t) => {
  useSources({ deemix: { enabled: true, url: "http://127.0.0.1:9", bitrate: 9 } });
  const titles = ["First", "Second", "Third"];
  const queued = mockDeemix(titles);
  const group = album("deezer", "Deezer Band", [{ id: "deemix-release", tracks: titles }]);
  await serveGroups(t, [group]);
  const ids = libraryJobs(group, ["First", "Third"]);

  const searched = await processPipelinePayload(albumAttempt(ids, { source: "deemix" }));
  assert.deepEqual(
    deemixCandidates(searched).map((candidate) => candidate.raw.id),
    ["42"],
  );
  const polling = await processPipelinePayload(searched);
  assert.ok(isStepFrom(polling, "deemix"));
  assert.equal(polling.phase, "poll");
  assert.deepEqual(
    queued.track.mock.calls.map((call) => call),
    [
      ["https://www.deezer.com/track/1", "1"],
      ["https://www.deezer.com/track/3", "3"],
    ],
  );
  assert.equal(queued.album.mock.calls.length, 0);

  resetDatabase(db);
  useSources({ deemix: { enabled: true, url: "http://127.0.0.1:9", bitrate: 9 } });
  const whole = libraryJobs(group, titles);
  await processPipelinePayload(
    await processPipelinePayload(albumAttempt(whole, { source: "deemix" })),
  );
  assert.deepEqual(
    queued.album.mock.calls.map((call) => call),
    [["https://www.deezer.com/album/42", "42"]],
  );
  assert.equal(queued.track.mock.calls.length, 2);
});

test("every deemix track an album attempt queued is removed on cancel", async (t) => {
  useSources({ deemix: { enabled: true, url: "http://127.0.0.1:9", bitrate: 9 } });
  const titles = ["First", "Second", "Third"];
  const { removed } = mockDeemix(titles);
  const group = album("deezer", "Deezer Band", [{ id: "deemix-cancelled", tracks: titles }]);
  await serveGroups(t, [group]);

  const cancelled = libraryJobs(group, ["First", "Third"]);
  enqueuePipelineStep(
    await processPipelinePayload(
      await processPipelinePayload(albumAttempt(cancelled, { source: "deemix" })),
    ),
    {},
  );
  await cancelDownloadWorkForJobs(cancelled.map((id) => trackedJob(downloadTracker, id)));
  assert.deepEqual(removed.mock.calls.map((call) => call[0]).sort(), ["track_1_9", "track_3_9"]);
});

test("a later deemix release queues only the tracks its attempt still wants, by their own URLs", async (t) => {
  useSources({ deemix: { enabled: true, url: "http://127.0.0.1:9", bitrate: 9 } });
  const titles = ["First", "Second", "Third"];
  const queued = mockDeemix(titles);
  vi.spyOn(deemix, "searchAlbums").mockImplementation(async () =>
    ["42", "43"].map((id) => ({
      id,
      title: "deezer Album",
      artist: "Deezer Band",
      url: `https://www.deezer.com/album/${id}`,
    })),
  );
  queued.album.mockImplementation(async (_url, id) => {
    const uuid = deemix.queueId("album", id);
    queued.queue[uuid] = { status: "failed", files: [] };
    return uuid;
  });
  const group = album("deezer", "Deezer Band", [{ id: "deemix-later", tracks: titles }]);
  await serveGroups(t, [group]);
  const ids = libraryJobs(group, titles);

  const searched = await processPipelinePayload(albumAttempt(ids, { source: "deemix" }));
  assert.deepEqual(
    deemixCandidates(searched).map((candidate) => candidate.raw.id),
    ["42", "43"],
  );
  const next = await processPipelinePayload(await processPipelinePayload(searched));
  assert.ok(next != null);
  assert.equal(next.phase, "download");
  downloadTracker.setDone(requireFixture(ids[2]), "/library/Deezer Band/03 Third.flac");
  await processPipelinePayload(next);
  assert.deepEqual(
    queued.album.mock.calls.map((call) => call),
    [["https://www.deezer.com/album/42", "42"]],
  );
  assert.deepEqual(
    queued.track.mock.calls.map((call) => call),
    [
      ["https://www.deezer.com/track/1", "1"],
      ["https://www.deezer.com/track/2", "2"],
    ],
  );
});

test("a finished album download waits while its release cannot be read, and goes on without the wait's delay once it can", async (t) => {
  useSources({ deemix: { enabled: true, url: "http://127.0.0.1:9", bitrate: 9 } });
  const titles = ["First", "Second", "Third"];
  const { removed } = mockDeemix(titles);
  const group = album("deezer", "Deezer Band", [{ id: "deemix-blink", tracks: titles }]);
  let down = false;
  await serveGroups(t, [group], { unavailable: () => down });
  const ids = libraryJobs(group, ["First", "Third"]);
  const finalizing = await processPipelinePayload(
    await processPipelinePayload(
      await processPipelinePayload(albumAttempt(ids, { source: "deemix" })),
    ),
  );
  assert.ok(finalizing != null);
  down = true;
  clearApiCaches();
  const waiting = await processPipelinePayload(finalizing);
  assert.ok(waiting != null);
  assert.ok(waiting.delaySeconds != null);
  assert.deepEqual(
    [waiting.phase, waiting.albumGrab, waiting.delaySeconds > 0],
    ["finalize", true, true],
  );
  assert.equal(trackedJob(downloadTracker, ids[1]).status, "downloading");

  down = false;
  clearApiCaches();
  const fallback = await processPipelinePayload(waiting);
  assert.ok(fallback != null);
  assert.deepEqual([fallback.albumGrab, fallback.delaySeconds || 0], [false, 0]);
  assert.deepEqual(removed.mock.calls.map((call) => call[0]).sort(), ["track_1_9", "track_3_9"]);
});

test("a finished album download takes the release a merge left in its place, and a later outage waits as long again before it goes on without one", async (t) => {
  useSources({ deemix: { enabled: true, url: "http://127.0.0.1:9", bitrate: 9 } });
  const titles = ["First", "Second", "Third"];
  const { removed } = mockDeemix(titles);
  const group = album("deezer", "Deezer Band", [{ id: "deemix-waits", tracks: titles }]);
  let unknown = false;
  await serveGroups(t, [group], { missing: () => unknown });
  const ids = libraryJobs(group, ["First", "Third"]);
  let step = await processPipelinePayload(
    await processPipelinePayload(
      await processPipelinePayload(albumAttempt(ids, { source: "deemix" })),
    ),
  );
  assert.ok(step != null);
  unknown = true;
  clearApiCaches();
  for (let index = 0; index < 25; index += 1) step = await processPipelinePayload(step);
  assert.ok(step);
  assert.deepEqual([step.phase, step.albumGrab], ["finalize", true]);

  unknown = false;
  requireFixture(group.releases[0]).id = "deemix-waits-merged";
  clearApiCaches();
  step = await processPipelinePayload(step);
  assert.ok(step != null);
  assert.deepEqual(
    [step.phase, step.releaseMbid, step.delaySeconds],
    ["finalize", "deemix-waits-merged", 0],
  );
  assert.deepEqual(
    ids.map((id) => trackedJob(downloadTracker, id).releaseMbid),
    ["deemix-waits-merged", "deemix-waits-merged"],
  );

  unknown = true;
  clearApiCaches();
  let waits = 0;
  for (; step?.albumGrab === true && waits < 100; waits += 1)
    step = await processPipelinePayload(step);
  assert.ok(step != null);
  assert.ok(waits > 30 && waits < 100, `${waits} steps`);
  assert.equal(step.albumGrab, false);
  assert.equal(trackedJob(downloadTracker, ids[1]).error, NO_RELEASE_REASON);
  assert.equal(removed.mock.calls.length, 2);
});

test("an album attempt whose release cannot be read when it searches gives every track back untried, and they wait to search by release until it can", async (t) => {
  for (const job of downloadTracker.getAll()) downloadTracker.removeJob(job.id);
  useSources({ slskd: { enabled: true, url: "http://127.0.0.1:9" } });
  const group = album("outage", "Outage Band", [
    { id: "outage-release", tracks: ["First", "Second", "Third"] },
  ]);
  let down = false;
  await serveGroups(t, [group], { unavailable: () => down });
  const created = mockSoulseekSearch(t, []);
  const ids = libraryJobs(group, ["First", "Second", "Third"]);
  await downloadWorker.processJob(trackedJob(downloadTracker, ids[0]));
  const attempt = claimQueued(requireFixture(ids[0]));
  assert.ok(attempt != null);
  assert.deepEqual(attempt.albumGroupJobIds, ids);

  down = true;
  clearApiCaches();
  assert.equal(await processPipelinePayload(attempt), null);
  assert.equal(created.mock.calls.length, 0);
  for (const id of ids) {
    assert.deepEqual(
      [trackedJob(downloadTracker, id).status, trackedJob(downloadTracker, id).albumGrabAttempted],
      ["pending", false],
    );
  }
  for (const id of ids) await downloadWorker.processJob(trackedJob(downloadTracker, id));
  assert.deepEqual(queuedFor(ids), []);
  for (const id of ids) {
    assert.deepEqual(
      [trackedJob(downloadTracker, id).status, trackedJob(downloadTracker, id).albumGrabAttempted],
      ["pending", false],
    );
    assert.notEqual(trackedJob(downloadTracker, id).error, NO_RELEASE_REASON);
  }
  assert.equal(downloadWorker._getNextReadyPendingJob(), null);
  vi.setSystemTime(Date.now() + 61 * 1000);
  assert.ok(ids.some((id) => id === downloadWorker._getNextReadyPendingJob()?.id));
  vi.setSystemTime(Date.now() - 61 * 1000);

  down = false;
  clearApiCaches();
  await downloadWorker.processJob(trackedJob(downloadTracker, ids[1]));
  assert.deepEqual(
    [
      requireQueued(requireFixture(ids[1])).albumGrab,
      requireQueued(requireFixture(ids[1])).albumGroupJobIds,
    ],
    [true, [ids[1], ids[0], ids[2]]],
  );
  assert.deepEqual(
    ids.map((id) => trackedJob(downloadTracker, id).error),
    [null, null, null],
  );
});

test("a track that waited for its release through every wait of an outage searches for the track", async (t) => {
  useSources({ slskd: { enabled: true, url: "http://127.0.0.1:9" } });
  const group = album("long-outage", "Outage Band", [
    { id: "long-outage-release", tracks: ["First", "Second"] },
  ]);
  let down = true;
  await serveGroups(t, [group], { unavailable: () => down });
  const [jobId] = libraryJobs(group, ["First"]);
  assert.ok(jobId !== undefined);
  let waits = 0;
  for (; waits < 100 && !queued(jobId); waits += 1)
    await downloadWorker.processJob(trackedJob(downloadTracker, jobId));
  assert.ok(waits > 2 && waits < 100, `${waits} steps`);
  assert.deepEqual(
    [requireQueued(jobId).albumGrab, trackedJob(downloadTracker, jobId).error],
    [undefined, NO_RELEASE_REASON],
  );

  claimQueued(jobId);
  downloadTracker.setPending(jobId);
  down = false;
  clearApiCaches();
  await downloadWorker.processJob(trackedJob(downloadTracker, jobId));
  assert.equal(requireQueued(jobId).albumGrab, true);
});

test("a track known by its album's name waits while metadata cannot be read, keeps the release it names, and searches by release once it can", async (t) => {
  useSources({ slskd: { enabled: true, url: "http://127.0.0.1:9" } });
  const group = album("named", "Named Band", [
    { id: "named-standard", tracks: ["Intro", "Song"] },
    { id: "named-pressing", tracks: ["Intro", "Song"] },
    { id: "named-deluxe", tracks: ["Intro", "Song", "Bonus"] },
  ]);
  let down = true;
  await serveGroups(t, [group], { unavailable: () => down, searchable: true });
  const named = createTrackedJob(
    downloadTracker,
    { artistName: "Named Band", trackName: "Song", albumName: "named Album" },
    "library",
  );
  const listened = createTrackedJob(
    downloadTracker,
    {
      artistName: "Named Band",
      trackName: "Song",
      albumName: "named Album",
      releaseMbid: "named-deluxe",
    },
    "library",
  );
  const row = (id: string) =>
    db
      .prepare<
        [string],
        { album_mbid: string | null; release_mbid: string | null; error: string | null }
      >("SELECT album_mbid, release_mbid, error FROM download_jobs WHERE id = ?")
      .get(id)!;

  for (const id of [named, listened])
    await downloadWorker.processJob(trackedJob(downloadTracker, id));
  assert.deepEqual(queuedFor([named, listened]), []);
  assert.deepEqual(
    [row(named), row(listened)].map(({ album_mbid, release_mbid }) => [album_mbid, release_mbid]),
    [
      [null, null],
      [null, "named-deluxe"],
    ],
  );
  assert.notEqual(row(named).error, NO_RELEASE_REASON);

  down = false;
  for (const id of [named, listened])
    await downloadWorker.processJob(trackedJob(downloadTracker, id));
  assert.deepEqual(
    [named, listened].map((id) => [requireQueued(id).albumGrab, row(id).album_mbid]),
    [
      [true, group.id],
      [true, group.id],
    ],
  );
  assert.equal(requireQueued(listened).releaseMbid, "named-deluxe");
});

test("an album attempt whose leading track stopped gives the rest back untried and removes the download its source started", async (t) => {
  useSources({
    nzbget: { enabled: true, url: "http://127.0.0.1:9" },
    prowlarr: { enabled: true, url: "http://127.0.0.1:9", apiKey: "key" },
  });
  const group = album("orphan", "Orphan Band", [
    { id: "orphan-release", tracks: ["First", "Second"] },
  ]);
  let down = false;
  await serveGroups(t, [group], { unavailable: () => down });
  const nzbget = getDownloadClient("nzbget");
  const removedQueue = vi.spyOn(nzbget, "deleteQueueItem").mockImplementation(async () => true);
  const removedHistory = vi.spyOn(nzbget, "deleteHistoryItem").mockImplementation(async () => true);
  const finalizing = async (ids: string[], nzbId: string) => {
    await downloadWorker.processJob(trackedJob(downloadTracker, ids[0]));
    const attempt = claimQueued(requireFixture(ids[0]));
    assert.ok(attempt != null);
    assert.deepEqual(attempt.albumGroupJobIds, ids);
    downloadTracker.setFailed(requireFixture(ids[0]), "Stopped");
    return {
      ...sourceless(attempt),
      phase: "finalize",
      source: "usenet" as const,
      pendingId: `nzbget:${nzbId}`,
    };
  };

  const stopped = libraryJobs(group, ["First", "Second"]);
  assert.equal(await processPipelinePayload(await finalizing(stopped, "nzb-stopped")), null);
  assert.deepEqual(
    [
      trackedJob(downloadTracker, stopped[1]).status,
      trackedJob(downloadTracker, stopped[1]).albumGrabAttempted,
    ],
    ["pending", false],
  );
  assert.deepEqual(
    [removedQueue, removedHistory].map((mock) => mock.mock.calls.map((call) => call[0])),
    [["nzb-stopped"], ["nzb-stopped"]],
  );

  resetDatabase(db);
  useSources({
    nzbget: { enabled: true, url: "http://127.0.0.1:9" },
    prowlarr: { enabled: true, url: "http://127.0.0.1:9", apiKey: "key" },
  });
  removedQueue.mockClear();
  const blinked = libraryJobs(group, ["First", "Second"], { requestGroupId: "blinked-request" });
  const payload = await finalizing(blinked, "nzb-blinked");
  down = true;
  clearApiCaches();
  assert.equal(await processPipelinePayload(payload), null);
  assert.equal(trackedJob(downloadTracker, blinked[1]).status, "pending");
  assert.deepEqual(
    removedQueue.mock.calls.map((call) => call[0]),
    ["nzb-blinked"],
  );
});

test("a Soulseek album attempt whose leading track stopped removes the transfers it queued", async (t) => {
  useSources({ slskd: { enabled: true, url: "http://127.0.0.1:9" } });
  const group = album("transfers", "Transfer Band", [
    { id: "transfers-release", tracks: ["First", "Second"] },
  ]);
  await serveGroups(t, [group]);
  const removed = vi.spyOn(slskd, "deleteTransfer").mockImplementation(async () => true);
  const ids = libraryJobs(group, ["First", "Second"]);
  assert.ok(ids.every((value) => value != null));
  downloadTracker.setDone(requireFixture(ids[0]), "/library/Transfer Band/01 First.flac");

  assert.equal(
    await processPipelinePayload(
      albumAttempt(ids, {
        phase: "poll",
        source: "slskd",
        candidate: { raw: { user: "peer", files: [] } },
        albumTransfers: [{ id: "first" }, { id: "second" }],
      }),
    ),
    null,
  );
  assert.deepEqual(
    removed.mock.calls.map((call) => call.slice(0, 2)),
    [
      ["peer", "first"],
      ["peer", "second"],
    ],
  );
  assert.equal(trackedJob(downloadTracker, ids[1]).status, "pending");
});

test("cancelling only the leading track of a queued album attempt gives the rest back untried to start their own", async (t) => {
  useSources({ slskd: { enabled: true, url: "http://127.0.0.1:9" } });
  const group = album("leader-cancel", "Cancel Band", [
    { id: "leader-cancel-release", tracks: ["First", "Second", "Third"] },
  ]);
  await serveGroups(t, [group]);
  const stopped = vi.spyOn(slskd, "deleteSearch").mockImplementation(async () => true);
  const ids = libraryJobs(group, ["First", "Second", "Third"]);
  assert.ok(ids.every((value) => value != null));
  await downloadWorker.processJob(trackedJob(downloadTracker, ids[0]));
  const attempt = queued(requireFixture(ids[0]));
  assert.ok(attempt != null);
  enqueuePipelineStep(
    { ...sourceless(claimQueued(requireFixture(ids[0]))), searchIds: ["album-search"] },
    {},
  );
  assert.deepEqual(attempt.albumGroupJobIds, ids);

  await cancelDownloadWorkForJobs([trackedJob(downloadTracker, ids[0])]);
  downloadTracker.removeJob(requireFixture(ids[0]));
  assert.deepEqual(queuedFor(ids), []);
  assert.deepEqual(
    stopped.mock.calls.map((call) => call[0]),
    ["album-search"],
  );
  for (const id of ids.slice(1)) {
    assert.deepEqual(
      [trackedJob(downloadTracker, id).status, trackedJob(downloadTracker, id).albumGrabAttempted],
      ["pending", false],
    );
  }
  await downloadWorker.processJob(trackedJob(downloadTracker, ids[1]));
  assert.deepEqual(
    [
      requireQueued(requireFixture(ids[1])).albumGrab,
      requireQueued(requireFixture(ids[1])).albumGroupJobIds,
    ],
    [true, [ids[1], ids[2]]],
  );
});

test("an album step that fails on every retry starts again after fresh work, and searches for each track after the third time", async (t) => {
  useSources({
    nzbget: { enabled: true, url: "http://127.0.0.1:9" },
    prowlarr: { enabled: true, url: "http://127.0.0.1:9", apiKey: "key" },
  });
  const group = album("retries", "Retry Band", [
    { id: "retries-release", tracks: ["First", "Second"] },
  ]);
  await serveGroups(t, [group]);
  const nzbget = getDownloadClient("nzbget");
  const removedQueue = vi.spyOn(nzbget, "deleteQueueItem").mockImplementation(async () => true);
  vi.spyOn(nzbget, "deleteHistoryItem").mockImplementation(async () => true);
  vi.spyOn(nzbget, "getHistoryItem").mockImplementation(async () => {
    throw new Error("connect ECONNREFUSED");
  });
  const ids = libraryJobs(group, ["First", "Second"]);
  assert.ok(ids.every((value) => value != null));
  const failAttempt = async (attempt: number) => {
    await downloadWorker.processJob(trackedJob(downloadTracker, ids[0]));
    const finalizing = {
      ...sourceless(claimQueued(requireFixture(ids[0]))),
      phase: "poll",
      source: "usenet" as const,
      pendingId: `nzbget:nzb-${attempt}`,
      unreadPolls: Number.MAX_SAFE_INTEGER,
      candidateIndex: 0,
      candidates: [usenetCandidate({ guid: `guid-${attempt}`, title: "retries Album" })],
    };
    assert.equal(finalizing.albumGrab, true);
    await assert.rejects(processPipelinePayload(finalizing), /ECONNREFUSED/);
    return failPipelineJob(finalizing, "connect ECONNREFUSED");
  };

  for (const attempt of [1, 2]) {
    assert.equal(await failAttempt(attempt), null);
    for (const id of ids) {
      const job = trackedJob(downloadTracker, id);
      assert.ok(job != null);
      assert.deepEqual(
        [
          job.status,
          job.albumGrabAttempted,
          (job.deniedRemoteSources || []).map((entry) => entry[1]),
        ],
        ["pending", false, []],
      );
    }
    const fresh = createTrackedJob(
      downloadTracker,
      { artistName: "Other Band", trackName: `Fresh Song ${attempt}` },
      "library",
    );
    assert.ok(fresh != null);
    const order = downloadTracker.peekPending(100).map((job) => job.id);
    assert.ok(
      order.indexOf(fresh) >= 0 && order.indexOf(fresh) < order.indexOf(requireFixture(ids[0])),
      "fresh work goes first",
    );
    assert.deepEqual(queuedFor(ids), []);
  }
  const trackSearch = await failAttempt(3);
  assert.ok(trackSearch != null);
  assert.deepEqual(
    removedQueue.mock.calls.map((call) => call[0]),
    ["nzb-1", "nzb-2", "nzb-3"],
  );
  assert.deepEqual(
    [trackSearch.jobId, trackSearch.albumGrab, trackSearch.phase],
    [ids[0], false, "search"],
  );
  assert.deepEqual(
    [
      trackedJob(downloadTracker, ids[1]).status,
      trackedJob(downloadTracker, ids[1]).albumGrabAttempted,
    ],
    ["pending", true],
  );
  assert.match(trackedJob(downloadTracker, ids[1]).error ?? "", /ECONNREFUSED/);
});

test("an album source whose step fails on every retry hands the attempt to the next album source", async (t) => {
  useSources({
    slskd: { enabled: true, url: "http://127.0.0.1:9" },
    nzbget: { enabled: true, url: "http://127.0.0.1:9" },
    prowlarr: { enabled: true, url: "http://127.0.0.1:9", apiKey: "key" },
  });
  const group = album("refused", "Refused Band", [
    { id: "refused-release", tracks: ["First", "Second"] },
  ]);
  await serveGroups(t, [group]);
  const stopped = vi.spyOn(slskd, "deleteSearch").mockImplementation(async () => true);
  vi.spyOn(slskd, "cleanupAfterRun").mockImplementation(async () => ({
    searchesRemoved: 0,
    transfersRemoved: 0,
    downloadsRemoved: false,
    cleanedSearchIds: [],
  }));
  const ids = libraryJobs(group, ["First", "Second"]);
  await downloadWorker.processJob(trackedJob(downloadTracker, ids[0]));
  const searching = {
    ...sourceless(claimQueued(requireFixture(ids[0]))),
    source: "slskd" as const,
    activeSearch: { id: "refused-search", query: "Refused Band", startedAt: 0 },
  };

  const next = await failPipelineJob(searching, "Request failed with status code 401");
  assert.ok(next != null);
  assert.deepEqual(
    [next.source, next.phase, next.albumGrab, next.albumGroupJobIds, next.downloadAttemptId],
    ["usenet", "search", true, ids, searching.downloadAttemptId],
  );
  assert.deepEqual(
    stopped.mock.calls.map((call) => call[0]),
    ["refused-search"],
  );
  assert.equal(trackedJob(downloadTracker, ids[1]).status, "downloading");
});

test("a track step that fails on every retry hands the track to the next source and removes its search", async () => {
  useSources({
    slskd: { enabled: true, url: "http://127.0.0.1:9", priority: 1 },
    nzbget: { enabled: true, url: "http://127.0.0.1:9", priority: 2 },
    prowlarr: { enabled: true, url: "http://127.0.0.1:9", apiKey: "key" },
  });
  const stopped = vi.spyOn(slskd, "deleteSearch").mockImplementation(async () => true);
  const id = createTrackedJob(
    downloadTracker,
    { artistName: "Lone Band", trackName: "Lone Song", durationMs: 200000 },
    "library",
  );
  await downloadWorker.processJob(trackedJob(downloadTracker, id));
  const queuedStep = sourceless(claimQueued(id));

  for (const failed of [
    queuedStep,
    {
      ...queuedStep,
      source: "slskd" as const,
      activeSearch: { id: "lone-search", query: "Lone Band", startedAt: 0 },
    },
  ]) {
    const next = await failPipelineJob(failed, "Request failed with status code 401");
    assert.deepEqual(
      [next?.source, next?.phase, next?.albumGrab === true],
      ["usenet", "search", false],
    );
    assert.equal(trackedJob(downloadTracker, id).status, "pending");
  }
  assert.deepEqual(
    stopped.mock.calls.map((call) => call[0]),
    ["lone-search"],
  );
});

test("a track whose file reaches the Library while it searches uses that file instead of failing", async () => {
  useSources({
    slskd: { enabled: true, url: "http://127.0.0.1:9", priority: 1 },
    ytdlp: { enabled: false },
  });
  vi.spyOn(slskd, "deleteSearch").mockImplementation(async () => true);
  const track = { artistName: "Tide Band", trackName: "Tide Song", durationMs: 200000 };
  const id = createTrackedJob(downloadTracker, track, "library");
  await downloadWorker.processJob(trackedJob(downloadTracker, id));
  const searching = {
    ...sourceless(claimQueued(id)),
    source: "slskd" as const,
    activeSearch: { id: "tide-search", query: "Tide Band", startedAt: 0 },
  };
  const filePath = path.join(state.baseDir, "music", "Tide Band", "Tide Album", "tide song.flac");
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, "audio");
  const artist = libraryStore.upsertLibraryArtist({ identityKey: "name:tide", name: "Tide Band" });
  const libraryAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: "name:tide:album",
    artistId: artist.id,
    title: "Tide Album",
  });
  const libraryTrack = libraryStore.upsertLibraryTrack({
    identityKey: "name:tide:song",
    title: "Tide Song",
    artistName: "Tide Band",
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: libraryAlbum.id, trackId: libraryTrack.id });
  libraryStore.upsertLibraryMediaFile({
    trackId: libraryTrack.id,
    albumId: libraryAlbum.id,
    source: "aurral",
    path: filePath,
  });

  assert.equal(await failPipelineJob(searching, "No suitable slskd search results"), null);
  const job = trackedJob(downloadTracker, id);
  assert.deepEqual([job.status, job.finalPath], ["done", filePath]);
  const { getAurralHistoryRequests } =
    await import("../../backend/services/aurralHistoryRequests.ts");
  const entry = (await getAurralHistoryRequests()).find((item) => item.jobId === id);
  assert.deepEqual([entry?.status, entry?.statusLabel], ["completed", "Reused"]);
});

test("an album attempt whose first source is down searches the next source once, then searches for the track on every other source before the one that failed", async (t) => {
  useSources({
    slskd: { enabled: true, url: "http://127.0.0.1:9", priority: 1 },
    nzbget: { enabled: true, url: "http://127.0.0.1:9", priority: 2 },
    ytdlp: { enabled: true, priority: 3 },
    prowlarr: { enabled: true, url: "http://127.0.0.1:9", apiKey: "key" },
  });
  const group = album("down", "Down Band", [{ id: "down-release", tracks: ["First", "Second"] }]);
  await serveGroups(t, [group]);
  const searches: string[] = [];
  vi.spyOn(slskd, "createSearch").mockImplementation(async () => {
    searches.push("soulseek");
    throw Object.assign(new Error("Request failed with status code 401"), {
      response: { status: 401 },
    });
  });
  vi.spyOn(slskd, "deleteSearch").mockImplementation(async () => true);
  vi.spyOn(prowlarrClient, "getEnabledUsenetIndexers").mockImplementation(async () => [
    {
      id: 1,
      name: "indexer",
      musicSearch: true,
      protocol: "usenet",
      enabledInProwlarr: true,
      enabled: true,
      supportsSearch: true,
      priority: 1,
      categories: [3000],
    },
  ]);
  vi.spyOn(prowlarrClient, "search").mockImplementation(async (query) => {
    searches.push(String(query).includes("Second") ? "usenet track" : "usenet album");
    return [];
  });
  vi.spyOn(ytdlp, "isConfigured").mockImplementation(() => true);
  vi.spyOn(ytdlp, "search").mockImplementation(async () => {
    searches.push("yt-dlp");
    return [];
  });
  const [id] = libraryJobs(group, ["Second"]);
  assert.ok(id !== undefined);
  await downloadWorker.processJob(trackedJob(downloadTracker, id));

  let payload: PipelinePayload | null = claimQueued(id);
  assert.ok(payload != null);
  for (let step = 0; step < 20 && payload; step += 1) {
    payload = await processPipelinePayload(payload).catch((error) =>
      failPipelineJob(payload!, error.message),
    );
  }
  assert.deepEqual(
    searches.filter((entry, index) => entry === "soulseek" || entry !== searches[index - 1]),
    ["soulseek", "usenet album", "usenet track", "yt-dlp", "soulseek"],
  );
  const job = trackedJob(downloadTracker, id);
  assert.ok(job != null);
  assert.equal(job.status, "failed");
  assert.ok(job.error);
  assert.match(job.error, /401/);
});

const GROUP = "b2b2b2b2-0000-4000-8000-000000000002";
const resolvedGroup = brainzmashGroup({
  id: GROUP,
  title: "Resolved Album",
  artist: "Resolved Band",
  releases: [{ id: "resolved-release", tracks: ["First", "Second", "Third"] }],
});

function resolvedJobs(titles: string[], requestGroupId: string = GROUP) {
  return titles.map((trackName, index) =>
    createTrackedJob(
      downloadTracker,
      {
        artistName: "Resolved Band",
        albumName: "Resolved Album",
        albumMbid: GROUP,
        requestGroupId,
        trackName,
        trackNumber: index + 2,
        durationMs: 200000,
      },
      "library",
    ),
  );
}

test("a track's release is chosen once, pinned on every track of its attempt, and the queued attempt carries only its ID", async (t) => {
  useSources({ slskd: { enabled: true, url: "http://127.0.0.1:9" } });
  const metadata = await serveGroups(t, [resolvedGroup]);
  const created = mockSoulseekSearch(t, []);
  const [leader, sibling] = resolvedJobs(["Second", "Third"]);
  assert.ok(leader !== undefined && sibling !== undefined);

  await downloadWorker.processJob(trackedJob(downloadTracker, leader));
  const payload = queued(leader);
  assert.ok(payload != null);
  assert.deepEqual(payload.albumGroupJobIds, [leader, sibling]);
  assert.equal(payload.releaseMbid, "resolved-release");
  assert.equal("release" in payload, false);
  assert.deepEqual(
    db
      .prepare<[string, string, string], { release_mbid: string }>(
        "SELECT release_mbid FROM download_jobs WHERE id IN (?, ?) ORDER BY id = ?",
      )
      .all(sibling, leader, leader)
      .map((row) => row.release_mbid),
    ["resolved-release", "resolved-release"],
  );
  assert.equal(created.mock.calls.length, 0);

  // A restart empties the process caches; the release loads again from the metadata cache.
  clearReleaseManifests();
  const lookups = metadata.mock.calls.length;
  const searching = await processPipelinePayload(payload);
  assert.ok(searching != null);
  assert.equal(searching.albumGrab, true);
  assert.equal(created.mock.calls.length, 1);
  assert.equal(metadata.mock.calls.length, lookups);
});

test("each track joins only an attempt for the release it is pinned to and listed on, and a track on none says why", async (t) => {
  useSources({ slskd: { enabled: true, url: "http://127.0.0.1:9" } });
  const group = album("pinned", "Pinned Band", [
    { id: "standard", tracks: ["First", "Second"] },
    { id: "deluxe", tracks: ["First", "Second", "Bonus Song"] },
  ]);
  await serveGroups(t, [group]);
  const info = vi.spyOn(logger, "info");
  const [offRelease, first] = libraryJobs(group, ["Bonus Song", "First"], {
    releaseMbid: "standard",
  });
  assert.ok(offRelease !== undefined && first !== undefined);
  const [deluxeSecond, deluxeFirst, deluxeBonus] = libraryJobs(
    group,
    ["Second", "First", "Bonus Song"],
    { releaseMbid: "deluxe", trackNumber: null },
  );
  assert.ok(deluxeSecond !== undefined && deluxeFirst !== undefined && deluxeBonus !== undefined);

  await downloadWorker.processJob(trackedJob(downloadTracker, offRelease));
  assert.equal(requireQueued(offRelease).albumGrab, undefined);
  assert.equal(trackedJob(downloadTracker, offRelease).error, OFF_RELEASE_REASON);
  assert.equal(
    info.mock.calls.filter((call) => call[1] === "Searching for the track without its release")
      .length,
    1,
  );
  for (const id of [first, deluxeSecond, deluxeFirst, deluxeBonus]) {
    assert.equal(trackedJob(downloadTracker, id).status, "pending");
    assert.notEqual(trackedJob(downloadTracker, id).albumGrabAttempted, true);
  }

  await downloadWorker.processJob(trackedJob(downloadTracker, first));
  assert.deepEqual(
    [requireQueued(first).releaseMbid, requireQueued(first).albumGroupJobIds],
    ["standard", [first]],
  );
  assert.equal(trackedJob(downloadTracker, deluxeSecond).status, "pending");

  downloadTracker.updateMetadata(deluxeBonus, { trackNumber: 9 });
  await downloadWorker.processJob(trackedJob(downloadTracker, deluxeSecond));
  assert.deepEqual(
    [requireQueued(deluxeSecond).releaseMbid, requireQueued(deluxeSecond).albumGroupJobIds],
    ["deluxe", [deluxeSecond, deluxeFirst, deluxeBonus]],
  );
  assert.deepEqual(
    [deluxeSecond, deluxeFirst, deluxeBonus].map(
      (id) => trackedJob(downloadTracker, id).trackNumber,
    ),
    [2, 1, 3],
  );
});

test("tracks pinned to a release MusicBrainz merged away share one attempt on the release chosen in its place, which their Library album asks for from then on", async (t) => {
  useSources({ slskd: { enabled: true, url: "http://127.0.0.1:9" } });
  await serveGroups(t, [resolvedGroup]);
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "mbid:resolved-band",
    mbid: "resolved-band",
    name: "Resolved Band",
  });
  libraryStore.upsertLibraryAlbum({
    identityKey: `release-group:${GROUP}`,
    mbid: GROUP,
    releaseGroupMbid: GROUP,
    artistId: artist.id,
    title: "Resolved Album",
    metadata: { requestedRelease: "merged-away-release", edition: "standard" },
  });
  const ids = ["First", "Second", "Third"].map((trackName, index) =>
    createTrackedJob(
      downloadTracker,
      {
        artistName: "Resolved Band",
        albumName: "Resolved Album",
        albumMbid: GROUP,
        requestGroupId: GROUP,
        releaseMbid: "merged-away-release",
        trackName,
        trackNumber: index + 1,
        durationMs: 200000,
      },
      "library",
    ),
  );

  await downloadWorker.processJob(trackedJob(downloadTracker, ids[0]));
  assert.deepEqual(
    [
      requireQueued(requireFixture(ids[0])).releaseMbid,
      requireQueued(requireFixture(ids[0])).albumGroupJobIds,
    ],
    ["resolved-release", ids],
  );
  assert.deepEqual(
    ids.map(
      (id) =>
        db
          .prepare<[string], { release_mbid: string }>(
            "SELECT release_mbid FROM download_jobs WHERE id = ?",
          )
          .get(id)!.release_mbid,
    ),
    ["resolved-release", "resolved-release", "resolved-release"],
  );
  assert.equal(
    JSON.parse(
      db
        .prepare<[string], { metadata_json: string }>(
          "SELECT metadata_json FROM library_albums WHERE release_group_mbid = ?",
        )
        .get(GROUP)!.metadata_json,
    ).requestedRelease,
    "resolved-release",
  );
});

test("a track that can search by release, found mid-search with no queued step, goes back through the worker to search by release", async (t) => {
  useSources({ slskd: { enabled: true, url: "http://127.0.0.1:9" } });
  await serveGroups(t, [resolvedGroup]);
  const [interrupted] = resolvedJobs(["Second"]);
  assert.ok(interrupted !== undefined);
  db.prepare("UPDATE download_jobs SET slskd_search_id = ? WHERE id = ?").run(
    "interrupted-search",
    interrupted,
  );
  downloadTracker.reconcileCommittedJobs();

  assert.equal(enqueuePendingJobsWithoutBatch(), 0);
  assert.equal(queued(interrupted), undefined);
  await downloadWorker.processJob(trackedJob(downloadTracker, interrupted));
  assert.deepEqual(
    [requireQueued(interrupted).albumGrab, requireQueued(interrupted).releaseMbid],
    [true, "resolved-release"],
  );
});

test("an album attempt with no album source enabled searches for the track instead of failing", async (t) => {
  useSources({ ytdlp: { enabled: true } });
  vi.spyOn(ytdlp, "isConfigured").mockImplementation(() => true);
  const search = vi.spyOn(ytdlp, "search").mockImplementation(async () => []);
  const group = album("video", "Video Band", [
    { id: "no-album-source", tracks: ["First", "Second"] },
  ]);
  await serveGroups(t, [group]);
  const [jobId] = libraryJobs(group, ["Second"]);
  assert.ok(jobId !== undefined);

  await processPipelinePayload(albumAttempt([jobId]));
  assert.ok(search.mock.calls.length > 0);
  assert.doesNotMatch(String(trackedJob(downloadTracker, jobId).error || ""), /not configured/i);
});

// The album attempt the previous version queued: no release ID at all.
function legacyAttempt(ids: string[], extra: Partial<PipelinePayload> = {}) {
  const { releaseMbid: _releaseMbid, ...payload } = albumAttempt(ids, extra);
  for (const id of ids) downloadTracker.setAlbumGrabAttempted(id, true);
  return payload;
}

const legacyTransfer = {
  phase: "poll",
  source: "slskd" as const,
  candidate: { raw: { user: "peer", files: [] } },
  albumTransfers: [],
};

test("an album transfer queued before attempts named their release keeps its transfer on the release it resolves to", async (t) => {
  useSources({ slskd: { enabled: true, url: "http://127.0.0.1:9" } });
  const metadata = await serveGroups(t, [resolvedGroup]);
  const transfer = vi.spyOn(slskd, "getTransfer").mockImplementation(async () => null);
  const [leader, sibling] = resolvedJobs(["Second", "Third"]);
  assert.ok(leader !== undefined && sibling !== undefined);

  const resumed = await processPipelinePayload(legacyAttempt([leader, sibling], legacyTransfer));
  assert.ok(resumed != null);
  assert.deepEqual(
    [resumed.phase, resumed.albumGrab, resumed.releaseMbid],
    ["poll", true, "resolved-release"],
  );
  assert.deepEqual(
    [leader, sibling].map((id) => trackedJob(downloadTracker, id).releaseMbid),
    ["resolved-release", "resolved-release"],
  );
  assert.equal(transfer.mock.calls.length, 0);
  const lookups = metadata.mock.calls.length;
  await processPipelinePayload(resumed);
  assert.equal(metadata.mock.calls.length, lookups);
});

test("an album transfer queued before attempts named their release waits while its release cannot be read, and finishes without one only after the last wait", async (t) => {
  useSources({ slskd: { enabled: true, url: "http://127.0.0.1:9" } });
  let down = true;
  let unknown = false;
  await serveGroups(t, [resolvedGroup], { unavailable: () => down, missing: () => unknown });
  const unresolved = resolvedJobs(["Second", "Third"]);

  const waiting = await processPipelinePayload(legacyAttempt(unresolved, legacyTransfer));
  assert.ok(isStepFrom(waiting, "slskd"));
  assert.deepEqual(
    [
      waiting.phase,
      waiting.albumGrab,
      "releaseMbid" in waiting,
      waiting.albumTransfers,
      waiting.candidate,
    ],
    ["poll", true, false, [], legacyTransfer.candidate],
  );
  assert.ok(waiting.delaySeconds != null);
  assert.ok(waiting.delaySeconds > 0);
  assert.equal(trackedJob(downloadTracker, unresolved[1]).status, "downloading");
  down = false;
  clearApiCaches();
  const adopted = await processPipelinePayload(waiting);
  assert.ok(adopted != null);
  assert.deepEqual(
    [adopted.phase, adopted.releaseMbid, adopted.delaySeconds],
    ["poll", "resolved-release", 0],
  );

  unknown = true;
  clearApiCaches();
  let step = await processPipelinePayload(
    legacyAttempt(resolvedJobs(["Second", "Third"], "outage-request"), legacyTransfer),
  );
  assert.ok(step != null);
  let waits = 1;
  for (; step?.releaseMbid === undefined && waits < 100; waits += 1)
    step = await processPipelinePayload(step);
  assert.ok(step != null);
  assert.ok(waits > 2 && waits < 100, `${waits} steps`);
  assert.deepEqual([step.phase, step.albumGrab, step.releaseMbid], ["poll", true, null]);
});

test("an album search queued before attempts named their release stops its search and gives its tracks back to start one again", async (t) => {
  useSources({ slskd: { enabled: true, url: "http://127.0.0.1:9" } });
  await serveGroups(t, [resolvedGroup]);
  const created = mockSoulseekSearch(t, []);
  const stopped = vi.spyOn(slskd, "deleteSearch").mockImplementation(async () => true);
  const [leader, sibling] = resolvedJobs(["Second", "Third"]);
  assert.ok(leader !== undefined && sibling !== undefined);
  await downloadWorker.processJob(trackedJob(downloadTracker, leader));
  const { releaseMbid: _releaseMbid, ...queuedLegacy } = sourceless(claimQueued(leader));

  assert.equal(
    await processPipelinePayload({
      ...queuedLegacy,
      source: "slskd" as const,
      searchIds: ["legacy-search"],
      activeSearch: {
        id: "legacy-search",
        query: "Resolved Band Resolved Album",
        startedAt: Date.now(),
      },
    }),
    null,
  );
  assert.equal(created.mock.calls.length, 0);
  assert.deepEqual(
    stopped.mock.calls.map((call) => call[0]),
    ["legacy-search"],
  );
  for (const id of [leader, sibling]) {
    assert.deepEqual(
      [trackedJob(downloadTracker, id).status, trackedJob(downloadTracker, id).albumGrabAttempted],
      ["pending", false],
    );
  }

  await downloadWorker.processJob(trackedJob(downloadTracker, leader));
  assert.deepEqual(
    [requireQueued(leader).releaseMbid, requireQueued(leader).albumGroupJobIds],
    ["resolved-release", [leader, sibling]],
  );
});

test("a two-disc Soulseek release pairs each track with its own disc, in disc folders or numbered straight through", async (t) => {
  useSources({ slskd: { enabled: true, url: "http://127.0.0.1:9" } });
  const tracklist: [number, number, string][] = [
    [1, 1, "Bomb"],
    [1, 2, "Swim"],
    [2, 1, "Bomb"],
    [2, 2, "Little Things"],
  ];
  const group = brainzmashGroup({
    id: "two-disc-group",
    title: "Disc Album",
    artist: "Disc Band",
    releases: [
      {
        id: "two-disc",
        tracks: tracklist.map(([disc, position, title]) => ({ title, disc, position })),
      },
    ],
  });
  await serveGroups(t, [group]);
  const ids = tracklist.map(([discNumber, trackNumber, trackName]) =>
    createTrackedJob(
      downloadTracker,
      {
        artistName: "Disc Band",
        albumName: "Disc Album",
        albumMbid: "two-disc-group",
        releaseMbid: "two-disc",
        requestGroupId: "two-disc-group",
        trackName,
        trackNumber,
        discNumber,
        durationMs: 200000,
      },
      "library",
    ),
  );
  mockSoulseekSearch(t, [
    soulseekFolder(
      "discs",
      "Disc Band\\Disc Album",
      tracklist.map(([disc, position, title]) => [`CD${disc}\\0${position} - ${title}`]),
    ),
    soulseekFolder(
      "straight",
      "Disc Band\\Disc Album",
      tracklist.map(([, , title], index) => [`0${index + 1} - ${title}`]),
    ),
  ]);

  let payload: PipelinePayload | null = albumAttempt(ids, { source: "slskd" });
  while (payload?.phase === "search") payload = await processPipelinePayload(payload);

  const byUser = Object.fromEntries(
    soulseekReleaseCandidates(payload).map((candidate) => [
      candidate.raw.user ?? "",
      (candidate.raw.files ?? []).map((file) => [
        file.jobId,
        file.file!.split("\\").slice(-2).join("/"),
      ]),
    ]),
  );
  assert.deepEqual(
    byUser.discs,
    ids.map((id, index) => [
      id,
      `CD${requireFixture(tracklist[index])[0]}/0${requireFixture(tracklist[index])[1]} - ${requireFixture(tracklist[index])[2]}.flac`,
    ]),
  );
  assert.deepEqual(
    byUser.straight,
    ids.map((id, index) => [
      id,
      `Disc Album/0${index + 1} - ${requireFixture(tracklist[index])[2]}.flac`,
    ]),
  );
});

test("after an album attempt falls back, a sibling's own track search puts the copy from a folder of its release first", async (t) => {
  useSources({ slskd: { enabled: true, url: "http://127.0.0.1:9" } });
  await serveGroups(t, [resolvedGroup]);
  const folder = (username: string, held: [number, string][]) =>
    soulseekFolder(
      username,
      "Resolved Band\\Resolved Album",
      held.map(([place, title]) => [`0${place} - ${title}`]),
    );
  // The first folder holds a live version of one song; the second is the release missing one song.
  mockSoulseekSearch(t, [
    folder("live", [
      [1, "First"],
      [2, "Second (Live)"],
      [3, "Third"],
    ]),
    folder("exact", [
      [1, "First"],
      [3, "Third"],
    ]),
  ]);
  const [leader, sibling] = resolvedJobs(["Second", "Third"], "affinity-request");
  assert.ok(leader !== undefined && sibling !== undefined);

  await downloadWorker.processJob(trackedJob(downloadTracker, leader));
  let payload: PipelinePayload | null | undefined = queued(leader);
  assert.ok(payload != null);
  assert.deepEqual(payload.albumGroupJobIds, [leader, sibling]);
  // The queued step stays in the queue while the attempt runs and falls back.
  while (payload?.albumGrab) payload = await processPipelinePayload(payload);
  assert.ok(payload);
  assert.equal(payload.jobId, leader);
  assert.equal(trackedJob(downloadTracker, sibling).status, "pending");

  await downloadWorker.processJob(trackedJob(downloadTracker, sibling));
  let step: PipelinePayload | null | undefined = queued(sibling);
  assert.ok(step != null);
  assert.equal(step.albumGrab, undefined);
  assert.equal(trackedJob(downloadTracker, sibling).status, "pending");
  while (step?.phase === "search") step = await processPipelinePayload(step);
  assert.deepEqual(
    soulseekReleaseCandidates(step).map((candidate) => candidate.raw.user),
    ["exact", "live"],
  );
});
