import { requireFixture } from "../playlists/fixtures.ts";
import assert from "node:assert/strict";
import { afterAll, beforeEach, test, vi } from "vite-plus/test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { parseShareManifest } from "../../lib/shareManifest.ts";

vi.mock("../../backend/services/playlists/playlistManager.ts", () => ({
  playlistManager: {
    updateConfig: vi.fn(),
    requestPlaylistSync: vi.fn(),
  },
}));
vi.mock("../../backend/services/libraryScanWorker.ts", () => ({ scheduleLibraryScan: vi.fn() }));

process.env.AURRAL_SHARE_ORIGIN = "https://shares.example.com";
const [
  paths,
  { db },
  { userOps, dbOps },
  importer,
  { flowPlaylistConfig },
  { downloadTracker },
  media,
  { downloadPipelineQueue },
  { processPipelineJob },
] = await setupIsolatedBackend(
  "share-import",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/shareLinks/import.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/services/downloadPipelineWorker.ts"),
);
const owner = userOps.createUser("recipient", "hash", "admin");
assert.ok(owner);
const savedSongs = (albumId: number) =>
  db
    .prepare("SELECT track_id FROM library_album_tracks WHERE album_id = ? AND saved = 1")
    .pluck()
    .all(albumId);
const SHARE_URL = "https://shares.example.com/s/AbCdEfGhIjKlMnOp.TTTTTTTTTTTTTTTTTTTTTT";
const QUICK_TUNNEL = "https://quiet-river.trycloudflare.com";
const CONNECT_TUNNEL = "https://lee-home.aurral.dev";
const localArtist = media.upsertLibraryArtist({ identityKey: "name:artist:local", name: "Local" });
const localAlbum = media.upsertLibraryAlbum({
  identityKey: "name:album:local:album",
  artistId: localArtist.id,
  title: "Album",
});
const localTrack = media.upsertLibraryTrack({
  identityKey: "name:track:local:song",
  title: "Owned",
  artistName: "Local",
});
media.linkLibraryAlbumTrack({ albumId: localAlbum.id, trackId: localTrack.id });
const localPath = path.join(paths.baseDir, "owned.flac");
await writeFile(localPath, "existing audio");
media.upsertLibraryMediaFile({
  trackId: localTrack.id,
  albumId: localAlbum.id,
  source: "aurral",
  path: localPath,
  format: "flac",
  size: 14,
  quality: { format: "FLAC", bitrate: 900_000, sampleRate: 44100, bitsPerSample: 16 },
});

const manifest = parseShareManifest({
  kind: "playlist",
  title: "Night drive",
  tracks: [
    { title: "Owned", artistName: "Local", albumTitle: "Album", path: "tracks/1/1", format: "wav" },
    {
      title: "Shared",
      artistName: "Remote",
      albumTitle: "Remote album",
      path: "tracks/2/2",
      format: "wav",
    },
    { title: "Unavailable", artistName: "Remote", albumTitle: "Remote album" },
    { title: "Unavailable", artistName: "Remote", albumTitle: "Remote album" },
  ],
});
assert.ok(manifest);

beforeEach(() => {
  // These tests drive the pipeline manually. Don't let a worker process the same job too.
  vi.spyOn(downloadPipelineQueue, "start").mockResolvedValue(undefined);
  downloadTracker.clearAll();
  dbOps.setJSONSetting("staticPlaylists", []);
});
afterAll(async () => {
  await cleanupIsolatedState(paths);
});

function remoteShare({
  downloads = true,
  online = true,
  audio,
  shareManifest = manifest,
  tunnel = QUICK_TUNNEL,
}: {
  downloads?: boolean;
  online?: boolean;
  audio?: Buffer;
  shareManifest?: typeof manifest;
  tunnel?: string;
} = {}) {
  const base = `${tunnel}/share/TTTTTTTTTTTTTTTTTTTTTT`;
  const requests: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    requests.push(url);
    if (url.startsWith("https://shares.example.com/api/shares/resolve?"))
      return Response.json({
        manifest: shareManifest,
        files: online
          ? {
              base,
              allowDownload: downloads,
              tracks: shareManifest!.tracks
                .filter((track) => track.path)
                .map((track) => ({
                  ...track,
                  size: track.title === "Shared" ? audio?.length || null : null,
                })),
            }
          : null,
      });
    if (url === `${base}/tracks/2/2/download` && audio) return new Response(Uint8Array.from(audio));
    throw new Error(`Unexpected request: ${url}`);
  });
  return requests;
}

test("details-only playlist imports keep order and repeated entries without queuing downloads", async () => {
  await importer.importShare({
    ownerUserId: owner.id,
    playlistId: "details-only",
    manifest,
    includeFiles: false,
  });
  const playlist = flowPlaylistConfig.getStaticPlaylist("details-only");
  assert.ok(playlist);
  assert.deepEqual(
    playlist.tracks.map((track) => track.trackName),
    ["Owned", "Shared", "Unavailable", "Unavailable"],
  );
  const jobs = playlist.tracks.map((track) => downloadTracker.getJob(track.canonicalJobId || ""));
  assert.deepEqual(
    jobs.map((job) => job?.status),
    ["done", "saved", "saved", "saved"],
  );
  assert.equal(jobs[0]?.finalPath, localPath);
  assert.equal(jobs[0]?.qualityTier, "flac-standard");
  assert.equal(downloadTracker.getNextPending(), null);
  assert.equal(db.prepare("SELECT 1 FROM share_downloads").get(), undefined);
});

test("file imports reuse local music and queue only files the share makes available", async () => {
  const requests = remoteShare();
  await importer.importShare({
    ownerUserId: owner.id,
    playlistId: "with-files",
    url: SHARE_URL,
    manifest,
    includeFiles: true,
  });
  const playlist = flowPlaylistConfig.getStaticPlaylist("with-files");
  assert.ok(playlist);
  const jobs = playlist.tracks.map((track) => downloadTracker.getJob(track.canonicalJobId || ""));
  assert.deepEqual(
    jobs.map((job) => job?.status),
    ["done", "pending", "saved", "saved"],
  );
  const transfers = downloadPipelineQueue
    .list()
    .filter((entry) => entry.payload?.jobId === jobs[1]?.id);
  assert.equal(transfers.length, 1);
  assert.equal(transfers[0]?.payload?.source, "share");
  assert.equal(transfers[0]?.payload?.manualSelection, true);
  assert.equal(requests.length, 1);
});

test("a listen-only share cannot queue file imports", async () => {
  remoteShare({ downloads: false });
  await assert.rejects(
    importer.importShare({
      ownerUserId: owner.id,
      playlistId: "listen-only",
      url: SHARE_URL,
      manifest,
      includeFiles: true,
    }),
    /downloads are no longer allowed/,
  );
  assert.equal(flowPlaylistConfig.getStaticPlaylist("listen-only"), null);
  assert.equal(downloadTracker.getAll().length, 0);
});

test("saving album details does not enable monitoring or acquisition", async () => {
  const albumManifest = parseShareManifest({
    kind: "album",
    title: "A new album",
    artistName: "A new artist",
    tracks: [{ title: "A new song", artistName: "A new artist", albumTitle: "A new album" }],
  });
  await importer.importShare({
    ownerUserId: owner.id,
    manifest: albumManifest,
    includeFiles: false,
  });
  const album = db
    .prepare<[], { id: number }>("SELECT id FROM library_albums WHERE title = 'A new album'")
    .get();
  assert.ok(album);
  assert.equal(
    db
      .prepare<[number], { monitor_mode: string }>(
        "SELECT monitor_mode FROM library_management WHERE entity_kind = 'album' AND entity_id = ?",
      )
      .get(album.id)?.monitor_mode,
    "none",
  );
  assert.equal(
    db
      .prepare<[number], { monitored: number }>(
        `SELECT link.monitored FROM library_album_tracks AS link
         JOIN library_tracks AS track ON track.id = link.track_id
         WHERE link.album_id = ? AND track.title = 'A new song'`,
      )
      .get(album.id)?.monitored,
    0,
  );
  assert.equal(downloadTracker.getAll().length, 0);
});

test("importing an album already in the Library keeps what Aurral stored for it and its artist", async () => {
  const artistMbid = "11111111-1111-4111-8111-111111111111";
  const albumMbid = "22222222-2222-4222-8222-222222222222";
  const artist = media.upsertLibraryArtist({
    identityKey: `mbid:${artistMbid}`,
    mbid: artistMbid,
    name: "Kept Artist",
    metadata: { aliases: ["Kept"] },
  });
  const album = media.upsertLibraryAlbum({
    identityKey: `release-group:${albumMbid}`,
    releaseGroupMbid: albumMbid,
    artistId: artist.id,
    title: "Kept Album",
    metadata: { requestedRelease: "33333333-3333-4333-8333-333333333333", edition: "Deluxe" },
  });
  const trackMbid = "44444444-4444-4444-8444-444444444444";
  const tags = { tags: { genre: ["Jazz"], lyrics: ["La"] }, durationMs: 1000 };
  const track = media.upsertLibraryTrack({
    identityKey: `recording:${trackMbid}`,
    mbid: trackMbid,
    title: "Kept Song",
    metadata: tags,
  });
  media.linkLibraryAlbumTrack({
    albumId: album.id,
    trackId: track.id,
    trackNumber: 1,
  });

  await importer.importShare({
    ownerUserId: owner.id,
    manifest: parseShareManifest({
      kind: "album",
      title: "Kept Album",
      artistName: "Kept Artist",
      artistMbid,
      albumMbid,
      tracks: [
        {
          title: "Kept Song",
          artistName: "Kept Artist",
          albumTitle: "Kept Album",
          artistMbid,
          albumMbid,
          trackMbid,
        },
      ],
    }),
    includeFiles: false,
  });

  const stored = (table: string, id: number): unknown =>
    JSON.parse(
      db
        .prepare<[number], string>(`SELECT metadata_json FROM ${table} WHERE id = ?`)
        .pluck()
        .get(id) ?? "null",
    );
  assert.deepEqual(stored("library_artists", artist.id), { aliases: ["Kept"] });
  assert.deepEqual(stored("library_albums", album.id), {
    requestedRelease: "33333333-3333-4333-8333-333333333333",
    edition: "Deluxe",
  });
  assert.deepEqual(stored("library_tracks", track.id), tags);
  // The next scan of the song's file links it again.
  media.linkLibraryAlbumTrack({
    albumId: album.id,
    trackId: track.id,
    trackNumber: 1,
    position: "keep",
  });
  assert.deepEqual(savedSongs(album.id), [track.id]);
});

test("merging albums or songs keeps a song somebody saved", () => {
  const artist = media.upsertLibraryArtist({ identityKey: "name:artist:merge", name: "Merge" });
  const releaseId = "55555555-5555-4555-8555-555555555555";
  const releaseGroupId = "66666666-6666-4666-8666-666666666666";
  const album = (identityKey: string, mbids = {}) =>
    media.upsertLibraryAlbum({ identityKey, artistId: artist.id, title: "Merge", ...mbids }).id;
  const song = (identityKey: string) =>
    media.upsertLibraryTrack({ identityKey, title: "Song", artistName: "Merge" }).id;
  const trackId = song("name:track:merge:song");
  const kept = album(`release-group:${releaseGroupId}`, {
    mbid: releaseId,
    releaseGroupMbid: releaseGroupId,
  });
  const link = (albumId: number, linkedId: number, saved?: true) =>
    media.linkLibraryAlbumTrack({ albumId, trackId: linkedId, trackNumber: 1, saved });
  link(kept, trackId);
  const clear = () =>
    db.prepare("UPDATE library_album_tracks SET saved = 0 WHERE album_id = ?").run(kept);

  link(album("name:album:merge:copy"), trackId, true);
  media.rekeyLibraryAlbum(album("name:album:merge:copy"), `release-group:${releaseGroupId}`);
  assert.deepEqual(savedSongs(kept), [trackId]);

  clear();
  link(album(`release-group:${releaseId}`), trackId, true);
  assert.equal(media.mergeReleaseKeyedLibraryAlbums(), 1);
  assert.deepEqual(savedSongs(kept), [trackId]);

  clear();
  const copyId = song("name:track:merge:copy");
  link(kept, copyId, true);
  media.rekeyLibraryTrack(copyId, "name:track:merge:song");
  assert.deepEqual(savedSongs(kept), [trackId]);
});

test("a failed shared file never falls back to configured search sources, including after retry", async () => {
  const requests = remoteShare();
  await importer.importShare({
    ownerUserId: owner.id,
    playlistId: "offline-files",
    url: SHARE_URL,
    manifest,
    includeFiles: true,
  });
  const job = downloadTracker
    .getByPlaylistType("library")
    .find((entry) => entry.trackName === "Shared");
  assert.ok(job);
  const resolver = `https://shares.example.com/api/shares/resolve?share=${SHARE_URL.split("/").at(-1)}`;
  assert.deepEqual(requests, [resolver]);
  const queued = () => downloadPipelineQueue.list().filter((row) => row.payload?.jobId === job.id);
  const processOffline = async () => {
    const entry = requireFixture(queued()[0]);
    assert.ok(entry.payload);
    assert.equal(entry.payload.source, "share");
    const offlineRequests = remoteShare({ online: false });
    await processPipelineJob({
      ...entry.payload,
      jobId: job.id,
      phase: String(entry.payload.phase),
    });
    assert.deepEqual(offlineRequests, [resolver]);
    const failed = downloadTracker.getJob(job.id);
    assert.equal(failed?.status, "failed");
    assert.ok(failed?.error?.includes("sender's file"));
    downloadPipelineQueue.cancel(entry.id);
    assert.deepEqual(queued(), []);
    return entry.id;
  };

  const firstId = await processOffline();
  downloadTracker.setPending(job.id);
  assert.equal(downloadTracker.enqueueDownloadPipeline(job.id), true);
  const retryId = await processOffline();
  assert.notEqual(retryId, firstId);
});

function waveFile() {
  const dataSize = 44100 * 2;
  const bytes = Buffer.alloc(44 + dataSize);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(36 + dataSize, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(44100, 24);
  bytes.writeUInt32LE(88200, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(dataSize, 40);
  return bytes;
}

// The codec list of an ASF file is optional. Turn it into padding of the same size.
function removeAsfCodecList(audio: Buffer) {
  const codecList = Buffer.from("4052d1861d31d011a3a400a0c90348f6", "hex");
  const padding = Buffer.from("74d40618dfca0945a4ba9aabcb96aae8", "hex");
  const offset = audio.indexOf(codecList);
  assert.notEqual(offset, -1);
  padding.copy(audio, offset);
}

for (const { format, tunnel, codec } of [
  { format: "wav", tunnel: QUICK_TUNNEL },
  {
    format: "m4a",
    tunnel: CONNECT_TUNNEL,
    codec: ["aac", "-movflags", "frag_keyframe+empty_moov"],
  },
  { format: "wma", tunnel: QUICK_TUNNEL, codec: ["wmav2"] },
]) {
  test(`a permitted shared ${format} from ${new URL(tunnel).hostname} reaches the managed Library without a download integration`, async () => {
    let audio = waveFile();
    if (codec) {
      const file = path.join(paths.baseDir, `shared.${format}`);
      const result = spawnSync(
        "ffmpeg",
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-nostdin",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "anullsrc",
          "-t",
          "0.2",
          "-c:a",
          ...codec,
          file,
        ],
        { encoding: "utf8" },
      );
      assert.equal(result.status, 0, result.stderr);
      audio = await readFile(file);
      if (format === "wma") removeAsfCodecList(audio);
    }
    const downloadManifest = {
      ...manifest,
      tracks: manifest.tracks.map((track) => ({
        ...track,
        title: track.title === "Shared" ? `Shared ${format}` : track.title,
        format,
      })),
    };
    remoteShare({ audio, shareManifest: downloadManifest, tunnel });
    const musicDir = path.join(paths.baseDir, "managed-music");
    await mkdir(musicDir, { recursive: true });
    const settings = dbOps.getSettings();
    dbOps.updateSettings({ ...settings, downloadFolderPath: musicDir });
    await importer.importShare({
      ownerUserId: owner.id,
      playlistId: `download-file-${format}`,
      url: SHARE_URL,
      manifest: downloadManifest,
      includeFiles: true,
    });
    const job = downloadTracker
      .getByPlaylistType("library")
      .find((entry) => entry.trackName === `Shared ${format}`);
    assert.ok(job);
    const entry = downloadPipelineQueue.list().find((queued) => queued.payload?.jobId === job.id);
    assert.ok(entry?.payload);
    await processPipelineJob({
      ...entry.payload,
      jobId: job.id,
      phase: String(entry.payload.phase),
    });
    const completed = downloadTracker.getJob(job.id);
    assert.equal(completed?.status, "done", completed?.error || "Shared file should finish");
    assert.ok(completed?.finalPath);
    assert.ok(completed.finalPath.startsWith(musicDir + path.sep));
    assert.ok((await readFile(completed.finalPath)).length >= audio.length);
    assert.equal(completed.downloadSource, "share");
    if (format === "m4a") assert.deepEqual(await readFile(completed.finalPath), audio);
  });
}

test("a file import downloads a track an earlier details-only import saved", async () => {
  await importer.importShare({
    ownerUserId: owner.id,
    playlistId: "details-first",
    manifest,
    includeFiles: false,
  });
  const saved = requireFixture(downloadTracker.getAll().find((job) => job.trackName === "Shared"));
  const album = parseShareManifest({
    kind: "album",
    title: "Remote album",
    artistName: "Remote",
    tracks: manifest.tracks.slice(1, 2),
  });
  assert.ok(album);
  remoteShare({ shareManifest: album });

  await importer.importShare({
    ownerUserId: owner.id,
    url: SHARE_URL,
    manifest: album,
    includeFiles: true,
  });

  assert.equal(downloadTracker.getJob(saved.id)?.status, "pending");
  assert.equal(downloadTracker.getJob(saved.id)?.startedByPlaylist, null);
  assert.equal(
    downloadPipelineQueue.list().filter((entry) => entry.payload?.jobId === saved.id).length,
    1,
  );
});

test("an unavailable album entry can be imported later when its shared file is available", async () => {
  const album = parseShareManifest({
    kind: "album",
    title: "Remote album",
    artistName: "Remote",
    tracks: manifest.tracks.slice(1, 3),
  });
  assert.ok(album);
  remoteShare({ shareManifest: album });
  await importer.importShare({
    ownerUserId: owner.id,
    url: SHARE_URL,
    manifest: album,
    includeFiles: true,
  });
  assert.equal(downloadTracker.getAll().length, 1);
  assert.equal(downloadTracker.getAll()[0]?.trackName, "Shared");
  const later = {
    ...album,
    tracks: album.tracks.map((track) => ({ ...track, path: "tracks/2/2", format: "wav" })),
  };
  remoteShare({ shareManifest: later });
  await importer.importShare({
    ownerUserId: owner.id,
    url: SHARE_URL,
    manifest: later,
    includeFiles: true,
  });
  const jobs = downloadTracker.getAll();
  assert.equal(jobs.length, 2);
  assert.equal(jobs.find((job) => job.trackName === "Unavailable")?.status, "pending");
});
