import { test, vi } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  matchesPlaylistTrackQuery,
  playlistTrackSortKey,
  readPlaylistTrackSort,
  rememberPlaylistTrackSort,
  sortPlaylistTracks,
} from "../../frontend/src/utils/playlistTrackSort.ts";

const tracks = [
  {
    id: "a",
    trackName: "Nights",
    artistName: "Frank Ocean",
    albumName: "Blonde",
    releaseYear: "2016",
  },
  {
    id: "b",
    trackName: "Pink Moon",
    artistName: "Nick Drake",
    albumName: "Pink Moon",
    releaseYear: "1972",
  },
  { id: "c", trackName: "Demo", artistName: "Local Artist", albumName: null, releaseYear: null },
  {
    id: "d",
    trackName: "Holocene",
    artistName: "Bon Iver",
    albumName: "Bon Iver",
    releaseYear: "2011",
  },
];

test("year sort orders by release year and keeps playlist order for ties", () => {
  const ids = (direction: string) =>
    sortPlaylistTracks(tracks, "year", direction).map((track) => track.id);

  assert.deepEqual(ids("asc"), ["c", "b", "d", "a"]);
  assert.deepEqual(ids("desc"), ["a", "d", "b", "c"]);
});

test("track search matches title, artist, or album ignoring the case of track fields", () => {
  const matches = (query: string) =>
    tracks.filter((track) => matchesPlaylistTrackQuery(track, query)).map((track) => track.id);

  assert.deepEqual(matches("drake"), ["b"]);
  assert.deepEqual(matches("blonde"), ["a"]);
  assert.deepEqual(matches("iver"), ["d"]);
  assert.deepEqual(matches("zzz"), []);
});

test("date added sort puts undated tracks first in playlist order and reverses the whole list", () => {
  const dated = [
    { id: "new", trackName: "New", addedAt: 3000 },
    { id: "undated-1", trackName: "Undated one", addedAt: null },
    { id: "old", trackName: "Old", addedAt: 1000 },
    { id: "undated-2", trackName: "Undated two" },
    { id: "same-old", trackName: "Same day", addedAt: 1000 },
  ];
  const ids = (direction: string) =>
    sortPlaylistTracks(dated, "added", direction).map((track) => track.id);

  assert.deepEqual(ids("asc"), ["undated-1", "undated-2", "old", "same-old", "new"]);
  assert.deepEqual(ids("desc"), ["new", "same-old", "old", "undated-2", "undated-1"]);
});

test("reopening a playlist restores the listener's sort for this session only", () => {
  const key = playlistTrackSortKey(1, "mix");
  const original = { key: "index", direction: "asc" } as const;
  const newest = { key: "added", direction: "desc" } as const;
  rememberPlaylistTrackSort(key, newest);
  assert.deepEqual(readPlaylistTrackSort(key), newest);
  assert.deepEqual(readPlaylistTrackSort(playlistTrackSortKey(1, "other")), original);
  assert.deepEqual(readPlaylistTrackSort(playlistTrackSortKey(2, "mix")), original);

  sessionStorage.removeItem(key);
  assert.deepEqual(readPlaylistTrackSort(key), original);
  rememberPlaylistTrackSort(key, newest);
  rememberPlaylistTrackSort(key, original);
  assert.deepEqual(readPlaylistTrackSort(key), original);
});

test("invalid or unavailable session storage falls back to playlist order", (t) => {
  t.onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const key = playlistTrackSortKey(1, "mix");
  const original = { key: "index", direction: "asc" } as const;
  for (const value of ["constructor:desc", "song:invalid", "artist:asc:extra"]) {
    vi.stubGlobal("sessionStorage", { getItem: () => value });
    assert.deepEqual(readPlaylistTrackSort(key), original);
  }
  vi.stubGlobal("sessionStorage", undefined);
  rememberPlaylistTrackSort(key, { key: "song", direction: "desc" });
  assert.deepEqual(readPlaylistTrackSort(key), original);
});
