import "../helpers/unpacedMetadata.ts";
import * as v from "valibot";
import { requireFixture } from "./fixtures.ts";
import { localDownloadWorker } from "../download/fixtures.ts";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DownloadJob } from "../../backend/services/downloadJobs/downloadTracker.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import { serveGroups } from "../helpers/releaseFixture.ts";
import { testUser } from "../helpers/userFixtures.ts";
import { VARIOUS_ARTISTS_MBID } from "../../lib/artistCredit.ts";
import { parseM3u } from "../../lib/m3u.ts";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [
  state,
  { db },
  { dbOps, userOps },
  config,
  { downloadTracker },
  { playlistManager },
  operations,
  { downloadWorker },
  { scanMusicRoot },
  { getLibrary },
  { keepInLibrary, linkTracksToLibrary, releaseLibraryJobs },
  subsonic,
  { requestLibraryTrack },
  { normalizePlaylistTrack },
  { api },
  { playlistOperationQueue },
  { addStaticPlaylistMember },
  { addDiscoveryFeedback },
  { libraryManager },
  { enrichStaticPlaylistMbids },
  { reuseTrackForPlaylist },
  { scanConfiguredLibrary },
] = await setupIsolatedBackend(
  "playlist-library",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/playlists/playlistManager.ts"),
  () => import("../../backend/services/playlists/playlistOperations.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
  () => import("../../backend/services/libraryFileScanner.ts"),
  () => import("../../backend/services/libraryQueryService.ts"),
  () => import("../../backend/services/playlists/playlistLibrary.ts"),
  () => import("../../backend/services/subsonicLibraryService.ts"),
  () => import("../../backend/services/libraryTrackRequests.ts"),
  () => import("../../backend/services/playlists/playlistTracks.ts"),
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/services/playlists/playlistOperationQueue.ts"),
  () => import("../../backend/services/playlists/playlistMembers.ts"),
  () => import("../../backend/services/discovery/feedback.ts"),
  () => import("../../backend/services/libraryManager.ts"),
  () => import("../../backend/services/playlistMbidEnrichmentService.ts"),
  () => import("../../backend/services/downloadJobs/fileReuse.ts"),
  () => import("../../backend/services/libraryIndexService.ts"),
);
beforeEach(() => {
  resetDatabase(db);
  config.invalidateFlowPlaylistConfigCache();
  downloadTracker.clearAll();
  dbOps.updateSettings({ integrations: {}, flows: [], staticPlaylists: [] });
  vi.spyOn(playlistManager, "requestPlaylistSync").mockImplementation(() => null);
  vi.spyOn(playlistManager, "scheduleScanLibrary").mockImplementation(() => 1);
  vi.spyOn(downloadWorker, "start").mockImplementation(async () => {});
});
afterAll(() => cleanupIsolatedState(state));

type Track = { artistName: string; albumName: string; trackName: string };
type LibraryFile = Track & { albumArtist?: string; tags?: Record<string, string> };

const synced = {
  provider: "spotify-playlist",
  externalId: "synced",
  syncEnabled: true,
  syncIntervalHours: 24,
  keepRemovedTracks: false,
};

async function writeAudio({
  artistName,
  albumName,
  trackName,
  albumArtist = artistName,
  tags = {},
}: LibraryFile) {
  const file = path.join(
    requireFixture(process.env.LIBRARY_FOLDER),
    albumArtist,
    albumName,
    `${trackName}.flac`,
  );
  const metadata = {
    album_artist: albumArtist,
    artist: artistName,
    album: albumName,
    title: trackName,
    ...tags,
  };
  await fs.mkdir(path.dirname(file), { recursive: true });
  await promisify(execFile)("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostdin",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=0.1",
    ...Object.entries(metadata).flatMap(([key, value]) => ["-metadata", `${key}=${value}`]),
    file,
  ]);
  return file;
}

const scan = () => scanMusicRoot({ rootPath: process.env.LIBRARY_FOLDER, source: "aurral" });

async function addLibraryFile(track: LibraryFile) {
  const file = await writeAudio(track);
  await scan();
  return file;
}

async function assertStillInLibrary(file: string) {
  await fs.access(file);
  await scan();
  assert.ok(
    getLibrary({ availableOnly: true }).tracks.some((track) =>
      track.files.some((media) => media.path === file),
    ),
    "the Library must still have the file",
  );
}

async function createPlaylist(
  tracks: (Omit<Track, "albumName"> & ({ albumName: string | null } | { path: string }))[],
  extra: {
    name?: string;
    playlistId?: string;
    ownerUserId?: number;
    importSource?: typeof synced;
    downloadMissing?: boolean;
  } = {},
) {
  const result = await operations.processPlaylistOperation({
    kind: "static-playlist-create",
    name: "From the Library",
    tracks,
    ...extra,
  });
  assert.ok(result && typeof result === "object" && "playlist" in result);
  const playlist = requireFixture(result.playlist);
  const { staticPlaylistJobs } = await import("../../backend/services/playlists/playlistJobs.ts");
  const jobFor = (track: { trackName: string }) => {
    const current = requireFixture(config.flowPlaylistConfig.getStaticPlaylist(playlist.id));
    const entry = current.tracks.find((candidate) => candidate.trackName === track.trackName);
    if (entry?.canonicalJobId) return requireFixture(downloadTracker.getJob(entry.canonicalJobId));
    return requireFixture(
      staticPlaylistJobs(current).find((job) => job.id === entry?.membershipId),
    );
  };
  return { playlist, jobFor };
}

async function finishDownload(job: DownloadJob) {
  downloadTracker.setDownloading(job.id);
  const file = await writeAudio({ ...job, albumName: requireFixture(job.albumName) });
  downloadTracker.setDone(job.id, file, job.albumName);
  await scan();
  return file;
}

const dropAllUpstream = (playlistId: string) =>
  operations.processPlaylistOperation({
    kind: "static-playlist-update",
    playlistId,
    tracks: [],
    hasTracksUpdate: true,
    hasImportSourceUpdate: true,
    importSource: { lastSyncAt: Date.now() },
    mergeImportSource: true,
  });

test("a playlist adds its tracks to the Library and deleting it keeps every file", async () => {
  const reused = { artistName: "Reuse Band", albumName: "Reuse Record", trackName: "Already Here" };
  const fetched = { artistName: "Fresh Band", albumName: "Fresh Record", trackName: "Fetched" };
  const compiled = {
    artistName: "Guest Band",
    albumName: "Various Hits",
    trackName: "On The Compilation",
    artistMbid: VARIOUS_ARTISTS_MBID,
    albumMbid: "33333333-3333-4333-8333-333333333333",
    trackMbid: "44444444-4444-4444-8444-444444444444",
  };
  const libraryFile = await addLibraryFile(reused);
  const compilationFile = await addLibraryFile({
    ...compiled,
    albumArtist: "Various Artists",
    tags: {
      MUSICBRAINZ_RELEASEGROUPID: compiled.albumMbid,
      MUSICBRAINZ_TRACKID: compiled.trackMbid,
    },
  });
  const { playlist, jobFor } = await createPlaylist([reused, fetched, compiled]);
  assert.equal(jobFor(reused).playlistType, "library");
  assert.equal(jobFor(reused).finalPath, libraryFile);
  assert.equal(jobFor(reused).startedByPlaylist, null);
  assert.equal(jobFor(compiled).status, "done");
  assert.equal(jobFor(compiled).finalPath, compilationFile);
  assert.equal(jobFor(fetched).playlistType, "library");
  assert.equal(jobFor(fetched).startedByPlaylist, playlist.id);
  const fetchedFile = await finishDownload(jobFor(fetched));

  await operations.processPlaylistOperation({
    kind: "static-playlist-delete",
    playlistId: playlist.id,
  });

  assert.equal(config.flowPlaylistConfig.getStaticPlaylist(playlist.id), null);
  await assertStillInLibrary(libraryFile);
  await assertStillInLibrary(compilationFile);
  await assertStillInLibrary(fetchedFile);
});

test("appending a track with an existing Library job does not scan the library", async () => {
  const track = { artistName: "Reuse Band", albumName: "Reuse Record", trackName: "Already Here" };
  const libraryFile = await addLibraryFile(track);
  const jobId = downloadTracker.addJob(track, "library");
  assert.ok(jobId != null);
  downloadTracker.setDone(jobId, libraryFile, track.albumName);
  const { playlist } = await createPlaylist([], { name: "Empty playlist" });
  const scheduleScanLibrary = vi.spyOn(playlistManager, "scheduleScanLibrary");
  scheduleScanLibrary.mockClear();

  await operations.processPlaylistOperation({
    kind: "static-playlist-append-tracks",
    playlistId: playlist.id,
    tracks: [track],
  });

  assert.equal(scheduleScanLibrary.mock.calls.length, 0);
  const stored = config.flowPlaylistConfig.getStaticPlaylist(playlist.id)?.tracks[0];
  assert.equal(stored?.canonicalJobId, jobId);
});

test("syncing an imported playlist onto an existing Library job does not scan the library", async () => {
  const track = { artistName: "Sync Band", albumName: "Sync Record", trackName: "Already Synced" };
  const libraryFile = await addLibraryFile(track);
  const jobId = downloadTracker.addJob(track, "library");
  assert.ok(jobId != null);
  downloadTracker.setDone(jobId, libraryFile, track.albumName);
  const playlist = config.flowPlaylistConfig.createStaticPlaylist({
    name: "Synced playlist",
    tracks: [],
    importSource: synced,
  });
  const scheduleScanLibrary = vi.spyOn(playlistManager, "scheduleScanLibrary");
  scheduleScanLibrary.mockClear();

  await operations.processPlaylistOperation({
    kind: "static-playlist-update",
    playlistId: playlist.id,
    tracks: [track],
    hasTracksUpdate: true,
    hasImportSourceUpdate: true,
    importSource: playlist.importSource,
    mergeImportSource: true,
  });

  assert.equal(scheduleScanLibrary.mock.calls.length, 0);
  const stored = config.flowPlaylistConfig.getStaticPlaylist(playlist.id)?.tracks[0];
  assert.equal(stored?.canonicalJobId, jobId);
});

test("deleting a playlist with dropFiles removes only unshared files it downloaded", async () => {
  const reused = { artistName: "Reuse Band", albumName: "Reuse Record", trackName: "Already Here" };
  const fetched = { artistName: "Fresh Band", albumName: "Fresh Record", trackName: "Only Here" };
  const shared = { artistName: "Fresh Band", albumName: "Fresh Record", trackName: "In Two" };
  const libraryFile = await addLibraryFile(reused);
  const { playlist, jobFor } = await createPlaylist([reused, fetched, shared]);
  const fetchedJob = jobFor(fetched);
  const fetchedFile = await finishDownload(fetchedJob);
  const sharedFile = await finishDownload(jobFor(shared));
  await createPlaylist([shared], { name: "Keep Me" });

  await operations.processPlaylistOperation({
    kind: "static-playlist-delete",
    playlistId: playlist.id,
    dropFiles: true,
  });

  assert.equal(config.flowPlaylistConfig.getStaticPlaylist(playlist.id), null);
  await assert.rejects(fs.access(fetchedFile));
  assert.equal(downloadTracker.getJob(fetchedJob.id), null);
  await assertStillInLibrary(libraryFile);
  await assertStillInLibrary(sharedFile);
});

test("DELETE static-playlists/:id with deleteTracks=true requires deleteTrack or deleteAlbum permission", async () => {
  const viewer = requireFixture(
    userOps.createUser("viewer-del", "hash", "user", {
      accessPlaylists: true,
      deleteTrack: false,
      deleteAlbum: false,
    }),
  );
  const deleter = requireFixture(
    userOps.createUser("deleter-del", "hash", "user", {
      accessPlaylists: true,
      deleteTrack: true,
      deleteAlbum: false,
    }),
  );
  const viewerPlaylist = config.flowPlaylistConfig.createStaticPlaylist({
    id: "viewer-delete-test",
    name: "Viewer Playlist",
    ownerUserId: viewer.id,
    tracks: [],
  });
  const deleterPlaylist = config.flowPlaylistConfig.createStaticPlaylist({
    id: "deleter-delete-test",
    name: "Deleter Playlist",
    ownerUserId: deleter.id,
    tracks: [],
  });
  const enqueue = vi
    .spyOn(playlistOperationQueue, "enqueuePayload")
    .mockResolvedValue({ queued: true, operationId: 1 });

  const denied = await signedInAs(viewer)
    .route("/", api)
    .request(`/playlists/static-playlists/${viewerPlaylist.id}?deleteTracks=true`, {
      method: "DELETE",
    });
  assert.equal(denied.status, 403);
  assert.equal(enqueue.mock.calls.length, 0);

  const keepDefault = await signedInAs(viewer)
    .route("/", api)
    .request(`/playlists/static-playlists/${viewerPlaylist.id}`, {
      method: "DELETE",
    });
  assert.equal(keepDefault.status, 200);
  assert.equal(requireFixture(enqueue.mock.calls.at(-1))[0].dropFiles, false);

  const allowed = await signedInAs(deleter)
    .route("/", api)
    .request(`/playlists/static-playlists/${deleterPlaylist.id}?deleteTracks=true`, {
      method: "DELETE",
    });
  assert.equal(allowed.status, 200);
  assert.equal(requireFixture(enqueue.mock.calls.at(-1))[0].dropFiles, true);
});

test("a playlist that skips downloads reuses Library files and saves the rest", async () => {
  const reused = { artistName: "Reuse Band", albumName: "Only Local", trackName: "On Disk" };
  const missing = { artistName: "Fresh Band", albumName: "Not Here", trackName: "Elsewhere" };
  const libraryFile = await addLibraryFile(reused);
  const { jobFor } = await createPlaylist([reused, missing], { downloadMissing: false });

  assert.equal(jobFor(reused).status, "done");
  assert.equal(jobFor(reused).finalPath, libraryFile);
  assert.equal(jobFor(missing).status, "saved");

  const flowJobId = downloadTracker.addJob(missing, "flow");
  for (const status of ["done", "failed"]) {
    const id = downloadTracker.addJob(missing, "library");
    db.prepare(
      "UPDATE download_jobs SET status = ?, final_path = '/gone.flac', created_at = 0 WHERE id = ?",
    ).run(status, id);
  }
  db.prepare("UPDATE download_jobs SET created_at = 0 WHERE id = ?").run(flowJobId);

  await requestLibraryTrack(missing);

  assert.equal(jobFor(missing).status, "pending");
});

test("a playlist edit links a new Library track when a track no longer matches its download", async () => {
  const studio = {
    artistName: "Band",
    albumName: "Record",
    trackName: "Song",
    trackMbid: "11111111-1111-4111-8111-111111111111",
  };
  const renamed = { artistName: "Band", albumName: "Record", trackName: "Other Song" };
  const { playlist, jobFor } = await createPlaylist([studio]);
  const studioJob = jobFor(studio).id;
  const live = { ...studio, albumName: "Live", trackMbid: "22222222-2222-4222-8222-222222222222" };
  const other = await createPlaylist([live], { name: "Live set" });
  assert.notEqual(other.jobFor(live).id, studioJob);

  await operations.processPlaylistOperation({
    kind: "static-playlist-update",
    playlistId: playlist.id,
    tracks: [{ ...renamed, canonicalJobId: studioJob }],
    hasTracksUpdate: true,
  });

  assert.notEqual(jobFor(renamed).id, studioJob);
});

test("a playlist edit that cannot be saved leaves no new downloads behind", async () => {
  const kept = { artistName: "Band", albumName: "Record", trackName: "Kept" };
  const added = { artistName: "Band", albumName: "Record", trackName: "Added" };
  const { playlist } = await createPlaylist([kept]);
  const before = downloadTracker.getAll().length;
  vi.spyOn(config.flowPlaylistConfig, "updateStaticPlaylist").mockImplementation(() => {
    throw new Error("Settings are read-only");
  });

  await assert.rejects(
    operations.processPlaylistOperation({
      kind: "static-playlist-update",
      playlistId: playlist.id,
      tracks: [kept, added],
      hasTracksUpdate: true,
    }),
    /Settings are read-only/,
  );

  assert.equal(downloadTracker.getAll().length, before);
});

test("an import queues its downloads only once its playlist is saved, and a retry reuses what a dead attempt left", async () => {
  const tracks = ["One", "Two"].map((trackName) => ({
    artistName: "Band",
    albumName: "Record",
    trackName,
  }));
  await linkTracksToLibrary(
    tracks.map((track) => requireFixture(normalizePlaylistTrack(track))),
    { startedByPlaylist: "retried-import", download: true },
  );
  const staged = new Map(downloadTracker.getAll().map((job) => [job.trackName, job.id]));
  const save = config.flowPlaylistConfig.createStaticPlaylist.bind(config.flowPlaylistConfig);
  let queuedBeforeSave: number | null = null;
  vi.spyOn(config.flowPlaylistConfig, "createStaticPlaylist").mockImplementation((input) => {
    queuedBeforeSave = downloadTracker.getByStatus("pending").length;
    return save(input);
  });

  const { jobFor } = await createPlaylist(tracks, { playlistId: "retried-import" });

  assert.equal(queuedBeforeSave, 0);
  assert.deepEqual(
    tracks.map((track) => [jobFor(track).id, jobFor(track).status]),
    tracks.map((track) => [staged.get(track.trackName), "pending"]),
  );
});

test("a playlist queues new downloads in order without rewriting each job three times", async () => {
  const tracks = Array.from({ length: 100 }, (_, i) =>
    requireFixture(normalizePlaylistTrack({ artistName: "Band", trackName: "Song " + i })),
  );
  const first = downloadTracker.addJob({ artistName: "Band", trackName: "First" }, "library");
  const id = "queue-order";
  const linked = await linkTracksToLibrary([...tracks, tracks[0]!], {
    startedByPlaylist: id,
    download: true,
    requester: testUser(42),
  });
  const before = downloadTracker.getRevision();
  const playlist = linked.commit(() =>
    config.flowPlaylistConfig.createStaticPlaylist({
      id,
      name: "Queue order",
      tracks: linked.tracks,
    }),
  );
  assert.equal(playlist.tracks.length, tracks.length);
  assert.deepEqual(
    downloadTracker.peekPending(101).map((job) => job.id),
    [first, ...playlist.tracks.map((track) => track.canonicalJobId)],
  );
  const { getTrackJobRequesterId } = await import("../../backend/services/aurralHistoryService.ts");
  assert.equal(getTrackJobRequesterId(requireFixture(linked.queuedJobIds.at(-1))), 42);
  assert.equal(downloadTracker.getRevision() - before, tracks.length);
});

test("a job cancelled between linking and saving is never reactivated", async () => {
  const linked = await linkTracksToLibrary(
    ["One", "Two"].map((trackName) =>
      requireFixture(normalizePlaylistTrack({ artistName: "Band", trackName })),
    ),
    { startedByPlaylist: "changed", download: true },
  );
  const first = requireFixture(linked.queuedJobIds[0]);
  downloadTracker.setPending(first);
  downloadTracker.setCancelled(first);
  linked.commit(() =>
    config.flowPlaylistConfig.createStaticPlaylist({
      id: "changed",
      name: "Changed",
      tracks: linked.tracks,
    }),
  );
  assert.equal(downloadTracker.getJob(first)?.status, "cancelled");
  assert.equal(downloadTracker.getJob(linked.queuedJobIds[1])?.status, "pending");
});

test("a playlist save that dies while queueing its downloads keeps neither the save nor new jobs", async () => {
  const track = (trackName: string) => ({ artistName: "Band", albumName: "Record", trackName });
  db.exec(`CREATE TEMP TRIGGER interrupt_queue BEFORE UPDATE OF status ON download_jobs
    WHEN NEW.status = 'pending' AND NEW.track_name = 'Two'
    BEGIN SELECT RAISE(ABORT, 'database is locked'); END`);
  try {
    await assert.rejects(
      createPlaylist([track("One"), track("Two")], { playlistId: "half-queued" }),
      /locked/,
    );
    assert.equal(config.flowPlaylistConfig.getStaticPlaylist("half-queued"), null);
    assert.deepEqual(downloadTracker.getAll(), []);

    const { playlist } = await createPlaylist([track("One")]);
    await assert.rejects(
      operations.processPlaylistOperation({
        kind: "static-playlist-append-tracks",
        playlistId: playlist.id,
        tracks: [track("Two")],
      }),
      /locked/,
    );
    assert.equal(config.flowPlaylistConfig.getStaticPlaylist(playlist.id)?.tracks.length, 1);
    assert.equal(downloadTracker.getAll().length, 1);
  } finally {
    db.exec("DROP TRIGGER interrupt_queue");
  }
});

test("an import that fails while linking its tracks leaves no new downloads behind", async () => {
  const addJob = downloadTracker.addJob.bind(downloadTracker);
  vi.spyOn(downloadTracker, "addJob")
    .mockImplementationOnce(addJob)
    .mockImplementationOnce(() => {
      throw new Error("database is locked");
    });

  await assert.rejects(
    createPlaylist(
      ["One", "Two"].map((trackName) => ({ artistName: "Band", albumName: "Record", trackName })),
    ),
    /database is locked/,
  );

  assert.deepEqual(downloadTracker.getAll(), []);
});

test("an imported track links the Library file at its path even when its names differ", async () => {
  const libraryFile = await addLibraryFile({
    artistName: "N.E.R.D",
    albumName: "Fly or Die",
    trackName: "Thrasher",
  });
  const { jobFor } = await createPlaylist([
    { artistName: "N.E.R.D.", trackName: "Thrasher", path: libraryFile },
  ]);
  const job = jobFor({ trackName: "Thrasher" });

  assert.equal(job.status, "done");
  assert.equal(job.finalPath, libraryFile);
  assert.equal(job.artistName, "N.E.R.D");
  assert.equal(job.albumName, "Fly or Die");
  assert.equal(job.qualityTier, "flac-standard");

  const again = await createPlaylist([
    { artistName: "N.E.R.D.", trackName: "Thrasher", path: libraryFile },
  ]);
  const linkedAgain = again.jobFor({ trackName: "Thrasher" });
  assert.equal(linkedAgain.finalPath, libraryFile);
  assert.equal(again.playlist.tracks[0]?.canonicalJobId, undefined);
  assert.ok(again.playlist.tracks[0]?.libraryTrackId);
});

const studioId = "11111111-1111-4111-8111-111111111111";
const otherId = "22222222-2222-4222-8222-222222222222";
const recordingTag = (id: string) => ({ MUSICBRAINZ_TRACKID: id });
const hill = {
  artistName: "Kate Bush",
  albumName: "Hounds of Love",
  trackName: "Running Up That Hill (A Deal With God)",
};
const cloudbusting = { ...hill, trackName: "Cloudbusting" };
const blueChristmas = {
  artistName: "Megan Moroney",
  albumName: "Blue Christmas ...duh",
  trackName: "Blue Christmas",
};
const getLucky = { artistName: "Daft Punk", albumName: "Hits", trackName: "Get Lucky" };
const onAnotherAlbum = { albumName: "Music of the Millennium II" };
const navidromeExport = (folder: string) =>
  requireFixture(
    parseM3u(
      `#EXTM3U\n#PLAYLIST:Mix\n#EXTINF:301,${hill.artistName} - ${hill.trackName}\n/music/${folder}/01 - Song.flac\n`,
    ).tracks[0],
  );

type ListedTrack = Track & {
  trackMbid?: string;
  albumMbid?: string;
  durationMs?: number | null;
};
const copies: {
  name: string;
  copy: LibraryFile & { lengthMs?: number; secondaryTypes?: string[]; fileName?: string };
  entry: Omit<ListedTrack, "albumName"> & { albumName: string | null };
  links: boolean;
}[] = [
  {
    name: "on another album",
    copy: { ...hill, lengthMs: 301_000 },
    entry: { ...hill, ...onAnotherAlbum, durationMs: 293_000 },
    links: true,
  },
  {
    name: "on another album with the same recording",
    copy: { ...hill, trackName: "Running Up That Hill", tags: recordingTag(studioId) },
    entry: { ...hill, ...onAnotherAlbum, trackMbid: studioId },
    links: true,
  },
  {
    name: "without the IDs the playlist has",
    copy: hill,
    entry: { ...hill, trackMbid: studioId, albumMbid: otherId },
    links: true,
  },
  {
    name: "on the artist's best-of",
    copy: { ...blueChristmas, albumName: "Best Of" },
    entry: blueChristmas,
    links: true,
  },
  {
    name: "on a compilation",
    copy: { ...blueChristmas, albumName: "Country Christmas", albumArtist: "Various Artists" },
    entry: blueChristmas,
    links: true,
  },
  {
    name: "on the compilation the playlist names",
    copy: { ...blueChristmas, albumName: "Country Christmas", albumArtist: "Various Artists" },
    entry: { ...blueChristmas, albumName: "Country Christmas" },
    links: true,
  },
  {
    name: "credited with a featured artist",
    copy: { ...getLucky, artistName: "Daft Punk feat. Pharrell", albumArtist: "Daft Punk" },
    entry: { ...getLucky, albumName: "Summer Songs" },
    links: true,
  },
  {
    name: "a Navidrome export names by its year folder",
    copy: { ...hill, lengthMs: 301_200 },
    entry: navidromeExport("Kate Bush/1985 - Hounds of Love"),
    links: true,
  },
  {
    name: "a Navidrome export names by its disc folder",
    copy: { ...hill, lengthMs: 301_200 },
    entry: navidromeExport("Kate Bush/Hounds of Love/CD1"),
    links: true,
  },
  {
    name: "titled as live",
    copy: { ...cloudbusting, trackName: "Cloudbusting (Live)" },
    entry: { ...cloudbusting, ...onAnotherAlbum },
    links: false,
  },
  {
    name: "named as live only by its file",
    copy: { ...cloudbusting, fileName: "01 - Cloudbusting (Live).flac" },
    entry: { ...cloudbusting, ...onAnotherAlbum },
    links: false,
  },
  {
    name: "in a live album's folder",
    copy: { ...cloudbusting, fileName: "../Live at Wembley/01 - Cloudbusting.flac" },
    entry: { ...cloudbusting, ...onAnotherAlbum },
    links: false,
  },
  {
    name: "whose file names the same version",
    copy: { ...cloudbusting, fileName: "01 - Cloudbusting (2018 Remaster).flac" },
    entry: { ...cloudbusting, ...onAnotherAlbum },
    links: true,
  },
  {
    name: "titled as a remix",
    copy: { ...hill, trackName: "Running Up That Hill (2012 Remix)" },
    entry: { ...hill, ...onAnotherAlbum },
    links: false,
  },
  {
    name: "on an album named as live",
    copy: { ...hill, albumName: "Live at Hammersmith" },
    entry: hill,
    links: false,
  },
  {
    name: "on an album MusicBrainz calls live",
    copy: { ...hill, albumName: "Before the Dawn", secondaryTypes: ["Live"] },
    entry: hill,
    links: false,
  },
  {
    name: "from the studio when the playlist wants it live",
    copy: hill,
    entry: { ...hill, albumName: "Live at Hammersmith" },
    links: false,
  },
  {
    name: "of another length",
    copy: { ...hill, albumName: "Before the Dawn", lengthMs: 336_000 },
    entry: { ...hill, durationMs: 301_000 },
    links: false,
  },
  {
    name: "of another recording",
    copy: { ...hill, tags: recordingTag(studioId) },
    entry: { ...hill, ...onAnotherAlbum, trackMbid: otherId },
    links: false,
  },
  {
    name: "by another artist",
    copy: { ...hill, artistName: "Placebo", albumName: "Covers" },
    entry: hill,
    links: false,
  },
  {
    name: "by another artist on a compilation",
    copy: { ...hill, artistName: "Placebo", albumName: "Hits", albumArtist: "Various Artists" },
    entry: hill,
    links: false,
  },
  {
    name: "by a similarly named artist on the artist's own album",
    copy: { ...hill, artistName: "Kate Nash", albumName: "Split", albumArtist: "Kate Bush" },
    entry: hill,
    links: false,
  },
];

for (const { name, copy, entry, links } of copies) {
  test(`a playlist track ${links ? "uses" : "does not use"} a Library copy ${name}`, async () => {
    await fs.rm(requireFixture(process.env.LIBRARY_FOLDER), { recursive: true, force: true });
    const file = await writeAudio(copy);
    const indexed = path.join(path.dirname(file), copy.fileName ?? "audio.flac");
    await fs.mkdir(path.dirname(indexed), { recursive: true });
    await fs.rename(file, indexed);
    await scan();
    db.prepare("UPDATE library_media_files SET duration_ms = ?").run(copy.lengthMs ?? null);
    db.prepare("UPDATE library_albums SET metadata_json = ?").run(
      JSON.stringify({ secondaryTypes: copy.secondaryTypes ?? [] }),
    );

    const { jobFor } = await createPlaylist([entry]);

    const job = jobFor(entry);
    assert.equal(job.status, links ? "done" : "pending");
    assert.equal(job.finalPath ?? null, links ? indexed : null);
    if (!links) return;
    assert.deepEqual(
      [job.artistName, job.trackName, job.albumName],
      [entry.artistName, entry.trackName, copy.albumName],
    );
  });
}

async function linkOnBestOf(tags: LibraryFile["tags"] = {}, entry: object = onAnotherAlbum) {
  await fs.rm(requireFixture(process.env.LIBRARY_FOLDER), { recursive: true, force: true });
  const file = await addLibraryFile({
    ...cloudbusting,
    albumName: "Best Of",
    albumArtist: "Various Artists",
    tags,
  });
  const listed = { ...cloudbusting, ...entry };
  const { playlist, jobFor } = await createPlaylist([listed], { importSource: synced });
  assert.equal(jobFor(listed).finalPath, file);
  return { file, playlist, entry: listed, job: () => jobFor(listed) };
}

const albumOf = ({
  albumName,
  albumMbid,
  releaseMbid,
  releaseYear,
  trackNumber,
  discNumber,
  albumTrackCount,
  albumTrackTitles,
}: DownloadJob) => ({
  albumName,
  albumMbid,
  releaseMbid,
  releaseYear,
  trackNumber,
  discNumber,
  albumTrackCount,
  albumTrackTitles,
});

const bestOfTags = {
  MUSICBRAINZ_TRACKID: studioId,
  MUSICBRAINZ_RELEASEGROUPID: otherId,
  date: "1986",
  track: "7",
  disc: "2",
};
const bestOf = {
  albumName: "Best Of",
  albumMbid: otherId,
  releaseMbid: null,
  releaseYear: "1986",
  trackNumber: 7,
  discNumber: 2,
  albumTrackCount: null,
  albumTrackTitles: [],
};

test("a job that uses a Library copy keeps nothing of the album it asked for", async () => {
  await linkOnBestOf(bestOfTags);
  const requested = {
    ...cloudbusting,
    artistMbid: randomUUID(),
    albumMbid: randomUUID(),
    releaseMbid: randomUUID(),
    releaseYear: "1985",
    trackNumber: 5,
    discNumber: 1,
    albumTrackCount: 12,
    albumTrackTitles: ["Cloudbusting"],
  };
  const jobId = downloadTracker.addJob(requested, "library", {
    cause: { kind: "playlist", playlistId: null },
  });
  await reuseTrackForPlaylist(requested, "library", { existingJobId: jobId });

  const job = requireFixture(downloadTracker.getJob(jobId));
  assert.deepEqual(albumOf(job), bestOf);
  assert.deepEqual([job.artistMbid, job.trackMbid], [null, studioId]);
});

for (const { name, entry, albumName } of [
  { name: "names another album", entry: onAnotherAlbum, albumName: onAnotherAlbum.albumName },
  { name: "names an album only by its ID", entry: { albumName: null, albumMbid: studioId } },
  { name: "names no album", entry: { albumName: null }, albumName: "Best Of" },
  {
    name: "names another album of the same title",
    entry: { albumName: "Best Of" },
    albumName: "Best Of",
  },
]) {
  test(`metadata never changes the album of a Library copy whose entry ${name}`, async () => {
    const { file, playlist, job } = await linkOnBestOf({}, entry);
    const linked = albumOf(job());
    const libraryAlbum = () =>
      db
        .prepare(
          `SELECT album.id, album.mbid, album.release_group_mbid FROM library_media_files AS media
           JOIN library_albums AS album ON album.id = media.album_id WHERE media.path = ?`,
        )
        .get(file);
    const indexed = libraryAlbum();
    for (let run = 0; run < 2; run += 1) {
      await enrichStaticPlaylistMbids(playlist.id, {
        resolveTrackContext: async (track) =>
          ({
            ...track,
            albumMbid: track.albumMbid ?? randomUUID(),
            releaseYear: "1990",
            trackNumber: 3,
            discNumber: 1,
          }) as never,
      });
      await scanConfiguredLibrary({ force: true });
      assert.deepEqual(albumOf(job()), linked);
      assert.deepEqual(libraryAlbum(), indexed);
    }
    const [stored] = config.flowPlaylistConfig.getStaticPlaylist(playlist.id)!.tracks;
    assert.equal(stored?.albumName ?? undefined, albumName);
    assert.ok(stored?.albumMbid);
  });
}

test("only a playlist's Library request uses a copy on another album", async () => {
  await linkOnBestOf();
  downloadTracker.clearAll();
  const flowId = randomUUID();
  const track = { ...cloudbusting, ...onAnotherAlbum };
  const byPlaylist = { kind: "playlist", playlistId: null } as const;
  const byUser = { kind: "request", playlistId: null } as const;
  for (const { owner, cause, requestGroupId, requestKind, adoptedMidway, reused } of [
    { owner: flowId, cause: byPlaylist, reused: false },
    { owner: "library", cause: byUser, reused: false },
    { owner: "library", cause: byPlaylist, requestGroupId: "album-request", reused: false },
    { owner: "library", cause: byPlaylist, requestKind: "album" as const, reused: false },
    { owner: "library", cause: byPlaylist, adoptedMidway: true, reused: false },
    { owner: "library", cause: byPlaylist, reused: true },
  ]) {
    const existingJobId = requireFixture(
      downloadTracker.addJob({ ...track, requestGroupId }, owner, { cause, requestKind }),
    );
    if (adoptedMidway) {
      const getJob = downloadTracker.getJob.bind(downloadTracker);
      vi.spyOn(downloadTracker, "getJob").mockImplementationOnce((id) => {
        const job = getJob(id);
        downloadTracker.setRequestKind(existingJobId, "album");
        return job;
      });
    }
    const result = await reuseTrackForPlaylist(track, owner, { existingJobId });
    assert.equal(result.reused, reused);
    assert.equal(downloadTracker.getJob(existingJobId)?.status, reused ? "done" : "pending");
    downloadTracker.clearAll();
  }
});

test("a playlist track uses a copy from a connected read-only folder when the Library's own is gone", async () => {
  await fs.rm(requireFixture(process.env.LIBRARY_FOLDER), { recursive: true, force: true });
  const own = await addLibraryFile({ ...cloudbusting, albumName: "Best Of" });
  const external = await addLibraryFile({ ...cloudbusting, albumName: "Singles" });
  db.prepare("UPDATE library_media_files SET source = 'readonly' WHERE path = ?").run(external);
  const entry = { ...cloudbusting, ...onAnotherAlbum };
  await fs.rm(own);
  const { jobFor } = await createPlaylist([entry]);
  assert.equal(jobFor(entry).status, "pending");

  downloadTracker.clearAll();
  dbOps.setJSONSetting("readOnlyFolders", [path.dirname(external)]);
  const connected = await createPlaylist([entry], { name: "Connected" });
  dbOps.setJSONSetting("readOnlyFolders", []);
  const job = connected.jobFor(entry);
  assert.deepEqual([job.finalPath, job.externalPath], [external, external]);
});

test("a replacement search from a Library copy's row looks for the file's album", async () => {
  const { playlist, job } = await linkOnBestOf(bestOfTags);
  dbOps.updateSettings({ integrations: { slskd: { enabled: true, url: "http://127.0.0.1:9" } } });
  const result = await operations.processPlaylistOperation({
    kind: "static-playlist-research-track",
    playlistId: playlist.id,
    jobId: job().id,
  });
  assert.ok(result && typeof result === "object" && "jobId" in result);
  const replacement = downloadTracker.getJob(String(result.jobId));
  assert.partialDeepStrictEqual(albumOf(requireFixture(replacement)), {
    albumMbid: bestOf.albumMbid,
    albumName: bestOf.albumName,
    discNumber: bestOf.discNumber,
    releaseYear: bestOf.releaseYear,
    trackNumber: bestOf.trackNumber,
  });
});

test("a playlist drops a Library copy without its file and finds it again after a failure", async (t) => {
  const { file, playlist, entry, job } = await linkOnBestOf();
  const linked = job().id;
  await operations.processPlaylistOperation({
    kind: "static-playlist-update",
    playlistId: playlist.id,
    tracks: [entry],
    hasTracksUpdate: true,
    mergeImportSource: true,
  });
  assert.equal(job().id, linked, "a sync keeps the link");
  await dropAllUpstream(playlist.id);
  await assertStillInLibrary(file);

  await fs.rename(file, `${file}.away`);
  await scan();
  downloadTracker.clearAll();
  const { playlist: greyed, jobFor } = await createPlaylist([entry], {
    name: "Greyed",
    importSource: synced,
  });
  downloadTracker.setFailed(jobFor(entry).id, "No results");
  await fs.rename(`${file}.away`, file);
  await scan();
  await serveGroups(t, []);
  await operations.processPlaylistOperation({
    kind: "static-playlist-research-track",
    playlistId: greyed.id,
    jobId: jobFor(entry).id,
  });
  await localDownloadWorker(downloadWorker).processJob(jobFor(entry));
  const healed = jobFor(entry);
  assert.deepEqual([healed.finalPath, healed.startedByPlaylist], [file, greyed.id]);

  await dropAllUpstream(greyed.id);
  await assertStillInLibrary(file);
});

test("a playlist track links the Library download of its song on another album", async () => {
  const own = await createPlaylist([cloudbusting]);
  await finishDownload(own.jobFor(cloudbusting));
  const entry = { ...cloudbusting, ...onAnotherAlbum };
  const other = await createPlaylist([entry], { name: "Other" });
  assert.equal(other.jobFor(entry).id, own.jobFor(cloudbusting).id);
});

const pinnedAdds = [
  { name: "an add" },
  { name: "a new playlist", create: true },
  { name: "an add by id alone", idOnly: true },
  { name: "an add from one of two albums with the recording", shared: true },
  { name: "an add naming an album without its own file", albumId: 99999 },
  { name: "an add by a member who blocked the artist", blocked: true },
  { name: "an add of a file its download calls something else", jobTitle: "Song (Album Version)" },
];

for (const { name, create, idOnly, shared, albumId, blocked, jobTitle } of pinnedAdds) {
  test(`${name} uses the Library track it names`, async () => {
    const song = { artistName: "Guest Band", trackName: "Song" };
    const tags: Record<string, string> = shared
      ? { MUSICBRAINZ_TRACKID: "11111111-2222-4333-8444-555555555555" }
      : {};
    const compilation = await addLibraryFile({
      ...song,
      albumName: "Various Hits",
      albumArtist: "Various Artists",
      tags,
    });
    const own = await addLibraryFile({ ...song, albumName: "Own Record", tags });
    const [wanted, other] = shared ? [compilation, own] : [own, compilation];
    await createPlaylist([{ ...song, path: other }], { name: "Other copy" });

    if (jobTitle) {
      const job = { ...song, trackName: jobTitle, albumName: "Own Record" };
      const jobId = requireFixture(downloadTracker.addJob(job, "library"));
      downloadTracker.setDone(jobId, wanted, job.albumName);
    }

    const [owner, member] = ["pin-owner", "pin-member"].map((username) =>
      requireFixture(userOps.createUser(username, "hash", "user", { accessPlaylists: true })),
    );
    const playlist = requireFixture(
      config.flowPlaylistConfig.createStaticPlaylist({ name: "Mix", ownerUserId: owner!.id }),
    );
    await addStaticPlaylistMember(playlist.id, "pin-member");
    if (blocked) {
      addDiscoveryFeedback(member!.id, { action: "block_artist", artistName: "Guest Band" });
    }
    const media = requireFixture(
      getLibrary({ availableOnly: true })
        .tracks.flatMap((track) => track.files.map((file) => ({ ...file, trackId: track.id })))
        .find((file) => file.path === wanted),
    );
    const enqueue = vi
      .spyOn(playlistOperationQueue, "enqueuePayload")
      .mockResolvedValue({ queued: true, operationId: 1 });

    const jobsBefore = downloadTracker.getAll().length;
    const response = await signedInAs(requireFixture(blocked ? member : owner))
      .route("/", api)
      .request(`/playlists/static-playlists${create ? "" : `/${playlist.id}/tracks`}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(create && { name: "Created" }),
          tracks: [
            {
              ...(!idOnly && song),
              libraryTrackId: media.trackId,
              libraryAlbumId: albumId ?? media.albumId,
            },
          ],
        }),
      });
    assert.equal(response.status, 200);
    assert.equal(downloadTracker.getAll().length, jobsBefore, "the request only queues the add");

    const payload = requireFixture(enqueue.mock.calls.at(-1))[0];
    await operations.processPlaylistOperation(payload);
    const saved = config.flowPlaylistConfig.getStaticPlaylist(String(payload.playlistId));
    const entry = requireFixture(saved?.tracks[0]);
    const { staticPlaylistJobs } = await import("../../backend/services/playlists/playlistJobs.ts");
    assert.equal(staticPlaylistJobs(saved)[0]?.finalPath, wanted);
    assert.equal(entry.libraryTrackId, media.trackId);
    assert.equal(entry.canonicalJobId, undefined);
    assert.equal(entry.albumName, shared ? "Various Hits" : "Own Record");
  });
}

test("an imported track does not link an indexed file that is gone from disk", async () => {
  const library = { artistName: "Gone Band", albumName: "Gone Record", trackName: "Vanished" };
  const libraryFile = await addLibraryFile(library);
  await fs.rm(libraryFile);
  const { jobFor } = await createPlaylist([{ ...library, path: libraryFile }], {
    downloadMissing: false,
  });

  assert.equal(jobFor(library).status, "saved");
});

test("removing a track cancels its download unless something else wants it", async () => {
  const lonely = { artistName: "Band", albumName: "Record", trackName: "Only Here" };
  const shared = { artistName: "Band", albumName: "Record", trackName: "Also Elsewhere" };
  const requested = { artistName: "Band", albumName: "Record", trackName: "Asked For" };
  const { playlist, jobFor } = await createPlaylist([lonely, shared, requested]);
  const jobs = [lonely, shared, requested].map((track) => jobFor(track).id);
  await createPlaylist([shared], { name: "Other" });
  keepInLibrary(requested);

  for (const jobId of jobs) {
    await operations.processPlaylistOperation({
      kind: "static-playlist-delete-track",
      playlistId: playlist.id,
      jobId,
    });
  }

  assert.equal(downloadTracker.getJob(jobs[0]), null);
  assert.equal(downloadTracker.getJob(jobs[1])?.status, "pending");
  assert.equal(downloadTracker.getJob(jobs[2])?.status, "pending");
  assert.deepEqual(
    requireFixture(config.flowPlaylistConfig.getStaticPlaylist(playlist.id)).tracks,
    [],
  );
});

test("releasing one copy of a doubled track keeps the download the other copy uses", async () => {
  const track = { artistName: "Band", albumName: "Record", trackName: "Twice" };
  const jobId = requireFixture(
    downloadTracker.addJob(track, "library", { startedByPlaylist: "doubled" }),
  );
  config.flowPlaylistConfig.createStaticPlaylist({
    id: "doubled",
    name: "Doubled",
    tracks: [{ ...track, canonicalJobId: jobId, membershipId: "kept" }],
  });

  await releaseLibraryJobs("doubled", [jobId]);

  assert.equal(downloadTracker.getJob(jobId)?.status, "pending");
});

for (const legacy of [false, true]) {
  test(`blocking a video performer hides the entry without deleting its file ${legacy ? "before video IDs were stored" : "on sync"}`, async () => {
    const owner = requireFixture(
      userOps.createUser("listener", "hash", "user", { accessPlaylists: true, addAlbum: true }),
    );
    const video = {
      artistName: "Radio Garden",
      trackName: "Mira Dawn - Night Sky",
      albumName: null,
      sourceVideoId: "video000001",
      sourceIsVideo: true,
      durationMs: 200_000,
    };
    const removed = {
      artistName: "Other Band",
      trackName: "Leaving",
      albumName: "Sea",
      sourceVideoId: "video000002",
      sourceIsVideo: true,
    };
    const original = legacy ? { ...video, sourceVideoId: undefined } : video;
    const { playlist, jobFor } = await createPlaylist([original, removed], {
      ownerUserId: owner.id,
      importSource: {
        ...synced,
        provider: "youtube-music-playlist",
        externalId: "PLabcdefghij_456",
      },
    });
    const job = jobFor(video);
    downloadTracker.setDownloading(job.id);
    const file = await writeAudio({
      artistName: "Mira Dawn",
      trackName: "Night Sky",
      albumName: "Moon",
    });
    downloadTracker.setDone(job.id, file, "Moon");
    const gone = await finishDownload(jobFor(removed));
    db.prepare("UPDATE library_media_files SET duration_ms = ? WHERE path = ?").run(200_000, file);
    addDiscoveryFeedback(owner.id, { action: "block_artist", artistName: "Mira Dawn" });
    await operations.processPlaylistOperation({
      kind: "static-playlist-update",
      playlistId: playlist.id,
      tracks: [video],
      hasTracksUpdate: true,
      mergeImportSource: true,
    });
    assert.equal(config.flowPlaylistConfig.getStaticPlaylist(playlist.id)?.tracks.length, 0);
    await assert.rejects(fs.access(gone), { code: "ENOENT" });
    await assertStillInLibrary(file);
    assert.equal(downloadTracker.getJob(job.id)?.status, "done");
  });
}

test("a synced playlist that drops a track deletes the file it downloaded only when removed tracks are not kept", async () => {
  const track = { artistName: "Sync Band", albumName: "Rotation", trackName: "Rotated Out" };
  const dropping = await createPlaylist([track], { importSource: synced });
  const droppedFile = await finishDownload(dropping.jobFor(track));
  const droppedJobId = dropping.jobFor(track).id;
  const droppedLyrics = droppedFile.replace(/\.[^.]+$/, ".lrc");
  await fs.writeFile(droppedLyrics, "[00:00.00]la");

  await dropAllUpstream(dropping.playlist.id);

  assert.equal(downloadTracker.getJob(droppedJobId), null);
  await assert.rejects(fs.access(droppedFile), { code: "ENOENT" });
  await assert.rejects(fs.access(droppedLyrics), { code: "ENOENT" });

  const keeping = { artistName: "Sync Band", albumName: "Rotation", trackName: "Kept" };
  const kept = await createPlaylist([keeping], {
    name: "Keeps removed tracks",
    importSource: { ...synced, externalId: "kept", keepRemovedTracks: true },
  });
  const keptFile = await finishDownload(kept.jobFor(keeping));
  await dropAllUpstream(kept.playlist.id);
  await assertStillInLibrary(keptFile);
});

test("a synced playlist that drops a track keeps a file it reused, a favorite, or a past favorite", async () => {
  const reused = { artistName: "Reuse Band", albumName: "Synced Record", trackName: "Dropped" };
  const starred = { artistName: "Star Band", albumName: "Synced Record", trackName: "Loved" };
  const unstarred = {
    artistName: "Star Band",
    albumName: "Synced Record",
    trackName: "Once Loved",
  };
  const libraryFile = await addLibraryFile(reused);
  const { playlist, jobFor } = await createPlaylist([reused, starred, unstarred], {
    importSource: synced,
  });
  const starredFile = await finishDownload(jobFor(starred));
  const unstarredFile = await finishDownload(jobFor(unstarred));
  const { id: userId } = requireFixture(
    db
      .prepare<[], { id: number }>(
        "INSERT INTO users (username, password_hash) VALUES ('fan', 'hash') RETURNING id",
      )
      .get(),
  );
  const user = testUser(userId);
  const songId = (file: string) =>
    subsonic.idFor(
      "song",
      requireFixture(
        db
          .prepare<[string], { identity_key: string }>(
            `SELECT track.identity_key FROM library_media_files AS media
             JOIN library_tracks AS track ON track.id = media.track_id WHERE media.path = ?`,
          )
          .get(file),
      ).identity_key,
    );
  assert.equal(await subsonic.starMany(user, [songId(starredFile), songId(unstarredFile)]), true);
  subsonic.unstarMany(user, [songId(unstarredFile)]);

  await dropAllUpstream(playlist.id);

  await assertStillInLibrary(libraryFile);
  await assertStillInLibrary(starredFile);
  await assertStillInLibrary(unstarredFile);
});

const recordingTags = { MUSICBRAINZ_TRACKID: "aaaaaaaa-1111-4111-8111-333333333333" };

for (const { name, tags, otherTags, deletes = "album", keepFiles = false, away = false } of [
  { name: "an album without IDs" },
  {
    name: "an album with IDs",
    tags: {
      MUSICBRAINZ_RELEASEGROUPID: "aaaaaaaa-1111-4111-8111-111111111111",
      MUSICBRAINZ_ALBUMID: "aaaaaaaa-1111-4111-8111-222222222222",
    },
  },
  { name: "an album with a shared recording", tags: recordingTags, otherTags: recordingTags },
  { name: "a track", deletes: "track" },
  { name: "an album but not its files", keepFiles: true },
  { name: "an album while the other copy's drive was away", away: true },
]) {
  test(`deleting ${name} keeps a playlist's file for the same song on another album`, async () => {
    const song = { artistName: "Kate Bush", trackName: "Cloudbusting" };
    const other = { ...song, albumName: "Best Of" };
    const otherFile = await addLibraryFile({ ...other, tags: otherTags });
    const { jobFor } = await createPlaylist([other]);
    assert.equal(jobFor(song).finalPath, otherFile);
    const ownFile = await addLibraryFile({ ...song, albumName: "Hounds of Love", tags });
    const ownJobId = requireFixture(
      downloadTracker.addJob(
        { artistName: "Kate and Friends", trackName: "Cloudbusting (Album Version)" },
        "library",
      ),
    );
    downloadTracker.setDone(ownJobId, ownFile);
    const upgradeId = requireFixture(
      downloadTracker.addUpgradeJob(downloadTracker.getJob(ownJobId)),
    );
    const renamedJobId = requireFixture(downloadTracker.addJob(song, "library"));
    downloadTracker.setDone(renamedJobId, path.join(path.dirname(ownFile), "Renamed away.flac"));
    const { album_id: albumId, track_id: trackId } = requireFixture(
      db
        .prepare<[string], { album_id: number; track_id: number }>(
          "SELECT album_id, track_id FROM library_media_files WHERE path = ?",
        )
        .get(ownFile),
    );

    if (away)
      db.prepare("UPDATE library_media_files SET available = 0 WHERE path = ?").run(otherFile);

    const deleted =
      deletes === "track"
        ? await libraryManager.deleteTrack(String(trackId))
        : await libraryManager.deleteAlbum(albumId, !keepFiles);

    assert.ok("success" in deleted && deleted.success);
    assert.equal(
      getLibrary({ availableOnly: true }).tracks.some((track) =>
        track.files.some((media) => media.path === otherFile),
      ),
      !away,
      "the delete must not change whether the other album's file is available",
    );
    await assertStillInLibrary(otherFile);
    assert.equal(jobFor(song).finalPath, otherFile);
    if (keepFiles) await fs.access(ownFile);
    else await assert.rejects(fs.access(ownFile), { code: "ENOENT" });
    assert.equal(downloadTracker.getJob(ownJobId), null);
    assert.equal(downloadTracker.getJob(upgradeId), null);
    assert.equal(downloadTracker.getJob(renamedJobId), null);
  });
}

test("linkTracksToLibrary matches Unicode library job names and deduplicates repeated tracks in one batch", async () => {
  const existingId = requireFixture(
    downloadTracker.addJob({ artistName: "Air", trackName: "Été" }, "library"),
  );
  const linked = await linkTracksToLibrary(
    [
      normalizePlaylistTrack({ artistName: "Air", trackName: "été" })!,
      normalizePlaylistTrack({ artistName: "Air", trackName: "La Femme d'Argent" })!,
      normalizePlaylistTrack({ artistName: "Air", trackName: "La Femme d'Argent" })!,
    ],
    { startedByPlaylist: "unicode-batch", download: false },
  );
  assert.equal(linked.tracks[0]!.canonicalJobId, existingId);
  assert.ok(linked.tracks[1]!.canonicalJobId);
  assert.equal(linked.tracks[2]!.canonicalJobId, linked.tracks[1]!.canonicalJobId);
  assert.equal(linked.createdJobIds.length, 1);
});

test("guest imports require access and only queue the user's saved track metadata once", async () => {
  const { playlistOperationQueue: queue } = await import("../../backend/services/jobs/queues.ts");
  const { getCatalogFavorites } = await import("../../backend/services/catalogFavorites.ts");
  const { staticPlaylistJobs } = await import("../../backend/services/playlists/playlistJobs.ts");
  const { id } = requireFixture(
    userOps.createUser("new-listener", "hash", "user", { accessPlaylists: true }),
  );
  const listener = testUser(id, { permissions: { accessPlaylists: true } });
  const artist = { kind: "artist", name: "New Band", id: randomUUID() };
  const track = { artistName: artist.name, trackName: "New Song", artistMbid: artist.id };
  const playlist = {
    id: randomUUID(),
    name: "Guest playlist",
    ownerUserId: 42,
    downloadMissing: true,
    tracks: [
      { ...track, path: "/private/song.flac", canonicalJobId: "another-job", libraryTrackId: 42 },
    ],
  };
  const post = (user: typeof listener | undefined) =>
    signedInAs(user)
      .route("/", api)
      .request("/discover/guest-collection", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ favorites: [artist], playlists: [playlist] }),
      });
  assert.equal((await post(undefined)).status, 401);
  assert.equal((await post(testUser(id))).status, 403);
  assert.deepEqual(getCatalogFavorites(id).favorites, []);
  assert.equal(queue.list().length, 0);
  assert.equal((await post(listener)).status, 200);
  assert.equal((await post(listener)).status, 200);
  assert.deepEqual(getCatalogFavorites(id).favorites, [artist]);
  const jobs = queue.list();
  assert.equal(jobs.length, 1);
  const payload = v.parse(operations.playlistOperationSchema, jobs[0]?.payload);
  assert.equal(payload.kind, "static-playlist-create");
  assert.equal(payload.ownerUserId, id);
  assert.equal(payload.downloadMissing, false);
  assert.deepEqual(payload.tracks, [track]);
  await operations.processPlaylistOperation(payload);
  const saved = requireFixture(
    config.flowPlaylistConfig.getStaticPlaylist(String(payload.playlistId)),
  );
  assert.equal(saved.ownerUserId, id);
  assert.equal(staticPlaylistJobs(saved)[0]?.status, "saved");
});

test("an imported YouTube song uses the copy already in the Library", async () => {
  const file = await addLibraryFile(cloudbusting);
  const imported = { ...cloudbusting, sourceVideoId: "aaaaaaaaaaa" };
  const { jobFor } = await createPlaylist([imported]);
  assert.equal(jobFor(imported).status, "done");
  assert.equal(jobFor(imported).finalPath, file);
});

test("a YouTube video can match a Library recording without changing its source credit", async () => {
  const song = { artistName: "Nora Vale", trackName: "Skyline (Elm Remix)", albumName: "City" };
  const file = await addLibraryFile(song);
  db.prepare("UPDATE library_media_files SET duration_ms = ? WHERE path = ?").run(200_500, file);
  const video = {
    artistName: "Radio Garden",
    trackName: "Nora Vale - Skyline (Elm Remix)",
    sourceVideoId: "video000001",
    sourceIsVideo: true,
    albumName: null,
    durationMs: 200_000,
  };
  const { playlist, jobFor } = await createPlaylist([video], {
    importSource: { ...synced, provider: "youtube-music-playlist", externalId: "PLabcdefghij_123" },
  });
  assert.equal(jobFor(video).finalPath, file);
  const saved = requireFixture(playlist.tracks[0]);
  assert.equal(saved.artistName, video.artistName);
  assert.equal(saved.trackName, video.trackName);
  assert.equal(saved.sourceVideoId, video.sourceVideoId);
  assert.equal(saved.durationMs, video.durationMs);
  await operations.processPlaylistOperation({
    kind: "static-playlist-update",
    playlistId: playlist.id,
    tracks: [video],
    hasTracksUpdate: true,
    mergeImportSource: true,
  });
  assert.equal(jobFor(video).finalPath, file);
  const owner = requireFixture(
    userOps.createUser("listener", "hash", "user", { accessPlaylists: true, addAlbum: true }),
  );
  addDiscoveryFeedback(owner.id, { action: "block_artist", artistName: song.artistName });
  const blocked = await createPlaylist([video], {
    ownerUserId: owner.id,
    importSource: { ...synced, provider: "youtube-music-playlist", externalId: "PLabcdefghij_456" },
  });
  assert.equal(blocked.playlist.tracks.length, 0);
  await operations.processPlaylistOperation({
    kind: "static-playlist-update",
    playlistId: blocked.playlist.id,
    tracks: [video],
    hasTracksUpdate: true,
    mergeImportSource: true,
  });
  assert.equal(config.flowPlaylistConfig.getStaticPlaylist(blocked.playlist.id)?.tracks.length, 0);
  assert.equal(downloadTracker.getPlaylistSummaries("library").length, 0);
});

async function videoWithTwoCuts(withRecordingId: boolean) {
  const song = {
    artistName: "Artist One",
    trackName: "Moonlight",
    albumName: "Moon",
    tags: withRecordingId ? recordingTag(studioId) : {},
  };
  const file = await writeAudio(song);
  const longer = path.join(path.dirname(file), "001.flac");
  await fs.copyFile(file, longer);
  await scan();
  const duration = db.prepare("UPDATE library_media_files SET duration_ms = ? WHERE path = ?");
  duration.run(200_000, file);
  duration.run(350_000, longer);
  const video = {
    artistName: "Radio Garden",
    trackName: "Artist One - Moonlight",
    albumName: null,
    sourceVideoId: "video000001",
    sourceIsVideo: true,
    durationMs: 200_000,
  };
  const owner = requireFixture(
    userOps.createUser("owner", "hash", "user", { accessPlaylists: true }),
  );
  const user = testUser(owner.id, { permissions: { accessPlaylists: true } });
  const { playlist, jobFor } = await createPlaylist([video], { ownerUserId: owner.id });
  return { playlist, jobFor, video, file, user, owner };
}

test("copying and starring a matched video without a recording ID keeps the Library file", async () => {
  const { playlist, user, file } = await videoWithTwoCuts(false);
  const item = requireFixture(
    subsonic.getSubsonicPlaylist(subsonic.idFor("shared", playlist.id), user)?.entry[0],
  );
  const copy = requireFixture(
    await subsonic.createSubsonicPlaylist(user, { name: "Copy", songIds: [item.id] }),
  );
  assert.equal(await subsonic.star(user, item.id), true);
  assert.equal(downloadTracker.getPlaylistSummaries("library").length, 0);
  const { staticPlaylistJobs } = await import("../../backend/services/playlists/playlistJobs.ts");
  assert.notEqual(copy.tracks[0]?.membershipId, playlist.tracks[0]?.membershipId);
  assert.equal(staticPlaylistJobs(copy)[0]?.finalPath, file);
  config.flowPlaylistConfig.deleteStaticPlaylist(playlist.id);
  assert.equal(subsonic.getStarred(user).song.length, 1);
});

test("a video uses the matching cut when the same album track has two files", async () => {
  const { playlist, jobFor, video, file, user, owner } = await videoWithTwoCuts(true);
  const {
    resolveDirectLibraryPlaylistTrack,
    staticPlaylistTrackSummaries,
    staticPlaylistStatusCounts,
    staticPlaylistJobs,
  } = await import("../../backend/services/playlists/playlistJobs.ts");
  const { collectPlaylistFileTracks } =
    await import("../../backend/services/playlists/playlistFileTracks.ts");
  const saved = requireFixture(config.flowPlaylistConfig.getStaticPlaylist(playlist.id, true));
  const track = requireFixture(saved.tracks[0]);
  const { pickPinnedLibraryPath, pinnedLibraryPaths } =
    await import("../../backend/services/playlists/libraryTrackPin.ts");
  assert.equal(jobFor(video).finalPath, file);
  assert.equal(staticPlaylistTrackSummaries([saved]).get(playlist.id)?.[0]?.durationMs, 200_000);
  assert.equal(resolveDirectLibraryPlaylistTrack(track.membershipId)?.finalPath, file);
  assert.equal((await collectPlaylistFileTracks(playlist.id))[0]?.path, file);
  assert.equal(pickPinnedLibraryPath(pinnedLibraryPaths(saved.tracks), track), file);

  const { resolveQueueTracks } = await import("../../backend/services/queueResolution.ts");
  const refs = [{ jobId: track.membershipId, songId: "song:recording:" + studioId }];
  const restored = requireFixture(resolveQueueTracks(user, refs)[0]);
  assert.equal(restored.durationMs, 200_000);
  assert.equal(restored.streamPath, "/playlists/stream/" + track.membershipId);
  const { savePlayerQueue, getPlayerQueue } =
    await import("../../backend/services/playQueueService.ts");
  const { entryForStreamPath } = await import("../../backend/services/queueEntry.ts");
  const queue = {
    entries: [entryForStreamPath(restored.streamPath)],
    current: 0,
    positionMs: 42,
    device: "web",
  };
  assert.equal(savePlayerQueue(testUser(owner.id + 1), queue), null);
  assert.ok(savePlayerQueue(user, queue));
  assert.equal(getPlayerQueue(user)?.entries[0]?.job?.finalPath, file);
  const response = await signedInAs(user)
    .route("/", api)
    .request("/playlists/jobs/" + playlist.id);
  assert.equal(response.status, 200);
  assert.partialDeepStrictEqual(await response.json(), [
    {
      id: track.membershipId,
      usePlaylistStream: true,
      libraryTrackId: track.libraryTrackId,
      libraryAlbumId: track.libraryAlbumId,
    },
  ]);
  const item = requireFixture(
    subsonic.getSubsonicPlaylist(subsonic.idFor("shared", playlist.id), user)?.entry[0],
  );
  assert.equal(subsonic.resolveStreamPath(item.id, user), file);
  assert.equal(item.duration, 200);
  assert.equal(subsonic.resolveStreamPath(item.id, testUser(owner.id + 1)), null);
  db.prepare("UPDATE library_media_files SET available = 0 WHERE path = ?").run(file);
  assert.equal(subsonic.resolveStreamPath(item.id, user), null);
  assert.deepEqual(resolveQueueTracks(user, refs), [null]);
  assert.equal(resolveDirectLibraryPlaylistTrack(track.membershipId), null);
  assert.deepEqual(await collectPlaylistFileTracks(playlist.id), []);
  assert.deepEqual(staticPlaylistJobs(saved), []);
  assert.equal(staticPlaylistStatusCounts([saved]).get(saved.id)?.done ?? 0, 0);
});

test("video titles alone cannot displace a song credit or identify another recording", async () => {
  const file = await addLibraryFile({
    artistName: "Nora Vale",
    trackName: "Skyline",
    albumName: "City",
  });
  const cover = await addLibraryFile({
    artistName: "Ada",
    trackName: "Skyline",
    albumName: "Covers",
  });
  db.prepare("UPDATE library_media_files SET duration_ms = ? WHERE path IN (?, ?)").run(
    200_000,
    file,
    cover,
  );
  const video = {
    artistName: "Radio Garden",
    trackName: "Nora Vale - Skyline",
    sourceIsVideo: true,
    albumName: null,
    durationMs: 200_000,
  };
  const rows = [
    { sourceIsVideo: false },
    { artistName: "Ada - Topic" },
    { artistName: "Ada" },
    { trackName: "Nora Vale - Skyline (Elm Remix)" },
    { trackName: "Nora Vale - Skyline (Cover)" },
    { trackName: "Nora Vale - Other song" },
    { durationMs: null },
    { durationMs: 220_000 },
  ].map((change, i) => ({ ...video, ...change, sourceVideoId: `video00000${i}` }));
  const { playlist } = await createPlaylist(rows, { downloadMissing: false });
  assert.equal(playlist.tracks.length, rows.length);
  for (const track of playlist.tracks) assert.ok(track.canonicalJobId, track.sourceVideoId);
});

test("an imported YouTube song shares the download another playlist already asked for", async () => {
  const plain = await createPlaylist([cloudbusting], { name: "Plain" });
  const { playlist } = await createPlaylist(
    ["aaaaaaaaaaa", "bbbbbbbbbbb"].map((sourceVideoId) => ({ ...cloudbusting, sourceVideoId })),
    { name: "YouTube" },
  );
  const [first, second] = playlist.tracks.map((track) =>
    downloadTracker.getJob(track.canonicalJobId),
  );
  assert.equal(first?.id, plain.jobFor(cloudbusting).id);
  assert.equal(first?.sourceVideoId, "aaaaaaaaaaa");
  assert.notEqual(second?.id, first?.id);
  assert.equal(second?.sourceVideoId, "bbbbbbbbbbb");
});
