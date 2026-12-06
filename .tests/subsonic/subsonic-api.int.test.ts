import { requireFixture } from "../playlists/fixtures.ts";
import assert from "node:assert/strict";
import { test, beforeAll, afterAll, vi } from "vite-plus/test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseBuffer } from "music-metadata";
import sharp from "sharp";
import { cp, mkdir, mkdtemp, rm, stat, writeFile, readFile, symlink } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";
import { hc } from "hono/client";
import type auth from "../../backend/routes/auth.ts";
import type library from "../../backend/routes/library/handlers/libraryIndex.ts";
import type playlistJobs from "../../backend/routes/playlists/handlers/jobs.ts";
import type playQueue from "../../backend/routes/playQueue.ts";
import { subsonicPayload, type SubsonicPayload } from "./subsonicPayload.ts";

import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
  startServerProcess,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { dbOps, userOps },
  { hashPassword },
  { scanMusicRoot },
  { flowPlaylistConfig },
  { downloadTracker },
  { downloadWorker },
  { updateStaticPlaylist },
  { resolveArtworkUrl, createSubsonicPlaylist, star },
  { warmImageProxy },
  { playlistManager },
  { removeCustomArtwork, saveCustomArtworkUpload },
  { setPlaylistArtworkState },
] = await setupIsolatedBackend(
  "subsonic-canonical",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/passwordHash.ts"),
  () => import("../../backend/services/libraryFileScanner.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
  () => import("../../backend/services/playlists/playlistOperations.ts"),
  () => import("../../backend/services/subsonicLibraryService.ts"),
  () => import("../../backend/services/imageProxyService.ts"),
  () => import("../../backend/services/playlists/playlistManager.ts"),
  () => import("../../backend/services/customArtworkService.ts"),
  () => import("../../backend/services/playlistArtworkState.ts"),
);

let aurral: {
  child: import("node:child_process").ChildProcessByStdio<
    null,
    import("node:stream").Readable,
    import("node:stream").Readable
  >;
  port: number;
  logs: () => string;
  stop(): Promise<void>;
};
type Playlist = ReturnType<typeof flowPlaylistConfig.createStaticPlaylist>;

let authToken: string;
let heldJobId: string | null;
let disabledFlowId: string;
let fixtureRoot: string;
let fixturePath: string;
let staticPlaylist: Playlist;
let syncedFavoritePlaylist: Playlist;
let syncedFavoriteSourcePath: string;
let syncedFavoriteSourceJobId: string | null;
let libraryFavoritePlaylist: Playlist;
let libraryFavoriteJobId: string | null;
let editablePlaylist: Playlist;
let editableKeptPath: string;
let editableRemovedPath: string;
let doubledPlaylist: Playlist;
let doubledPaths: string[];

type SubsonicParams = Record<string, string | number | boolean | (string | number)[]>;

function subsonicUrl(method: string, params: SubsonicParams = {}) {
  const query = new URLSearchParams({
    u: "alice",
    p: "password123",
    v: "1.16.1",
    c: "canonical-test",
    f: "json",
    ...Object.fromEntries(Object.entries(params).map(([key, value]) => [key, String(value)])),
  });
  for (const [key, value] of Object.entries(params)) {
    if (!Array.isArray(value)) continue;
    query.delete(key);
    for (const entry of value) query.append(key, String(entry));
  }
  return `http://127.0.0.1:${aurral.port}/rest/${method}.view?${query}`;
}

async function request(method: string, params: SubsonicParams = {}, options: RequestInit = {}) {
  const response = await fetch(subsonicUrl(method, params), options);
  const contentType = response.headers.get("content-type") || "";
  return {
    response,
    contentType,
    body: await response.text(),
  };
}

async function apiFetch(pathname: string, options: RequestInit = {}) {
  return fetch(`http://127.0.0.1:${aurral.port}${pathname}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${authToken}`,
      ...(options.body && { "Content-Type": "application/json" }),
      ...Object.fromEntries(new Headers(options.headers)),
    },
  });
}

const apiUrl = () => `http://127.0.0.1:${aurral.port}/api`;
const signedIn = () => ({ headers: { Authorization: `Bearer ${authToken}` } });

async function signIn() {
  const login = await hc<typeof auth>(apiUrl()).auth.login.$post({
    json: { username: "alice", password: "password123" },
  });
  assert.equal(login.status, 200);
  return (await login.json()).token;
}

function responseJson(result: { body: string }) {
  return subsonicPayload(result.body);
}

async function waitFor<T>(check: () => Promise<T> | T, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Timed out waiting for Subsonic mutation");
}

function canonicalTags(title: string, trackNumber: number, recordingMbid: string) {
  return {
    common: {
      albumArtist: "Canonical Artist",
      artist: "Canonical Artist",
      album: "Canonical Album",
      title,
      trackNumber: trackNumber,
      genre: ["Rock"],
      mbAlbumArtistId: ["11111111-1111-4111-8111-111111111111"],
      mbReleaseId: "22222222-2222-4222-8222-222222222222",
      mbReleaseGroupId: "22222222-2222-4222-8222-222222222222",
      mbRecordingId: recordingMbid,
    },
    format: { duration: 10, codec: "FLAC" },
  };
}

beforeAll(async () => {
  resetDatabase(db);
  dbOps.updateSettings({
    security: { localNetworkBypass: { enabled: false } },
    onboardingComplete: true,
  });
  const alice = userOps.createUser("alice", hashPassword("password123"), "admin");
  assert.ok(alice != null);

  fixtureRoot = await mkdtemp(path.join(isolatedState.baseDir, ".media-"));
  fixturePath = path.join(
    fixtureRoot,
    "Canonical Artist",
    "Canonical Album",
    "01 Canonical Song.flac",
  );
  await mkdir(path.dirname(fixturePath), { recursive: true });
  await writeFile(fixturePath, "0123456789");
  const unavailablePath = path.join(
    path.dirname(fixturePath),
    "02 Unavailable Canonical Song.flac",
  );
  await writeFile(unavailablePath, "0123456789");
  const tagsByPath = new Map([
    [fixturePath, canonicalTags("Canonical Song", 1, "33333333-3333-4333-8333-333333333333")],
    [
      unavailablePath,
      canonicalTags("Unavailable Canonical Song", 2, "66666666-6666-4666-8666-666666666666"),
    ],
  ]);
  const scanFixtureRoot = () =>
    scanMusicRoot({
      rootPath: fixtureRoot,
      source: "readonly",
      metadataReader: async (filePath) => {
        const tags = tagsByPath.get(filePath);
        assert.ok(tags);
        return tags;
      },
    });
  dbOps.setJSONSetting("readOnlyFolders", [fixtureRoot]);
  await scanFixtureRoot();
  const flowSongPath = path.join(isolatedState.baseDir, ".flow-media", "Flow Song.flac");
  await mkdir(path.dirname(flowSongPath), { recursive: true });
  await writeFile(flowSongPath, "0123456789");
  await rm(unavailablePath);
  await scanFixtureRoot();

  const flow = flowPlaylistConfig.createFlow({ name: "Canonical Flow", size: 1 });
  flowPlaylistConfig.setEnabled(flow.id, true);
  const jobId = downloadTracker.addJob(
    {
      artistName: "Flow Artist",
      albumName: "Flow Album",
      albumMbid: "flow-album-mbid",
      trackName: "Flow Song",
      durationMs: 1000,
    },
    flow.id,
  );
  assert.ok(jobId != null);
  downloadTracker.setDone(jobId, flowSongPath);
  const libraryTrack = <T extends { artistName: string; trackName: string; albumName: string }>(
    track: T,
    finalPath: string | null,
    startedByPlaylist: string | null = null,
  ) => {
    const canonicalJobId = requireFixture(
      downloadTracker.addJob(track, "library", { startedByPlaylist }),
    );
    if (finalPath) downloadTracker.setDone(canonicalJobId, finalPath, track.albumName);
    return { ...track, canonicalJobId };
  };
  staticPlaylist = flowPlaylistConfig.createStaticPlaylist({
    name: "Canonical Shared",
    ownerUserId: alice.id,
    tracks: [
      libraryTrack(
        {
          artistName: "Flow Artist",
          albumName: "Flow Album",
          albumMbid: "shared-album-mbid",
          trackName: "Flow Song",
          durationMs: 1000,
        },
        flowSongPath,
      ),
    ],
  });
  const libraryFavorite = libraryTrack(
    {
      artistName: "Canonical Artist",
      artistMbid: "11111111-1111-4111-8111-111111111111",
      albumName: "Canonical Album",
      albumMbid: "22222222-2222-4222-8222-222222222222",
      trackName: "Canonical Song",
      trackMbid: "55555555-5555-4555-8555-555555555555",
      durationMs: 10_000,
    },
    fixturePath,
  );
  libraryFavoriteJobId = libraryFavorite.canonicalJobId;
  libraryFavoritePlaylist = flowPlaylistConfig.createStaticPlaylist({
    name: "Canonical Favorite Playlist",
    ownerUserId: alice.id,
    tracks: [libraryFavorite],
  });
  const syncedFavoriteTrack = {
    artistName: "Synced Favorite Artist",
    albumName: "Synced Favorite Album",
    trackName: "Synced Favorite Song",
    durationMs: 1000,
  };
  assert.ok(process.env.LIBRARY_FOLDER != null);
  syncedFavoriteSourcePath = path.join(
    process.env.LIBRARY_FOLDER,
    syncedFavoriteTrack.artistName,
    syncedFavoriteTrack.albumName,
    `${syncedFavoriteTrack.trackName}.flac`,
  );
  await mkdir(path.dirname(syncedFavoriteSourcePath), { recursive: true });
  await writeFile(syncedFavoriteSourcePath, "synced favorite");
  const syncedFavorite = libraryTrack(
    syncedFavoriteTrack,
    syncedFavoriteSourcePath,
    "synced-favorite",
  );
  syncedFavoriteSourceJobId = syncedFavorite.canonicalJobId;
  syncedFavoritePlaylist = flowPlaylistConfig.createStaticPlaylist({
    id: "synced-favorite",
    name: "Synced Favorite Playlist",
    ownerUserId: alice.id,
    tracks: [syncedFavorite],
    importSource: {
      provider: "lastfm-station",
      externalId: "synced-favorite",
      syncEnabled: true,
      syncIntervalHours: 24,
      keepRemovedTracks: false,
    },
  });
  const favoriteFlow = flowPlaylistConfig.createFlow({ name: "Favorite Toggle Flow", size: 1 });
  flowPlaylistConfig.setEnabled(favoriteFlow.id, true);
  const favoritePath = path.join(
    fixtureRoot,
    "Favorite Artist",
    "Favorite Album",
    "Favorite Song.flac",
  );
  await mkdir(path.dirname(favoritePath), { recursive: true });
  await writeFile(favoritePath, "favorite");
  const favoriteJobId = downloadTracker.addJob(
    {
      artistName: "Favorite Artist",
      albumName: "Favorite Album",
      trackName: "Favorite Song",
      durationMs: 1000,
    },
    favoriteFlow.id,
  );
  assert.ok(favoriteJobId != null);
  downloadTracker.setDone(favoriteJobId, favoritePath);
  await mkdir(playlistManager.libraryRoot, { recursive: true });
  await writeFile(
    path.join(playlistManager.libraryRoot, `${playlistManager.getPlaylistName(flow.id)}.webp`),
    "flow-artwork",
  );
  await writeFile(
    path.join(
      playlistManager.libraryRoot,
      `${playlistManager.getPlaylistName(staticPlaylist.id)}.webp`,
    ),
    "shared-artwork",
  );
  const heldFlow = flowPlaylistConfig.createFlow({ name: "Held FLAC", size: 1 });
  flowPlaylistConfig.setEnabled(heldFlow.id, true);
  disabledFlowId = flowPlaylistConfig.createFlow({ name: "Disabled Flow", size: 1 }).id;
  heldJobId = downloadTracker.addJob(
    { artistName: "Held Artist", trackName: "Held Song" },
    heldFlow.id,
  );
  assert.ok(heldJobId != null);
  downloadTracker.setBlocked(heldJobId, "Review required", fixturePath);
  const editableTrack = (trackName: string) => ({
    artistName: "Editable Artist",
    albumName: "Editable Album",
    trackName,
    durationMs: 1000,
  });
  editableKeptPath = path.join(fixtureRoot, "Editable Artist", "Editable Album", "Kept Song.flac");
  editableRemovedPath = path.join(
    process.env.LIBRARY_FOLDER,
    "Editable Artist",
    "Editable Album",
    "Removed Song.flac",
  );
  for (const filePath of [editableKeptPath, editableRemovedPath]) {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, path.basename(filePath));
  }
  editablePlaylist = flowPlaylistConfig.createStaticPlaylist({
    name: "Editable Playlist",
    ownerUserId: alice.id,
    tracks: [
      libraryTrack(editableTrack("Still Downloading"), null),
      libraryTrack(
        {
          artistName: "Canonical Artist",
          albumName: "Canonical Album",
          trackName: "Canonical Song",
          durationMs: 10_000,
        },
        fixturePath,
      ),
      libraryTrack(editableTrack("Kept Song"), editableKeptPath),
      libraryTrack(editableTrack("Removed Song"), editableRemovedPath),
    ],
  });
  const doubledTracks = ["Doubled One", "Doubled Two"].map((trackName) => ({
    artistName: "Doubled Artist",
    albumName: "Doubled Album",
    trackName,
    durationMs: 1000,
  }));
  const doubled = [];
  doubledPaths = [];
  for (const track of doubledTracks) {
    const filePath = path.join(
      process.env.LIBRARY_FOLDER,
      "Doubled Artist",
      "Doubled Album",
      `${track.trackName}.flac`,
    );
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, track.trackName);
    doubledPaths.push(filePath);
    doubled.push(libraryTrack(track, filePath));
  }
  doubledPlaylist = flowPlaylistConfig.createStaticPlaylist({
    name: "Doubled Playlist",
    ownerUserId: alice.id,
    tracks: [...doubled, ...doubled].map((track, index) => ({
      ...track,
      membershipId: `doubled-${index}`,
    })),
  });

  aurral = await startServerProcess();
  authToken = await signIn();
});

afterAll(async () => {
  await aurral?.stop();
  if (syncedFavoritePlaylist) flowPlaylistConfig.deleteStaticPlaylist(syncedFavoritePlaylist.id);
  await rm(syncedFavoriteSourcePath, { force: true }).catch(() => {});
  await rm(fixtureRoot, { recursive: true, force: true });
  await cleanupIsolatedState(isolatedState);
});

test("accepts double-encoded media IDs and keeps missing or malformed IDs missing", async () => {
  const song = requireFixture(
    responseJson(await request("search3", { query: "Canonical Song" })).searchResult3.song[0],
  );
  for (const method of ["stream", "download"]) {
    for (const id of [song.id, encodeURIComponent(song.id)]) {
      const result = await request(method, { id });
      assert.equal(result.response.status, 200);
      assert.equal(result.body, "0123456789");
    }
    for (const id of ["song:missing", "song%3Amissing", "song%3Abad%ZZ", "song%253Amissing"]) {
      assert.equal((await request(method, { id })).response.status, 404);
    }
  }
  const flow = responseJson(await request("getPlaylists")).playlists.playlist.find(
    (playlist) => playlist.name === "Canonical Flow",
  );
  assert.ok(flow);
  for (const id of [flow.coverArt, encodeURIComponent(flow.coverArt)]) {
    const result = await request("getCoverArt", { id });
    assert.equal(result.response.status, 200);
    assert.equal(result.body, "flow-artwork");
  }
});

test("saves a personal play queue through form POST, filters missing songs, and clears it", async () => {
  const song = requireFixture(
    responseJson(await request("getRandomSongs", { size: 1 })).randomSongs.song[0],
  );
  const playlists = responseJson(await request("getPlaylists")).playlists.playlist;
  const entries = [];
  for (const playlist of playlists) {
    entries.push(...responseJson(await request("getPlaylist", { id: playlist.id })).playlist.entry);
  }
  const sharedSong = entries.find((entry) => entry.id.startsWith("shared-song:"));
  const flowSong = entries.find((entry) => entry.id.startsWith("flow-song:"));
  assert.ok(sharedSong);
  assert.ok(flowSong);
  const ids = [sharedSong.id, song.id, flowSong.id, song.id, "song:missing"];
  const body = new URLSearchParams({ current: song.id, position: "4321" });
  ids.forEach((id) => body.append("id", id));
  const saved = responseJson(await request("savePlayQueue", {}, { method: "POST", body }));
  assert.equal(saved.status, "ok");
  await aurral.stop();
  aurral = await startServerProcess();
  const queue = responseJson(await request("getPlayQueue")).playQueue;
  assert.deepEqual(
    queue.entry.map((entry) => entry.id),
    ids.slice(0, -1),
  );
  assert.equal(queue.entry[1]?.title, song.title);
  assert.equal(queue.current, song.id);
  assert.equal(queue.position, 4321);
  assert.equal(queue.username, "alice");
  assert.equal(queue.changedBy, "canonical-test");
  assert.ok(Date.parse(queue.changed) > 0);
  const bob = userOps.createUser("queue-bob", hashPassword("password123"), "user");
  assert.ok(bob != null);
  try {
    assert.deepEqual(
      [...responseJson(await request("getPlayQueue", { u: "queue-bob" })).playQueue.entry],
      [],
    );
    assert.equal(
      responseJson(await request("savePlayQueue", { u: "queue-bob", id: song.id })).status,
      "ok",
    );
    assert.equal(
      responseJson(await request("getPlayQueue", { u: "queue-bob" })).playQueue.entry[0]?.id,
      song.id,
    );
    db.prepare("UPDATE subsonic_play_queues SET song_ids = '{}' WHERE user_id = ?").run(bob.id);
    assert.deepEqual(
      [...responseJson(await request("getPlayQueue", { u: "queue-bob" })).playQueue.entry],
      [],
    );
    const removed = db
      .prepare<unknown[], { id: import("../../backend/db/rows.ts").LibraryMediaFilesRow["id"] }>(
        "SELECT id FROM library_media_files WHERE path = ?",
      )
      .get(fixturePath);
    assert.ok(removed != null);
    db.prepare("UPDATE library_media_files SET available = 0 WHERE id = ?").run(removed.id);
    try {
      const filtered = responseJson(await request("getPlayQueue")).playQueue;
      assert.deepEqual(
        filtered.entry.map((entry) => entry.id),
        [sharedSong.id, flowSong.id],
      );
      assert.equal(filtered.current, undefined);
      assert.equal(filtered.position, undefined);
    } finally {
      assert.ok(removed != null);
      db.prepare("UPDATE library_media_files SET available = 1 WHERE id = ?").run(removed.id);
    }
    assert.equal(responseJson(await request("savePlayQueue")).status, "ok");
    assert.deepEqual([...responseJson(await request("getPlayQueue")).playQueue.entry], []);
  } finally {
    db.prepare("DELETE FROM users WHERE id = ?").run(bob.id);
    assert.equal(
      db
        .prepare<
          unknown[],
          { user_id: import("../../backend/db/rows.ts").SubsonicPlayQueuesRow["user_id"] }
        >("SELECT user_id FROM subsonic_play_queues WHERE user_id = ?")
        .get(bob.id),
      undefined,
    );
  }
});

test("the web player and Subsonic clients resume the same play queue", async () => {
  const song = requireFixture(
    responseJson(await request("getRandomSongs", { size: 1 })).randomSongs.song[0],
  );
  const flow = responseJson(await request("getPlaylists")).playlists.playlist.find(
    (playlist) => playlist.name === "Canonical Flow",
  );
  assert.ok(flow);
  const flowSong = requireFixture(
    responseJson(await request("getPlaylist", { id: flow.id })).playlist.entry.find((entry) =>
      entry.id.startsWith("flow-song:"),
    ),
  );
  const body = new URLSearchParams({ current: flowSong.id, position: "4321" });
  for (const id of [song.id, "song:missing", flowSong.id]) body.append("id", id);
  assert.equal(
    responseJson(await request("savePlayQueue", {}, { method: "POST", body })).status,
    "ok",
  );

  const playQueueApi = hc<typeof playQueue>(apiUrl(), signedIn())["play-queue"];
  const readQueue = async () => (await (await playQueueApi.$get()).json()).queue;
  const queue = requireFixture(await readQueue());
  assert.equal(queue.changedBy, "canonical-test");
  assert.deepEqual(
    queue.tracks.map((track) => track.title),
    [song.title, flowSong.title],
  );
  assert.equal(queue.currentIndex, 1);
  assert.equal(queue.positionMs, 4321);
  for (const track of queue.tracks) {
    assert.equal((await apiFetch(`/api${track.streamPath}`)).status, 200);
  }

  const save = async (streamPaths: string[], current: number) => {
    const response = await playQueueApi.$put({
      json: { streamPaths, current, positionMs: 1500, device: "Aurral web" },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const librarySong = requireFixture(queue.tracks[0]);
  const flowTrack = requireFixture(queue.tracks[1]);
  const saved = await save([flowTrack.streamPath, "/artists/x/preview", librarySong.streamPath], 2);
  assert.ok((saved.changed ?? 0) > 0);
  const resumed = responseJson(await request("getPlayQueue")).playQueue;
  assert.deepEqual(
    resumed.entry.map((entry) => entry.id),
    [flowSong.id, song.id],
  );
  assert.equal(resumed.current, song.id);
  assert.equal(resumed.position, 1500);
  assert.equal(resumed.changedBy, "Aurral web");
  const byIndex = responseJson(await request("getPlayQueueByIndex")).playQueueByIndex;
  assert.equal(byIndex.currentIndex, 1);
  assert.equal(byIndex.position, 1500);

  const indexed = { id: [song.id, flowSong.id], currentIndex: 1, position: "249.6" };
  assert.equal(responseJson(await request("savePlayQueueByIndex", indexed)).status, "ok");
  const fromIndexed = requireFixture(await readQueue());
  assert.equal(requireFixture(fromIndexed.tracks[fromIndexed.currentIndex]).title, flowSong.title);
  assert.equal(fromIndexed.positionMs, 250);
  assert.equal(
    responseJson(await request("savePlayQueueByIndex", { ...indexed, currentIndex: 2 })).status,
    "failed",
  );
  assert.equal(responseJson(await request("getPlayQueue")).playQueue.current, flowSong.id);
  const changed = requireFixture((await save([librarySong.streamPath], 0)).changed);

  assert.deepEqual(await save([librarySong.streamPath, "/artists/x/preview"], 1), {
    changed: null,
  });
  assert.equal(responseJson(await request("getPlayQueue")).playQueue.current, song.id);

  const close = (device: string, seen?: number) =>
    playQueueApi.$delete({ json: { device, changed: seen } });
  assert.equal((await close("Aurral phone")).status, 204);
  assert.equal((await close("Aurral phone", changed - 1)).status, 204);
  assert.equal(responseJson(await request("getPlayQueue")).playQueue.current, song.id);
  await close("Aurral phone", changed);
  assert.equal(await readQueue(), null);
  await save([librarySong.streamPath], 0);
  await close("Aurral web");
  assert.equal(await readQueue(), null);
});

test("the web player resolves stable song and direct playlist ids in one request", async () => {
  const playlistTrack = requireFixture(
    flowPlaylistConfig.getStaticPlaylist(libraryFavoritePlaylist.id)?.tracks[0],
  );
  const media = requireFixture(
    db
      .prepare<[string], { trackId: number; mbid: string }>(
        `SELECT media.track_id AS trackId, track.mbid
         FROM library_media_files AS media
         JOIN library_tracks AS track ON track.id = media.track_id
         WHERE media.path = ? AND media.available = 1`,
      )
      .get(fixturePath),
  );
  const songMbid = requireFixture(media.mbid);
  const { resolveQueueTracks } = await import("../../backend/services/queueResolution.ts");
  const listener = {
    id: -1,
    role: "user",
    username: "other",
    permissions: { accessPlaylists: true },
  };
  const owner = { ...listener, id: requireFixture(libraryFavoritePlaylist.ownerUserId) };
  const job = { jobId: requireFixture(libraryFavoriteJobId) };
  assert.deepEqual(resolveQueueTracks(listener, [job]), [null]);
  assert.equal(resolveQueueTracks(owner, [job])[0]?.streamPath, `/playlists/stream/${job.jobId}`);
  db.prepare(
    "UPDATE playlist_tracks SET canonical_job_id = NULL, library_track_id = ? WHERE playlist_id = ? AND membership_id = ?",
  ).run(media.trackId, libraryFavoritePlaylist.id, playlistTrack.membershipId);
  try {
    const playQueueApi = hc<typeof playQueue>(apiUrl(), signedIn())["play-queue"];
    const response = await playQueueApi.resolve.$post({
      json: {
        refs: [
          { jobId: playlistTrack.membershipId },
          { jobId: "missing-membership" },
          { songId: `song:recording:${songMbid.toLowerCase()}`, trackId: 9999999 },
          { trackId: media.trackId },
          null,
          { jobId: "missing-job", songId: `song:recording:${songMbid}` },
        ],
      },
    });
    assert.equal(response.status, 200);
    const { tracks } = await response.json();
    assert.equal(tracks.length, 6);
    assert.equal(
      tracks[0]?.streamPath,
      `/playlists/stream/${encodeURIComponent(playlistTrack.membershipId)}`,
    );
    assert.equal(tracks[0]?.title, "Canonical Song");
    assert.equal(tracks[1], null);
    assert.match(requireFixture(tracks[2]).streamPath, /^\/library\/stream\//);
    assert.equal(requireFixture(tracks[2]).trackMbid, songMbid);
    assert.deepEqual(tracks[3], tracks[2]);
    assert.equal(tracks[4], null);
    assert.deepEqual(tracks[5], tracks[2]);

    const member = { jobId: playlistTrack.membershipId };
    assert.deepEqual(resolveQueueTracks(listener, [member]), [null]);
    assert.deepEqual(resolveQueueTracks({ ...owner, permissions: {} }, [member]), [null]);
    using details = vi.spyOn(flowPlaylistConfig, "getStaticPlaylistDetails");
    using full = vi.spyOn(flowPlaylistConfig, "getStaticPlaylist");
    const queue = resolveQueueTracks(
      owner,
      Array.from({ length: 200 }, () => member),
    );
    assert.equal(queue.filter(Boolean).length, 200);
    assert.equal(details.mock.calls.length, 1);
    assert.equal(full.mock.calls.length, 0);
  } finally {
    db.prepare(
      "UPDATE playlist_tracks SET canonical_job_id = ?, library_track_id = NULL WHERE playlist_id = ? AND membership_id = ?",
    ).run(libraryFavoriteJobId, libraryFavoritePlaylist.id, playlistTrack.membershipId);
  }
});

test("getNowPlaying shows what people sharing their listening play on the web or in a Subsonic app", async () => {
  const song = requireFixture(
    responseJson(await request("getRandomSongs", { size: 1 })).randomSongs.song[0],
  );
  const track = db
    .prepare<[string], { id: number }>("SELECT id FROM library_tracks WHERE identity_key = ?")
    .get(decodeURIComponent(song.id.slice("song:".length)));
  assert.ok(track);
  const bob = userOps.createUser("now-bob", hashPassword("password123"), "user");
  assert.ok(bob != null);
  const playing = async (username: string) =>
    [...responseJson(await request("getNowPlaying", { u: username })).nowPlaying.entry].map(
      ({ id, username }) => [id, username],
    );
  try {
    const played = { title: song.title, artist: song.artist, durationMs: 60_000 };
    await apiFetch("/api/play-events", {
      method: "POST",
      body: JSON.stringify({ ...played, trackId: song.id, source: "native-player" }),
    });
    await apiFetch("/api/play-events/now-playing", {
      method: "POST",
      body: JSON.stringify({ ...played, streamPath: `/library/stream/track/${track.id}` }),
    });
    assert.deepEqual(await playing("now-bob"), [[song.id, "alice"]]);

    await request("scrobble", { u: "now-bob", id: song.id, submission: "true" });
    assert.deepEqual(
      db
        .prepare("SELECT track_mbid, artist_mbid, album_mbid FROM play_events WHERE user_id = ?")
        .get(bob.id),
      {
        track_mbid: song.musicBrainzId,
        artist_mbid: "11111111-1111-4111-8111-111111111111",
        album_mbid: "22222222-2222-4222-8222-222222222222",
      },
    );
    assert.deepEqual(await playing("alice"), [
      [song.id, "alice"],
      [song.id, "now-bob"],
    ]);
  } finally {
    db.prepare(
      "DELETE FROM play_events WHERE user_id IN (SELECT id FROM users WHERE username IN ('alice', 'now-bob'))",
    ).run();
    db.prepare("DELETE FROM users WHERE id = ?").run(bob.id);
  }
});

test("transcodes requested formats and bitrate limits while preserving raw streams and downloads", async () => {
  const song = requireFixture(
    responseJson(await request("getRandomSongs", { size: 1 })).randomSongs.song[0],
  );
  const original = await readFile(fixturePath);
  try {
    await promisify(execFile)("ffmpeg", [
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostdin",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "anoisesrc=sample_rate=44100:duration=4:seed=1",
      "-c:a",
      "flac",
      fixturePath,
    ]);
    const flac = await readFile(fixturePath);
    const raw = await fetch(subsonicUrl("stream", { id: song.id, format: "raw", maxBitRate: 128 }));
    assert.equal(raw.status, 200);
    assert.deepEqual(Buffer.from(await raw.arrayBuffer()), flac);
    const originalType = raw.headers.get("content-type");
    const unlimited = await fetch(subsonicUrl("stream", { id: song.id, maxBitRate: 0 }));
    assert.deepEqual(Buffer.from(await unlimited.arrayBuffer()), flac);
    const above = await fetch(subsonicUrl("stream", { id: song.id, maxBitRate: 10000 }));
    assert.equal(above.headers.get("content-type"), originalType);
    assert.deepEqual(Buffer.from(await above.arrayBuffer()), flac);
    const converted = await fetch(subsonicUrl("stream", { id: song.id, maxBitRate: 128 }));
    assert.equal(converted.status, 200);
    assert.match(converted.headers.get("content-type")!, /^audio\/mpeg/);
    assert.equal(converted.headers.get("content-length"), null);
    const mp3 = Buffer.from(await converted.arrayBuffer());
    assert.notDeepEqual(mp3, flac);
    const metadata = await parseBuffer(mp3, { mimeType: "audio/mpeg" }, { duration: true });
    assert.ok(metadata.format.codec != null);
    assert.match(metadata.format.codec, /MPEG/);
    assert.ok(metadata.format.bitrate != null);
    assert.ok(metadata.format.bitrate <= 129000);
    const libraryFile = requireFixture(
      db
        .prepare<[string], { albumId: number; trackId: number }>(
          "SELECT album_id AS albumId, track_id AS trackId FROM library_media_files WHERE path = ?",
        )
        .get(fixturePath),
    );
    const libraryStream = `/api/library/stream/${libraryFile.albumId}/${libraryFile.trackId}`;
    for (const streamPath of [
      libraryStream,
      libraryStream.replace("/stream/", "/file-stream/"),
      `/api/playlists/stream/${libraryFavoriteJobId}`,
    ]) {
      const analysis = await apiFetch(`${streamPath}?smartRepeat=1`);
      assert.deepEqual(await analysis.json(), { plan: null });
      const original = await apiFetch(streamPath);
      assert.equal(original.headers.get("content-type"), originalType);
      assert.deepEqual(Buffer.from(await original.arrayBuffer()), flac);
      const mp3 = await apiFetch(`${streamPath}?format=mp3&maxBitRate=128`);
      assert.match(mp3.headers.get("content-type")!, /^audio\/mpeg/);
      assert.notDeepEqual(Buffer.from(await mp3.arrayBuffer()), flac);
      const above = await apiFetch(`${streamPath}?maxBitRate=10000`);
      assert.deepEqual(Buffer.from(await above.arrayBuffer()), flac);
      assert.equal((await apiFetch(`${streamPath}?format=wav`)).status, 400);
    }
    for (const [format, mime, codec] of [
      ["mp3", "audio/mpeg", /MPEG/],
      ["opus", "audio/ogg", /Opus/],
      ["aac", "audio/aac", /AAC/],
    ] as const) {
      const encoded = await fetch(
        subsonicUrl("stream", { id: song.id, format, maxBitRate: 128, timeOffset: 2 }),
      );
      assert.equal(encoded.status, 200);
      assert.match(encoded.headers.get("content-type")!, new RegExp(`^${mime}`));
      const result = await parseBuffer(
        Buffer.from(await encoded.arrayBuffer()),
        { mimeType: mime },
        { duration: true },
      );
      assert.ok(result.format.codec != null);
      assert.match(result.format.codec, codec);
      assert.ok(result.format.duration != null);
      assert.ok(
        result.format.duration > 1.8 && result.format.duration < 2.3,
        `${format} seek duration ${result.format.duration}`,
      );
    }
    const download = await fetch(
      subsonicUrl("download", { id: song.id, format: "mp3", maxBitRate: 128 }),
    );
    assert.equal(download.headers.get("content-type"), originalType);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), flac);
    assert.equal(
      responseJson(await request("stream", { id: song.id, format: "unsupported" })).error.code,
      0,
    );
    assert.equal(
      responseJson(await request("stream", { id: song.id, maxBitRate: "-1" })).error.code,
      0,
    );
    assert.equal(
      responseJson(await request("stream", { id: song.id, format: "mp3", timeOffset: "-2" })).error
        .code,
      0,
    );
    await writeFile(fixturePath, "invalid audio");
    const repeat = await apiFetch(`${libraryStream}?smartRepeat=1`);
    assert.equal(repeat.status, 200);
    assert.deepEqual(await repeat.json(), { plan: null });
    const failed = await request("stream", { id: song.id, format: "mp3" });
    assert.equal(failed.response.status, 500);
    assert.equal(failed.body, "Audio transcoding unavailable");
    assert.equal((await request("ping")).response.status, 200);
    const executableDir = path.join(isolatedState.baseDir, "node-only-bin");
    const withoutFfmpegDataDir = path.join(isolatedState.baseDir, "without-ffmpeg-data");
    await mkdir(executableDir, { recursive: true });
    await symlink(process.execPath, path.join(executableDir, "node"));
    await cp(isolatedState.dataDir, withoutFfmpegDataDir, {
      recursive: true,
      filter: (src) => !path.basename(src).startsWith("server-owner.sqlite"),
    });
    const withoutFfmpeg = await startServerProcess({
      extraEnv: {
        PATH: executableDir,
        AURRAL_DATA_DIR: withoutFfmpegDataDir,
        AURRAL_DB_PATH: path.join(withoutFfmpegDataDir, path.basename(isolatedState.dbPath)),
      },
    });
    try {
      const repeatWithoutFfmpeg = await fetch(
        `http://127.0.0.1:${withoutFfmpeg.port}${libraryStream}?smartRepeat=1`,
        signedIn(),
      );
      assert.equal(repeatWithoutFfmpeg.status, 200);
      assert.deepEqual(await repeatWithoutFfmpeg.json(), { plan: null });
      const unavailable = await fetch(
        subsonicUrl("stream", { id: song.id, format: "mp3" }).replace(
          `:${aurral.port}/`,
          `:${withoutFfmpeg.port}/`,
        ),
      );
      assert.equal(unavailable.status, 503);
      assert.equal(await unavailable.text(), "Audio transcoding unavailable");
      const rawWithoutFfmpeg = await fetch(
        subsonicUrl("stream", { id: song.id, format: "raw" }).replace(
          `:${aurral.port}/`,
          `:${withoutFfmpeg.port}/`,
        ),
      );
      assert.equal(rawWithoutFfmpeg.status, 200);
      assert.equal(await rawWithoutFfmpeg.text(), "invalid audio");
    } finally {
      await withoutFfmpeg.stop();
    }
  } finally {
    await writeFile(fixturePath, original);
  }
});

test("stops ffmpeg when a client closes a transcoded stream early", async () => {
  const song = requireFixture(
    responseJson(await request("getRandomSongs", { size: 1 })).randomSongs.song[0],
  );
  const original = await readFile(fixturePath);
  const runningFfmpeg = async () => {
    const { stdout } = await promisify(execFile)("ps", [
      "-o",
      "pid=,comm=",
      "--ppid",
      String(aurral.child.pid),
    ]).catch((error: unknown) =>
      error instanceof Error && "code" in error && error.code === 1
        ? { stdout: "" }
        : Promise.reject(error),
    );
    return stdout.split("\n").filter((line: string) => /\bffmpeg$/.test(line.trim()));
  };
  try {
    await promisify(execFile)("ffmpeg", [
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostdin",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "anoisesrc=sample_rate=44100:duration=120:seed=1",
      "-c:a",
      "flac",
      fixturePath,
    ]);
    const controller = new AbortController();
    const response = await fetch(
      subsonicUrl("stream", { id: song.id, format: "mp3", maxBitRate: 128 }),
      { signal: controller.signal },
    );
    assert.equal(response.status, 200);
    assert.ok(response.body != null);
    const reader = response.body.getReader();
    let received = 0;
    while (received < 20_000) received += requireFixture((await reader.read()).value).length;
    assert.equal((await runningFfmpeg()).length, 1);
    controller.abort();
    await reader.read().catch(() => {});
    const deadline = Date.now() + 10_000;
    while ((await runningFfmpeg()).length && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }
    assert.deepEqual(await runningFfmpeg(), []);
    assert.equal((await request("ping")).response.status, 200);
  } finally {
    await writeFile(fixturePath, original);
  }
});

test("returns sidecar and embedded lyrics through both Subsonic lyrics endpoints", async () => {
  const song = requireFixture(
    responseJson(await request("getRandomSongs", { size: 1 })).randomSongs.song[0],
  );
  const sidecar = fixturePath.replace(/\.[^.]+$/, ".lrc");
  const original = await readFile(fixturePath);
  const mp3Path = fixturePath.replace(/\.[^.]+$/, ".mp3");
  try {
    assert.deepEqual(responseJson(await request("getLyricsBySongId", { id: song.id })).lyricsList, {
      structuredLyrics: [],
    });
    await writeFile(
      sidecar,
      "[ar:Canonical Artist]\n[offset:125]\n[00:03.50]Later [echo]\n[00:01.234][00:02.00]Earlier\n",
    );
    const structured = responseJson(await request("getLyricsBySongId", { id: song.id })).lyricsList
      .structuredLyrics;
    assert.deepEqual(structured, [
      {
        displayArtist: song.artist,
        displayTitle: song.title,
        lang: "und",
        synced: true,
        offset: 125,
        line: [
          { start: 1234, value: "Earlier" },
          { start: 2000, value: "Earlier" },
          { start: 3500, value: "Later [echo]" },
        ],
      },
    ]);
    const legacy = responseJson(
      await request("getLyrics", { artist: song.artist, title: song.title }),
    ).lyrics;
    assert.equal(legacy.value, "Earlier\nEarlier\nLater [echo]");
    const xml = await request("getLyricsBySongId", { id: song.id, f: "xml" });
    assert.match(xml.body, /<line start="1234">Earlier<\/line>/);
    await writeFile(
      sidecar,
      "[00:04.00]v2: Second singer\n[00:05.00]V1000:<00:05.00>Both <00:05.50>now\n",
    );
    const duet = responseJson(await request("getLyricsBySongId", { id: song.id })).lyricsList
      .structuredLyrics;
    assert.deepEqual(duet[0]?.line, [
      { start: 4000, value: "Second singer" },
      { start: 5000, value: "Both now" },
    ]);
    assert.doesNotMatch(
      (await request("getLyricsBySongId", { id: song.id, f: "xml" })).body,
      /v2|v1000|agent/i,
    );
    await rm(sidecar);
    const payload = Buffer.from("\x03eng\x00First line\nSecond line");
    const frame = Buffer.alloc(10);
    frame.write("USLT");
    frame.writeUInt32BE(payload.length, 4);
    const tag = Buffer.concat([frame, payload]);
    const header = Buffer.from([73, 68, 51, 3, 0, 0, 0, 0, 0, tag.length]);
    const audio = Buffer.alloc(417);
    Buffer.from([255, 251, 144, 100]).copy(audio);
    await writeFile(mp3Path, Buffer.concat([header, tag, audio, audio, audio]));
    db.prepare("UPDATE library_media_files SET path = ? WHERE path = ?").run(mp3Path, fixturePath);
    const embedded = responseJson(await request("getLyricsBySongId", { id: song.id })).lyricsList
      .structuredLyrics;
    assert.equal(embedded[0]?.lang, "eng");
    assert.equal(embedded[0]?.synced, false);
    assert.deepEqual(embedded[0]?.line, [{ value: "First line" }, { value: "Second line" }]);
    assert.equal(
      responseJson(await request("getLyrics", { artist: song.artist, title: song.title })).lyrics
        .value,
      "First line\nSecond line",
    );
    const syncPayload = Buffer.concat([
      Buffer.from([3]),
      Buffer.from("eng"),
      Buffer.from([2, 1, 0]),
      Buffer.from("Later\x00"),
      Buffer.from([0, 0, 7, 208]),
      Buffer.from("Earlier\x00"),
      Buffer.from([0, 0, 3, 232]),
    ]);
    const syncFrame = Buffer.alloc(10);
    syncFrame.write("SYLT");
    syncFrame.writeUInt32BE(syncPayload.length, 4);
    const syncTag = Buffer.concat([syncFrame, syncPayload]);
    header[9] = syncTag.length;
    await writeFile(mp3Path, Buffer.concat([header, syncTag, audio, audio, audio]));
    const synchronized = requireFixture(
      responseJson(await request("getLyricsBySongId", { id: song.id })).lyricsList
        .structuredLyrics[0],
    );
    assert.equal(synchronized.synced, true);
    assert.deepEqual(synchronized.line, [
      { start: 1000, value: "Earlier" },
      { start: 2000, value: "Later" },
    ]);
    const littleEndian = (value: number) => {
      const bytes = Buffer.alloc(4);
      bytes.writeUInt32LE(value);
      return bytes;
    };
    db.prepare("UPDATE library_media_files SET path = ? WHERE path = ?").run(fixturePath, mp3Path);
    for (const tagName of ["LYRICS", "UNSYNCEDLYRICS"]) {
      const comment = Buffer.from(`${tagName}=Vorbis first\nVorbis second`);
      const comments = Buffer.concat([
        littleEndian(0),
        littleEndian(1),
        littleEndian(comment.length),
        comment,
      ]);
      await writeFile(
        fixturePath,
        Buffer.concat([
          Buffer.from("fLaC"),
          Buffer.from([0, 0, 0, 34]),
          Buffer.alloc(34),
          Buffer.from([132, 0, 0, comments.length]),
          comments,
        ]),
      );
      const vorbis = requireFixture(
        responseJson(await request("getLyricsBySongId", { id: song.id })).lyricsList
          .structuredLyrics[0],
      );
      assert.equal(vorbis.synced, false);
      assert.deepEqual(vorbis.line, [{ value: "Vorbis first" }, { value: "Vorbis second" }]);
    }
    await writeFile(sidecar, "Preferred sidecar\n");
    assert.equal(
      responseJson(await request("getLyricsBySongId", { id: song.id })).lyricsList
        .structuredLyrics[0]?.line[0]?.value,
      "Preferred sidecar",
    );
    assert.deepEqual(
      responseJson(await request("getLyricsBySongId", { id: "song:missing" })).lyricsList,
      { structuredLyrics: [] },
    );
    assert.equal(responseJson(await request("getLyricsBySongId")).error.code, 10);
    assert.equal(
      responseJson(await request("getLyrics", { artist: "Other artist", title: song.title })).lyrics
        .value,
      "",
    );
  } finally {
    await rm(sidecar, { force: true });
    await rm(mp3Path, { force: true });
    db.prepare("UPDATE library_media_files SET path = ? WHERE path = ?").run(fixturePath, mp3Path);
    await writeFile(fixturePath, original);
  }
});

test("browses library artists, albums, and songs with stable protocol IDs", async () => {
  const user = responseJson(await request("getUser")).user;
  assert.equal(user.username, "alice");
  assert.equal(user.adminRole, true);
  assert.equal(user.streamRole, true);

  const artistsResult = responseJson(await request("getArtists"));
  const artist = requireFixture(requireFixture(artistsResult.artists.index[0]).artist[0]);
  assert.match(artist.id, /^artist:/);
  assert.deepEqual([...artist.roles], ["albumartist"]);
  assert.equal(artistsResult.artists.ignoredArticles, "The El La Los Las Le Les");
  const artistsXml = await request("getArtists", { f: "xml" });
  assert.match(artistsXml.body, /<artists[^>]*><index name="C"><artist id="artist:/);

  const license = responseJson(await request("getLicense"));
  assert.equal(license.license.valid, true);
  const indexes = responseJson(await request("getIndexes"));
  assert.equal(typeof indexes.indexes.lastModified, "number");
  assert.ok(indexes.indexes.lastModified > 0);
  assert.equal(
    responseJson(await request("getIndexes")).indexes.lastModified,
    indexes.indexes.lastModified,
  );
  const unchanged = responseJson(
    await request("getIndexes", { ifModifiedSince: indexes.indexes.lastModified }),
  );
  assert.equal(unchanged.indexes.index, undefined);
  assert.ok(Array.isArray(indexes.indexes.index));
  const albumList = responseJson(await request("getAlbumList2", { type: "newest", size: 10 }));
  assert.equal(albumList.albumList2.album[0]?.name, "Canonical Album");
  assert.deepEqual(
    [
      ...responseJson(
        await request("getAlbumList2", {
          type: "newest",
          size: 10,
          musicFolderId: 2,
        }),
      ).albumList2.album,
    ],
    [],
  );
  assert.deepEqual(responseJson(await request("getGenres")).genres.genre, [
    { albumCount: 1, songCount: 1, value: "Rock" },
  ]);
  const songsByGenre = responseJson(
    await request("getSongsByGenre", {
      genre: "Rock",
      count: 10,
      offset: 0,
    }),
  );
  assert.equal(songsByGenre.songsByGenre.song[0]?.title, "Canonical Song");
  assert.deepEqual(
    [
      ...responseJson(
        await request("getSongsByGenre", {
          genre: "Rock",
          musicFolderId: 2,
        }),
      ).songsByGenre.song,
    ],
    [],
  );
  assert.deepEqual(
    [
      ...responseJson(
        await request("getRandomSongs", {
          size: 10,
          musicFolderId: 2,
        }),
      ).randomSongs.song,
    ],
    [],
  );
  assert.deepEqual(responseJson(await request("getStarred")).starred, {
    album: [],
    artist: [],
    song: [],
  });

  const albumResult = responseJson(await request("getArtist", { id: artist.id }));
  const album = requireFixture(albumResult.artist.album[0]);
  assert.match(album.id, /^album:/);
  assert.equal(album.genre, "Rock");
  assert.deepEqual(
    [...responseJson(await request("getArtistInfo", { id: artist.id })).artistInfo.similarArtist],
    [],
  );
  const artistInfo2 = responseJson(await request("getArtistInfo2", { id: artist.id })).artistInfo2;
  assert.deepEqual([...artistInfo2.similarArtist], []);
  assert.equal(artistInfo2.largeImageUrl, artist.artistImageUrl);
  assert.equal(
    responseJson(await request("getArtistInfo2", { id: "artist:missing" })).error.code,
    70,
  );
  const albumInfo2 = responseJson(await request("getAlbumInfo2", { id: album.id })).albumInfo;
  assert.equal(albumInfo2.musicBrainzId, "22222222-2222-4222-8222-222222222222");
  assert.equal(
    albumInfo2.lastFmUrl,
    "https://www.last.fm/music/Canonical%20Artist/Canonical%20Album",
  );
  assert.match(albumInfo2.smallImageUrl ?? "", /\/rest\/albumImage\?.*size=300.*sig=/);
  assert.match(albumInfo2.mediumImageUrl ?? "", /\/rest\/albumImage\?.*size=600.*sig=/);
  assert.match(albumInfo2.largeImageUrl ?? "", /\/rest\/albumImage\?.*sig=/);
  assert.equal(
    responseJson(await request("getAlbumInfo2", { id: "album:missing" })).error.code,
    70,
  );
  assert.deepEqual(
    responseJson(await request("getSimilarSongs2", { id: "song:missing" })).similarSongs2,
    { song: [] },
  );
  assert.deepEqual(
    responseJson(
      await request("getLyrics", { artist: "Canonical Artist", title: "Canonical Song" }),
    ).lyrics,
    { value: "" },
  );
  assert.match(
    (await request("getLyrics", { artist: "Canonical Artist", title: "Canonical Song", f: "xml" }))
      .body,
    /<lyrics\/>/,
  );
  assert.deepEqual(responseJson(await request("getInternetRadioStations")).internetRadioStations, {
    internetRadioStation: [],
  });
  assert.deepEqual(responseJson(await request("getPodcasts")).podcasts, { channel: [] });
  assert.equal(
    responseJson(await request("getTopSongs", { artist: "Canonical Artist" })).topSongs.song[0]
      ?.title,
    "Canonical Song",
  );
  assert.equal(
    responseJson(await request("getTopSongs", { id: artist.id })).topSongs.song[0]?.title,
    "Canonical Song",
  );
  assert.equal(responseJson(await request("getTopSongs", { id: "artist:missing" })).error.code, 70);

  const songResult = responseJson(await request("getAlbum", { id: album.id }));
  const song = requireFixture(songResult.album.song[0]);
  assert.match(song.id, /^song:/);
  assert.equal(
    responseJson(await request("getSong", { id: song.id })).song.title,
    "Canonical Song",
  );
  assert.equal(song.contentType, "audio/flac");
  assert.match(song.created, /^\d{4}-\d{2}-\d{2}T/);
  assert.notEqual(song.created.slice(0, 4), "1970");
  assert.match(album.created, /^\d{4}-\d{2}-\d{2}T/);
  assert.notEqual(album.created.slice(0, 4), "1970");
  assert.equal(song.genre, "Rock");
  assert.equal(song.musicBrainzId, "33333333-3333-4333-8333-333333333333");
  assert.equal(song.mediaType, "song");
  assert.equal(artist.musicBrainzId, "11111111-1111-4111-8111-111111111111");
  assert.equal(album.musicBrainzId, "22222222-2222-4222-8222-222222222222");
  assert.match(
    (await request("getSong", { id: song.id, f: "xml" })).body,
    /musicBrainzId="33333333-/,
  );
  assert.equal(song.path, song.id);
  assert.deepEqual(song.artists, [
    {
      id: artist.id,
      name: "Canonical Artist",
      musicBrainzId: "11111111-1111-4111-8111-111111111111",
    },
  ]);

  assert.equal(
    responseJson(await request("star", { id: [song.id, album.id], artistId: artist.id })).status,
    "ok",
  );
  const starred = responseJson(await request("getStarred")).starred;
  assert.equal(starred.song[0]?.id, song.id);
  assert.equal(starred.album[0]?.id, album.id);
  assert.equal(starred.artist[0]?.id, artist.id);
  assert.equal(responseJson(await request("getStarred2")).starred2.song[0]?.id, song.id);
  assert.ok(starred.song[0].starred != null);
  assert.match(starred.song[0].starred, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(responseJson(await request("getSong", { id: song.id })).song.starred, /^\d{4}-/);
  assert.match(responseJson(await request("getAlbum", { id: album.id })).album.starred, /^\d{4}-/);
  assert.match(
    responseJson(await request("getArtist", { id: artist.id })).artist.starred,
    /^\d{4}-/,
  );
  assert.match(
    requireFixture(
      responseJson(await request("search3", { query: "Canonical" })).searchResult3.song[0],
    ).starred,
    /^\d{4}-/,
  );
  userOps.createUser("bob", hashPassword("bob-password"), "user");
  assert.deepEqual(
    responseJson(await request("getStarred", { u: "bob", p: "bob-password" })).starred,
    { album: [], artist: [], song: [] },
  );
  assert.equal(
    responseJson(await request("getSong", { id: song.id, u: "bob", p: "bob-password" })).song
      .starred,
    undefined,
  );
  assert.equal(
    responseJson(await request("unstar", { id: [song.id, album.id], artistId: artist.id })).status,
    "ok",
  );
  assert.deepEqual(responseJson(await request("getStarred")).starred, {
    album: [],
    artist: [],
    song: [],
  });
  assert.equal(responseJson(await request("getSong", { id: song.id })).song.starred, undefined);
  assert.equal(
    responseJson(await request("star", { id: [song.id, "song:missing"] })).error.code,
    70,
  );
  assert.deepEqual(responseJson(await request("getStarred")).starred, {
    album: [],
    artist: [],
    song: [],
  });

  const missingArtist = await request("getTopSongs", { artist: "   " });
  assert.equal(responseJson(missingArtist).error.code, 10);
});

test("serves custom library artwork through the advertised versioned cover ID", async () => {
  const albumRow = db
    .prepare<unknown[], { id: import("../../backend/db/rows.ts").LibraryAlbumsRow["id"] }>(
      "SELECT id FROM library_albums WHERE title = ?",
    )
    .get("Canonical Album");
  const image = await sharp({
    create: { width: 1200, height: 1200, channels: 3, background: { r: 10, g: 120, b: 240 } },
  })
    .png()
    .toBuffer();
  const before = responseJson(await request("getIndexes")).indexes.lastModified;
  let changedAfterSave = before;

  try {
    assert.ok(albumRow != null);
    await saveCustomArtworkUpload("album", albumRow.id, image, "image/png");
    const album = requireFixture(
      responseJson(await request("getAlbumList2", { type: "newest", size: 1 })).albumList2.album[0],
    );
    assert.match(album.coverArt, /^art-album:/);

    const artwork = await fetch(subsonicUrl("getCoverArt", { id: album.coverArt }));
    assert.equal(artwork.status, 200);
    assert.equal(artwork.headers.get("content-type"), "image/webp");
    const full = await sharp(Buffer.from(await artwork.arrayBuffer())).metadata();
    assert.equal(full.width, 1000);
    const thumbnail = await fetch(subsonicUrl("getCoverArt", { id: album.coverArt, size: "100" }));
    assert.equal(thumbnail.headers.get("content-type"), "image/webp");
    const small = await sharp(Buffer.from(await thumbnail.arrayBuffer())).metadata();
    assert.equal(small.width, 128);

    changedAfterSave = responseJson(await request("getIndexes")).indexes.lastModified;
    assert.ok(changedAfterSave > before);
  } finally {
    assert.ok(albumRow != null);
    await removeCustomArtwork("album", albumRow.id);
  }

  const resetAlbum = requireFixture(
    responseJson(await request("getAlbumList2", { type: "newest", size: 1 })).albumList2.album[0],
  );
  assert.doesNotMatch(resetAlbum.coverArt, /^art-album:/);
  assert.ok(responseJson(await request("getIndexes")).indexes.lastModified > changedAfterSave);
});

test("getIndexes reports star changes through lastModified", async () => {
  const artistId = requireFixture(
    requireFixture(responseJson(await request("getArtists")).artists.index[0]).artist[0],
  ).id;
  const indexesSince = async (ifModifiedSince: number) =>
    responseJson(await request("getIndexes", { ifModifiedSince })).indexes;
  const firstArtist = (indexes: SubsonicPayload["indexes"]) =>
    requireFixture(requireFixture(indexes.index[0]).artist[0]);

  const beforeStar = responseJson(await request("getIndexes")).indexes.lastModified;
  assert.equal(responseJson(await request("star", { artistId })).status, "ok");
  const starred = await indexesSince(beforeStar);
  assert.ok(starred.lastModified > beforeStar);
  assert.match(firstArtist(starred).starred, /^\d{4}-\d{2}-\d{2}T/);

  // Unstarring deletes the row, so the timestamp must still move forward, never back.
  assert.equal(responseJson(await request("unstar", { artistId })).status, "ok");
  const unstarred = await indexesSince(starred.lastModified);
  assert.ok(unstarred.lastModified > starred.lastModified);
  assert.equal(firstArtist(unstarred).starred, undefined);

  assert.equal((await indexesSince(unstarred.lastModified)).index, undefined);
});

test("serves artist images at signed URLs that need no credentials", async () => {
  const cover = path.join(path.dirname(fixturePath), "cover.jpg");
  await writeFile(
    cover,
    await sharp({
      create: { width: 24, height: 24, channels: 3, background: { r: 200, g: 40, b: 40 } },
    })
      .jpeg()
      .toBuffer(),
  );
  const artistRow = db
    .prepare<[], Pick<import("../../backend/db/rows.ts").LibraryArtistsRow, "id" | "mbid">>(
      "SELECT id, mbid FROM library_artists ORDER BY id LIMIT 1",
    )
    .get();
  assert.ok(artistRow != null);
  db.prepare("UPDATE library_artists SET mbid = NULL WHERE id = ?").run(artistRow.id);
  try {
    const artist = requireFixture(
      requireFixture(responseJson(await request("getArtists")).artists.index[0]).artist[0],
    );
    const signed = await fetch(artist.artistImageUrl);
    assert.equal(signed.status, 200);
    assert.match(signed.headers.get("content-type") ?? "", /^image\//);
    assert.ok((await signed.arrayBuffer()).byteLength > 0);

    const tampered = new URL(artist.artistImageUrl);
    const sig = tampered.searchParams.get("sig") ?? "";
    tampered.searchParams.set("sig", `${sig.startsWith("A") ? "B" : "A"}${sig.slice(1)}`);
    assert.equal((await fetch(tampered)).status, 404);
  } finally {
    db.prepare("UPDATE library_artists SET mbid = ? WHERE id = ?").run(
      artistRow.mbid,
      artistRow.id,
    );
    await rm(cover, { force: true });
  }
});

test("setRating keeps a rating per user and reports their average", async () => {
  const song = requireFixture(
    responseJson(await request("search3", { query: "Canonical Song" })).searchResult3.song[0],
  );
  const album = requireFixture(
    responseJson(await request("getAlbumList2", { type: "newest", size: 1 })).albumList2.album[0],
  );
  const artistId = album.artistId;
  const carol = userOps.createUser("rating-carol", hashPassword("password123"), "user");
  assert.ok(carol != null);
  const rate = (id: string, rating: number | string, u = "alice") =>
    request("setRating", { id, rating, u }).then(responseJson);
  const ratingOf = async (u = "alice") => {
    const { userRating, averageRating } = responseJson(
      await request("getSong", { id: song.id, u }),
    ).song;
    return { userRating, averageRating };
  };

  try {
    const before = responseJson(await request("getIndexes")).indexes.lastModified;
    assert.equal((await rate(song.id, 4)).status, "ok");
    assert.ok(responseJson(await request("getIndexes")).indexes.lastModified > before);
    assert.equal((await rate(song.id, 1, "rating-carol")).status, "ok");
    assert.deepEqual(await ratingOf(), { userRating: 4, averageRating: 2.5 });
    assert.deepEqual(await ratingOf("rating-carol"), { userRating: 1, averageRating: 2.5 });

    assert.equal((await rate(album.id, 5)).status, "ok");
    assert.equal(responseJson(await request("getAlbum", { id: album.id })).album.userRating, 5);
    assert.equal((await rate(artistId, 3)).status, "ok");
    assert.equal(
      responseJson(await request("getArtist", { id: artistId })).artist.averageRating,
      3,
    );

    assert.equal((await rate(song.id, 0)).status, "ok");
    assert.deepEqual(await ratingOf(), { userRating: undefined, averageRating: 1 });
    assert.equal((await rate(song.id, 6)).error.code, 0);
    assert.equal((await rate("song:missing", 3)).error.code, 70);
  } finally {
    db.prepare("DELETE FROM subsonic_ratings").run();
    userOps.deleteUser(carol.id);
  }
});

test("emits OpenSubsonic XML envelopes and elements", async () => {
  const userXml = await request("getUser", { f: "xml" });
  assert.match(
    userXml.body,
    /<subsonic-response xmlns="http:\/\/subsonic\.org\/restapi" status="ok" version="1\.16\.1" type="Aurral" serverVersion="[^"]+" openSubsonic="true">/,
  );
  assert.match(userXml.body, /videoConversionRole="false"/);
  assert.match(userXml.body, /<folder>1<\/folder>/);

  const foldersXml = await request("getMusicFolders", { f: "xml" });
  assert.match(foldersXml.body, /<musicFolder id="1" name="Aurral"\/>/);

  const artistsXml = await request("getArtists", { f: "xml" });
  assert.doesNotMatch(artistsXml.body, /<(?:albumArtists|genres)(?:\s|>)/);

  const artist = requireFixture(
    requireFixture(responseJson(await request("getArtists", { f: "json" })).artists.index[0])
      .artist[0],
  );
  const artistDetailXml = await request("getArtist", { f: "xml", id: artist.id });
  assert.doesNotMatch(artistDetailXml.body, /<(?:artists|albumArtists|genres)(?:\s|>)/);
  const artistInfoXml = await request("getArtistInfo2", { f: "xml", id: artist.id });
  assert.match(
    artistInfoXml.body,
    /<artistInfo2><musicBrainzId>[^<]+<\/musicBrainzId><lastFmUrl>[^<]+<\/lastFmUrl>/,
  );
  assert.match(artistInfoXml.body, /<largeImageUrl>[^<]+<\/largeImageUrl><\/artistInfo2>/);

  const album = requireFixture(
    responseJson(await request("getArtist", { f: "json", id: artist.id })).artist.album[0],
  );
  const albumXml = await request("getAlbum", { f: "xml", id: album.id });
  assert.doesNotMatch(albumXml.body, /<(?:artists|albumArtists|genres)(?:\s|>)/);

  const genresXml = await request("getGenres", { f: "xml" });
  assert.match(genresXml.body, /<genre albumCount="1" songCount="1">Rock<\/genre>/);

  const directoryXml = await request("getMusicDirectory", { f: "xml", id: "1" });
  assert.match(directoryXml.body, /<directory[^>]*id="1"[^>]*name="Aurral"/);
  assert.match(directoryXml.body, /parent="1"/);
});

test("searches library records and exposes flow entries as playlist items", async () => {
  const search = responseJson(await request("search3", { query: "Canonical" }));
  assert.equal(search.searchResult3.artist[0]?.name, "Canonical Artist");
  assert.equal(search.searchResult3.song[0]?.title, "Canonical Song");

  const playlists = responseJson(await request("getPlaylists"));
  const flow = playlists.playlists.playlist.find((entry) => entry.name === "Canonical Flow");
  assert.ok(flow);
  assert.equal(flow.coverArt, flow.id);
  const playlist = responseJson(await request("getPlaylist", { id: flow.id }));
  assert.equal(playlist.playlist.entry[0]?.title, "Flow Song");
  assert.equal(playlist.playlist.public, false);
  assert.equal(playlist.playlist.coverArt, flow.coverArt);
  const artwork = await request("getCoverArt", { id: flow.coverArt });
  assert.equal(artwork.response.status, 200);
  assert.equal(artwork.body, "flow-artwork");
});

test("gives a playlist a new cover id when its cover changes", async () => {
  const findFlow = async () => {
    const flow = responseJson(await request("getPlaylists")).playlists.playlist.find(
      (entry) => entry.name === "Canonical Flow",
    );
    assert.ok(flow);
    return flow;
  };
  const before = await findFlow();
  setPlaylistArtworkState(decodeURIComponent(before.id.slice("flow:".length)), {
    mode: "upload",
    artistKey: null,
    color: null,
    sourceUrl: null,
  });
  const after = await findFlow();
  assert.notEqual(after.coverArt, before.coverArt);
  assert.ok(Date.parse(after.changed) > Date.parse(before.changed));
  const detail = responseJson(await request("getPlaylist", { id: after.id })).playlist;
  assert.equal(detail.coverArt, after.coverArt);
  const artwork = await request("getCoverArt", { id: after.coverArt });
  assert.equal(artwork.body, "flow-artwork");
  assert.match(artwork.response.headers.get("cache-control") || "", /immutable/);
  assert.equal((await request("getCoverArt", { id: before.coverArt })).body, "flow-artwork");
});

test("accepts empty library searches from OpenSubsonic clients", async () => {
  const search = responseJson(
    await request("search3", {
      query: "",
      artistCount: 20,
      albumCount: 20,
      songCount: 20,
    }),
  );
  assert.equal(search.searchResult3.song[0]?.title, "Canonical Song");
  assert.equal(
    search.searchResult3.song.some((song) => song.title === "Unavailable Canonical Song"),
    false,
  );

  const quotedSearch = responseJson(
    await request("search3", {
      query: '""',
      artistOffset: 0,
      artistCount: 500,
      albumOffset: 0,
      albumCount: 0,
      songOffset: 0,
      songCount: 0,
    }),
  );
  assert.equal(quotedSearch.searchResult3.artist[0]?.name, "Canonical Artist");
  assert.deepEqual([...quotedSearch.searchResult3.album], []);
  assert.deepEqual([...quotedSearch.searchResult3.song], []);
});

test("exposes owned static playlists and keeps their entries playable", async () => {
  const playlists = responseJson(await request("getPlaylists")).playlists.playlist;
  const shared = playlists.find((entry) => entry.name === "Canonical Shared");
  assert.ok(shared);
  assert.equal(shared.songCount, 1);
  assert.equal(shared.coverArt, shared.id);

  const playlist = responseJson(await request("getPlaylist", { id: shared.id })).playlist;
  assert.match(playlist.created, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(playlist.changed, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(playlist.entry[0]?.title, "Flow Song");
  assert.match(playlist.entry[0].id, /^shared-song:/);
  const artwork = await request("getCoverArt", { id: shared.coverArt });
  assert.equal(artwork.response.status, 200);
  assert.equal(artwork.body, "shared-artwork");

  const pendingJobId = downloadTracker.addJob(
    {
      artistName: "Pending Artist",
      albumName: "Pending Album",
      trackName: "Pending Song",
      durationMs: 1000,
    },
    staticPlaylist.id,
  );
  assert.ok(pendingJobId != null);
  try {
    const refreshed = responseJson(await request("getPlaylist", { id: shared.id })).playlist;
    assert.equal(
      refreshed.entry.some((entry) => entry.title === "Pending Song"),
      false,
    );
  } finally {
    downloadTracker.removeJob(pendingJobId);
  }

  const song = responseJson(await request("getSong", { id: playlist.entry[0].id })).song;
  assert.equal(song.title, "Flow Song");
  assert.equal(song.parent, undefined);
  assert.equal(song.albumId, undefined);
  const stream = await request("stream", { id: song.id });
  assert.equal(stream.response.status, 200);
  assert.equal(stream.body, "0123456789");
});

test("returns library song ids for playlist entries that exist in the library", async () => {
  const playlist = responseJson(
    await request("getPlaylist", {
      id: `shared:${encodeURIComponent(libraryFavoritePlaylist.id)}`,
    }),
  ).playlist;
  assert.equal(playlist.entry.length, 1);
  assert.match(requireFixture(playlist.entry[0]).id, /^song:/);
  assert.equal(playlist.entry[0]?.title, "Canonical Song");
  assert.equal(playlist.entry[0]?.musicBrainzId, "33333333-3333-4333-8333-333333333333");
  const artistId = requireFixture(
    requireFixture(responseJson(await request("getArtists")).artists.index[0]).artist[0],
  ).id;
  const album = requireFixture(
    responseJson(await request("getArtist", { id: artistId })).artist.album[0],
  );
  const librarySong = requireFixture(
    responseJson(await request("getAlbum", { id: album.id })).album.song[0],
  );
  assert.equal(playlist.entry[0]?.id, librarySong.id);
  assert.equal(playlist.entry[0]?.parent, librarySong.parent);
  const stream = await request("stream", { id: playlist.entry[0].id });
  assert.equal(stream.response.status, 200);
});

test("does not expose another user's static playlist", async () => {
  userOps.createUser("bob", hashPassword("bob-password"), "user");
  const result = responseJson(
    await request("getPlaylist", {
      id: `shared:${encodeURIComponent(staticPlaylist.id)}`,
      u: "bob",
      p: "bob-password",
    }),
  );
  assert.deepEqual(result.error, { code: 70, message: "Requested data was not found" });
});

test("hides disabled flows from Subsonic clients", async () => {
  const playlists = responseJson(await request("getPlaylists")).playlists.playlist;
  assert.equal(
    playlists.some((entry) => entry.name === "Disabled Flow"),
    false,
  );
  assert.deepEqual(
    responseJson(await request("getPlaylist", { id: `flow:${disabledFlowId}` })).error,
    { code: 70, message: "Requested data was not found" },
  );
});

test("creates durable Subsonic playlists around one promoted library job", async () => {
  const flow = responseJson(await request("getPlaylists")).playlists.playlist.find(
    (entry) => entry.name === "Canonical Flow",
  );
  assert.ok(flow != null);
  const flowPlaylist = responseJson(await request("getPlaylist", { id: flow.id })).playlist;
  const flowSong = requireFixture(flowPlaylist.entry[0]);

  const firstCreate = responseJson(
    await request("createPlaylist", {
      name: "Subsonic Keep One",
      songId: flowSong.id,
    }),
  );
  const firstId = firstCreate.playlist.id;
  const first = await waitFor(async () => {
    const playlist = responseJson(await request("getPlaylist", { id: firstId })).playlist;
    return playlist.entry?.[0] ? playlist : null;
  });
  assert.equal(first.name, "Subsonic Keep One");
  const jobIdFromSong = (songId: string) =>
    decodeURIComponent(songId.slice("shared-song:".length)).split(":").at(-1);
  const canonicalJobId = jobIdFromSong(requireFixture(first.entry[0]).id);
  assert.ok(canonicalJobId != null);

  const secondCreate = responseJson(
    await request("createPlaylist", {
      name: "Subsonic Keep Two",
      songId: flowSong.id,
    }),
  );
  const second = await waitFor(async () => {
    const playlist = responseJson(
      await request("getPlaylist", { id: secondCreate.playlist.id }),
    ).playlist;
    return playlist.entry?.[0] ? playlist : null;
  });
  const secondAurralPlaylistId = decodeURIComponent(
    secondCreate.playlist.id.slice("shared:".length),
  );
  assert.equal(jobIdFromSong(requireFixture(second.entry[0]).id), canonicalJobId);

  await waitFor(
    () =>
      db
        .prepare<
          unknown[],
          { status: import("../../backend/db/rows.ts").DownloadJobsRow["status"] }
        >("SELECT status FROM download_jobs WHERE id = ?")
        .get(canonicalJobId)?.status === "done",
  );
  const firstReady = await waitFor(async () => {
    const result = responseJson(await request("getPlaylist", { id: first.id }));
    return result.playlist?.entry?.[0];
  });
  assert.equal(
    firstReady.id,
    requireFixture(responseJson(await request("getPlaylist", { id: first.id })).playlist.entry[0])
      .id,
  );
  const stream = await request("stream", { id: firstReady.id });
  assert.equal(stream.response.status, 200);
  assert.equal(stream.body, "0123456789");

  const libraryJobs = db
    .prepare<
      unknown[],
      {
        id: import("../../backend/db/rows.ts").DownloadJobsRow["id"];
        finalPath: import("../../backend/db/rows.ts").DownloadJobsRow["final_path"];
      }
    >(
      "SELECT id, final_path AS finalPath FROM download_jobs WHERE owner_type = ? AND track_name = ?",
    )
    .all("library", "Flow Song");
  assert.equal(libraryJobs.length, 1);

  const aurralPlaylistId = decodeURIComponent(firstId.slice("shared:".length));
  const playlistJobsApi = hc<typeof playlistJobs>(apiUrl(), signedIn()).playlists.jobs[
    ":playlistId"
  ];
  const jobsIn = async (playlistId: string) => {
    const response = await playlistJobsApi.$get({ param: { playlistId }, query: {} });
    assert.equal(response.status, 200);
    return response.json();
  };
  const aurralJobs = await jobsIn(aurralPlaylistId);
  assert.equal(aurralJobs.length, 1);
  assert.equal(aurralJobs[0]?.id, canonicalJobId);
  assert.equal(aurralJobs[0]?.playlistType, aurralPlaylistId);
  assert.equal(
    (await apiFetch(`/api/playlists/stream/${encodeURIComponent(canonicalJobId)}`)).status,
    200,
  );

  const removed = responseJson(
    await request("updatePlaylist", {
      playlistId: first.id,
      songIndexToRemove: "0",
    }),
  );
  assert.equal(removed.status, "ok");
  const secondEntry = requireFixture(
    responseJson(await request("getPlaylist", { id: second.id })).playlist.entry[0],
  );
  assert.equal((await request("stream", { id: secondEntry.id })).response.status, 200);
  const removeLibraryTrackResponse = await apiFetch(
    `/api/playlists/static-playlists/${encodeURIComponent(secondAurralPlaylistId)}/tracks/${encodeURIComponent(canonicalJobId)}`,
    { method: "DELETE" },
  );
  assert.equal(removeLibraryTrackResponse.status, 200);
  await waitFor(async () => ((await jobsIn(secondAurralPlaylistId)).length === 0 ? true : null));
  await stat(requireFixture(libraryJobs[0]).finalPath!);

  assert.equal(responseJson(await request("deletePlaylist", { id: second.id })).status, "ok");
  await stat(requireFixture(libraryJobs[0]).finalPath!);
});

test("failed Subsonic playlist creation rolls back its playlist and jobs", async () => {
  const librarySong = requireFixture(
    responseJson(await request("search3", { query: "Canonical Song" })).searchResult3.song[0],
  );
  const user = userOps.getUserByUsername("alice");
  const jobIds = () => downloadTracker.getAll().map((job) => job.id);
  const jobsBefore = jobIds();
  const originalUpdate = flowPlaylistConfig.updateStaticPlaylist;
  flowPlaylistConfig.updateStaticPlaylist = () => null;
  try {
    assert.equal(
      await createSubsonicPlaylist(user, {
        name: "Failed Subsonic Playlist",
        songIds: [librarySong.id],
      }),
      null,
    );
    assert.equal(
      flowPlaylistConfig
        .getStaticPlaylistsForUser(user)
        .some((playlist) => playlist.name === "Failed Subsonic Playlist"),
      false,
    );
    assert.deepEqual(jobIds(), jobsBefore);
  } finally {
    flowPlaylistConfig.updateStaticPlaylist = originalUpdate;
  }
});

test("playlist detail and list report its owner's saved description", async () => {
  userOps.createUser("playlist-owner", hashPassword("owner-password"), "user", {
    accessPlaylists: true,
  });
  const credentials = { u: "playlist-owner", p: "owner-password" };
  const created = responseJson(
    await request("createPlaylist", { ...credentials, name: "Owner Description" }),
  ).playlist;
  assert.ok(created);
  assert.equal(
    responseJson(
      await request("updatePlaylist", {
        ...credentials,
        playlistId: created.id,
        comment: "Saved description",
      }),
    ).status,
    "ok",
  );
  const detail = responseJson(await request("getPlaylist", { id: created.id })).playlist;
  assert.equal(detail.owner, "playlist-owner");
  assert.equal(detail.comment, "Saved description");
  const listedFor = async (user = {}) =>
    responseJson(await request("getPlaylists", user)).playlists.playlist.find(
      (playlist) => playlist.id === created.id,
    );
  assert.equal(await listedFor(), undefined, "an admin's list leaves out other people's playlists");
  const listed = await listedFor(credentials);
  assert.ok(listed != null);
  assert.equal(listed.owner, "playlist-owner");
  assert.ok(listed != null);
  assert.equal(listed.comment, "Saved description");
  assert.equal(
    responseJson(await request("deletePlaylist", { ...credentials, id: created.id })).status,
    "ok",
  );
});

test("createPlaylist replaces songs in order and supports an empty replacement", async () => {
  const flow = responseJson(await request("getPlaylists")).playlists.playlist.find(
    (playlist) => playlist.name === "Canonical Flow",
  );
  assert.ok(flow != null);
  const flowSong = requireFixture(
    responseJson(await request("getPlaylist", { id: flow.id })).playlist.entry[0],
  );
  const librarySong = requireFixture(
    responseJson(await request("search3", { query: "Canonical Song" })).searchResult3.song[0],
  );
  const created = responseJson(
    await request("createPlaylist", { name: "Replace Songs", songId: librarySong.id }),
  ).playlist;
  const replaced = responseJson(
    await request("createPlaylist", {
      playlistId: created.id,
      name: "Reordered Songs",
      songId: [flowSong.id, librarySong.id],
    }),
  ).playlist;
  assert.equal(replaced.name, "Reordered Songs");
  assert.deepEqual(
    replaced.entry.map((song) => song.title),
    ["Flow Song", "Canonical Song"],
  );
  const invalid = responseJson(
    await request("createPlaylist", { playlistId: created.id, songId: "song:missing" }),
  );
  assert.equal(invalid.error.code, 70);
  assert.deepEqual(
    responseJson(await request("getPlaylist", { id: created.id })).playlist.entry.map(
      (song) => song.title,
    ),
    ["Flow Song", "Canonical Song"],
  );
  const empty = responseJson(await request("createPlaylist", { playlistId: created.id })).playlist;
  assert.deepEqual([...empty.entry], []);
  assert.equal(responseJson(await request("deletePlaylist", { id: created.id })).status, "ok");
});

test("favoriting a Flow track keeps it in the Library", async () => {
  const flow = responseJson(await request("getPlaylists")).playlists.playlist.find(
    (entry) => entry.name === "Favorite Toggle Flow",
  );
  assert.ok(flow != null);
  const entry = requireFixture(
    responseJson(await request("getPlaylist", { id: flow.id })).playlist.entry[0],
  );

  assert.equal(responseJson(await request("star", { id: entry.id })).status, "ok");
  const starredEntry = requireFixture(responseJson(await request("getStarred")).starred.song[0]);
  assert.equal(starredEntry.id, entry.id);
  assert.match(String(starredEntry.starred), /^\d{4}-\d{2}-\d{2}T/);
  const autoKeepJob = db
    .prepare<unknown[], { id: import("../../backend/db/rows.ts").DownloadJobsRow["id"] }>(
      "SELECT id FROM download_jobs WHERE owner_type = ? AND track_name = ? LIMIT 1",
    )
    .get("library", "Favorite Song");
  assert.ok(autoKeepJob?.id != null);
  downloadTracker.removeJob(autoKeepJob.id);
  assert.equal(responseJson(await request("unstar", { id: entry.id })).status, "ok");
  assert.equal(
    requireFixture(responseJson(await request("getPlaylist", { id: flow.id })).playlist.entry[0])
      .starred,
    undefined,
  );
});

test("favoriting a synced playlist track keeps it when the source removes it", async () => {
  const playlist = syncedFavoritePlaylist;
  const jobId = requireFixture(syncedFavoriteSourceJobId);
  const originalStart = downloadWorker.start;
  try {
    downloadWorker.start = async () => {};
    const songId = `shared-song:${encodeURIComponent(`${playlist.id}:${jobId}`)}`;
    assert.equal(await star(userOps.getUserByUsername("alice"), songId), true);
    assert.equal(downloadTracker.getJob(jobId)?.startedByPlaylist, null);

    await updateStaticPlaylist({
      playlistId: playlist.id,
      tracks: [],
      hasTracksUpdate: true,
      hasImportSourceUpdate: true,
      importSource: {
        ...playlist.importSource,
        lastSyncAt: Date.now(),
        lastSyncTrackCount: 0,
      },
      mergeImportSource: true,
    });

    assert.equal(downloadTracker.getJob(jobId)?.status, "done");
    await stat(syncedFavoriteSourcePath);
  } finally {
    downloadWorker.start = originalStart;
    flowPlaylistConfig.deleteStaticPlaylist(playlist.id);
  }
});

test("playlist favorites resolve to the owned library track", async () => {
  const playlistSongId = `shared-song:${encodeURIComponent(`${libraryFavoritePlaylist.id}:${libraryFavoriteJobId}`)}`;
  let librarySongId = "";
  try {
    assert.equal(responseJson(await request("star", { id: playlistSongId })).status, "ok");

    const libraryApi = hc<typeof library>(apiUrl(), signedIn()).library;
    const favorites = await (await libraryApi.favorites.$get()).json();
    assert.deepEqual(
      favorites.library.tracks.map((track) => track.title),
      ["Canonical Song"],
    );
    assert.equal(
      favorites.songIds.some((id) => /^song:/.test(id)),
      true,
    );

    const album = requireFixture(
      responseJson(
        await request("getArtist", {
          id: requireFixture(
            requireFixture(responseJson(await request("getArtists")).artists.index[0]).artist[0],
          ).id,
        }),
      ).artist.album[0],
    );
    librarySongId = requireFixture(
      responseJson(await request("getAlbum", { id: album.id })).album.song[0],
    ).id;
    const pageResponse = await libraryApi.$get({
      query: { kind: "tracks", page: "1", pageSize: "100", availableOnly: "true" },
    });
    assert.equal(pageResponse.status, 200);
    const page = await pageResponse.json();
    assert.ok(page.kind === "tracks" && "items" in page);
    assert.equal(
      requireFixture(page.items.find((track) => track.title === "Canonical Song")).userFavorite,
      true,
    );

    assert.equal(responseJson(await request("unstar", { id: librarySongId })).status, "ok");
    assert.equal(
      responseJson(await request("getStarred")).starred.song.some(
        (song) => song.id === librarySongId,
      ),
      false,
    );
  } finally {
    await request("unstar", { id: [playlistSongId, librarySongId].filter(Boolean) });
  }
});

test("library song responses agree on the earliest star date and order by it", async () => {
  const user = userOps.getUserByUsername("alice");
  assert.ok(user != null);
  const playlistSongKey = `${libraryFavoritePlaylist.id}:${libraryFavoriteJobId}`;
  const song = requireFixture(
    responseJson(await request("search3", { query: "Canonical Song" })).searchResult3.song[0],
  );
  const songKey = decodeURIComponent(song.id.slice("song:".length));
  const flow = requireFixture(
    responseJson(await request("getPlaylists")).playlists.playlist.find(
      (entry: { name: string }) => entry.name === "Favorite Toggle Flow",
    ),
  );
  const between = requireFixture(
    responseJson(await request("getPlaylist", { id: flow.id })).playlist.entry[0],
  );
  const separator = between.id.indexOf(":");
  const betweenKind = between.id.slice(0, separator);
  const betweenKey = decodeURIComponent(between.id.slice(separator + 1));
  const betweenStar = db.prepare<[number, string, string], { created_at: number }>(
    "SELECT created_at FROM subsonic_stars WHERE user_id = ? AND entity_kind = ? AND entity_key = ?",
  );
  const betweenStarredAt = betweenStar.get(user.id, betweenKind, betweenKey)?.created_at;
  const insertStar = db.prepare(
    "INSERT INTO subsonic_stars (user_id, entity_kind, entity_key, created_at) VALUES (?, ?, ?, ?)",
  );
  try {
    insertStar.run(user.id, "song", songKey, 1000);
    db.prepare(
      "INSERT INTO subsonic_stars (user_id, entity_kind, entity_key, created_at) VALUES (?, ?, ?, 1500) ON CONFLICT DO UPDATE SET created_at = 1500",
    ).run(user.id, betweenKind, betweenKey);
    insertStar.run(user.id, "shared-song", playlistSongKey, 2000);
    const songs: { id: string; starred: string }[] = responseJson(await request("getStarred"))
      .starred.song;
    const starred = requireFixture(songs.find((entry) => entry.id === song.id));
    const direct = responseJson(await request("getSong", { id: song.id })).song;
    assert.equal(starred.starred, new Date(1000).toISOString());
    assert.equal(direct.starred, starred.starred);
    const position = (id: string) => songs.findIndex((entry) => entry.id === id);
    assert.ok(position(between.id) < position(song.id));
  } finally {
    db.prepare(
      "DELETE FROM subsonic_stars WHERE user_id = ? AND entity_kind = ? AND entity_key = ?",
    ).run(user.id, betweenKind, betweenKey);
    if (betweenStarredAt !== undefined) {
      insertStar.run(user.id, betweenKind, betweenKey, betweenStarredAt);
    }
    db.prepare(
      "DELETE FROM subsonic_stars WHERE user_id = ? AND entity_kind = ? AND entity_key = ?",
    ).run(user.id, "song", songKey);
    db.prepare(
      "DELETE FROM subsonic_stars WHERE user_id = ? AND entity_kind = ? AND entity_key = ?",
    ).run(user.id, "shared-song", playlistSongKey);
  }
});

test("streams library files with full and range responses", async () => {
  const artist = requireFixture(
    requireFixture(responseJson(await request("getArtists")).artists.index[0]).artist[0],
  );
  const album = requireFixture(
    responseJson(await request("getArtist", { id: artist.id })).artist.album[0],
  );
  const song = requireFixture(
    responseJson(await request("getAlbum", { id: album.id })).album.song[0],
  );

  const full = await request("stream", { id: song.id });
  assert.equal(full.response.status, 200);
  assert.equal(full.contentType, "audio/flac");
  assert.equal(full.body, "0123456789");
  assert.equal(full.response.headers.get("accept-ranges"), "bytes");

  const range = await request("stream", { id: song.id }, { headers: { Range: "bytes=3-5" } });
  assert.equal(range.response.status, 206);
  assert.equal(range.body, "345");
  assert.equal(range.response.headers.get("content-range"), "bytes 3-5/10");

  const suffix = await request("stream", { id: song.id }, { headers: { Range: "bytes=-3" } });
  assert.equal(suffix.response.status, 206);
  assert.equal(suffix.body, "789");

  const invalid = await request("stream", { id: song.id }, { headers: { Range: "not-a-range" } });
  assert.equal(invalid.response.status, 200);
  assert.equal(invalid.body, "0123456789");

  const unsatisfiable = await request(
    "stream",
    { id: song.id },
    { headers: { Range: "bytes=99-" } },
  );
  assert.equal(unsatisfiable.response.status, 416);
});

test("each album copy of a recording streams its own file and records plays on the recording", async () => {
  const original = requireFixture(
    responseJson(await request("search3", { query: "Canonical Song" })).searchResult3.song[0],
  );
  const key = decodeURIComponent(original.id.slice("song:".length));
  const copyPath = path.join(fixtureRoot, "Canonical Artist", "Best Of", "07 Canonical Song.flac");
  await mkdir(path.dirname(copyPath), { recursive: true });
  await writeFile(copyPath, "compilation");
  await writeFile(copyPath.replace(/flac$/, "lrc"), "compilation words");
  const now = Date.now();
  const track = requireFixture(
    db
      .prepare<[string], { id: number }>("SELECT id FROM library_tracks WHERE identity_key = ?")
      .get(key),
  );
  const album = requireFixture(
    db
      .prepare<[number, number], { id: number }>(
        `INSERT INTO library_albums (identity_key, artist_id, title, created_at, updated_at)
         SELECT 'canonical:best-of', artist_id, 'Best Of', ?, ? FROM library_albums
         WHERE title = 'Canonical Album' RETURNING id`,
      )
      .get(now, now),
  );
  try {
    db.prepare(
      `INSERT INTO library_album_tracks (album_id, track_id, disc_number, track_number, created_at)
       VALUES (?, ?, 1, 7, ?)`,
    ).run(album.id, track.id, now);
    db.prepare(
      `INSERT INTO library_media_files
         (track_id, album_id, source, path, format, available, created_at, updated_at)
       VALUES (?, ?, 'readonly', ?, 'flac', 1, ?, ?)`,
    ).run(track.id, album.id, copyPath, now, now);
    const albumId = "album:canonical:best-of";
    const copy = requireFixture(
      responseJson(await request("getAlbum", { id: albumId })).album.song[0],
    );
    assert.equal(copy.id, `album-song:${album.id}:${key}`);
    assert.deepEqual(responseJson(await request("getMusicDirectory", { id: albumId })).directory, {
      id: albumId,
      name: "Best Of",
      child: [copy],
    });
    for (const [song, body, albumName] of [
      [original, "0123456789", "Canonical Album"],
      [copy, "compilation", "Best Of"],
    ] as const) {
      for (const id of [song.id, encodeURIComponent(song.id)]) {
        assert.equal((await request("stream", { id })).body, body);
        assert.equal((await request("download", { id })).body, body);
        assert.deepEqual(responseJson(await request("getSong", { id })).song, song);
        assert.equal(song.album, albumName);
      }
    }
    assert.deepEqual(
      responseJson(await request("getLyricsBySongId", { id: copy.id })).lyricsList
        .structuredLyrics[0]?.line,
      [{ value: "compilation words" }],
    );
    const scrobbled = { id: [original.id, copy.id], submission: "true" };
    assert.equal(responseJson(await request("scrobble", scrobbled)).status, "ok");
    assert.deepEqual(
      db
        .prepare("SELECT track_id, album FROM play_events WHERE source = 'subsonic' ORDER BY id")
        .all(),
      [
        { track_id: original.id, album: "Canonical Album" },
        { track_id: original.id, album: "Best Of" },
      ],
    );
  } finally {
    db.prepare("DELETE FROM play_events").run();
    db.prepare("DELETE FROM library_media_files WHERE path = ?").run(copyPath);
    db.prepare("DELETE FROM library_album_tracks WHERE album_id = ?").run(album.id);
    db.prepare("DELETE FROM library_albums WHERE id = ?").run(album.id);
    await rm(path.dirname(copyPath), { recursive: true, force: true });
  }
});

test("streams library files through the authenticated native route", async () => {
  const headers = { Authorization: `Bearer ${await signIn()}` };
  const canonical = await fetch(
    `http://127.0.0.1:${aurral.port}/api/library?source=readonly&availableOnly=true&kind=tracks&page=1&pageSize=100`,
    { headers },
  );
  const {
    tracks: [track],
  } = v.parse(
    v.object({
      tracks: v.tuple([
        v.object({ id: v.number(), albums: v.tuple([v.object({ albumId: v.number() })]) }),
      ]),
    }),
    await canonical.json(),
  );
  const streamPath = `/library/stream/${track.albums[0].albumId}/${track.id}`;
  const stream = await fetch(`http://127.0.0.1:${aurral.port}/api${streamPath}`, { headers });
  assert.equal(stream.status, 200);
  assert.equal(stream.headers.get("content-type"), "audio/flac");
  assert.equal(await stream.text(), "0123456789");

  const unauthorized = await fetch(`http://127.0.0.1:${aurral.port}/api${streamPath}`);
  assert.equal(unauthorized.status, 401);
});

test("streams held FLAC previews with the registered audio type", async () => {
  const response = await apiFetch(`/api/playlists/staging-stream/${heldJobId}`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "audio/flac");
  assert.equal(await response.text(), "0123456789");
});

test("updatePlaylist reports flows as read-only and leaves them unchanged", async () => {
  const flow = responseJson(await request("getPlaylists")).playlists.playlist.find(
    (playlist) => playlist.name === "Canonical Flow",
  );
  assert.ok(flow != null);
  const entryIds = async () =>
    responseJson(await request("getPlaylist", { id: flow.id })).playlist.entry.map(
      (song) => song.id,
    );
  const before = await entryIds();
  assert.ok(before.length > 0);

  assert.ok(flow != null);
  const result = responseJson(
    await request("updatePlaylist", { playlistId: flow.id, songIndexToRemove: "0" }),
  );

  assert.equal(result.status, "failed");
  assert.equal(result.error.code, 50);
  assert.deepEqual(await entryIds(), before);
});

test("updatePlaylist rejects song indexes the playlist does not have and changes nothing", async () => {
  const id = `shared:${encodeURIComponent(editablePlaylist.id)}`;
  const titles = async () =>
    responseJson(await request("getPlaylist", { id })).playlist.entry.map((song) => song.title);
  assert.deepEqual(await titles(), ["Canonical Song", "Kept Song", "Removed Song"]);

  for (const songIndexToRemove of [["0", "3"], "first"]) {
    const result = responseJson(
      await request("updatePlaylist", { playlistId: id, songIndexToRemove }),
    );
    assert.equal(result.error?.code, 70);
  }

  assert.deepEqual(await titles(), ["Canonical Song", "Kept Song", "Removed Song"]);
});

test("updatePlaylist removes the songs at the positions getPlaylist returned and keeps their files", async () => {
  const id = `shared:${encodeURIComponent(editablePlaylist.id)}`;
  const entries = async () => responseJson(await request("getPlaylist", { id })).playlist.entry;
  const before = await entries();
  assert.deepEqual(
    before.map((song) => song.title),
    ["Canonical Song", "Kept Song", "Removed Song"],
  );

  const removed = responseJson(
    await request("updatePlaylist", {
      playlistId: id,
      name: "Editable Playlist",
      songIndexToRemove: ["0", "2"],
    }),
  );
  assert.equal(removed.status, "ok");
  const afterRemoval = await entries();
  assert.deepEqual(
    afterRemoval.map((song) => song.title),
    ["Kept Song"],
  );
  const jobsResponse = await apiFetch(
    `/api/playlists/jobs/${encodeURIComponent(editablePlaylist.id)}`,
  );
  assert.deepEqual(
    ((await jobsResponse.json()) as { trackName: string }[]).map((job) => job.trackName),
    ["Still Downloading", "Kept Song"],
  );
  for (const filePath of [fixturePath, editableRemovedPath]) await stat(filePath);

  const replaced = responseJson(
    await request("updatePlaylist", {
      playlistId: id,
      songIndexToRemove: "0",
      songIdToAdd: [requireFixture(before[0]).id, requireFixture(afterRemoval[0]).id],
    }),
  );
  assert.equal(replaced.status, "ok");
  const after = await entries();
  assert.deepEqual(
    after.map((song) => song.title),
    ["Canonical Song", "Kept Song"],
  );
  for (const song of after) {
    assert.equal((await request("stream", { id: song.id })).response.status, 200);
  }
  const cleared = responseJson(
    await request("updatePlaylist", { playlistId: id, songIndexToRemove: ["0", "1"] }),
  );
  assert.equal(cleared.status, "ok");
  assert.deepEqual(await entries(), []);
  const readded = responseJson(
    await request("updatePlaylist", { playlistId: id, songIdToAdd: after.map((song) => song.id) }),
  );
  assert.equal(readded.status, "ok");
  const restored = await entries();
  assert.deepEqual(
    restored.map((song) => song.title),
    ["Canonical Song", "Kept Song"],
  );
  for (const song of after) {
    assert.equal((await request("stream", { id: song.id })).response.status, 200);
  }
  await stat(editableKeptPath);
});

test("updatePlaylist lets a client drop duplicate copies and then replace the playlist", async () => {
  const id = `shared:${encodeURIComponent(doubledPlaylist.id)}`;
  const entries = async () => responseJson(await request("getPlaylist", { id })).playlist.entry;
  const doubled = await entries();
  assert.deepEqual(doubled.map((song) => song.title).sort(), [
    "Doubled One",
    "Doubled One",
    "Doubled Two",
    "Doubled Two",
  ]);

  const deduplicated = responseJson(
    await request("updatePlaylist", { playlistId: id, songIndexToRemove: ["0", "1"] }),
  );
  assert.equal(deduplicated.status, "ok");
  const remaining = await entries();
  assert.deepEqual(
    remaining.map((song) => song.id),
    doubled.slice(2).map((song) => song.id),
  );

  const cleared = responseJson(
    await request("updatePlaylist", { playlistId: id, songIndexToRemove: ["0", "1"] }),
  );
  assert.equal(cleared.status, "ok");
  assert.deepEqual(await entries(), []);

  const refilled = responseJson(
    await request("updatePlaylist", {
      playlistId: id,
      songIdToAdd: [requireFixture(remaining[1]).id, requireFixture(remaining[0]).id],
    }),
  );
  assert.equal(refilled.status, "ok");
  const after = await entries();
  assert.deepEqual(
    after.map((song) => song.title),
    [requireFixture(remaining[1]).title, requireFixture(remaining[0]).title],
  );
  for (const song of after) {
    assert.equal((await request("stream", { id: song.id })).response.status, 200);
  }
  for (const filePath of doubledPaths) await stat(filePath);
});

test("returns missing files and stale IDs without exposing filesystem paths", async () => {
  const artist = requireFixture(
    requireFixture(responseJson(await request("getArtists")).artists.index[0]).artist[0],
  );
  const album = requireFixture(
    responseJson(await request("getArtist", { id: artist.id })).artist.album[0],
  );
  const song = requireFixture(
    responseJson(await request("getAlbum", { id: album.id })).album.song[0],
  );
  const missingPath = fixturePath.replace(/\.[^.]+$/, ".missing$&");
  const movePath = db.prepare("UPDATE library_media_files SET path = ? WHERE path = ?");
  movePath.run(missingPath, fixturePath);
  try {
    const missing = await request("stream", { id: song.id });
    assert.equal(missing.response.status, 404);
    assert.match(missing.contentType, /^text\/plain/);
    assert.equal(missing.body.includes(missingPath), false);

    const stale = await request("getSong", { id: "song:missing-identity" });
    assert.equal(responseJson(stale).error.code, 70);
    assert.equal(stale.body.includes(fixturePath), false);
  } finally {
    movePath.run(fixturePath, missingPath);
  }
});

test("keeps library protocol IDs and flow entries after restart", async () => {
  const before = requireFixture(
    requireFixture(responseJson(await request("getArtists")).artists.index[0]).artist[0],
  ).id;
  await aurral.stop();
  aurral = await startServerProcess();
  const after = requireFixture(
    requireFixture(responseJson(await request("getArtists")).artists.index[0]).artist[0],
  ).id;
  assert.equal(after, before);
  assert.equal(
    responseJson(await request("getPlaylists")).playlists.playlist[0]?.name,
    "Canonical Flow",
  );
});

test("serves library album artwork from the album's own files", async () => {
  const sidecar = path.join(path.dirname(fixturePath), "cover.png");
  await sharp({ create: { width: 24, height: 24, channels: 3, background: "red" } })
    .png()
    .toFile(sidecar);
  try {
    const album = requireFixture(
      responseJson(await request("getAlbumList2", { type: "newest", size: 1 })).albumList2.album[0],
    );
    const result = await fetch(subsonicUrl("getCoverArt", { id: album.coverArt }));
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("content-type"), "image/webp");
    assert.equal(result.headers.get("cache-control"), "private, max-age=86400");
  } finally {
    await rm(sidecar);
  }
});

test("resolves playlist release-group artwork without a library album row", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () =>
    new Response(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      ),
      { headers: { "content-type": "image/png" } },
    );
  try {
    const cached = await warmImageProxy("https://images.example/playlist.webp");
    const releaseGroupId = "44444444-4444-4444-8444-444444444444";
    dbOps.setImage(`rg:${releaseGroupId}`, cached.localUrl);

    const artwork = await resolveArtworkUrl(
      `album:${encodeURIComponent(`release-group:${releaseGroupId}`)}`,
    );
    const libraryArtwork = await warmImageProxy(cached.localUrl, "library");
    assert.equal(artwork, libraryArtwork.localUrl);
  } finally {
    global.fetch = originalFetch;
  }
});

test("repairs repeated and form-posted IDs in playlists, favorites, and play queues", async () => {
  const song = requireFixture(
    responseJson(await request("search3", { query: "Canonical Song" })).searchResult3.song[0],
  );
  const encoded = encodeURIComponent(song.id);
  const libraryJobs = db.prepare<[], { id: string }>(
    "SELECT id FROM download_jobs WHERE owner_type = 'library'",
  );
  const priorJobs = new Set(libraryJobs.all().map((job) => job.id));
  const name = "shared%3Aplaylist%20name";
  const created = responseJson(
    await request("createPlaylist", { name, songId: [encoded, encoded] }),
  ).playlist;
  try {
    assert.equal(created.name, name);
    assert.equal(created.entry.length, 1);
    await request("createPlaylist", { playlistId: created.id });
    const updated = responseJson(
      await request("updatePlaylist", {
        playlistId: encodeURIComponent(created.id),
        songIdToAdd: [encoded, encoded],
      }),
    );
    assert.equal(updated.status, "ok");
    assert.equal(
      responseJson(await request("getPlaylist", { id: created.id })).playlist.entry.length,
      1,
    );
    const replaced = responseJson(
      await request("createPlaylist", {
        playlistId: encodeURIComponent(created.id),
        songId: encoded,
      }),
    ).playlist;
    assert.equal(replaced.entry.length, 1);
    const body = new URLSearchParams({ current: encoded });
    body.append("id", encoded);
    body.append("id", song.id);
    assert.equal(
      responseJson(await request("savePlayQueue", {}, { method: "POST", body })).status,
      "ok",
    );
    const queue = responseJson(await request("getPlayQueue")).playQueue;
    assert.deepEqual(
      queue.entry.map((entry) => entry.id),
      [song.id, song.id],
    );
    assert.equal(queue.current, song.id);
    assert.equal(
      responseJson(
        await request("star", {
          albumId: encodeURIComponent(song.albumId),
          artistId: encodeURIComponent(song.artistId),
        }),
      ).status,
      "ok",
    );
    const starred = responseJson(await request("getStarred2")).starred2;
    assert.ok(starred.album.some((entry) => entry.id === song.albumId));
    assert.ok(starred.artist.some((entry) => entry.id === song.artistId));
  } finally {
    await request("unstar", { albumId: song.albumId, artistId: song.artistId });
    await request("savePlayQueue");
    await request("deletePlaylist", { id: encodeURIComponent(created.id) });
    for (const job of libraryJobs.all()) {
      if (!priorJobs.has(job.id)) downloadTracker.removeJob(job.id);
    }
  }
});

test("getScanStatus reports playable track count and startScan triggers a scan", async () => {
  const { getLibraryTrackCount } = await import("../../backend/services/libraryQueryService.ts");
  const { clearScheduledLibraryScan } = await import("../../backend/services/libraryScanWorker.ts");
  const expectedCount = getLibraryTrackCount({ availableOnly: true });
  assert.ok(expectedCount > 0);

  const artist = db
    .prepare<[], { id: number }>("SELECT id FROM library_artists ORDER BY id LIMIT 1")
    .get();
  const album = db
    .prepare<[], { id: number }>("SELECT id FROM library_albums ORDER BY id LIMIT 1")
    .get();
  assert.ok(artist && album);
  const metadataOnlyTrack = db
    .prepare<[string, string, string, number, number], { id: number }>(
      `INSERT INTO library_tracks (identity_key, title, artist_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?) RETURNING id`,
    )
    .get("scan-status:metadata-only", "Metadata Only Song", "Canonical Artist", 1, 1);
  assert.ok(metadataOnlyTrack);
  db.prepare(
    `INSERT INTO library_album_tracks (album_id, track_id, disc_number, track_number, created_at)
     VALUES (?, ?, 1, 99, 1)`,
  ).run(album.id, metadataOnlyTrack.id);

  clearScheduledLibraryScan();
  db.prepare("DELETE FROM jobs WHERE queue = 'library-scan'").run();

  try {
    const idle = responseJson(await request("getScanStatus")).scanStatus;
    assert.equal(idle.scanning, false);
    assert.equal(idle.count, expectedCount);

    const idleXml = (await request("getScanStatus", { f: "xml" })).body;
    assert.match(idleXml, new RegExp(`<scanStatus scanning="false" count="${expectedCount}"/>`));

    const started = responseJson(await request("startScan")).scanStatus;
    assert.equal(started.scanning, true);
    assert.equal(typeof started.count, "number");
    const startedXml = (await request("startScan", { f: "xml" })).body;
    assert.match(startedXml, /<scanStatus scanning="true" count="\d+"\/>/);
  } finally {
    db.prepare("DELETE FROM library_tracks WHERE id = ?").run(metadataOnlyTrack.id);
    clearScheduledLibraryScan();
    db.prepare("DELETE FROM jobs WHERE queue = 'library-scan'").run();
  }
});

test("getAlbumInfo and getAlbumInfo2 serve cached notes and signed album artwork URLs", async () => {
  const { getMetadataBaseUrl } =
    await import("../../backend/services/providers/metadataProvider.ts");
  const album = requireFixture(
    responseJson(await request("getAlbumList2", { type: "newest", size: 1 })).albumList2.album[0],
  );
  const albumDetail = responseJson(await request("getAlbum", { id: album.id })).album;
  const song = requireFixture(albumDetail.song[0]);
  const cover = path.join(path.dirname(fixturePath), "cover.jpg");
  await writeFile(
    cover,
    await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 20, g: 40, b: 80 } },
    })
      .jpeg()
      .toBuffer(),
  );
  const rgMbid = "22222222-2222-4222-8222-222222222222";
  const cacheKey = `${getMetadataBaseUrl()}/v1/album/${rgMbid}:{}`;
  await dbOps.setMetadataResponseAsync(cacheKey, {
    value: { id: rgMbid, title: album.name, overview: "Album overview from cache." },
    freshUntil: Date.now() + 3_600_000,
    staleUntil: Date.now() + 7_200_000,
  });
  try {
    const info = responseJson(await request("getAlbumInfo", { id: song.id })).albumInfo;
    const info2 = responseJson(await request("getAlbumInfo2", { id: album.id })).albumInfo;
    assert.deepEqual(info, info2);
    assert.equal(info2.notes, "Album overview from cache.");
    assert.equal(info2.musicBrainzId, "22222222-2222-4222-8222-222222222222");
    assert.equal(info2.lastFmUrl, "https://www.last.fm/music/Canonical%20Artist/Canonical%20Album");

    const xml = (await request("getAlbumInfo2", { id: album.id, f: "xml" })).body;
    assert.match(
      xml,
      /<albumInfo><notes>Album overview from cache\.<\/notes><musicBrainzId>22222222-2222-4222-8222-222222222222<\/musicBrainzId><lastFmUrl>https:\/\/www\.last\.fm\/music\/Canonical%20Artist\/Canonical%20Album<\/lastFmUrl><smallImageUrl>.*<\/smallImageUrl><mediumImageUrl>.*<\/mediumImageUrl><largeImageUrl>.*<\/largeImageUrl><\/albumInfo>/,
    );

    assert.ok(info2.largeImageUrl);
    const signed = await fetch(info2.largeImageUrl);
    assert.equal(signed.status, 200);
    assert.match(signed.headers.get("content-type") ?? "", /^image\//);
    assert.ok((await signed.arrayBuffer()).byteLength > 0);

    const tampered = new URL(info2.largeImageUrl);
    const sig = tampered.searchParams.get("sig") ?? "";
    tampered.searchParams.set("sig", `${sig.startsWith("A") ? "B" : "A"}${sig.slice(1)}`);
    assert.equal((await fetch(tampered)).status, 404);
  } finally {
    db.prepare("DELETE FROM metadata_response_cache WHERE cache_key = ?").run(cacheKey);
    await rm(cover, { force: true });
  }
});

test("scrobble updates per-user playCount and played and song responses expose replayGain", async () => {
  const listener = userOps.createUser("subsonic-play-user", hashPassword("password123"), "user");
  const other = userOps.createUser("subsonic-other-user", hashPassword("password123"), "user");
  assert.ok(listener && other);
  const song = requireFixture(
    responseJson(await request("search3", { query: "Canonical Song", u: listener.username }))
      .searchResult3.song[0],
  );
  assert.equal(song.playCount, undefined);
  assert.equal(song.played, undefined);

  const playTime = Date.UTC(2026, 5, 1, 14, 0, 0);
  const prevMedia = db
    .prepare<[string], { size: number; mtime_ms: number | null }>(
      "SELECT size, mtime_ms FROM library_media_files WHERE path = ?",
    )
    .get(fixturePath);
  db.prepare(
    "INSERT OR REPLACE INTO audio_loudness (path, size, mtime_ms, lufs, measured_at) VALUES (?, ?, ?, ?, ?)",
  ).run(fixturePath, 0, 0, -14.5, Date.now());
  db.prepare("UPDATE library_media_files SET size = 0, mtime_ms = NULL WHERE path = ?").run(
    fixturePath,
  );
  try {
    assert.equal(
      responseJson(
        await request("scrobble", {
          id: song.id,
          time: String(playTime),
          submission: "true",
          u: listener.username,
        }),
      ).status,
      "ok",
    );
    const fetched = responseJson(
      await request("getSong", { id: song.id, u: listener.username }),
    ).song;
    assert.equal(fetched.playCount, 1);
    assert.equal(fetched.played, new Date(playTime).toISOString());
    assert.deepEqual(fetched.replayGain, { trackGain: -3.5 });

    const xml = (await request("getSong", { id: song.id, u: listener.username, f: "xml" })).body;
    assert.match(xml, /playCount="1"/);
    assert.match(xml, /played="2026-06-01T14:00:00\.000Z"/);
    assert.match(xml, /<replayGain trackGain="-3\.5"\/>/);

    const otherView = responseJson(
      await request("getSong", { id: song.id, u: other.username }),
    ).song;
    assert.equal(otherView.playCount, undefined);
    assert.equal(otherView.played, undefined);
  } finally {
    if (prevMedia) {
      db.prepare("UPDATE library_media_files SET size = ?, mtime_ms = ? WHERE path = ?").run(
        prevMedia.size,
        prevMedia.mtime_ms,
        fixturePath,
      );
    }
    db.prepare("DELETE FROM audio_loudness WHERE path = ?").run(fixturePath);
    db.prepare("DELETE FROM play_events WHERE user_id = ?").run(listener.id);
  }
});
