import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  activeDownloadsPollInterval,
  addActiveDownload,
  buildScopedDownloadBatches,
  combineScopedDownloads,
  indexActiveDownloads,
  mergeScopedDownloads,
  trackDownload,
  hasActiveDownloads,
  isAlbumDownloading,
  isArtistDownloading,
  isTrackDownloading,
  shouldRefetchActiveDownloads,
} from "../../frontend/src/utils/activeDownloads.ts";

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
