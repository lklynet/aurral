import { test, vi } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  activeDownloadsFromList,
  activeDownloadsFromRefs,
  addOptimisticDownload,
  applyActiveDownloadsChange,
  createActiveDownloads,
  hasActiveDownloads,
  isAlbumDownloading,
  isArtistDownloading,
  isTrackDownloading,
  removeActiveDownload,
} from "../../frontend/src/utils/activeDownloads.ts";

const recording = "11111111-2222-4333-8444-555555555555";

const job = (id: string, fields: Record<string, string | null> = {}) => ({
  id,
  mbid: null,
  artistName: "Artist",
  trackName: `Song ${id}`,
  albumMbid: null,
  artistMbid: null,
  requestGroupId: null,
  ...fields,
});

const albumJob = (id: string) =>
  job(id, { albumMbid: "album-1", artistMbid: "artist-1", requestGroupId: "group-1" });

test("tracks match an active download by any MusicBrainz id or by artist and title", () => {
  const state = activeDownloadsFromList({
    albums: [],
    artists: [],
    tracks: [
      { mbid: recording, artistName: "Artist", trackName: "Song" },
      { mbid: null, artistName: "Nameless", trackName: "Untagged Track" },
    ],
  });
  assert.equal(isTrackDownloading(state, { id: recording, title: "Other" }), true);
  assert.equal(isTrackDownloading(state, { trackMbid: recording }), true);
  assert.equal(isTrackDownloading(state, { artist: " nameless ", title: "UNTAGGED track" }), true);
  assert.equal(
    isTrackDownloading(state, { id: 42, artistName: "Artist", title: "Different" }),
    false,
  );
  assert.equal(isTrackDownloading(state, { trackName: "Song" }), false);
  assert.equal(isTrackDownloading(state, null), false);
});

test("an album or artist counts only through jobs with a request group, and stays until its last job ends", () => {
  let state = activeDownloadsFromRefs([albumJob("a"), albumJob("b"), job("c")]);
  assert.equal(isAlbumDownloading(state, "album-1"), true);
  assert.equal(isArtistDownloading(state, "artist-1"), true);
  assert.equal(isAlbumDownloading(state, "single-album"), false);

  state = applyActiveDownloadsChange(state, { finished: ["a"] });
  assert.equal(isAlbumDownloading(state, "album-1"), true);
  state = applyActiveDownloadsChange(state, { finished: ["b"] });
  assert.equal(isAlbumDownloading(state, "album-1"), false);
  assert.equal(isArtistDownloading(state, "artist-1"), false);
  assert.equal(hasActiveDownloads(state), true);
  state = applyActiveDownloadsChange(state, { finished: ["c"] });
  assert.equal(hasActiveDownloads(state), false);

  const ungrouped = activeDownloadsFromRefs([job("d", { albumMbid: "album-2" })]);
  assert.equal(isAlbumDownloading(ungrouped, "album-2"), false);
});

test("the list the HTTP endpoint returns marks its albums and artists and tracks as downloading", () => {
  const state = activeDownloadsFromList({
    albums: ["album-1"],
    artists: ["artist-1"],
    tracks: [{ mbid: recording, artistName: "Artist", trackName: "Song" }],
  });
  assert.equal(isAlbumDownloading(state, "album-1"), true);
  assert.equal(isArtistDownloading(state, "artist-1"), true);
  assert.equal(isTrackDownloading(state, { trackMbid: recording }), true);
  assert.equal(isAlbumDownloading(state, "album-2"), false);
});

test("applying a change twice, or finishing an unknown job, leaves the state as it was", () => {
  const started = applyActiveDownloadsChange(createActiveDownloads(), {
    started: [albumJob("a")],
  });
  assert.equal(applyActiveDownloadsChange(started, { started: [albumJob("a")] }), started);
  assert.equal(applyActiveDownloadsChange(started, { finished: ["zzz"] }), started);
  const finished = applyActiveDownloadsChange(started, { finished: ["a"] });
  assert.equal(applyActiveDownloadsChange(finished, { finished: ["a"] }), finished);
  assert.equal(isAlbumDownloading(finished, "album-1"), false);
});

test("a started change for a job the state holds replaces it", () => {
  const held = applyActiveDownloadsChange(createActiveDownloads(), { started: [albumJob("a")] });
  const moved = applyActiveDownloadsChange(held, {
    started: [
      job("a", { albumMbid: "album-2", artistMbid: "artist-1", requestGroupId: "group-1" }),
    ],
  });
  assert.notEqual(moved, held);
  assert.equal(moved.jobs.size, 1);
  assert.equal(isAlbumDownloading(moved, "album-1"), false);
  assert.equal(isAlbumDownloading(moved, "album-2"), true);
});

test("a change keeps the job map and the index follows the new state", () => {
  const state = activeDownloadsFromRefs(
    Array.from({ length: 2000 }, (_, index) => job(String(index), { albumMbid: `album-${index}` })),
  );
  const jobs = state.jobs;
  const next = applyActiveDownloadsChange(state, {
    started: [albumJob("new")],
    finished: ["5"],
  });
  assert.equal(next.jobs, jobs);
  assert.equal(next.jobs.size, 2000);
  assert.equal(isTrackDownloading(next, { artistName: "Artist", trackName: "Song new" }), true);
  assert.equal(isTrackDownloading(next, { artistName: "Artist", trackName: "Song 5" }), false);
  assert.equal(isTrackDownloading(next, { artistName: "Artist", trackName: "Song 6" }), true);
});

test("a requested album shows at once and a real job for it adds a second hold that outlives the request", () => {
  const optimistic = addOptimisticDownload(createActiveDownloads(), "optimistic:1", {
    albumMbid: "album-1",
    artistMbid: "artist-1",
  });
  assert.equal(isAlbumDownloading(optimistic, "album-1"), true);
  assert.equal(isAlbumDownloading(optimistic, ""), false);

  const withJob = applyActiveDownloadsChange(optimistic, { started: [albumJob("a")] });
  const settled = removeActiveDownload(withJob, "optimistic:1");
  assert.equal(isAlbumDownloading(settled, "album-1"), true);
  const alone = addOptimisticDownload(createActiveDownloads(), "optimistic:2", {
    albumMbid: "album-1",
  });
  assert.equal(isAlbumDownloading(removeActiveDownload(alone, "optimistic:2"), "album-1"), false);
});

const openSync = async (t: import("vite-plus/test").TestContext) => {
  vi.resetModules();
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  let list: unknown = { albums: [], artists: [], tracks: [] };
  let gate: Promise<void> = Promise.resolve();
  let socketOpen = false;
  vi.doMock("../../frontend/src/utils/webSocketConnection.ts", () => ({
    isWebSocketOpen: () => socketOpen,
  }));
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    await gate;
    return new Response(JSON.stringify(list), { headers: { "content-type": "application/json" } });
  };
  const { queryClient, queryKeys } = await import("../../frontend/src/queryClient.ts");
  const sync = await import("../../frontend/src/utils/activeDownloadsSync.ts");
  t.onTestFinished(() => {
    globalThis.fetch = originalFetch;
    vi.doUnmock("../../frontend/src/utils/webSocketConnection.ts");
    queryClient.clear();
  });
  type State = ReturnType<typeof createActiveDownloads>;
  const jobIds = () => [
    ...(queryClient.getQueryData<State>(queryKeys.activeDownloads)?.jobs.keys() ?? []),
  ];
  const snapshot = (jobs: unknown[], { first = true, complete = true } = {}) =>
    sync.handleDownloadsMessage({
      channel: "library-downloads",
      timestamp: 0,
      type: "library_downloads_snapshot",
      jobs,
      first,
      complete,
    } as never);
  const changed = (started: unknown[], finished: string[]) =>
    sync.handleDownloadsMessage({
      channel: "library-downloads",
      timestamp: 0,
      type: "library_downloads_changed",
      started,
      finished,
    } as never);
  return {
    queryClient,
    queryKeys,
    sync,
    requests,
    jobIds,
    snapshot,
    changed,
    setList: (next: unknown) => {
      list = next;
    },
    setSocketOpen: (open: boolean) => {
      socketOpen = open;
    },
    holdFetch: () => {
      let release = () => {};
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    },
  };
};

test("a snapshot replaces the held jobs once its last chunk arrives, and changes then apply on top", async (t) => {
  const { queryClient, queryKeys, jobIds, snapshot, changed } = await openSync(t);
  snapshot([albumJob("old")]);
  assert.deepEqual(jobIds(), ["old"]);

  snapshot([albumJob("a"), albumJob("b")], { first: true, complete: false });
  assert.deepEqual(jobIds(), ["old"]);
  snapshot([albumJob("c")], { first: false, complete: true });
  assert.deepEqual(jobIds(), ["a", "b", "c"]);

  changed([albumJob("d")], ["a"]);
  assert.deepEqual(jobIds(), ["b", "c", "d"]);
  changed([albumJob("d")], ["unknown"]);
  assert.deepEqual(jobIds(), ["b", "c", "d"]);

  const shown = () =>
    isAlbumDownloading(
      queryClient.getQueryData<ReturnType<typeof createActiveDownloads>>(
        queryKeys.activeDownloads,
      ) ?? createActiveDownloads(),
      "album-1",
    );
  assert.equal(shown(), true);
  changed([], ["b", "c", "d"]);
  assert.equal(shown(), false);
});

test("a list that finishes loading after the socket opened leaves the snapshot in place", async (t) => {
  const { queryClient, sync, jobIds, snapshot, setList, setSocketOpen, holdFetch } =
    await openSync(t);
  setList({ albums: ["album-1"], artists: [], tracks: [] });
  const release = holdFetch();
  const loading = queryClient.fetchQuery(sync.activeDownloadsQuery);
  setSocketOpen(true);
  snapshot([albumJob("a")]);
  release();
  await loading;
  assert.deepEqual(jobIds(), ["a"]);

  setSocketOpen(false);
  await queryClient.fetchQuery({ ...sync.activeDownloadsQuery, staleTime: 0 });
  assert.deepEqual(jobIds(), ["album:album-1"]);
});

test("a resubscribe sends a new snapshot that replaces what a missed change left behind", async (t) => {
  const { jobIds, snapshot, changed } = await openSync(t);
  snapshot([albumJob("a")]);
  changed([albumJob("b")], []);
  assert.deepEqual(jobIds(), ["a", "b"]);

  snapshot([albumJob("b"), albumJob("c")]);
  assert.deepEqual(jobIds(), ["b", "c"]);
});

test("a snapshot keeps the optimistic entries of requests still in flight", async (t) => {
  const { queryClient, queryKeys, jobIds, snapshot } = await openSync(t);
  type State = ReturnType<typeof createActiveDownloads>;
  queryClient.setQueryData<State>(queryKeys.activeDownloads, (current) =>
    addOptimisticDownload(current ?? createActiveDownloads(), "optimistic:1", {
      albumMbid: "album-9",
    }),
  );
  snapshot([albumJob("a")]);
  assert.deepEqual(jobIds(), ["a", "optimistic:1"]);
});

test("signing out drops a half-received snapshot instead of replaying it into the next session", async (t) => {
  const { queryClient, jobIds, snapshot } = await openSync(t);
  snapshot([albumJob("before")]);
  snapshot([albumJob("leaked")], { first: true, complete: false });
  queryClient.clear();

  snapshot([albumJob("mine")], { first: false, complete: true });
  assert.deepEqual(jobIds(), ["mine"]);
});

test("a changed file refreshes only the lookups of the albums and artists it names", async (t) => {
  const { queryClient, queryKeys, sync } = await openSync(t);
  const keys = {
    artistLookup: queryKeys.libraryLookup("artist-1"),
    artistDetailsLookup: queryKeys.libraryLookupDetails("artist-1"),
    otherArtistLookup: queryKeys.libraryLookup("artist-2"),
    albumBatch: queryKeys.libraryAlbumLookup(["album-1", "album-9"]),
    otherBatch: queryKeys.libraryAlbumLookup(["album-9"]),
    lookupBatch: queryKeys.libraryLookupBatch(["album-1"]),
    details: queryKeys.artistDetails("artist-1"),
    otherDetails: queryKeys.artistDetails("artist-2"),
    search: queryKeys.searchLibrary("song", 5),
    page: queryKeys.libraryPage({}),
    view: queryKeys.libraryView({}),
  };
  const stale = () =>
    Object.entries(keys)
      .filter(([, key]) => queryClient.getQueryState(key)?.isInvalidated)
      .map(([name]) => name)
      .sort();
  const scan = (albumMbids: string[] | null, artistMbids: string[] | null) =>
    sync.handleScanMessage({
      channel: "library",
      timestamp: 0,
      type: "library_scan_completed",
      albumMbids,
      artistMbids,
    } as never);
  const fill = () => {
    for (const key of Object.values(keys)) queryClient.setQueryData(key, 1);
  };

  fill();
  scan(["album-1"], ["artist-1"]);
  assert.deepEqual(stale(), [
    "albumBatch",
    "artistDetailsLookup",
    "artistLookup",
    "details",
    "lookupBatch",
    "search",
    "view",
  ]);
  assert.equal(queryClient.getQueryState(keys.page), undefined);

  fill();
  scan([], []);
  assert.deepEqual(stale(), []);
  assert.notEqual(queryClient.getQueryState(keys.page), undefined);

  fill();
  scan(null, null);
  assert.deepEqual(stale(), [
    "albumBatch",
    "artistDetailsLookup",
    "artistLookup",
    "details",
    "lookupBatch",
    "otherArtistLookup",
    "otherBatch",
    "otherDetails",
    "search",
    "view",
  ]);
});

test("the list is polled every 5 s while something is downloading, and not when nothing is", async (t) => {
  const { sync } = await openSync(t);
  const interval = (jobs: ReturnType<typeof createActiveDownloads> | undefined) =>
    sync.activeDownloadsQuery.refetchInterval({ state: { data: jobs } });
  assert.equal(interval(undefined), false);
  assert.equal(interval(createActiveDownloads()), false);
  assert.equal(interval(activeDownloadsFromRefs([job("a")])), 5_000);
});
