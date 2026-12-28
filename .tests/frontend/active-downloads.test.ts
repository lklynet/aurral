import { test, vi } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  activeDownloadsPollInterval,
  addActiveDownload,
  buildScopedDownloadBatches,
  combineScopedDownloads,
  indexActiveDownloads,
  mergeScopedDownloads,
  normalizeDownloadKey,
  trackDownload,
  hasActiveDownloads,
  isAlbumDownloading,
  isArtistDownloading,
  isTrackDownloading,
  shouldRefetchActiveDownloads,
  type ActiveDownloads,
} from "../../frontend/src/utils/activeDownloads.ts";
import {
  createScopedDownloadStore,
  formatDownloadTargetKey,
} from "../../frontend/src/utils/activeDownloadsStore.ts";

const recording = "11111111-2222-4333-8444-555555555555";

test("tracks match an active download by any MusicBrainz id or by artist and title", () => {
  const index = indexActiveDownloads({
    tracks: [
      { mbid: recording, artistName: "Artist", trackName: "Song" },
      { mbid: null, artistName: "Nameless", trackName: "Untagged Track" },
    ],
  });
  assert.equal(isTrackDownloading(index, { id: recording, title: "Other" }), true);
  assert.equal(isTrackDownloading(index, { trackMbid: recording }), true);
  assert.equal(
    isTrackDownloading(index, { trackMbid: "other-recording", artist: "Artist", title: "Song" }),
    false,
  );
  assert.equal(isTrackDownloading(index, { artist: " nameless ", title: "UNTAGGED track" }), true);
  assert.equal(
    isTrackDownloading(index, { id: 42, artistName: "Artist", title: "Different" }),
    false,
  );
  assert.equal(isTrackDownloading(index, { trackName: "Song" }), false);
  assert.equal(isTrackDownloading(index, null), false);
});

test("a started download shows immediately", () => {
  const started = addActiveDownload(undefined, { albumMbid: "album-1", artistMbid: "artist-1" });
  const index = indexActiveDownloads(started);
  assert.equal(isAlbumDownloading(index, "album-1"), true);
  assert.equal(isAlbumDownloading(index, ""), false);
  assert.equal(isArtistDownloading(index, "artist-1"), true);
  assert.equal(isArtistDownloading(index, ""), false);
});

test("an in-flight request takes precedence over a previous failure on the same album", () => {
  const song = { artistName: "Band", trackName: "Song", albumName: "Studio" };
  const failed = {
    issues: [{ ...song, mbid: recording, status: "failed" as const, jobId: "job" }],
  };
  assert.equal(hasActiveDownloads(failed), false);
  assert.equal(trackDownload(indexActiveDownloads(failed), song)?.status, "failed");
  const retry = indexActiveDownloads(addActiveDownload(failed, { track: song }));
  assert.equal(trackDownload(retry, { ...song, mbid: recording })?.status, "pending");
  assert.equal(trackDownload(retry, { ...song, albumName: "Live" }), undefined);
});

test("a connected client refetches on the server's signal instead of polling", () => {
  assert.equal(activeDownloadsPollInterval(true, true), false);
  assert.equal(activeDownloadsPollInterval(false, true), 5_000);
  assert.equal(activeDownloadsPollInterval(false, false), false);
});

test("a hidden tab leaves the pushed refresh to its focus refetch", () => {
  assert.equal(shouldRefetchActiveDownloads("visible"), true);
  assert.equal(shouldRefetchActiveDownloads("hidden"), false);
});

test("scoped download targets exceeding the server limit split into valid batches and merge without duplicates", () => {
  const targets = {
    albums: Array.from({ length: 600 }, (_, i) => `album-${i}`),
    artists: ["artist-1"],
    trackMbids: Array.from({ length: 1205 }, (_, i) => `mbid-${i}`),
    trackNames: Array.from({ length: 1205 }, (_, i) => `song-${i}`),
  };
  const batches = buildScopedDownloadBatches(targets, 500);
  assert.equal(batches.length, 3);
  assert.deepEqual(
    batches.map((b) => [
      b.albums.length,
      b.artists.length,
      b.trackMbids.length,
      b.trackNames.length,
    ]),
    [
      [500, 1, 500, 500],
      [100, 0, 500, 500],
      [0, 0, 205, 205],
    ],
  );

  const sharedTrack = {
    mbid: recording,
    artistName: "Band",
    trackName: "Duplicate Across Batches",
    albumName: "Album",
    status: "downloading" as const,
  };
  const sharedIssue = {
    mbid: null,
    artistName: "Björk",
    trackName: "Jóga",
    albumName: "Homogenic",
    status: "failed" as const,
    jobId: "job-1",
  };
  const combined = combineScopedDownloads([
    { albums: ["a1"], artists: ["r1"], tracks: [sharedTrack], issues: [sharedIssue] },
    { albums: ["a1", "a2"], artists: ["r1"], tracks: [sharedTrack], issues: [sharedIssue] },
  ]);
  assert.deepEqual(combined.albums, ["a1", "a2"]);
  assert.deepEqual(combined.artists, ["r1"]);
  assert.equal(combined.tracks.length, 1);
  assert.equal(combined.issues?.length, 1);
});

test("scoped downloads retain unqueried entries across page navigation and prune them after a queue change", () => {
  const albumPageState = {
    albums: ["album-a"],
    artists: [],
    tracks: [
      {
        mbid: recording,
        artistName: "Radiohead",
        trackName: "15 Step",
        albumMbid: "album-a",
        status: "downloading" as const,
      },
    ],
    issues: [],
  };
  // Navigating to Artist page queries albums only, not album-a's tracks
  const artistPageMerged = mergeScopedDownloads(
    albumPageState,
    { albums: ["album-a"], artists: [], tracks: [], issues: [] },
    { albums: ["album-a", "album-b"], artists: [], trackMbids: [], trackNames: [] },
    false,
  );
  assert.equal(artistPageMerged.tracks.length, 1);
  assert.equal(artistPageMerged.tracks[0]?.trackName, "15 Step");

  // Returning to Album page after the download finished replaces queried tracks
  const cleared = mergeScopedDownloads(
    artistPageMerged,
    { albums: [], artists: [], tracks: [], issues: [] },
    { albums: ["album-a"], artists: [], trackMbids: [recording], trackNames: ["15 step"] },
    false,
  );
  assert.deepEqual(cleared.albums, []);
  assert.deepEqual(cleared.tracks, []);

  // After library_downloads_changed (pruneUnwatched=true), unwatched items are dropped
  const pruned = mergeScopedDownloads(
    albumPageState,
    { albums: ["album-b"], artists: [], tracks: [], issues: [] },
    { albums: ["album-b"], artists: [], trackMbids: [], trackNames: [] },
    true,
  );
  assert.deepEqual(pruned.albums, ["album-b"]);
  assert.deepEqual(pruned.tracks, []);
});

test("normalizeDownloadKey uses locale-independent lowercasing so Turkish browsers still match ASCII titles", () => {
  const original = String.prototype.toLocaleLowerCase;
  const spy = vi.spyOn(String.prototype, "toLocaleLowerCase").mockImplementation(function (
    this: string,
  ) {
    return original.call(this, "tr-TR");
  });
  try {
    assert.equal(normalizeDownloadKey("Idioteque"), "idioteque");
    assert.equal(formatDownloadTargetKey("trackName", "Idioteque"), "trackName:idioteque");
    const index = indexActiveDownloads({
      tracks: [{ artistName: "Radiohead", trackName: "Idioteque", status: "downloading" }],
    });
    assert.equal(
      trackDownload(index, { artistName: "Radiohead", trackName: "IDIOTEQUE" })?.status,
      "downloading",
    );
  } finally {
    spy.mockRestore();
  }
});

test("active download with lazily rendered rows sends no extra POSTs across repeated parent re-renders", async () => {
  vi.useFakeTimers();
  try {
    let cached: ActiveDownloads | undefined;
    let postCalls = 0;
    let invalidations = 0;
    const activeResponse: ActiveDownloads = {
      albums: ["album-1"],
      artists: [],
      tracks: [
        {
          artistName: "Radiohead",
          trackName: "15 Step",
          albumMbid: "album-1",
          status: "downloading",
        },
      ],
      issues: [],
    };
    const store = createScopedDownloadStore({
      getCached: () => cached,
      setCached: (next) => {
        cached = next;
      },
      invalidate: (refetch = true) => {
        if (!refetch) return;
        invalidations += 1;
        void store.fetch(true, new AbortController().signal).then((next) => {
          cached = next;
        });
      },
      postBatch: async () => {
        postCalls += 1;
        return activeResponse;
      },
      getAll: async () => activeResponse,
      onOfflineComplete: () => {},
      onReconnectedActive: () => {},
      getVisibilityState: () => "visible",
    });

    store.setScopedMode(true);
    const parentToken = Object.freeze({});
    const albumKey = formatDownloadTargetKey("album", "album-1");
    const trackKey = formatDownloadTargetKey("trackName", "15 Step");

    // Parent mounts watching the album, then a lazily rendered row registers its track after commit
    store.recordTarget(parentToken, albumKey);
    store.attachScope(parentToken);
    store.recordTarget(parentToken, trackKey);

    await vi.advanceTimersByTimeAsync(100);
    assert.equal(postCalls, 1);
    assert.equal(store.isResolved(albumKey), true);
    assert.equal(store.isResolved(trackKey), true);
    const versionAfterResolve = store.getResolvedVersion();

    // Repeated parent re-renders and lazy row reads (including another child scope mounting
    // with the already-resolved track) must not schedule any extra POSTs or bump resolvedVersion
    for (let i = 0; i < 5; i += 1) {
      store.recordTarget(parentToken, albumKey);
      store.recordTarget(parentToken, trackKey);
      const lazyRowToken = Object.freeze({});
      store.recordTarget(lazyRowToken, trackKey);
      store.attachScope(lazyRowToken);
      store.detachScope(lazyRowToken);
    }
    await vi.advanceTimersByTimeAsync(1_000);
    assert.equal(postCalls, 1);
    assert.equal(invalidations, 1);
    assert.equal(store.getResolvedVersion(), versionAfterResolve);
  } finally {
    vi.useRealTimers();
  }
});

test("hidden-tab queue changes forget unwatched resolved keys before returning early", async () => {
  vi.useFakeTimers();
  try {
    let cached: ActiveDownloads | undefined;
    let visibility = "visible";
    let postCalls = 0;
    const invalidateArgs: boolean[] = [];

    const store = createScopedDownloadStore({
      getCached: () => cached,
      setCached: (next) => {
        cached = next;
      },
      invalidate: (refetch = true) => {
        invalidateArgs.push(refetch);
        if (!refetch) return;
        void store.fetch(true, new AbortController().signal).then((next) => {
          cached = next;
        });
      },
      postBatch: async () => {
        postCalls += 1;
        return { albums: [], artists: [], tracks: [], issues: [] };
      },
      getAll: async () => ({ albums: [], artists: [], tracks: [], issues: [] }),
      onOfflineComplete: () => {},
      onReconnectedActive: () => {},
      getVisibilityState: () => visibility,
    });

    store.setScopedMode(true);
    const albumA = Object.freeze({});
    const keyA = formatDownloadTargetKey("album", "album-a");
    store.recordTarget(albumA, keyA);
    store.attachScope(albumA);
    await vi.advanceTimersByTimeAsync(100);
    assert.equal(postCalls, 1);
    assert.equal(store.isResolved(keyA), true);

    // Navigate away from album A (now unwatched), then hide tab and receive queue change
    store.detachScope(albumA);
    visibility = "hidden";
    store.refetch();

    assert.equal(postCalls, 1, "must send no POST while hidden");
    assert.equal(invalidateArgs.at(-1), false, "must mark query stale without fetching");
    assert.equal(
      store.isResolved(keyA),
      false,
      "unwatched resolved keys must be forgotten before hidden-tab early return",
    );

    // Returning to album A later while visible must fetch fresh state
    visibility = "visible";
    store.attachScope(albumA);
    await vi.advanceTimersByTimeAsync(100);
    assert.equal(postCalls, 2);
  } finally {
    vi.useRealTimers();
  }
});

test("a cancelled fetch passes its AbortSignal and never resolves targets, consumes prune state, or clears replacement in-flight state", async () => {
  vi.useFakeTimers();
  try {
    let cached: ActiveDownloads | undefined = {
      albums: ["stale-album"],
      artists: [],
      tracks: [],
      issues: [],
    };
    const pendingPosts: {
      signal: AbortSignal;
      resolve: (value: ActiveDownloads) => void;
      reject: (error: unknown) => void;
    }[] = [];
    let invalidateCalls = 0;

    const store = createScopedDownloadStore({
      getCached: () => cached,
      setCached: (next) => {
        cached = next;
      },
      invalidate: (refetch = true) => {
        if (refetch) invalidateCalls += 1;
      },
      postBatch: (_batch, signal) =>
        new Promise<ActiveDownloads>((resolve, reject) => {
          pendingPosts.push({ signal, resolve, reject });
        }),
      getAll: async () => ({ albums: [], artists: [], tracks: [], issues: [] }),
      onOfflineComplete: () => {},
      onReconnectedActive: () => {},
      getVisibilityState: () => "visible",
    });

    store.setScopedMode(true);
    const scope = Object.freeze({});
    const keyB = formatDownloadTargetKey("album", "album-b");
    store.recordTarget(scope, keyB);
    store.attachScope(scope);

    // Queue changed -> pruneGeneration bumped -> Fetch #1 starts
    store.refetch();
    const ac1 = new AbortController();
    const fetch1 = store.fetch(true, ac1.signal);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(pendingPosts.length, 1);
    assert.equal(pendingPosts[0]?.signal, ac1.signal);

    // refreshActiveDownloads cancels Fetch #1 and immediately launches replacement Fetch #2
    ac1.abort();
    const ac2 = new AbortController();
    const fetch2 = store.fetch(true, ac2.signal);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(pendingPosts.length, 2);
    assert.equal(pendingPosts[1]?.signal, ac2.signal);

    // Even if discarded Fetch #1 resolves after abort, it must not resolve keyB, consume prune, or clear inFlight
    pendingPosts[0]?.resolve({ albums: [], artists: [], tracks: [], issues: [] });
    await fetch1;
    assert.equal(store.isResolved(keyB), false, "aborted fetch must not mark targets resolved");

    // Watching a new key while Fetch #2 is still running must NOT start a third concurrent fetch
    const keyC = formatDownloadTargetKey("album", "album-c");
    const invalidateBeforeKeyC = invalidateCalls;
    store.recordTarget(scope, keyC);
    await vi.advanceTimersByTimeAsync(100);
    assert.equal(
      invalidateCalls,
      invalidateBeforeKeyC,
      "aborted fetch must not clear replacement fetch's in-flight guard",
    );

    // Replacement Fetch #2 finishes -> must still prune stale-album AND resolve keyB, then schedule follow-up for keyC
    pendingPosts[1]?.resolve({ albums: ["album-b"], artists: [], tracks: [], issues: [] });
    cached = await fetch2;
    assert.deepEqual(
      cached.albums,
      ["album-b"],
      "replacement fetch must still see preserved pruneGeneration and drop stale-album",
    );
    assert.equal(store.isResolved(keyB), true);
    await vi.advanceTimersByTimeAsync(200);
    assert.equal(
      invalidateCalls,
      invalidateBeforeKeyC + 1,
      "follow-up sync must run for unresolved keyC after Fetch #2 finishes",
    );
  } finally {
    vi.useRealTimers();
  }
});

test("swapping scopes across 1,000 track changes watches only the current track", async () => {
  vi.useFakeTimers();
  try {
    let cached: ActiveDownloads | undefined;
    const sentBatches: { trackMbids: string[]; trackNames: string[] }[] = [];

    const store = createScopedDownloadStore({
      getCached: () => cached,
      setCached: (next) => {
        cached = next;
      },
      invalidate: (refetch = true) => {
        if (!refetch) return;
        void store.fetch(true, new AbortController().signal).then((next) => {
          cached = next;
        });
      },
      postBatch: async (batch) => {
        sentBatches.push({
          trackMbids: [...batch.trackMbids],
          trackNames: [...batch.trackNames],
        });
        return { albums: [], artists: [], tracks: [], issues: [] };
      },
      getAll: async () => ({ albums: [], artists: [], tracks: [], issues: [] }),
      onOfflineComplete: () => {},
      onReconnectedActive: () => {},
      getVisibilityState: () => "visible",
    });

    store.setScopedMode(true);
    let currentToken: object | null = null;

    for (let i = 0; i < 1_000; i += 1) {
      const nextToken = Object.freeze({ scopeKey: `entry-${i}` });
      store.recordTarget(nextToken, formatDownloadTargetKey("trackMbid", `track-mbid-${i}`));
      store.recordTarget(nextToken, formatDownloadTargetKey("trackName", `Song ${i}`));
      if (currentToken) store.detachScope(currentToken);
      store.attachScope(nextToken);
      currentToken = nextToken;
    }

    await vi.advanceTimersByTimeAsync(100);
    assert.equal(sentBatches.length, 1);
    assert.deepEqual(sentBatches[0], {
      trackMbids: ["track-mbid-999"],
      trackNames: ["song 999"],
    });

    sentBatches.length = 0;
    store.refetch();
    await vi.advanceTimersByTimeAsync(100);
    assert.equal(sentBatches.length, 1);
    assert.deepEqual(sentBatches[0], {
      trackMbids: ["track-mbid-999"],
      trackNames: ["song 999"],
    });

    // Moving to a scope with no lookups (e.g. an owned track) drops track 999
    sentBatches.length = 0;
    const idleToken = Object.freeze({ scopeKey: null });
    if (currentToken) store.detachScope(currentToken);
    store.attachScope(idleToken);
    store.refetch();
    await vi.advanceTimersByTimeAsync(100);
    assert.equal(sentBatches.length, 0);
    store.detachScope(idleToken);
  } finally {
    vi.useRealTimers();
  }
});

test("swapping scopes does not refetch targets that are already resolved", async () => {
  vi.useFakeTimers();
  try {
    let cached: ActiveDownloads | undefined;
    const sentAlbums: string[][] = [];

    const store = createScopedDownloadStore({
      getCached: () => cached,
      setCached: (next) => {
        cached = next;
      },
      invalidate: (refetch = true) => {
        if (!refetch) return;
        void store.fetch(true, new AbortController().signal).then((next) => {
          cached = next;
        });
      },
      postBatch: async (batch) => {
        sentAlbums.push([...batch.albums]);
        return { albums: ["album-2"], artists: [], tracks: [], issues: [] };
      },
      getAll: async () => ({ albums: ["album-2"], artists: [], tracks: [], issues: [] }),
      onOfflineComplete: () => {},
      onReconnectedActive: () => {},
      getVisibilityState: () => "visible",
    });

    store.setScopedMode(true);
    const key1 = formatDownloadTargetKey("album", "album-1");
    const key2 = formatDownloadTargetKey("album", "album-2");

    const firstScope = Object.freeze({ scopeKey: "query-1" });
    store.recordTarget(firstScope, key1);
    store.recordTarget(firstScope, key2);
    store.attachScope(firstScope);

    await vi.advanceTimersByTimeAsync(100);
    assert.equal(sentAlbums.length, 1);
    assert.equal(store.isResolved(key1), true);
    assert.equal(store.isResolved(key2), true);

    // Swapping to a new scope watching the already-resolved album-2 triggers 0 refetches
    const secondScope = Object.freeze({ scopeKey: "query-2" });
    store.recordTarget(secondScope, key2);
    store.detachScope(firstScope);
    store.attachScope(secondScope);

    await vi.advanceTimersByTimeAsync(1_000);
    assert.equal(sentAlbums.length, 1);
    assert.equal(store.isResolved(key2), true);

    // Next queue refetch drops album-1 and only asks about album-2
    sentAlbums.length = 0;
    store.refetch();
    await vi.advanceTimersByTimeAsync(100);
    assert.equal(sentAlbums.length, 1);
    assert.deepEqual(sentAlbums[0], ["album-2"]);
    store.detachScope(secondScope);
  } finally {
    vi.useRealTimers();
  }
});
