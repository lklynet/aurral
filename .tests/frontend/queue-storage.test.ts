import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import {
  initialQueueState,
  queueReducer,
  normalizeQueueTrack,
} from "../../frontend/src/utils/audioQueue.ts";
import {
  canResolveRestoredQueue,
  deviceName,
  matchedRestoreResolution,
  parseStoredQueue,
  remoteQueueFor,
  remoteQueueKey,
  remoteQueueStep,
  resolutionForRestoredQueue,
  restoredStreamPositions,
  serializeQueue,
} from "../../frontend/src/utils/queueStorage.ts";
import { requireFixture } from "../playlists/fixtures.ts";

const makeTracks = (count: number, token: string = "old-token") =>
  Array.from({ length: count }, (_, index) =>
    normalizeQueueTrack({
      id: `t${index}`,
      title: `Track ${index}`,
      src: `/api/library/stream/t${index}?token=${token}&quality=original`,
      artwork: `/api/covers/t${index}.jpg`,
    }),
  );

const playing = (
  tracks: Parameters<typeof normalizeQueueTrack>[0][],
  options: Partial<Extract<Parameters<typeof queueReducer>[1], { type: "PLAY_QUEUE" }>> = {},
) =>
  queueReducer(initialQueueState, {
    type: "PLAY_QUEUE",
    tracks: tracks.map((track) => normalizeQueueTrack(track)),
    source: { type: "playlist", id: "p1", label: "Mix", href: "/library/playlists/p1" },
    ...options,
  });

const restore = (
  state: import("../../frontend/src/utils/audioQueue.ts").QueueState,
  options: Parameters<typeof parseStoredQueue>[1] & Parameters<typeof serializeQueue>[1],
) => {
  const saved = parseStoredQueue(serializeQueue(state, options), options);
  return saved && queueReducer(initialQueueState, { type: "RESTORE_QUEUE", ...saved });
};

const titles = (state: import("../../frontend/src/utils/audioQueue.ts").QueueState) =>
  state.playbackOrder.map((index) => requireFixture(state.queue[index]).title);

test("a reload brings back the same queue, order, and place, paused", () => {
  let state = playing(makeTracks(6), { shuffle: true });
  state = queueReducer(state, { type: "NEXT" });
  state = queueReducer(state, { type: "NEXT" });
  state = queueReducer(state, { type: "TOGGLE_REPEAT" });

  const restored = restore(state, { owner: "u1", position: 42.5, token: "old-token" });
  assert.ok(restored != null);

  assert.deepEqual(titles(restored), titles(state));
  assert.equal(restored.currentIndex, 2);
  assert.equal(restored.isShuffleEnabled, true);
  assert.equal(restored.repeatMode, "all");
  assert.equal(restored.source?.label, "Mix");
  assert.equal(restored.source?.href, "/library/playlists/p1");
  assert.equal(restored.autoplay, false);
  const reloaded = parseStoredQueue(
    serializeQueue(state, { owner: "u1", position: 42.5, seen: 1700 }),
    { owner: "u1" },
  );
  assert.equal(reloaded?.position, 42.5);
  assert.equal(reloaded?.seen, 1700);

  const unshuffled = queueReducer(restored, { type: "SET_SHUFFLE", enabled: false });
  assert.deepEqual(
    unshuffled.queue.map((track) => track.title),
    makeTracks(6).map((track) => track.title),
  );

  const richTrack = {
    id: "preview-1",
    title: "Preview Song",
    artist: "Artist",
    album: "Album",
    src: "https://cdn.example/preview.mp3",
    isPreview: true,
    quality: {
      format: "FLAC",
      bitrate: 960,
      sampleRate: 44100,
      bitsPerSample: 16,
      audioFormat: "FLAC",
      quality: { name: "FLAC" },
    },
    download: {
      artistName: "Artist",
      trackName: "Preview Song",
      albumName: "Album",
      artistMbid: "artist-mbid",
      albumMbid: "album-mbid",
      releaseMbid: "release-mbid",
      trackMbid: "track-mbid",
      releaseYear: "2024",
      durationMs: 210_000,
      trackNumber: 3,
      discNumber: 1,
      reason: null,
      libraryTrackId: null,
      libraryAlbumId: null,
      artistAliases: [],
    },
  };
  const restoredRich = restore(playing([richTrack]), { owner: "u1" });
  assert.deepEqual(restoredRich?.queue[0]?.quality, richTrack.quality);
  assert.deepEqual(restoredRich?.queue[0]?.download, richTrack.download);
});

test("the session token never reaches storage and the current one is used after a reload", () => {
  const state = playing(makeTracks(2, "secret-token"));
  const stored = serializeQueue(state, { owner: "u1" });
  assert.ok(stored != null);

  assert.equal(stored.includes("secret-token"), false);

  const restored = parseStoredQueue(stored, { owner: "u1", token: "fresh-token" });
  assert.ok(restored != null);
  assert.ok(restored.queue[0]?.src);
  const src = new URL(restored.queue[0].src, "http://aurral.test");
  assert.equal(src.searchParams.get("token"), "fresh-token");
  assert.equal(src.searchParams.get("quality"), "original");
  assert.equal(restored.queue[0]?.artwork, "/api/covers/t0.jpg");
});

test("a queue saved by Aurral 2 plays from the current stream route", () => {
  const stored = serializeQueue(playing(makeTracks(1)), { owner: "u1" });
  assert.ok(stored != null);
  const fromV2 = stored.replace("/api/library/stream/", "/api/library/canonical-stream/");

  const restored = parseStoredQueue(fromV2, { owner: "u1", token: "fresh-token" });
  assert.equal(
    restored?.queue[0]?.src,
    "/api/library/stream/t0?quality=original&token=fresh-token",
  );
});

test("another user's saved queue or unreadable data is not restored", () => {
  const stored = serializeQueue(playing(makeTracks(3)), { owner: "u1" });
  assert.ok(stored != null);

  assert.equal(parseStoredQueue(stored, { owner: "u2" }), null);
  assert.equal(parseStoredQueue(stored, { owner: null }), null);
  assert.equal(parseStoredQueue("{not json", { owner: "u1" }), null);
  assert.equal(
    parseStoredQueue(JSON.stringify({ ...JSON.parse(stored), version: 2 }), { owner: "u1" }),
    null,
  );
  assert.equal(
    parseStoredQueue(JSON.stringify({ ...JSON.parse(stored), playbackOrder: [0, 0, 1] }), {
      owner: "u1",
    }),
    null,
  );
  assert.equal(serializeQueue(initialQueueState, { owner: "u1" }), null);
});

test("a very long queue is saved around the current track", () => {
  let state = playing(makeTracks(1000));
  state = queueReducer(state, { type: "SKIP_TO", index: 600 });

  const stored = serializeQueue(state, { owner: "u1" });
  assert.ok(stored != null);
  const restored = restore(state, { owner: "u1" });
  assert.ok(restored != null);

  assert.ok(stored.length < 100_000);
  assert.ok(restored.queue.length <= 200);
  assert.equal(
    restored.queue[restored.playbackOrder[restored.currentIndex] ?? -1]?.title,
    "Track 600",
  );
  assert.equal(
    restored.queue[restored.playbackOrder[restored.currentIndex + 1] ?? -1]?.title,
    "Track 601",
  );
  assert.equal(
    restored.queue[restored.playbackOrder[restored.currentIndex - 1] ?? -1]?.title,
    "Track 599",
  );

  const nearEnd = queueReducer(state, { type: "SKIP_TO", index: 995 });
  const restoredNearEnd = restore(nearEnd, { owner: "u1" });
  assert.ok(restoredNearEnd != null);
  assert.equal(titles(restoredNearEnd).at(-1), "Track 999");
  assert.equal(restoredNearEnd.queue.length, 200);
});

test("a saved queue does not replace something that is already playing", () => {
  const saved = parseStoredQueue(serializeQueue(playing(makeTracks(3)), { owner: "u1" }), {
    owner: "u1",
  });
  const current = playing([{ id: "x", title: "Now", src: "/x.mp3" }]);

  assert.ok(saved);
  assert.equal(queueReducer(current, { type: "RESTORE_QUEUE", ...saved }), current);
});

test("other devices get the Aurral tracks around the current one, without previews", () => {
  const state = queueReducer(
    playing([
      { id: "a", src: "/api/library/stream/1/11?token=secret" },
      { id: "b", src: "https://cdn.example/preview.mp3" },
      { id: "c", src: "/api/playlists/stream/job%201?token=secret" },
    ]),
    { type: "SKIP_TO", index: 2 },
  );

  assert.deepEqual(remoteQueueFor(state, 12.3456), {
    streamPaths: ["/library/stream/1/11", "/playlists/stream/job%201"],
    current: 1,
    positionMs: 12346,
  });
  assert.equal(remoteQueueFor(queueReducer(state, { type: "SKIP_TO", index: 1 }), 0), null);
  assert.equal(remoteQueueFor(initialQueueState, 0), null);
});

test("another device's newer queue loads into an empty player and is offered over a queued one", () => {
  const remote = { changed: 2000, changedBy: "Aurral Pocket on iPhone 1a2b" };
  const here = { device: "Aurral web 80bf448e", seen: 1000 };

  assert.equal(remoteQueueStep(remote, { ...here, queued: false }), "load");
  assert.equal(remoteQueueStep(remote, { ...here, queued: true }), "offer");
  assert.equal(remoteQueueStep(remote, { ...here, seen: 2000, queued: true }), null);
  assert.equal(
    remoteQueueStep({ ...remote, changedBy: here.device }, { ...here, queued: false }),
    null,
  );
});

test("a saved queue remembers which server queue it matched", () => {
  const state = playing(makeTracks(2));
  const remote = remoteQueueFor(state, 5);
  assert.ok(remote);
  const key = remoteQueueKey(remote);
  assert.equal(key, JSON.stringify([remote.streamPaths, remote.current]));
  assert.equal(remoteQueueKey(null), null);

  const saved = parseStoredQueue(
    serializeQueue(state, {
      owner: "u1",
      seen: 99,
      remoteKey: key,
      device: "Aurral web 1a2b",
    }),
    { owner: "u1" },
  );
  assert.equal(saved?.seen, 99);
  assert.equal(saved?.remoteKey, key);
  assert.equal(saved?.device, "Aurral web 1a2b");
  const older = parseStoredQueue(serializeQueue(state, { owner: "u1" }), { owner: "u1" });
  assert.equal(older?.remoteKey, null);
  assert.equal(older?.device, null);
});

test("restoring counts only the entries a server queue can resolve", () => {
  const state = queueReducer(initialQueueState, {
    type: "PLAY_QUEUE",
    tracks: [
      normalizeQueueTrack({ id: "a", src: "/api/library/stream/1/11" }),
      normalizeQueueTrack({ id: "b", src: "https://cdn.example/preview.mp3" }),
      normalizeQueueTrack({ id: "c", src: "/api/playlists/stream/job%201" }),
    ],
  });
  assert.deepEqual(restoredStreamPositions(state), [0, 2]);
});

test("a restored queue resolves only when it is the same saved queue and untouched", () => {
  const base = {
    currentIndex: 2,
    revision: 7,
    storedRevision: 7,
    userActions: 0,
    running: false,
    remoteChanged: 2000,
    seen: 1000,
    key: "key",
    syncedKey: "key",
  };
  assert.equal(canResolveRestoredQueue(base), true);
  assert.equal(canResolveRestoredQueue({ ...base, userActions: 1 }), false);
  assert.equal(canResolveRestoredQueue({ ...base, running: true }), false);
  assert.equal(canResolveRestoredQueue({ ...base, revision: 8 }), false);
  assert.equal(canResolveRestoredQueue({ ...base, remoteChanged: 999 }), false);
  assert.equal(canResolveRestoredQueue({ ...base, key: null }), false);
  assert.equal(canResolveRestoredQueue({ ...base, syncedKey: "older" }), false);
  assert.equal(canResolveRestoredQueue({ ...base, syncedKey: null }), true);
  assert.equal(
    canResolveRestoredQueue({ ...base, syncedKey: null, seen: 0, remoteChanged: 2000 }),
    false,
  );
});

test("a restored queue resolves streamed entries in place and keeps previews", () => {
  const state = queueReducer(initialQueueState, {
    type: "PLAY_QUEUE",
    tracks: [
      normalizeQueueTrack({ id: "a", src: "/api/library/stream/1/11" }),
      normalizeQueueTrack({ id: "b", src: "https://cdn.example/preview.mp3", isPreview: true }),
      normalizeQueueTrack({ id: "c", src: "/api/library/stream/1/13" }),
    ],
  });
  const resolution = resolutionForRestoredQueue(state, {
    tracks: [
      { id: "a", title: "A", streamPath: "/library/stream/2/21" },
      { id: "c", title: "C", streamPath: "/library/stream/2/23" },
    ],
    currentIndex: 1,
  });

  assert.ok(resolution);
  assert.equal(resolution.tracks.length, 3);
  assert.equal(resolution.tracks[1], undefined);
  assert.ok((resolution.tracks[0]?.src ?? "").includes("/library/stream/2/21"));
  assert.ok((resolution.tracks[2]?.src ?? "").includes("/library/stream/2/23"));
  assert.equal(resolution.currentEntryId, state.queue[2]?.entryId);
});

test("a shorter server queue never replaces the restored queue", () => {
  const state = queueReducer(initialQueueState, {
    type: "PLAY_QUEUE",
    tracks: [
      normalizeQueueTrack({ id: "a", src: "/api/library/stream/1/11" }),
      normalizeQueueTrack({ id: "c", src: "/api/library/stream/1/13" }),
    ],
  });
  assert.equal(
    resolutionForRestoredQueue(state, {
      tracks: [{ id: "a", title: "A", streamPath: "/library/stream/2/21" }],
      currentIndex: 0,
    }),
    null,
  );
});

test("a stale restored queue refreshes matching songs by their stable id and keeps the rest", () => {
  let state = queueReducer(initialQueueState, {
    type: "PLAY_QUEUE",
    tracks: [
      normalizeQueueTrack({
        id: "a",
        title: "A",
        src: "/api/library/stream/1/11",
        trackMbid: "mbid-a",
      }),
      normalizeQueueTrack({
        id: "b",
        title: "B",
        src: "https://cdn.example/preview.mp3",
        trackMbid: "mbid-b",
        isPreview: true,
      }),
      normalizeQueueTrack({
        id: "c",
        title: "C",
        src: "/api/library/stream/1/13",
        trackMbid: "mbid-c",
      }),
      normalizeQueueTrack({
        id: "d",
        title: "D",
        src: "/api/library/stream/1/14",
        trackMbid: "mbid-d",
      }),
    ],
  });
  state = queueReducer(state, { type: "SKIP_TO", index: 2 });
  const resolution = matchedRestoreResolution(state, {
    tracks: [
      { id: "b", title: "B", streamPath: "/library/stream/2/22", trackMbid: "mbid-b" },
      { id: "c", title: "C", streamPath: "/library/stream/2/23", trackMbid: "mbid-c" },
      { id: "a", title: "A", streamPath: "/library/stream/2/21", trackMbid: "mbid-a" },
    ],
  });

  assert.ok(resolution);
  assert.equal(resolution.tracks.length, 4);
  assert.ok((resolution.tracks[0]?.src ?? "").includes("/library/stream/2/21"));
  assert.equal(resolution.tracks[1], undefined);
  assert.ok((resolution.tracks[2]?.src ?? "").includes("/library/stream/2/23"));
  assert.equal(resolution.tracks[3], undefined);
  assert.equal(resolution.currentEntryId, state.queue[2]?.entryId);
});

test("matching songs by stable id keeps duplicate copies in order", () => {
  const state = playing([
    { id: "a1", src: "/api/library/stream/1/11", trackMbid: "same" },
    { id: "a2", src: "/api/library/stream/1/12", trackMbid: "same" },
  ]);
  const resolution = matchedRestoreResolution(state, {
    tracks: [
      { id: "b1", streamPath: "/library/stream/2/21", trackMbid: "same" },
      { id: "b2", streamPath: "/library/stream/2/22", trackMbid: "same" },
    ],
  });

  assert.ok(resolution);
  assert.ok((resolution.tracks[0]?.src ?? "").includes("/library/stream/2/21"));
  assert.ok((resolution.tracks[1]?.src ?? "").includes("/library/stream/2/22"));
});

test("matching by stable id does nothing without a recording id", () => {
  const state = playing(makeTracks(2));
  assert.equal(
    matchedRestoreResolution(state, {
      tracks: [{ id: "x", streamPath: "/library/stream/9/99" }],
    }),
    null,
  );
});

test("devices drop the tag that tells two Aurral players apart", () => {
  assert.equal(deviceName("Aurral web 80bf448e"), "Aurral web");
  assert.equal(deviceName("Aurral Pocket on iPhone 1a2b"), "Aurral Pocket on iPhone");
  assert.equal(deviceName("Feishin"), "Feishin");
});
