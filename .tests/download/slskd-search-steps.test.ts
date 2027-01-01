import { candidateFile, createTrackedJob, isStepFrom, trackedJob } from "./fixtures.ts";
import { test, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  createMockHttpServer,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";
import { requireFixture } from "../playlists/fixtures.ts";

const [
  state,
  { db },
  { dbOps },
  { downloadTracker, DownloadTracker },
  { getDownloadClient },
  { processPipelinePayload },
  { processSystemTask },
  { downloadWorker },
  { cancelDownloadJob },
] = await setupIsolatedBackend(
  "slskd-search-steps",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/download/downloadClientSettings.ts"),
  () => import("../../backend/services/downloadPipeline.ts"),
  () => import("../../backend/services/systemTaskWorker.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
  () => import("../../backend/services/downloadJobs/downloadCancellation.ts"),
);

afterAll(() => cleanupIsolatedState(state));

dbOps.updateSettings({
  ...dbOps.getSettings(),
  integrations: {
    slskd: { enabled: true, url: "http://127.0.0.1:9" },
  },
});
const client = getDownloadClient("slskd");

function folderResponses(artist: string, album: string, titles: string[]) {
  return ["one", "two", "three"].map((username) => ({
    username,
    hasFreeUploadSlot: true,
    uploadSpeed: 500000,
    files: titles.map((title, index) => ({
      filename: `Music\\${artist}\\${album}\\0${index + 1} - ${title}.flac`,
      size: 30000000,
      length: 200,
    })),
  }));
}

type SlskdSearch = Awaited<ReturnType<typeof client.getSearch>>;
type PipelinePayload = Parameters<typeof processPipelinePayload>[0];

function mockSearch(t: import("vite-plus/test").TestContext, searches: SlskdSearch[]) {
  let searchCount = 0;
  const created = vi.spyOn(client, "createSearch").mockImplementation(async (query, options) => {
    const id = `search-${++searchCount}`;
    options?.onSearchCreated?.(id);
    return { id, searchText: query };
  });
  const polled = vi.spyOn(client, "getSearch").mockImplementation(async () => {
    const next = searches.shift();
    assert.ok(next != null, "Unexpected extra search poll");
    return next;
  });
  vi.spyOn(client, "deleteSearch").mockImplementation(async () => true);
  vi.spyOn(client, "cleanupAfterRun").mockImplementation(async () => ({
    searchesRemoved: 0,
    transfersRemoved: 0,
    downloadsRemoved: false,
    cleanedSearchIds: [],
  }));
  return { created, polled };
}

async function runToDownload(payload: PipelinePayload) {
  let next: Awaited<ReturnType<typeof processPipelinePayload>> = payload;
  const phases: (string | undefined)[] = [];
  while (next?.phase === "search") {
    next = await processPipelinePayload(next);
    phases.push(next?.phase);
  }
  return { next, phases };
}

test("a Soulseek search advances one poll per pipeline step", async (t) => {
  const responses = folderResponses("Step Band", "Step Album", ["Song"]);
  const { created, polled } = mockSearch(t, [
    { state: "InProgress", responses: [] },
    { state: "Completed, Succeeded", fileCount: 3, responses },
  ]);
  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "Step Band", trackName: "Song", durationMs: 200000 },
    "library",
  );

  const first = await processPipelinePayload({ phase: "search", source: "slskd", jobId });
  assert.ok(isStepFrom(first, "slskd"));
  assert.equal(first.phase, "search");
  assert.equal(first.activeSearch!.id, "search-1");
  assert.ok(first.delaySeconds != null);
  assert.ok(first.delaySeconds >= 1);
  assert.equal(polled.mock.calls.length, 0);

  const second = await processPipelinePayload(first);
  assert.ok(second != null);
  assert.equal(second.phase, "search");
  assert.equal(polled.mock.calls.length, 1);

  const third = await processPipelinePayload(second);
  assert.ok(isStepFrom(third, "slskd"));
  assert.equal(third.phase, "download");
  assert.equal(third.activeSearch, null);
  assert.equal(created.mock.calls.length, 1);
  assert.ok(third.candidates != null);
  assert.ok(third.candidates.length > 0);
});

test("a Soulseek search that slskd keeps queued past five minutes waits for it to run", async (t) => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  const responses = folderResponses("Queued Band", "Queued Album", ["Song"]);
  let running = false;
  const { created } = mockSearch(t, []);
  vi.spyOn(client, "getSearch").mockImplementation(async () =>
    running
      ? { state: "Completed, Succeeded", fileCount: 3, responses }
      : { state: "Queued", responses: [] },
  );
  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "Queued Band", trackName: "Song", durationMs: 200000 },
    "library",
  );

  const started = await processPipelinePayload({ phase: "search", source: "slskd", jobId });
  assert.ok(isStepFrom(started, "slskd"));
  const queuedAt = Date.now();
  vi.advanceTimersByTime(30000);
  let next = started;
  while (Date.now() - queuedAt < 10 * 60 * 1000) {
    assert.ok(next.delaySeconds != null);
    vi.advanceTimersByTime(next.delaySeconds * 1000);
    const advanced = await processPipelinePayload(next);
    assert.ok(isStepFrom(advanced, "slskd"));
    next = advanced;
    assert.equal(next.phase, "search");
    assert.equal(next.activeSearch?.id, started.activeSearch!.id);
  }
  assert.equal(created.mock.calls.length, 1);
  assert.notEqual(trackedJob(downloadTracker, jobId).status, "failed");

  running = true;
  assert.ok(next.delaySeconds != null);
  vi.advanceTimersByTime(next.delaySeconds * 1000);
  const ran = await processPipelinePayload(next);
  assert.ok(isStepFrom(ran, "slskd"));
  assert.equal(ran.phase, "download");
  assert.equal(created.mock.calls.length, 1);
  assert.ok(ran.candidates != null);
  assert.match(candidateFile(ran.candidates[0]), /Queued Album\\01 - Song\.flac$/);
});

test("a Soulseek search slskd never starts is deleted after fifteen minutes and the job says why", async (t) => {
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: { ...settings.integrations, ytdlp: { enabled: false } },
  });
  t.onTestFinished(() => dbOps.updateSettings(settings));
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  const { created } = mockSearch(t, []);
  vi.spyOn(client, "getSearch").mockImplementation(async () => ({
    state: "Queued",
    responses: [],
  }));
  const deleted = vi.spyOn(client, "deleteSearch").mockImplementation(async () => true);
  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "Stuck Band", trackName: "Song", albumName: "Stuck Album", durationMs: 200000 },
    "library",
  );

  const started = await processPipelinePayload({ phase: "search", source: "slskd", jobId });
  assert.ok(isStepFrom(started, "slskd"));
  assert.ok(started.searchQueries!.length > 1);
  const queuedAt = Date.now();
  let next: Awaited<ReturnType<typeof processPipelinePayload>> = started;
  let steps = 0;
  while (isStepFrom(next, "slskd") && next.phase === "search" && steps < 1000) {
    assert.ok(next.delaySeconds != null);
    if (next.activeSearch?.queued) assert.equal(next.delaySeconds, 2);
    if (next.activeSearch) assert.equal(next.activeSearch.id, "search-1");
    vi.advanceTimersByTime(next.delaySeconds * 1000);
    next = await processPipelinePayload(next);
    steps += 1;
  }
  assert.equal(next, null);
  assert.equal(
    trackedJob(downloadTracker, jobId).error,
    "Soulseek: slskd didn't start the search within 15 minutes",
  );
  const heldFor = Date.now() - queuedAt;
  assert.ok(heldFor >= 15 * 60 * 1000, `gave up after ${heldFor}ms`);
  assert.ok(heldFor < 16 * 60 * 1000, `held the search slot for ${heldFor}ms`);
  assert.equal(created.mock.calls.length, 1);
  assert.ok(deleted.mock.calls.some(([id]) => id === "search-1"));
});

test("a Soulseek search that starts running just before its monitor is rebuilt keeps its results", async (t) => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  const responses = folderResponses("Late Band", "Late Album", ["Song"]);
  const createdAt = Date.now();
  const { created } = mockSearch(t, []);
  vi.spyOn(client, "getSearch").mockImplementation(async () => {
    const elapsed = Date.now() - createdAt;
    if (elapsed < 9 * 60 * 1000 + 50000) return { state: "Queued", responses: [] };
    if (elapsed < 10 * 60 * 1000 + 30000)
      return { state: "InProgress", fileCount: 3, responses: [] };
    return { state: "Completed, Succeeded", fileCount: 3, responses };
  });
  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "Late Band", trackName: "Song", durationMs: 200000 },
    "library",
  );

  let next = await processPipelinePayload({ phase: "search", source: "slskd", jobId });
  assert.ok(next != null);
  while (next?.phase === "search" && Date.now() - createdAt < 15 * 60 * 1000) {
    assert.ok(next.delaySeconds != null);
    vi.advanceTimersByTime(next.delaySeconds * 1000);
    next = await processPipelinePayload(next);
  }
  assert.ok(next != null);
  assert.equal(next.phase, "download");
  assert.equal(created.mock.calls.length, 1);
  assert.ok(isStepFrom(next, "slskd"));
  assert.ok(next.candidates != null);
  assert.match(candidateFile(next.candidates[0]), /Late Album\\01 - Song\.flac$/);
});

test("tracks from one album reuse the album search", async (t) => {
  const responses = folderResponses("Shared Band", "Shared Album", ["First", "Second"]);
  const { created } = mockSearch(t, [{ state: "Completed, Succeeded", fileCount: 6, responses }]);
  const [first, second] = ["First", "Second"].map((trackName, index) =>
    createTrackedJob(
      downloadTracker,
      {
        artistName: "Shared Band",
        albumName: "Shared Album",
        trackName,
        trackNumber: index + 1,
        durationMs: 200000,
        albumTrackTitles: ["First", "Second"],
      },
      "library",
    ),
  );

  const firstResult = await runToDownload({
    phase: "search",
    source: "slskd",
    jobId: requireFixture(first),
  });
  assert.equal(firstResult.next?.phase, "download");
  const secondResult = await runToDownload({
    phase: "search",
    source: "slskd",
    jobId: requireFixture(second),
  });
  assert.ok(isStepFrom(secondResult.next, "slskd"));
  assert.equal(secondResult.next.phase, "download");
  assert.equal(created.mock.calls.length, 1);
  assert.ok(secondResult.next.candidates != null);
  assert.match(candidateFile(secondResult.next.candidates[0]), /Second\.flac$/);
});

test("a search cancelled while slskd answers leaves nothing for the next track to reuse", async (t) => {
  const responses = folderResponses("Dropped Band", "Dropped Album", ["Song"]);
  const { created } = mockSearch(t, []);
  const track = { artistName: "Dropped Band", trackName: "Song", durationMs: 200000 };
  const [dropped, wanted] = ["library", "library"].map((playlist) =>
    createTrackedJob(downloadTracker, track, playlist),
  );
  assert.ok(dropped && wanted);
  const polled = vi.spyOn(client, "getSearch").mockImplementationOnce(async () => {
    cancelDownloadJob(dropped);
    return { state: "Completed, Succeeded", fileCount: 3, responses };
  });
  const started = await processPipelinePayload({
    phase: "search",
    source: "slskd",
    jobId: dropped,
  });
  assert.ok(started);
  assert.equal(await processPipelinePayload(started), null);

  polled.mockImplementation(async () => ({
    state: "Completed, Succeeded",
    fileCount: 3,
    responses,
  }));
  const { next } = await runToDownload({ phase: "search", source: "slskd", jobId: wanted });
  assert.equal(next?.phase, "download");
  assert.deepEqual(
    created.mock.calls.map(([query]) => query),
    [created.mock.calls[0]?.[0], created.mock.calls[0]?.[0]],
  );
});

test("a failed Soulseek poll moves on to the next query", async () => {
  let searchCount = 0;
  const created = vi.spyOn(client, "createSearch").mockImplementation(async (query, options) => {
    const id = `failing-${++searchCount}`;
    options?.onSearchCreated?.(id);
    return { id, searchText: query };
  });
  vi.spyOn(client, "getSearch").mockImplementation(async () => {
    throw new Error("slskd restarted");
  });
  vi.spyOn(client, "deleteSearch").mockImplementation(async () => true);
  vi.spyOn(client, "cleanupAfterRun").mockImplementation(async () => ({
    searchesRemoved: 0,
    transfersRemoved: 0,
    downloadsRemoved: false,
    cleanedSearchIds: [],
  }));
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Failing Band",
      trackName: "Lost Song",
      albumName: "Lost Album",
      durationMs: 200000,
    },
    "library",
  );

  const first = await processPipelinePayload({ phase: "search", source: "slskd", jobId });
  assert.ok(isStepFrom(first, "slskd"));
  const second = await processPipelinePayload(first);
  assert.ok(isStepFrom(second, "slskd"));
  assert.equal(second.phase, "search");
  assert.equal(second.searchQueryIndex, 1);
  assert.notEqual(second.activeSearch!.query, first.activeSearch!.query);
  assert.equal(created.mock.calls.length, 2);
});

test("a search step that stopped the downloads worker twice gives up on that source", async (t) => {
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: { ...settings.integrations, ytdlp: { enabled: false } },
  });
  t.onTestFinished(() => dbOps.updateSettings(settings));
  const { polled } = mockSearch(t, [{ state: "InProgress", responses: [] }]);
  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "Hanging Band", trackName: "Heavy Song", durationMs: 200000 },
    "library",
  );

  const started = await processPipelinePayload({ phase: "search", jobId, workerExits: 1 });
  assert.ok(isStepFrom(started, "slskd"));
  assert.equal(started.workerExits, 1);
  const polling = await processPipelinePayload(started);
  assert.ok(isStepFrom(polling, "slskd"));
  assert.equal(polling.workerExits, 1);
  assert.equal(polled.mock.calls.length, 1);

  assert.equal(await processPipelinePayload({ ...polling, workerExits: 2 }), null);
  assert.equal(polled.mock.calls.length, 1);
  const failed = trackedJob(downloadTracker, jobId);
  assert.equal(failed.status, "failed");
  assert.match(String(failed.error), /stopped twice/);
});

test("a running search keeps going after a restart lost the queries before it", async (t) => {
  const responses = folderResponses("Kept Band", "Kept Album", ["Kept Song"]);
  const { created } = mockSearch(t, [
    { state: "Completed, Succeeded", fileCount: 3, responses },
    { state: "Completed, Succeeded", fileCount: 0, responses: [] },
  ]);
  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "Kept Band", trackName: "Kept Song", durationMs: 200000 },
    "library",
  );

  const next = await processPipelinePayload({
    phase: "search",
    source: "slskd",
    jobId,
    searchQueries: ["kept band kept song lost", "kept band kept song running"],
    searchQueryIndex: 1,
    searchIds: ["lost-search", "running-search"],
    activeSearch: {
      id: "running-search",
      query: "kept band kept song running",
      startedAt: Date.now(),
    },
  });

  assert.ok(isStepFrom(next, "slskd"));
  assert.equal(next.phase, "download");
  assert.equal(created.mock.calls.length, 0);
  assert.ok(next.candidates != null);
  assert.match(candidateFile(next.candidates[0]), /Kept Album\\01 - Kept Song\.flac$/);

  // Results that expired from the cache, as when many tracks wait their turn,
  // are not searched again, so every search reaches its last query.
  const emptyJobId = createTrackedJob(
    downloadTracker,
    { artistName: "Kept Band", trackName: "Rare Song", durationMs: 200000 },
    "library",
  );
  const onward = await processPipelinePayload({
    phase: "search",
    source: "slskd",
    jobId: emptyJobId,
    searchQueries: ["kept band rare song lost", "kept band rare song running", "rare song next"],
    searchQueryIndex: 1,
    searchIds: ["lost-search", "rare-running-search"],
    activeSearch: {
      id: "rare-running-search",
      query: "kept band rare song running",
      startedAt: Date.now(),
    },
  });

  assert.ok(isStepFrom(onward, "slskd"));
  assert.equal(onward.searchQueryIndex, 2);
  assert.deepEqual(
    created.mock.calls.map(([query]) => query),
    ["rare song next"],
  );
});

test("a Soulseek search stops trying wildcard artist queries once a plain query returns files", async (t) => {
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: { ...settings.integrations, ytdlp: { enabled: false } },
  });
  t.onTestFinished(() => dbOps.updateSettings(settings));
  const unrelated = folderResponses("Other Artist", "Other Album", ["Other Song"]);
  const { created } = mockSearch(
    t,
    Array.from({ length: 6 }, () => ({
      state: "Completed, Succeeded",
      fileCount: unrelated.length,
      responses: unrelated,
    })),
  );
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Wildcard Band",
      trackName: "Plain Song",
      albumName: "Plain Album",
      durationMs: 200000,
    },
    "library",
  );

  await runToDownload({ phase: "search", source: "slskd", jobId });

  assert.deepEqual(
    created.mock.calls.map(([query]) => query),
    [
      "Wildcard Band Plain Album",
      "Wildcard Band Plain Song",
      "Plain Album Plain Song",
      "Plain Album",
    ],
  );
});

test("a Soulseek search still asks for the wildcard track query when only a wildcard album query returned files", async (t) => {
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: { ...settings.integrations, ytdlp: { enabled: false } },
  });
  t.onTestFinished(() => dbOps.updateSettings(settings));
  const unrelated = folderResponses("Other Artist", "Other Album", ["Other Song"]);
  const { created } = mockSearch(t, [
    { state: "Completed, Succeeded", fileCount: 0, responses: [] },
    { state: "Completed, Succeeded", fileCount: 0, responses: [] },
    { state: "Completed, Succeeded", fileCount: unrelated.length, responses: unrelated },
    { state: "Completed, Succeeded", fileCount: 0, responses: [] },
    { state: "Completed, Succeeded", fileCount: 0, responses: [] },
    { state: "Completed, Succeeded", fileCount: 0, responses: [] },
  ]);
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Screened Band",
      trackName: "Hidden Song",
      albumName: "Filtered Album",
      durationMs: 200000,
    },
    "library",
  );

  await runToDownload({ phase: "search", source: "slskd", jobId });

  assert.deepEqual(
    created.mock.calls.map(([query]) => query),
    [
      "Screened Band Filtered Album",
      "Screened Band Hidden Song",
      "*creened *and Filtered Album",
      "*creened *and Hidden Song",
      "Filtered Album Hidden Song",
      "Filtered Album",
    ],
  );
});

async function startSoulseek(t: import("vite-plus/test").TestContext) {
  const soulseek: {
    loggedIn: boolean;
    searches: { id: string }[];
    cancelled: string[];
    enqueues: string[];
    deleted: string[];
    transferState: string;
    holdDelete: ((reply: (status: number) => void) => void) | null;
  } = {
    loggedIn: false,
    searches: [],
    cancelled: [],
    enqueues: [],
    deleted: [],
    transferState: "InProgress",
    holdDelete: null,
  };
  const loggedOut = (action: string) =>
    `The server connection must be connected and logged in to ${action} (currently: Connected, LoggingIn)`;
  const server = await createMockHttpServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const send = (status: number, data: string | object) => {
        res.writeHead(status, {
          "content-type": typeof data === "string" ? "text/plain" : "application/json",
        });
        res.end(typeof data === "string" ? data : JSON.stringify(data));
      };
      if (req.method === "GET" && req.url === "/api/v0/application") {
        return send(200, {
          server: soulseek.loggedIn
            ? { state: "Connected, LoggedIn", isConnected: true, isLoggedIn: true }
            : { state: "Connected, LoggingIn", isConnected: true, isLoggedIn: false },
        });
      }
      if (req.method === "GET" && req.url === "/api/v0/options") {
        return send(200, { directories: { downloads: "/downloads" } });
      }
      if (req.method === "POST" && req.url === "/api/v0/searches") {
        if (!soulseek.loggedIn) return send(409, loggedOut("perform a search"));
        soulseek.searches.push(JSON.parse(body));
        return send(200, { id: JSON.parse(body).id });
      }
      assert.ok(req.url != null);
      if (req.url.startsWith("/api/v0/searches/")) {
        const id = req.url.split("?")[0]!.split("/").pop()!;
        const search = soulseek.searches.find((entry) => entry.id === id);
        if (!search) return send(404, "");
        if (req.method === "PUT") {
          soulseek.cancelled.push(id);
          return send(200, "");
        }
        if (req.method === "GET") {
          const cancelled = soulseek.cancelled.includes(id);
          return send(200, {
            state: cancelled ? "Completed, Cancelled" : "Queued",
            endedAt: cancelled ? new Date().toISOString() : null,
          });
        }
      }
      if (req.method === "POST" && req.url.startsWith("/api/v0/transfers/downloads/")) {
        if (!soulseek.loggedIn) return send(500, loggedOut("fetch user endpoint"));
        assert.ok(req.url != null);
        soulseek.enqueues.push(decodeURIComponent(req.url.split("/").pop()!));
        return send(201, { enqueued: [{ id: "transfer-1" }], failed: [] });
      }
      assert.ok(req.url != null);
      if (req.method === "GET" && req.url.startsWith("/api/v0/transfers/downloads/")) {
        assert.ok(req.url != null);
        return send(200, { id: req.url.split("/").pop(), state: soulseek.transferState });
      }
      if (req.method === "DELETE" && soulseek.holdDelete) {
        const hold = soulseek.holdDelete;
        soulseek.holdDelete = null;
        return hold((status) => send(status, ""));
      }
      if (req.method === "DELETE") assert.ok(req.url != null);
      if (req.method === "DELETE") soulseek.deleted.push(requireFixture(req.url.split("?")[0]));
      assert.ok(req.url != null);
      if (req.method === "GET" && req.url.startsWith("/api/v0/events")) return send(200, []);
      return send(404, "");
    });
  });
  const originalSettings = dbOps.getSettings();
  resetDatabase(db);
  dbOps.updateSettings({
    ...originalSettings,
    integrations: {
      ...originalSettings.integrations,
      slskd: { enabled: true, url: server.url },
      prowlarr: { enabled: true, url: "http://127.0.0.1:9", apiKey: "disposable" },
      nzbget: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  t.onTestFinished(async () => {
    dbOps.updateSettings(originalSettings);
    await server.close();
  });
  return soulseek;
}

function soulseekCandidate(user: string) {
  return {
    raw: { user, file: "Music\\Waiting Band\\Waiting Album\\01 - Song.flac", size: 30000000 },
  };
}

function transferHistoryCount() {
  return db
    .prepare<unknown[], { count: number }>("SELECT COUNT(*) AS count FROM slskd_transfer_history")
    .get()!.count;
}

test("a download waits while Soulseek logs in instead of skipping or blaming peers", async (t) => {
  const soulseek = await startSoulseek(t);
  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "Waiting Band", trackName: "Song" },
    "library",
  );
  const candidates = ["first-peer", "second-peer", "third-peer"].map(soulseekCandidate);

  const held = await processPipelinePayload({
    phase: "download",
    source: "slskd",
    jobId,
    candidates,
    candidateIndex: 0,
  });
  assert.ok(held != null);
  assert.equal(held.phase, "download");
  assert.equal(held.candidateIndex, 0);
  assert.ok(held.delaySeconds != null);
  assert.ok(held.delaySeconds > 0);
  assert.equal(transferHistoryCount(), 0);

  assert.ok(held.delaySeconds != null);
  vi.advanceTimersByTime(held.delaySeconds * 1000);
  const stillHeld = await processPipelinePayload(held);
  assert.ok(stillHeld != null);
  assert.equal(stillHeld.candidateIndex, 0);
  assert.equal(transferHistoryCount(), 0);
  assert.notEqual(trackedJob(downloadTracker, jobId).status, "failed");

  soulseek.loggedIn = true;
  assert.ok(stillHeld.delaySeconds != null);
  vi.advanceTimersByTime(stillHeld.delaySeconds * 1000);
  const resumed = await processPipelinePayload(stillHeld);
  assert.ok(resumed != null);
  assert.equal(resumed.phase, "poll");
  assert.deepEqual(soulseek.enqueues, ["first-peer"]);
});

test("a search refused while Soulseek logs in waits and resumes after login", async (t) => {
  const soulseek = await startSoulseek(t);
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Waiting Band",
      trackName: "Song",
      albumName: "Waiting Album",
      durationMs: 200000,
    },
    "library",
  );

  const held = await processPipelinePayload({ phase: "search", source: "slskd", jobId });
  assert.ok(held != null);
  assert.equal(held.phase, "search");
  assert.equal(held.source, "slskd");
  assert.ok(held.delaySeconds != null);
  assert.ok(held.delaySeconds > 0);
  assert.equal(trackedJob(downloadTracker, jobId).status, "downloading");

  assert.ok(held.delaySeconds != null);
  vi.advanceTimersByTime(held.delaySeconds * 1000);
  const stillHeld = await processPipelinePayload(held);
  assert.ok(stillHeld != null);
  assert.equal(stillHeld.phase, "search");
  assert.equal(soulseek.searches.length, 0);

  soulseek.loggedIn = true;
  assert.ok(stillHeld.delaySeconds != null);
  vi.advanceTimersByTime(stillHeld.delaySeconds * 1000);
  const resumed = await processPipelinePayload(stillHeld);
  assert.ok(isStepFrom(resumed, "slskd"));
  assert.equal(resumed.phase, "search");
  assert.equal(soulseek.searches.length, 1);
  assert.equal(resumed.activeSearch!.query, held.searchQueries![0]);
});

test("a transfer that fails while Soulseek logs in is retried from the same peer after login", async (t) => {
  const soulseek = await startSoulseek(t);
  soulseek.loggedIn = true;
  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "Waiting Band", trackName: "Song" },
    "library",
  );
  const polling = await processPipelinePayload({
    phase: "download",
    source: "slskd",
    jobId,
    candidateIndex: 0,
    candidateRetryCounts: { 0: 0 },
    candidates: ["first-peer", "second-peer"].map(soulseekCandidate),
  });
  assert.ok(polling != null);
  assert.equal(polling.phase, "poll");

  soulseek.loggedIn = false;
  soulseek.transferState = "Completed, Errored";
  const held = await processPipelinePayload(polling);
  assert.ok(isStepFrom(held, "slskd"));
  assert.equal(held.phase, "download");
  assert.equal(held.candidateIndex, 0);
  assert.deepEqual(held.candidateRetryCounts, { 0: 0 });
  assert.equal(transferHistoryCount(), 0);
  assert.deepEqual(soulseek.deleted, ["/api/v0/transfers/downloads/first-peer/transfer-1"]);

  soulseek.loggedIn = true;
  assert.ok(held.delaySeconds != null);
  vi.advanceTimersByTime(held.delaySeconds * 1000);
  const resumed = await processPipelinePayload(held);
  assert.ok(resumed != null);
  assert.equal(resumed.phase, "poll");
  assert.equal(resumed.candidateIndex, 0);
  assert.deepEqual(soulseek.enqueues, ["first-peer", "first-peer"]);
  assert.equal(transferHistoryCount(), 0);
});

async function startUpgradeSearch(artistName: string) {
  const doneId = createTrackedJob(
    downloadTracker,
    { artistName, trackName: "Song", albumName: "Restart Album", durationMs: 200000 },
    "library",
  );
  assert.ok(doneId != null);
  downloadTracker.setDone(doneId, `/library/${artistName}/Restart Album/01 - Song.mp3`);
  const upgradeId = downloadTracker.addUpgradeJob(trackedJob(downloadTracker, doneId));
  assert.ok(upgradeId != null);
  const searching = await processPipelinePayload({
    phase: "search",
    source: "slskd",
    jobId: upgradeId,
    upgradeForJobId: doneId,
  });
  return { doneId, upgradeId, searching };
}

function trackedSlskdSearchIds() {
  return db
    .prepare<
      unknown[],
      { work_id: import("../../backend/db/rows.ts").DownloadProviderWorkRow["work_id"] }
    >("SELECT work_id FROM download_provider_work WHERE provider = 'slskd-search' ORDER BY work_id")
    .all()
    .map((row) => row.work_id);
}

test("a restart that drops an orphaned upgrade deletes the upgrade's running search from slskd", async (t) => {
  const soulseek = await startSoulseek(t);
  soulseek.loggedIn = true;
  const { doneId, upgradeId, searching } = await startUpgradeSearch("Restart Band");
  assert.ok(isStepFrom(searching, "slskd"));
  const searchId = searching.activeSearch!.id;
  const trackedSearches = () =>
    db
      .prepare<unknown[], { count: number }>(
        "SELECT COUNT(*) AS count FROM download_provider_work WHERE work_id = ?",
      )
      .get(searchId)!.count;
  assert.deepEqual(
    soulseek.searches.map((search) => search.id),
    [searchId],
  );
  assert.equal(trackedSearches(), 1);

  downloadTracker.resetDownloadingToPending();
  downloadTracker.removeJob(doneId);
  const restarted = new DownloadTracker();
  assert.equal(restarted.getJob(upgradeId), null);

  assert.equal(await processPipelinePayload(searching), null);
  assert.deepEqual(soulseek.cancelled, [searchId]);
  assert.deepEqual(soulseek.deleted, [`/api/v0/searches/${searchId}`]);
  assert.equal(trackedSearches(), 0);
});

test("after a restart Aurral resumes downloads first, then deletes only its slskd searches whose jobs no longer exist", async (t) => {
  const soulseek = await startSoulseek(t);
  soulseek.loggedIn = true;
  const { doneId: orphanSourceId, searching: dropped } = await startUpgradeSearch("Orphan Band");
  vi.advanceTimersByTime(5000);
  const liveId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Live Band",
      trackName: "Live Song",
      albumName: "Live Album",
      durationMs: 200000,
    },
    "library",
  );
  const live = await processPipelinePayload({ phase: "search", source: "slskd", jobId: liveId });
  assert.ok(isStepFrom(live, "slskd"));
  assert.equal(soulseek.searches.length, 2);

  downloadTracker.resetDownloadingToPending();
  downloadTracker.removeJob(orphanSourceId);
  new DownloadTracker();
  const workerStarts = vi.spyOn(downloadWorker, "start").mockImplementation(async () => {});
  const heldDelete = new Promise<(status: number) => void>((resolve) => {
    soulseek.holdDelete = resolve;
  });
  const startup = processSystemTask({ kind: "flow-startup-check" });
  const respond = await Promise.race([
    heldDelete,
    startup.then(
      () => null,
      () => null,
    ),
  ]);
  assert.ok(respond, "slskd never received a delete for the dropped upgrade's search");
  assert.equal(
    workerStarts.mock.calls.length,
    1,
    "the download worker must start before Aurral waits on slskd",
  );
  respond(503);
  await assert.rejects(startup, { message: "Could not cancel slskd work" });
  assert.ok(isStepFrom(dropped, "slskd"));
  assert.deepEqual(
    trackedSlskdSearchIds(),
    [dropped.activeSearch!.id, live.activeSearch!.id].sort(),
  );

  await processSystemTask({ kind: "flow-startup-check" });
  assert.ok(isStepFrom(dropped, "slskd"));
  assert.deepEqual(soulseek.deleted, [`/api/v0/searches/${dropped.activeSearch!.id}`]);
  assert.deepEqual(trackedSlskdSearchIds(), [live.activeSearch!.id]);
});

for (const phase of ["search", "download"]) {
  test(`a ${phase} tries the next source when Soulseek stays logged out past the wait limit`, async (t) => {
    await startSoulseek(t);
    const jobId = createTrackedJob(
      downloadTracker,
      {
        artistName: "Waiting Band",
        trackName: "Song",
        albumName: "Waiting Album",
        durationMs: 200000,
      },
      "library",
    );
    const heldAt = Date.now();
    let next = await processPipelinePayload({
      phase,
      source: "slskd",
      jobId,
      candidates: [soulseekCandidate("first-peer")],
      candidateIndex: 0,
    });
    assert.ok(next != null);
    while (next?.source === "slskd" && Date.now() - heldAt < 2 * 60 * 60 * 1000) {
      assert.ok(next.delaySeconds != null);
      vi.advanceTimersByTime(next.delaySeconds * 1000);
      next = await processPipelinePayload(next);
    }
    assert.ok(next != null);
    assert.equal(next.source, "usenet");
    assert.ok(next != null);
    assert.equal(next.phase, "search");
    assert.ok(
      Date.now() - heldAt >= 30 * 60 * 1000,
      "the wait must outlast a 30-minute Soulseek ban",
    );
    assert.equal(transferHistoryCount(), 0);
  });
}

test("Soulseek reports closest found length vs expected length when results are rejected only for duration (#2322)", async (t) => {
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      slskd: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
  t.onTestFinished(() => dbOps.updateSettings(settings));
  const wrongLengthResponses = [
    {
      username: "peer-1",
      hasFreeUploadSlot: true,
      uploadSpeed: 500000,
      files: [
        {
          filename: "Music\\David Guetta\\Switch\\01 - Switch.flac",
          size: 30000000,
          length: 189,
        },
        {
          filename: "Music\\David Guetta\\Switch\\02 - Switch.flac",
          size: 20000000,
          length: 120,
        },
      ],
    },
  ];
  vi.spyOn(client, "createSearch").mockImplementation(async (query, options) => {
    const id = `len-${Math.random()}`;
    options?.onSearchCreated?.(id);
    return { id, searchText: query };
  });
  vi.spyOn(client, "getSearch").mockResolvedValue({
    state: "Completed, Succeeded",
    fileCount: 2,
    responses: wrongLengthResponses,
  });
  vi.spyOn(client, "deleteSearch").mockResolvedValue(true);
  vi.spyOn(client, "cleanupAfterRun").mockResolvedValue({
    searchesRemoved: 0,
    transfersRemoved: 0,
    downloadsRemoved: false,
    cleanedSearchIds: [],
  });

  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "David Guetta",
      trackName: "Switch",
      albumName: "Switch",
      durationMs: 240_000,
    },
    "library",
  );
  let step: PipelinePayload | null = { phase: "search", source: "slskd", jobId };
  for (let count = 0; count < 20 && step; count++) {
    step = await processPipelinePayload(step);
  }
  const job = trackedJob(downloadTracker, jobId);
  assert.equal(job.status, "failed");
  assert.match(String(job.error), /closest length 03:09, expected 04:00/);

  const deniedJobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "David Guetta",
      trackName: "Switch",
      albumName: "Switch",
      durationMs: 240_000,
    },
    "library",
  );
  downloadTracker.recordDeniedSource(
    deniedJobId,
    "slskd",
    "peer-1\0music\\david guetta\\switch\\01 - switch.flac",
  );
  let deniedStep: PipelinePayload | null = { phase: "search", source: "slskd", jobId: deniedJobId };
  for (let count = 0; count < 20 && deniedStep; count++) {
    deniedStep = await processPipelinePayload(deniedStep);
  }
  const deniedJob = trackedJob(downloadTracker, deniedJobId);
  assert.equal(deniedJob.status, "failed");
  assert.match(String(deniedJob.error), /closest length 02:00, expected 04:00/);

  const { evaluateTrackCandidates, formatNoSuitableResultsReason } =
    await import("../../backend/services/trackMatching/index.ts");
  const ytEval = await evaluateTrackCandidates({
    source: "ytdlp",
    context: {
      artistName: "David Guetta",
      trackName: "Switch",
      albumName: "Switch",
      durationMs: 240_000,
    },
    candidates: [
      {
        id: "yt-1",
        title: "David Guetta - Switch (Official Audio)",
        uploader: "David Guetta",
        durationSec: 189,
      },
    ],
  });
  assert.equal(
    formatNoSuitableResultsReason("No suitable search results", ytEval, 240_000),
    "No suitable search results (closest length 03:09, expected 04:00)",
  );
});

test("tied Soulseek track candidates rank peers by free slot, queue length, and upload speed", async (t) => {
  const file = {
    filename: "Music\\Rank Band\\Rank Album\\01 - Rank Song.flac",
    size: 30_000_000,
    length: 200,
  };
  mockSearch(t, [
    {
      state: "Completed, Succeeded",
      fileCount: 4,
      responses: [
        {
          username: "busy-peer",
          hasFreeUploadSlot: false,
          queueLength: 25,
          uploadSpeed: 900_000,
          files: [file],
        },
        {
          username: "queued-free",
          hasFreeUploadSlot: true,
          queueLength: 5,
          uploadSpeed: 900_000,
          files: [file],
        },
        {
          username: "slow-free",
          hasFreeUploadSlot: true,
          queueLength: 0,
          uploadSpeed: 100_000,
          files: [file],
        },
        {
          username: "fast-free",
          hasFreeUploadSlot: true,
          queueLength: 0,
          uploadSpeed: 800_000,
          files: [file],
        },
      ],
    },
  ]);
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Rank Band",
      trackName: "Rank Song",
      albumName: "Rank Album",
      durationMs: 200000,
    },
    "library",
  );
  const started = await processPipelinePayload({ phase: "search", source: "slskd", jobId });
  assert.ok(isStepFrom(started, "slskd"));
  const finalized = await processPipelinePayload(started);
  assert.ok(isStepFrom(finalized, "slskd"));
  assert.equal(finalized.phase, "download");
  assert.deepEqual(
    finalized.candidates?.map((candidate) => candidate.raw.user),
    ["fast-free", "slow-free", "queued-free", "busy-peer"],
  );
  assert.deepEqual(finalized.searchIds, []);
});

test("concurrent tracks sharing a Soulseek query wait for the in-flight search instead of duplicating it", async (t) => {
  const albumTrackTitles = ["Track One", "Track Two"];
  const responses = folderResponses("Inflight Band", "Inflight Album", albumTrackTitles);
  const { created } = mockSearch(t, [
    { state: "InProgress", fileCount: 0, responses: [] },
    { state: "Completed, Succeeded", fileCount: 6, responses },
  ]);
  const [firstJob, secondJob] = albumTrackTitles.map((trackName, index) =>
    createTrackedJob(
      downloadTracker,
      {
        artistName: "Inflight Band",
        trackName,
        albumName: "Inflight Album",
        trackNumber: index + 1,
        durationMs: 200000,
        albumTrackTitles,
      },
      "library",
    ),
  );

  const firstStarted = await processPipelinePayload({
    phase: "search",
    source: "slskd",
    jobId: requireFixture(firstJob),
  });
  assert.ok(isStepFrom(firstStarted, "slskd"));
  assert.equal(created.mock.calls.length, 1);

  const secondWaiting = await processPipelinePayload({
    phase: "search",
    source: "slskd",
    jobId: requireFixture(secondJob),
  });
  assert.ok(isStepFrom(secondWaiting, "slskd"));
  assert.equal(secondWaiting.phase, "search");
  assert.equal(secondWaiting.activeSearch, null);
  assert.equal(created.mock.calls.length, 1);

  const firstPolling = await processPipelinePayload(firstStarted);
  assert.ok(isStepFrom(firstPolling, "slskd"));
  assert.equal(firstPolling.phase, "search");
  const firstDone = await processPipelinePayload(firstPolling);
  assert.ok(isStepFrom(firstDone, "slskd"));
  assert.equal(firstDone.phase, "download");

  const secondDone = await processPipelinePayload(secondWaiting);
  assert.ok(isStepFrom(secondDone, "slskd"));
  assert.equal(secondDone.phase, "download");
  assert.equal(created.mock.calls.length, 1);
});

test("a confident track match comes before a speculative lossless copy", async (t) => {
  const responses = folderResponses("Certain Artist", "Certain Album", ["Exact Song"]);
  for (const response of responses) {
    response.files = [
      {
        filename: "Music\\Certain Artist\\Certain Album\\01 - Exact Song.mp3",
        size: 8000000,
        length: 200,
      },
    ];
  }
  responses.unshift({
    username: "unrelated",
    hasFreeUploadSlot: true,
    uploadSpeed: 900000,
    files: [
      {
        filename: "Music\\Other Band\\Other Album\\01 - Exact Song.flac",
        size: 30000000,
        length: 200,
      },
    ],
  });
  mockSearch(t, [{ state: "Completed, Succeeded", fileCount: 4, responses }]);
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Certain Artist",
      albumName: "Certain Album",
      trackName: "Exact Song",
      durationMs: 200000,
    },
    "library",
  );
  const { next } = await runToDownload({ phase: "search", source: "slskd", jobId });
  assert.ok(isStepFrom(next, "slskd"));
  assert.deepEqual(
    next.candidates?.map((c) => c.raw.user),
    ["one", "two", "three", "unrelated"],
  );
});

test("a Soulseek download requested just before a crash is not requested again", async () => {
  const file = "Music\\Crash Band\\Crash Album\\01 - Song.flac";
  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "Crash Band", trackName: "Song", durationMs: 200000 },
    "library",
  );
  const step = {
    phase: "download",
    source: "slskd" as const,
    jobId,
    candidateIndex: 0,
    candidates: [{ raw: { user: "peer", file, size: 1000 } }],
  };
  vi.spyOn(client, "getEvents").mockResolvedValue({ events: [], count: 0, totalCount: 0 });
  const list = vi.spyOn(client, "listDownloads").mockResolvedValue([]);
  const enqueue = vi
    .spyOn(client, "enqueueBatch")
    .mockRejectedValueOnce(new Error("Aurral stopped"))
    .mockImplementation(async ({ username }) => ({
      username,
      transferId: "second",
      transfers: [{ id: "second", username, filename: file }],
    }));

  // slskd took the request, but Aurral never saw the answer.
  await processPipelinePayload(step).catch(() => null);
  list.mockResolvedValue([
    { id: "failed", username: "peer", filename: file, state: "Completed, Errored" },
    { id: "first", username: "peer", filename: file, state: "InProgress" },
    { id: "other", username: "someone", filename: file, state: "InProgress" },
  ]);
  downloadTracker.setDownloading(jobId, "peer");
  downloadTracker.updateDownloadMetadata(jobId, {
    downloadSource: "slskd",
    downloadClientId: null,
    remoteUsername: "peer",
    remoteFilename: file,
  });
  const resumed = await processPipelinePayload(step);

  assert.equal(enqueue.mock.calls.length, 1);
  assert.ok(isStepFrom(resumed, "slskd"));
  assert.equal(resumed.phase, "poll");
  assert.equal(resumed.legacyTransfer?.id, "first");
  assert.equal(downloadTracker.getJob(jobId)?.downloadClientId, "first");
});

async function resumeDownload(name: string, replacedTransfer?: string) {
  const file = `Music\\Resume Band\\Resume Album\\${name}.flac`;
  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "Resume Band", trackName: name, durationMs: 200000 },
    "library",
  );
  vi.spyOn(client, "getEvents").mockResolvedValue({ events: [], count: 0, totalCount: 0 });
  vi.spyOn(client, "listDownloads").mockResolvedValue([
    { id: "first", username: "peer", filename: file, state: "Completed, Succeeded" },
  ]);
  const enqueue = vi.spyOn(client, "enqueueBatch").mockResolvedValue({
    username: "peer",
    transferId: "second",
    transfers: [{ id: "second", username: "peer", filename: file }],
  });
  downloadTracker.setDownloading(jobId, "peer");
  downloadTracker.updateDownloadMetadata(jobId, {
    downloadSource: "slskd",
    downloadClientId: "first",
    remoteUsername: "peer",
    remoteFilename: file,
  });
  const next = await processPipelinePayload({
    phase: "download",
    source: "slskd" as const,
    jobId,
    candidateIndex: 0,
    candidates: [{ raw: { user: "peer", file, size: 1000 } }],
    ...(replacedTransfer && { replacedTransfer }),
  });
  assert.ok(isStepFrom(next, "slskd"));
  return { requests: enqueue.mock.calls.length, transfer: next.legacyTransfer?.id };
}

test("a Soulseek download saved just before a crash is not requested again", async () => {
  assert.deepEqual(await resumeDownload("Saved"), { requests: 0, transfer: "first" });
});

test("a Soulseek download that is tried again is requested again", async () => {
  assert.deepEqual(await resumeDownload("Retried", "first"), { requests: 1, transfer: "second" });
});
