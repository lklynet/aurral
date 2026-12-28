import "../helpers/unpacedMetadata.ts";
import assert from "node:assert/strict";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, test, vi } from "vite-plus/test";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { writeFlacFixture } from "../helpers/flacFixture.ts";

const [
  state,
  { dbOps },
  { scheduleLibraryScan, startLibraryScanWorker, stopLibraryScanWorker },
  { libraryScanQueue },
  { resolveDownloadRoot },
  { saveReadOnlyFolderPaths },
  { downloadTracker },
  { flowPlaylistConfig },
  { staticPlaylistJobs },
  { normalizePlaylistTrack },
  { linkTracksToLibrary },
] = await setupIsolatedBackend(
  "missing-files",
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/libraryScanWorker.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/services/downloadPaths.ts"),
  () => import("../../backend/services/libraryFolders.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/playlists/playlistJobs.ts"),
  () => import("../../backend/services/playlists/playlistTracks.ts"),
  () => import("../../backend/services/playlists/playlistLibrary.ts"),
);

afterAll(async () => {
  await stopLibraryScanWorker();
  await cleanupIsolatedState(state);
});

const root = resolveDownloadRoot();
const songPath = (title: string, folder = root) =>
  path.join(folder, "Band", "Album", `${title}.flac`);
const writeSong = (title: string, folder = root) =>
  writeFlacFixture(songPath(title, folder), {
    artist: "Band",
    album_artist: "Band",
    album: "Album",
    title,
  });

async function fullScan() {
  const jobId = scheduleLibraryScan();
  void startLibraryScanWorker();
  await vi.waitFor(() => assert.equal(libraryScanQueue.getJob(jobId)?.state, "done"), {
    timeout: 15_000,
    interval: 25,
  });
}

test("a scan of every folder lists lost music as missing, and music that comes back plays again", async () => {
  dbOps.updateSettings({ integrations: {}, onboardingComplete: true });
  const readOnly = path.join(state.baseDir, "read-only");
  await writeSong("Kept Away", readOnly);
  saveReadOnlyFolderPaths([readOnly]);
  for (const title of ["Downloaded", "Being Replaced", "Own Song", "Own Saved Song"])
    await writeSong(title);
  await fullScan();

  const addDone = (trackName: string) => {
    const track = { artistName: "Band", trackName, albumName: "Album" };
    const id = downloadTracker.addJob(track, "library", { saved: true });
    assert.ok(id);
    downloadTracker.setDone(id, songPath(trackName), "Album");
    return id;
  };
  const downloaded = addDone("Downloaded");
  const replaced = addDone("Being Replaced");
  const replacement = downloadTracker.addReplacementSearchJob(downloadTracker.getJob(replaced));
  assert.ok(replacement);
  const ownSongs = ["Own Song", "Own Saved Song"].map((trackName) => {
    const track = normalizePlaylistTrack({ artistName: "Band", trackName, albumName: "Album" });
    assert.ok(track);
    return track;
  });
  const own = await linkTracksToLibrary(ownSongs, { startedByPlaylist: null, download: false });
  for (const track of own.tracks) {
    assert.ok(track.libraryTrackId, "the playlist takes the song from the Library");
    assert.equal(track.canonicalJobId, undefined);
  }
  // The lost song takes over a job that was saved without a download.
  const savedJob = downloadTracker.addJob(
    { artistName: "Band", trackName: "Own Saved Song", albumName: "Album" },
    "library",
    { saved: true },
  );
  assert.ok(savedJob);
  const { id: playlistId } = flowPlaylistConfig.createStaticPlaylist({
    name: "Mix",
    tracks: [
      {
        artistName: "Band",
        trackName: "Downloaded",
        albumName: "Album",
        canonicalJobId: downloaded,
      },
      ...own.tracks,
    ],
  });
  const songs = () =>
    staticPlaylistJobs(flowPlaylistConfig.getStaticPlaylist(playlistId)).map((job) => [
      job.trackName,
      job.status,
    ]);
  const allPlay = [
    ["Downloaded", "done"],
    ["Own Song", "done"],
    ["Own Saved Song", "done"],
  ];
  assert.deepEqual(songs(), allPlay);

  // An empty Library folder is a drive that is not connected.
  await rename(root, `${root}-away`);
  await mkdir(root);
  await fullScan();
  assert.equal(downloadTracker.getJob(downloaded)?.status, "done");

  // So is an empty read-only folder, where the missing files may have moved.
  await writeSong("Newly Added");
  await rename(readOnly, `${readOnly}-away`);
  await mkdir(readOnly);
  await fullScan();
  assert.equal(downloadTracker.getJob(downloaded)?.status, "done");

  await rm(readOnly, { recursive: true });
  await rename(`${readOnly}-away`, readOnly);
  await fullScan();
  assert.deepEqual(songs(), [
    ["Downloaded", "failed"],
    ["Own Song", "failed"],
    ["Own Saved Song", "failed"],
  ]);
  assert.deepEqual(
    downloadTracker
      .getWantedCandidates([], { view: "missing" })
      .map((job) => job.trackName)
      .sort(),
    ["Downloaded", "Own Saved Song", "Own Song"],
  );
  assert.equal(downloadTracker.getJob(savedJob)?.status, "failed");
  const targets = {
    albums: [],
    artists: [],
    trackMbids: [],
    trackNames: ["Downloaded", "Own Song", "Own Saved Song"],
  };
  assert.deepEqual(downloadTracker.getLibraryIssues(), [], "no download failed");
  assert.deepEqual(downloadTracker.getLibraryDownloadStateFor(targets).issues, []);
  assert.equal(downloadTracker.getJob(replaced)?.finalPath, songPath("Being Replaced"));
  // Aurral searches again by itself only for what it downloaded.
  assert.deepEqual(
    downloadTracker.getFailedTrackRequests(Date.now()).map((job) => job.trackName),
    ["Downloaded"],
  );

  for (const title of ["Downloaded", "Own Song", "Own Saved Song"]) await writeSong(title);
  await fullScan();
  assert.deepEqual(songs(), allPlay);
});
