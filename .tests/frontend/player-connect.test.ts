import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import type { QueueEntry } from "../../frontend/src/utils/audioQueue.ts";
import {
  buildTransferPayload,
  detectDeviceIdentity,
  interpolatePosition,
} from "../../frontend/src/utils/connectDevice.ts";
import {
  executeConnectCommand,
  type LocalCommandHandlers,
} from "../../frontend/src/contexts/connectCommandRouter.ts";

function makeEntry(index: number): QueueEntry {
  return {
    entryId: `entry-${index}`,
    id: `track-${index}`,
    title: `Track ${index}`,
    artist: "Radiohead",
    album: "In Rainbows",
    src: `/api/library/stream/1/${index}?token=secret-token`,
    artwork: `/api/library/artwork/1?token=secret-token`,
    artworkSource: null,
    streamFormat: "flac",
    quality: null,
    finalPath: null,
    durationMs: 240_000,
    recordHistory: true,
    isPreview: false,
    download: null,
    trackMbid: null,
    artistMbid: null,
    albumMbid: null,
    libraryTrackId: index,
    libraryAlbumId: 1,
    libraryArtistId: 1,
    favoriteId: null,
  };
}

test("detectDeviceIdentity names desktop, mobile, and web devices and detects iOS volume limits", () => {
  assert.deepEqual(detectDeviceIdentity({ desktopPlatform: "darwin" }), {
    name: "Aurral on Mac",
    kind: "desktop",
    canSetVolume: true,
  });
  assert.deepEqual(detectDeviceIdentity({ desktopPlatform: "linux" }), {
    name: "Aurral on Linux",
    kind: "desktop",
    canSetVolume: true,
  });
  assert.deepEqual(
    detectDeviceIdentity({
      desktopPlatform: null,
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    }),
    {
      name: "Safari on iPhone",
      kind: "mobile",
      canSetVolume: false,
    },
  );
  assert.deepEqual(
    detectDeviceIdentity({
      desktopPlatform: null,
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    }),
    {
      name: "Chrome on Mac",
      kind: "web",
      canSetVolume: true,
    },
  );
});

test("buildTransferPayload strips auth tokens and windows large queues around currentIndex", () => {
  const queue = Array.from({ length: 120 }, (_, i) => makeEntry(i));
  const playbackOrder = queue.map((_, i) => i);
  const payload = buildTransferPayload(
    {
      queue,
      playbackOrder,
      currentIndex: 80,
      position: 45.5,
      isShuffleEnabled: false,
      repeatMode: "all",
      source: { type: "album", id: 1, label: "In Rainbows", href: "/album/1" },
      autoplay: true,
    },
    30,
  );

  assert.ok(payload);
  assert.equal(payload.queue.length, 30);
  assert.equal(payload.playbackOrder.length, 30);
  const current = payload.queue[payload.playbackOrder[payload.currentIndex] ?? -1];
  assert.equal(current?.entryId, "entry-80");
  assert.equal(current?.src, "/library/stream/1/80");
  assert.equal(current?.artwork, "/library/artwork/1");
  assert.equal(payload.position, 45.5);
  assert.equal(payload.autoplay, true);
});

test("interpolatePosition advances smoothly only while playing and clamps to duration", () => {
  assert.equal(interpolatePosition(30, 180, false, 1000, 11_000), 30);
  assert.equal(interpolatePosition(30, 180, true, 1000, 11_000), 40);
  assert.equal(interpolatePosition(175, 180, true, 1000, 20_000), 180);
});

test("executeConnectCommand enforces queue revisions, isolates remote volume, and surfaces autoplay blocks", async () => {
  const calls: string[] = [];
  let revision = 5;

  const handlers: LocalCommandHandlers = {
    getRevision: () => revision,
    isRunning: () => false,
    togglePlayPause: () => calls.push("toggle"),
    playLocal: async () => "blocked",
    pauseLocal: () => calls.push("pause"),
    playNext: () => calls.push("next"),
    playPrevious: () => calls.push("prev"),
    seek: (pos) => calls.push(`seek:${pos}`),
    setVolumeRemote: (v) => calls.push(`remote-vol:${v}`),
    setMutedRemote: (m) => calls.push(`remote-mute:${m}`),
    toggleMuteRemote: () => calls.push("remote-toggle-mute"),
    setShuffleEnabled: () => {},
    toggleShuffle: () => {},
    toggleRepeat: () => {},
    skipTo: (idx) => calls.push(`skip:${idx}`),
    removeFromQueue: (id) => calls.push(`remove:${id}`),
    reorderUpcoming: () => {},
    clearQueue: () => {
      revision += 1;
      calls.push("clear");
      return () => {};
    },
    playQueue: () => true,
    queueNext: () => "queued",
    addToQueue: () => "queued",
    startRadio: async () => true,
    startLibraryQueue: async () => true,
    exportSnapshot: () => ({
      queue: [],
      playbackOrder: [],
      currentIndex: -1,
      position: 12,
      isShuffleEnabled: false,
      repeatMode: "off",
      source: null,
      autoplay: true,
    }),
    importSnapshot: async () => ({ ok: true, autoplayBlocked: true, revision: ++revision }),
  };

  const playOutcome = await executeConnectCommand({ type: "toggle_play_pause" }, handlers);
  assert.deepEqual(playOutcome, { ok: true, autoplayBlocked: true });

  const staleRemove = await executeConnectCommand(
    { type: "remove_entry", entryId: "e1", revision: 4 },
    handlers,
  );
  assert.equal(staleRemove.ok, false);

  await executeConnectCommand({ type: "set_volume", volume: 0.4 }, handlers);
  const exported = await executeConnectCommand({ type: "export_snapshot" }, handlers);
  assert.equal(exported.ok, true);
  assert.equal(exported.snapshot?.position, 12);

  assert.deepEqual(calls, ["remote-vol:0.4", "pause"]);
});
