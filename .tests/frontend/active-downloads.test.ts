import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  activeDownloadsPollInterval,
  addActiveDownload,
  indexActiveDownloads,
  trackDownload,
  hasActiveDownloads,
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
  assert.equal(isAlbumDownloading(indexActiveDownloads(started), "album-1"), true);
  assert.equal(isAlbumDownloading(indexActiveDownloads(started), ""), false);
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
