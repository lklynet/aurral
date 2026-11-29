import { requireFixture } from "./fixtures.ts";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { signedInAs } from "../helpers/honoApp.ts";
import type { RequestUser } from "../../backend/middleware/requestUser.ts";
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
  { api },
  { playlistOperationQueue },
] = await setupIsolatedBackend(
  "playlist-library-pin",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/playlists/playlistManager.ts"),
  () => import("../../backend/services/playlists/playlistOperations.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
  () => import("../../backend/services/libraryFileScanner.ts"),
  () => import("../../backend/services/libraryQueryService.ts"),
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/services/playlists/playlistOperationQueue.ts"),
);

const createUser = (username: string, role = "user", accessPlaylists = true): RequestUser => {
  const user = requireFixture(
    userOps.createUser(username, "hash", role, { accessPlaylists, accessSettings: false }),
  );
  return { id: user.id, username: user.username, role, permissions: user.permissions };
};

const request = async (user: RequestUser, route: string, method = "GET", body?: unknown) => {
  const response = await signedInAs(user)
    .route("/", api)
    .request(route, {
      method,
      ...(body !== undefined && {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
};

beforeEach(() => {
  resetDatabase(db);
  config.invalidateFlowPlaylistConfigCache();
  downloadTracker.clearAll();
  dbOps.updateSettings({ integrations: {}, flows: [], staticPlaylists: [] });
  vi.spyOn(playlistManager, "requestPlaylistSync").mockImplementation(() => null);
  vi.spyOn(playlistManager, "scheduleScanLibrary").mockImplementation(() => 1);
  vi.spyOn(downloadWorker, "start").mockImplementation(async () => {});
  vi.spyOn(playlistOperationQueue, "enqueuePayload").mockResolvedValue({
    queued: true,
    operationId: 1,
  });
});
afterAll(() => cleanupIsolatedState(state));

type Track = { artistName: string; albumName: string; trackName: string };
type LibraryFile = Track & { albumArtist?: string; tags?: Record<string, string> };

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

async function createPlaylist(
  tracks: (Track | (Omit<Track, "albumName"> & { path: string }))[],
  extra: {
    name?: string;
    playlistId?: string;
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
  return { playlist };
}

const trackIdFor = (file: string) =>
  Number(
    requireFixture(
      getLibrary({ availableOnly: true }).tracks.find((track) =>
        track.files.some((media) => media.path === file),
      ),
    ).id,
  );

test("a pinned Library track wins over the same recording on a compilation", async () => {
  const scarred = await addLibraryFile({
    artistName: "Guest Band",
    albumName: "Various Hits",
    trackName: "Song (Album Version)",
    albumArtist: "Various Artists",
  });
  const clean = await addLibraryFile({
    artistName: "Guest Band",
    albumName: "Own Record",
    trackName: "Song",
  });
  const { playlist } = await createPlaylist([]);

  await operations.processPlaylistOperation({
    kind: "static-playlist-append-tracks",
    playlistId: playlist.id,
    tracks: [
      {
        libraryTrackId: String(trackIdFor(clean)),
        // A stale client copy: the pin has to win over all of this.
        artistName: "Guest Band",
        trackName: "Song (Album Version)",
        albumName: "Various Hits",
      },
    ],
  });

  const entry = requireFixture(config.flowPlaylistConfig.getStaticPlaylist(playlist.id)?.tracks[0]);
  const job = requireFixture(downloadTracker.getJob(entry.canonicalJobId));
  assert.equal(job.finalPath, clean);
  assert.equal(job.finalPath === scarred, false);
  assert.equal(entry.trackName, "Song");
  assert.equal(entry.albumName, "Own Record");
  assert.equal(downloadTracker.getAll().length, 1);
});

test("the add route accepts a Library track reference and hydrates it before queueing", async () => {
  const owner = createUser("owner");
  const playlist = config.flowPlaylistConfig.createStaticPlaylist({
    name: "Mix",
    ownerUserId: owner.id,
  });
  const clean = await addLibraryFile({
    artistName: "Guest Band",
    albumName: "Own Record",
    trackName: "Song",
  });

  const { status, body } = await request(
    owner,
    `/playlists/static-playlists/${playlist.id}/tracks`,
    "POST",
    { tracks: [{ libraryTrackId: String(trackIdFor(clean)) }] },
  );

  assert.equal(status, 200);
  assert.equal(body.success, true);
  const queued = requireFixture(
    vi.mocked(playlistOperationQueue.enqueuePayload).mock.calls.at(-1),
  )[0] as unknown as { tracks: Record<string, unknown>[] };
  const track = requireFixture(queued.tracks[0]);
  assert.equal(track.artistName, "Guest Band");
  assert.equal(track.trackName, "Song");
  assert.equal(track.albumName, "Own Record");
  assert.ok(track.canonicalJobId);
});
