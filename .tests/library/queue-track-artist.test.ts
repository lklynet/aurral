import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import { buildQueueTrack } from "../../backend/services/queueTracks.ts";

const compilation = {
  id: 1,
  title: "Song",
  artistName: null,
  mbid: null,
  albumId: 10,
  albumTitle: "Compilation",
  albumMbid: null,
  albumReleaseGroupMbid: "release-group-mbid",
  trackArtworkUrl: null,
  albumCoverUrl: null,
};

test("a compilation track keeps its own artist instead of the album MBID", () => {
  const track = buildQueueTrack({
    ...compilation,
    artistName: "Fcukers",
    trackArtistMbid: "album-artist-mbid",
    trackArtistMbids: ["guest-mbid"],
    trackLibraryArtistId: 7,
    artistId: 7,
    artistMbid: "album-artist-mbid",
    ownerArtistName: "Various Artists",
  });

  assert.equal(track.artistMbid, "guest-mbid");
  assert.equal(track.libraryArtistId, null);
});

test("a track credited to the album artist keeps the album artist", () => {
  const track = buildQueueTrack({
    ...compilation,
    artistName: "Daft Punk",
    trackArtistMbid: null,
    artistId: 3,
    artistMbid: "daft-mbid",
    ownerArtistName: "Daft Punk",
  });

  assert.equal(track.artistMbid, "daft-mbid");
  assert.equal(track.libraryArtistId, 3);
});

test("a guest with no MBID does not borrow the album artist", () => {
  const track = buildQueueTrack({
    ...compilation,
    artistName: "Guest",
    trackArtistMbid: null,
    artistId: 4,
    artistMbid: "host-mbid",
    ownerArtistName: "Host",
  });

  assert.equal(track.artistMbid, null);
  assert.equal(track.libraryArtistId, null);
});
