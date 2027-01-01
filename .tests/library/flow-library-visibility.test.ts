import { test, beforeEach, afterAll, afterEach } from "vite-plus/test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { dbOps },
  { flowPlaylistConfig },
  { scanConfiguredLibrary },
  { getLibrary },
  { saveReadOnlyFolderPaths },
  { finalizeQualityUpgradeSuccess },
  { downloadTracker },
] = await setupIsolatedBackend(
  "flow-library-visibility",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/libraryIndexService.ts"),
  () => import("../../backend/services/libraryQueryService.ts"),
  () => import("../../backend/services/libraryFolders.ts"),
  () => import("../../backend/services/qualityUpgradeOutcome.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
);

let root: string;

beforeEach(async () => {
  resetDatabase(db);
  dbOps.updateSettings({ integrations: {}, flows: [], staticPlaylists: [] });
  root = await mkdtemp(path.join(tmpdir(), "aurral-flow-library-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

function silentWav() {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + 8, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(16000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(8, 40);
  return Buffer.concat([header, Buffer.alloc(8)]);
}

async function writeTrack(relativePath: string) {
  const filePath = path.join(root, relativePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, silentWav());
  return filePath;
}

let jobCounter = 0;
function addDoneJob(
  playlistId: string,
  filePath: string,
  trackName: string,
  { artistName = "Flow Artist", completedAt = Date.now() } = {},
) {
  jobCounter += 1;
  db.prepare(
    `INSERT INTO download_jobs
      (id, artist_name, track_name, album_name, owner_id, owner_type, status, final_path, created_at, completed_at)
     VALUES (?, ?, ?, ?, ?, ?, 'done', ?, ?, ?)`,
  ).run(
    `job-${jobCounter}`,
    artistName,
    trackName,
    "Flow Album",
    playlistId,
    playlistId,
    filePath,
    completedAt,
    completedAt,
  );
  return `job-${jobCounter}`;
}

function createFlow(name: string, showInLibrary: boolean) {
  const flow = flowPlaylistConfig.createFlow({ name, size: 10 });
  return flowPlaylistConfig.updateFlow(flow.id, { showInLibrary });
}

const scan = (changedPaths: string[] | null = null) =>
  scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false, changedPaths });

const libraryTrackTitles = () =>
  getLibrary({ availableOnly: true })
    .tracks.map((track) => track.title)
    .sort();

async function listFiles(dir: string) {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort();
}

test("flow tracks join the library only while their flow opts in", async () => {
  const flow = createFlow("Visible Flow", false);
  assert.ok(flow != null);
  const filePath = await writeTrack(`_flows/${flow.id}/Flow Artist - Opt In.wav`);
  const staged = await writeTrack("_staging/Unfinished.wav");
  addDoneJob(flow.id, filePath, "Opt In");
  addDoneJob(flow.id, staged, "Unfinished");
  const filesBefore = await listFiles(root);

  await scan([filePath]);
  assert.deepEqual(libraryTrackTitles(), []);

  flowPlaylistConfig.updateFlow(flow.id, { showInLibrary: true });
  await scan([filePath, staged]);
  assert.deepEqual(libraryTrackTitles(), ["Opt In"]);

  flowPlaylistConfig.updateFlow(flow.id, { showInLibrary: false });
  await scan();
  assert.deepEqual(libraryTrackTitles(), []);
  assert.deepEqual([...getLibrary({ availableOnly: false }).tracks], []);

  assert.deepEqual(await listFiles(root), filesBefore);
});

test("tracks that leave an included flow leave the library", async () => {
  const flow = createFlow("Rotating Flow", true);
  assert.ok(flow != null);
  const kept = await writeTrack(`aurral-weekly-flow/${flow.id}/Flow Artist - Kept.wav`);
  const rotated = await writeTrack(`aurral-weekly-flow/${flow.id}/Flow Artist - Rotated.wav`);
  addDoneJob(flow.id, kept, "Kept");
  const rotatedJob = addDoneJob(flow.id, rotated, "Rotated");

  await scan();
  assert.deepEqual(libraryTrackTitles(), ["Kept", "Rotated"]);

  const added = await writeTrack(`aurral-weekly-flow/${flow.id}/Flow Artist - Added.wav`);
  addDoneJob(flow.id, added, "Added");
  await scan([added]);
  assert.deepEqual(libraryTrackTitles(), ["Added", "Kept", "Rotated"]);

  db.prepare("DELETE FROM download_jobs WHERE id = ?").run(rotatedJob);
  await rm(rotated);
  await scan([rotated]);
  assert.deepEqual(libraryTrackTitles(), ["Added", "Kept"]);

  flowPlaylistConfig.deleteFlow(flow.id);
  await scan([path.dirname(kept)]);
  assert.deepEqual([...getLibrary({ availableOnly: false }).tracks], []);
});

test("a file shared with an excluded flow stays while any included flow owns it", async () => {
  const included = createFlow("Included Flow", true);
  assert.ok(included != null);
  const excluded = createFlow("Excluded Flow", false);
  assert.ok(excluded != null);
  const shared = await writeTrack("aurral-weekly-flow/_flows/Flow Artist - Shared.wav");
  addDoneJob(included.id, shared, "Shared");
  addDoneJob(excluded.id, shared, "Shared");

  await scan();
  assert.deepEqual(libraryTrackTitles(), ["Shared"]);
});

test("a flow track already in the music library appears once", async () => {
  const flow = createFlow("Duplicate Flow", true);
  assert.ok(flow != null);
  const owned = await writeTrack("Flow Artist/Flow Album/Flow Artist - Twice.wav");
  const flowCopy = await writeTrack(`aurral-weekly-flow/${flow.id}/Flow Artist - Twice.wav`);
  addDoneJob("library", owned, "Twice");
  addDoneJob(flow.id, flowCopy, "Twice");

  await scan();
  assert.deepEqual(libraryTrackTitles(), ["Twice"]);
  assert.deepEqual(getLibrary({ availableOnly: true }).tracks[0]?.sources, ["aurral", "flow"]);
});

test("a flow track that plays a music library file adds no second source", async () => {
  const flow = createFlow("Linking Flow", true);
  assert.ok(flow != null);
  const owned = await writeTrack("Flow Artist/Flow Album/Flow Artist - Linked.wav");
  addDoneJob("library", owned, "Linked");
  addDoneJob(flow.id, owned, "Linked");

  await scan();
  assert.deepEqual(libraryTrackTitles(), ["Linked"]);
  assert.deepEqual(getLibrary({ availableOnly: true }).tracks[0]?.sources, ["aurral"]);
});

test("a flow track that plays a music library file leaves its library entry alone", async () => {
  const flow = createFlow("Credit Flow", false);
  assert.ok(flow != null);
  const owned = await writeTrack("Album Artist/Flow Album/Credited.wav");
  addDoneJob("library", owned, "Credited", { artistName: "Album Artist", completedAt: 1_000 });
  await scan();
  const artistNames = () =>
    getLibrary({ availableOnly: true }).artists.map((artist) => artist.name);
  assert.deepEqual(artistNames(), ["Album Artist"]);

  addDoneJob(flow.id, owned, "Credited", { artistName: "Performer", completedAt: 2_000 });
  await scanConfiguredLibrary({
    musicRoot: root,
    includeReadOnly: false,
    changedPaths: [owned],
    force: true,
  });
  assert.deepEqual(artistNames(), ["Album Artist"]);
});

test("a flow track that plays a Library file the scan reads for the first time leaves its entry alone", async () => {
  const flow = createFlow("First Read Flow", false);
  assert.ok(flow != null);
  const owned = await writeTrack("Album Artist/Flow Album/First Read.wav");
  addDoneJob("library", owned, "First Read", { artistName: "Album Artist", completedAt: 1_000 });
  addDoneJob(flow.id, owned, "First Read", { artistName: "Performer", completedAt: 2_000 });

  await scan();
  assert.deepEqual(
    getLibrary({ availableOnly: true }).artists.map((artist) => artist.name),
    ["Album Artist"],
  );
});

test("a flow track that plays a new file in a read-only folder adds no second source", async () => {
  const flow = createFlow("Read-only Flow", true);
  assert.ok(flow != null);
  const shared = await writeTrack("Shared/Flow Artist/Flow Album/Flow Artist - Shared.wav");
  addDoneJob(flow.id, shared, "Shared");
  saveReadOnlyFolderPaths([path.join(root, "Shared")]);
  try {
    await scan();
    assert.deepEqual(
      getLibrary({ availableOnly: true }).tracks.map((track) => track.sources),
      [["readonly"]],
    );
  } finally {
    saveReadOnlyFolderPaths([]);
  }
});

test("a missing flow file leaves the library once its flow stops including it", async () => {
  const flow = createFlow("Missing File Flow", true);
  assert.ok(flow != null);
  const filePath = await writeTrack(`aurral-weekly-flow/${flow.id}/Flow Artist - Gone.wav`);
  addDoneJob(flow.id, filePath, "Gone");

  await scan();
  await rm(filePath);
  await scan();
  flowPlaylistConfig.updateFlow(flow.id, { showInLibrary: false });
  await scan();

  assert.deepEqual([...getLibrary({ availableOnly: false }).tracks], []);
});

test("flow tracks outside a new download root leave the library", async () => {
  const flow = createFlow("Moved Root Flow", true);
  assert.ok(flow != null);
  const filePath = await writeTrack(`aurral-weekly-flow/${flow.id}/Flow Artist - Old Root.wav`);
  addDoneJob(flow.id, filePath, "Old Root");
  await scan();
  assert.deepEqual(libraryTrackTitles(), ["Old Root"]);

  const newRoot = await mkdtemp(path.join(tmpdir(), "aurral-flow-library-new-root-"));
  try {
    await scanConfiguredLibrary({ musicRoot: newRoot, includeReadOnly: false });
    assert.deepEqual([...getLibrary({ availableOnly: false }).tracks], []);
  } finally {
    await rm(newRoot, { recursive: true, force: true });
  }
});

test("a quality upgrade keeps a hidden flow's track out of the library", async () => {
  dbOps.updateSettings({ downloadFolderPath: root });
  const mediaSources = () =>
    db
      .prepare<[], { source: string }>("SELECT source FROM library_media_files ORDER BY source")
      .all()
      .map((row) => row.source);
  for (const shown of [false, true]) {
    const flow = createFlow(`Upgraded Flow ${shown}`, shown);
    assert.ok(flow != null);
    const title = `Upgraded ${shown}`;
    const original = await writeTrack(`_flows/${flow.id}/Flow Artist/Flow Album/${title}.wav`);
    const upgraded = await writeTrack(`_flows/${flow.id}/Flow Artist/Flow Album/${title} (2).wav`);
    const jobId = downloadTracker.addJob(
      { artistName: "Flow Artist", trackName: title, albumName: "Flow Album" },
      flow.id,
    );
    assert.ok(jobId != null);
    downloadTracker.setDone(jobId, original, "Flow Album");
    await scan();
    const before = mediaSources();
    const upgradeId = downloadTracker.addUpgradeJob(downloadTracker.getJob(jobId));
    const upgrade = downloadTracker.getJob(upgradeId);
    assert.ok(upgrade != null);

    await finalizeQualityUpgradeSuccess(upgrade, upgraded, null);

    assert.equal(downloadTracker.getJob(jobId)?.finalPath, original);
    assert.deepEqual(mediaSources(), before);
    await scan([original]);
    assert.deepEqual(libraryTrackTitles(), shown ? [title] : []);
  }
});
