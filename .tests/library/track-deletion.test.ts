import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";
import fsp from "node:fs/promises";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { db } from "../../backend/config/db-sqlite.ts";
import { libraryManager } from "../../backend/services/libraryManager.ts";
import { downloadTracker } from "../../backend/services/downloadJobs/downloadTracker.ts";
import {
  linkLibraryAlbumTrack,
  upsertLibraryAlbum,
  upsertLibraryArtist,
  upsertLibraryMediaFile,
  upsertLibraryTrack,
} from "../../backend/services/libraryMediaStore.ts";
import { dbOps, userOps } from "../../backend/db/helpers/index.ts";
import tracks from "../../backend/routes/library/handlers/tracks.ts";
import {
  clearTrackMonitoringExclusion,
  isAlbumMonitoringExcluded,
} from "../../backend/services/monitoringStore.ts";
import {
  getLibraryManagementEntry,
  setLibraryManagement,
} from "../../backend/services/libraryManagementStore.ts";
import { flowPlaylistConfig } from "../../backend/services/playlists/flowPlaylistConfig.ts";
import { playlistManager } from "../../backend/services/playlists/playlistManager.ts";
import {
  getPlaylistStatusSnapshot,
  getPlaylistsContainingTrack,
} from "../../backend/services/playlists/playlistStatusSnapshot.ts";
import {
  clearDownloadProviderWork,
  isDownloadJobCancelled,
  listDownloadProviderWork,
  registerDownloadProviderWork,
  withPipelineCommitLock,
} from "../../backend/services/downloadJobs/downloadCancellation.ts";
import { createMockHttpServer } from "../helpers/backendTestHarness.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import { resolveDownloadRoot } from "../../backend/services/downloadPaths.ts";
import { processPipelineJob } from "../../backend/services/downloadPipelineWorker.ts";
import { downloadPipelineQueue } from "../../backend/services/jobs/queues.ts";
import type { PipelinePayload } from "../../backend/services/downloadPipeline.ts";

const deferred = () => Promise.withResolvers<void>();

// Runs one pipeline step the way the worker claims it, so its queue row is
// running while the step is gated.
async function runningStep(jobId: string, playlistGeneration: number) {
  const started = deferred();
  const release = deferred();
  const queuedId = downloadPipelineQueue.enqueue({
    jobId,
    playlistId: "library",
    playlistGeneration,
    phase: "search",
  });
  const claimed = downloadPipelineQueue.claim();
  assert.ok(claimed, "Expected the queued pipeline step to be claimed");
  assert.equal(claimed.id, queuedId);
  const processing = processPipelineJob(claimed.payload as PipelinePayload, {
    async processPipelinePayload() {
      started.resolve();
      await release.promise;
      return null;
    },
    async continuePipeline() {},
  });
  await started.promise;
  return { release, processing, claimed };
}

async function downloadsDir() {
  const root = resolveDownloadRoot();
  await mkdir(root, { recursive: true });
  return root;
}

async function createTrackedFileFixture(options: {
  prefix: string;
  files: [string, ...string[]];
  albumTitle?: string;
  trackArtistName?: string;
  includeMbid?: boolean;
  syncSearch?: boolean;
  content?: string;
}) {
  const root = await mkdtemp(
    path.join(await downloadsDir(), `aurral-track-delete-${options.prefix}-`),
  );
  const albumTitle = options.albumTitle ?? "Album";
  const identity = `track-delete-${options.prefix}-${process.pid}-${Date.now()}`;
  const mbid = `${identity}-mbid`;
  const [firstFile, ...restFiles] = options.files;
  const filePath = path.join(root, "Artist", albumTitle, firstFile);
  const filePaths = [
    filePath,
    ...restFiles.map((file) => path.join(root, "Artist", albumTitle, file)),
  ];
  await mkdir(path.dirname(filePath), { recursive: true });
  for (const currentPath of filePaths) {
    await writeFile(currentPath, options.content ?? "fixture");
  }
  const syncOpt = options.syncSearch === false ? { syncSearch: false } : {};
  const artist = upsertLibraryArtist({
    identityKey: `${identity}:artist`,
    name: "Artist",
    ...syncOpt,
  });
  const album = upsertLibraryAlbum({
    identityKey: `${identity}:album`,
    artistId: artist.id,
    title: albumTitle,
    ...syncOpt,
  });
  const track = upsertLibraryTrack({
    identityKey: `${identity}:track`,
    ...(options.includeMbid !== false && { mbid }),
    title: "Track",
    artistName: options.trackArtistName ?? "Artist",
    ...syncOpt,
  });
  linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, ...syncOpt });
  for (const currentPath of filePaths) {
    upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "aurral",
      path: currentPath,
      available: true,
    });
  }
  const cleanup = async (jobIds: (string | null | undefined)[] = []) => {
    db.prepare(
      "DELETE FROM library_search_documents WHERE (entity_kind, entity_id) IN ((?, ?), (?, ?), (?, ?))",
    ).run("artist", artist.id, "album", album.id, "track", track.id);
    for (const currentPath of filePaths) {
      db.prepare("DELETE FROM library_media_files WHERE source = ? AND path = ?").run(
        "aurral",
        currentPath,
      );
    }
    db.prepare("DELETE FROM library_album_tracks WHERE album_id = ? AND track_id = ?").run(
      album.id,
      track.id,
    );
    db.prepare("DELETE FROM library_tracks WHERE id = ?").run(track.id);
    db.prepare("DELETE FROM library_albums WHERE id = ?").run(album.id);
    db.prepare("DELETE FROM library_artists WHERE id = ?").run(artist.id);
    for (const id of jobIds) {
      if (id) downloadTracker.removeJob(id);
    }
    await rm(root, { recursive: true, force: true });
  };
  return { root, identity, mbid, filePath, filePaths, artist, album, track, cleanup };
}

test("track usage shows only aggregate playlist and favorite counts to people who can delete", async () => {
  const { track, cleanup } = await createTrackedFileFixture({
    prefix: "usage",
    files: ["01 Track.flac"],
  });
  const viewer = userOps.createUser("usage-viewer", "hash", "user", { deleteTrack: true });
  const other = userOps.createUser("usage-other", "hash");
  assert.ok(viewer && other);
  const url = `/library/tracks/${track.id}/usage`;
  const request = (user: typeof viewer) => signedInAs(user).route("/", tracks).request(url);
  const entry = { artistName: "Artist", trackName: "Track", libraryTrackId: track.id };
  const playlists = [viewer, other, other].map((user, index) =>
    flowPlaylistConfig.createStaticPlaylist({
      name: `${user.username} ${index}`,
      ownerUserId: user.id,
      tracks: [entry],
    }),
  );
  try {
    assert.equal((await request(other)).status, 403);
    const star = db.prepare(
      "INSERT INTO subsonic_stars (user_id, entity_kind, entity_key, created_at) VALUES (?, 'song', ?, 1)",
    );
    star.run(other.id, track.identity_key);
    const usage = await request(viewer);
    assert.deepEqual(await usage.json(), {
      playlists: 3,
      otherPlaylists: 2,
      otherFavorites: 1,
      favoritedByMe: false,
    });
    star.run(viewer.id, track.identity_key);
    const response = await request({ ...other, permissions: { deleteAlbum: true } });
    assert.deepEqual(await response.json(), {
      playlists: 3,
      otherPlaylists: 1,
      otherFavorites: 1,
      favoritedByMe: true,
    });
  } finally {
    for (const playlist of playlists) flowPlaylistConfig.deleteStaticPlaylist(playlist.id);
    userOps.deleteUser(viewer.id);
    userOps.deleteUser(other.id);
    await cleanup();
  }
});

test("deletes Aurral-owned track files", async () => {
  const { identity, filePath, artist, album, track, cleanup } = await createTrackedFileFixture({
    prefix: "owned",
    files: ["01 Track.flac"],
    trackArtistName: "Artist feat. Guest",
  });
  const libraryJobId = downloadTracker.addJob(
    { artistName: "Artist", trackName: "Track" },
    "library",
  );
  assert.ok(libraryJobId != null);
  downloadTracker.setDone(libraryJobId, filePath, "Album");
  const upgradeJobId = downloadTracker.addUpgradeJob(downloadTracker.getJob(libraryJobId));
  const flowJobId = downloadTracker.addJob({ artistName: "Artist", trackName: "Track" }, "flow");
  const differentTrackJobId = downloadTracker.addJob(
    { artistName: "Artist", trackName: "Track", trackMbid: `${identity}-different-mbid` },
    "library",
  );

  try {
    assert.deepEqual(await libraryManager.deleteTrack(String(track.id)), { success: true });
    await assert.rejects(() => access(filePath));
    assert.equal(
      db
        .prepare<unknown[], { "1": unknown }>(
          "SELECT 1 FROM library_media_files WHERE source = ? AND path = ?",
        )
        .get("aurral", filePath),
      undefined,
    );
    for (const [table, id] of [
      ["library_tracks", track.id],
      ["library_albums", album.id],
      ["library_artists", artist.id],
    ] as const) {
      assert.equal(
        db.prepare<unknown[], { "1": unknown }>(`SELECT 1 FROM ${table} WHERE id = ?`).get(id),
        undefined,
      );
    }
    for (const [entityKind, entityId] of [
      ["artist", artist.id],
      ["album", album.id],
      ["track", track.id],
    ]) {
      assert.equal(
        db
          .prepare<unknown[], { "1": unknown }>(
            "SELECT 1 FROM library_search_documents WHERE entity_kind = ? AND entity_id = ?",
          )
          .get(entityKind, entityId),
        undefined,
      );
    }
    assert.equal(downloadTracker.getJob(libraryJobId), null);
    assert.equal(downloadTracker.getJob(upgradeJobId), null);
    assert.notEqual(downloadTracker.getJob(differentTrackJobId), null);
    assert.notEqual(downloadTracker.getJob(flowJobId), null);
    assert.equal(clearTrackMonitoringExclusion({ artistName: "Artist", title: "Track" }), true);
  } finally {
    await cleanup([libraryJobId, upgradeJobId, differentTrackJobId]);
  }
});

test("deleting a library track removes it from playlists that referenced its download", async () => {
  const { identity, mbid, filePath, track, cleanup } = await createTrackedFileFixture({
    prefix: "playlist",
    albumTitle: "Single",
    files: ["01 Track.flac"],
    content: "single audio",
  });
  const deletedJobId = downloadTracker.addJob(
    {
      artistName: "Artist",
      trackName: "Track",
      albumName: "Single",
      trackMbid: mbid,
    },
    "library",
  );
  assert.ok(deletedJobId != null);
  downloadTracker.setDone(deletedJobId, filePath, "Single");
  const keptJobId = downloadTracker.addJob(
    { artistName: "Artist", trackName: "Other Track" },
    "library",
  );
  assert.ok(keptJobId != null);
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: `${identity} playlist`,
    tracks: [
      {
        artistName: "Artist",
        trackName: "Track",
        albumName: "Single",
        canonicalJobId: deletedJobId,
      },
      { artistName: "Artist", trackName: "Other Track", canonicalJobId: keptJobId },
      { artistName: "Artist", trackName: "Imported Track" },
    ],
  });
  const keptTracks = playlist.tracks.slice(1);

  const playlistSync = vi
    .spyOn(playlistManager, "requestPlaylistSync")
    .mockImplementation(() => null);

  try {
    assert.deepEqual(await libraryManager.deleteTrack(String(track.id)), { success: true });
    assert.deepEqual(flowPlaylistConfig.getStaticPlaylist(playlist.id)?.tracks, keptTracks);
    const status = getPlaylistStatusSnapshot().staticPlaylists.find(
      (entry) => entry.id === playlist.id,
    );
    assert.ok(status != null);
    assert.equal(status.trackCount, 2);
    assert.deepEqual(
      getPlaylistsContainingTrack(null, { artistName: "Artist", trackName: "Track" }),
      [],
    );
    assert.deepEqual(
      playlistSync.mock.calls.map((call) => call[0]),
      [[playlist.id]],
    );
  } finally {
    flowPlaylistConfig.deleteStaticPlaylist(playlist.id);
    await cleanup([deletedJobId, keptJobId]);
  }
});

test("deleting a library track deletes a file a playlist reused and drops it from that playlist", async () => {
  const { identity, mbid, filePath, track, cleanup } = await createTrackedFileFixture({
    prefix: "shared-file",
    files: ["01 Track.flac"],
    content: "shared audio",
  });
  const libraryJobId = downloadTracker.addJob(
    { artistName: "Artist", trackName: "Track", trackMbid: mbid },
    "library",
  );
  assert.ok(libraryJobId != null);
  const playlistJobId = downloadTracker.addJob(
    { artistName: "Artist", trackName: "Track", trackMbid: mbid },
    "shared-file-survivor",
  );
  assert.ok(playlistJobId != null);
  downloadTracker.setDone(libraryJobId, filePath, "Album");
  downloadTracker.setDone(playlistJobId, filePath, "Album");
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: `${identity} playlist`,
    tracks: [
      { artistName: "Artist", trackName: "Track", canonicalJobId: playlistJobId },
      { artistName: "Artist", trackName: "Imported Track" },
    ],
  });
  const keptTracks = playlist.tracks.slice(1);

  vi.spyOn(playlistManager, "requestPlaylistSync").mockImplementation(() => null);

  try {
    assert.deepEqual(await libraryManager.deleteTrack(String(track.id)), { success: true });
    await assert.rejects(fsp.access(filePath));
    assert.equal(downloadTracker.getJob(libraryJobId), null);
    assert.equal(downloadTracker.getJob(playlistJobId), null);
    assert.deepEqual(flowPlaylistConfig.getStaticPlaylist(playlist.id)?.tracks, keptTracks);
  } finally {
    flowPlaylistConfig.deleteStaticPlaylist(playlist.id);
    await cleanup([libraryJobId, playlistJobId]);
  }
});

test("deletes a library file committed while track removal waits for its lock", async () => {
  const {
    root,
    filePath: originalPath,
    track,
    cleanup,
  } = await createTrackedFileFixture({
    prefix: "commit-race",
    files: ["Original.flac"],
    content: "original audio",
  });
  const committedPath = path.join(root, "Artist", "Album", "Committed.flac");
  const jobId = downloadTracker.addJob({ artistName: "Artist", trackName: "Track" }, "library");
  assert.ok(jobId != null);
  const job = downloadTracker.getJob(jobId);
  assert.ok(job != null);
  const payload = {
    jobId,
    playlistId: "library",
    playlistGeneration: job.playlistGeneration,
  };
  let signalCommitEntered!: () => void;
  let releaseCommit!: () => void;
  const commitEntered = new Promise<void>((resolve) => {
    signalCommitEntered = resolve;
  });
  const commitGate = new Promise<void>((resolve) => {
    releaseCommit = resolve;
  });
  const commit = withPipelineCommitLock(payload, async () => {
    signalCommitEntered();
    await commitGate;
    await writeFile(committedPath, "committed audio");
    downloadTracker.setDone(jobId, committedPath, "Album");
  });
  let deletion;
  try {
    await commitEntered;
    deletion = libraryManager.deleteTrack(String(track.id));
    assert.equal(isDownloadJobCancelled(jobId), true);
    releaseCommit();
    await commit;
    assert.deepEqual(await deletion, { success: true });
    await assert.rejects(() => access(originalPath), { code: "ENOENT" });
    await assert.rejects(() => access(committedPath), { code: "ENOENT" });
    assert.equal(downloadTracker.getJob(jobId), null);
  } finally {
    releaseCommit();
    await Promise.allSettled([commit, deletion].filter(Boolean));
    await cleanup([jobId]);
  }
});

test(
  "deleting a track with finished jobs does not wait for another track's running step",
  { timeout: 5000 },
  async () => {
    const { mbid, filePath, track, cleanup } = await createTrackedFileFixture({
      prefix: "unrelated-step",
      files: ["01 Track.flac"],
    });
    const doneJobId = downloadTracker.addJob(
      { artistName: "Artist", trackName: "Track", trackMbid: mbid },
      "library",
    );
    assert.ok(doneJobId != null);
    downloadTracker.setDone(doneJobId, filePath, "Album");
    const failedJobId = downloadTracker.addJob(
      { artistName: "Artist", trackName: "Track", trackMbid: mbid },
      "library",
    );
    assert.ok(failedJobId != null);
    downloadTracker.setFailed(failedJobId, "no source");
    const otherJobId = downloadTracker.addJob(
      { artistName: "Artist", trackName: "Other Track", trackMbid: `${mbid}-other` },
      "library",
    );
    assert.ok(otherJobId != null);
    const otherJob = downloadTracker.getJob(otherJobId);
    assert.ok(otherJob != null);

    const step = await runningStep(otherJobId, otherJob.playlistGeneration);
    let deletion: ReturnType<typeof libraryManager.deleteTrack> | null = null;
    try {
      deletion = libraryManager.deleteTrack(String(track.id));
      assert.deepEqual(await deletion, { success: true });
      await assert.rejects(() => access(filePath));
      assert.equal(downloadTracker.getJob(doneJobId), null);
      assert.equal(downloadTracker.getJob(failedJobId), null);
      assert.notEqual(downloadTracker.getJob(otherJobId), null);
    } finally {
      step.release.resolve();
      await Promise.allSettled([step.processing, deletion].filter(Boolean));
      step.claimed.ack();
      await cleanup([doneJobId, failedJobId, otherJobId]);
    }
  },
);

test("deleting a track waits for its own job's running step", { timeout: 5000 }, async () => {
  const { mbid, filePath, track, cleanup } = await createTrackedFileFixture({
    prefix: "own-step",
    files: ["01 Track.flac"],
  });
  const jobId = downloadTracker.addJob(
    { artistName: "Artist", trackName: "Track", trackMbid: mbid },
    "library",
  );
  assert.ok(jobId != null);
  const job = downloadTracker.getJob(jobId);
  assert.ok(job != null);

  const step = await runningStep(jobId, job.playlistGeneration);
  let deletion: ReturnType<typeof libraryManager.deleteTrack> | null = null;
  let completed = false;
  try {
    deletion = libraryManager.deleteTrack(String(track.id));
    void deletion.then(() => {
      completed = true;
    });
    await new Promise(setImmediate);
    assert.equal(isDownloadJobCancelled(jobId), true);
    assert.equal(completed, false);
    step.release.resolve();
    await step.processing;
    assert.deepEqual(await deletion, { success: true });
    await assert.rejects(() => access(filePath));
    assert.equal(downloadTracker.getJob(jobId), null);
  } finally {
    step.release.resolve();
    await Promise.allSettled([step.processing, deletion].filter(Boolean));
    step.claimed.ack();
    await cleanup([jobId]);
  }
});

test("records successful Aurral deletions when another file fails", async () => {
  const { filePaths, artist, album, track, cleanup } = await createTrackedFileFixture({
    prefix: "partial",
    files: ["01 Track.flac", "02 Track.flac"],
    includeMbid: false,
    syncSearch: false,
  });
  const [deletedPath, failedPath] = filePaths;
  assert.ok(deletedPath && failedPath);
  const libraryJobId = downloadTracker.addJob(
    { artistName: "Artist", trackName: "Track" },
    "library",
  );

  let failDeletion = true;
  const originalUnlink = fsp.unlink;
  vi.spyOn(fsp, "unlink").mockImplementation(async (filePath) => {
    if (failDeletion && filePath === failedPath) {
      const error = Object.assign(new Error("permission denied"), { code: "EACCES" });

      throw error;
    }
    return originalUnlink(filePath);
  });

  try {
    assert.deepEqual(await libraryManager.deleteTrack(String(track.id)), {
      success: false,
      code: "failed",
      error: "permission denied",
    });
    assert.equal(
      db
        .prepare<unknown[], { available: number }>(
          "SELECT available FROM library_media_files WHERE source = ? AND path = ?",
        )
        .get("aurral", deletedPath)?.available,
      0,
    );
    assert.equal(downloadTracker.getJob(libraryJobId), null);
    assert.equal(
      db
        .prepare<unknown[], { available: number }>(
          "SELECT available FROM library_media_files WHERE source = ? AND path = ?",
        )
        .get("aurral", failedPath)?.available,
      1,
    );
    await assert.rejects(() => access(deletedPath));
    await access(failedPath);
    failDeletion = false;
    assert.deepEqual(await libraryManager.deleteTrack(String(track.id)), { success: true });
    await assert.rejects(() => access(failedPath));
    for (const [table, id] of [
      ["library_tracks", track.id],
      ["library_albums", album.id],
      ["library_artists", artist.id],
    ] as const) {
      assert.equal(
        db.prepare<unknown[], { "1": unknown }>(`SELECT 1 FROM ${table} WHERE id = ?`).get(id),
        undefined,
      );
    }
  } finally {
    await cleanup([libraryJobId]);
  }
});

test("deletes a library track and its job when provider cancellation fails", async () => {
  const originalSettings = dbOps.getSettings();
  const mock = await createMockHttpServer((request, response) => {
    request.resume();
    response.writeHead(503);
    response.end();
  });
  const { identity, filePath, track, cleanup } = await createTrackedFileFixture({
    prefix: "cancel",
    files: ["Track.flac"],
    includeMbid: false,
  });
  const searchId = `search-${identity}`;
  const jobId = downloadTracker.addJob({ artistName: "Artist", trackName: "Track" }, "library");
  assert.ok(jobId != null);
  registerDownloadProviderWork({
    jobId,
    playlistId: "library",
    provider: "slskd-search",
    workId: searchId,
  });
  dbOps.updateSettings({
    ...originalSettings,
    integrations: {
      ...(originalSettings.integrations || {}),
      slskd: { enabled: true, url: mock.url, apiKey: "test-key" },
    },
  });

  try {
    assert.deepEqual(await libraryManager.deleteTrack(String(track.id)), { success: true });
    assert.equal(downloadTracker.getJob(jobId), null);
    assert.equal(listDownloadProviderWork({ jobIds: [jobId] }).length, 1);
    await assert.rejects(() => access(filePath));
  } finally {
    dbOps.updateSettings(originalSettings);
    clearDownloadProviderWork({ provider: "slskd-search", workId: searchId });
    await mock.close();
    await cleanup([jobId]);
  }
});

test("a missing managed path cannot shadow a read-only track or authorize deletion", async () => {
  const { album, track, filePath, cleanup } = await createTrackedFileFixture({
    prefix: "moved",
    files: ["01 Track.flac"],
  });
  const moved = filePath + ".moved.flac";
  try {
    await fsp.rename(filePath, moved);
    upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "aurral",
      path: filePath,
      available: false,
    });
    upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "readonly",
      path: moved,
    });
    const admin = userOps.createUser("moved-admin", "hash", "admin");
    assert.ok(admin);
    const app = signedInAs(admin).route("/", tracks);
    const url = `/library/tracks/${track.id}`;
    assert.deepEqual(await (await app.request(url + "/files")).json(), { paths: [moved] });
    assert.equal((await app.request(url, { method: "DELETE" })).status, 409);
    await access(moved);
  } finally {
    db.prepare("DELETE FROM library_media_files WHERE path = ?").run(moved);
    await cleanup();
  }
});

test("an album with only read-only files is neither removed nor excluded", async () => {
  const { album, filePath, filePaths, cleanup } = await createTrackedFileFixture({
    prefix: "read-only-album",
    files: ["01 Track.flac"],
  });
  const setSource = db.prepare("UPDATE library_media_files SET source = ? WHERE path = ?");
  try {
    setLibraryManagement({ entityKind: "album", entityId: album.id });
    const mbid = crypto.randomUUID();
    db.prepare("UPDATE library_albums SET release_group_mbid = ? WHERE id = ?").run(mbid, album.id);
    setSource.run("readonly", filePath);
    const refused = await libraryManager.deleteAlbum(album.id, true);
    assert.deepEqual("code" in refused && [refused.statusCode, refused.code], [409, "read_only"]);
    await access(filePath);
    assert.ok(getLibraryManagementEntry("album", album.id));
    assert.equal(Boolean(isAlbumMonitoringExcluded(mbid)), false);

    setSource.run("aurral", filePath);
    const removed = await libraryManager.deleteAlbum(album.id, true);
    assert.ok("success" in removed);
    assert.ok(isAlbumMonitoringExcluded(mbid));
    await assert.rejects(access(filePath));
  } finally {
    setSource.run("aurral", filePaths[0]);
    await cleanup();
  }
});
