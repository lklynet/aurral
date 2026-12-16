import { test, vi } from "vite-plus/test";
import assert from "node:assert/strict";

test("a scan refreshes only the queries of the albums and artists it names", async (t) => {
  vi.resetModules();
  const { queryClient, queryKeys } = await import("../../frontend/src/queryClient.ts");
  const { handleScanMessage } = await import("../../frontend/src/utils/libraryScanRefresh.ts");
  t.onTestFinished(() => queryClient.clear());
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
    discovery: queryKeys.discovery(7),
    trending: queryKeys.trendingCharts(7),
    playlist: queryKeys.browsePlaylist(7, "deezer", "123"),
    shelf: queryKeys.playlistShelf(7),
    releases: queryKeys.releaseFeed(7, "released"),
    page: queryKeys.libraryPage({}),
    view: queryKeys.libraryView({}),
  };
  const stale = () =>
    Object.entries(keys)
      .filter(([, key]) => queryClient.getQueryState(key)?.isInvalidated)
      .map(([name]) => name)
      .sort();
  const scan = (albumMbids: string[] | null, artistMbids: string[] | null) =>
    handleScanMessage({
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
    "discovery",
    "lookupBatch",
    "playlist",
    "releases",
    "search",
    "trending",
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
    "discovery",
    "lookupBatch",
    "otherArtistLookup",
    "otherBatch",
    "otherDetails",
    "playlist",
    "releases",
    "search",
    "trending",
    "view",
  ]);

  fill();
  handleScanMessage({ channel: "library", timestamp: 0, type: "library_scan_completed" } as never);
  assert.equal(stale().length, 14, "a message without lists, from an older server, refreshes all");
});

const readyTrack = {
  id: "42",
  title: "Instant Crush",
  artist: "Daft Punk feat. Julian Casablancas",
  album: "Random Access Memories",
  streamPath: "/library/stream/7/42",
  streamFormat: "m4a",
  quality: "AAC 128",
  durationMs: 220_000,
  artistMbid: "056e4f3e-d505-4dad-8ec1-d04f521cbb56",
  artistMbids: ["056e4f3e-d505-4dad-8ec1-d04f521cbb56"],
  albumMbid: "aa997ea0-2936-40bd-884d-3af8a0e064dc",
  trackMbid: "11111111-1111-4111-8111-111111111111",
  libraryTrackId: 42,
  libraryAlbumId: 7,
  libraryArtistId: 3,
  artworkUrl: "/library/artwork/album/7",
  artworkSource: "album" as const,
};

const previewKey = [
  "library",
  "preview-track",
  {
    artistName: readyTrack.artist,
    trackName: readyTrack.title,
    trackMbid: readyTrack.trackMbid,
    durationMs: String(readyTrack.durationMs),
  },
];
const scan = {
  channel: "library" as const,
  timestamp: 1,
  type: "library_scan_completed" as const,
  albumMbids: [readyTrack.albumMbid],
  artistMbids: [readyTrack.artistMbid],
};

test("a short namesake from a different job cannot complete playback or claim a preview", async (t) => {
  const { queryClient, queryKeys } = await import("../../frontend/src/queryClient.ts");
  const { handleScanMessage } = await import("../../frontend/src/utils/libraryScanRefresh.ts");
  t.onTestFinished(() => queryClient.clear());
  queryClient.setQueryData(previewKey, { owned: null });
  const other = { ...readyTrack, durationMs: 23_000, trackMbid: null, jobId: "other" };
  handleScanMessage({ ...scan, readyTracks: [other] });
  assert.deepEqual(queryClient.getQueryData(previewKey), { owned: null });
  assert.equal(queryClient.getQueryState(previewKey)?.isInvalidated, true);
  assert.equal(queryClient.getQueryData(queryKeys.readyDownload("requested")), undefined);
  assert.deepEqual(queryClient.getQueryData(queryKeys.readyDownload("other")), other);
});

test("a late ownership response cannot undo a ready recording", async (t) => {
  const { queryClient, queryKeys } = await import("../../frontend/src/queryClient.ts");
  const { handleScanMessage } = await import("../../frontend/src/utils/libraryScanRefresh.ts");
  t.onTestFinished(() => queryClient.clear());
  const stale = Promise.withResolvers<{ owned: null }>();
  const pending = queryClient.fetchQuery({ queryKey: previewKey, queryFn: () => stale.promise });
  const ready = { ...readyTrack, jobId: "requested" };
  handleScanMessage({ ...scan, readyTracks: [ready] });
  stale.resolve({ owned: null });
  await Promise.allSettled([pending]);
  assert.deepEqual(queryClient.getQueryData(previewKey), { owned: readyTrack });
  assert.equal(queryClient.getQueryState(previewKey)?.isInvalidated, false);
  assert.deepEqual(queryClient.getQueryData(queryKeys.readyDownload("requested")), ready);
});

test("a download updates a recommended song without asking for a new list", async (t) => {
  const { queryClient } = await import("../../frontend/src/queryClient.ts");
  const { handleScanMessage } = await import("../../frontend/src/utils/libraryScanRefresh.ts");
  t.onTestFinished(() => queryClient.clear());
  const key = ["playlist-recommendations", "mix", 0];
  const song = { trackMbid: readyTrack.trackMbid, albumMbid: readyTrack.albumMbid, owned: null };
  const other = { ...song, albumMbid: "another-album" };
  const batch = { source: "playlist", tracks: [other, song] };
  queryClient.setQueryData(key, { pages: [batch], pageParams: [false] });
  handleScanMessage({ ...scan, readyTracks: [{ ...readyTrack, jobId: "requested" }] });
  handleScanMessage(scan);
  assert.equal(queryClient.getQueryState(key)?.isInvalidated, false);
  assert.deepEqual(queryClient.getQueryData(key), {
    pages: [{ ...batch, tracks: [other, { ...song, owned: readyTrack }] }],
    pageParams: [false],
  });
});
