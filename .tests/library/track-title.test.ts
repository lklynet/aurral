import { requireFixture } from "../playlists/fixtures.ts";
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
  { readAudioTags },
] = await setupIsolatedBackend(
  "library-track-title",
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
  () => import("../../backend/services/audioTags.ts"),
);

const { libraryRoot } = playlistManager;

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
  const text = await response.text();
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = { text };
  }
  return { status: response.status, body: parsed };
};

beforeEach(() => {
  resetDatabase(db);
  config.invalidateFlowPlaylistConfigCache();
  downloadTracker.clearAll();
  dbOps.updateSettings({ integrations: {}, flows: [], staticPlaylists: [] });
  vi.spyOn(playlistManager, "scheduleScanLibrary").mockImplementation(() => 1);
  vi.spyOn(downloadWorker, "start").mockImplementation(async () => {});
});
afterAll(() => cleanupIsolatedState(state));

type LibraryFile = { artistName: string; albumName: string; trackName: string };

async function writeAudio(
  { artistName, albumName, trackName }: LibraryFile,
  root = requireFixture(process.env.WEEKLY_FLOW_FOLDER),
  source = "aurral",
) {
  const file = path.join(root, artistName, albumName, `${trackName}.flac`);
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
    ...["album_artist", "artist", "album", "title"].flatMap((key) => [
      "-metadata",
      `${key}=${key === "title" ? trackName : key === "album" ? albumName : artistName}`,
    ]),
    file,
  ]);
  await scanMusicRoot({ rootPath: root, source });
  return file;
}

const trackIdFor = (file: string) =>
  Number(
    requireFixture(
      getLibrary({ availableOnly: true }).tracks.find((track) =>
        track.files.some((media) => media.path === file),
      ),
    ).id,
  );

async function playlistWith(file: string) {
  const owner = createUser("owner");
  const playlist = config.flowPlaylistConfig.createStaticPlaylist({
    name: "Mix",
    ownerUserId: owner.id,
  });
  await operations.processPlaylistOperation({
    kind: "static-playlist-append-tracks",
    playlistId: playlist.id,
    tracks: [{ libraryTrackId: String(trackIdFor(file)) }],
  });
  const entry = requireFixture(config.flowPlaylistConfig.getStaticPlaylist(playlist.id)?.tracks[0]);
  return { owner, playlist, entry, jobId: requireFixture(entry.canonicalJobId) };
}

test("the tracker writes a new title and nothing else", () => {
  const jobId = requireFixture(
    downloadTracker.addJob({ artistName: "Eisbrecher", trackName: "Kinder der Nacht" }, "library"),
  );

  assert.equal(downloadTracker.setTrackName(jobId, "Kinder der Nacht (Live)"), true);
  assert.equal(downloadTracker.setTrackName(jobId, "Kinder der Nacht (Live)"), false);

  const row = db
    .prepare("SELECT artist_name, track_name FROM download_jobs WHERE id = ?")
    .get(jobId) as { artist_name: string; track_name: string };
  assert.equal(row.track_name, "Kinder der Nacht (Live)");
  assert.equal(row.artist_name, "Eisbrecher");
});

test("retitling renames the file, the tag and the playlist entry", async () => {
  const file = await writeAudio({
    artistName: "Guest Band",
    albumName: "Various Hits",
    trackName: "Song (Album Version)",
  });
  const { owner, playlist, jobId } = await playlistWith(file);
  const trackId = trackIdFor(file);

  const { status } = await request(owner, `/library/tracks/${trackId}/title`, "PUT", {
    title: "Song",
  });

  assert.equal(status, 200);
  const job = requireFixture(downloadTracker.getJob(jobId));
  assert.equal(job.trackName, "Song");
  const renamed = requireFixture(job.finalPath);
  assert.equal(path.basename(renamed), "Song.flac");
  await fs.access(renamed);
  assert.equal(await fs.stat(file).catch(() => null), null);
  assert.equal((await readAudioTags(renamed)).title, "Song");
  const entry = requireFixture(config.flowPlaylistConfig.getStaticPlaylist(playlist.id)?.tracks[0]);
  assert.equal(entry.trackName, "Song");
  assert.match(await fs.readFile(path.join(libraryRoot, "Mix.m3u"), "utf8"), /Song\.flac/);
});

test("an empty title is refused", async () => {
  const file = await writeAudio({
    artistName: "Guest Band",
    albumName: "Various Hits",
    trackName: "Song",
  });
  const { owner } = await playlistWith(file);

  const { status } = await request(owner, `/library/tracks/${trackIdFor(file)}/title`, "PUT", {
    title: "  ",
  });

  assert.equal(status, 400);
});

test("a read-only file is refused with 409", async () => {
  const readOnlyRoot = path.join(requireFixture(state.baseDir), "readonly");
  process.env.TEST_READONLY = readOnlyRoot;
  const file = await writeAudio(
    { artistName: "Guest Band", albumName: "Shared Hits", trackName: "Song" },
    readOnlyRoot,
    "readonly",
  );
  dbOps.setJSONSetting("readOnlyFolders", [readOnlyRoot]);
  const { owner } = await playlistWith(file);

  const { status } = await request(owner, `/library/tracks/${trackIdFor(file)}/title`, "PUT", {
    title: "Song (Live)",
  });

  assert.equal(status, 409);
});
