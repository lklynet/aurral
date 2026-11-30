import { requireFixture } from "./fixtures.ts";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DownloadJob } from "../../backend/services/downloadJobs/downloadTracker.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import { testUser } from "../helpers/userFixtures.ts";
import { VARIOUS_ARTISTS_MBID } from "../../lib/artistCredit.ts";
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
    requireFixture(process.env.WEEKLY_FLOW_FOLDER),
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

const scan = () => scanMusicRoot({ rootPath: process.env.WEEKLY_FLOW_FOLDER, source: "aurral" });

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
  tracks: (Track | (Omit<Track, "albumName"> & { path: string }))[],
  extra: {
    name?: string;
    playlistId?: string;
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
  const jobFor = (track: { trackName: string }) =>
    requireFixture(
      downloadTracker.getJob(
        requireFixture(config.flowPlaylistConfig.getStaticPlaylist(playlist.id)).tracks.find(
          (entry) => entry.trackName === track.trackName,
        )?.canonicalJobId,
      ),
    );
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
    { startedByPlaylist: "retried-import" },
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

test("a playlist save that dies while queueing its downloads keeps neither the save nor new jobs", async () => {
  const failNextQueue = () =>
    vi.spyOn(downloadTracker, "setPending").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
  const track = (trackName: string) => ({ artistName: "Band", albumName: "Record", trackName });

  const setPending = downloadTracker.setPending.bind(downloadTracker);
  vi.spyOn(downloadTracker, "setPending")
    .mockImplementationOnce(setPending)
    .mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
  await assert.rejects(
    createPlaylist([track("One"), track("Two")], { playlistId: "half-queued" }),
    /locked/,
  );
  assert.equal(config.flowPlaylistConfig.getStaticPlaylist("half-queued"), null);
  assert.deepEqual(downloadTracker.getAll(), []);

  const { playlist } = await createPlaylist([track("One")]);
  failNextQueue();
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

  const [newestLibraryJob] = ["library", "flow"].map((playlistType) => {
    const id = downloadTracker.addJob(
      { artistName: "N.E.R.D", trackName: "Thrasher" },
      playlistType,
    );
    downloadTracker.setDone(id!, libraryFile, "Fly or Die");
    return id;
  });
  const again = await createPlaylist([
    { artistName: "N.E.R.D.", trackName: "Thrasher", path: libraryFile },
  ]);
  assert.equal(again.jobFor({ trackName: "Thrasher" }).id, newestLibraryJob);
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
    assert.equal(downloadTracker.getJob(entry.canonicalJobId)?.finalPath, wanted);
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
