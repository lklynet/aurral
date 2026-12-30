import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import type { QueueEntry } from "../../frontend/src/utils/audioQueue.ts";
import {
  buildTransferPayload,
  buildTransferWindow,
  deserializeConnectTrack,
  detectDeviceIdentity,
  interpolatePosition,
} from "../../frontend/src/utils/connectDevice.ts";
import {
  executeConnectCommand,
  mergeReorderedUpcoming,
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
  assert.deepEqual(detectDeviceIdentity({ desktopPlatform: "android" }), {
    name: "Aurral on Android",
    kind: "mobile",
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
  assert.equal(deserializeConnectTrack(current).queueSource, undefined);
  assert.equal(deserializeConnectTrack({ ...current, queued: true }).queued, true);
  assert.equal(current?.src, "/library/stream/1/80");
  assert.equal(current?.artwork, "/library/artwork/1");
  assert.equal(payload.position, 45.5);
  assert.equal(payload.autoplay, true);

  const smallWindow = buildTransferWindow(
    {
      queue,
      playbackOrder,
      currentIndex: 30,
      position: 0,
      isShuffleEnabled: false,
      repeatMode: "off",
      source: null,
      autoplay: false,
    },
    20,
  );
  assert.ok(smallWindow);
  assert.equal(smallWindow.windowStart, 11);
  assert.equal(smallWindow.payload.currentIndex, 19);
  assert.equal(
    smallWindow.payload.queue[
      smallWindow.payload.playbackOrder[smallWindow.payload.currentIndex] ?? -1
    ]?.entryId,
    "entry-30",
  );

  const entryWithQuery = makeEntry(5);
  entryWithQuery.src = "/api/library/stream/1/5?format=flac&token=secret-token";
  const single = buildTransferPayload({
    queue: [entryWithQuery],
    playbackOrder: [0],
    currentIndex: 0,
    position: 0,
    isShuffleEnabled: false,
    repeatMode: "off",
    source: null,
    autoplay: false,
  });
  assert.equal(single?.queue[0]?.src, "/library/stream/1/5?format=flac");
  const restored = deserializeConnectTrack(single.queue[0]);
  assert.equal(restored.src, "/api/library/stream/1/5?format=flac");
  assert.equal(restored.artwork, "/api/library/artwork/1");
});

test("interpolatePosition advances smoothly only while playing and clamps to duration", () => {
  assert.equal(interpolatePosition(30, 180, false, 1000, 11_000), 30);
  assert.equal(interpolatePosition(30, 180, true, 1000, 11_000), 40);
  assert.equal(interpolatePosition(175, 180, true, 1000, 20_000), 180);
});

test("executeConnectCommand enforces queue revisions, merges windowed reorders, and runs target-side undo", async () => {
  assert.deepEqual(mergeReorderedUpcoming(["a", "b", "c", "d", "e"], ["c", "a", "b"]), [
    "c",
    "a",
    "b",
    "d",
    "e",
  ]);
  assert.equal(mergeReorderedUpcoming(["a", "b"], ["a", "missing"]), null);

  const calls: string[] = [];
  let revision = 5;
  const pendingUndos = new Map<string, { expectedRevision: number; run: () => void }>();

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
    setAutoplayEnabled: (enabled) => calls.push(`autoplay:${enabled}`),
    skipTo: (idx) => calls.push(`skip:${idx}`),
    removeFromQueue: (id) => calls.push(`remove:${id}`),
    getUpcomingEntryIds: () => ["u1", "u2", "u3", "u4"],
    reorderUpcoming: (entryIds) => calls.push(`reorder:${entryIds.join(",")}`),
    clearQueue: () => {
      calls.push("clear");
      return () => calls.push("undo-clear-queue");
    },
    clearUpcoming: () => {
      calls.push("clear-upcoming");
      return () => calls.push("undo-clear-upcoming");
    },
    registerUndo: (run, expectedRevision) => {
      const token = `tok-${pendingUndos.size + 1}`;
      pendingUndos.set(token, { expectedRevision, run });
      return token;
    },
    runUndo: (token, currentRevision) => {
      const entry = pendingUndos.get(token);
      if (!entry || entry.expectedRevision !== currentRevision) return false;
      pendingUndos.delete(token);
      entry.run();
      return true;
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

  const partialReorder = await executeConnectCommand(
    { type: "reorder_upcoming", entryIds: ["u2", "u1"], revision: 5 },
    handlers,
  );
  assert.equal(partialReorder.ok, true);

  await executeConnectCommand({ type: "set_volume", volume: 0.4 }, handlers);
  await executeConnectCommand({ type: "set_autoplay", enabled: false }, handlers);

  const clearUpcomingOutcome = await executeConnectCommand(
    { type: "clear_upcoming", revision: 5 },
    handlers,
  );
  assert.equal(clearUpcomingOutcome.ok, true);
  assert.equal(clearUpcomingOutcome.revision, 5);
  assert.ok(clearUpcomingOutcome.undoToken);

  const undoUpcoming = await executeConnectCommand(
    {
      type: "undo_clear",
      undoToken: clearUpcomingOutcome.undoToken,
      expectedRevision: 5,
    },
    handlers,
  );
  assert.equal(undoUpcoming.ok, true);

  const clearOutcome = await executeConnectCommand({ type: "clear_queue", revision: 5 }, handlers);
  assert.equal(clearOutcome.ok, true);
  assert.equal(clearOutcome.revision, 6);
  assert.ok(clearOutcome.undoToken);

  revision = 6;
  const undoClear = await executeConnectCommand(
    {
      type: "undo_clear",
      undoToken: clearOutcome.undoToken,
      expectedRevision: 6,
    },
    handlers,
  );
  assert.equal(undoClear.ok, true);

  const reusedUndo = await executeConnectCommand(
    {
      type: "undo_clear",
      undoToken: clearOutcome.undoToken,
      expectedRevision: 6,
    },
    handlers,
  );
  assert.equal(reusedUndo.ok, false);

  const exported = await executeConnectCommand({ type: "export_snapshot" }, handlers);
  assert.equal(exported.ok, true);
  assert.equal(exported.snapshot?.position, 12);

  assert.deepEqual(calls, [
    "reorder:u2,u1,u3,u4",
    "remote-vol:0.4",
    "autoplay:false",
    "clear-upcoming",
    "undo-clear-upcoming",
    "clear",
    "undo-clear-queue",
    "pause",
  ]);
});
