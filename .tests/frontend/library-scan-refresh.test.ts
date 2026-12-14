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
