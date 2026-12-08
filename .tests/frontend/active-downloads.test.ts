import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  activeDownloadsPollInterval,
  addActiveDownload,
  indexActiveDownloads,
  isAlbumDownloading,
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
  assert.equal(isAlbumDownloading(indexActiveDownloads(started), "album-1"), true);
  assert.equal(isAlbumDownloading(indexActiveDownloads(started), ""), false);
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
