import { isStepFrom, stepFrom, usenetCandidate } from "./fixtures.ts";
import { createTrackedJob, recordSourceFailures } from "./fixtures.ts";
import { test, beforeEach, afterAll, onTestFinished, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";
import { requireFixture } from "../playlists/fixtures.ts";

const [
  state,
  { db },
  { dbOps },
  { downloadTracker },
  { getDownloadClient },
  { processPipelinePayload },
  { processSourcePipelinePayload },
  { usenetSource },
  { maintenanceTaskQueue },
  { systemTask, systemTaskSchema },
] = await setupIsolatedBackend(
  "transfer-timeouts",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/download/downloadClientSettings.ts"),
  () => import("../../backend/services/downloadPipeline.ts"),
  () => import("../../backend/services/download/sourcePipeline.ts"),
  () => import("../../backend/services/usenetSource.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/services/jobs/systemTasks.ts"),
);

beforeEach(() => {
  failures.length = 0;
  resetDatabase(db);
});
afterAll(() => cleanupIsolatedState(state));

const HOUR_MS = 60 * 60 * 1000;

function addJob() {
  return createTrackedJob(
    downloadTracker,
    { artistName: "The Band", trackName: "First", durationMs: 180000 },
    "timeouts",
  );
}

const { reasons: failures, helpers: failSource } = recordSourceFailures();

test("a stalled slskd transfer is cancelled and the next candidate is tried", async () => {
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    integrations: {
      slskd: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
  const client = getDownloadClient("slskd");
  const queued = {
    id: "transfer-1",
    username: "slow",
    state: "Queued, Remotely",
    bytesTransferred: 0,
    placeInQueue: 12,
  };
  vi.spyOn(client, "getEvents").mockImplementation(async () => ({
    events: [],
    count: 0,
    totalCount: 0,
  }));
  vi.spyOn(client, "getTransfer").mockImplementation(async () => queued);
  const removed = vi.spyOn(client, "deleteTransfer").mockImplementation(async () => true);
  const jobId = addJob();
  const polling = {
    phase: "poll",
    source: "slskd" as const,
    jobId,
    eventOffset: 0,
    legacyTransfer: { id: "transfer-1", username: "slow" },
    candidateIndex: 0,
    candidates: [
      { raw: { user: "slow", file: "a.flac" } },
      { raw: { user: "fast", file: "b.flac" } },
    ],
  };

  const waiting = await processPipelinePayload(polling);
  assert.ok(isStepFrom(waiting, "slskd"));
  assert.equal(waiting.phase, "poll");
  const longAgo = Date.now() - HOUR_MS;
  const moving = await processPipelinePayload({
    ...waiting,
    lastProgress: "older",
    lastProgressAt: longAgo,
  });
  assert.ok(moving != null);
  assert.equal(moving.phase, "poll");
  assert.equal(removed.mock.calls.length, 0);

  const stalled = await processPipelinePayload({ ...waiting, lastProgressAt: longAgo });
  assert.ok(stalled != null);
  assert.equal(removed.mock.calls.length, 1);
  assert.equal(stalled.phase, "download");
  assert.equal(stalled.candidateIndex, 1);

  queued.state = "Completed, TimedOut";
  assert.equal((await processPipelinePayload(polling))!.phase, "download");
});

test("an slskd download-complete event for the candidate finishes polling with its transfer", async () => {
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    integrations: {
      slskd: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
  const client = getDownloadClient("slskd");
  const done = {
    id: "transfer-2",
    username: "Peer",
    filename: "Music\\Album\\02 Second.flac",
    state: "Completed, Succeeded",
  };
  vi.spyOn(client, "getEvents").mockImplementation(async () => ({
    events: [
      {
        type: "DownloadFileComplete",
        data: { transfer: { ...done, id: "transfer-1", filename: "Music\\Album\\01 First.flac" } },
      },
      { type: "DownloadFileComplete", data: { transfer: done } },
    ],
    count: 5,
    totalCount: 12,
  }));
  const jobId = addJob();

  const next = await processPipelinePayload({
    phase: "poll",
    source: "slskd" as const,
    jobId,
    eventOffset: 7,
    candidateIndex: 0,
    candidates: [{ raw: { user: "peer", file: "Music/Album/02 Second.flac" } }],
  });

  assert.equal(next?.phase, "finalize");
  assert.deepEqual(stepFrom(next, "slskd").batch, { transfers: [done] });
  assert.equal(stepFrom(next, "slskd").eventOffset, 12);
});

test("without a transfer ID the latest matching file wins over older copies and directory events", async () => {
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    integrations: {
      slskd: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
  const client = getDownloadClient("slskd");
  const done = {
    id: "transfer-1",
    username: "Peer",
    filename: "Music\\Album\\01 First.flac",
    state: "Completed, Succeeded",
  };
  const localFilename = "/downloads/Album/01 First_639268025041726158.flac";
  vi.spyOn(client, "getEvents").mockImplementation(async () => ({
    events: [
      {
        type: "DownloadFileComplete",
        data: {
          transfer: { ...done, id: "older" },
          localFilename: "/downloads/Album/01 First.flac",
        },
      },
      { type: "DownloadFileComplete", data: { transfer: done, localFilename } },
      {
        type: "DownloadDirectoryComplete",
        data: { username: "Peer", remoteDirectoryName: "Music\\Album" },
      },
    ],
    count: 3,
    totalCount: 3,
  }));
  const jobId = addJob();

  const next = await processPipelinePayload({
    phase: "poll",
    source: "slskd" as const,
    jobId,
    eventOffset: 0,
    candidateIndex: 0,
    candidates: [{ raw: { user: "peer", file: "Music/Album/01 First.flac" } }],
  });

  assert.equal(next?.phase, "finalize");
  assert.deepEqual(stepFrom(next, "slskd").batch, { transfers: [done], localFilename });
});

test("slskd puts new events at the front even when the download started after a long history", async () => {
  dbOps.updateSettings({ integrations: { slskd: { enabled: true, url: "http://127.0.0.1:9" } } });
  const client = getDownloadClient("slskd");
  const done = {
    id: "new",
    username: "peer",
    filename: "Album/First.flac",
    state: "Completed, Succeeded",
  };
  const events = ["new", "old"].map((id, index) => ({
    type: "DownloadFileComplete" as const,
    timestamp: new Date(2000 - index * 1000).toISOString(),
    data: { transfer: { ...done, id }, localFilename: id + ".flac" },
  }));
  const read = vi.spyOn(client, "getEvents").mockImplementation(async (offset = 0) => ({
    events: offset === 0 ? events : [],
    count: 2,
    totalCount: 1002,
  }));
  const next = await processPipelinePayload({
    phase: "poll",
    source: "slskd",
    jobId: addJob(),
    eventOffset: 1000,
    candidates: [{ raw: { user: "peer", file: done.filename } }],
  });
  assert.deepEqual(stepFrom(next, "slskd").batch, { transfers: [done], localFilename: "new.flac" });
  assert.equal(read.mock.calls.length, 1);
});

for (const status of ["times out", "still says InProgress"]) {
  test(`a manual slskd download uses its completion event when status ${status}`, async () => {
    dbOps.updateSettings({ integrations: { slskd: { enabled: true, url: "http://127.0.0.1:9" } } });
    const client = getDownloadClient("slskd");
    const done = {
      id: "current",
      username: "peer",
      filename: "Album/First.flac",
      state: "Completed, Succeeded",
    };
    const localFilename = "/downloads/Album/First_renamed.flac";
    const getTransfer = vi.spyOn(client, "getTransfer").mockImplementation(async () => {
      if (status === "times out") throw new Error("transfer endpoint timeout");
      return { ...done, state: "InProgress" };
    });
    vi.spyOn(client, "getEvents").mockResolvedValue({
      events: [{ type: "DownloadFileComplete", data: { transfer: done, localFilename } }],
      count: 1,
      totalCount: 1,
    });
    const next = await processPipelinePayload({
      phase: "poll",
      source: "slskd",
      jobId: addJob(),
      manualSelection: true,
      eventOffset: 0,
      legacyTransfer: done,
      candidateIndex: 0,
      candidates: [{ raw: { user: "peer", file: done.filename } }],
    });
    assert.equal(next?.phase, "finalize");
    assert.deepEqual(stepFrom(next, "slskd").batch, { transfers: [done], localFilename });
    assert.equal(getTransfer.mock.calls.length, 0);
  });
}

test("slskd event polling paginates when more than one page of events arrived", async () => {
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    integrations: {
      slskd: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
  const client = getDownloadClient("slskd");
  const done = {
    id: "transfer-paged",
    username: "Peer",
    filename: "Music\\Album\\03 Third.flac",
    state: "Completed, Succeeded",
  };
  const localFilename = "/downloads/Album/03 Third_renamed.flac";
  const getEvents = vi.spyOn(client, "getEvents").mockImplementation(async (offset = 0) => {
    if (offset === 0) {
      return {
        events: [
          {
            type: "DownloadFileComplete",
            data: { transfer: { ...done, id: "old" }, localFilename: "old.flac" },
          },
        ],
        count: 100,
        totalCount: 120,
      };
    }
    return {
      events: [{ type: "DownloadFileComplete", data: { transfer: done, localFilename } }],
      count: 20,
      totalCount: 120,
    };
  });
  const jobId = addJob();

  const next = await processPipelinePayload({
    phase: "poll",
    source: "slskd" as const,
    jobId,
    eventOffset: 0,
    candidateIndex: 0,
    candidates: [{ raw: { user: "peer", file: "Music/Album/03 Third.flac" } }],
  });

  assert.equal(next?.phase, "finalize");
  assert.deepEqual(stepFrom(next, "slskd").batch, { transfers: [done], localFilename });
  assert.equal(stepFrom(next, "slskd").eventOffset, 120);
  assert.deepEqual(
    getEvents.mock.calls.map(([offset]) => offset),
    [0, 100],
  );
});

test("a rejected slskd transfer moves to the next user instead of retrying the same one", async () => {
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    integrations: {
      slskd: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
  const client = getDownloadClient("slskd");
  vi.spyOn(client, "getEvents").mockImplementation(async () => ({
    events: [],
    count: 0,
    totalCount: 0,
  }));
  vi.spyOn(client, "getTransfer").mockImplementation(async () => ({
    id: "transfer-1",
    username: "strict",
    state: "Completed, Rejected",
    exception: "Transfer rejected: Banned",
  }));
  vi.spyOn(client, "deleteTransfer").mockImplementation(async () => true);
  const jobId = addJob();
  const polling = {
    phase: "poll",
    source: "slskd" as const,
    jobId,
    eventOffset: 0,
    legacyTransfer: { id: "transfer-1", username: "strict" },
    candidateIndex: 0,
    candidates: [
      { raw: { user: "strict", file: "a.flac" } },
      { raw: { user: "open", file: "b.flac" } },
    ],
  };

  const next = await processPipelinePayload(polling);
  assert.ok(next != null);
  assert.equal(next.phase, "download");
  assert.equal(next.candidateIndex, 1);
});

test("a file in an uploader's queue moves to the next candidate after 10 minutes", async () => {
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    integrations: {
      slskd: { enabled: true, url: "http://127.0.0.1:9" },
    },
  });
  const client = getDownloadClient("slskd");
  vi.spyOn(client, "getEvents").mockImplementation(async () => ({
    events: [],
    count: 0,
    totalCount: 0,
  }));
  vi.spyOn(client, "getTransfer").mockImplementation(async () => ({
    id: "transfer-1",
    username: "busy",
    state: "Queued, Remotely",
    bytesTransferred: 0,
  }));
  const removed = vi.spyOn(client, "deleteTransfer").mockImplementation(async () => true);
  const jobId = addJob();
  const polling = {
    phase: "poll",
    source: "slskd" as const,
    jobId,
    eventOffset: 0,
    legacyTransfer: { id: "transfer-1", username: "busy" },
    candidateIndex: 0,
    candidates: [
      { raw: { user: "busy", file: "a.flac" } },
      { raw: { user: "free", file: "b.flac" } },
    ],
  };
  const waiting = await processPipelinePayload(polling);
  assert.ok(isStepFrom(waiting, "slskd"));
  const quarterHourAgo = Date.now() - 15 * 60 * 1000;

  const moved = await processPipelinePayload({ ...waiting, lastProgressAt: quarterHourAgo });
  assert.ok(moved != null);
  assert.equal(moved.phase, "download");
  assert.equal(moved.candidateIndex, 1);
  assert.equal(removed.mock.calls.length, 1);

  const lastCandidate = await processPipelinePayload({
    ...waiting,
    candidateIndex: 1,
    lastProgressAt: quarterHourAgo,
  });
  assert.ok(lastCandidate != null);
  assert.equal(lastCandidate.phase, "poll");
});

const directory = "/nonexistent/aurral-usenet-handover";

test.each([
  { problem: "unreachable", changed: null },
  { problem: "refused", changed: null },
  { problem: "refused", changed: "server" },
  { problem: "refused", changed: "storage" },
])(
  "keeps handover available after cleanup is $problem, with $changed changed before retry",
  async ({ problem, changed }) => {
    dbOps.updateSettings({
      ...dbOps.getSettings(),
      integrations: { sabnzbd: { enabled: true, url: "http://127.0.0.1:9", apiKey: "test-key" } },
    });
    const root = await fs.mkdtemp(path.join(state.baseDir, "usenet-retry-"));
    const storage = path.join(root, "release");
    const handover = path.join(root, "handover");
    await fs.mkdir(storage);
    await fs.writeFile(path.join(storage, "track.flac"), "synthetic audio fixture");
    const client = getDownloadClient("sabnzbd");
    const item = {
      nzo_id: "SAB_retry",
      status: "Completed",
      storage,
      path: null,
      name: "Fixture",
      category: "aurral",
    };
    const history = vi.spyOn(client, "getHistoryItem").mockResolvedValue(item);
    const remove = vi.spyOn(client, "deleteHistoryItem");
    if (problem === "unreachable") remove.mockRejectedValueOnce(new Error("Connection reset"));
    else remove.mockResolvedValueOnce(false);
    remove.mockImplementation(async () => {
      await fs.rm(storage, { recursive: true });
      return true;
    });
    const start = vi.spyOn(maintenanceTaskQueue, "start").mockResolvedValue(undefined);
    onTestFinished(() => {
      history.mockRestore();
      remove.mockRestore();
      start.mockRestore();
    });

    assert.deepEqual(await usenetSource.status({ id: "sabnzbd:SAB_retry", directory: handover }), {
      done: true,
    });
    const handed = path.join(handover, "track.flac");
    assert.equal(await fs.readFile(handed, "utf8"), "synthetic audio fixture");
    assert.equal((await fs.stat(storage)).isDirectory(), true);

    const job = requireFixture(maintenanceTaskQueue.claim("cleanup-test", Date.now() + HOUR_MS));
    const payload = v.parse(systemTaskSchema, job.payload);
    assert.equal(payload.kind, "sabnzbd-cleanup");
    if (changed === "server") {
      dbOps.updateSettings({
        ...dbOps.getSettings(),
        integrations: {
          sabnzbd: { enabled: true, url: "http://127.0.0.1:10", apiKey: "test-key" },
        },
      });
    } else if (changed === "storage") {
      history.mockResolvedValue({ ...item, storage: path.join(root, "another-release") });
    }
    await systemTask(payload.kind).run(payload, { job: null });
    assert.equal(job.ack(), true);
    if (changed) assert.equal((await fs.stat(storage)).isDirectory(), true);
    else await assert.rejects(fs.stat(storage), { code: "ENOENT" });
    assert.equal(await fs.readFile(handed, "utf8"), "synthetic audio fixture");
  },
);

test("keeps SABnzbd history when completed storage is missing or unreadable", async () => {
  const storage = path.join(state.baseDir, "unavailable-completed-storage", "release");
  const client = getDownloadClient("sabnzbd");
  const history = vi.spyOn(client, "getHistoryItem").mockResolvedValue({
    nzo_id: "SAB_missing",
    status: "Completed",
    storage,
  });
  const remove = vi.spyOn(client, "deleteHistoryItem").mockResolvedValue(true);
  onTestFinished(() => {
    history.mockRestore();
    remove.mockRestore();
  });

  const pending = { id: "sabnzbd:SAB_missing", directory };
  await assert.rejects(usenetSource.status(pending), /completed download path is unavailable/);
  await fs.mkdir(storage, { recursive: true });
  const read = fs.readdir;
  const list = vi.spyOn(fs, "readdir").mockImplementation(async (...args) => {
    if (args[0] === storage) throw Object.assign(new Error("Stale mount"), { code: "ESTALE" });
    return read(...args);
  });
  onTestFinished(() => list.mockRestore());
  await assert.rejects(usenetSource.status(pending), { code: "ESTALE" });
  assert.equal(remove.mock.calls.length, 0);
});

test("a paused or post-processing Usenet download keeps waiting while the client holds it", async () => {
  const nzbget = getDownloadClient("nzbget");
  vi.spyOn(nzbget, "getHistoryItem").mockImplementation(async () => null);
  vi.spyOn(nzbget, "getQueueItem").mockImplementation(async () => ({ NZBID: 7, Status: "PAUSED" }));
  const sabnzbd = getDownloadClient("sabnzbd");
  vi.spyOn(sabnzbd, "getHistoryItem").mockImplementation(async () => ({
    nzo_id: "SAB_1",
    status: "Extracting",
  }));
  vi.spyOn(sabnzbd, "getQueueItem").mockImplementation(async () => null);

  assert.deepEqual(await usenetSource.status({ id: "nzbget:7", directory }), { done: false });
  assert.deepEqual(await usenetSource.status({ id: "sabnzbd:SAB_1", directory }), {
    done: false,
  });
});

// SABnzbd names a slot's labels in its own language, and `translate` says how.
function serveSabnzbdQueue(
  slots: { nzo_id: string; status: string; labels: string[] }[],
  encrypted: string | null,
) {
  dbOps.updateSettings({
    integrations: { sabnzbd: { enabled: true, url: "http://127.0.0.1:9", apiKey: "test-key" } },
  });
  const deleted: unknown[] = [];
  vi.spyOn(getDownloadClient("sabnzbd"), "api").mockImplementation(async (mode, params = {}) => {
    if (mode === "translate") {
      if (encrypted === null) throw new Error("SABnzbd translate failed: HTTP 500");
      return { value: params.value === "ENCRYPTED" ? encrypted : params.value };
    }
    if (params.name === "delete") {
      if (mode === "queue") deleted.push(params.value);
      return { status: true };
    }
    return mode === "queue" ? { queue: { slots } } : { history: { slots: [] } };
  });
  return deleted;
}

test.each(["ENCRYPTED", "VERSCHLÜSSELT"])(
  "a download SABnzbd paused as %s is removed and the next release is tried",
  async (label) => {
    const deleted = serveSabnzbdQueue(
      [{ nzo_id: "SAB_locked", status: "Paused", labels: [label] }],
      label,
    );
    const jobId = addJob();
    const next = await processSourcePipelinePayload(
      {
        phase: "poll",
        source: "usenet",
        jobId,
        pendingId: "sabnzbd:SAB_locked",
        candidateIndex: 0,
        candidates: [
          usenetCandidate({ guid: "locked", title: "First" }),
          usenetCandidate({ guid: "open", title: "First" }),
        ],
      },
      usenetSource,
      failSource,
    );
    assert.deepEqual([next?.phase, next?.candidateIndex], ["download", 1]);
    assert.deepEqual(deleted, ["SAB_locked"]);
    assert.deepEqual(downloadTracker.getJob(jobId)?.deniedRemoteSources, [
      ["usenet", "album:locked"],
    ]);
  },
);

test("only a download SABnzbd paused as encrypted leaves the ones that keep waiting", async () => {
  const waiting = [
    { nzo_id: "SAB_paused", status: "Paused", labels: [] },
    { nzo_id: "SAB_duplicate", status: "Paused", labels: ["DUPLIKAT"] },
    { nzo_id: "SAB_resumed", status: "Downloading", labels: ["VERSCHLÜSSELT"] },
  ];
  const locked = { nzo_id: "SAB_locked", status: "Paused", labels: ["DUPLIKAT", "VERSCHLÜSSELT"] };
  serveSabnzbdQueue([...waiting, locked], "VERSCHLÜSSELT");
  const ids = waiting.map(({ nzo_id }) => `sabnzbd:${nzo_id}`);

  for (const id of ids)
    assert.deepEqual(await usenetSource.status({ id, directory }), { done: false }, id);
  const named = await usenetSource.inFlight([...ids, "sabnzbd:SAB_locked"]);
  assert.deepEqual([...named.keys()], ids);
});

test("without a translation only a download SABnzbd paused as ENCRYPTED in English stops waiting", async () => {
  serveSabnzbdQueue(
    [
      { nzo_id: "SAB_duplicate", status: "Paused", labels: ["DUPLIKAT"] },
      { nzo_id: "SAB_locked", status: "Paused", labels: ["ENCRYPTED"] },
    ],
    null,
  );
  const [duplicate, locked] = ["sabnzbd:SAB_duplicate", "sabnzbd:SAB_locked"] as const;

  assert.deepEqual(await usenetSource.status({ id: duplicate, directory }), { done: false });
  await assert.rejects(usenetSource.status({ id: locked, directory }), /needs a password/);
  const named = await usenetSource.inFlight([duplicate, locked]);
  assert.deepEqual([...named.keys()], [duplicate]);
});

test("a check of an active download asks SABnzbd once for its queue and for no translation", async () => {
  serveSabnzbdQueue([{ nzo_id: "SAB_active", status: "Downloading", labels: [] }], "ENCRYPTED");

  assert.deepEqual(await usenetSource.status({ id: "sabnzbd:SAB_active", directory }), {
    done: false,
  });
  assert.deepEqual(
    vi.mocked(getDownloadClient("sabnzbd").api).mock.calls.map(([mode]) => mode),
    ["history", "queue"],
  );
});

test("a Usenet download that left both the queue and the history is gone", async () => {
  const client = getDownloadClient("nzbget");
  const history = vi.spyOn(client, "getHistoryItem").mockImplementation(async () => null);
  vi.spyOn(client, "getQueueItem").mockImplementation(async () => null);
  await assert.rejects(
    usenetSource.status({ id: "nzbget:7", directory }),
    /left the download client/,
  );
  assert.equal(history.mock.calls.length, 2);
});

test("an NZBGet download that failed is removed from the client", async () => {
  const client = getDownloadClient("nzbget");
  vi.spyOn(client, "isConfigured").mockImplementation(() => true);
  vi.spyOn(client, "getHistoryItem").mockImplementation(async () => ({
    NZBID: 7,
    Status: "FAILURE/PAR",
  }));
  const fromQueue = vi.spyOn(client, "deleteQueueItem").mockImplementation(async () => true);
  const fromHistory = vi.spyOn(client, "deleteHistoryItem").mockImplementation(async () => true);
  const jobId = addJob();
  const result = await processSourcePipelinePayload(
    {
      phase: "poll",
      source: "usenet",
      jobId,
      pendingId: "nzbget:7",
      candidateIndex: 0,
      candidates: [usenetCandidate({ guid: "broken", title: "First" })],
    },
    usenetSource,
    failSource,
  );
  assert.equal(result, null);
  assert.match(requireFixture(failures[0]), /Usenet download failed/);
  assert.deepEqual(
    [fromQueue, fromHistory].map((mock) => mock.mock.calls.map((call) => call[0])),
    [["7"], ["7"]],
  );
});

test("a missing initial event offset recovers the current transfer after slskd removes it", async () => {
  dbOps.updateSettings({ integrations: { slskd: { enabled: true, url: "http://127.0.0.1:9" } } });
  const client = getDownloadClient("slskd");
  const done = {
    id: "current",
    username: "peer",
    filename: "Album/First.flac",
    state: "Completed, Succeeded",
  };
  vi.spyOn(client, "getTransfer").mockResolvedValue(null);
  vi.spyOn(client, "enqueueBatch").mockResolvedValue({
    transferId: done.id,
    username: "peer",
    transfers: [done],
  });
  vi.spyOn(client, "getEvents")
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({
      count: 2,
      totalCount: 2,
      events: [{ ...done, id: "previous" }, done].map((transfer) => ({
        type: "DownloadFileComplete" as const,
        data: { transfer, localFilename: transfer.id + ".flac" },
      })),
    });
  const next = await processPipelinePayload({
    phase: "download",
    source: "slskd",
    jobId: addJob(),
    candidateIndex: 0,
    candidates: [{ raw: { user: "peer", file: done.filename } }],
  });
  const completed = await processPipelinePayload(stepFrom(next, "slskd"));
  assert.deepEqual(stepFrom(completed, "slskd").batch, {
    transfers: [done],
    localFilename: "current.flac",
  });
});

test("a succeeded transfer waits for its renamed file past 500 unrelated events", async () => {
  dbOps.updateSettings({ integrations: { slskd: { enabled: true, url: "http://127.0.0.1:9" } } });
  const client = getDownloadClient("slskd");
  const done = {
    id: "current",
    username: "peer",
    filename: "Album/First.flac",
    state: "Completed, Succeeded",
  };
  vi.spyOn(client, "getTransfer").mockResolvedValue(done);
  const localFilename = "First_renamed.flac";
  vi.spyOn(client, "getEvents").mockImplementation(async (offset = 0, limit = 50) => ({
    count: Math.min(limit, 501 - offset),
    totalCount: 501,
    events:
      offset + limit > 500
        ? [{ type: "DownloadFileComplete", data: { transfer: done, localFilename } }]
        : [],
  }));
  let next = await processPipelinePayload({
    phase: "poll",
    source: "slskd",
    jobId: addJob(),
    eventOffset: 0,
    legacyTransfer: done,
    candidateIndex: 0,
    candidates: [{ raw: { user: "peer", file: done.filename } }],
  });
  if (next?.phase === "poll") next = await processPipelinePayload(next);
  assert.deepEqual(stepFrom(next, "slskd").batch, { transfers: [done], localFilename });
});
