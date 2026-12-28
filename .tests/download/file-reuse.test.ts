import { createTrackedJob, trackedJob } from "./fixtures.ts";
import { afterAll, beforeEach, test, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import fs from "fs/promises";
import path from "path";
import * as v from "valibot";

import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { dbOps },
  trackerModule,
  reuseModule,
  playlistConfigModule,
  playlistManagerModule,
  libraryStore,
  { clearScheduledLibraryScan, getScheduledLibraryScanJobId, noteLibraryScanned },
  { libraryScanQueue },
  { parseJobPayload },
] = await setupIsolatedBackend(
  "file-reuse",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadJobs/fileReuse.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/playlists/playlistManager.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/libraryScanWorker.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/services/jobs/queue.ts"),
);

const { downloadTracker } = trackerModule;
const { flowPlaylistConfig } = playlistConfigModule;
const { playlistManager } = playlistManagerModule;
const {
  pathsShareDevice,
  resolveRepairTrackSource,
  reuseTrackForPlaylist,
  repairJobsUnderRemovedPlaylistDir,
  repairOrphanedPlaylistTrackPaths,
  repairReusableTrackLinks,
  restoreCompletedTrack,
  followChangedLibraryFiles,
  relocateSharedFilesBeforePlaylistRemoval,
  removePlaylistFileIfUnshared,
} = reuseModule;

const downloadRoot = process.env.LIBRARY_FOLDER;
assert.ok(downloadRoot != null);
const sharedRecordingSourcePath = path.join(
  downloadRoot,
  "RaverRose",
  "Original EP",
  "01 - Shared Track.flac",
);

beforeEach(async () => {
  await resetDatabase(db);
  dbOps.updateSettings({
    integrations: {},
    onboardingComplete: true,
    flows: [],
    staticPlaylists: [],
  });
  downloadTracker.clearAll();
  await fs.rm(downloadRoot, { recursive: true, force: true });
});

afterAll(async () => {
  const { downloadWorker } = await import("../../backend/services/downloadJobs/downloadWorker.ts");
  await downloadWorker.stopAndDrain();
  await cleanupIsolatedState(isolatedState);
});

test("pathsShareDevice compares directory roots without ascending to filesystem root", async () => {
  const sharedRoot = path.join(isolatedState.baseDir, "media");
  const musicDir = path.join(sharedRoot, "music", "Artist", "Album");
  const downloadsDir = path.join(sharedRoot, "downloads", "aurral");
  const trackPath = path.join(musicDir, "Artist_Album_01_Track.mp3");
  await fs.mkdir(musicDir, { recursive: true });
  await fs.mkdir(downloadsDir, { recursive: true });
  await fs.writeFile(trackPath, "audio");

  assert.equal(await pathsShareDevice(trackPath, downloadsDir), true);
  assert.equal(await pathsShareDevice(trackPath, path.join(sharedRoot, "downloads")), true);
});

test("reuseTrackForPlaylist references a completed Aurral track path", async () => {
  const track = {
    artistName: "System of a Down",
    trackName: "Chop Suey",
    albumName: "Toxicity",
  };
  const sourcePath = path.join(
    downloadRoot,
    "_flows",
    "source-flow",
    "System of a Down",
    "Toxicity",
    "Chop Suey.flac",
  );
  await fs.mkdir(path.dirname(sourcePath), { recursive: true });
  await fs.writeFile(sourcePath, "audio");
  const sourceJobId = createTrackedJob(downloadTracker, track, "source-flow");
  assert.ok(sourceJobId != null);
  downloadTracker.setDone(sourceJobId, sourcePath, track.albumName);
  downloadTracker.updateMetadata(sourceJobId, { albumMbid: "toxicity" });

  const result = await reuseTrackForPlaylist(track, "target-flow", {
    downloadRoot,
  });

  assert.equal(result.reused, true);
  assert.equal(result.sourceType, "aurral");
  assert.equal(result.finalPath, sourcePath);
  assert.equal(downloadTracker.getJob(result.jobId)?.status, "done");
  assert.equal(downloadTracker.getJob(result.jobId)?.finalPath, sourcePath);
  assert.equal(downloadTracker.getJob(result.jobId)?.albumMbid, "toxicity");
});

test("adding a flow track to the Library moves its file into the Library folder", async () => {
  const flow = flowPlaylistConfig.createFlow({
    name: "Source Flow",
    size: 10,
  });
  const track = {
    artistName: "Julia Holter",
    trackName: "Betsy on the Roof",
    albumName: "Wilderness",
  };
  const flowPath = path.join(
    downloadRoot,
    "_flows",
    flow.id,
    "Julia Holter",
    "Wilderness",
    "Betsy.flac",
  );
  await fs.mkdir(path.dirname(flowPath), { recursive: true });
  await fs.writeFile(flowPath, "audio");
  const flowJobId = createTrackedJob(downloadTracker, track, flow.id);
  assert.ok(flowJobId != null);
  downloadTracker.setDone(flowJobId, flowPath, track.albumName);
  vi.spyOn(playlistManager, "requestPlaylistSync").mockImplementation(() => null);

  const result = await reuseTrackForPlaylist(track, "library", {
    downloadRoot,
  });

  const libraryPath = path.join(downloadRoot, "Julia Holter", "Wilderness", "Betsy.flac");
  assert.equal(result.finalPath, libraryPath);
  assert.equal(downloadTracker.getJob(flowJobId)?.finalPath, libraryPath);
  await assert.rejects(fs.access(flowPath));
});

test("reusing an existing track for a flow does not schedule a full library scan", async () => {
  const flow = flowPlaylistConfig.createFlow({
    name: "Reuse Flow",
    size: 10,
  });
  const track = {
    artistName: "System of a Down",
    trackName: "Chop Suey",
    albumName: "Toxicity",
  };
  const sourcePath = path.join(
    downloadRoot,
    "_flows",
    flow.id,
    "System of a Down",
    "Toxicity",
    "Chop Suey.flac",
  );
  await fs.mkdir(path.dirname(sourcePath), { recursive: true });
  await fs.writeFile(sourcePath, "audio");
  const scheduleScanLibrary = vi
    .spyOn(playlistManager, "scheduleScanLibrary")
    .mockImplementation(() => 1);
  vi.spyOn(playlistManager, "requestPlaylistSync").mockImplementation(() => null);

  const result = await reuseTrackForPlaylist(track, flow.id, {
    downloadRoot,
  });
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(result.reused, true);
  assert.equal(scheduleScanLibrary.mock.calls.length, 0);
});

test("reuseTrackForPlaylist detects and reuses local audio file from disk without prior tracker job (#741)", async () => {
  const track = {
    artistName: "Ella Langley",
    trackName: "Choosin' Texas",
    albumName: "Hungover",
  };
  const localFilePath = path.join(downloadRoot, "Ella Langley", "Hungover", "Choosin' Texas.flac");
  await fs.mkdir(path.dirname(localFilePath), { recursive: true });
  await fs.writeFile(localFilePath, "audio");

  const result = await reuseTrackForPlaylist(track, "library", {
    downloadRoot,
  });

  assert.equal(result.reused, true);
  assert.equal(result.sourceType, "aurral");
  assert.equal(result.finalPath, localFilePath);
  assert.equal(downloadTracker.getJob(result.jobId)?.status, "done");
  assert.equal(downloadTracker.getJob(result.jobId)?.finalPath, localFilePath);
});

test("reuseTrackForPlaylist finds a local file named with its album position", async () => {
  const track = {
    artistName: "Numbered Artist",
    trackName: "Second Song",
    albumName: "Numbered Album",
  };
  const albumDir = path.join(downloadRoot, "Numbered Artist", "Numbered Album");
  await fs.mkdir(albumDir, { recursive: true });
  await fs.writeFile(path.join(albumDir, "01 - Other Second Song.flac"), "audio");
  const localFilePath = path.join(albumDir, "02 - Second Song.flac");
  await fs.writeFile(localFilePath, "audio");

  const result = await reuseTrackForPlaylist(track, "library", {
    downloadRoot,
  });

  assert.equal(result.reused, true);
  assert.equal(result.finalPath, localFilePath);

  const reprise = {
    artistName: "Numbered Artist",
    trackName: "Theme",
    albumName: "Repeated Album",
    trackNumber: 9,
  };
  const repeatedDir = path.join(downloadRoot, "Numbered Artist", "Repeated Album");
  await fs.mkdir(repeatedDir, { recursive: true });
  await fs.writeFile(path.join(repeatedDir, "01 - Theme.flac"), "audio");
  const options = { downloadRoot };
  assert.equal((await reuseTrackForPlaylist(reprise, "library", options)).reused, false);
  const reprisePath = path.join(repeatedDir, "09 - Theme.flac");
  await fs.writeFile(reprisePath, "audio");
  assert.equal((await reuseTrackForPlaylist(reprise, "library", options)).finalPath, reprisePath);

  const discDir = path.join(downloadRoot, "Numbered Artist", "Two Disc Album");
  const onDisc = (discNumber: number | null) => ({
    artistName: "Numbered Artist",
    trackName: "Bomb",
    albumName: "Two Disc Album",
    trackNumber: 3,
    discNumber,
  });
  await fs.mkdir(discDir, { recursive: true });
  const secondDiscPath = path.join(discDir, "2-03 - Bomb.flac");
  await fs.writeFile(secondDiscPath, "audio");
  assert.equal((await reuseTrackForPlaylist(onDisc(1), "library", options)).reused, false);
  assert.equal(
    (await reuseTrackForPlaylist(onDisc(2), "library", options)).finalPath,
    secondDiscPath,
  );
  const firstDiscPath = path.join(discDir, "03 - Bomb.flac");
  await fs.writeFile(firstDiscPath, "audio");
  assert.equal(
    (await reuseTrackForPlaylist(onDisc(null), "library", options)).finalPath,
    firstDiscPath,
  );

  const unnumbered = (discNumber: number | null) => ({
    artistName: "Numbered Artist",
    trackName: "Song",
    albumName: "Unnumbered Album",
    discNumber,
  });
  const unnumberedDir = path.join(downloadRoot, "Numbered Artist", "Unnumbered Album");
  await fs.mkdir(unnumberedDir, { recursive: true });
  await fs.writeFile(path.join(unnumberedDir, "2-03 - Song.flac"), "audio");
  for (const discNumber of [1, null]) {
    assert.equal(
      (await reuseTrackForPlaylist(unnumbered(discNumber), "library", options)).reused,
      false,
    );
  }
  const unnumberedPath = path.join(unnumberedDir, "03 - Song.flac");
  await fs.writeFile(unnumberedPath, "audio");
  assert.equal(
    (await reuseTrackForPlaylist(unnumbered(1), "library", options)).finalPath,
    unnumberedPath,
  );
});

test("library reuse does not cross album boundaries for the same track title", async () => {
  const sourceTrack = {
    artistName: "Amigo the Devil",
    trackName: "Hell and You",
    albumName: "Everything is Fine",
    albumMbid: "everything-is-fine",
    trackMbid: "everything-track",
  };
  const sourcePath = path.join(
    downloadRoot,
    "_flows",
    "source-flow",
    "Amigo the Devil",
    "Everything is Fine",
    "Hell and You.flac",
  );
  await fs.mkdir(path.dirname(sourcePath), { recursive: true });
  await fs.writeFile(sourcePath, "audio");
  const sourceJobId = createTrackedJob(downloadTracker, sourceTrack, "source-flow");
  assert.ok(sourceJobId != null);
  downloadTracker.setDone(sourceJobId, sourcePath, sourceTrack.albumName);

  const result = await reuseTrackForPlaylist(
    {
      artistName: "Amigo the Devil",
      trackName: "Hell and You",
      albumName: "Volume 1",
      albumMbid: "volume-1",
      trackMbid: "volume-1-track",
    },
    "library",
    { downloadRoot },
  );

  assert.equal(result.reused, false);
});

test("restoreCompletedTrack requeues done jobs when the file and reuse source are missing", async () => {
  const track = {
    artistName: "Deftones",
    trackName: "Change",
    albumName: "White Pony",
  };
  const missingPath = path.join(downloadRoot, "_flows", "flow-playlist", "Change.flac");
  const jobId = createTrackedJob(downloadTracker, track, "flow-playlist");
  assert.ok(jobId != null);
  downloadTracker.setDone(jobId, missingPath, track.albumName);

  const result = await restoreCompletedTrack(trackedJob(downloadTracker, jobId), {
    downloadRoot,
    resolveSource: async () => ({ source: null, reason: "No source" }),
  });

  assert.equal(result.action, "requeued");
  assert.equal(downloadTracker.getJob(jobId)?.status, "pending");
  assert.equal(downloadTracker.getJob(jobId)?.finalPath, null);

  const offlinePath = path.join(isolatedState.baseDir, "readonly", "Deftones", "Change.flac");
  libraryStore.upsertLibraryMediaFile({
    trackId: libraryStore.upsertLibraryTrack({
      identityKey: "recording:change",
      title: "Change",
    }).id,
    source: "readonly",
    path: offlinePath,
  });
  libraryStore.markLibraryMediaFilesUnavailable("readonly", [offlinePath]);
  const offlineJobId = createTrackedJob(downloadTracker, track, "library");
  downloadTracker.setDone(offlineJobId, offlinePath, track.albumName, offlinePath);

  const offline = await restoreCompletedTrack(trackedJob(downloadTracker, offlineJobId), {
    downloadRoot,
    resolveSource: async () => ({ source: null, reason: "No source" }),
  });

  assert.equal(offline.action, "skipped");
  assert.equal(downloadTracker.getJob(offlineJobId)?.finalPath, offlinePath);
});

test("repairJobsUnderRemovedPlaylistDir requeues other playlists that reused a deleted flow folder", async () => {
  const track = {
    artistName: "Metric",
    trackName: "Victim of Luck",
    albumName: "Romanticize the Dive",
  };
  const deletedFlowId = "deleted-flow";
  const reusedPath = path.join(
    downloadRoot,
    "_flows",
    deletedFlowId,
    "Metric",
    "Romanticize the Dive",
    "Victim of Luck.mp3",
  );
  const jobId = createTrackedJob(downloadTracker, track, "active-playlist");
  assert.ok(jobId != null);
  downloadTracker.setDone(jobId, reusedPath, track.albumName);
  const borrower = flowPlaylistConfig.createStaticPlaylist({
    name: "Borrower",
    tracks: [{ ...track, canonicalJobId: jobId }],
  });
  const playlistSync = vi
    .spyOn(playlistManager, "requestPlaylistSync")
    .mockImplementation(() => null);
  const scheduleScanLibrary = vi
    .spyOn(playlistManager, "scheduleScanLibrary")
    .mockImplementation(() => 1);

  const result = await repairJobsUnderRemovedPlaylistDir(deletedFlowId, {
    downloadRoot,
    resolveSource: async () => ({ source: null, reason: "No source" }),
  });

  assert.equal(result.requeued, 1);
  assert.equal(downloadTracker.getJob(jobId)?.status, "pending");
  assert.equal(downloadTracker.getJob(jobId)?.finalPath, null);
  assert.equal(scheduleScanLibrary.mock.calls.length, 0);
  assert.deepEqual(playlistSync.mock.calls, [[["active-playlist", borrower.id]]]);
});

test("repairOrphanedPlaylistTrackPaths finds removed playlist ids from missing file paths", async () => {
  const track = {
    artistName: "Metric",
    trackName: "Victim of Luck",
    albumName: "Romanticize the Dive",
  };
  const deletedFlowId = "56cb64eb-e545-4760-bb29-58ad2ccaccea";
  const reusedPath = path.join(
    downloadRoot,
    "_flows",
    deletedFlowId,
    "Metric",
    "Romanticize the Dive",
    "Victim of Luck.mp3",
  );
  const jobId = createTrackedJob(downloadTracker, track, "active-playlist");
  assert.ok(jobId != null);
  downloadTracker.setDone(jobId, reusedPath, track.albumName);
  const activeFlow = flowPlaylistConfig.createFlow({
    name: "Active",
    size: 10,
  });
  const activeJobId = createTrackedJob(downloadTracker, track, activeFlow.id);
  assert.ok(activeJobId != null);
  downloadTracker.setDone(
    activeJobId,
    path.join(downloadRoot, "_flows", activeFlow.id, "Missing.mp3"),
    track.albumName,
  );

  const result = await repairOrphanedPlaylistTrackPaths({
    downloadRoot,
    resolveSource: async () => ({ source: null, reason: "No source" }),
  });

  assert.deepEqual(result.removedIds, [deletedFlowId]);
  assert.equal(result.requeued, 1);
  assert.equal(downloadTracker.getJob(jobId)?.status, "pending");
});

test("repairReusableTrackLinks requeues missing completed tracks and refreshes playlists", async () => {
  const track = {
    artistName: "Portishead",
    trackName: "Glory Box",
    albumName: "Dummy",
  };
  const missingPath = path.join(downloadRoot, "_flows", "flow-playlist", "Glory Box.flac");
  const jobId = createTrackedJob(downloadTracker, track, "flow-playlist");
  assert.ok(jobId != null);
  downloadTracker.setDone(jobId, missingPath, track.albumName);
  const scheduleScanLibrary = vi
    .spyOn(playlistManager, "scheduleScanLibrary")
    .mockImplementation(() => 1);

  const result = await repairReusableTrackLinks({
    downloadRoot,
    resolveSource: async () => ({ source: null, reason: "No source" }),
  });

  assert.equal(result.requeued, 1);
  assert.equal(downloadTracker.getJob(jobId)?.status, "pending");
  assert.equal(scheduleScanLibrary.mock.calls.length, 0);
});

test("repairReusableTrackLinks checks every finished track in turn and starts over", async () => {
  const filePath = path.join(isolatedState.baseDir, "present.flac");
  await fs.writeFile(filePath, "audio");
  const jobIds: string[] = [];
  for (const trackName of ["One", "Two", "Three"]) {
    const jobId = createTrackedJob(
      downloadTracker,
      {
        artistName: "Band",
        trackName,
      },
      "library",
    );
    assert.ok(jobId != null);
    downloadTracker.setDone(jobId, filePath, "Album");
    jobIds.push(jobId);
  }
  const [first, second, third] = jobIds.sort();
  const setCreatedAt = db.prepare("UPDATE download_jobs SET created_at = ? WHERE id = ?");
  for (const [index, jobId] of [third, second, first].entries()) {
    setCreatedAt.run(index, jobId);
  }
  createTrackedJob(
    downloadTracker,
    {
      artistName: "Band",
      trackName: "Waiting",
    },
    "library",
  );

  const cursors = [];
  let cursor = 0;
  for (let run = 0; run < 3; run += 1) {
    const result = await repairReusableTrackLinks({
      downloadRoot,
      batchSize: 2,
      cursor,
    });
    assert.equal(result.total, 3);
    cursor = result.nextCursor;
    cursors.push(cursor);
  }

  assert.deepEqual(cursors, [2, 1, 0]);

  await fs.rm(filePath);
  const sweepMissing = () =>
    repairReusableTrackLinks({
      downloadRoot,
      batchSize: 3,
      cursor: 1,
      resolveSource: async () => ({ source: null, reason: "No source" }),
    });
  await sweepMissing();
  noteLibraryScanned({
    includeReadOnly: true,
    changedPaths: null,
    startedAt: Date.now() + 1000,
  });
  await sweepMissing();
  const queued = db
    .prepare("SELECT id FROM download_jobs WHERE status = 'pending' ORDER BY queue_rank")
    .pluck()
    .all()
    .filter((jobId) => jobIds.includes(String(jobId)));
  assert.deepEqual(queued, [second, third, first]);
});

test("repairReusableTrackLinks downloads a missing Library file again only once a scan of every folder cannot find it", async () => {
  const addJob = (trackName: string) => {
    const jobId = createTrackedJob(
      downloadTracker,
      {
        artistName: "Band",
        trackName,
      },
      "library",
    );
    downloadTracker.setDone(jobId, path.join(downloadRoot, "Band", `${trackName}.flac`), "Album");
    return jobId;
  };
  const moved = addJob("Moved");
  const deleted = addJob("Deleted");
  const movedPath = path.join(isolatedState.baseDir, "moved.flac");
  await fs.writeFile(movedPath, "audio");
  let indexed = false;
  const sweep = (batchSize = 50) =>
    repairReusableTrackLinks({
      downloadRoot,
      batchSize,
      resolveSource: async (track) =>
        indexed && track.trackName === "Moved"
          ? {
              source: {
                sourceType: "readonly",
                sourcePath: movedPath,
                albumName: "Album",
              },
              reason: null,
            }
          : { source: null, reason: "No source" },
    });

  const before = Date.now();
  const first = await sweep();
  assert.deepEqual([first.repaired, first.requeued], [0, 0]);
  const scanJob = libraryScanQueue.getJob(getScheduledLibraryScanJobId() ?? 0);
  assert.deepEqual(parseJobPayload(scanJob?.payload), {
    force: false,
    includeReadOnly: true,
    changedPaths: null,
  });

  const later = Date.now() + 1000;
  for (const scan of [
    {
      includeReadOnly: true,
      changedPaths: null,
      startedAt: before - 1000,
    },
    {
      includeReadOnly: true,
      changedPaths: [movedPath],
      startedAt: later,
    },
    { includeReadOnly: false, changedPaths: null, startedAt: later },
  ]) {
    noteLibraryScanned(scan);
    assert.equal((await sweep()).requeued, 0);
  }

  indexed = true;
  noteLibraryScanned({
    includeReadOnly: true,
    changedPaths: null,
    startedAt: later,
  });
  const last = await sweep(1);
  assert.deepEqual([last.repaired, last.requeued], [1, 1]);
  assert.equal(trackedJob(downloadTracker, moved).finalPath, movedPath);
  assert.equal(trackedJob(downloadTracker, deleted).status, "pending");
  assert.deepEqual(dbOps.getJSONSetting("missingDownloadsSince", v.unknown()), {});
});

test("repairReusableTrackLinks scans after repairing a library track", async () => {
  const track = {
    artistName: "Portishead",
    trackName: "Glory Box",
    albumName: "Dummy",
  };
  const sourcePath = path.join(isolatedState.baseDir, "library-source.flac");
  await fs.writeFile(sourcePath, "audio");
  libraryStore.upsertLibraryMediaFile({
    trackId: libraryStore.upsertLibraryTrack({
      identityKey: "recording:glory-box",
      title: "Glory Box",
    }).id,
    source: "aurral",
    path: sourcePath,
    quality: {
      format: "FLAC",
      bitrate: 900_000,
      sampleRate: 44100,
      bitsPerSample: 16,
    },
  });
  const missingPath = path.join(downloadRoot, "Portishead", "Dummy", "Glory Box.flac");
  const jobId = createTrackedJob(downloadTracker, track, "library");
  assert.ok(jobId != null);
  downloadTracker.setDone(jobId, missingPath, track.albumName);
  const borrower = flowPlaylistConfig.createStaticPlaylist({
    name: "Borrower",
    tracks: [{ ...track, canonicalJobId: jobId }],
  });
  const playlistSync = vi
    .spyOn(playlistManager, "requestPlaylistSync")
    .mockImplementation(() => null);
  const scheduleScanLibrary = vi
    .spyOn(playlistManager, "scheduleScanLibrary")
    .mockImplementation(() => 1);

  const result = await repairReusableTrackLinks({
    downloadRoot,
    resolveSource: async () => ({
      source: {
        sourceType: "aurral",
        sourcePath,
        albumName: track.albumName,
      },
      reason: null,
    }),
  });

  assert.equal(result.repaired, 1);
  assert.equal(downloadTracker.getJob(jobId)?.finalPath, sourcePath);
  assert.equal(downloadTracker.getJob(jobId)?.qualityTier, "flac-standard");
  assert.equal(scheduleScanLibrary.mock.calls.length, 1);
  assert.deepEqual(playlistSync.mock.calls, [[["library", borrower.id]]]);
});

test("reuseTrackForPlaylist path-shares flow files until refresh relocates them", async () => {
  const flow = flowPlaylistConfig.createFlow({
    name: "Discover Weekly",
    size: 10,
  });
  const keepers = flowPlaylistConfig.createFlow({
    name: "Keepers",
    size: 10,
  });
  const track = {
    artistName: "Burial",
    trackName: "Archangel",
    albumName: "Untrue",
  };
  const sourcePath = path.join(
    downloadRoot,
    "_flows",
    flow.id,
    "Burial",
    "Untrue",
    "Archangel.flac",
  );
  await fs.mkdir(path.dirname(sourcePath), { recursive: true });
  await fs.writeFile(sourcePath, "audio");
  const sourceJobId = createTrackedJob(downloadTracker, track, flow.id);
  assert.ok(sourceJobId != null);
  downloadTracker.setDone(sourceJobId, sourcePath, track.albumName);

  const result = await reuseTrackForPlaylist(track, keepers.id, {
    downloadRoot,
  });

  assert.equal(result.reused, true);
  assert.equal(result.sourceType, "aurral");
  assert.equal(result.finalPath, sourcePath);
  assert.equal(downloadTracker.getJob(result.jobId)?.finalPath, sourcePath);
  assert.equal(await fs.readFile(sourcePath, "utf8"), "audio");

  const relocated = await relocateSharedFilesBeforePlaylistRemoval(flow.id, {
    downloadRoot,
  });
  const expectedPath = path.join(
    downloadRoot,
    "_flows",
    keepers.id,
    "Burial",
    "Untrue",
    "Archangel.flac",
  );
  assert.equal(relocated.relocated, 1);
  assert.equal(downloadTracker.getJob(result.jobId)?.finalPath, expectedPath);
  assert.equal(await fs.readFile(expectedPath, "utf8"), "audio");
  await assert.rejects(fs.access(sourcePath));
});

test("relocateSharedFilesBeforePlaylistRemoval moves a flow file the Library kept into the Library", async () => {
  const track = {
    artistName: "Four Tet",
    trackName: "Two Thousand and Seventeen",
    albumName: "New Energy",
  };
  const ownerPath = path.join(
    downloadRoot,
    "_flows",
    "owner-flow",
    "Four Tet",
    "New Energy",
    "Two Thousand and Seventeen.flac",
  );
  await fs.mkdir(path.dirname(ownerPath), { recursive: true });
  await fs.writeFile(ownerPath, "audio");
  const ownerJobId = createTrackedJob(downloadTracker, track, "owner-flow");
  assert.ok(ownerJobId != null);
  downloadTracker.setDone(ownerJobId, ownerPath, track.albumName);
  const sharedJobId = createTrackedJob(downloadTracker, track, "library");
  assert.ok(sharedJobId != null);
  downloadTracker.setDone(sharedJobId, ownerPath, track.albumName);

  const result = await relocateSharedFilesBeforePlaylistRemoval("owner-flow", {
    downloadRoot,
  });

  const expectedPath = path.join(
    downloadRoot,
    "Four Tet",
    "New Energy",
    "Two Thousand and Seventeen.flac",
  );
  assert.equal(result.relocated, 1);
  assert.equal(downloadTracker.getJob(sharedJobId)?.finalPath, expectedPath);
  assert.equal(await fs.readFile(expectedPath, "utf8"), "audio");
  await assert.rejects(fs.access(ownerPath));
});

test("relocateSharedFilesBeforePlaylistRemoval moves a flow file's lyrics with it", async () => {
  const track = {
    artistName: "Lyrics Band",
    trackName: "Moved Song",
    albumName: "Moved Album",
  };
  const ownerPath = path.join(
    downloadRoot,
    "_flows",
    "lyrics-owner-flow",
    "Lyrics Band",
    "Moved Album",
    "Moved Song.flac",
  );
  await fs.mkdir(path.dirname(ownerPath), { recursive: true });
  await fs.writeFile(ownerPath, "audio");
  await fs.writeFile(ownerPath.replace(/\.flac$/, ".lrc"), "[00:00.00]moved lyrics");
  const sharedJobId = createTrackedJob(downloadTracker, track, "library");
  assert.ok(sharedJobId != null);
  downloadTracker.setDone(sharedJobId, ownerPath, track.albumName);
  const ownerJobId = createTrackedJob(downloadTracker, track, "lyrics-owner-flow");
  assert.ok(ownerJobId != null);
  downloadTracker.setDone(ownerJobId, ownerPath, track.albumName);

  const result = await relocateSharedFilesBeforePlaylistRemoval("lyrics-owner-flow", {
    downloadRoot,
  });

  const expectedPath = path.join(downloadRoot, "Lyrics Band", "Moved Album", "Moved Song.flac");
  assert.equal(result.relocated, 1);
  assert.equal(downloadTracker.getJob(sharedJobId)?.finalPath, expectedPath);
  assert.equal(
    await fs.readFile(expectedPath.replace(/\.flac$/, ".lrc"), "utf8"),
    "[00:00.00]moved lyrics",
  );
});

test("removePlaylistFileIfUnshared relocates when another flow still references the file", async () => {
  const owner = flowPlaylistConfig.createFlow({ name: "Owner", size: 10 });
  const other = flowPlaylistConfig.createFlow({ name: "Other", size: 10 });
  const track = {
    artistName: "Aphex Twin",
    trackName: "Xtal",
    albumName: "Selected Ambient Works",
  };
  const ownerPath = path.join(
    downloadRoot,
    "_flows",
    owner.id,
    "Aphex Twin",
    "Selected Ambient Works",
    "Xtal.flac",
  );
  await fs.mkdir(path.dirname(ownerPath), { recursive: true });
  await fs.writeFile(ownerPath, "audio");
  const ownerJobId = createTrackedJob(downloadTracker, track, owner.id);
  assert.ok(ownerJobId != null);
  downloadTracker.setDone(ownerJobId, ownerPath, track.albumName);
  const sharedJobId = createTrackedJob(downloadTracker, track, other.id);
  assert.ok(sharedJobId != null);
  downloadTracker.setDone(sharedJobId, ownerPath, track.albumName);

  const result = await removePlaylistFileIfUnshared(ownerPath, owner.id, {
    downloadRoot,
    excludeJobIds: [ownerJobId],
  });

  const expectedPath = path.join(
    downloadRoot,
    "_flows",
    other.id,
    "Aphex Twin",
    "Selected Ambient Works",
    "Xtal.flac",
  );
  assert.equal(result.action, "relocated");
  assert.equal(downloadTracker.getJob(sharedJobId)?.finalPath, expectedPath);
  assert.equal(await fs.readFile(expectedPath, "utf8"), "audio");
});

test("removePlaylistFileIfUnshared deletes a file no other playlist uses, with its lyrics", async () => {
  const flow = flowPlaylistConfig.createFlow({ name: "Rotating", size: 10 });
  const track = {
    artistName: "Aphex Twin",
    trackName: "Ageispolis",
    albumName: "Selected Ambient Works",
  };
  const filePath = path.join(
    downloadRoot,
    "_flows",
    flow.id,
    "Aphex Twin",
    "Selected Ambient Works",
    "Ageispolis.flac",
  );
  const lyricsPath = filePath.replace(/\.flac$/, ".lrc");
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, "audio");
  await fs.writeFile(lyricsPath, "[00:00.00]la");
  const jobId = createTrackedJob(downloadTracker, track, flow.id);
  assert.ok(jobId != null);
  downloadTracker.setDone(jobId, filePath, track.albumName);

  const result = await removePlaylistFileIfUnshared(filePath, flow.id, {
    downloadRoot,
    excludeJobIds: [jobId],
  });

  assert.equal(result.action, "deleted");
  await assert.rejects(fs.access(filePath), { code: "ENOENT" });
  await assert.rejects(fs.access(lyricsPath), { code: "ENOENT" });
});

test("removePlaylistFileIfUnshared preserves external files during shared cleanup", async () => {
  const flow = flowPlaylistConfig.createFlow({ name: "External", size: 10 });
  const track = {
    artistName: "Aphex Twin",
    trackName: "External Xtal",
    albumName: "Selected Ambient Works",
  };
  const externalPath = path.join(downloadRoot, "_flows", flow.id, "external-xtal.flac");
  await fs.mkdir(path.dirname(externalPath), { recursive: true });
  await fs.writeFile(externalPath, "audio");
  const jobId = createTrackedJob(downloadTracker, track, flow.id);
  assert.ok(jobId != null);
  downloadTracker.setDone(jobId, externalPath, track.albumName, "/music/External Xtal.flac");

  const result = await removePlaylistFileIfUnshared(externalPath, flow.id, {
    downloadRoot,
    excludeJobIds: [jobId],
  });

  assert.equal(result.action, "skipped");
  await fs.access(externalPath);
});

test("playlists use an indexed Library file whose folder and name Aurral did not choose", async () => {
  const filePath = path.join(downloadRoot, "Hellyeah", "Unden!Able", "01 - Hellyeah - !.mp3");
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, "audio");
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "mbid:hellyeah",
    mbid: "hellyeah",
    name: "Hellyeah",
  });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: "release-group:undeniable",
    releaseGroupMbid: "undeniable",
    artistId: artist.id,
    title: "Unden!able",
  });
  const libraryTrack = libraryStore.upsertLibraryTrack({
    identityKey: "recording:bang",
    mbid: "bang",
    title: "!",
    artistName: "Hellyeah",
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: album.id,
    trackId: libraryTrack.id,
    trackNumber: 1,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: libraryTrack.id,
    albumId: album.id,
    source: "aurral",
    path: filePath,
    quality: {
      format: "MPEG 1 Layer 3",
      bitrate: 320_000,
      sampleRate: 44100,
    },
  });

  const result = await reuseTrackForPlaylist(
    {
      artistName: "Hellyeah",
      trackName: "!",
      albumName: "Unden!able",
      trackMbid: "bang",
    },
    "static-playlist",
    { downloadRoot, skipHistory: true },
  );

  assert.equal(result.reused, true);
  assert.equal(result.finalPath, filePath);
  const job = trackedJob(downloadTracker, result.jobId);
  assert.equal(job.externalPath ?? null, null);
  assert.equal(job.reusedLibraryFile, true);
  assert.equal(job.qualityTier, "mp3-320");
  assert.deepEqual([job.artistMbid, job.albumMbid], ["hellyeah", "undeniable"]);
});

test("an album request whose recording is not known takes only the Library track at its place", async () => {
  const acousticPath = path.join(downloadRoot, "Bon Iver", "Deluxe", "2-01 Skinny Love.flac");
  await fs.mkdir(path.dirname(acousticPath), { recursive: true });
  await fs.writeFile(acousticPath, "audio");
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "mbid:bon-iver",
    mbid: "bon-iver",
    name: "Bon Iver",
  });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: "release-group:for-emma",
    releaseGroupMbid: "for-emma",
    artistId: artist.id,
    title: "For Emma, Forever Ago",
  });
  const acoustic = libraryStore.upsertLibraryTrack({
    identityKey: "recording:skinny-love-acoustic",
    mbid: "skinny-love-acoustic",
    title: "Skinny Love (Acoustic)",
    artistName: "Bon Iver",
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: album.id,
    trackId: acoustic.id,
    discNumber: 2,
    trackNumber: 1,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: acoustic.id,
    albumId: album.id,
    source: "aurral",
    path: acousticPath,
  });
  const request = (trackName: string, discNumber: number, trackNumber: number) =>
    reuseTrackForPlaylist(
      {
        artistName: "Bon Iver",
        artistMbid: "bon-iver",
        trackName,
        albumName: "For Emma, Forever Ago",
        albumMbid: "for-emma",
        discNumber,
        trackNumber,
        requestGroupId: "for-emma-request",
      },
      "library",
      { downloadRoot, skipHistory: true },
    );

  assert.equal((await request("Skinny Love", 1, 1)).reused, false);
  assert.equal((await request("Skinny Love (Acoustic)", 2, 1)).finalPath, acousticPath);
});

test("a request takes a read-only file only while its folder is a read-only folder", async () => {
  const folder = path.join(isolatedState.baseDir, "shelf");
  const filePath = path.join(folder, "Low", "Monkey.flac");
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, "audio");
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "mbid:low",
    mbid: "low",
    name: "Low",
  });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: "release-group:great-destroyer",
    releaseGroupMbid: "great-destroyer",
    artistId: artist.id,
    title: "The Great Destroyer",
  });
  const libraryTrack = libraryStore.upsertLibraryTrack({
    identityKey: "recording:monkey",
    mbid: "monkey",
    title: "Monkey",
    artistName: "Low",
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: album.id,
    trackId: libraryTrack.id,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: libraryTrack.id,
    albumId: album.id,
    source: "readonly",
    path: filePath,
  });
  const request = () =>
    reuseTrackForPlaylist(
      {
        artistName: "Low",
        artistMbid: "low",
        trackName: "Monkey",
        albumName: "The Great Destroyer",
        albumMbid: "great-destroyer",
        trackMbid: "monkey",
        requestGroupId: "great-destroyer-request",
      },
      "library",
      { downloadRoot, skipHistory: true },
    );

  assert.equal((await request()).reused, false);
  dbOps.setJSONSetting("readOnlyFolders", [folder]);
  assert.equal((await request()).finalPath, filePath);
});

test("playlists use a Library file credited to several artists when the request names them all", async () => {
  const filePath = path.join(downloadRoot, "Artist A", "Album", "01 - Song.mp3");
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, "audio");
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "name:artist a",
    name: "Artist A",
  });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: "name:artist a:album",
    artistId: artist.id,
    title: "Album",
  });
  const libraryTrack = libraryStore.upsertLibraryTrack({
    identityKey: "name:artist a:album:1:1:song",
    title: "Song",
    artistName: "Artist A, Artist B",
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: album.id,
    trackId: libraryTrack.id,
    trackNumber: 1,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: libraryTrack.id,
    albumId: album.id,
    source: "aurral",
    path: filePath,
  });

  const reuse = () =>
    reuseTrackForPlaylist(
      {
        artistName: "Artist A, Artist B",
        trackName: "Song",
        albumName: "Album",
      },
      "static-playlist",
      { downloadRoot, skipHistory: true },
    );

  const result = await reuse();
  assert.equal(result.reused, true);
  assert.equal(result.finalPath, filePath);

  downloadTracker.clearAll();
  libraryStore.upsertLibraryTrack({
    identityKey: "name:artist a:album:1:1:song",
    title: "Song",
    artistName: "Artist A",
  });
  assert.equal((await reuse()).reused, false);

  const duetPath = path.join(downloadRoot, "Artist A", "Album", "02 - Song.mp3");
  await fs.writeFile(duetPath, "audio");
  const duet = libraryStore.upsertLibraryTrack({
    identityKey: "name:artist a:album:1:2:song",
    title: "Song",
    artistName: "Artist A, Artist B",
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: album.id,
    trackId: duet.id,
    trackNumber: 2,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: duet.id,
    albumId: album.id,
    source: "aurral",
    path: duetPath,
  });
  assert.equal((await reuse()).finalPath, duetPath);
});

test("a playlist naming only the first artist uses the album's file credited to more, but prefers an exact credit", async () => {
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "name:artist a",
    name: "Artist A",
  });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: "name:artist a:album",
    artistId: artist.id,
    title: "Album",
  });
  const addSong = async (trackNumber: number, artistName: string) => {
    const filePath = path.join(downloadRoot, "Shelf", String(trackNumber), "Song.mp3");
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, "audio");
    const track = libraryStore.upsertLibraryTrack({
      identityKey: `name:artist a:album:1:${trackNumber}:song`,
      title: "Song",
      artistName,
    });
    libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber });
    libraryStore.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "aurral",
      path: filePath,
      durationMs: 200_000,
    });
    return filePath;
  };
  const reuse = async (request = {}) => {
    downloadTracker.clearAll();
    const result = await reuseTrackForPlaylist(
      {
        artistName: "Artist A",
        trackName: "Song",
        albumName: "Album",
        durationMs: 200_000,
        ...request,
      },
      "static-playlist",
      { downloadRoot, skipHistory: true },
    );
    return result.reused ? result.finalPath : null;
  };

  let duetPath = "";
  for (const credit of [
    "Artist A, Artist B",
    "Artist A; Artist B",
    "Artist A & Artist B",
    "Artist B, Artist A",
  ]) {
    duetPath = await addSong(1, credit);
    assert.equal(await reuse(), duetPath, credit);
  }
  assert.equal(await reuse({ albumName: "Another Album" }), null);
  assert.equal(await reuse({ albumName: null }), null);
  assert.equal(await reuse({ trackName: "Song (Live)" }), null);
  assert.equal(await reuse({ durationMs: 231_000 }), null);

  await addSong(1, "Artist B");
  assert.equal(await reuse(), null);

  await addSong(1, "Artist A, Artist B");
  const soloPath = await addSong(2, "Artist A");
  assert.equal(await reuse(), soloPath);
  assert.equal(await reuse({ artistName: "Artist A, Artist B" }), duetPath);
});

test("jobs follow the Library files a scan changed", async () => {
  const album = path.join(downloadRoot, "Deftones", "White Pony");
  const replacedPath = path.join(album, "01 - Feiticeira.mp3");
  const overwrittenPath = path.join(album, "02 - Digital Bath.mp3");
  const offlinePath = path.join(album, "03 - Elite.mp3");
  const deletedPath = path.join(album, "04 - Rx Queen.mp3");
  const importedPath = path.join(album, "04 - Rx Queen.flac");
  const flacPath = path.join(album, "Feiticeira [manual].flac");
  const promotedPath = path.join(album, "05 - Knife Prty.mp3");
  const readOnlyPath = path.join(
    isolatedState.baseDir,
    "readonly",
    "White Pony",
    "05 Knife Prty.flac",
  );
  await fs.mkdir(album, { recursive: true });
  await fs.mkdir(path.dirname(readOnlyPath), { recursive: true });
  await fs.writeFile(flacPath, "audio");
  await fs.writeFile(readOnlyPath, "audio");
  await fs.writeFile(overwrittenPath, "audio");
  dbOps.setJSONSetting("readOnlyFolders", [path.join(isolatedState.baseDir, "readonly")]);
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "mbid:deftones",
    mbid: "deftones",
    name: "Deftones",
  });
  const libraryAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: "release-group:white-pony",
    releaseGroupMbid: "white-pony",
    artistId: artist.id,
    title: "White Pony",
  });
  const addTrack = (
    mbid: string,
    title: string,
    filePath: string,
    quality: object,
    source = "aurral",
  ) => {
    const track = libraryStore.upsertLibraryTrack({
      identityKey: `recording:${mbid}`,
      mbid,
      title,
      artistName: "Deftones",
    });
    libraryStore.linkLibraryAlbumTrack({
      albumId: libraryAlbum.id,
      trackId: track.id,
    });
    libraryStore.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: libraryAlbum.id,
      source,
      path: filePath,
      quality,
    });
  };
  const lossless = {
    format: "FLAC",
    bitrate: 900_000,
    sampleRate: 44100,
    bitsPerSample: 16,
  };
  const lossy = {
    format: "MPEG 1 Layer 3",
    bitrate: 320_000,
    sampleRate: 44100,
  };
  addTrack("feiticeira", "Feiticeira", flacPath, lossless);
  addTrack("digital-bath", "Digital Bath", overwrittenPath, lossy);
  addTrack("elite", "Elite", offlinePath, lossy);
  addTrack("knife-prty", "Knife Prty", readOnlyPath, lossless, "readonly");
  libraryStore.markLibraryMediaFilesUnavailable("aurral", [offlinePath]);
  const doneJob = (trackName: string, trackMbid: string, finalPath: string) => {
    const jobId = createTrackedJob(
      downloadTracker,
      {
        artistName: "Deftones",
        trackName,
        albumName: "White Pony",
        artistMbid: "deftones",
        albumMbid: "white-pony",
        trackMbid,
        requestGroupId: "white-pony-request",
      },
      "library",
    );
    downloadTracker.setDone(jobId, finalPath, "White Pony");
    downloadTracker.updateQuality(jobId, {
      tier: "mp3-128",
      format: "mp3",
      bitrateKbps: 128,
    });
    return jobId;
  };
  const replaced = doneJob("Feiticeira", "feiticeira", replacedPath);
  const overwritten = doneJob("Digital Bath", "digital-bath", overwrittenPath);
  const offline = doneJob("Elite", "elite", offlinePath);
  const deleted = doneJob("Rx Queen", "rx-queen", deletedPath);
  const promoted = doneJob("Knife Prty", "knife-prty", promotedPath);
  const borrower = flowPlaylistConfig.createStaticPlaylist({
    name: "Borrower",
    tracks: [
      {
        artistName: "Deftones",
        trackName: "Knife Prty",
        canonicalJobId: promoted,
      },
      {
        artistName: "Deftones",
        trackName: "Feiticeira",
        canonicalJobId: replaced,
      },
    ],
  });
  flowPlaylistConfig.createStaticPlaylist({
    name: "Bystander",
    tracks: [
      {
        artistName: "Deftones",
        trackName: "Elite",
        canonicalJobId: offline,
      },
    ],
  });
  const playlistSync = vi
    .spyOn(playlistManager, "requestPlaylistSync")
    .mockImplementation(() => null);

  await followChangedLibraryFiles([
    replacedPath,
    overwrittenPath,
    offlinePath,
    deletedPath,
    promotedPath,
  ]);

  const replacedJob = trackedJob(downloadTracker, replaced);
  assert.equal(replacedJob.finalPath, flacPath);
  assert.equal(replacedJob.qualityTier, "flac-standard");
  assert.equal(trackedJob(downloadTracker, overwritten).qualityTier, "mp3-320");
  const offlineJob = trackedJob(downloadTracker, offline);
  assert.equal(offlineJob.finalPath, offlinePath);
  assert.equal(offlineJob.qualityTier, "mp3-128");
  assert.equal(trackedJob(downloadTracker, deleted).finalPath, deletedPath);
  const promotedJob = trackedJob(downloadTracker, promoted);
  assert.deepEqual(
    [promotedJob.finalPath, promotedJob.externalPath, promotedJob.qualityTier],
    [readOnlyPath, readOnlyPath, "flac-standard"],
  );
  assert.deepEqual(playlistSync.mock.calls, [[["library", borrower.id]]]);

  await fs.writeFile(importedPath, "audio");
  addTrack("rx-queen", "Rx Queen", importedPath, lossless);
  await followChangedLibraryFiles([importedPath]);

  const deletedJob = trackedJob(downloadTracker, deleted);
  assert.equal(deletedJob.finalPath, importedPath);
  assert.equal(deletedJob.qualityTier, "flac-standard");
  assert.deepEqual(playlistSync.mock.calls, [[["library", borrower.id]], [["library"]]]);

  const { recordAlbumRequested, recordTrackJobFailed } =
    await import("../../backend/services/aurralHistoryService.ts");
  const { getAurralHistoryRequests } =
    await import("../../backend/services/aurralHistoryRequests.ts");
  const failedJob = (albumName: string, albumMbid: string) => {
    recordAlbumRequested({
      albumId: albumMbid,
      albumName,
      artistName: "Deftones",
      artistMbid: "deftones",
      requestGroupId: `${albumMbid}-request`,
    });
    const jobId = createTrackedJob(
      downloadTracker,
      {
        artistName: "Deftones",
        trackName: "Passenger",
        albumName,
        artistMbid: "deftones",
        albumMbid,
        trackMbid: "passenger",
        requestGroupId: `${albumMbid}-request`,
      },
      "library",
    );
    downloadTracker.setFailed(jobId, "No matching source found");
    recordTrackJobFailed(downloadTracker.getJob(jobId), "No matching source found");
    return jobId;
  };
  const missing = failedJob("White Pony", "white-pony");
  const elsewhere = failedJob("B-Sides & Rarities", "b-sides");
  const passengerPath = path.join(album, "09 Passenger.flac");
  await fs.writeFile(passengerPath, "audio");
  addTrack("passenger", "Passenger", passengerPath, lossless);
  await followChangedLibraryFiles([passengerPath]);

  const filled = trackedJob(downloadTracker, missing);
  assert.deepEqual([filled.status, filled.finalPath], ["done", passengerPath]);
  assert.equal(trackedJob(downloadTracker, elsewhere).status, "failed");
  const history = await getAurralHistoryRequests();
  const entry = (jobId: string) => history.find((item) => item.jobId === jobId);
  assert.deepEqual(
    [entry(missing)?.status, entry(missing)?.statusLabel, entry(elsewhere)?.status],
    ["completed", "Reused", "failed"],
  );
  assert.deepEqual(
    ["white-pony-request", "b-sides-request"].map(
      (group) => dbOps.getAlbumRequestByGroup(group)?.statusLabel,
    ),
    ["Downloaded", "Requested"],
  );
});

test("tracks in read-only Various Artists compilations are reused for playlists, album requests, and repairs (#2441)", async () => {
  const roRoot = path.join(isolatedState.baseDir, "readonly-va");
  const compFile = path.join(roRoot, "Various Artists", "IOTDXI", "110-blawan-bohla-bnp.mp3");
  await fs.mkdir(path.dirname(compFile), { recursive: true });
  await fs.writeFile(compFile, "audio");
  dbOps.setJSONSetting("readOnlyFolders", [roRoot]);

  const va = libraryStore.upsertLibraryArtist({
    identityKey: "mbid:89ad4ac3-39f7-470e-963a-56509c546377",
    mbid: "89ad4ac3-39f7-470e-963a-56509c546377",
    name: "Various Artists",
  });
  const compAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: "release-group:aaaaaaaa-1111-4111-8111-111111111111",
    releaseGroupMbid: "aaaaaaaa-1111-4111-8111-111111111111",
    artistId: va.id,
    title: "IOTDXI",
    albumArtist: "Various Artists",
  });
  const blawanTrack = libraryStore.upsertLibraryTrack({
    identityKey: "recording:f9b8b07e-14ec-4034-ba50-a89cf4a5a0dd",
    mbid: "f9b8b07e-14ec-4034-ba50-a89cf4a5a0dd",
    title: "Bohla",
    artistName: "Blawan",
    artistMbid: "c27d4389-390e-497c-9a41-dd446ace742c",
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: compAlbum.id,
    trackId: blawanTrack.id,
    trackNumber: 10,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: blawanTrack.id,
    albumId: compAlbum.id,
    source: "readonly",
    path: compFile,
    format: "mp3",
    available: true,
  });

  const jobInput = {
    artistName: "Blawan",
    artistMbid: "c27d4389-390e-497c-9a41-dd446ace742c",
    trackName: "Bohla",
    trackMbid: "f9b8b07e-14ec-4034-ba50-a89cf4a5a0dd",
    albumName: "IOTDXI",
    albumMbid: "aaaaaaaa-1111-4111-8111-111111111111",
  };

  const sameAlbumReuse = await reuseModule.resolveReusableTrackSource(jobInput, {
    targetPlaylistType: "library",
    anyAlbum: false,
  });
  assert.equal(sameAlbumReuse.source?.sourceType, "readonly");
  assert.equal(sameAlbumReuse.source?.sourcePath, path.resolve(compFile));
  assert.equal(sameAlbumReuse.source?.albumMetadata, undefined);

  const repairReuse = await reuseModule.resolveRepairTrackSource(jobInput, {
    targetPlaylistType: "library",
  });
  assert.equal(repairReuse.source?.sourceType, "readonly");
  assert.equal(repairReuse.source?.sourcePath, path.resolve(compFile));

  const differentAlbumStrict = await reuseModule.resolveReusableTrackSource(
    {
      ...jobInput,
      albumName: "Wet Will Always Dry",
      albumMbid: "bbbbbbbb-2222-4222-8222-222222222222",
    },
    {
      targetPlaylistType: "library",
      anyAlbum: false,
    },
  );
  assert.equal(differentAlbumStrict.source, null);

  const differentAlbumPlaylist = await reuseModule.resolveReusableTrackSource(
    {
      ...jobInput,
      albumName: "Wet Will Always Dry",
      albumMbid: "bbbbbbbb-2222-4222-8222-222222222222",
    },
    {
      targetPlaylistType: "library",
      anyAlbum: true,
    },
  );
  assert.equal(differentAlbumPlaylist.source?.sourcePath, path.resolve(compFile));
  assert.equal(
    differentAlbumPlaylist.source?.albumMetadata?.artistMbid,
    "c27d4389-390e-497c-9a41-dd446ace742c",
  );

  const blawan = libraryStore.upsertLibraryArtist({
    identityKey: "mbid:c27d4389-390e-497c-9a41-dd446ace742c",
    mbid: "c27d4389-390e-497c-9a41-dd446ace742c",
    name: "Blawan",
  });
  const ownAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: "release-group:cccccccc-3333-4333-8333-333333333333",
    releaseGroupMbid: "cccccccc-3333-4333-8333-333333333333",
    artistId: blawan.id,
    title: "Other Album",
  });
  const ownFile = path.join(downloadRoot, "Blawan", "Other Album", "Bohla.flac");
  await fs.mkdir(path.dirname(ownFile), { recursive: true });
  await fs.writeFile(ownFile, "audio");
  libraryStore.linkLibraryAlbumTrack({
    albumId: ownAlbum.id,
    trackId: blawanTrack.id,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: blawanTrack.id,
    albumId: ownAlbum.id,
    source: "aurral",
    path: ownFile,
    format: "flac",
    available: true,
  });

  const nonLibrarySameAlbumOnly = await reuseModule.resolveReusableTrackSource(
    {
      ...jobInput,
      albumName: "Wet Will Always Dry",
      albumMbid: "bbbbbbbb-2222-4222-8222-222222222222",
    },
    {
      targetPlaylistType: "static-playlist",
      anyAlbum: false,
    },
  );
  assert.equal(nonLibrarySameAlbumOnly.source, null);

  const wrongDiscRequest = {
    artistName: "Blawan",
    artistMbid: "c27d4389-390e-497c-9a41-dd446ace742c",
    trackName: "Bohla",
    albumName: "IOTDXI",
    albumMbid: "aaaaaaaa-1111-4111-8111-111111111111",
    discNumber: 2,
    trackNumber: 1,
    requestGroupId: "iotdxi-request",
  };
  assert.equal(
    (
      await reuseModule.resolveReusableTrackSource(wrongDiscRequest, {
        targetPlaylistType: "library",
        anyAlbum: false,
      })
    ).source,
    null,
  );
  assert.equal(
    (
      await reuseModule.resolveRepairTrackSource(wrongDiscRequest, {
        targetPlaylistType: "library",
        anyAlbum: false,
      })
    ).source,
    null,
  );

  const untaggedCompTrack = libraryStore.upsertLibraryTrack({
    identityKey: "name:blawan:iotdxi:1:11:untagged cut",
    title: "Untagged Cut",
    artistName: "Blawan",
  });
  const untaggedCompFile = path.join(roRoot, "Various Artists", "IOTDXI", "11-untagged-cut.mp3");
  await fs.writeFile(untaggedCompFile, "audio");
  libraryStore.linkLibraryAlbumTrack({
    albumId: compAlbum.id,
    trackId: untaggedCompTrack.id,
    trackNumber: 11,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: untaggedCompTrack.id,
    albumId: compAlbum.id,
    source: "readonly",
    path: untaggedCompFile,
    format: "mp3",
    available: true,
  });
  const taggedRequest = {
    artistName: "Blawan",
    artistMbid: "c27d4389-390e-497c-9a41-dd446ace742c",
    trackName: "Untagged Cut",
    trackMbid: "11111111-1111-4111-8111-111111111111",
    albumName: "IOTDXI",
    albumMbid: "aaaaaaaa-1111-4111-8111-111111111111",
    discNumber: 1,
    trackNumber: 11,
    requestGroupId: "iotdxi-request",
  };
  assert.equal(
    (
      await reuseModule.resolveReusableTrackSource(taggedRequest, {
        targetPlaylistType: "library",
        anyAlbum: false,
      })
    ).source,
    null,
  );
  assert.equal(
    (
      await reuseModule.resolveRepairTrackSource(taggedRequest, {
        targetPlaylistType: "library",
        anyAlbum: false,
      })
    ).source,
    null,
  );
});

test("playlist file reuse preserves parenthesized episode qualifiers and prefers the requested album (#2413)", async () => {
  const { resolveLibraryTracks } = await import("../../backend/services/libraryTrackLookup.ts");
  const armin = libraryStore.upsertLibraryArtist({
    identityKey: "mbid:armin-asot-test",
    mbid: "armin-asot-test",
    name: "Armin van Buuren",
  });
  const asot1095 = libraryStore.upsertLibraryAlbum({
    identityKey: "release-group:asot-1095",
    releaseGroupMbid: "asot-1095",
    artistId: armin.id,
    title: "A State of Trance Episode 1095",
  });
  const asot1300 = libraryStore.upsertLibraryAlbum({
    identityKey: "release-group:asot-1300",
    releaseGroupMbid: "asot-1300",
    artistId: armin.id,
    title: "A State of Trance Episode 1300",
  });
  const ep1095IntroPath = path.join(
    downloadRoot,
    "Armin van Buuren",
    "A State of Trance Episode 1095",
    "01 - A State of Trance (ASOT 1095) (Intro).flac",
  );
  const ep1095SharedPath = path.join(
    downloadRoot,
    "Armin van Buuren",
    "A State of Trance Episode 1095",
    "02 - Track Recap.flac",
  );
  const ep1300SharedPath = path.join(
    downloadRoot,
    "Armin van Buuren",
    "A State of Trance Episode 1300",
    "02 - Track Recap.flac",
  );
  for (const file of [ep1095IntroPath, ep1095SharedPath, ep1300SharedPath]) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "audio");
  }
  const addEpTrack = (
    albumId: number,
    identityKey: string,
    title: string,
    filePath: string,
    trackNumber: number,
  ) => {
    const track = libraryStore.upsertLibraryTrack({
      identityKey,
      title,
      artistName: "Armin van Buuren",
    });
    libraryStore.linkLibraryAlbumTrack({
      albumId,
      trackId: track.id,
      trackNumber,
    });
    libraryStore.upsertLibraryMediaFile({
      trackId: track.id,
      albumId,
      source: "aurral",
      path: filePath,
      format: "flac",
      available: true,
    });
    return track;
  };
  addEpTrack(
    asot1095.id,
    "name:asot1095:intro",
    "A State of Trance (ASOT 1095) (Intro)",
    ep1095IntroPath,
    1,
  );
  addEpTrack(asot1095.id, "name:asot1095:recap", "Track Recap", ep1095SharedPath, 2);
  addEpTrack(asot1300.id, "name:asot1300:recap", "Track Recap", ep1300SharedPath, 2);

  const differentEpisode = await reuseTrackForPlaylist(
    {
      artistName: "Armin van Buuren",
      trackName: "A State of Trance (ASOT 1300) (Intro)",
      albumName: "A State of Trance Episode 1300",
    },
    "static-playlist",
    { downloadRoot, skipHistory: true },
  );
  assert.equal(differentEpisode.reused, false);

  const [resolved] = resolveLibraryTracks([
    {
      artistName: "Armin van Buuren",
      trackName: "Track Recap",
      albumName: "A State of Trance Episode 1300",
    },
  ]);
  assert.equal(resolved?.file?.path, ep1300SharedPath);

  const ep1095MbidPath = path.join(
    downloadRoot,
    "Armin van Buuren",
    "A State of Trance Episode 1095",
    "03 - Shared Anthem.flac",
  );
  const ep1300MbidPath = path.join(
    downloadRoot,
    "Armin van Buuren",
    "A State of Trance Episode 1300",
    "03 - Shared Anthem.flac",
  );
  for (const file of [ep1095MbidPath, ep1300MbidPath]) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "audio");
  }
  const sharedRecording = libraryStore.upsertLibraryTrack({
    identityKey: "recording:asot-shared-rec",
    mbid: "asot-shared-rec",
    title: "Shared Anthem",
    artistName: "Armin van Buuren",
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: asot1095.id,
    trackId: sharedRecording.id,
    trackNumber: 3,
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: asot1300.id,
    trackId: sharedRecording.id,
    trackNumber: 3,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: sharedRecording.id,
    albumId: asot1095.id,
    source: "aurral",
    path: ep1095MbidPath,
    format: "flac",
    available: true,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: sharedRecording.id,
    albumId: asot1300.id,
    source: "aurral",
    path: ep1300MbidPath,
    format: "flac",
    available: true,
  });

  const [resolvedByMbid, resolvedByPath] = resolveLibraryTracks([
    {
      artistName: "Armin van Buuren",
      trackName: "Shared Anthem",
      trackMbid: "asot-shared-rec",
      albumName: "A State of Trance Episode 1300",
    },
    {
      artistName: "Armin van Buuren",
      trackName: "Shared Anthem",
      trackMbid: "asot-shared-rec",
      albumName: "A State of Trance Episode 1300",
      filePath: ep1095MbidPath,
    },
  ]);
  assert.equal(resolvedByMbid?.file?.path, ep1300MbidPath);
  assert.equal(resolvedByMbid?.albumName, "A State of Trance Episode 1300");
  assert.equal(resolvedByPath?.file?.path, ep1095MbidPath);
  assert.equal(resolvedByPath?.albumName, "A State of Trance Episode 1095");

  const [missingEpisode] = resolveLibraryTracks([
    {
      artistName: "Armin van Buuren",
      trackName: "Track Recap",
      albumName: "A State of Trance Episode 1400",
    },
  ]);
  assert.equal(missingEpisode, null);

  const wrongEpisodeReuse = await reuseTrackForPlaylist(
    {
      artistName: "Armin van Buuren",
      trackName: "Track Recap",
      albumName: "A State of Trance Episode 1400",
    },
    "static-playlist",
    { downloadRoot, skipHistory: true },
  );
  assert.equal(wrongEpisodeReuse.reused, false);

  const [conflictingMbid] = resolveLibraryTracks([
    {
      artistName: "Armin van Buuren",
      trackName: "Track Recap",
      albumName: "A State of Trance Episode 1300",
      albumMbid: "other-release-group-mbid",
    },
  ]);
  assert.equal(conflictingMbid, null);

  const { findLibraryCopies } = await import("../../backend/services/libraryTrackLookup.ts");
  const offAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: "release-group:trance-hits",
    releaseGroupMbid: "trance-hits",
    artistId: armin.id,
    title: "Trance Hits",
  });
  const offAlbumPath = path.join(
    downloadRoot,
    "Armin van Buuren",
    "Trance Hits",
    "01 - Track Recap.flac",
  );
  await fs.mkdir(path.dirname(offAlbumPath), { recursive: true });
  await fs.writeFile(offAlbumPath, "audio");
  const offTrack = libraryStore.upsertLibraryTrack({
    identityKey: "name:trance-hits:recap",
    title: "Track Recap",
    artistName: "Armin van Buuren",
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: offAlbum.id,
    trackId: offTrack.id,
    trackNumber: 1,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: offTrack.id,
    albumId: offAlbum.id,
    source: "aurral",
    path: offAlbumPath,
    format: "flac",
    durationMs: 200_000,
    available: true,
  });
  db.prepare("UPDATE library_media_files SET duration_ms = ? WHERE path = ?").run(
    204_000,
    ep1300SharedPath,
  );
  const copies = findLibraryCopies({
    artistName: "Armin van Buuren",
    trackName: "Track Recap",
    albumName: "A State of Trance Episode 1300",
    albumMbid: "asot-1300",
    durationMs: 200_000,
  });
  assert.equal(copies[0]?.file.path, ep1300SharedPath);

  const conflictingCopy = findLibraryCopies({
    artistName: "Armin van Buuren",
    trackName: "Track Recap",
    albumName: "A State of Trance Episode 1300",
    albumMbid: "other-release-group-mbid",
    durationMs: 200_000,
  });
  assert.equal(
    conflictingCopy.some((entry) => entry.file.path === ep1300SharedPath),
    false,
  );

  const existingLibraryJobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Armin van Buuren",
      trackName: "Track Recap",
      albumName: "A State of Trance Episode 1300",
      albumMbid: "asot-1300",
    },
    "library",
  );
  assert.ok(existingLibraryJobId);
  downloadTracker.setDone(existingLibraryJobId, ep1300SharedPath, "A State of Trance Episode 1300");
  const { linkTracksToLibrary } =
    await import("../../backend/services/playlists/playlistLibrary.ts");
  const linked = await linkTracksToLibrary(
    [
      {
        artistName: "Armin van Buuren",
        trackName: "Track Recap",
        albumName: "A State of Trance Episode 1400",
        albumMbid: "asot-1400",
        canonicalJobId: existingLibraryJobId,
        artistMbid: null,
        trackMbid: null,
        releaseYear: null,
        durationMs: 200_000,
        artistAliases: [],
        reason: null,
      },
    ],
    { startedByPlaylist: "playlist-conflict-test", download: false },
  );
  assert.notEqual(linked.tracks[0]?.canonicalJobId, existingLibraryJobId);
});

test("a stale recording MBID does not hide the Library's copy of a playlist track (#2740)", async () => {
  const { findLibraryCopies, resolveLibraryTracks } =
    await import("../../backend/services/libraryTrackLookup.ts");
  const { jobFitsPlaylistTrack } =
    await import("../../backend/services/playlists/playlistLibrary.ts");
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "mbid:primus-2740",
    mbid: "primus-artist-mbid",
    name: "Primus",
  });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: "release-group:sailing-2740",
    releaseGroupMbid: "sailing-release-group",
    artistId: artist.id,
    title: "Sailing the Seas of Cheese",
  });
  const track = libraryStore.upsertLibraryTrack({
    identityKey: "recording:tommy-2740",
    mbid: "114cf521-1335-4285-9b0b-05de9a2f908a",
    title: "Tommy the Cat",
    artistName: "Primus",
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 9 });
  const filePath = path.join(
    downloadRoot,
    "Primus",
    "Sailing the Seas of Cheese",
    "09 - Tommy the Cat.flac",
  );
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, "audio");
  libraryStore.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "aurral",
    path: filePath,
    format: "flac",
    durationMs: 254_000,
    available: true,
  });

  const wanted = {
    artistName: "Primus",
    trackName: "Tommy the Cat",
    albumName: "Sailing the Seas of Cheese",
    artistMbid: "primus-artist-mbid",
    albumMbid: "sailing-release-group",
    trackMbid: "97b8d75e-58ea-4288-a001-3b435f04c2aa",
    durationMs: 254_000,
  };

  assert.equal(findLibraryCopies(wanted)[0]?.file.path, filePath);
  assert.equal(resolveLibraryTracks([wanted])[0]?.file?.path, filePath);
  assert.equal(
    jobFitsPlaylistTrack(
      {
        artistName: wanted.artistName,
        trackName: wanted.trackName,
        albumName: wanted.albumName,
        albumMbid: wanted.albumMbid,
        trackMbid: "114cf521-1335-4285-9b0b-05de9a2f908a",
        durationMs: 254_000,
      },
      wanted,
    ),
    true,
  );
  assert.equal(
    jobFitsPlaylistTrack(
      {
        artistName: wanted.artistName,
        trackName: wanted.trackName,
        albumName: wanted.albumName,
        albumMbid: wanted.albumMbid,
        trackMbid: "114cf521-1335-4285-9b0b-05de9a2f908a",
      },
      wanted,
    ),
    false,
  );
  assert.equal(
    jobFitsPlaylistTrack(
      {
        artistName: wanted.artistName,
        trackName: wanted.trackName,
        albumName: "Another Album",
        albumMbid: wanted.albumMbid,
        trackMbid: "114cf521-1335-4285-9b0b-05de9a2f908a",
        durationMs: 254_000,
      },
      wanted,
    ),
    false,
  );
  const reused = await reuseTrackForPlaylist(wanted, "static-playlist-2740", {
    downloadRoot,
    skipHistory: true,
  });
  assert.equal(reused.reused, true);
  assert.equal(reused.finalPath, filePath);

  const [live] = resolveLibraryTracks([{ ...wanted, trackName: "Tommy the Cat (Live)" }]);
  assert.equal(live, null);

  assert.equal(findLibraryCopies({ ...wanted, albumMbid: "other-release-group" }).length, 0);
  assert.equal(findLibraryCopies({ ...wanted, albumName: "Another Album" }).length, 0);
  assert.equal(findLibraryCopies({ ...wanted, durationMs: null }).length, 0);
  assert.equal(resolveLibraryTracks([{ ...wanted, durationMs: null }])[0], null);

  const liveAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: "release-group:sailing-live-2740",
    releaseGroupMbid: "sailing-live-release-group",
    artistId: artist.id,
    title: "Sailing the Seas of Cheese (Live)",
  });
  const liveTrack = libraryStore.upsertLibraryTrack({
    identityKey: "recording:tommy-live-2740",
    mbid: "live-recording-mbid",
    title: "Tommy the Cat (Live)",
    artistName: "Primus",
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: liveAlbum.id,
    trackId: liveTrack.id,
    trackNumber: 9,
  });
  const livePath = path.join(
    downloadRoot,
    "Primus",
    "Sailing the Seas of Cheese (Live)",
    "09 - Tommy the Cat (Live).flac",
  );
  await fs.mkdir(path.dirname(livePath), { recursive: true });
  await fs.writeFile(livePath, "audio");
  libraryStore.upsertLibraryMediaFile({
    trackId: liveTrack.id,
    albumId: liveAlbum.id,
    source: "aurral",
    path: livePath,
    format: "flac",
    durationMs: 260_000,
    available: true,
  });

  assert.equal(findLibraryCopies(wanted)[0]?.file.path, filePath);
  assert.equal(resolveLibraryTracks([wanted])[0]?.file?.path, filePath);
  const [liveResolved] = resolveLibraryTracks([
    {
      ...wanted,
      trackName: "Tommy the Cat (Live)",
      albumName: "Sailing the Seas of Cheese (Live)",
      albumMbid: "sailing-live-release-group",
      trackMbid: "another-stale-id",
      durationMs: 260_000,
    },
  ]);
  assert.equal(liveResolved?.file?.path, livePath);
});

async function seedSharedRecording() {
  await fs.mkdir(path.dirname(sharedRecordingSourcePath), { recursive: true });
  await fs.writeFile(sharedRecordingSourcePath, "audio");
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "mbid:raverrose",
    mbid: "raverrose",
    name: "RaverRose",
  });
  const sourceAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: "release-group:original-ep",
    releaseGroupMbid: "original-ep",
    artistId: artist.id,
    title: "Original EP",
  });
  const libraryTrack = libraryStore.upsertLibraryTrack({
    identityKey: "recording:shared-track",
    mbid: "shared-track",
    title: "Shared Track",
    artistName: "RaverRose",
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: sourceAlbum.id,
    trackId: libraryTrack.id,
    trackNumber: 1,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: libraryTrack.id,
    albumId: sourceAlbum.id,
    source: "aurral",
    path: sharedRecordingSourcePath,
    durationMs: 200_000,
    quality: {
      format: "FLAC",
      bitrate: 900_000,
      sampleRate: 44100,
      bitsPerSample: 16,
    },
  });
  return sharedRecordingSourcePath;
}

const sharedRecordingRequest = {
  artistName: "RaverRose",
  artistMbid: "raverrose",
  trackName: "Shared Track",
  albumName: "Best Of",
  trackMbid: "shared-track",
  trackNumber: 5,
  discNumber: 1,
  durationMs: 202_000,
};

test.each(["best-of", null])(
  "album requests never copy tracks from another release (album MBID: %s)",
  async (albumMbid) => {
    const sourcePath = await seedSharedRecording();
    const track = { ...sharedRecordingRequest, albumMbid, requestGroupId: "req-best-of" };
    const repairCheck = await resolveRepairTrackSource(track, {
      downloadRoot,
      targetPlaylistType: "library",
    });
    assert.equal(repairCheck.source, null);

    const jobId = createTrackedJob(downloadTracker, track, "library", { requestKind: "album" });
    const result = await reuseTrackForPlaylist(track, "library", {
      downloadRoot,
      existingJobId: jobId,
      excludeJobIds: [jobId],
      skipHistory: true,
    });

    assert.equal(result.reused, false);
    assert.notEqual(trackedJob(downloadTracker, jobId).status, "done");
    await assert.rejects(fs.stat(path.join(downloadRoot, "RaverRose", "Best Of")), {
      code: "ENOENT",
    });
    assert.equal(await fs.readFile(sourcePath, "utf8"), "audio");
  },
);

test.each(["playlist", "Flow"])(
  "%s requests still reuse recordings from another release",
  async (kind) => {
    const sourcePath = await seedSharedRecording();
    const track = { ...sharedRecordingRequest, albumMbid: "best-of" };
    const playlistType =
      kind === "playlist"
        ? "library"
        : flowPlaylistConfig.createFlow({
            name: "Shared recordings",
            size: 10,
          }).id;
    const jobId = createTrackedJob(downloadTracker, track, playlistType, {
      saved: true,
      ...(kind === "playlist" && { cause: { kind: "playlist", playlistId: "static-playlist" } }),
    });

    const result = await reuseTrackForPlaylist(track, playlistType, {
      downloadRoot,
      existingJobId: jobId,
      excludeJobIds: [jobId],
      skipHistory: true,
    });

    assert.equal(result.reused, true);
    assert.equal(result.finalPath, sourcePath);
    const job = trackedJob(downloadTracker, jobId);
    assert.equal(job.status, "done");
    assert.equal(job.albumName, "Original EP");
    assert.equal(job.albumMbid, "original-ep");
    assert.equal(job.trackNumber, 1);
  },
);

test("library album request rejects cross-release copy when duration differs beyond tolerance (#2640)", async () => {
  const sourcePath = path.join(downloadRoot, "RaverRose", "Radio Single", "01 - Edit.flac");
  await fs.mkdir(path.dirname(sourcePath), { recursive: true });
  await fs.writeFile(sourcePath, "audio");
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "mbid:raverrose",
    mbid: "raverrose",
    name: "RaverRose",
  });
  const sourceAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: "release-group:radio-single",
    releaseGroupMbid: "radio-single",
    artistId: artist.id,
    title: "Radio Single",
  });
  const libraryTrack = libraryStore.upsertLibraryTrack({
    identityKey: "recording:edit-track",
    mbid: "edit-track",
    title: "Edit",
    artistName: "RaverRose",
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: sourceAlbum.id,
    trackId: libraryTrack.id,
    trackNumber: 1,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: libraryTrack.id,
    albumId: sourceAlbum.id,
    source: "aurral",
    path: sourcePath,
    durationMs: 180_000,
    quality: {
      format: "FLAC",
      bitrate: 900_000,
      sampleRate: 44100,
      bitsPerSample: 16,
    },
  });

  const result = await reuseTrackForPlaylist(
    {
      artistName: "RaverRose",
      artistMbid: "raverrose",
      trackName: "Edit",
      albumName: "Extended Mixes",
      albumMbid: "extended-mixes",
      trackMbid: "edit-track",
      trackNumber: 1,
      durationMs: 240_000,
      requestGroupId: "req-extended",
    },
    "library",
    { downloadRoot, skipHistory: true },
  );

  assert.equal(result.reused, false);
});

test("library album request rejects cross-release copy without matching recording MBID (#2640)", async () => {
  const sourcePath = path.join(downloadRoot, "RaverRose", "Album A", "01 - Track.flac");
  await fs.mkdir(path.dirname(sourcePath), { recursive: true });
  await fs.writeFile(sourcePath, "audio");
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "mbid:raverrose",
    mbid: "raverrose",
    name: "RaverRose",
  });
  const sourceAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: "release-group:album-a",
    releaseGroupMbid: "album-a",
    artistId: artist.id,
    title: "Album A",
  });
  const libraryTrack = libraryStore.upsertLibraryTrack({
    identityKey: "recording:track-a",
    mbid: "track-a",
    title: "Track",
    artistName: "RaverRose",
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: sourceAlbum.id,
    trackId: libraryTrack.id,
    trackNumber: 1,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: libraryTrack.id,
    albumId: sourceAlbum.id,
    source: "aurral",
    path: sourcePath,
    durationMs: 200_000,
    quality: {
      format: "FLAC",
      bitrate: 900_000,
      sampleRate: 44100,
      bitsPerSample: 16,
    },
  });

  const result = await reuseTrackForPlaylist(
    {
      artistName: "RaverRose",
      artistMbid: "raverrose",
      trackName: "Track",
      albumName: "Album B",
      albumMbid: "album-b",
      trackMbid: "track-b",
      trackNumber: 1,
      durationMs: 200_000,
      requestGroupId: "req-album-b",
    },
    "library",
    { downloadRoot, skipHistory: true },
  );

  assert.equal(result.reused, false);
});

test("reuseTrackForPlaylist for library without requestGroupId scopes its library scan to affected paths", async () => {
  const flow = flowPlaylistConfig.createFlow({ name: "Promote Flow", size: 10 });
  const track = {
    artistName: "Boards of Canada",
    albumName: "Geogaddi",
    trackName: "Music Is Math",
  };
  const flowPath = path.join(
    downloadRoot,
    "_flows",
    flow.id,
    "Boards of Canada",
    "Geogaddi",
    "Music Is Math.flac",
  );
  await fs.mkdir(path.dirname(flowPath), { recursive: true });
  await fs.writeFile(flowPath, "audio");
  const flowJobId = createTrackedJob(downloadTracker, track, flow.id);
  assert.ok(flowJobId != null);
  downloadTracker.setDone(flowJobId, flowPath, track.albumName);

  const scheduleScanLibrary = vi.spyOn(playlistManager, "scheduleScanLibrary");
  vi.spyOn(playlistManager, "requestPlaylistSync").mockImplementation(() => null);
  const scanRegistrySchema = v.object({
    changedPaths: v.optional(v.array(v.string())),
  });

  const promoted = await reuseTrackForPlaylist(track, "library", {
    downloadRoot,
    skipHistory: true,
  });
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(promoted.reused, true);
  assert.ok(promoted.finalPath);
  assert.notEqual(promoted.finalPath, flowPath);
  assert.equal(scheduleScanLibrary.mock.calls.length, 0);
  assert.deepEqual(
    dbOps.getJSONSetting("pendingLibraryScanJob", scanRegistrySchema)?.changedPaths,
    [flowPath, promoted.finalPath],
  );

  clearScheduledLibraryScan();
  const inPlace = await reuseTrackForPlaylist(track, "library", {
    downloadRoot,
    skipHistory: true,
  });
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(inPlace.reused, true);
  assert.equal(inPlace.finalPath, promoted.finalPath);
  assert.equal(scheduleScanLibrary.mock.calls.length, 0);
  assert.deepEqual(
    dbOps.getJSONSetting("pendingLibraryScanJob", scanRegistrySchema)?.changedPaths,
    [promoted.finalPath],
  );
});
