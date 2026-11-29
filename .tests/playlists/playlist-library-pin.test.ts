import { requireFixture } from "./fixtures.ts";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [
  state,
  { db },
  { dbOps },
  config,
  { downloadTracker },
  { playlistManager },
  operations,
  { downloadWorker },
  { scanMusicRoot },
  { getLibrary },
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
