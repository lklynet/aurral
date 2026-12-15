import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs/promises";
import sharp from "sharp";

import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { dbOps },
  { flowPlaylistConfig, invalidateFlowPlaylistConfigCache },
  { PlaylistManager },
  artworkState,
  artistMatch,
  imageService,
  imageProxy,
  { downloadTracker },
] = await setupIsolatedBackend(
  "playlist-artwork",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/playlists/playlistManager.ts"),
  () => import("../../backend/services/playlistArtworkState.ts"),
  () => import("../../backend/services/artistMatch.ts"),
  () => import("../../backend/services/imageService.ts"),
  () => import("../../backend/services/imageProxyService.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
);

beforeEach(() => {
  vi.spyOn(artistMatch, "guessArtistMbid").mockResolvedValue(null);
  vi.spyOn(imageService, "getArtistImage").mockResolvedValue({ url: null, images: [] });
  resetDatabase(db);
  invalidateFlowPlaylistConfigCache();
  dbOps.updateSettings({
    integrations: {},
    onboardingComplete: true,
    flows: [],
    staticPlaylists: [],
  });
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

const makeManager = () => new PlaylistManager(process.env.WEEKLY_FLOW_FOLDER);

test("writes WebP artwork for flows and playlists", async () => {
  const flow = flowPlaylistConfig.createFlow({
    name: "Late Night",
    enabled: false,
  });
  flowPlaylistConfig.setEnabled(flow.id, true);

  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Road Trip",
    tracks: [{ artistName: "A", trackName: "One" }],
  });

  const manager = makeManager();
  await manager.syncPlaylists();

  const flowName = manager.getPlaylistName(flow.id);
  const flowBase = manager._getPlaylistBaseName(flowName);
  const flowWebp = path.join(manager.libraryRoot, `${flowBase}.webp`);

  const playlistName = manager.getPlaylistName(playlist.id);
  const playlistBase = manager._getPlaylistBaseName(playlistName);
  const playlistWebp = path.join(manager.libraryRoot, `${playlistBase}.webp`);

  await assert.doesNotReject(() => fs.access(flowWebp));
  await assert.doesNotReject(() => fs.access(playlistWebp));

  const flowMeta = await sharp(flowWebp).metadata();
  assert.equal(flowMeta.width, 1000);
  assert.equal(flowMeta.height, 1000);
  assert.equal(flowMeta.format, "webp");

  const playlistMeta = await sharp(playlistWebp).metadata();
  assert.equal(playlistMeta.width, 1000);
  assert.equal(playlistMeta.height, 1000);
  assert.equal(playlistMeta.format, "webp");
});

test("sync preserves the imported cover until the user restores the latest original", async () => {
  const source = await sharp({
    create: { width: 48, height: 48, channels: 3, background: "#284466" },
  })
    .png()
    .toBuffer();
  const remote = vi.spyOn(imageProxy, "fetchRemoteImage").mockResolvedValue({
    buffer: source,
    contentType: "image/png",
    metadata: await sharp(source).metadata(),
  });
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Imported",
    importSource: {
      provider: "deezer-playlist",
      externalId: "123",
      artworkUrl: "https://images.example.test/one.png",
    },
  });
  const manager = makeManager();
  await manager.syncPlaylists();
  assert.equal(artworkState.getPlaylistArtworkState(playlist.id)?.mode, "original");
  assert.equal(remote.mock.calls.length, 1);
  await manager.syncPlaylists();
  assert.equal(remote.mock.calls.length, 1);
  flowPlaylistConfig.updateStaticPlaylist(playlist.id, {
    importSource: { ...playlist.importSource, artworkUrl: "https://images.example.test/two.png" },
  });
  await manager.syncPlaylists();
  assert.equal(remote.mock.calls.length, 1);
  assert.equal(
    artworkState.getPlaylistArtworkState(playlist.id)?.sourceUrl,
    "https://images.example.test/one.png",
  );
  await manager.generateArtwork(playlist.id, "simple");
  const artwork = (await manager.resolveArtworkFile(playlist.id))!;
  const generated = await fs.readFile(artwork.safePath);
  await manager.syncPlaylists();
  assert.deepEqual(await fs.readFile(artwork.safePath), generated);
  assert.equal(remote.mock.calls.length, 1);
  await manager.restoreOriginalArtwork(playlist.id);
  assert.equal(remote.mock.calls.length, 2);
  assert.equal(
    artworkState.getPlaylistArtworkState(playlist.id)?.sourceUrl,
    "https://images.example.test/two.png",
  );
  await manager.saveArtworkUpload(playlist.id, source);
  const uploaded = await fs.readFile(artwork.safePath);
  await manager.syncPlaylists();
  assert.deepEqual(await fs.readFile(artwork.safePath), uploaded);
  assert.equal(remote.mock.calls.length, 2);
});

test("an unavailable source preserves the current original cover and restore can be retried", async () => {
  const source = await sharp({
    create: { width: 48, height: 48, channels: 3, background: "#284466" },
  })
    .png()
    .toBuffer();
  const remote = vi.spyOn(imageProxy, "fetchRemoteImage").mockResolvedValue({
    buffer: source,
    contentType: "image/png",
    metadata: await sharp(source).metadata(),
  });
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Source unavailable",
    importSource: {
      provider: "youtube-music-playlist",
      externalId: "PLabcdefghij_123",
      artworkUrl: "https://images.example.test/cover.png",
    },
  });
  const manager = makeManager();
  await manager.syncPlaylists();
  const artwork = (await manager.resolveArtworkFile(playlist.id))!;
  const before = await fs.readFile(artwork.safePath);
  remote.mockRejectedValue(new Error("offline"));
  flowPlaylistConfig.updateStaticPlaylist(playlist.id, {
    importSource: {
      ...playlist.importSource,
      artworkUrl: "https://images.example.test/changed.png",
    },
  });
  await manager.syncPlaylists();
  assert.deepEqual(await fs.readFile(artwork.safePath), before);
  await assert.rejects(manager.restoreOriginalArtwork(playlist.id), /offline/);
  assert.deepEqual(await fs.readFile(artwork.safePath), before);
});

test("removes old sidecar artwork when a flow is renamed", async () => {
  const flow = flowPlaylistConfig.createFlow({
    name: "Old Name",
    enabled: false,
  });
  flowPlaylistConfig.setEnabled(flow.id, true);

  const manager = makeManager();
  await manager.syncPlaylists();

  const oldName = manager.getPlaylistName(flow.id);
  const oldBase = manager._getPlaylistBaseName(oldName);
  const oldWebp = path.join(manager.libraryRoot, `${oldBase}.webp`);
  await assert.doesNotReject(() => fs.access(oldWebp));

  flowPlaylistConfig.updateFlow(flow.id, { name: "New Name" });
  await manager.syncPlaylists();

  const newName = manager.getPlaylistName(flow.id);
  const newBase = manager._getPlaylistBaseName(newName);
  const newWebp = path.join(manager.libraryRoot, `${newBase}.webp`);
  await assert.doesNotReject(() => fs.access(newWebp));

  await assert.rejects(() => fs.access(oldWebp));
});

test("writes sidecar artwork for draft flows without playlists", async () => {
  const flow = flowPlaylistConfig.createFlow({
    name: "Draft Flow",
    enabled: false,
  });

  const manager = makeManager();
  await manager.syncPlaylists();

  const playlistName = manager.getPlaylistName(flow.id);
  const base = manager._getPlaylistBaseName(playlistName);
  const m3u = path.join(manager.libraryRoot, `${base}.m3u`);
  const webp = path.join(manager.libraryRoot, `${base}.webp`);

  await assert.rejects(() => fs.access(m3u));
  await assert.doesNotReject(() => fs.access(webp));
});

test("keeps artwork when an enabled flow is disabled", async () => {
  const flow = flowPlaylistConfig.createFlow({
    name: "Toggle",
    enabled: false,
  });
  flowPlaylistConfig.setEnabled(flow.id, true);

  const manager = makeManager();
  await manager.syncPlaylists();

  const base = manager._getPlaylistBaseName(manager.getPlaylistName(flow.id));
  const m3u = path.join(manager.libraryRoot, `${base}.m3u`);
  const webp = path.join(manager.libraryRoot, `${base}.webp`);
  await assert.doesNotReject(() => fs.access(m3u));
  await assert.doesNotReject(() => fs.access(webp));

  flowPlaylistConfig.setEnabled(flow.id, false);
  await manager.syncPlaylists();
  await assert.rejects(() => fs.access(m3u));
  await assert.doesNotReject(() => fs.access(webp));
});

test("does not regenerate artwork after explicit remove until generate", async () => {
  const flow = flowPlaylistConfig.createFlow({
    name: "No Regen",
    enabled: false,
  });
  flowPlaylistConfig.setEnabled(flow.id, true);

  const manager = makeManager();
  await manager.syncPlaylists();

  const flowWebp = path.join(
    manager.libraryRoot,
    `${manager._getPlaylistBaseName(manager.getPlaylistName(flow.id))}.webp`,
  );
  await assert.doesNotReject(() => fs.access(flowWebp));

  await manager.removeArtwork(flow.id);
  await assert.rejects(() => fs.access(flowWebp));

  await manager.syncPlaylists();
  await assert.rejects(() => fs.access(flowWebp));

  await manager.generateArtwork(flow.id);
  await assert.doesNotReject(() => fs.access(flowWebp));
});

test("generates a simple fallback when a playlist has no artists", async () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Offline Generate" });
  const manager = makeManager();

  const outputPath = await manager.generateArtwork(playlist.id);

  assert.equal(path.extname(outputPath), ".webp");
  await assert.doesNotReject(() => fs.access(outputPath));
});

test("shuffling and previewing a cover leave the saved cover alone", async () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Draft cover" });
  const manager = makeManager();
  await manager.generateArtwork(playlist.id, "simple");
  const saved = (await manager.resolveArtworkFile(playlist.id))!;
  const before = await fs.readFile(saved.safePath);
  const savedPick = manager.getArtworkPick(playlist.id)!;

  const pick = await manager.shuffleArtwork(playlist.id, "simple", savedPick);
  const preview = await manager.previewArtwork(playlist.id, "Renamed draft", pick);

  assert.notEqual(pick.color, savedPick.color);
  assert.equal((await sharp(preview).metadata()).format, "webp");
  assert.deepEqual(await fs.readFile(saved.safePath), before);
  assert.deepEqual(manager.getArtworkPick(playlist.id), savedPick);
});

test("renaming redraws a generated cover with its new title and the same design", async () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Before" });
  const manager = makeManager();
  await manager.generateArtwork(playlist.id, "simple");
  const pick = manager.getArtworkPick(playlist.id);
  const oldFile = (await manager.resolveArtworkFile(playlist.id))!;
  const before = await fs.readFile(oldFile.safePath);

  flowPlaylistConfig.updateStaticPlaylist(playlist.id, { name: "After" });
  await manager.syncPlaylists();

  const newFile = (await manager.resolveArtworkFile(playlist.id))!;
  assert.notDeepEqual(await fs.readFile(newFile.safePath), before);
  assert.deepEqual(
    await fs.readFile(newFile.safePath),
    await manager.previewArtwork(playlist.id, "After", pick!),
  );
  assert.deepEqual(manager.getArtworkPick(playlist.id), pick);
  assert.equal(artworkState.getPlaylistArtworkState(playlist.id)?.title, "After");
  if (newFile.safePath !== oldFile.safePath) await assert.rejects(fs.access(oldFile.safePath));
});

test("an unavailable artist photo on rename keeps the file without retrying on every sync", async () => {
  const source = await useArtistPhotos();
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Old songs",
    tracks: [{ artistName: "Original", trackName: "Track" }],
  });
  const manager = makeManager();
  const before = await fs.readFile(await manager.generateArtwork(playlist.id));
  source.mockRejectedValue(new Error("offline"));
  flowPlaylistConfig.updateStaticPlaylist(playlist.id, { name: "New songs", tracks: [] });
  await manager.syncPlaylists();
  const renamed = (await manager.resolveArtworkFile(playlist.id))!;
  assert.deepEqual(await fs.readFile(renamed.safePath), before);
  const revision = artworkState.getPlaylistArtworkState(playlist.id)?.revision;
  const requests = source.mock.calls.length;
  await manager.syncPlaylists();
  assert.equal(source.mock.calls.length, requests);
  assert.equal(artworkState.getPlaylistArtworkState(playlist.id)?.revision, revision);
});

test("renaming an imported playlist preserves its uploaded cover", async () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Before rename",
    importSource: {
      provider: "deezer-playlist",
      externalId: "123",
      artworkUrl: "https://images.example.test/original.jpg",
    },
  });
  const source = await sharp({
    create: { width: 48, height: 48, channels: 3, background: "#a23871" },
  })
    .png()
    .toBuffer();
  const manager = makeManager();
  await manager.saveArtworkUpload(playlist.id, source);
  const oldFile = (await manager.resolveArtworkFile(playlist.id))!;
  const before = await fs.readFile(oldFile.safePath);
  flowPlaylistConfig.updateStaticPlaylist(playlist.id, { name: "After rename" });
  await manager.syncPlaylists();
  const newFile = (await manager.resolveArtworkFile(playlist.id))!;
  assert.notEqual(newFile.safePath, oldFile.safePath);
  assert.deepEqual(await fs.readFile(newFile.safePath), before);
  await assert.rejects(fs.access(oldFile.safePath));
  assert.equal(artworkState.getPlaylistArtworkState(playlist.id)?.mode, "upload");
});

test("renaming onto another playlist's file name keeps that playlist's cover", async () => {
  const cover = (background: string) =>
    sharp({ create: { width: 48, height: 48, channels: 3, background } })
      .png()
      .toBuffer();
  const manager = makeManager();
  const existing = flowPlaylistConfig.createStaticPlaylist({ name: "Mix_2026" });
  await manager.saveArtworkUpload(existing.id, await cover("#a23871"));
  const existingFile = (await manager.resolveArtworkFile(existing.id))!;
  const before = await fs.readFile(existingFile.safePath);
  const renamed = flowPlaylistConfig.createStaticPlaylist({ name: "Mix one" });
  await manager.saveArtworkUpload(renamed.id, await cover("#284466"));
  flowPlaylistConfig.updateStaticPlaylist(renamed.id, { name: "Mix:2026" });

  await manager.syncPlaylists();

  assert.deepEqual(await fs.readFile(existingFile.safePath), before);
});

test("the first track replaces an automatic empty cover only once, even after a rename", async () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "No tracks" });
  const manager = makeManager();
  await manager.ensurePlaylistArtwork(playlist.id);
  flowPlaylistConfig.updateStaticPlaylist(playlist.id, { name: "First tracks" });
  await manager.syncPlaylists();
  const before = artworkState.getPlaylistArtworkState(playlist.id)!;
  await manager.syncPlaylists();
  assert.deepEqual(artworkState.getPlaylistArtworkState(playlist.id), before);

  const source = await useArtistPhotos();
  flowPlaylistConfig.updateStaticPlaylist(playlist.id, {
    tracks: [{ artistName: "First", trackName: "One" }],
  });
  await manager.syncPlaylists();
  const saved = artworkState.getPlaylistArtworkState(playlist.id)!;
  assert.equal(saved.artistKey, "first");
  assert.ok(saved.revision! > before.revision!);

  flowPlaylistConfig.updateStaticPlaylist(playlist.id, { tracks: [] });
  await manager.syncPlaylists();
  flowPlaylistConfig.updateStaticPlaylist(playlist.id, {
    tracks: [{ artistName: "Second", trackName: "Two" }],
  });
  await manager.syncPlaylists();
  assert.deepEqual(artworkState.getPlaylistArtworkState(playlist.id), saved);
  assert.equal(source.mock.calls.length, 1);
});

test("a playlist created with tracks keeps its color cover until the file goes missing", async () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Missing photo",
    tracks: [{ artistName: "First", trackName: "One" }],
  });
  const manager = makeManager();
  await manager.ensurePlaylistArtwork(playlist.id);
  const cover = (await manager.resolveArtworkFile(playlist.id))!;
  const before = artworkState.getPlaylistArtworkState(playlist.id);
  const source = await useArtistPhotos();
  flowPlaylistConfig.updateStaticPlaylist(playlist.id, {
    tracks: [{ artistName: "New artist", trackName: "Track" }],
  });
  await manager.syncPlaylists();
  assert.deepEqual(artworkState.getPlaylistArtworkState(playlist.id), before);
  assert.equal(source.mock.calls.length, 0);

  await fs.unlink(cover.safePath);
  await manager.syncPlaylists();
  assert.equal(artworkState.getPlaylistArtworkState(playlist.id)?.artistKey, "new artist");
  await fs.access(cover.safePath);
});

async function useArtistPhotos() {
  const source = await sharp({
    create: { width: 48, height: 48, channels: 3, background: "#284466" },
  })
    .png()
    .toBuffer();
  vi.mocked(artistMatch.guessArtistMbid).mockImplementation(async (name) =>
    name ? `mbid-${name.toLowerCase()}` : null,
  );
  vi.mocked(imageService.getArtistImage).mockImplementation(async (mbid) => {
    const url = `https://images.example.test/${mbid}.jpg`;
    return { url, images: [{ image: url, front: true, types: ["Artist"] }] };
  });
  return vi.spyOn(imageProxy, "fetchRemoteImage").mockResolvedValue({
    buffer: source,
    contentType: "image/png",
    metadata: await sharp(source).metadata(),
  });
}

test("a Flow gets its first artist cover once and keeps it on later runs", async () => {
  const source = await useArtistPhotos();
  const flow = flowPlaylistConfig.createFlow({ name: "Rotating", enabled: false });
  const manager = makeManager();
  await manager.ensurePlaylistArtwork(flow.id);
  downloadTracker.addJob({ artistName: "First", trackName: "One" }, flow.id);
  flowPlaylistConfig.markLastRunAt(flow.id, 1000);
  await manager.syncPlaylists();
  const saved = artworkState.getPlaylistArtworkState(flow.id);
  assert.equal(saved?.artistKey, "first");

  downloadTracker.clearByPlaylistId(flow.id);
  downloadTracker.addJob({ artistName: "Second", trackName: "Two" }, flow.id);
  flowPlaylistConfig.markLastRunAt(flow.id, 2000);
  await manager.syncPlaylists();
  assert.deepEqual(artworkState.getPlaylistArtworkState(flow.id), saved);
  assert.equal(source.mock.calls.length, 1);
});

for (const choice of ["artist", "simple", "upload", "removed"] as const) {
  test(`the first Flow run preserves a manual ${choice} cover choice`, async () => {
    const source = await useArtistPhotos();
    const flow = flowPlaylistConfig.createFlow({ name: `Preserve ${choice}`, enabled: false });
    const manager = makeManager();
    await manager.ensurePlaylistArtwork(flow.id);
    if (choice === "simple" || choice === "artist") await manager.generateArtwork(flow.id, choice);
    else if (choice === "removed") await manager.removeArtwork(flow.id);
    else if (choice === "upload")
      await manager.saveArtworkUpload(
        flow.id,
        await sharp({ create: { width: 48, height: 48, channels: 3, background: "#ff0000" } })
          .png()
          .toBuffer(),
      );
    const state = artworkState.getPlaylistArtworkState(flow.id);
    const cover = await manager.resolveArtworkFile(flow.id);
    const bytes = cover ? await fs.readFile(cover.safePath) : null;
    const requests = source.mock.calls.length;
    downloadTracker.addJob({ artistName: "First", trackName: "One" }, flow.id);
    flowPlaylistConfig.markLastRunAt(flow.id, 2000);
    await manager.ensurePlaylistArtwork(flow.id);
    assert.deepEqual(artworkState.getPlaylistArtworkState(flow.id), state);
    const currentCover = await manager.resolveArtworkFile(flow.id);
    assert.deepEqual(currentCover ? await fs.readFile(currentCover.safePath) : null, bytes);
    assert.equal(source.mock.calls.length, requests);
  });
}

test("a failed tracklist commit does not advance the flow run time", async () => {
  const { downloadWorker, DownloadWorker } =
    await import("../../backend/services/downloadJobs/downloadWorker.ts");
  assert.ok(downloadWorker instanceof DownloadWorker);
  const flow = flowPlaylistConfig.createFlow({ name: "Failed commit", enabled: false });
  flowPlaylistConfig.markLastRunAt(flow.id, 1000);
  vi.spyOn(downloadTracker, "addJobs").mockImplementation(() => {
    throw new Error("write failed");
  });
  await assert.rejects(
    downloadWorker.seedFlowRun(flow.id, flow, {
      plan: { primaryTracks: [{ artistName: "Artist", trackName: "Track" }] },
    }),
    /write failed/,
  );
  assert.equal(flowPlaylistConfig.getFlow(flow.id)?.lastRunAt, 1000);
});

test("saved mix playlists keep their layout when generating and previewing covers", async () => {
  await useArtistPhotos();
  const mix = flowPlaylistConfig.createStaticPlaylist({
    name: "Daily Mix 1",
    importSource: {
      provider: "aurral-mix",
      externalId: "daily-1",
      syncEnabled: true,
      keepRemovedTracks: true,
    },
    tracks: [{ artistName: "First", trackName: "One" }],
  });
  const plain = flowPlaylistConfig.createStaticPlaylist({
    name: "Daily Mix 1",
    tracks: [{ artistName: "First", trackName: "One" }],
  });
  const manager = makeManager();
  await manager.generateArtwork(mix.id, "artist", {
    style: "artist",
    artistKey: "first",
    color: 0,
  });
  await manager.generateArtwork(plain.id, "artist", {
    style: "artist",
    artistKey: "first",
    color: 0,
  });
  const mixBytes = await fs.readFile((await manager.resolveArtworkFile(mix.id))!.safePath);
  const coverBytes = await fs.readFile((await manager.resolveArtworkFile(plain.id))!.safePath);
  assert.notDeepEqual(mixBytes, coverBytes);
  const preview = await manager.previewArtwork(mix.id, "Daily Mix 1", {
    style: "artist",
    artistKey: "first",
    color: 0,
  });
  assert.deepEqual(preview, mixBytes);
});
