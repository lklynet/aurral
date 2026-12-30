import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";

import {
  AUTOPLAY_SOURCE,
  getUpcomingTracks,
  initialQueueState,
  findPlaybackTrack,
  canFinishDownloadPlayback,
  downloadPlaybackAction,
  playlistPlaybackSource,
  normalizePlaylistQueueTrack,
  normalizeQueueTrack,
  normalizePreviewTrack,
  queueReducer,
  resolveTrackStreamFormat,
  shouldRestartTrack,
  trackEnded,
  withOrigin,
  withTrackParam,
} from "../../frontend/src/utils/audioQueue.ts";
import { getPlaylistTrackStreamUrl } from "../../frontend/src/utils/api/playlistUrls.ts";
import { requireFixture } from "../playlists/fixtures.ts";

const track = {
  id: "flow-track",
  trackName: "Track",
  artistName: "Artist",
  streamUrl: "/stream/flow-track",
};

test("flow playback can opt out of listening history", () => {
  assert.equal(normalizePlaylistQueueTrack(track).recordHistory, true);
  assert.equal(normalizePlaylistQueueTrack(track, { recordHistory: false }).recordHistory, false);
});

test("playlist and saved Flow previews preserve the listening history preference", () => {
  for (const sample of [
    { ...track, isPreview: true },
    { ...track, status: "saved" as const },
  ]) {
    const queued = normalizePlaylistQueueTrack(sample, { recordHistory: true });
    assert.equal(queued.isPreview, true);
    assert.equal(queued.recordHistory, true);
    assert.equal(
      normalizePlaylistQueueTrack(sample, { recordHistory: false }).recordHistory,
      false,
    );
    assert.equal(findPlaybackTrack([sample], queued), sample);
    assert.equal(findPlaybackTrack([track], queued), undefined);
    assert.equal(findPlaybackTrack([queued], normalizePlaylistQueueTrack(track)), undefined);
  }
  assert.equal(normalizePlaylistQueueTrack(track).isPreview, false);
});

test("playlist playback uses the Library file even if a refresh replaces the playlist entry", () => {
  const job = { id: "membership", status: "done", libraryAlbumId: 7, libraryTrackId: 42 } as const;
  assert.equal(getPlaylistTrackStreamUrl(job), "/api/library/stream/7/42");
  assert.equal(
    getPlaylistTrackStreamUrl({ ...job, status: "saved" }),
    "/api/playlists/stream/membership",
  );
  assert.equal(
    getPlaylistTrackStreamUrl({ id: "flow", status: "done" }),
    "/api/playlists/stream/flow",
  );
  assert.equal(getPlaylistTrackStreamUrl({ ...job, status: "pending" }), null);
});

test("sync keeps the playing song attached to its playlist across the change of row IDs", () => {
  const catalog = { provider: "deezer", id: "42" } as const;
  const saved = { id: "local", name: "Mix" };
  const playing = normalizePlaylistQueueTrack({ ...track, id: "12", libraryTrackId: 12 });
  const row = { ...track, id: "job", libraryTrackId: 12 };
  const synced = playlistPlaybackSource(saved, catalog);
  assert.deepEqual(synced, playlistPlaybackSource({ ...catalog, name: "Mix" }));
  assert.equal(synced.href, "/discover/playlists/deezer/42");
  assert.equal(playlistPlaybackSource(saved).href, "/library/playlists/local");
  assert.notEqual(synced.type, playlistPlaybackSource(saved).type);
  assert.equal(findPlaybackTrack([row], playing), row);
  assert.equal(findPlaybackTrack([row], { ...playing, libraryTrackId: "12" }), row);
  const repeat = { ...row, id: "repeat" };
  assert.equal(findPlaybackTrack([row, repeat], normalizePlaylistQueueTrack(repeat)), repeat);
  assert.equal(findPlaybackTrack([row], { ...playing, libraryTrackId: 25 }), undefined);
  const clip = normalizePlaylistQueueTrack({ ...track, isPreview: true });
  const sample = { ...track, id: "queued", isPreview: true };
  assert.equal(findPlaybackTrack([sample], clip), sample);
  assert.equal(findPlaybackTrack([row], clip), undefined);
  assert.equal(findPlaybackTrack([{ ...sample, artistName: "Someone else" }], clip), undefined);
});

test("download offers play while idle or previewing the song, and queue during music", () => {
  const download = { ...track, trackMbid: "recording" };
  const currentTrack = normalizeQueueTrack({ ...download, id: "library" });
  const playing = { currentTrack, currentIndex: 0, isPlaying: true, isStarting: false };
  assert.equal(
    downloadPlaybackAction(download, {
      ...playing,
      currentTrack: null,
      currentIndex: -1,
      isPlaying: false,
    }),
    "play",
  );
  assert.equal(downloadPlaybackAction(download, { ...playing, isPlaying: false }), "play");
  assert.equal(
    downloadPlaybackAction(download, {
      ...playing,
      currentTrack: { ...currentTrack, isPreview: true },
    }),
    "play",
  );
  assert.equal(downloadPlaybackAction({ ...download, trackMbid: "other" }, playing), "queue");
  assert.equal(
    downloadPlaybackAction({ ...track, artistName: "Another artist" }, playing),
    "queue",
  );
  assert.equal(downloadPlaybackAction(download, playing), null);
  assert.equal(downloadPlaybackAction(track, playing), null);
});

test("previews and playlist tracks keep their cover so the player and album-art theme can show it", () => {
  const topTrack = normalizePreviewTrack(
    { id: "1", title: "Song", preview_url: "https://p/1.mp3", artworkUrl: "https://c/top.jpg" },
    "Artist",
  );
  assert.equal(topTrack.artwork, "https://c/top.jpg");

  const releaseTrack = normalizePreviewTrack(
    { id: "2", title: "Song", preview_url: "https://p/2.mp3" },
    "Artist",
    { artwork: "https://c/release.jpg" },
  );
  assert.equal(releaseTrack.artwork, "https://c/release.jpg");

  const editorialTrack = normalizePlaylistQueueTrack({
    ...track,
    artworkUrl: "https://c/editorial.jpg",
  });
  assert.equal(editorialTrack.artwork, "https://c/editorial.jpg");
});

test("a server-relative preview plays from the configured API address", (t) => {
  vi.stubEnv("VITE_API_URL", "https://music.example/aurral/api");
  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const preview = normalizePreviewTrack(
    { id: "7", title: "Song", preview_url: "/api/deezer/preview/7.mp3" },
    "Artist",
  );
  assert.equal(preview.src, "https://music.example/aurral/api/deezer/preview/7.mp3");
  assert.equal(preview.streamFormat, "mp3");
});

test("artwork changes update matching queue entries without restarting playback", () => {
  const playing = startQueue({
    tracks: [
      {
        ...requireFixture(queueTracks[0]),
        libraryTrackId: 10,
        libraryAlbumId: 20,
        artwork: "old-track.jpg",
        artworkSource: "track",
      },
      {
        ...requireFixture(queueTracks[1]),
        libraryTrackId: 11,
        libraryAlbumId: 20,
        artwork: "old-album.jpg",
        artworkSource: "album",
      },
      { ...requireFixture(queueTracks[2]), artwork: "old-playlist.jpg" },
    ],
  });

  const trackUpdated = queueReducer(playing, {
    type: "UPDATE_ARTWORK",
    target: { libraryTrackId: 10 },
    artwork: "new-track.jpg",
    artworkSource: "track",
  });
  assert.equal(trackUpdated.queue[0]?.artwork, "new-track.jpg");
  assert.equal(trackUpdated.queue[1]?.artwork, "old-album.jpg");

  const albumUpdated = queueReducer(trackUpdated, {
    type: "UPDATE_ARTWORK",
    target: { libraryAlbumId: 20 },
    artwork: "new-album.jpg",
  });
  assert.equal(albumUpdated.queue[0]?.artwork, "new-track.jpg");
  assert.equal(albumUpdated.queue[1]?.artwork, "new-album.jpg");

  const trackReset = queueReducer(albumUpdated, {
    type: "UPDATE_ARTWORK",
    target: { libraryTrackId: 10 },
    artwork: "new-album.jpg",
    artworkSource: "album",
  });
  const albumUpdatedAgain = queueReducer(trackReset, {
    type: "UPDATE_ARTWORK",
    target: { libraryAlbumId: 20 },
    artwork: "newer-album.jpg",
    artworkSource: "album",
  });
  assert.equal(albumUpdatedAgain.queue[0]?.artwork, "newer-album.jpg");

  const playlistUpdated = queueReducer(albumUpdatedAgain, {
    type: "UPDATE_ARTWORK",
    target: { id: "t2" },
    artwork: null,
  });
  assert.equal(requireFixture(playlistUpdated.queue[2]).artwork, null);
  assert.equal(playlistUpdated.currentIndex, playing.currentIndex);
  assert.equal(playlistUpdated.queueRevision, playing.queueRevision);
});

test("album artwork changes preserve track overrides restored from older queues", () => {
  const restored = queueReducer(initialQueueState, {
    type: "RESTORE_QUEUE",
    queue: [
      {
        ...requireFixture(queueTracks[0]),
        libraryTrackId: 10,
        libraryAlbumId: 20,
        artwork: "/api/library/artwork/track/10?v=old",
      },
      {
        ...requireFixture(queueTracks[1]),
        libraryTrackId: 11,
        libraryAlbumId: 20,
        artwork: "/api/library/artwork/album/20?v=old",
      },
    ],
    currentIndex: 0,
    playbackOrder: [0, 1],
  });

  const updated = queueReducer(restored, {
    type: "UPDATE_ARTWORK",
    target: { libraryAlbumId: 20 },
    artwork: "/api/library/artwork/album/20?v=new",
    artworkSource: "album",
  });

  assert.equal(updated.queue[0]?.artwork, "/api/library/artwork/track/10?v=old");
  assert.equal(updated.queue[1]?.artwork, "/api/library/artwork/album/20?v=new");
});

const queueTracks = Array.from({ length: 8 }, (_, index) =>
  normalizeQueueTrack({
    id: `t${index}`,
    title: `Track ${index}`,
    src: `/stream/t${index}`,
  }),
);

const startQueue = (
  options: Partial<Extract<Parameters<typeof queueReducer>[1], { type: "PLAY_QUEUE" }>> = {},
) => queueReducer(initialQueueState, { type: "PLAY_QUEUE", tracks: queueTracks, ...options });

const currentId = (state: ReturnType<typeof queueReducer>) =>
  state.queue[state.playbackOrder[state.currentIndex] ?? -1]?.id;
const remainingIds = (state: ReturnType<typeof queueReducer>) =>
  state.playbackOrder
    .slice(state.currentIndex)
    .map((index) => requireFixture(state.queue[index]).id);
const allIds = queueTracks.map((track) => track.id);

test("Play and Shuffle preserve mixed queues and advance through previews", () => {
  const clip = normalizePreviewTrack({ id: "clip", preview_url: "/clip" }, "Artist");
  const mixed = [clip, ...queueTracks, { ...clip, id: "other" }];
  for (const shuffle of [false, true]) {
    const state = startQueue({ tracks: mixed, startTrackId: "t4", shuffle });
    assert.equal(currentId(state), "t4");
    assert.deepEqual(
      state.queue.map((entry) => entry.id),
      mixed.map((entry) => entry.id),
    );
  }
  const previews = startQueue({ tracks: [clip, { ...clip, id: "other" }] });
  assert.equal(currentId(queueReducer(previews, { type: "NEXT" })), "other");
});

test("shuffle play starts with the chosen track and still plays every other track once", () => {
  for (const startTrack of queueTracks) {
    const state = startQueue({ startTrackId: startTrack.id, shuffle: true });
    assert.equal(currentId(state), startTrack.id);
    assert.deepEqual([...remainingIds(state)].sort(), allIds);
  }
});

test("shuffle play without a chosen track plays every track and varies the first one", () => {
  const firstIds = new Set();
  for (let run = 0; run < 40; run += 1) {
    const state = startQueue({ shuffle: true });
    assert.deepEqual([...remainingIds(state)].sort(), allIds);
    firstIds.add(currentId(state));
  }
  assert.ok(firstIds.size > 1);
});

test("turning shuffle on keeps the current track and queues every other track after it", () => {
  const playing = startQueue({ startTrackId: "t5" });
  const shuffled = queueReducer(playing, { type: "SET_SHUFFLE", enabled: true });
  assert.equal(currentId(shuffled), "t5");
  assert.deepEqual([...remainingIds(shuffled)].sort(), allIds);

  const unshuffled = queueReducer(shuffled, { type: "SET_SHUFFLE", enabled: false });
  assert.equal(currentId(unshuffled), "t5");
  assert.deepEqual(remainingIds(unshuffled), ["t5", "t6", "t7"]);
});

test("the end of the queue keeps the queue, shuffle, and repeat and waits paused at the start", () => {
  let state = startQueue({ startTrackId: "t6", shuffle: false });
  state = queueReducer(state, { type: "SET_SHUFFLE", enabled: true });
  for (let step = 0; step < queueTracks.length - 1; step += 1) {
    state = queueReducer(state, { type: "NEXT" });
    assert.equal(state.autoplay, true);
  }
  const lastRevision = state.queueRevision;

  const ended = queueReducer(state, { type: "NEXT" });
  assert.equal(ended.queue.length, queueTracks.length);
  assert.equal(ended.currentIndex, 0);
  assert.equal(currentId(ended), "t6");
  assert.equal(ended.autoplay, false);
  assert.equal(ended.isShuffleEnabled, true);
  assert.ok(ended.queueRevision > lastRevision);

  const repeating = queueReducer(queueReducer(state, { type: "TOGGLE_REPEAT" }), { type: "NEXT" });
  assert.equal(repeating.repeatMode, "all");
  assert.equal(repeating.currentIndex, 0);
  assert.equal(repeating.autoplay, true);
});

test("previous restarts a track after three seconds and otherwise goes back one track", () => {
  const middle = startQueue({ startTrackId: "t3" });
  assert.equal(shouldRestartTrack(middle, 12), true);
  assert.equal(shouldRestartTrack(middle, 1), false);
  assert.equal(currentId(queueReducer(middle, { type: "PREVIOUS" })), "t2");

  const first = startQueue();
  assert.equal(shouldRestartTrack(first, 1), true);
  const repeatAll = queueReducer(first, { type: "TOGGLE_REPEAT" });
  assert.equal(shouldRestartTrack(repeatAll, 1), false);
  assert.equal(currentId(queueReducer(repeatAll, { type: "PREVIOUS" })), "t7");
});

test("shuffle stays on for every queue played next and the order always matches it", () => {
  const isInOrder = (state: import("../../frontend/src/utils/audioQueue.ts").QueueState) =>
    state.playbackOrder.every((queueIndex, index) => queueIndex === index);
  const shuffleOn = queueReducer(startQueue(), { type: "SET_SHUFFLE", enabled: true });
  const orders = new Set();
  for (let run = 0; run < 40; run += 1) {
    const chosen = queueReducer(shuffleOn, {
      type: "PLAY_QUEUE",
      tracks: queueTracks,
      startTrackId: "t4",
      shuffle: false,
      source: null,
    });
    assert.equal(chosen.isShuffleEnabled, true);
    assert.equal(currentId(chosen), "t4");
    assert.deepEqual([...remainingIds(chosen)].sort(), allIds);
    orders.add(chosen.playbackOrder.join());

    const playAll = queueReducer(shuffleOn, {
      type: "PLAY_QUEUE",
      tracks: queueTracks,
      startTrackId: null,
      shuffle: false,
      source: null,
    });
    assert.equal(playAll.isShuffleEnabled, true);
    assert.equal(currentId(playAll), "t0");
    assert.deepEqual([...remainingIds(playAll)].sort(), allIds);
  }
  assert.ok(orders.size > 1);

  const inOrder = startQueue({ startTrackId: "t4" });
  assert.equal(inOrder.isShuffleEnabled, false);
  assert.ok(isInOrder(inOrder));

  const cleared = queueReducer(queueReducer(shuffleOn, { type: "TOGGLE_REPEAT" }), {
    type: "CLEAR_QUEUE",
  });
  assert.equal(cleared.queue.length, 0);
  assert.equal(cleared.isShuffleEnabled, true);
  assert.equal(cleared.repeatMode, "all");
  assert.ok(cleared.queueRevision > shuffleOn.queueRevision);

  const shuffleButton = startQueue({ shuffle: true });
  assert.equal(shuffleButton.isShuffleEnabled, true);
  assert.equal(
    isInOrder(queueReducer(shuffleButton, { type: "SET_SHUFFLE", enabled: false })),
    true,
  );
});

const extra = (id: string) => normalizeQueueTrack({ id, title: id, src: `/stream/${id}` });
const upcomingIds = (state: import("../../frontend/src/utils/audioQueue.ts").QueueState) =>
  getUpcomingTracks(state).map(({ track }) => track.id);
const entryOf = (state: import("../../frontend/src/utils/audioQueue.ts").QueueState, id: string) =>
  state.queue.find((track) => track.id === id)!.entryId;
const insert = (
  state: import("../../frontend/src/utils/audioQueue.ts").QueueState,
  ids: string[],
  position: "next" | "end",
) => queueReducer(state, { type: "INSERT_TRACKS", tracks: ids.map(extra), position });

test("playback remembers the page it started from, except radio and autoplay, and links to the playing track", () => {
  const radio = { type: "radio", id: "{}", label: "Artist radio" };
  assert.deepEqual(withOrigin(null, "/search?q=a"), {
    type: "page",
    id: "/search?q=a",
    href: "/search?q=a",
  });
  assert.deepEqual(
    withOrigin({ type: "playlist", id: "p1", label: "Mix" }, "/library/playlists/p1"),
    {
      type: "playlist",
      id: "p1",
      label: "Mix",
      href: "/library/playlists/p1",
    },
  );
  assert.deepEqual(
    withOrigin(
      {
        type: "mix-playlist",
        id: "daily-1",
        label: "Daily Mix 1",
        href: "/discover/playlists/mix/daily-1",
      },
      "/discover",
    ),
    {
      type: "mix-playlist",
      id: "daily-1",
      label: "Daily Mix 1",
      href: "/discover/playlists/mix/daily-1",
    },
  );
  assert.equal(withOrigin(radio, "/library"), radio);
  assert.equal(withOrigin(AUTOPLAY_SOURCE, "/library"), AUTOPLAY_SOURCE);
  assert.equal(withTrackParam("/album/abc", 7), "/album/abc?track=7");
  assert.equal(
    withTrackParam("/library/tracks?page=3&sort=title", "12"),
    "/library/tracks?page=3&sort=title&track=12",
  );
  assert.equal(withTrackParam("/album/abc?track=1", 2), "/album/abc?track=2");
});

test("play next goes right after the current track and add to queue goes last, without restarting it", () => {
  const playing = startQueue({ startTrackId: "t5" });
  const queued = insert(insert(playing, ["x"], "next"), ["y"], "end");
  assert.equal(currentId(queued), "t5");
  assert.equal(queued.queueRevision, playing.queueRevision);
  assert.deepEqual(upcomingIds(queued), ["x", "y", "t6", "t7"]);
  assert.equal(currentId(queueReducer(queued, { type: "NEXT" })), "x");
});

test("songs outside the Library can be queued and play when their turn comes", () => {
  const clip = normalizePreviewTrack({ id: "clip", preview_url: "/clip" }, "Artist");
  const playing = startQueue({ startTrackId: "t5" });
  for (const position of ["next", "end"] as const) {
    const queued = queueReducer(playing, {
      type: "INSERT_TRACKS",
      position,
      tracks: [clip, extra("x")],
    });
    assert.deepEqual(upcomingIds(queued), ["clip", "x", "t6", "t7"]);
    const next = queueReducer(queued, { type: "NEXT" });
    assert.equal(currentId(next), "clip");
    assert.equal(currentId(queueReducer(next, { type: "NEXT" })), "x");
  }
});

test("queued tracks play in the order they were added, ahead of the rest of what's playing", () => {
  let state = startQueue({ startTrackId: "t4" });
  for (const id of ["a", "b"]) state = insert(state, [id], "end");
  state = insert(state, ["next"], "next");
  state = insert(state, ["c1", "c2"], "end");
  assert.deepEqual(upcomingIds(state), ["next", "a", "b", "c1", "c2", "t5", "t6", "t7"]);

  state = queueReducer(queueReducer(state, { type: "NEXT" }), { type: "NEXT" });
  assert.equal(currentId(state), "a");
  assert.deepEqual(upcomingIds(insert(state, ["d"], "end")).slice(0, 5), [
    "b",
    "c1",
    "c2",
    "d",
    "t5",
  ]);
});

test("adding an album to an empty queue and then another plays them one after the other", () => {
  const first = insert(initialQueueState, ["a1", "a2"], "end");
  assert.deepEqual(upcomingIds(insert(first, ["b1", "b2"], "end")), ["a2", "b1", "b2"]);
});

test("turning shuffle on or off keeps queued tracks next", () => {
  const queued = insert(startQueue({ startTrackId: "t4" }), ["x", "y"], "end");
  const shuffled = queueReducer(queued, { type: "SET_SHUFFLE", enabled: true });
  assert.deepEqual(upcomingIds(shuffled).slice(0, 2), ["x", "y"]);
  assert.equal(upcomingIds(shuffled).length, queueTracks.length + 1);

  let later = queueReducer(shuffled, { type: "NEXT" });
  later = queueReducer(queueReducer(later, { type: "NEXT" }), { type: "NEXT" });
  const unshuffled = queueReducer(insert(later, ["z"], "end"), {
    type: "SET_SHUFFLE",
    enabled: false,
  });
  assert.equal(currentId(unshuffled), currentId(later));
  assert.equal(upcomingIds(unshuffled)[0], "z");
});

test("with shuffle on, play next is next in the shuffle and stays next when shuffle turns off", () => {
  const shuffled = startQueue({ startTrackId: "t2", shuffle: true });
  const queued = insert(insert(shuffled, ["x"], "next"), ["y"], "end");
  assert.deepEqual(upcomingIds(queued).slice(0, 2), ["x", "y"]);
  assert.deepEqual(
    [...upcomingIds(queued)].sort(),
    [...allIds.filter((id) => id !== "t2"), "x", "y"].sort(),
  );

  const unshuffled = queueReducer(queued, { type: "SET_SHUFFLE", enabled: false });
  assert.equal(currentId(unshuffled), "t2");
  assert.deepEqual(upcomingIds(unshuffled), ["x", "y", "t3", "t4", "t5", "t6", "t7"]);
});

test("autoplay tracks stay after everything you queue and leave when autoplay or shuffle changes", () => {
  const playing = startQueue({ startTrackId: "t6" });
  const autoplayed = queueReducer(playing, {
    type: "EXTEND_QUEUE",
    tracks: ["a1", "a2"].map((id) => ({ ...extra(id), queueSource: AUTOPLAY_SOURCE })),
  });
  assert.equal(autoplayed.queueRevision, playing.queueRevision);
  assert.deepEqual(upcomingIds(autoplayed), ["t7", "a1", "a2"]);

  const queued = insert(autoplayed, ["y"], "end");
  assert.deepEqual(upcomingIds(queued), ["y", "t7", "a1", "a2"]);
  assert.deepEqual(upcomingIds(queueReducer(queued, { type: "CLEAR_UPCOMING" })), ["a1", "a2"]);
  assert.deepEqual(upcomingIds(queueReducer(queued, { type: "REMOVE_AUTOPLAY" })), ["y", "t7"]);

  const shuffled = queueReducer(queued, { type: "SET_SHUFFLE", enabled: true });
  assert.equal(currentId(shuffled), "t6");
  assert.ok(!upcomingIds(shuffled).some((id) => id === "a1" || id === "a2"));
  assert.ok(upcomingIds(shuffled).includes("y"));
});

test("turning repeat on drops prefetched autoplay tracks so the last track wraps to the playlist start", () => {
  const onLast = startQueue({ startTrackId: "t7" });
  const withAutoplay = queueReducer(onLast, {
    type: "EXTEND_QUEUE",
    tracks: ["a1", "a2"].map((id) => ({ ...extra(id), queueSource: AUTOPLAY_SOURCE })),
  });
  assert.deepEqual(upcomingIds(withAutoplay), ["a1", "a2"]);

  const repeatAll = queueReducer(withAutoplay, { type: "TOGGLE_REPEAT" });
  assert.equal(repeatAll.repeatMode, "all");
  assert.deepEqual(upcomingIds(repeatAll), ["t0", "t1", "t2", "t3", "t4", "t5", "t6"]);

  const ignoredExtension = queueReducer(repeatAll, {
    type: "EXTEND_QUEUE",
    tracks: ["a3"].map((id) => ({ ...extra(id), queueSource: AUTOPLAY_SOURCE })),
  });
  assert.equal(ignoredExtension, repeatAll);

  const looped = queueReducer(repeatAll, { type: "NEXT" });
  assert.equal(currentId(looped), "t0");
  assert.equal(looped.autoplay, true);
});

test("clearing up next ends a radio station so autoplay takes over", () => {
  const station = { type: "radio", id: "r", label: "Tricky radio", seed: { trackIds: ["1"] } };
  const playing = queueReducer(
    queueReducer(initialQueueState, { type: "PLAY_QUEUE", tracks: [extra("r0")], source: station }),
    {
      type: "EXTEND_QUEUE",
      tracks: ["r1", "r2"].map((id) => ({ ...extra(id), queueSource: station })),
    },
  );
  const cleared = queueReducer(queueReducer(playing, { type: "NEXT" }), { type: "CLEAR_UPCOMING" });
  assert.deepEqual(upcomingIds(cleared), []);
  assert.equal(cleared.source?.label, "Tricky radio");
  assert.equal(cleared.source?.seed, undefined);
  assert.ok(cleared.queue.every((entry) => entry.queueSource?.seed === undefined));
});

test("replacing upcoming library tracks keeps playback and manual queue items, and clear ends library refill", () => {
  const librarySource = {
    type: "native-library",
    id: "library",
    label: "Tracks",
    href: "/library/tracks",
    libraryQueue: { sort: "name", direction: "asc", nextOffset: 8, hasMore: true, partial: true },
  };
  const manualSource = { type: "native-library", id: "library", label: "Album", href: "/album/1" };
  const playing = startQueue({ startTrackId: "t2", source: librarySource });
  const withManual = queueReducer(playing, {
    type: "INSERT_TRACKS",
    tracks: [{ ...extra("manual"), queueSource: manualSource }],
    position: "next",
    source: manualSource,
  });
  const shuffled = queueReducer(withManual, { type: "SET_SHUFFLE", enabled: true });
  const nextSource = {
    ...librarySource,
    libraryQueue: { partial: true, hasMore: true },
  };
  const replaced = queueReducer(shuffled, {
    type: "REPLACE_LIBRARY_UPCOMING",
    tracks: ["t2", "lib101", "lib250"].map((id) => ({ ...extra(id), queueSource: nextSource })),
    source: nextSource,
  });

  assert.equal(currentId(replaced), "t2");
  assert.equal(replaced.queueRevision, shuffled.queueRevision);
  assert.deepEqual(upcomingIds(replaced), ["manual", "lib101", "lib250"]);
  assert.equal(replaced.source?.libraryQueue?.nextOffset, undefined);

  const cleared = queueReducer(replaced, { type: "CLEAR_UPCOMING" });
  assert.deepEqual(upcomingIds(cleared), []);
  assert.equal(cleared.source?.libraryQueue, undefined);
  assert.equal(cleared.source?.href, "/library/tracks");
  assert.ok(cleared.queue.every((entry) => entry.queueSource?.libraryQueue === undefined));

  const restored = queueReducer(cleared, {
    type: "RESTORE_ORDER",
    queue: replaced.queue,
    playbackOrder: replaced.playbackOrder,
    isShuffleEnabled: replaced.isShuffleEnabled,
    source: replaced.source,
  });
  assert.deepEqual(restored.source?.libraryQueue, nextSource.libraryQueue);

  const extended = queueReducer(playing, {
    type: "EXTEND_QUEUE",
    tracks: [extra("lib101")],
    source: {
      ...librarySource,
      libraryQueue: { ...librarySource.libraryQueue, nextOffset: 9, hasMore: false },
    },
  });
  assert.equal(extended.source?.libraryQueue?.nextOffset, 9);
  assert.equal(extended.source?.libraryQueue?.hasMore, false);
});

test("adding to an empty queue starts playing the added track", () => {
  const started = insert(initialQueueState, ["x"], "end");
  assert.equal(currentId(started), "x");
  assert.equal(started.autoplay, true);
  assert.ok(started.queueRevision > initialQueueState.queueRevision);
});

test("removing and reordering up next keeps the current track playing", () => {
  const playing = startQueue({ startTrackId: "t4" });
  const removed = queueReducer(playing, { type: "REMOVE_ENTRY", entryId: entryOf(playing, "t6") });
  assert.deepEqual(upcomingIds(removed), ["t5", "t7"]);
  assert.equal(currentId(removed), "t4");
  assert.equal(removed.queueRevision, playing.queueRevision);
  assert.equal(
    queueReducer(removed, { type: "REMOVE_ENTRY", entryId: entryOf(removed, "t4") }),
    removed,
  );

  const reordered = queueReducer(removed, {
    type: "REORDER_UPCOMING",
    entryIds: [entryOf(removed, "t7"), entryOf(removed, "t5")],
  });
  assert.deepEqual(upcomingIds(reordered), ["t7", "t5"]);
  assert.equal(currentId(queueReducer(reordered, { type: "PREVIOUS" })), "t3");
  assert.equal(
    queueReducer(removed, { type: "REORDER_UPCOMING", entryIds: [entryOf(removed, "t7")] }),
    removed,
  );

  const shuffled = startQueue({ startTrackId: "t4", shuffle: true });
  const [first, ...rest] = getUpcomingTracks(shuffled).map(({ track }) => track.entryId);
  const moved = queueReducer(shuffled, {
    type: "REORDER_UPCOMING",
    entryIds: [...rest, requireFixture(first)],
  });
  assert.equal(getUpcomingTracks(moved).at(-1)!.track.entryId, first);
  assert.deepEqual(upcomingIds(queueReducer(moved, { type: "SET_SHUFFLE", enabled: false })), [
    "t5",
    "t6",
    "t7",
  ]);
});

test("radio skips several new songs that can't play, but not without end", () => {
  let station = queueReducer(initialQueueState, {
    type: "PLAY_QUEUE",
    tracks: Array.from({ length: 8 }, (_, index) =>
      normalizeQueueTrack({
        id: `n${index}`,
        title: `Song ${index}`,
        src: `/api/previews?trackName=${index}`,
        isPreview: true,
      }),
    ),
  });
  const playing: boolean[] = [];
  for (let index = 0; index < 6; index += 1) {
    station = queueReducer(station, {
      type: "REMOVE_MISSING",
      entryId: entryOf(station, `n${index}`),
      autoplay: true,
    });
    playing.push(station.autoplay);
  }
  assert.deepEqual(playing, [true, true, true, true, true, false]);
});

test("a missing track leaves the queue and the next one takes its place", () => {
  const playing = startQueue({ startTrackId: "t4" });
  const skipped = queueReducer(playing, {
    type: "REMOVE_MISSING",
    entryId: entryOf(playing, "t4"),
    autoplay: true,
  });
  assert.equal(currentId(skipped), "t5");
  assert.equal(skipped.autoplay, true);
  assert.ok(skipped.queueRevision > playing.queueRevision);
  assert.equal(skipped.queue.length, queueTracks.length - 1);
  const paused = queueReducer(playing, {
    type: "REMOVE_MISSING",
    entryId: entryOf(playing, "t4"),
    autoplay: false,
  });
  assert.equal(currentId(paused), "t5");
  assert.equal(paused.autoplay, false);

  const upcoming = queueReducer(playing, {
    type: "REMOVE_MISSING",
    entryId: entryOf(playing, "t6"),
    autoplay: true,
  });
  assert.equal(currentId(upcoming), "t4");
  assert.deepEqual(upcomingIds(upcoming), ["t5", "t7"]);

  const last = startQueue({ startTrackId: "t7" });
  const ended = queueReducer(last, {
    type: "REMOVE_MISSING",
    entryId: entryOf(last, "t7"),
    autoplay: true,
  });
  assert.equal(currentId(ended), "t0");
  assert.equal(ended.autoplay, false);

  const alone = queueReducer(initialQueueState, {
    type: "PLAY_QUEUE",
    tracks: [requireFixture(queueTracks[0])],
  });
  const empty = queueReducer(alone, {
    type: "REMOVE_MISSING",
    entryId: entryOf(alone, "t0"),
    autoplay: true,
  });
  assert.equal(empty.currentIndex, -1);
  assert.equal(empty.queue.length, 0);

  const previews = queueReducer(initialQueueState, {
    type: "PLAY_QUEUE",
    tracks: queueTracks.slice(0, 4).map((track) => ({ ...track, isPreview: true })),
  });
  const firstMissing = queueReducer(previews, {
    type: "REMOVE_MISSING",
    entryId: entryOf(previews, "t0"),
    autoplay: true,
  });
  assert.equal(currentId(firstMissing), "t1");
  assert.equal(firstMissing.autoplay, true);
  const secondMissing = queueReducer(firstMissing, {
    type: "REMOVE_MISSING",
    entryId: entryOf(firstMissing, "t1"),
    autoplay: true,
  });
  assert.equal(currentId(secondMissing), "t2");
  assert.equal(secondMissing.autoplay, false);
  assert.equal(secondMissing.queue.length, 2);
  const mixed = queueReducer(
    {
      ...firstMissing,
      queue: firstMissing.queue.map((track) =>
        track.id === "t2" ? { ...track, isPreview: false } : track,
      ),
    },
    {
      type: "REMOVE_MISSING",
      entryId: entryOf(firstMissing, "t1"),
      autoplay: true,
    },
  );
  assert.equal(currentId(mixed), "t2");
  assert.equal(mixed.autoplay, true);
});

test("clearing up next keeps the current track and undo brings the cleared tracks back", () => {
  const playing = startQueue({ startTrackId: "t3" });
  const cleared = queueReducer(playing, { type: "CLEAR_UPCOMING" });
  assert.equal(currentId(cleared), "t3");
  assert.deepEqual(upcomingIds(cleared), []);
  assert.equal(currentId(queueReducer(cleared, { type: "PREVIOUS" })), "t2");
  assert.equal(cleared.queueRevision, playing.queueRevision);

  const undone = queueReducer(cleared, {
    type: "RESTORE_ORDER",
    queue: playing.queue,
    playbackOrder: playing.playbackOrder,
    isShuffleEnabled: playing.isShuffleEnabled,
  });
  assert.deepEqual(upcomingIds(undone), ["t4", "t5", "t6", "t7"]);
  assert.equal(currentId(undone), "t3");

  const repeating = queueReducer(playing, { type: "TOGGLE_REPEAT" });
  assert.deepEqual(upcomingIds(repeating), ["t4", "t5", "t6", "t7", "t0", "t1", "t2"]);
  const clearedLoop = queueReducer(repeating, { type: "CLEAR_UPCOMING" });
  assert.deepEqual(
    clearedLoop.queue.map((track) => track.id),
    ["t3"],
  );
});

test("undoing a stop brings back the whole queue on the same track", () => {
  const playing = queueReducer(startQueue({ startTrackId: "t3", shuffle: true }), {
    type: "TOGGLE_REPEAT",
  });
  const stopped = queueReducer(playing, { type: "CLEAR_QUEUE" });
  assert.equal(stopped.currentIndex, -1);

  const undone = queueReducer(stopped, {
    type: "RESTORE_QUEUE",
    queue: playing.queue,
    playbackOrder: playing.playbackOrder,
    currentIndex: playing.currentIndex,
    source: playing.source,
    isShuffleEnabled: playing.isShuffleEnabled,
    repeatMode: playing.repeatMode,
    autoplay: true,
  });
  assert.equal(currentId(undone), "t3");
  assert.deepEqual(remainingIds(undone), remainingIds(playing));
  assert.equal(undone.isShuffleEnabled, true);
  assert.equal(undone.repeatMode, "all");
  assert.equal(undone.autoplay, true);
});

test("file names that match built-in object keys are not treated as known formats", () => {
  assert.equal(
    resolveTrackStreamFormat({ finalPath: "/music/Artist/Album/01.constructor", quality: "FLAC" }),
    "flac",
  );
});

test("a resolved queue takes fresh streams and keeps its order, entry ids and source", () => {
  const source = { type: "radio", id: "r", label: "Tricky radio", seed: { trackIds: ["1"] } };
  let state = queueReducer(initialQueueState, {
    type: "PLAY_QUEUE",
    tracks: queueTracks.slice(0, 3),
    startTrackId: "t1",
    shuffle: true,
    source,
  });
  state = queueReducer(state, {
    type: "EXTEND_QUEUE",
    tracks: [{ ...extra("x"), queueSource: source }],
  });
  state = queueReducer(state, { type: "TOGGLE_REPEAT" });
  const currentEntry = requireFixture(state.queue[state.playbackOrder[state.currentIndex] ?? -1]);
  const fresh = state.queue.map((entry) =>
    normalizeQueueTrack({
      ...entry,
      src: (entry.src ?? "").replace("/stream/", "/fresh/"),
      trackMbid: `${entry.id}-mbid`,
    }),
  );
  const resolved = queueReducer(state, { type: "RESOLVE_QUEUE", tracks: fresh });

  assert.ok(resolved.queueRevision > state.queueRevision);
  assert.equal(currentId(resolved), currentEntry.id);
  assert.equal(resolved.currentIndex, state.currentIndex);
  assert.equal(resolved.repeatMode, state.repeatMode);
  assert.equal(resolved.isShuffleEnabled, true);
  assert.equal(resolved.source, state.source);
  assert.equal("queueSource" in requireFixture(resolved.queue[0]), false);
  assert.deepEqual(
    resolved.playbackOrder.map((index) => resolved.queue[index]?.entryId),
    state.playbackOrder.map((index) => state.queue[index]?.entryId),
  );
  resolved.queue.forEach((entry) => assert.match(entry.src ?? "", /^\/fresh\//));
  const added = requireFixture(resolved.queue.find((entry) => entry.id === "x"));
  assert.equal(added.queueSource?.label, "Tricky radio");
  assert.equal(added.trackMbid, "x-mbid");

  const unshuffled = queueReducer(resolved, { type: "SET_SHUFFLE", enabled: false });
  assert.deepEqual(
    unshuffled.queue.map((entry) => entry.id),
    ["t0", "t1", "t2", "x"],
  );
});

test("a resolved queue replaces streams in place and keeps previews and their entry ids", () => {
  const tracks = [
    normalizeQueueTrack({ id: "a", src: "/api/library/stream/1/11" }),
    normalizeQueueTrack({ id: "b", src: "https://cdn.example/preview.mp3", isPreview: true }),
    normalizeQueueTrack({ id: "c", src: "/api/library/stream/1/13" }),
  ];
  const state = queueReducer(initialQueueState, {
    type: "RESTORE_QUEUE",
    queue: tracks,
    playbackOrder: [0, 1, 2],
    currentIndex: 2,
  });
  const ids = state.queue.map((entry) => entry.entryId);
  const resolved = queueReducer(state, {
    type: "RESOLVE_QUEUE",
    tracks: [
      normalizeQueueTrack({ id: "a", src: "/api/library/stream/2/21" }),
      undefined,
      normalizeQueueTrack({ id: "c", src: "/api/library/stream/2/23" }),
    ],
  });

  assert.deepEqual(
    resolved.queue.map((entry) => entry.id),
    ["a", "b", "c"],
  );
  assert.deepEqual(
    resolved.queue.map((entry) => entry.entryId),
    ids,
  );
  assert.equal(resolved.queue[0]?.src, "/api/library/stream/2/21");
  assert.equal(resolved.queue[1]?.src, "https://cdn.example/preview.mp3");
  assert.equal(resolved.queue[1]?.isPreview, true);
  assert.equal(resolved.queue[2]?.src, "/api/library/stream/2/23");
  assert.equal(resolved.currentIndex, 2);
});

test("a resolved queue drops every missing entry at once and keeps shuffle and the current track", () => {
  const state = startQueue({ startTrackId: "t3", shuffle: true });
  const missing = new Set(["t1", "t5"]);
  const tracks = state.queue.map((entry) =>
    missing.has(String(entry.id))
      ? null
      : normalizeQueueTrack({
          ...entry,
          src: (entry.src ?? "").replace("/stream/", "/fresh/"),
        }),
  );
  const orderBefore = state.playbackOrder.map(
    (index) => requireFixture(state.queue[index]).entryId,
  );

  const resolved = queueReducer(state, { type: "RESOLVE_QUEUE", tracks });

  assert.deepEqual(
    resolved.queue.map((entry) => String(entry.id)).sort(),
    allIds
      .filter((id) => id != null && !missing.has(String(id)))
      .map(String)
      .sort(),
  );
  assert.equal(currentId(resolved), "t3");
  assert.equal(resolved.queueRevision, state.queueRevision + 1);
  assert.deepEqual(
    resolved.playbackOrder.map((index) => requireFixture(resolved.queue[index]).entryId),
    orderBefore.filter((entryId) => resolved.queue.some((entry) => entry.entryId === entryId)),
  );
  resolved.queue.forEach((entry) => assert.match(entry.src ?? "", /^\/fresh\//));

  const cleared = queueReducer(state, {
    type: "RESOLVE_QUEUE",
    tracks: state.queue.map(() => null),
  });
  assert.equal(cleared.queue.length, 0);
  assert.equal(cleared.currentIndex, -1);
});

test("if the current song and earlier songs disappear, resume with the next surviving song in playback order", () => {
  const state = queueReducer(initialQueueState, {
    type: "RESTORE_QUEUE",
    queue: queueTracks.slice(0, 5),
    playbackOrder: [4, 1, 3, 0, 2],
    currentIndex: 2,
  });
  const result = queueReducer(state, {
    type: "RESOLVE_QUEUE",
    tracks: state.queue.map((track, i) => (i === 4 || i === 3 ? null : track)),
  });
  assert.equal(currentId(result), "t0");
  assert.equal(result.currentIndex, 1);
});

test("a queue request follows playback until the queue is cleared or the download plays", () => {
  const track = { artistName: "Artist", trackName: "New song" };
  const request = { mode: "queue", track } as const;
  const start = { entryId: "first", playing: true };
  const advanced = {
    currentTrack: normalizeQueueTrack({ ...track, trackName: "Other", entryId: "second" }),
    currentIndex: 1,
    isPlaying: true,
    isStarting: false,
  };
  assert.equal(canFinishDownloadPlayback(request, start, advanced), true);
  assert.equal(canFinishDownloadPlayback(request, start, { ...advanced, isPlaying: false }), true);
  assert.equal(canFinishDownloadPlayback({ ...request, mode: "play" }, start, advanced), false);
  assert.equal(
    canFinishDownloadPlayback(request, start, {
      ...advanced,
      currentTrack: null,
      currentIndex: -1,
    }),
    false,
  );
  assert.equal(
    canFinishDownloadPlayback(request, start, {
      ...advanced,
      currentTrack: normalizeQueueTrack(track),
    }),
    false,
  );
});

test("a requested download can start once in the same listening session without losing upcoming songs", () => {
  const track = extra("full");
  const ready = { type: "PLAY_DOWNLOADED", track, fromEntryId: null } as const;
  assert.equal(currentId(queueReducer(initialQueueState, ready)), "full");

  const playing = startQueue({ shuffle: true, startTrackId: "t3" });
  const current = requireFixture(playing.queue.find((entry) => entry.id === "t3"));
  const request = { ...ready, fromEntryId: current.entryId };
  const started = queueReducer(playing, request);
  assert.equal(currentId(started), "full");
  assert.deepEqual(upcomingIds(started), upcomingIds(playing));
  assert.equal(queueReducer(started, request), started);
  const skipped = queueReducer(playing, { type: "NEXT" });
  assert.equal(queueReducer(skipped, request), skipped);

  const firstClip = normalizePreviewTrack(
    { id: "clip-1", title: "Clip 1", preview_url: "/clip-1" },
    "Artist",
  );
  const secondClip = normalizePreviewTrack(
    { id: "clip-2", title: "Clip 2", preview_url: "/clip-2" },
    "Artist",
  );
  const previews = startQueue({ tracks: [firstClip, secondClip] });
  const previewRequest = {
    ...ready,
    fromEntryId: requireFixture(previews.queue[0]).entryId,
  };
  const full = queueReducer(previews, previewRequest);
  assert.deepEqual(remainingIds(full), ["full", "clip-2"]);
  assert.equal(queueReducer(full, previewRequest), full);
});

test("promoting an owned preview updates metadata without restarting playback or duplicating Play when ready", () => {
  const firstClip = normalizePreviewTrack(
    { id: "clip-1", title: "Clip 1", preview_url: "/clip-1" },
    "Artist",
    { recordHistory: false },
  );
  const secondClip = normalizePreviewTrack(
    { id: "clip-2", title: "Clip 2", preview_url: "/clip-2" },
    "Artist",
  );
  const previews = startQueue({
    tracks: [firstClip, secondClip],
    source: { type: "album", id: "alb-1", label: "Album" },
  });
  const entry = requireFixture(previews.queue[0]);
  const owned = normalizeQueueTrack({
    id: "lib-9",
    title: "Clip 1",
    artist: "Artist",
    album: "Album",
    src: "/api/library/stream/3/9",
    libraryTrackId: 9,
    libraryAlbumId: 3,
    libraryArtistId: 1,
  });

  const promoted = queueReducer(previews, {
    type: "PROMOTE_PREVIEW",
    entryId: entry.entryId,
    track: owned,
  });
  assert.equal(promoted.queueRevision, previews.queueRevision);
  assert.equal(requireFixture(promoted.queue[0]).entryId, entry.entryId);
  assert.equal(requireFixture(promoted.queue[0]).isPreview, false);
  assert.equal(requireFixture(promoted.queue[0]).libraryTrackId, 9);
  assert.equal(requireFixture(promoted.queue[0]).recordHistory, false);
  assert.equal(
    queueReducer(promoted, { type: "PROMOTE_PREVIEW", entryId: entry.entryId, track: owned }),
    promoted,
  );

  const started = queueReducer(promoted, {
    type: "PLAY_DOWNLOADED",
    track: owned,
    fromEntryId: entry.entryId,
  });
  assert.equal(started.queueRevision, promoted.queueRevision + 1);
  assert.deepEqual(remainingIds(started), ["lib-9", "clip-2"]);
});

test("smart repeat follows repeat one, holds the same track on end and allows manual skips", () => {
  let state = startQueue({ startTrackId: "t3" });
  const revision = state.queueRevision;
  for (const mode of ["all", "one", "smart", "off"]) {
    state = queueReducer(state, { type: "TOGGLE_REPEAT" });
    assert.equal(state.repeatMode, mode);
    assert.equal(state.queueRevision, revision);
    const ended = queueReducer(state, { type: trackEnded(state.repeatMode) });
    assert.equal(currentId(ended), mode === "one" || mode === "smart" ? "t3" : "t4");
    assert.equal(currentId(queueReducer(state, { type: "NEXT" })), "t4");
  }
});

test("a bridge starts in the chosen order even after a shuffled queue", () => {
  const shuffled = queueReducer(startQueue(), { type: "SET_SHUFFLE", enabled: true });
  const mix = queueReducer(shuffled, {
    type: "PLAY_QUEUE",
    tracks: queueTracks,
    startTrackId: null,
    shuffle: false,
    source: { type: "song-bridge", id: "one" },
  });
  assert.equal(mix.isShuffleEnabled, false);
  assert.deepEqual(remainingIds(mix), allIds);
});

test("only capable servers get a second clip source", async () => {
  const { previewClips } = await import("../../frontend/src/utils/previewPlayback.ts");
  const queued = normalizePreviewTrack({ title: "Airbag", durationMs: 282000 }, "Radiohead");
  const clip = "/api/deezer/preview?artist=Radiohead&track=Airbag&token=test";
  assert.deepEqual(previewClips(queued, clip, false), { src: clip });
  assert.deepEqual(previewClips(queued, clip, true), {
    src: clip,
    fallbackClipSrc: clip + "&provider=deezer",
  });
  const byId = "/api/deezer/preview/123.mp3";
  const sources = previewClips(queued, byId, true);
  assert.match(sources.src, /deezer\/preview\?artist=Radiohead&track=Airbag/);
  assert.equal(sources.fallbackClipSrc, byId);
  const saved = previewClips(queued, "/api/playlists/stream/123", true);
  assert.equal(saved.fallbackClipSrc, saved.src + "&provider=deezer");
  const staged = "/api/playlists/staging-stream/123";
  assert.deepEqual(previewClips(queued, staged, true), { src: staged });
  assert.deepEqual(previewClips({ ...queued, isPreview: false }, "/library", true), {
    src: "/library",
  });
});
