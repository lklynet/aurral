import { afterAll, afterEach, beforeEach, test, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import {
  configureLibraryDownloadsBroadcast,
  flushLibraryDownloadsChanged,
  markLibraryDownloadsChanged,
} from "../../backend/services/downloadJobs/libraryDownloadsChanged.ts";

const [isolatedState, { db }, { downloadTracker }] = await setupIsolatedBackend(
  "library-downloads-changed",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
);

const SIGNAL = "library:library_downloads_changed";
let sent: string[] = [];

beforeEach(() => {
  resetDatabase(db);
  sent = [];
  configureLibraryDownloadsBroadcast((channel, data) => sent.push(`${channel}:${data.type}`));
});

afterEach(() => {
  if (vi.isFakeTimers()) vi.runAllTimers();
  vi.useRealTimers();
  configureLibraryDownloadsBroadcast(null);
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("a burst of Library job updates sends one signal, and a quiet queue sends none", () => {
  vi.useFakeTimers();
  markLibraryDownloadsChanged();
  markLibraryDownloadsChanged();
  markLibraryDownloadsChanged();
  assert.deepEqual(sent, [SIGNAL]);
  vi.advanceTimersByTime(5_000);
  assert.deepEqual(sent, [SIGNAL, SIGNAL]);
  vi.advanceTimersByTime(60_000);
  assert.deepEqual(sent, [SIGNAL, SIGNAL]);
});

test("a Library job entering and leaving the active list signals the client", () => {
  vi.useFakeTimers();
  const id = downloadTracker.addJob({ artistName: "Artist", trackName: "Song" }, "library");
  assert.ok(id);
  assert.deepEqual(sent, [SIGNAL]);
  assert.equal(downloadTracker.setCancelled(id), true);
  vi.advanceTimersByTime(5_000);
  assert.deepEqual(sent, [SIGNAL, SIGNAL]);
});

test("a playlist job does not signal the Library's active list", () => {
  downloadTracker.addJob({ artistName: "Artist", trackName: "Song" }, "flow-1");
  assert.deepEqual(sent, []);
});

test("removing a Library job signals once, after the job is deleted", () => {
  vi.useFakeTimers();
  const id = downloadTracker.addJob({ artistName: "Artist", trackName: "Song" }, "library");
  assert.ok(id);
  vi.advanceTimersByTime(5_000);
  sent = [];

  const stillPresentWhenSignaled: boolean[] = [];
  configureLibraryDownloadsBroadcast((channel, data) => {
    sent.push(`${channel}:${data.type}`);
    stillPresentWhenSignaled.push(downloadTracker.getJob(id) !== null);
  });

  assert.equal(downloadTracker.removeJob(id), true);
  vi.advanceTimersByTime(5_000);
  assert.deepEqual(stillPresentWhenSignaled, [false]);
  assert.deepEqual(sent, [SIGNAL]);
});

test("flushing Library download changes delivers a queued completion immediately without duplicating", () => {
  vi.useFakeTimers();
  markLibraryDownloadsChanged();
  markLibraryDownloadsChanged();
  assert.deepEqual(sent, [SIGNAL]);

  flushLibraryDownloadsChanged();
  assert.deepEqual(sent, [SIGNAL, SIGNAL]);

  flushLibraryDownloadsChanged();
  vi.advanceTimersByTime(10_000);
  assert.deepEqual(sent, [SIGNAL, SIGNAL]);
});
