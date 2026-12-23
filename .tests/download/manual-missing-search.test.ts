import { audioMetadata } from "./fixtures.ts";
import { createTrackedJob, trackedJob } from "./fixtures.ts";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";
import { requireFixture } from "../playlists/fixtures.ts";

const [
  isolatedState,
  { db },
  { dbOps },
  trackerModule,
  searchService,
  orchestrator,
  qualityService,
  orchestratorWorker,
  postDownloadValidator,
  { prowlarrClient },
  { usenetSource },
] = await setupIsolatedBackend(
  "manual-missing-search",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/manualMissingSearchService.ts"),
  () => import("../../backend/services/downloadPipeline.ts"),
  () => import("../../backend/services/qualityProfile.ts"),
  () => import("../../backend/services/downloadPipelineWorker.ts"),
  () => import("../../backend/services/trackMatching/postDownloadValidator.ts"),
  () => import("../../backend/services/prowlarrClient.ts"),
  () => import("../../backend/services/usenetSource.ts"),
);

const { DownloadTracker } = trackerModule;

beforeEach(() => {
  resetDatabase(db);
  searchService.clearManualMissingSearchSessions();
});

afterAll(async () => {
  db.close();
  await cleanupIsolatedState(isolatedState);
});

test("manual search exposes opaque result ids and binds the selection to its user and job", () => {
  const raw = {
    id: "provider-secret-id",
    title: "A Song",
    artist: "An Artist",
    album: "An Album",
    albumId: "album-1",
    albumUrl: "https://provider.invalid/album",
    url: "https://provider.invalid/credential-bearing-result",
    durationSec: 180,
    readable: true,
  };
  const response = searchService.storeManualMissingSearch({
    jobId: "job-1",
    actorId: "user-1",
    sourceOption: { id: "deemix", label: "deemix", source: "deemix", input: null },
    query: "An Artist A Song",
    found: [{ raw, selection: { source: "deemix", candidate: { raw } } }],
  });

  assert.equal(response.results.length, 1);
  assert.notEqual(requireFixture(response.results[0]).id, raw.id);
  assert.equal(JSON.stringify(response).includes(raw.url), false);
  assert.throws(
    () =>
      searchService.getManualMissingSelection({
        sessionId: response.sessionId,
        resultId: requireFixture(response.results[0]).id,
        jobId: "job-1",
        actorId: "different-user",
      }),
    /expired/i,
  );

  const selection = searchService.getManualMissingSelection({
    sessionId: response.sessionId,
    resultId: requireFixture(response.results[0]).id,
    jobId: "job-1",
    actorId: "user-1",
  });
  assert.equal(selection.source, "deemix");
  assert.equal(selection.mode, "missing");
  assert.equal(selection.playlistId, null);
  assert.deepEqual(selection.candidate, { raw });
  assert.deepEqual(
    searchService.getManualMissingSelection({
      sessionId: response.sessionId,
      resultId: requireFixture(response.results[0]).id,
      jobId: "job-1",
      actorId: "user-1",
    }),
    selection,
  );
  assert.equal(searchService.consumeManualMissingSelection(response.sessionId), true);
  assert.throws(
    () =>
      searchService.getManualMissingSelection({
        sessionId: response.sessionId,
        resultId: requireFixture(response.results[0]).id,
        jobId: "job-1",
        actorId: "user-1",
      }),
    /expired/i,
  );
});

test("manual selection queues only the exact selected candidate", async () => {
  const tracker = new DownloadTracker();
  const jobId = createTrackedJob(
    tracker,
    { artistName: "An Artist", trackName: "A Song" },
    "manual-test",
  );
  assert.ok(jobId != null);
  tracker.setFailed(jobId, "Automatic search found nothing");
  const candidate = {
    raw: {
      id: "chosen",
      title: "A Song",
      artist: "An Artist",
      url: "https://provider.invalid/chosen",
    },
  };

  assert.equal(await tracker.enqueueManualSelection(jobId, { source: "deemix", candidate }), true);
  const { downloadPipelineQueue } = await import("../../backend/services/jobs/queues.ts");
  const queued = downloadPipelineQueue.list().find((entry) => entry.payload?.jobId === jobId);
  assert.ok(queued?.payload != null);
  assert.equal(queued.payload.phase, "download");
  assert.equal(queued.payload.source, "deemix");
  assert.equal(queued.payload.manualSelection, true);
  assert.deepEqual(queued.payload.allowedSources, ["deemix"]);
  assert.deepEqual(queued.payload.candidates, [candidate]);
});

test("failed manual queue handoff keeps the job failed and available to retry", async () => {
  const tracker = new DownloadTracker({
    enqueuePipeline: () => {
      throw new Error("queue unavailable");
    },
  });
  const jobId = createTrackedJob(
    tracker,
    { artistName: "An Artist", trackName: "A Song" },
    "manual-test",
  );
  assert.ok(jobId != null);
  tracker.setFailed(jobId, "Automatic search found nothing");

  const queued = await tracker.enqueueManualSelection(jobId, {
    source: "deemix" as const,
    candidate: { raw: { id: "chosen", title: "A Song", artist: "An Artist" } },
  });

  assert.equal(queued, false);
  assert.equal(trackedJob(tracker, jobId).status, "failed");
  assert.equal(trackedJob(tracker, jobId).error, "Manual download could not be queued");
  assert.equal(tracker.isSlskdDispatched(jobId), false);
});

test("manual replacement queues the exact candidate without changing the current track first", async () => {
  const tracker = new DownloadTracker();
  const sourceJobId = createTrackedJob(
    tracker,
    {
      artistName: "An Artist",
      trackName: "Current Song",
    },
    "replacement-test",
  );
  assert.ok(sourceJobId != null);
  tracker.setDone(sourceJobId, "/aurral/current-song.flac", "Current Album");
  const candidate = {
    raw: { id: "chosen-replacement", title: "Current Song", artist: "An Artist" },
  };

  assert.equal(
    tracker.enqueueManualReplacementSelection(sourceJobId, {
      source: "deemix" as const,
      candidate,
    }),
    true,
  );
  assert.equal(trackedJob(tracker, sourceJobId).status, "done");
  assert.equal(trackedJob(tracker, sourceJobId).finalPath, "/aurral/current-song.flac");

  const replacement = tracker.findActiveUpgradeJob(trackedJob(tracker, sourceJobId));
  assert.ok(replacement);
  assert.equal(replacement.manualReplacementSearch, true);
  const { downloadPipelineQueue } = await import("../../backend/services/jobs/queues.ts");
  const queued = downloadPipelineQueue
    .list()
    .find((entry) => entry.payload?.jobId === replacement.id);
  assert.ok(queued?.payload != null);
  assert.equal(queued.payload.manualSelection, true);
  assert.deepEqual(queued.payload.allowedSources, ["deemix"]);
  assert.deepEqual(queued.payload.candidates, [candidate]);
});

test("failed manual replacement handoff leaves the current track intact", () => {
  const tracker = new DownloadTracker({
    enqueuePipeline: () => {
      throw new Error("queue unavailable");
    },
  });
  const sourceJobId = createTrackedJob(
    tracker,
    {
      artistName: "An Artist",
      trackName: "Current Song",
    },
    "replacement-test",
  );
  assert.ok(sourceJobId != null);
  tracker.setDone(sourceJobId, "/aurral/current-song.flac", "Current Album");

  assert.equal(
    tracker.enqueueManualReplacementSelection(sourceJobId, {
      source: "deemix" as const,
      candidate: { raw: { id: "chosen-replacement", title: "Current Song", artist: "An Artist" } },
    }),
    false,
  );
  const sourceJob = tracker.getJob(sourceJobId);
  assert.ok(sourceJob != null);
  assert.equal(sourceJob.status, "done");
  assert.equal(sourceJob.finalPath, "/aurral/current-song.flac");
  assert.equal(tracker.findActiveUpgradeJob(sourceJob), null);
});

test("manual pipeline failures cannot fall back to another source", () => {
  const next = orchestrator.buildNextSourcePayload(
    {
      jobId: "job-1",
      phase: "download",
      manualSelection: true,
      source: "deemix" as const,
      allowedSources: ["deemix"],
    },
    "deemix",
    "download failed",
  );
  assert.equal(next, null);
});

test("unexpected manual download errors fail once instead of entering worker retry", async () => {
  const failures: {
    failedPayload: import("../../backend/services/downloadPipeline.ts").PipelinePayload;
    message: string;
  }[] = [];
  const payload = {
    phase: "search",
    jobId: "job-1",
    source: "ytdlp" as const,
    manualSelection: true,
  };
  await orchestratorWorker.processPipelineJob(payload, {
    processPipelinePayload: async () => {
      throw new Error("selected result failed");
    },
    continuePipeline: async () => {
      throw new Error("must not continue");
    },
    failPipelineJob: async (failedPayload, message) => {
      failures.push({ failedPayload, message });
      return null;
    },
  });
  assert.equal(failures.length, 1);
  assert.equal(failures[0]?.failedPayload, payload);
  assert.match(failures[0].message, /selected result failed/);

  await assert.rejects(
    orchestratorWorker.processPipelineJob(
      { phase: "search", jobId: "job-2", source: "ytdlp" },
      {
        processPipelinePayload: async () => {
          throw new Error("automatic retry");
        },
      },
    ),
    /automatic retry/,
  );
});

test("manual selection overrides the automatic quality floor but still requires classifiable audio", () => {
  dbOps.updateSettings({
    integrations: {},
    qualityProfile: {
      order: ["flac-standard", "mp3-128"],
      enabled: ["flac-standard"],
      cutoff: "flac-standard",
    },
  });
  const parsed = { format: { container: "MPEG", lossless: false, bitrate: 128000 } };
  assert.equal(qualityService.validateParsedQuality(parsed, "track.mp3").valid, false);
  assert.equal(
    qualityService.validateParsedQuality(parsed, "track.mp3", { manualSelection: true }).valid,
    true,
  );
  assert.equal(
    qualityService.validateParsedQuality({ format: {} }, "track.bin", { manualSelection: true })
      .valid,
    false,
  );

  const tracker = trackerModule.downloadTracker;
  const sourceJobId = createTrackedJob(
    tracker,
    { artistName: "An Artist", trackName: "Upgraded Song" },
    "manual-upgrade-test",
  );
  tracker.setDone(sourceJobId, "/aurral/upgraded-song.flac", "Album");
  tracker.updateQuality(sourceJobId, { tier: "flac-standard" });
  assert.equal(
    qualityService.validateParsedQuality(parsed, "track.mp3", {
      upgradeForJobId: sourceJobId,
      manualSelection: false,
    }).valid,
    false,
  );
  assert.equal(
    qualityService.validateParsedQuality(parsed, "track.mp3", {
      upgradeForJobId: sourceJobId,
      manualSelection: true,
    }).valid,
    true,
  );
});

test("manual selection trusts the chosen track identity after technical audio checks", async () => {
  const parsed = audioMetadata({
    common: { title: "Completely Different Title", artist: "Different Artist" },
    format: { container: "MPEG", lossless: false, bitrate: 128000, duration: 180 },
  });
  const validation = await postDownloadValidator.validateDownloadedTrackFile({
    request: { artistName: "Expected Artist", trackName: "Expected Song", durationMs: 240000 },
    candidate: { raw: { id: "manually-selected" } },
    filePath: "selected.mp3",
    source: "deemix" as const,
    options: { manualSelection: true, parseFile: async () => parsed },
  });
  assert.equal(validation.valid, true);
  assert.equal(validation.decision, postDownloadValidator.POST_DOWNLOAD_DECISIONS.VERIFIED);
  assert.equal(validation.manualSelection, true);

  const unreadable = await postDownloadValidator.validateDownloadedTrackFile({
    request: { artistName: "Expected Artist", trackName: "Expected Song" },
    filePath: "broken.mp3",
    source: "deemix" as const,
    options: {
      manualSelection: true,
      parseFile: async () => {
        throw new Error("broken");
      },
    },
  });
  assert.equal(unreadable.valid, false);
});

function selectManualUsenetFile(
  entries: [string, { title: string; trackNumber: number; duration: number }][],
) {
  const parsedByPath = new Map(
    entries.map(([filePath, { title, trackNumber, duration }]) => [
      filePath,
      audioMetadata({
        common: { title, trackNumber },
        format: { container: "MPEG", lossless: false, bitrate: 128000, duration },
      }),
    ]),
  );
  return postDownloadValidator.selectVerifiedDownloadedFile({
    request: { artistName: "Expected Artist", trackName: "Expected Song", trackNumber: 2 },
    filePaths: [...parsedByPath.keys()],
    candidate: { raw: { release: { title: "Selected Album" } } },
    source: "usenet" as const,
    options: {
      manualSelection: true,
      parseFile: async (filePath: string) => {
        const parsed = parsedByPath.get(filePath);
        assert.ok(parsed, `Unexpected file ${filePath}`);
        return parsed;
      },
    },
  });
}

test("manual Usenet releases choose the requested file without rejecting the selected release", async () => {
  const selected = await selectManualUsenetFile([
    ["01 Other Song.mp3", { title: "Other Song", trackNumber: 1, duration: 180 }],
    ["02 Expected Song.mp3", { title: "Expected Song", trackNumber: 2, duration: 200 }],
  ]);
  assert.equal(selected.filePath, "02 Expected Song.mp3");
  assert.equal(selected.validation.valid, true);
});

test("manual Usenet file selection prefers title evidence over a coincidental track number", async () => {
  const selected = await selectManualUsenetFile([
    ["02 Unrelated Song.mp3", { title: "Unrelated Song", trackNumber: 2, duration: 180 }],
    ["Expected Song.mp3", { title: "Expected Song", trackNumber: 7, duration: 200 }],
  ]);
  assert.equal(selected.filePath, "Expected Song.mp3");
  assert.equal(selected.validation.valid, true);
});

test("manual Usenet release fails when none of its files match the requested title", async () => {
  const selected = await selectManualUsenetFile([
    ["02 Unrelated Song.mp3", { title: "Unrelated Song", trackNumber: 2, duration: 180 }],
    ["07 Another Track.mp3", { title: "Another Track", trackNumber: 7, duration: 200 }],
  ]);
  assert.equal(selected.filePath, null);
  assert.ok(selected.validation != null);
  assert.equal(selected.validation.valid, false);
  assert.match(selected.validation.reason ?? "", /does not contain a file matching/i);
});

test("manual search offers Usenet a search text and hands the typed text to it", async () => {
  dbOps.updateSettings({
    integrations: {
      prowlarr: { enabled: true, url: "http://prowlarr.local", apiKey: "prowlarr-key" },
      nzbget: { enabled: true, url: "http://nzbget.local" },
      ytdlp: { enabled: false },
    },
  });
  const search = vi.spyOn(prowlarrClient, "search").mockResolvedValue([]);
  const tracker = trackerModule.downloadTracker;
  const jobId = createTrackedJob(
    tracker,
    { artistName: "Erika Beispiel", trackName: "Nordwind", albumName: "Der Leuchtturm" },
    "manual-test",
  );
  tracker.setFailed(jobId, "Automatic search found nothing");
  const job = trackedJob(tracker, jobId);

  assert.ok(usenetSource.manualInput?.label);
  assert.deepEqual(
    searchService.getManualDownloadSources(job, "missing").find(({ id }) => id === "usenet"),
    {
      id: "usenet",
      label: "Usenet",
      source: "usenet",
      kind: "album",
      defaultQuery: "Erika Beispiel Der Leuchtturm",
      supportsUrl: false,
      input: usenetSource.manualInput,
    },
  );
  for (const input of ["  Der Leuchtturm  ", "   "]) {
    await searchService.createManualMissingSearch({
      job,
      sourceId: "usenet",
      actorId: "user",
      input,
    });
  }

  assert.deepEqual(
    search.mock.calls.map(([query]) => query),
    ["Der Leuchtturm", "Erika Beispiel Der Leuchtturm"],
  );
});

test("manual Soulseek search retains ownership after an uncertain creation response", async () => {
  const { createMockHttpServer } = await import("../helpers/backendTestHarness.ts");
  const { clearDownloadProviderWork, listDownloadProviderWork } =
    await import("../../backend/services/downloadJobs/downloadCancellation.ts");
  let searchId;
  const mock = await createMockHttpServer((req, res) => {
    if (req.method !== "POST") {
      req.resume();
      res.writeHead(502);
      res.end();
      return;
    }
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      searchId = JSON.parse(body).id;
      // Simulate another process clearing the record while creation is in flight.
      clearDownloadProviderWork({ provider: "slskd-search", workId: searchId });
      req.socket.destroy();
    });
  });
  const settings = dbOps.getSettings();
  try {
    dbOps.updateSettings({
      ...settings,
      integrations: {
        ...settings.integrations,
        slskd: { enabled: true, url: mock.url },
      },
    });
    await assert.rejects(
      searchService.createManualMissingSearch({
        job: { id: "manual-owned-job", artistName: "The Band", trackName: "First" },
        sourceId: "slskd",
        actorId: "disposable-user",
        mode: "replacement",
      }),
    );
    const owned = listDownloadProviderWork({
      jobIds: ["manual-owned-job"],
      provider: "slskd-search",
    });
    assert.deepEqual(
      owned.map((work) => work.work_id),
      [searchId],
    );
  } finally {
    dbOps.updateSettings(settings);
    await mock.close();
  }
});

test("manual deemix search falls back to artist aliases and title-only queries when mixed-script search is empty (#2426)", async (t) => {
  const { deemixSource } = await import("../../backend/services/deemixSource.ts");
  const { getDownloadClient } =
    await import("../../backend/services/download/downloadClientSettings.ts");
  const deemix = getDownloadClient("deemix");
  const queries: string[] = [];
  vi.spyOn(deemix, "search").mockImplementation(async (query: string) => {
    queries.push(query);
    if (query === "Grazhdanskaya Oborona Дембельская Лунный переворот") {
      return [
        {
          id: "dz-cover",
          title: "Дембельская (Acoustic Cover)",
          artist: "Random Cover Band",
          album: "Tribute Covers",
          albumId: "dz-alb-cover",
          albumUrl: "https://www.deezer.com/album/cover",
          durationSec: 220,
          url: "https://www.deezer.com/track/cover",
          readable: true,
        },
      ];
    }
    if (query === 'artist:"Grazhdanskaya Oborona" track:"Дембельская"') {
      throw new Error("deemix search timeout");
    }
    if (query === 'artist:"Гражданская Оборона" track:"Дембельская"') {
      return [
        {
          id: "dz-1",
          title: "Дембельская",
          artist: "Гражданская Оборона",
          album: "Лунный переворот",
          albumId: "dz-alb-1",
          albumUrl: "https://www.deezer.com/album/1",
          durationSec: 185,
          url: "https://www.deezer.com/track/1",
          readable: true,
        },
      ];
    }
    return [];
  });
  t.onTestFinished(() => {
    vi.restoreAllMocks();
  });

  const results = await deemixSource.tracks.manualSearch({
    artistName: "Grazhdanskaya Oborona",
    artistAliases: ["Гражданская Оборона"],
    trackName: "Дембельская",
    albumName: "Лунный переворот",
    artistMbid: null,
    albumMbid: null,
    releaseMbid: null,
    trackMbid: null,
    recordingMbidAliases: [],
    releaseYear: "2005",
    durationMs: 185000,
    trackNumber: null,
    discNumber: null,
    albumTrackCount: null,
    albumTrackTitles: [],
    manualReplacementSearch: false,
    upgradeForJobId: null,
  });

  assert.deepEqual(
    results.map((entry) => entry.id),
    ["dz-cover", "dz-1"],
  );
  assert.ok(queries.includes('artist:"Гражданская Оборона" track:"Дембельская"'));
});

test("manual search supports custom queries and ranks Soulseek results before capping", async (t) => {
  dbOps.updateSettings({
    integrations: {
      slskd: { enabled: true, url: "http://slskd.local", apiKey: "key" },
      ytdlp: { enabled: false },
    },
  });
  const { getDownloadClient } =
    await import("../../backend/services/download/downloadClientSettings.ts");
  const slskd = getDownloadClient("slskd");
  const searchSpy = vi.spyOn(slskd, "searchQuery").mockResolvedValue([
    {
      user: "slow-queued",
      file: "Music/Other/01 Random Track.mp3",
      bitRate: 128,
      bitrate: 128,
      bitDepth: null,
      sampleRate: null,
      length: 420,
      size: 3_000_000,
      slots: 0,
      queueLength: 180,
      speed: 20_000,
      extension: "mp3",
      locked: false,
      isLocked: false,
    },
    {
      user: "fast-flac",
      file: "Lossless/Radiohead/OK Computer/02 Paranoid Android.flac",
      bitRate: null,
      bitrate: null,
      bitDepth: 24,
      sampleRate: 96000,
      length: 383,
      size: 85_000_000,
      slots: 1,
      queueLength: 0,
      speed: 2_500_000,
      extension: "flac",
      locked: false,
      isLocked: false,
    },
  ]);
  t.onTestFinished(() => {
    vi.restoreAllMocks();
  });

  const tracker = trackerModule.downloadTracker;
  const jobId = createTrackedJob(
    tracker,
    {
      artistName: "Radiohead",
      trackName: "Paranoid Android",
      albumName: "OK Computer",
      durationMs: 383_000,
    },
    "manual-test",
  );
  tracker.setFailed(jobId, "Automatic search found nothing");
  const job = trackedJob(tracker, jobId);

  const sourceOption = searchService
    .getManualDownloadSources(job, "missing")
    .find(({ id }) => id === "slskd");
  assert.equal(sourceOption?.defaultQuery, "Radiohead Paranoid Android");
  assert.ok(sourceOption?.input);

  const response = await searchService.createManualMissingSearch({
    job,
    sourceId: "slskd",
    actorId: "user-1",
    input: "Paranoid Android 24bit",
  });
  assert.equal(searchSpy.mock.calls[0]?.[0], "Paranoid Android 24bit");
  assert.equal(response.totalFound, 2);
  assert.equal(response.results[0]?.title, "02 Paranoid Android.flac");
  assert.equal(response.results[0]?.format, "FLAC");
  assert.equal(response.results[0]?.qualityRank, 100);
  assert.equal(response.results[0]?.freeSlot, true);
  assert.equal(response.results[0]?.bitDepth, 24);
  assert.equal(response.results[0]?.sampleRate, 96000);
  assert.ok(response.results[0]?.details.includes("24-bit / 96 kHz"));
  assert.ok(response.results[1]?.details.includes("Queue: 180"));
});

test("manual yt-dlp search accepts single YouTube links, rejects playlists/hosts, and merges songs with videos", async (t) => {
  const { ytdlpSource } = await import("../../backend/services/ytdlpSource.ts");
  const { parseYoutubeVideoUrl } = await import("../../backend/services/ytdlpClient.ts");
  const { youtubeSongSearch } = await import("../../backend/services/apiClients/youtube.ts");
  const { getDownloadClient } =
    await import("../../backend/services/download/downloadClientSettings.ts");
  const ytdlp = getDownloadClient("ytdlp");

  assert.deepEqual(parseYoutubeVideoUrl("https://youtu.be/dQw4w9WgXcQ?si=abc"), {
    id: "dQw4w9WgXcQ",
    url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    isMusic: false,
  });
  assert.deepEqual(
    parseYoutubeVideoUrl("https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=RD123"),
    {
      id: "dQw4w9WgXcQ",
      url: "https://music.youtube.com/watch?v=dQw4w9WgXcQ",
      isMusic: true,
    },
  );
  assert.equal(parseYoutubeVideoUrl("https://www.youtube.com/playlist?list=PL123"), null);
  assert.equal(parseYoutubeVideoUrl("https://evil.example/watch?v=dQw4w9WgXcQ"), null);

  const track = {
    artistName: "The Cheetah Girls",
    artistAliases: [],
    trackName: "Cheetah Sisters",
    albumName: "Disney Classics",
    artistMbid: null,
    albumMbid: null,
    releaseMbid: null,
    trackMbid: null,
    recordingMbidAliases: [],
    releaseYear: null,
    durationMs: 187_000,
    trackNumber: null,
    discNumber: null,
    albumTrackCount: null,
    albumTrackTitles: [],
    manualReplacementSearch: false,
    upgradeForJobId: null,
  };

  const lookupSpy = vi.spyOn(ytdlp, "lookupVideo").mockResolvedValue({
    id: "QU8QLHraFk4",
    title: "Cheetah Sisters (Original)",
    url: "https://www.youtube.com/watch?v=QU8QLHraFk4",
    channel: "Disney Music",
    durationSec: 187,
    liveStatus: "",
  });
  const songSpy = vi.spyOn(youtubeSongSearch, "search").mockResolvedValue([
    {
      id: "QU8QLHraFk4",
      title: "Cheetah Sisters",
      artists: ["The Cheetah Girls"],
      album: "The Cheetah Girls",
      durationSec: 187,
      cover: null,
    },
  ]);
  const videoSpy = vi.spyOn(ytdlp, "search").mockResolvedValue([
    {
      id: "QU8QLHraFk4",
      title: "Duplicate Video",
      url: "https://www.youtube.com/watch?v=QU8QLHraFk4",
      channel: "Channel",
      durationSec: 187,
      liveStatus: "",
    },
    {
      id: "AbCdEfGhIjK",
      title: "Cheetah Sisters (Live)",
      url: "https://www.youtube.com/watch?v=AbCdEfGhIjK",
      channel: "Concert Clips",
      durationSec: 210,
      liveStatus: "",
    },
  ]);
  t.onTestFinished(() => {
    vi.restoreAllMocks();
  });

  const fromUrl = await ytdlpSource.tracks.manualSearch(
    track,
    "https://www.youtube.com/watch?v=QU8QLHraFk4&list=RD123",
  );
  assert.equal(lookupSpy.mock.calls[0]?.[0], "https://www.youtube.com/watch?v=QU8QLHraFk4");
  assert.equal(fromUrl.length, 1);
  assert.equal(fromUrl[0]?.id, "QU8QLHraFk4");

  await assert.rejects(
    ytdlpSource.tracks.manualSearch(track, "https://www.youtube.com/playlist?list=PL123"),
    /single YouTube/i,
  );
  await assert.rejects(
    ytdlpSource.tracks.manualSearch(track, "https://evil.example/watch?v=QU8QLHraFk4"),
    /single YouTube/i,
  );

  lookupSpy.mockResolvedValueOnce({
    id: "QU8QLHraFk4",
    title: "Live Stream",
    url: "https://www.youtube.com/watch?v=QU8QLHraFk4",
    channel: "Live",
    durationSec: null,
    liveStatus: "is_live",
  });
  await assert.rejects(
    ytdlpSource.tracks.manualSearch(track, "https://youtu.be/QU8QLHraFk4"),
    /Live streams/i,
  );

  const fromText = await ytdlpSource.tracks.manualSearch(track, "custom query");
  assert.equal(songSpy.mock.calls[0]?.[0], "custom query");
  assert.equal(videoSpy.mock.calls[0]?.[0], "custom query");
  assert.deepEqual(
    fromText.map((entry) => entry.id),
    ["QU8QLHraFk4", "AbCdEfGhIjK"],
  );

  const stored = searchService.storeManualMissingSearch({
    jobId: "yt-job",
    actorId: "user-1",
    sourceOption: { id: "ytdlp", label: "yt-dlp", source: "ytdlp", input: ytdlpSource.manualInput },
    query: "custom query",
    found: fromText.map((raw) => ({ raw, selection: { source: "ytdlp", candidate: { raw } } })),
  });
  assert.equal(stored.results[0]?.previewable, true);
  assert.equal(stored.results[0]?.badge, "YouTube Music");
  assert.equal(stored.results[0]?.externalUrl, "https://music.youtube.com/watch?v=QU8QLHraFk4");
  assert.equal(stored.results[1]?.badge, "YouTube");
  assert.equal(stored.results[1]?.externalUrl, "https://www.youtube.com/watch?v=AbCdEfGhIjK");
});

test("manual deemix search supports custom queries and direct Deezer track links", async (t) => {
  const { deemixSource, parseDeezerTrackUrl } =
    await import("../../backend/services/deemixSource.ts");
  const { getDownloadClient } =
    await import("../../backend/services/download/downloadClientSettings.ts");
  const deemix = getDownloadClient("deemix");

  assert.deepEqual(parseDeezerTrackUrl("https://www.deezer.com/en/track/3135556"), {
    id: "3135556",
    url: "https://www.deezer.com/track/3135556",
  });
  assert.equal(parseDeezerTrackUrl("https://www.deezer.com/album/302127"), null);
  assert.equal(parseDeezerTrackUrl("https://evil.example/track/3135556"), null);

  const searchSpy = vi.spyOn(deemix, "search").mockResolvedValue([
    {
      id: "3135556",
      title: "Harder, Better, Faster, Stronger",
      artist: "Daft Punk",
      album: "Discovery",
      albumId: "302127",
      albumUrl: "https://www.deezer.com/album/302127",
      durationSec: 224,
      url: "https://www.deezer.com/track/3135556",
      readable: true,
    },
  ]);
  t.onTestFinished(() => {
    vi.restoreAllMocks();
  });

  const track = {
    artistName: "Daft Punk",
    artistAliases: [],
    trackName: "Harder Better Faster Stronger",
    albumName: "Discovery",
    artistMbid: null,
    albumMbid: null,
    releaseMbid: null,
    trackMbid: null,
    recordingMbidAliases: [],
    releaseYear: null,
    durationMs: 224_000,
    trackNumber: null,
    discNumber: null,
    albumTrackCount: null,
    albumTrackTitles: [],
    manualReplacementSearch: false,
    upgradeForJobId: null,
  };

  const results = await deemixSource.tracks.manualSearch(track, "Discovery Stronger");
  assert.equal(searchSpy.mock.calls.length, 1);
  assert.equal(searchSpy.mock.calls[0]?.[0], "Discovery Stronger");
  assert.equal(results[0]?.id, "3135556");

  await assert.rejects(
    deemixSource.tracks.manualSearch(track, "https://www.deezer.com/album/302127"),
    /single Deezer track link/i,
  );

  const stored = searchService.storeManualMissingSearch({
    jobId: "dz-job",
    actorId: "user-1",
    sourceOption: {
      id: "deemix",
      label: "deemix",
      source: "deemix",
      input: deemixSource.manualInput,
    },
    query: "Discovery Stronger",
    found: results.map((raw) => ({ raw, selection: { source: "deemix", candidate: { raw } } })),
  });
  assert.equal(stored.results[0]?.previewable, true);
  assert.equal(stored.results[0]?.externalUrl, "https://www.deezer.com/track/3135556");
});

test("manual qBittorrent search takes free text, skips auto filters, and returns release metadata", async (t) => {
  dbOps.updateSettings({
    integrations: {
      prowlarr: { enabled: true, url: "http://prowlarr.local", apiKey: "prowlarr-key" },
      qbittorrent: { enabled: true, url: "http://qbit.local" },
      ytdlp: { enabled: false },
    },
    qualityProfile: {
      order: ["flac-hires"],
      enabled: ["flac-hires"],
      cutoff: "flac-hires",
    },
  });
  vi.spyOn(prowlarrClient, "getEnabledTorrentIndexers").mockResolvedValue([
    {
      id: 7,
      name: "RED",
      protocol: "torrent",
      enabled: true,
      enabledInProwlarr: true,
      supportsSearch: true,
      musicSearch: true,
      categories: [3000],
      priority: 10,
    },
  ]);
  const searchSpy = vi.spyOn(prowlarrClient, "search").mockResolvedValue([
    {
      guid: "magnet:?xt=urn:btih:dead000",
      title: "Glass Coast - Lowlands (2024) [MP3 320]",
      size: 110_000_000,
      files: 10,
      grabs: 5,
      publishDate: null,
      downloadUrl: "",
      magnetUrl: "magnet:?xt=urn:btih:dead000",
      indexerId: 7,
      indexer: "RED",
      protocol: "torrent",
      categories: [3000],
      seeders: 0,
    },
    {
      guid: "magnet:?xt=urn:btih:live111",
      title: "Glass Coast - Lowlands (Deluxe) (2024) [FLAC 24bit]",
      size: 620_000_000,
      files: 14,
      grabs: 42,
      publishDate: null,
      downloadUrl: "http://prowlarr.local/download?apikey=secret",
      magnetUrl: "",
      indexerId: 7,
      indexer: "RED",
      protocol: "torrent",
      categories: [3000],
      seeders: 14,
    },
  ]);
  t.onTestFinished(() => {
    vi.restoreAllMocks();
  });

  const tracker = trackerModule.downloadTracker;
  const jobId = createTrackedJob(
    tracker,
    {
      artistName: "Glass Coast",
      trackName: "Tide",
      albumName: "Lowlands",
      albumMbid: "alb-1",
      requestGroupId: "grp-1",
    },
    "manual-test",
  );
  const siblingId = createTrackedJob(
    tracker,
    {
      artistName: "Glass Coast",
      trackName: "Dune",
      albumName: "Lowlands",
      albumMbid: "alb-1",
      requestGroupId: "grp-1",
    },
    "manual-test",
  );
  tracker.setFailed(jobId, "Automatic search found nothing");
  tracker.setFailed(siblingId, "Automatic search found nothing");
  const job = trackedJob(tracker, jobId);

  assert.equal(searchService.countSiblingFailedAlbumTracks(job, "missing"), 1);
  assert.equal(searchService.countSiblingFailedAlbumTracks(job, "replacement"), 0);

  const response = await searchService.createManualMissingSearch({
    job,
    sourceId: "qbittorrent",
    actorId: "user-1",
    input: "Lowlands Deluxe",
  });
  assert.equal(searchSpy.mock.calls[0]?.[0], "Lowlands Deluxe");
  assert.equal(response.results.length, 2);
  assert.equal(response.results[0]?.title, "Glass Coast - Lowlands (Deluxe) (2024) [FLAC 24bit]");
  assert.equal(response.results[0]?.seeders, 14);
  assert.equal(response.results[0]?.indexer, "RED");
  assert.equal(response.results[0]?.sizeBytes, 620_000_000);
  assert.equal(response.results[0]?.qualityRank, 100);
  // Raw indexer URLs carrying credentials must never leak to clients.
  assert.equal(JSON.stringify(response).includes("apikey=secret"), false);
  // Zero-seeder torrents stay visible after seeded ones.
  assert.equal(response.results[1]?.seeders, 0);
  assert.equal(response.results[1]?.format, "MP3");
});
