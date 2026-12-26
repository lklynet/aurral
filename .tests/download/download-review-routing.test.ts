import { isStepFrom, usenetCandidate } from "./fixtures.ts";
import { createTrackedJob, startWorkerForQueuedWork, trackedJob, ytdlpResult } from "./fixtures.ts";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import path from "node:path";
import { watch } from "node:fs";
import { access, mkdir, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { parseFile, updateFile } from "music-metadata/node";

import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  createMockHttpServer,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";
import { requireFixture } from "../playlists/fixtures.ts";
import { writeAudioFixture } from "../helpers/flacFixture.ts";

type SourcePayload = import("../../backend/services/download/sourcePipeline.ts").SourcePayload;
type PipelinePayload = import("../../backend/services/downloadPipeline.ts").PipelinePayload;

const [
  isolatedState,
  { downloadTracker },
  { ytdlpSource, isYtdlpLiveResult },
  { usenetSource, downloadedAudioFiles },
  { deemixSource },
  { dbOps, userOps },
  { db },
  pipelineHelpersModule,
  ,
  downloadWorkerModule,
  cancellationModule,
  { processPipelinePayload },
  { getDownloadClient },
  { getScheduledLibraryScanJobId, scanRegistrySchema },
  { libraryScanQueue },
  { processSourcePipelinePayload, resolveTrack },
  { youtubeSongSearch },
] = await setupIsolatedBackend(
  "download-review-routing",
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/ytdlpSource.ts"),
  () => import("../../backend/services/usenetSource.ts"),
  () => import("../../backend/services/deemixSource.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/pipelineHelpers.ts"),
  () => import("../../backend/services/playlists/playlistManager.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
  () => import("../../backend/services/downloadJobs/downloadCancellation.ts"),
  () => import("../../backend/services/downloadPipeline.ts"),
  () => import("../../backend/services/download/downloadClientSettings.ts"),
  () => import("../../backend/services/libraryScanWorker.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/services/download/sourcePipeline.ts"),
  () => import("../../backend/services/apiClients/youtube.ts"),
);

const { blockPipelineJobForReview, finalizePipelineJobSuccess } = pipelineHelpersModule;

const { downloadWorker, startWorkerIfPending } = downloadWorkerModule;
const { cancelDownloadJob } = cancellationModule;

test("yt-dlp keeps ordinary not-live results and excludes live statuses", () => {
  assert.equal(isYtdlpLiveResult({ liveStatus: "not_live" }), false);
  assert.equal(isYtdlpLiveResult({ liveStatus: "is_live" }), true);
  assert.equal(isYtdlpLiveResult({ liveStatus: "was_live" }), true);
  assert.equal(isYtdlpLiveResult({ liveStatus: "post_live" }), true);
  assert.equal(isYtdlpLiveResult({ liveStatus: "is_upcoming" }), true);
});

test("yt-dlp keeps searching for a recording when only a livestream matches", async () => {
  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "Artist Name", trackName: "Correct Track", durationMs: 200000 },
    "library",
  );
  const track = resolveTrack({}, trackedJob(downloadTracker, jobId));
  const recording = ytdlpResult({
    id: "recording",
    title: "Artist Name - Correct Track",
    channel: "Artist Name - Topic",
    durationSec: 200,
  });
  vi.spyOn(youtubeSongSearch, "search").mockResolvedValue([]);
  vi.spyOn(getDownloadClient("ytdlp"), "search").mockImplementation(async (query) =>
    query === "Correct Track Artist Name"
      ? [recording]
      : [{ ...recording, id: "live-video", liveStatus: "is_live" }],
  );
  const results = await ytdlpSource.tracks.search(track, { denied: new Set(), upgrade: null });
  assert.deepEqual(
    results.map((result) => result.id),
    ["recording"],
  );
});

test("yt-dlp searches a compilation track by its own artist and reverses an empty search", async () => {
  const client = getDownloadClient("ytdlp");
  const queries: string[] = [];
  const song = ytdlpResult({
    id: "song",
    title: "Go All the Way",
    channel: "Raspberries - Topic",
    durationSec: 203,
  });
  vi.spyOn(youtubeSongSearch, "search").mockImplementation(async (query) => {
    queries.push(`songs: ${query}`);
    return [];
  });
  vi.spyOn(client, "search").mockImplementation(async (query) => {
    queries.push(query);
    return query.startsWith("Go All the Way") ? [song] : [];
  });
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Various Artists",
      artistAliases: ["Raspberries"],
      trackName: "Go All the Way",
      albumName: "Awesome Mix",
      durationMs: 202786,
    },
    "ytdlp-compilation",
  );
  const next = await processSourcePipelinePayload(
    { phase: "search", source: "ytdlp", jobId },
    ytdlpSource,
    { failOrTryNextSource: async (_payload, _job, reason) => assert.fail(reason) },
  );
  assert.ok(isStepFrom(next, "ytdlp"));
  assert.deepEqual(queries, [
    "songs: Raspberries Go All the Way",
    "Raspberries Go All the Way",
    "Raspberries Go All the Way official audio",
    "Go All the Way Raspberries",
  ]);
  assert.equal(next.phase, "download");
  assert.ok(next.candidates != null);
  assert.equal(next.candidates[0]?.raw.id, song.id);
});

test("Usenet file collection only scans the current history directory", async () => {
  const sharedRoot = path.join(process.env.DOWNLOAD_FOLDER!, "usenet-shared-root");
  const currentRoot = path.join(sharedRoot, "current-release");
  const unrelatedPath = path.join(sharedRoot, "unrelated.mp3");
  const currentPath = path.join(currentRoot, "current.mp3");
  await mkdir(currentRoot, { recursive: true });
  await writeFile(unrelatedPath, "unrelated");
  await writeFile(currentPath, "current");

  try {
    assert.deepEqual(await downloadedAudioFiles({ FinalDir: currentRoot }, "nzbget"), [
      { file: currentPath, name: "current.mp3" },
    ]);
    assert.deepEqual(await downloadedAudioFiles({}, "nzbget"), []);
  } finally {
    await rm(sharedRoot, { recursive: true, force: true });
  }
});

test("a cancelled deemix download leaves the file deemix saved in the Library untouched", async () => {
  const filePath = path.join(process.env.WEEKLY_FLOW_FOLDER!, "existing-library-song.mp3");
  await writeOneSecondMp3(filePath);
  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "Artist Name", trackName: "Correct Track", albumName: "Album Name" },
    "deemix-source-safety",
  );
  downloadTracker.setDownloading(jobId);
  const server = await createMockHttpServer((req, res) => {
    req.resume();
    const queue = new URL(req.url!, "http://deemix.test").pathname === "/api/getQueue";
    if (queue) cancelDownloadJob(jobId);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify(
        queue
          ? { queue: { track_1_1: { status: "completed", files: [{ path: filePath }] } } }
          : { result: true },
      ),
    );
  });

  try {
    dbOps.updateSettings({
      integrations: { deemix: { enabled: true, url: server.url, bitrate: 1 } },
    });
    const result = await processSourcePipelinePayload(
      { phase: "poll", source: "deemix", jobId, pendingId: "track_1_1" },
      deemixSource,
      { failOrTryNextSource: failIfPipelineFallsThrough },
    );

    assert.equal(result, null);
    await access(filePath);
  } finally {
    await server.close();
  }
});

beforeEach(() => {
  resetDatabase(db);
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("pipeline completion queues only committed files and settling does not expand the scan", async () => {
  dbOps.updateSettings({ integrations: {}, flows: [], staticPlaylists: [] });
  const committedPaths: string[] = [];
  for (const playlistType of ["library", "flow-playlist", "static-playlist"]) {
    const jobId = createTrackedJob(
      downloadTracker,
      { artistName: "Artist", trackName: playlistType },
      playlistType,
    );
    const filePath = path.join(process.env.DOWNLOAD_FOLDER!, "Artist", `${playlistType}.flac`);
    committedPaths.push(filePath);
    await finalizePipelineJobSuccess({
      downloadTracker,
      job: trackedJob(downloadTracker, jobId),
      committedFinalPath: filePath,
    });
    assert.equal(trackedJob(downloadTracker, jobId).status, "done");
    assert.equal(trackedJob(downloadTracker, jobId).finalPath, filePath);
  }

  const scanId = getScheduledLibraryScanJobId();
  assert.ok(scanId != null);
  assert.ok(libraryScanQueue.getJob(scanId));
  const registry = dbOps.getJSONSetting("pendingLibraryScanJob", scanRegistrySchema);
  assert.ok(registry != null);
  assert.deepEqual(registry.changedPaths, committedPaths);
  assert.notEqual(registry.force, true);
  assert.equal(registry.includeReadOnly, false);
});

test("a finished download has its loudness measured before anyone plays it", async () => {
  const filePath = await writeAudioFixture(
    path.join(process.env.DOWNLOAD_FOLDER!, "Loudness Artist", "Track.flac"),
  );
  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "Loudness Artist", trackName: "Track" },
    "library",
  );
  await finalizePipelineJobSuccess({
    downloadTracker,
    job: trackedJob(downloadTracker, jobId),
    committedFinalPath: filePath,
  });
  await vi.waitFor(() =>
    assert.ok(db.prepare("SELECT 1 FROM audio_loudness WHERE path = ?").get(filePath)),
  );
});

const writeOneSecondMp3 = (
  filePath: string,
  {
    title = "Correct Track",
    artist = "Artist Name",
    seconds = 1,
  }: { title?: string; artist?: string; seconds?: number } = {},
) => writeAudioFixture(filePath, { codec: "mp3", seconds, tags: { title, artist } });

function addDurationMismatchJob(playlistId: string) {
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Artist Name",
      trackName: "Correct Track",
      albumName: "Album Name",
      durationMs: 15000,
      trackNumber: 1,
    },
    playlistId,
  );
  assert.ok(jobId != null);
  downloadTracker.setDownloading(jobId);
  return jobId;
}

async function failIfPipelineFallsThrough(): Promise<never> {
  assert.fail("blocked download fell through to source retry");
}

async function assertReviewable(jobId: string, source: string) {
  const job = trackedJob(downloadTracker, jobId);
  assert.equal(job.status, "blocked");
  assert.equal(job.downloadSource, source);
  assert.equal(job.error, "downloaded file is 14.0s shorter than the requested track");
  await access(job.stagingPath!);
  return job.stagingPath;
}

const downloadSourceIds = ["slskd", "deemix", "ytdlp", "nzbget", "sabnzbd"] as const;

function useOnlySources(
  t: import("vite-plus/test").TestContext,
  ...sources: (typeof downloadSourceIds)[number][]
) {
  for (const id of downloadSourceIds) {
    const client: { isConfigured(): boolean } = getDownloadClient(id);
    vi.spyOn(client, "isConfigured").mockImplementation(() => sources.includes(id));
  }
}

test("yt-dlp sends plausible duration mismatches to review", async (t) => {
  useOnlySources(t, "ytdlp");
  const jobId = addDurationMismatchJob("ytdlp-review");
  assert.ok(jobId != null);
  const filePath = path.join(
    getDownloadClient("ytdlp").stagingRoot(),
    jobId,
    "Artist Name - Correct Track.mp3",
  );
  await writeOneSecondMp3(filePath);
  downloadTracker.updateDownloadMetadata(jobId, {
    downloadSource: "ytdlp",
    downloadClient: "ytdlp",
    releaseGuid: "video-1",
    remoteFilename: "Artist Name - Correct Track",
  });

  const result = await processPipelinePayload({
    phase: "finalize",
    source: "ytdlp" as const,
    jobId,
    downloadedPath: filePath,
    destination: "ytdlp-review/Artist Name/Album Name",
    candidate: {
      raw: ytdlpResult({ id: "video-1", title: "Artist Name - Correct Track" }),
    },
    candidateIndex: 0,
  });

  assert.equal(result, null);
  await assertReviewable(jobId, "ytdlp");
});

test("a flow track fails instead of waiting for review", async (t) => {
  useOnlySources(t, "ytdlp");
  const { flowPlaylistConfig } =
    await import("../../backend/services/playlists/flowPlaylistConfig.ts");
  const owner = userOps.createUser("listener", "hash");
  assert.ok(owner);
  const flow = flowPlaylistConfig.createFlow({ name: "Weekly", ownerUserId: owner.id });
  const jobId = addDurationMismatchJob(flow.id);
  const filePath = path.join(
    getDownloadClient("ytdlp").stagingRoot(),
    jobId,
    "Artist Name - Correct Track.mp3",
  );
  await writeOneSecondMp3(filePath);

  const result = await processPipelinePayload({
    phase: "finalize",
    source: "ytdlp" as const,
    jobId,
    downloadedPath: filePath,
    candidate: { raw: ytdlpResult({ id: "video-1", title: "Artist Name - Correct Track" }) },
    candidateIndex: 0,
  });

  assert.equal(result, null);
  assert.equal(trackedJob(downloadTracker, jobId).status, "failed");
  await assert.rejects(access(filePath));
});

test("yt-dlp auto-rejects weak title matches instead of reviewing them", async () => {
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Artist Name",
      trackName: "Correct Track",
      albumName: "Album Name",
      durationMs: 1000,
    },
    "ytdlp-weak-title-review",
  );
  assert.ok(jobId != null);
  downloadTracker.setDownloading(jobId);
  const filePath = path.join(
    getDownloadClient("ytdlp").stagingRoot(),
    jobId,
    "Artist Name - Wrong Track.mp3",
  );
  await writeOneSecondMp3(filePath);
  downloadTracker.updateDownloadMetadata(jobId, {
    downloadSource: "ytdlp",
    downloadClient: "ytdlp",
    releaseGuid: "video-weak-title",
    remoteFilename: "Artist Name - Wrong Track",
  });

  const sourceFailures: string[] = [];
  const result = await processSourcePipelinePayload(
    {
      phase: "finalize",
      source: "ytdlp" as const,
      jobId,
      downloadedPath: filePath,
      destination: "ytdlp-weak-title-review/Artist Name/Album Name",
      candidate: {
        raw: ytdlpResult({
          id: "video-weak-title",
          title: "Artist Name - Wrong Track",
        }),
      },
      candidateIndex: 0,
    },
    ytdlpSource,
    {
      failOrTryNextSource: async (payload, job, reason) => {
        sourceFailures.push(reason);
        return null;
      },
    },
  );

  assert.equal(result, null);
  await assert.rejects(() => access(filePath), undefined!, "the wrong-track file must be removed");
  assert.equal(sourceFailures.length, 1);
  assert.match(requireFixture(sourceFailures[0]), /filename-title/);
});

test("yt-dlp holds partially-matching identity for review", async (t) => {
  useOnlySources(t, "ytdlp");
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Artist Name",
      trackName: "Correct Track",
      albumName: "",
      durationMs: 1000,
    },
    "ytdlp-weak-artist-review",
  );
  assert.ok(jobId != null);
  downloadTracker.setDownloading(jobId);
  const filePath = path.join(getDownloadClient("ytdlp").stagingRoot(), jobId, "Correct.mp3");
  await writeOneSecondMp3(filePath, { title: "Correct Tracks" });

  const result = await processPipelinePayload({
    phase: "finalize",
    source: "ytdlp" as const,
    jobId,
    downloadedPath: filePath,
    destination: "ytdlp-weak-artist-review/Artist Name",
    candidate: {
      raw: ytdlpResult({
        id: "video-weak-artist",
        title: "Correct Tracks",
      }),
    },
    candidateIndex: 0,
  });

  assert.equal(result, null);
  const job = downloadTracker.getJob(jobId);
  assert.ok(job != null);
  assert.equal(job.status, "blocked");
  assert.equal(
    job.error,
    "downloaded file has a title that only partly matches the requested track",
  );
  await access(job.stagingPath!);
});

// NZBGet reports each finished download from the folder in `folders`.
function finishedNzbs(folders: Record<string, string>) {
  const nzbget = getDownloadClient("nzbget");
  vi.spyOn(nzbget, "isConfigured").mockImplementation(() => true);
  vi.spyOn(nzbget, "getHistoryItem").mockImplementation(async (id) => ({
    NZBID: Number(id),
    Status: "SUCCESS",
    FinalDir: folders[String(id)],
  }));
  vi.spyOn(nzbget, "deleteHistoryItem").mockImplementation(async () => true);
  vi.spyOn(nzbget, "deleteQueueItem").mockImplementation(async () => true);
}

type SourceHelpers = Parameters<typeof processSourcePipelinePayload>[2];

async function untilNextDownload(payload: SourcePayload, helpers: SourceHelpers) {
  let step = await processSourcePipelinePayload(payload, usenetSource, helpers);
  while (isStepFrom(step, "usenet") && step.phase !== "download")
    step = await processSourcePipelinePayload(step, usenetSource, helpers);
  return step;
}

test("Usenet tries its other releases before sending a file to review", async () => {
  const completedDir = path.join(process.env.DOWNLOAD_FOLDER!, "usenet-complete");
  const releaseDir = (name: string) => path.join(completedDir, name);
  await writeOneSecondMp3(path.join(releaseDir("first"), "01 Correct Track.mp3"));
  await writeOneSecondMp3(path.join(releaseDir("second"), "01 Correct Track.mp3"));
  finishedNzbs({ 1: releaseDir("first"), 2: releaseDir("second") });
  const jobId = addDurationMismatchJob("usenet-review");
  const candidate = (guid: string) =>
    usenetCandidate({ guid, title: "Artist Name - Album Name", album: "Album Name" });
  const sourceFailures: { payload: SourcePayload; reason: string }[] = [];
  const helpers: SourceHelpers = {
    failOrTryNextSource: async (payload, _job, reason) => {
      sourceFailures.push({ payload, reason });
      return null;
    },
  };

  const next = await untilNextDownload(
    {
      phase: "poll",
      source: "usenet",
      jobId,
      pendingId: "nzbget:1",
      destination: "usenet-review/Artist Name/Album Name",
      candidates: [candidate("release-1"), candidate("release-2")],
      candidateIndex: 0,
    },
    helpers,
  );
  assert.ok(isStepFrom(next, "usenet"));
  assert.equal(next.candidateIndex, 1);
  const heldPath = next.heldForReview?.sourcePath;
  assert.ok(heldPath);
  assert.notEqual(trackedJob(downloadTracker, jobId).status, "blocked");
  await access(heldPath);

  await untilNextDownload({ ...next, phase: "poll", pendingId: "nzbget:2" }, helpers);
  assert.equal(sourceFailures.length, 1);
  assert.equal(sourceFailures[0]?.payload.heldForReview?.sourcePath, heldPath);
  assert.equal(
    sourceFailures[0]?.reason,
    "downloaded file is 14.0s shorter than the requested track",
  );
  await access(heldPath);
});

test("an automatic Usenet upgrade drops a file it cannot verify and keeps the Library copy", async () => {
  const completedDir = path.join(process.env.DOWNLOAD_FOLDER!, "usenet-upgrade-complete");
  const candidatePath = path.join(completedDir, "release", "01 Correct Track.flac");
  await writeAudioFixture(candidatePath, {
    input: "anullsrc=r=44100:cl=stereo",
    seconds: 1,
    tags: { title: "Correct Track", artist: "Artist Name" },
  });
  const originalPath = path.join(process.env.DOWNLOAD_FOLDER!, "upgrade-original.mp3");
  await writeOneSecondMp3(originalPath);
  finishedNzbs({ 1: path.dirname(candidatePath) });
  const sourceJobId = addDurationMismatchJob("usenet-upgrade");
  downloadTracker.setDone(sourceJobId, originalPath, "Album Name");
  downloadTracker.updateQuality(sourceJobId, { tier: "mp3-128" });
  const upgradeJobId = downloadTracker.addUpgradeJob(trackedJob(downloadTracker, sourceJobId));
  assert.ok(upgradeJobId != null);
  downloadTracker.setDownloading(upgradeJobId);
  const failures: { payload: SourcePayload; reason: string }[] = [];

  await untilNextDownload(
    {
      phase: "poll",
      source: "usenet",
      jobId: upgradeJobId,
      upgradeForJobId: sourceJobId,
      pendingId: "nzbget:1",
      candidates: [
        usenetCandidate({
          guid: "upgrade-1",
          title: "Artist Name - Album Name",
          album: "Album Name",
        }),
      ],
      candidateIndex: 0,
    },
    {
      failOrTryNextSource: async (payload, _job, reason) => {
        failures.push({ payload, reason });
        return null;
      },
    },
  );

  assert.notEqual(downloadTracker.getJob(upgradeJobId)?.status, "blocked");
  assert.equal(failures.length, 1);
  assert.equal(requireFixture(failures[0]).payload.heldForReview, undefined);
  assert.equal(trackedJob(downloadTracker, sourceJobId).finalPath, originalPath);
  await access(originalPath);
});

test("upgrade duration mismatches remain available for review", async () => {
  const originalPath = path.join(process.env.DOWNLOAD_FOLDER!, "original.mp3");
  const candidatePath = path.join(process.env.DOWNLOAD_FOLDER!, "candidate.mp3");
  await writeOneSecondMp3(originalPath);
  await writeOneSecondMp3(candidatePath);

  const sourceJobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Artist Name",
      trackName: "Correct Track",
      albumName: "Album Name",
      durationMs: 100000,
    },
    "upgrade-review",
  );
  assert.ok(sourceJobId != null);
  downloadTracker.setDone(sourceJobId, originalPath, "Album Name");
  const upgradeJobId = downloadTracker.addUpgradeJob(trackedJob(downloadTracker, sourceJobId));
  assert.ok(upgradeJobId != null);
  downloadTracker.setDownloading(upgradeJobId);

  const result = blockPipelineJobForReview({
    downloadTracker,
    job: trackedJob(downloadTracker, upgradeJobId),
    validation: {
      blocked: true,
      reason: "blocked-duration-mismatch: candidate duration differs",
    },
    sourcePath: candidatePath,
  });

  assert.equal(result, true);
  assert.equal(downloadTracker.getJob(upgradeJobId)?.status, "blocked");
  assert.equal(downloadTracker.getJob(upgradeJobId)?.stagingPath, candidatePath);
  const blockedHistory = dbOps
    .getAurralHistory({ limit: 10 })
    .find((entry) => entry.metadata?.jobId === upgradeJobId && entry.status === "blocked");
  assert.equal(blockedHistory?.metadata?.sourceFilename, path.basename(candidatePath));
  await access(candidatePath);
});

test("deemix drops its queue entry once a track it finished goes to review", async (t) => {
  useOnlySources(t, "deemix");
  const removed: (string | null)[] = [];
  const filePath = path.join(
    process.env.DOWNLOAD_FOLDER!,
    "deemix-complete",
    "Artist Name - Correct Track.mp3",
  );
  await writeOneSecondMp3(filePath);
  const server = await createMockHttpServer((req, res) => {
    req.resume();
    const url = new URL(req.url!, "http://deemix.test");
    if (url.pathname === "/api/removeFromQueue") removed.push(url.searchParams.get("uuid"));
    const queue = removed.length
      ? {}
      : { track_1_1: { status: "completed", files: [{ path: filePath }] } };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(url.pathname === "/api/getQueue" ? { queue } : { result: true }));
  });

  try {
    dbOps.updateSettings({
      integrations: { deemix: { enabled: true, url: server.url, bitrate: 1 } },
    });
    const jobId = addDurationMismatchJob("deemix-review");
    assert.ok(jobId != null);
    downloadTracker.updateDownloadMetadata(jobId, {
      downloadSource: "deemix",
      downloadClient: "deemix",
      downloadClientId: "track_1_1",
      releaseGuid: "1",
      remoteFilename: "Correct Track",
    });

    let step: Awaited<ReturnType<typeof processPipelinePayload>> = {
      phase: "poll",
      source: "deemix",
      jobId,
      pendingId: "track_1_1",
      destination: "deemix-review/Artist Name/Album Name",
      candidates: [
        { raw: { id: "1", title: "Correct Track", artist: "Artist Name", album: "Album Name" } },
      ],
      candidateIndex: 0,
    };
    while (isStepFrom(step, "deemix")) step = await processPipelinePayload(step);

    assert.equal(step, null);
    await assertReviewable(jobId, "deemix");
    assert.deepEqual(removed, ["track_1_1"]);
  } finally {
    await server.close();
  }
});

test("a deemix track from another album keeps the tags of the album it came from", async (t) => {
  useOnlySources(t, "deemix");
  const filePath = path.join(process.env.DOWNLOAD_FOLDER!, "deemix-other-album", "delivered.mp3");
  await writeOneSecondMp3(filePath);
  await updateFile(filePath, {
    album: "Delivered Album",
    albumArtist: "Various Artists",
    compilation: true,
    date: "2020",
    trackNumber: 8,
    trackTotal: 12,
  });
  const track = {
    id: 42,
    title: "Correct Track",
    readable: true,
    duration: 1,
    link: "https://www.deezer.com/track/42",
    artist: { name: "Artist Name" },
    album: { id: 7, title: "Delivered Album" },
  };
  let queued = false;
  const server = await createMockHttpServer((req, res) => {
    req.resume();
    const { pathname } = new URL(req.url!, "http://deemix.test");
    if (pathname === "/api/addToQueue") queued = true;
    const body =
      pathname === "/api/connect"
        ? { autologin: false, deezerAvailable: "yes" }
        : pathname === "/api/search"
          ? { data: [track], total: 1 }
          : pathname === "/api/getQueue"
            ? {
                queue: queued
                  ? { track_42_1: { status: "completed", files: [{ path: filePath }] } }
                  : {},
              }
            : { result: true };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  try {
    dbOps.updateSettings({
      integrations: { deemix: { enabled: true, url: server.url, bitrate: 1 } },
    });
    const trackMbid = "5d7d5e5b-3e0a-4b83-9a43-6b2fa2a1d6a1";
    const jobId = createTrackedJob(
      downloadTracker,
      {
        artistName: "Artist Name",
        trackName: "Correct Track",
        albumName: "Requested Album",
        releaseYear: "2024",
        trackNumber: 3,
        durationMs: 1000,
        trackMbid,
      },
      "library",
    );
    downloadTracker.setDownloading(jobId);
    let step: Awaited<ReturnType<typeof processPipelinePayload>> = {
      phase: "search",
      source: "deemix",
      jobId,
      destination: "Artist Name/Requested Album",
    };
    for (let i = 0; step && isStepFrom(step, "deemix") && i < 12; i += 1) {
      step = await processPipelinePayload(step);
    }
    const job = trackedJob(downloadTracker, jobId);
    assert.equal(job.status, "done", String(job.error));
    const parsed = await parseFile(job.finalPath);
    const { common } = parsed;
    assert.equal(common.album, "Delivered Album");
    assert.equal(common.albumArtist, "Various Artists");
    assert.equal(common.compilation, true);
    assert.equal(common.trackNumber, 8);
    assert.equal(common.trackTotal, 12);
    assert.equal(common.year, 2020);
    assert.equal(common.mbRecordingId, trackMbid);
    assert.equal(job.albumName, "Requested Album");
    const { readAurralIdentity } = await import("../../backend/services/downloadUtils.ts");
    assert.deepEqual(readAurralIdentity(parsed)?.trackMbid, trackMbid);
  } finally {
    await server.close();
  }
});

test("a deemix track from another album keeps its tags when approved from review", async (t) => {
  useOnlySources(t, "deemix");
  const filePath = path.join(
    process.env.DOWNLOAD_FOLDER!,
    "deemix-review-other-album",
    "delivered.mp3",
  );
  await writeOneSecondMp3(filePath);
  await updateFile(filePath, {
    album: "Delivered Album",
    albumArtist: "Various Artists",
    compilation: true,
    date: "2020",
    trackNumber: 8,
    trackTotal: 12,
  });
  const removed: (string | null)[] = [];
  const server = await createMockHttpServer((req, res) => {
    req.resume();
    const { pathname, searchParams } = new URL(req.url!, "http://deemix.test");
    if (pathname === "/api/removeFromQueue") removed.push(searchParams.get("uuid"));
    const queue = removed.length
      ? {}
      : { track_1_1: { status: "completed", files: [{ path: filePath }] } };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(pathname === "/api/getQueue" ? { queue } : { result: true }));
  });
  try {
    dbOps.updateSettings({
      integrations: { deemix: { enabled: true, url: server.url, bitrate: 1 } },
    });
    const trackMbid = "5d7d5e5b-3e0a-4b83-9a43-6b2fa2a1d6a1";
    const playlistId = "deemix-review-other-album";
    const jobId = createTrackedJob(
      downloadTracker,
      {
        artistName: "Artist Name",
        trackName: "Correct Track",
        albumName: "Requested Album",
        releaseYear: "2024",
        trackNumber: 3,
        durationMs: 15000,
        trackMbid,
      },
      playlistId,
    );
    downloadTracker.setDownloading(jobId);
    let step: Awaited<ReturnType<typeof processPipelinePayload>> = {
      phase: "poll",
      source: "deemix",
      jobId,
      pendingId: "track_1_1",
      destination: `${playlistId}/Artist Name/Requested Album`,
      candidates: [
        {
          raw: {
            id: "1",
            title: "Correct Track",
            artist: "Artist Name",
            album: "Delivered Album",
          },
        },
      ],
      candidateIndex: 0,
    };
    for (let i = 0; step && isStepFrom(step, "deemix") && i < 12; i += 1) {
      step = await processPipelinePayload(step);
    }
    assert.equal(step, null);
    const blocked = trackedJob(downloadTracker, jobId);
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.error, "downloaded file is 14.0s shorter than the requested track");

    const { approveBlockedJob } =
      await import("../../backend/services/downloadJobs/blockedJobReview.ts");
    assert.equal((await approveBlockedJob(jobId)).status, 200);
    const job = trackedJob(downloadTracker, jobId);
    assert.equal(job.status, "done");
    const parsed = await parseFile(job.finalPath);
    assert.equal(parsed.common.album, "Delivered Album");
    assert.equal(parsed.common.albumArtist, "Various Artists");
    assert.equal(parsed.common.compilation, true);
    assert.equal(parsed.common.trackNumber, 8);
    assert.equal(parsed.common.trackTotal, 12);
    assert.equal(parsed.common.year, 2020);
    assert.equal(parsed.common.mbRecordingId, trackMbid);
    assert.equal(job.albumName, "Requested Album");
    const { readAurralIdentity } = await import("../../backend/services/downloadUtils.ts");
    assert.deepEqual(readAurralIdentity(parsed)?.trackMbid, trackMbid);
  } finally {
    await server.close();
  }
});

test("Soulseek tries the other candidates before sending a file to review", async (t) => {
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    integrations: {
      ...dbOps.getSettings().integrations,
      slskd: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
  useOnlySources(t, "slskd");
  const root = path.join(isolatedState.baseDir, "slskd-held");
  const client = getDownloadClient("slskd");
  vi.spyOn(client, "getDownloadDirectory").mockImplementation(async () => root);
  vi.spyOn(client, "cleanupAfterRun").mockImplementation(async () => ({
    searchesRemoved: 0,
    transfersRemoved: 0,
    downloadsRemoved: false,
    cleanedSearchIds: [],
  }));
  const candidate = (name: string) => ({
    raw: { user: name, file: `Music\\Artist Name\\${name}.mp3`, size: 0 },
  });
  const finalize = (payload: Omit<PipelinePayload & { source: "slskd" }, "phase" | "source">) =>
    processPipelinePayload({ ...payload, phase: "finalize", source: "slskd" });

  const jobId = addDurationMismatchJob("slskd-held");
  const held = path.join(root, "Artist Name", "held.mp3");
  const other = path.join(root, "Artist Name", "other.mp3");
  await writeOneSecondMp3(held);
  await writeOneSecondMp3(other);
  const next = await finalize({
    jobId,
    candidateIndex: 0,
    candidates: [candidate("held"), candidate("other")],
  });
  assert.ok(isStepFrom(next, "slskd"));
  assert.equal(next.candidateIndex, 1);
  assert.notEqual(trackedJob(downloadTracker, jobId).status, "blocked");
  await finalize(next);
  assert.equal(trackedJob(downloadTracker, jobId).status, "blocked");
  assert.equal(trackedJob(downloadTracker, jobId).stagingPath, held);
  await access(held);
  await assert.rejects(access(other));

  const verifiedJobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Artist Name",
      trackName: "Correct Track",
      albumName: "Album Name",
      durationMs: 1000,
    },
    "slskd-held",
  );
  assert.ok(verifiedJobId != null);
  downloadTracker.setDownloading(verifiedJobId);
  const longer = path.join(root, "Artist Name", "longer.mp3");
  await writeOneSecondMp3(longer, { seconds: 30 });
  await writeOneSecondMp3(other);
  const retry = await finalize({
    jobId: verifiedJobId,
    candidateIndex: 0,
    candidates: [candidate("longer"), candidate("other")],
  });
  assert.ok(isStepFrom(retry, "slskd"));
  await finalize(retry);
  assert.equal(trackedJob(downloadTracker, verifiedJobId).status, "done");
  await assert.rejects(access(longer));
});

test("a yt-dlp file waits for review while the next source is tried", async (t) => {
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    integrations: {
      ...dbOps.getSettings().integrations,
      slskd: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
  useOnlySources(t, "ytdlp", "slskd");
  vi.spyOn(downloadWorker, "start").mockImplementation(async () => {});
  const root = path.join(isolatedState.baseDir, "ytdlp-held-slskd");
  const client = getDownloadClient("slskd");
  vi.spyOn(client, "getDownloadDirectory").mockImplementation(async () => root);
  vi.spyOn(client, "cleanupAfterRun").mockImplementation(async () => ({
    searchesRemoved: 0,
    transfersRemoved: 0,
    downloadsRemoved: false,
    cleanedSearchIds: [],
  }));
  const peer = (name: string) => ({
    raw: { user: "peer", file: `Music\\Artist Name\\${name}.mp3`, size: 0 },
  });
  const fromYtdlp = async (jobId: string, seconds: number) => {
    const video = path.join(isolatedState.baseDir, "ytdlp-held", "ytdlp", jobId, "video.mp3");
    await writeOneSecondMp3(video, { seconds });
    downloadTracker.updateDownloadMetadata(jobId, {
      downloadSource: "ytdlp",
      downloadClient: "ytdlp",
      releaseGuid: "video-held",
      remoteFilename: "Artist Name - Correct Track",
    });
    const next = await processPipelinePayload({
      jobId,
      phase: "finalize",
      source: "ytdlp" as const,
      downloadedPath: video,
      candidate: { raw: ytdlpResult({ id: "video-held", title: "Artist Name - Correct Track" }) },
      candidateIndex: 0,
    });
    assert.ok(next != null);
    assert.equal(next.source, "slskd");
    assert.equal(trackedJob(downloadTracker, jobId).status, "downloading");
    downloadTracker.updateDownloadMetadata(jobId, {
      downloadSource: "slskd",
      downloadClient: "slskd",
      remoteUsername: "peer",
      remoteFilename: "Music\\Artist Name\\other.mp3",
    });
    return next;
  };

  const jobId = addDurationMismatchJob("ytdlp-held");
  assert.ok(jobId != null);
  const next = await fromYtdlp(jobId, 1);
  await writeOneSecondMp3(path.join(root, "Artist Name", "other.mp3"));
  await processPipelinePayload({ ...next, phase: "finalize", candidates: [peer("other")] });
  const parked = await assertReviewable(jobId, "ytdlp");
  assert.ok(parked != null);
  await assert.rejects(access(path.join(root, "Artist Name", "other.mp3")));
  const { denyBlockedJob } =
    await import("../../backend/services/downloadJobs/blockedJobReview.ts");
  await denyBlockedJob(jobId);
  assert.deepEqual(trackedJob(downloadTracker, jobId).deniedRemoteSources!.at(-1), [
    "ytdlp",
    "video-held",
  ]);
  await assert.rejects(access(parked));

  const verifiedJobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Artist Name",
      trackName: "Correct Track",
      albumName: "Album Name",
      durationMs: 1000,
    },
    "ytdlp-held",
  );
  assert.ok(verifiedJobId != null);
  downloadTracker.setDownloading(verifiedJobId);
  const retry = await fromYtdlp(verifiedJobId, 30);
  assert.ok(retry != null);
  await writeOneSecondMp3(path.join(root, "Artist Name", "other.mp3"));
  await processPipelinePayload({ ...retry, phase: "finalize", candidates: [peer("other")] });
  assert.equal(trackedJob(downloadTracker, verifiedJobId).status, "done");
  assert.ok(retry.heldForReview != null);
  await assert.rejects(access(retry.heldForReview.sourcePath!));
});

test("denying a held file starts a stopped worker to search again", async () => {
  const start = vi.spyOn(downloadWorker, "start").mockImplementation(async () => {});
  const jobId = addDurationMismatchJob("deny-restart");
  assert.ok(jobId != null);
  const staged = path.join(isolatedState.baseDir, "deny-restart", "held.mp3");
  await writeOneSecondMp3(staged);
  downloadTracker.setBlocked(
    jobId,
    "downloaded file is 14.0s shorter than the requested track",
    staged,
  );
  startWorkerForQueuedWork(downloadTracker, startWorkerIfPending);
  const { denyBlockedJob } =
    await import("../../backend/services/downloadJobs/blockedJobReview.ts");
  assert.equal((await denyBlockedJob(jobId)).status, 200);
  assert.equal(trackedJob(downloadTracker, jobId).status, "pending");
  assert.equal(start.mock.calls.length, 1);
});

test("denying a held plugin download skips that result next time", async () => {
  vi.spyOn(downloadWorker, "start").mockImplementation(async () => {});
  const jobId = addDurationMismatchJob("deny-plugin");
  assert.ok(jobId != null);
  const staged = path.join(isolatedState.baseDir, "deny-plugin", "held.mp3");
  await writeOneSecondMp3(staged);
  downloadTracker.updateDownloadMetadata(jobId, {
    downloadSource: "plugin:tapes",
    releaseGuid: "t1",
    remoteFilename: "t1.flac",
  });
  downloadTracker.setBlocked(jobId, "downloaded file is too short", staged);
  const { denyBlockedJob } =
    await import("../../backend/services/downloadJobs/blockedJobReview.ts");
  await denyBlockedJob(jobId);
  assert.deepEqual(trackedJob(downloadTracker, jobId).deniedRemoteSources?.at(-1), [
    "plugin:tapes",
    "t1",
  ]);
});

async function waitUntilGone(filePath: string) {
  const watcher = watch(path.dirname(filePath));
  try {
    await new Promise<void>((resolve, reject) => {
      const check = () =>
        access(filePath).then(
          () => {},
          () => resolve(),
        );
      watcher.on("change", check);
      watcher.on("error", reject);
      void check();
    });
  } finally {
    watcher.close();
  }
}

test("removing a job in review discards its file but leaves a Library file", async () => {
  const { resolveDownloadRoot } = await import("../../backend/services/downloadPaths.ts");
  const inLibrary = path.join(
    resolveDownloadRoot(),
    "review-removal",
    "Artist Name - Correct Track.mp3",
  );
  const staged = path.join(isolatedState.baseDir, "review-removal", "held.mp3");
  for (const filePath of [inLibrary, staged]) {
    await writeOneSecondMp3(filePath);
    const jobId = addDurationMismatchJob("review-removal");
    assert.ok(jobId != null);
    downloadTracker.setBlocked(
      jobId,
      "downloaded file is 14.0s shorter than the requested track",
      filePath,
    );
  }

  assert.equal(downloadTracker.clearByPlaylistId("review-removal"), 2);
  await waitUntilGone(staged);
  await access(inLibrary);
});

test("denying a review removes its file and yt-dlp folder but leaves a Library file", async () => {
  vi.spyOn(downloadWorker, "start").mockImplementation(async () => {});
  const stagingRoot = path.join(isolatedState.baseDir, "deny-cleanup");
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    integrations: {
      ...dbOps.getSettings().integrations,
      ytdlp: { stagingPath: stagingRoot },
    },
  });
  const { denyBlockedJob } =
    await import("../../backend/services/downloadJobs/blockedJobReview.ts");
  const review = async (filePath: string | ((jobId: string) => string), source: string) => {
    const jobId = addDurationMismatchJob("deny-cleanup");
    assert.ok(jobId != null);
    const stagedPath = typeof filePath === "function" ? filePath(jobId) : filePath;
    await writeOneSecondMp3(stagedPath);
    downloadTracker.updateDownloadMetadata(jobId, {
      downloadSource: source,
      releaseGuid: `${source}-1`,
    });
    downloadTracker.setBlocked(
      jobId,
      "downloaded file is 14.0s shorter than the requested track",
      stagedPath,
    );
    assert.equal((await denyBlockedJob(jobId)).status, 200);
    return jobId;
  };

  const ytdlpJobId = await review(
    (jobId) => path.join(stagingRoot, "ytdlp", jobId, "video-1.mp3"),
    "ytdlp",
  );
  assert.ok(ytdlpJobId != null);
  await assert.rejects(access(path.join(stagingRoot, "ytdlp", ytdlpJobId)));

  vi.spyOn(getDownloadClient("slskd"), "getDownloadDirectory").mockImplementation(async () => {
    throw new Error("slskd is unreachable");
  });
  const fromSoulseek = path.join(stagingRoot, "slskd", "Artist Name", "01 Correct Track.mp3");
  await review(fromSoulseek, "slskd");
  await assert.rejects(access(fromSoulseek));

  const { resolveDownloadRoot } = await import("../../backend/services/downloadPaths.ts");
  const inLibrary = path.join(
    resolveDownloadRoot(),
    "deny-cleanup",
    "Artist Name - Correct Track.mp3",
  );
  await review(inLibrary, "deemix");
  await access(inLibrary);
});

// Stands in for a download folder on a slow network mount: ffmpeg fails, as it
// times out there, on any file in that folder and works everywhere else.
async function failFfmpegIn(t: import("vite-plus/test").TestContext, folder: string) {
  const bin = path.join(isolatedState.baseDir, "slow-mount-bin");
  const ffmpeg = spawnSync("sh", ["-c", "command -v ffmpeg"], { encoding: "utf8" }).stdout.trim();
  await mkdir(bin, { recursive: true });
  await writeFile(
    path.join(bin, "ffmpeg"),
    `#!/bin/sh
for arg in "$@"; do
  case "$arg" in "${folder}"/*) echo "Connection timed out" >&2; exit 1 ;; esac
done
exec "${ffmpeg}" "$@"
`,
    { mode: 0o755 },
  );
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${originalPath}`;
  t.onTestFinished(() => {
    process.env.PATH = originalPath;
  });
}

test("a download is tagged after it reaches the Library, so a slow download folder cannot fail it", async (t: import("vite-plus/test").TestContext) => {
  const slowFolder = path.join(isolatedState.baseDir, "slow-mount");
  const slskdRoot = path.join(slowFolder, "slskd");
  const slskdFile = path.join(slskdRoot, "Artist Name", "02 Other Track.mp3");
  await writeOneSecondMp3(slskdFile, { title: "Other Track" });
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    integrations: {
      ...dbOps.getSettings().integrations,
      slskd: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
  const slskd = getDownloadClient("slskd");
  vi.spyOn(slskd, "getDownloadDirectory").mockImplementation(async () => slskdRoot);
  vi.spyOn(slskd, "cleanupAfterRun").mockImplementation(async () => ({
    searchesRemoved: 0,
    transfersRemoved: 0,
    downloadsRemoved: false,
    cleanedSearchIds: [],
  }));
  await failFfmpegIn(t, slowFolder);
  const addJob = (trackName: string, trackNumber: number) => {
    const jobId = createTrackedJob(
      downloadTracker,
      {
        artistName: "Artist Name",
        trackName,
        albumName: "Album Name",
        durationMs: 1000,
        trackNumber,
      },
      "slow-mount",
    );
    assert.ok(jobId != null);
    downloadTracker.setDownloading(jobId);
    return jobId;
  };

  const slskdJobId = addJob("Other Track", 2);
  await processPipelinePayload({
    phase: "finalize",
    source: "slskd" as const,
    jobId: slskdJobId,
    candidateIndex: 0,
    destination: "slow-mount/Artist Name/Album Name",
    candidates: [
      {
        raw: { user: "peer", file: "Music\\Artist Name\\02 Other Track.mp3", size: 0 },
        resolvedAlbumName: "Other Release",
      },
    ],
  });

  const job = trackedJob(downloadTracker, slskdJobId);
  assert.equal(job.status, "done", job.error ?? "no error");
  const { common } = await parseFile(job.finalPath);
  assert.deepEqual(
    [job.albumName, common.album, common.trackNumber],
    ["Album Name", "Album Name", 2],
  );
});
