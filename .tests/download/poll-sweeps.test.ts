import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as v from "valibot";
import { afterAll, afterEach, beforeEach, test, vi } from "vite-plus/test";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { pipelinePayloadSchema } from "../../backend/services/pipelinePayloadSchema.ts";
import { createTrackedJob, trackedJob } from "./fixtures.ts";

const [
  state,
  { db },
  { onQueueWake },
  { logger },
  { dbOps },
  { downloadTracker },
  { getDownloadClient },
  { qbittorrentClient },
  { downloadPipelineQueue },
  { continuePipeline },
  { pollSweepSchema },
  { nativeDownloadSource },
  { runPipelineJob, afterPipelineJob, startDownloadPipelineWorker, stopDownloadPipelineWorker },
  { countLimitedSearches },
  { cancelDownloadWorkForJobs },
] = await setupIsolatedBackend(
  "poll-sweeps",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/jobs/queue.ts"),
  () => import("../../backend/services/logger.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/download/downloadClientSettings.ts"),
  () => import("../../backend/services/qbittorrentClient.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/services/downloadPipeline.ts"),
  () => import("../../backend/services/downloadPollSweep.ts"),
  () => import("../../backend/services/download/nativeSources.ts"),
  () => import("../../backend/services/downloadPipelineWorker.ts"),
  () => import("../../backend/services/downloadJobs/slskdSearchSlots.ts"),
  () => import("../../backend/services/downloadJobs/downloadCancellationService.ts"),
);

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;
const STALLED = 30 * MINUTE;
const QUEUED = 10 * MINUTE;
const TAIL = 20 * MINUTE;
const SWEEP_MS = 3 * SECOND;
const QBIT_SWEEP_MS = 15 * SECOND;
const jobSchema = v.union([pollSweepSchema, pipelinePayloadSchema]);
const slskd = getDownloadClient("slskd");

type Step = {
  at: number;
  phase: string;
  source: string | null | undefined;
  jobId: string | null;
  candidateIndex: number | null;
  error: string | null;
};
type Torrent = Awaited<ReturnType<typeof qbittorrentClient.torrents>>[number];
type Transfer = { id: string; state: string; bytesTransferred: number };

let origin = 0;
let torrents = new Map<string, string>();
let torrentsUp = true;
let transfers = new Map<string, Transfer>();
// A transfer in progress sends more bytes each time it is read, so it never stalls.
const read = (transfer: Transfer) => ({
  ...transfer,
  bytesTransferred: transfer.state === "InProgress" ? Date.now() - origin + 1 : 0,
});

function reset() {
  resetDatabase(db);
  origin = Date.now();
  torrents = new Map();
  torrentsUp = true;
  transfers = new Map();
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    integrations: {
      slskd: { enabled: true, url: "http://127.0.0.1:9" },
      prowlarr: { enabled: true, url: "http://127.0.0.1:9", apiKey: "key" },
      qbittorrent: { enabled: true, url: "http://127.0.0.1:9", username: "a", password: "b" },
    },
  });
  qbittorrentClient.updateConfig();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  reset();
  vi.spyOn(downloadPipelineQueue, "start").mockImplementation(async () => undefined);
  const torrent = (tag: string, state: string): Torrent => ({
    hash: tag,
    name: tag,
    state,
    progress: 0.5,
    downloaded: 0,
    tags: tag,
    save_path: "/downloads",
    time_active: 0,
    last_activity: 0,
  });
  vi.spyOn(qbittorrentClient, "torrents").mockImplementation(async () => {
    if (!torrentsUp) throw new Error("qBittorrent is down");
    return [...torrents].map(([tag, state]) => torrent(tag, state));
  });
  vi.spyOn(qbittorrentClient, "torrentsTagged").mockImplementation(async (tag) => {
    if (!torrentsUp) throw new Error("qBittorrent is down");
    const found = torrents.get(tag);
    return found ? [torrent(tag, found)] : [];
  });
  vi.spyOn(qbittorrentClient, "torrentFiles").mockImplementation(async () => [
    { name: "Album/Track 1.flac", size: 1000, priority: 1, progress: 1, index: 0 },
  ]);
  vi.spyOn(qbittorrentClient, "skipFiles").mockImplementation(async () => undefined);
  vi.spyOn(qbittorrentClient, "startTorrent").mockImplementation(async (hash) => {
    torrents.set(hash, "downloading");
  });
  vi.spyOn(slskd, "listDownloads").mockImplementation(async () =>
    [...transfers.values()].map(read),
  );
  vi.spyOn(slskd, "getTransfer").mockImplementation(async (_user, id) => {
    const transfer = transfers.get(id);
    return transfer ? read(transfer) : null;
  });
  vi.spyOn(slskd, "getEvents").mockImplementation(async () => ({
    events: [],
    count: 0,
    totalCount: 0,
  }));
  vi.spyOn(slskd, "deleteTransfer").mockImplementation(async () => true);
  vi.spyOn(slskd, "enqueueBatch").mockRejectedValue(new Error("enqueue refused"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
afterAll(() => cleanupIsolatedState(state));

function addJob(name: string) {
  return createTrackedJob(
    downloadTracker,
    { artistName: "The Band", trackName: name, durationMs: 180000 },
    "poll-sweeps",
  );
}

// Past its quick polls unless a test passes its own start.
function qbitPoll(
  name: string,
  extra: { filesChecked?: boolean; unreadPolls?: number; pollingSince?: number } = {},
) {
  const jobId = addJob(name);
  torrents.set(`aurral-${name}`, "downloading");
  return {
    phase: "poll",
    source: "qbittorrent" as const,
    jobId,
    playlistId: "poll-sweeps",
    playlistGeneration: 0,
    pendingId: `aurral-${name}`,
    pollingSince: Date.now() - QBIT_SWEEP_MS,
    unreadPolls: 0,
    filesChecked: true,
    allowedSources: ["qbittorrent"],
    candidateIndex: 0,
    candidates: [{ raw: { id: name, title: name, artist: "The Band" } }],
    ...extra,
  };
}

function slskdPoll(name: string, users = 1) {
  const jobId = addJob(name);
  return {
    phase: "poll",
    source: "slskd" as const,
    jobId,
    playlistId: "poll-sweeps",
    playlistGeneration: 0,
    allowedSources: ["slskd"],
    eventOffset: 0,
    legacyTransfer: { id: name, username: "peer" },
    candidateIndex: 0,
    candidates: Array.from({ length: users }, (_, index) => ({
      raw: { user: `peer${index}`, file: `${name}.flac` },
    })),
  };
}

function slskdAlbumPoll(name: string, files: number) {
  const jobId = addJob(name);
  const ids = Array.from({ length: files }, (_, index) => `${name}-${index}`);
  return {
    phase: "poll",
    source: "slskd" as const,
    jobId,
    playlistId: "poll-sweeps",
    playlistGeneration: 0,
    allowedSources: ["slskd"],
    albumGrab: true,
    releaseMbid: null,
    albumGroupJobIds: [jobId],
    candidate: { raw: { user: "peer", files: ids.map((id) => ({ file: `${id}.flac` })) } },
    candidateIndex: 0,
    albumTransfers: ids.map((id) => ({ id, username: "peer" })),
  };
}

const setTransfer = (id: string, transferState: string) =>
  transfers.set(id, { id, state: transferState, bytesTransferred: 0 });

async function step() {
  const job = downloadPipelineQueue.claim("worker:test");
  if (!job) return null;
  const payload = v.parse(jobSchema, job.payload);
  const done: Step = {
    at: Date.now(),
    phase: payload.phase,
    source: "source" in payload ? payload.source : null,
    jobId: "jobId" in payload ? payload.jobId : null,
    candidateIndex: "candidateIndex" in payload ? (payload.candidateIndex ?? null) : null,
    error: null,
  };
  try {
    await runPipelineJob(payload);
    job.ack();
    afterPipelineJob(payload);
  } catch (error) {
    done.error = error instanceof Error ? error.message : String(error);
    job.fail(done.error);
  }
  return done;
}

// Runs what the pipeline worker runs, one step at a time, moving the clock
// to each next due time.
async function run(until: number) {
  const steps: Step[] = [];
  for (;;) {
    const done = await step();
    if (done) {
      steps.push(done);
      continue;
    }
    const due = downloadPipelineQueue.nextDueAt();
    if (due == null || due > until) break;
    vi.setSystemTime(due);
  }
  vi.setSystemTime(until);
  return steps;
}

const count = (steps: Step[], phase: string, source: string) =>
  steps.filter((done) => done.phase === phase && done.source === source).length;

const parkedRows = () =>
  downloadPipelineQueue.list().filter((row) => row.payload?.phase === "poll");

async function stepsFor(transferCount: number) {
  reset();
  const qbit = Array.from({ length: transferCount }, (_, index) =>
    qbitPoll(`q${index}`, { filesChecked: false }),
  );
  for (const payload of qbit) torrents.set(payload.pendingId, "metaDL");
  const peers = Array.from({ length: transferCount }, (_, index) => slskdPoll(`s${index}`));
  for (const peer of peers) setTransfer(peer.legacyTransfer.id, "InProgress");
  for (const payload of [...qbit, ...peers]) await continuePipeline(payload);

  const first = await run(origin + 5 * MINUTE);
  for (const payload of qbit.slice(0, 2)) torrents.delete(payload.pendingId);
  for (const payload of peers.slice(0, 2))
    setTransfer(payload.legacyTransfer.id, "Completed, Rejected");
  return [...first, ...(await run(origin + 10 * MINUTE))];
}

test("ten minutes of 5 or 50 qBittorrent and slskd transfers cost the same sweeps, plus one poll per transfer that settles", async () => {
  const few = await stepsFor(5);
  const many = await stepsFor(50);

  for (const steps of [few, many]) {
    assert.equal(count(steps, "sweep", "qbittorrent"), (10 * MINUTE) / QBIT_SWEEP_MS);
    assert.equal(count(steps, "sweep", "slskd"), (10 * MINUTE) / SWEEP_MS);
    assert.equal(count(steps, "poll", "qbittorrent"), 2);
    assert.equal(count(steps, "poll", "slskd"), 2);
    assert.equal(steps.length, (10 * MINUTE) / QBIT_SWEEP_MS + (10 * MINUTE) / SWEEP_MS + 4);
  }
});

test("a magnet waiting for its metadata stays parked until qBittorrent stops it, then checks its files once", async () => {
  const waiting = qbitPoll("magnet", { filesChecked: false });
  const queued = qbitPoll("queued", { filesChecked: false });
  torrents.set(waiting.pendingId, "metaDL");
  torrents.set(queued.pendingId, "queuedDL");
  await continuePipeline(waiting);
  await continuePipeline(queued);

  const metadata = await run(origin + 5 * MINUTE);
  assert.deepEqual(
    metadata.map((done) => done.phase),
    Array.from({ length: (5 * MINUTE) / QBIT_SWEEP_MS }, () => "sweep"),
  );

  torrents.set(waiting.pendingId, "stoppedDL");
  const woken = await run(origin + 6 * MINUTE);
  const polls = woken.filter((done) => done.phase === "poll");
  assert.deepEqual(
    polls.map((done) => [done.at - origin, done.jobId]),
    [[5 * MINUTE + QBIT_SWEEP_MS, waiting.jobId]],
  );
  const rows = new Map(parkedRows().map((row) => [row.payload?.jobId, row.payload]));
  assert.deepEqual(
    [waiting, queued].map(({ jobId }) => [
      rows.get(jobId)?.filesChecked,
      rows.get(jobId)?.parked,
      rows.get(jobId)?.progress,
    ]),
    [
      [true, true, 50],
      [false, true, 50],
    ],
  );
  assert.equal(torrents.get(waiting.pendingId), "downloading");
});

test("a shared event lookup rescues parked downloads when slskd keeps reporting stale progress", async () => {
  const names = ["first", "second"];
  const events = names.map((id) => ({
    type: "DownloadFileComplete" as const,
    data: {
      transfer: { id, username: "peer0", filename: id + ".flac", state: "Completed, Succeeded" },
      localFilename: id + "_renamed.flac",
    },
  }));
  for (const name of names) await continuePipeline(slskdPoll(name));
  vi.mocked(slskd.listDownloads).mockResolvedValue(
    names.map((id) => ({ id, state: "InProgress", bytesTransferred: 128 })),
  );
  vi.mocked(slskd.getEvents).mockResolvedValue({ events, count: 2, totalCount: 2 });
  await run(origin + SWEEP_MS);
  assert.equal(vi.mocked(slskd.getEvents).mock.calls.length, 0);
  vi.setSystemTime(origin + MINUTE);
  assert.equal((await step())?.phase, "sweep");
  const ready = downloadPipelineQueue
    .list()
    .flatMap(({ payload }) => (payload?.phase === "finalize" ? [payload.batch] : []));
  assert.deepEqual(
    ready,
    events.map(({ data }) => ({
      transfers: [data.transfer],
      localFilename: data.localFilename,
    })),
  );
  assert.equal(vi.mocked(slskd.getTransfer).mock.calls.length, 0);
  assert.equal(vi.mocked(slskd.getEvents).mock.calls.length, 1);
});

test("a stalled slskd transfer moves to the next candidate 30 minutes after its last progress", async () => {
  const payload = slskdPoll("stalled", 2);
  const stuck = { id: "stalled", state: "InProgress", bytesTransferred: 100, size: 400 };
  vi.spyOn(slskd, "getTransfer").mockImplementation(async () => stuck);
  vi.spyOn(slskd, "listDownloads").mockImplementation(async () => [stuck]);
  await continuePipeline(payload);

  const waiting = await run(origin + STALLED);
  assert.equal(count(waiting, "poll", "slskd"), 0);
  assert.equal(parkedRows()[0]?.payload?.progress, 25);
  const moved = await run(origin + 2 * STALLED);
  const [poll] = moved.filter((done) => done.phase === "poll");
  assert.equal(poll?.at, origin + SWEEP_MS + STALLED + 1);
  assert.equal(moved.find((done) => done.phase === "download")?.candidateIndex, 1);
});

test("an slskd transfer that waits in an uploader's queue moves on after 10 minutes when another candidate exists", async () => {
  const payload = slskdPoll("queued", 2);
  const queued = { id: "queued", state: "Queued, Remotely", bytesTransferred: 0 };
  vi.spyOn(slskd, "getTransfer").mockImplementation(async () => queued);
  vi.spyOn(slskd, "listDownloads").mockImplementation(async () => [queued]);
  await continuePipeline(payload);

  const waiting = await run(origin + QUEUED);
  assert.equal(count(waiting, "poll", "slskd"), 0);
  const moved = await run(origin + 2 * QUEUED);
  const [poll] = moved.filter((done) => done.phase === "poll");
  assert.equal(poll?.at, origin + SWEEP_MS + QUEUED + 1);
  assert.equal(moved.find((done) => done.phase === "download")?.candidateIndex, 1);
});

test("an slskd album with one file left waits out its 20 minute tail, counted from the sweep that saw it", async () => {
  const payload = slskdAlbumPoll("album", 3);
  setTransfer("album-0", "Completed, Succeeded");
  setTransfer("album-1", "Completed, Succeeded");
  setTransfer("album-2", "InProgress");
  await continuePipeline(payload);

  const waiting = await run(origin + SWEEP_MS + TAIL);
  assert.equal(count(waiting, "poll", "slskd"), 0);
  const woken = await run(origin + SWEEP_MS + TAIL + 1);
  assert.deepEqual(
    woken.slice(0, 2).map((done) => [done.at - origin, done.phase]),
    [
      [SWEEP_MS + TAIL + 1, "poll"],
      [SWEEP_MS + TAIL + 1, "finalize"],
    ],
  );
  assert.deepEqual(vi.mocked(slskd.deleteTransfer).mock.calls[0], [
    "peer",
    "album-2",
    { remove: true },
  ]);
});

test("an slskd album wakes at once when one of its transfers is missing from the list", async () => {
  const payload = slskdAlbumPoll("gone", 2);
  setTransfer("gone-0", "InProgress");
  await continuePipeline(payload);

  const steps = await run(origin + MINUTE);
  const [poll] = steps.filter((done) => done.phase === "poll");
  assert.equal(poll?.at, origin + SWEEP_MS);
});

test("every parked slskd download reads its own transfer when the list can't be read", async () => {
  const payloads = [slskdPoll("a"), slskdPoll("b")];
  for (const payload of payloads) setTransfer(payload.legacyTransfer.id, "InProgress");
  vi.spyOn(slskd, "listDownloads").mockRejectedValue(new Error("slskd is down"));
  for (const payload of payloads) await continuePipeline(payload);

  const steps = await run(origin + SWEEP_MS);
  assert.deepEqual(
    steps.map((done) => [done.phase, done.jobId]),
    [
      ["sweep", null],
      ["poll", payloads[0]?.jobId],
      ["poll", payloads[1]?.jobId],
    ],
  );
});

test("an slskd poll that ran before its window ended parks again on the deadline that poll computed", async () => {
  const payload = slskdPoll("steady", 2);
  const stuck = { id: "steady", state: "InProgress", bytesTransferred: 100 };
  vi.spyOn(slskd, "getTransfer").mockImplementation(async () => stuck);
  vi.spyOn(slskd, "listDownloads").mockRejectedValue(new Error("slskd is down"));
  await continuePipeline(payload);

  await run(origin + SWEEP_MS);
  assert.deepEqual(
    parkedRows().map((row) => row.run_at - origin),
    [SWEEP_MS + STALLED + 1],
  );
});

const timeline = (steps: Step[]) =>
  steps.map((done) => [(done.at - origin) / SECOND, done.phase, done.error]);

test("a new download is polled after 3, 6 and 12 seconds, then waits for the regular sweeps", async () => {
  await continuePipeline({ ...qbitPoll("new", { pollingSince: origin }), delaySeconds: 3 });

  assert.deepEqual(timeline(await run(origin + 45 * SECOND)), [
    [3, "poll", null],
    [6, "poll", null],
    [12, "poll", null],
    [15, "sweep", null],
    [30, "sweep", null],
    [45, "sweep", null],
  ]);
  assert.equal(parkedRows()[0]?.payload?.progress, 50);
});

test("a download that finishes in seconds is picked up by its first quick poll", async () => {
  const payload = qbitPoll("small", { pollingSince: origin });
  const other = qbitPoll("long");
  await continuePipeline(other);
  await continuePipeline({ ...payload, delaySeconds: 3 });
  const source = nativeDownloadSource("qbittorrent");
  assert.ok(source?.status);
  vi.spyOn(source, "status").mockImplementation(async ({ directory }) => {
    await writeFile(join(directory, "song.flac"), "audio");
    return { done: true, path: "song.flac" };
  });

  const steps = await run(origin + 3 * SECOND);
  assert.deepEqual(
    steps.slice(0, 2).map((done) => [done.at - origin, done.phase, done.jobId]),
    [
      [3 * SECOND, "poll", payload.jobId],
      [3 * SECOND, "finalize", payload.jobId],
    ],
  );
  assert.deepEqual(
    parkedRows().map((row) => row.payload?.jobId),
    [other.jobId],
  );
});

test("an slskd transfer whose file has moved is imported without another poll's wait", async () => {
  const payload = slskdPoll("moved");
  vi.spyOn(slskd, "getEvents").mockImplementation(async () => ({
    events: [
      {
        id: "event-1",
        timestamp: new Date(origin).toISOString(),
        type: "DownloadFileComplete" as const,
        data: {
          localFilename: "/downloads/moved.flac",
          remoteFilename: "moved.flac",
          transfer: { id: "moved", username: "peer0", filename: "moved.flac" },
        },
      },
    ],
    count: 1,
    totalCount: 1,
  }));
  setTransfer("moved", "Completed, Succeeded");
  await continuePipeline({ ...payload, delaySeconds: 3 });

  const steps = await run(origin + SWEEP_MS);
  assert.ok(steps.some((done) => done.phase === "finalize" && done.at - origin === SWEEP_MS));
});

test("an slskd transfer that completed without its event gets time to move its file", async () => {
  setTransfer("unmoved", "Completed, Succeeded");
  await continuePipeline(slskdPoll("unmoved"));

  assert.equal(count(await run(origin + SWEEP_MS), "finalize", "slskd"), 0);
  assert.equal(count(await run(origin + 2 * SWEEP_MS), "finalize", "slskd"), 1);
});

test("a torrent qBittorrent has not listed yet fails at its first regular poll, not at a quick one", async () => {
  const failed = vi.spyOn(downloadTracker, "setFailed");
  const payload = qbitPoll("unlisted", { pollingSince: origin });
  torrents.delete(payload.pendingId);
  await continuePipeline({ ...payload, delaySeconds: 3 });

  await run(origin + 14 * SECOND);
  assert.deepEqual(failed.mock.calls, []);

  const steps = await run(origin + 15 * SECOND);
  assert.deepEqual(timeline(steps), [
    [15, "sweep", null],
    [15, "poll", null],
  ]);
  assert.deepEqual(failed.mock.calls, [
    [payload.jobId, "qBittorrent: download failed: qBittorrent no longer has the torrent"],
  ]);
});

test("a sweep wakes the worker only after its changes have committed", async () => {
  const payload = qbitPoll("committed");
  await continuePipeline(payload);
  downloadTracker.setFailed(payload.jobId, "Removed by the user");
  const insideTransaction: boolean[] = [];
  const stopListening = onQueueWake("download-pipeline", () =>
    insideTransaction.push(db.inTransaction),
  );

  vi.setSystemTime(origin + QBIT_SWEEP_MS);
  const sweep = await step();
  stopListening();

  assert.equal(sweep?.phase, "sweep");
  assert.deepEqual(insideTransaction, [false]);
});

test("a contract source download fails a day after it started polling, and not before", async () => {
  const failed = vi.spyOn(downloadTracker, "setFailed");
  const payload = qbitPoll("endless");
  await continuePipeline(payload);
  const [parked] = parkedRows();
  assert.equal(parked?.run_at, payload.pollingSince + DAY);

  vi.setSystemTime(payload.pollingSince + DAY - 1);
  const before = await step();
  assert.deepEqual([before?.phase, before?.source], ["sweep", "qbittorrent"]);
  assert.equal(await step(), null);
  assert.equal(parkedRows().length, 1);

  vi.setSystemTime(payload.pollingSince + DAY);
  const last = await step();
  assert.deepEqual([last?.at, last?.phase], [payload.pollingSince + DAY, "poll"]);
  assert.deepEqual(failed.mock.calls, [
    [payload.jobId, "qBittorrent: download failed: didn't finish the download within a day"],
  ]);
});

test("a download queued before polls carried a start time keeps the polls it has already made", async () => {
  const failed = vi.spyOn(downloadTracker, "setFailed");
  const { pollingSince: _, ...payload } = qbitPoll("older");
  downloadPipelineQueue.enqueue({ ...payload, pollAttempts: 5759 }, { runAt: origin });

  const steps = await run(origin + MINUTE);
  assert.deepEqual(
    steps.map((done) => [done.at - origin, done.phase]),
    [
      [0, "poll"],
      [QBIT_SWEEP_MS, "poll"],
      [QBIT_SWEEP_MS, "sweep"],
    ],
  );
  assert.deepEqual(failed.mock.calls, [
    [payload.jobId, "qBittorrent: download failed: didn't finish the download within a day"],
  ]);
});

test("an unreadable client wakes every parked download, and each fails after 30 minutes through the worker's retries", async () => {
  const outcome: { failed?: { jobId: string; message: string; at: number } } = {};
  vi.spyOn(downloadTracker, "setFailed").mockImplementation((jobId, message) => {
    outcome.failed = { jobId, message: String(message), at: Date.now() };
    return true;
  });
  const payload = qbitPoll("unreachable");
  await continuePipeline(payload);
  torrentsUp = false;
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    now: Date.now(),
  });
  void startDownloadPipelineWorker();

  const running = db.prepare<[], { count: number }>(
    `SELECT COUNT(*) AS count FROM jobs WHERE queue = 'download-pipeline' AND state = 'running'`,
  );
  for (let turns = 0; turns < 100_000 && !outcome.failed; turns += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (running.get()?.count || downloadPipelineQueue.hasClaimableJobs()) continue;
    const due = downloadPipelineQueue.nextDueAt();
    if (due == null) break;
    await vi.advanceTimersByTimeAsync(due - Date.now() + 5);
  }
  await stopDownloadPipelineWorker();

  assert.equal(outcome.failed?.jobId, payload.jobId);
  assert.match(String(outcome.failed?.message), /qBittorrent is down/);
  const elapsed = Number(outcome.failed?.at) - origin;
  assert.equal(elapsed, 1_935_625);
  assert.deepEqual(
    db
      .prepare<[string], { state: string; attempts: number }>(
        `SELECT state, attempts FROM jobs WHERE state = 'failed' AND json_extract(payload, '$.jobId') = ?`,
      )
      .all(payload.jobId),
    [{ state: "failed", attempts: 5 }],
  );
});

test("a client that comes back clears the unreadable count and parks its downloads again", async () => {
  const failed = vi.spyOn(downloadTracker, "setFailed");
  const warned = vi.spyOn(logger, "warn");
  const payload = qbitPoll("recovers");
  await continuePipeline(payload);
  torrentsUp = false;

  const outage = await run(origin + 5 * MINUTE);
  assert.equal(count(outage, "poll", "qbittorrent"), (5 * MINUTE) / QBIT_SWEEP_MS);
  assert.equal(parkedRows()[0]?.payload?.unreadPolls, (5 * MINUTE) / QBIT_SWEEP_MS);

  torrentsUp = true;
  const back = await run(origin + 10 * MINUTE);
  assert.equal(count(back, "poll", "qbittorrent"), 0);
  assert.equal(parkedRows()[0]?.payload?.unreadPolls, 0);
  assert.deepEqual(failed.mock.calls, []);
  assert.deepEqual(
    warned.mock.calls.map(([source, message]) => [source, message]),
    [["qbittorrent", "Could not read a download; waiting"]],
  );
});

test("a download past its day limit fails at its next poll even when its client can't be read", async () => {
  const failed = vi.spyOn(downloadTracker, "setFailed");
  const payload = { ...qbitPoll("expired"), pollingSince: origin - DAY };
  torrentsUp = false;
  await continuePipeline(payload);

  const steps = await run(origin + MINUTE);
  assert.equal(count(steps, "poll", "qbittorrent"), 1);
  assert.deepEqual(
    failed.mock.calls.map(([jobId]) => jobId),
    [payload.jobId],
  );
  assert.match(String(failed.mock.calls[0]?.[1]), /within a day/);
});

test("a download whose source is switched off runs its own poll at the next sweep", async () => {
  const failed = vi.spyOn(downloadTracker, "setFailed");
  const payload = qbitPoll("switched-off");
  await continuePipeline(payload);
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    integrations: {
      ...dbOps.getSettings().integrations,
      qbittorrent: { enabled: false, url: "http://127.0.0.1:9", username: "a", password: "b" },
    },
  });

  const steps = await run(origin + MINUTE);
  assert.deepEqual(
    steps.map((done) => [done.at - origin, done.phase]),
    [
      [QBIT_SWEEP_MS, "sweep"],
      [QBIT_SWEEP_MS, "poll"],
    ],
  );
  assert.deepEqual(failed.mock.calls, [
    [payload.jobId, "qBittorrent: qBittorrent is not configured"],
  ]);
});

test("a parked download whose job already ended runs its own poll, and its sweeps stop", async () => {
  const payload = qbitPoll("ended");
  await continuePipeline(payload);
  downloadTracker.setFailed(payload.jobId, "Removed by the user");

  const steps = await run(origin + MINUTE);
  assert.deepEqual(
    steps.map((done) => [done.at - origin, done.phase]),
    [
      [QBIT_SWEEP_MS, "sweep"],
      [QBIT_SWEEP_MS, "poll"],
    ],
  );
  assert.deepEqual(downloadPipelineQueue.list(), []);
});

test("a parked download whose check throws runs its own poll while the others stay parked", async () => {
  const broken = qbitPoll("broken");
  const fine = qbitPoll("fine");
  await continuePipeline(broken);
  await continuePipeline(fine);
  const getJob = downloadTracker.getJob.bind(downloadTracker);
  vi.spyOn(downloadTracker, "getJob").mockImplementation((id) => {
    if (id === broken.jobId) throw new Error("job lookup failed");
    return getJob(id);
  });

  const steps = await run(origin + MINUTE);
  assert.deepEqual(
    steps.map((done) => [done.at - origin, done.phase, done.jobId, done.error]),
    [
      [QBIT_SWEEP_MS, "sweep", null, null],
      [QBIT_SWEEP_MS, "poll", broken.jobId, "job lookup failed"],
      ...[2, 3, 4].map((sweep) => [sweep * QBIT_SWEEP_MS, "sweep", null, null]),
    ],
  );
  assert.deepEqual(
    parkedRows().map((row) => row.payload?.jobId),
    [fine.jobId],
  );
});

test("a download cancelled while parked never runs and its sweep stops", async () => {
  const payload = qbitPoll("cancelled");
  await continuePipeline(payload);
  const parked = downloadPipelineQueue.list().find((row) => row.payload?.jobId === payload.jobId);
  assert.ok(parked);
  assert.equal(downloadPipelineQueue.cancel(parked.id), true);
  torrents.delete(payload.pendingId);

  const steps = await run(origin + 10 * MINUTE);
  assert.deepEqual(
    steps.map((done) => [done.at - origin, done.phase, done.source]),
    [[QBIT_SWEEP_MS, "sweep", "qbittorrent"]],
  );
  assert.deepEqual(downloadPipelineQueue.list(), []);
});

test("tracks that move on to slskd wait for a place without holding one of the worker's, oldest first", async () => {
  const { concurrency } = dbOps.getSettings().playlistWorker;
  const search = (name: string, triedSources: string[], running = false) => ({
    phase: "search",
    source: "slskd" as const,
    jobId: addJob(name),
    playlistId: "poll-sweeps",
    playlistGeneration: 0,
    allowedSources: ["slskd"],
    triedSources,
    ...(running && { searchQueries: [name] }),
  });
  const rows = (phase: string) =>
    downloadPipelineQueue.list().filter((row) => row.payload?.phase === phase);
  const running = Array.from({ length: concurrency }, (_, index) =>
    search(`running-${index}`, ["tidarr"], true),
  );
  const waiting = Array.from({ length: 3 }, (_, index) => search(`waiting-${index}`, ["tidarr"]));
  for (const payload of [...running, ...waiting]) await continuePipeline(payload);

  assert.equal(rows("search").length, concurrency);
  assert.deepEqual(
    rows("waiting").map((row) => row.payload?.jobId),
    waiting.map(({ jobId }) => jobId),
  );
  assert.equal(countLimitedSearches(), 0);
  // A search that ends, or is cancelled, gives its place to the oldest waiting track.
  const [first, second] = rows("search");
  assert.ok(first && second);
  downloadPipelineQueue.cancel(first.id);
  afterPipelineJob(search("ended", ["tidarr"], true));
  assert.deepEqual(
    rows("waiting").map((row) => row.payload?.jobId),
    waiting.slice(1).map(({ jobId }) => jobId),
  );
  assert.equal(rows("search").length, concurrency);
  const cancelled = String(second.payload?.jobId);
  await cancelDownloadWorkForJobs([trackedJob(downloadTracker, cancelled)]);
  assert.deepEqual(
    rows("waiting").map((row) => row.payload?.jobId),
    waiting.slice(2).map(({ jobId }) => jobId),
  );

  // A track that starts at slskd was let in by the worker, so it goes on and counts.
  await continuePipeline(search("starts-here", []));
  assert.equal(rows("search").length, concurrency + 1);
  assert.equal(countLimitedSearches(), 1);
});

test("starting the pipeline worker arms a sweep for each source with parked downloads", async () => {
  await continuePipeline(qbitPoll("restart"));
  for (const row of downloadPipelineQueue.list())
    if (row.payload?.phase === "sweep") downloadPipelineQueue.cancel(row.id);
  assert.deepEqual(
    downloadPipelineQueue.list().map((row) => row.payload?.phase),
    ["poll"],
  );

  void startDownloadPipelineWorker();
  await stopDownloadPipelineWorker();

  const sweeps = downloadPipelineQueue.list().filter((row) => row.payload?.phase === "sweep");
  assert.deepEqual(
    sweeps.map((row) => row.payload?.source),
    ["qbittorrent"],
  );
});

test("a rejected transfer from a sweep needs no status or event lookup", async () => {
  const single = slskdPoll("swept-fail", 2);
  setTransfer(single.legacyTransfer.id, "Completed, Rejected");
  await continuePipeline(single);
  const steps = await run(origin + SWEEP_MS);
  assert.equal(count(steps, "poll", "slskd"), 1);
  assert.equal(vi.mocked(slskd.getTransfer).mock.calls.length, 0);
  assert.equal(vi.mocked(slskd.getEvents).mock.calls.length, 0);
});

test("a settled album reads saved filenames once without repeating status lookups", async () => {
  const album = slskdAlbumPoll("swept-album", 3);
  for (const transfer of album.albumTransfers) setTransfer(transfer.id, "Completed, Succeeded");
  await continuePipeline(album);
  const steps = await run(origin + SWEEP_MS);
  assert.equal(count(steps, "poll", "slskd"), 1);
  assert.equal(vi.mocked(slskd.getTransfer).mock.calls.length, 0);
  assert.equal(vi.mocked(slskd.getEvents).mock.calls.length, 1);
});
