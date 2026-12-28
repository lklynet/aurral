import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import {
  buildPlaylistTrackIdentity,
  normalizePlaylistTrack,
  tracksShareMembership,
} from "../../backend/services/playlists/playlistTracks.ts";

test("same-named remixes with different source video IDs never share membership", () => {
  const first = normalizePlaylistTrack({
    artistName: "Artist",
    trackName: "Remix",
    albumName: "Remixes",
    sourceVideoId: "aaaaaaaaaaa",
  });
  const second = normalizePlaylistTrack({
    artistName: "Artist",
    trackName: "Remix",
    albumName: "Remixes",
    sourceVideoId: "bbbbbbbbbbb",
  });
  const same = normalizePlaylistTrack({
    artistName: "Artist",
    trackName: "Remix (Radio Edit)",
    albumName: "Remixes",
    sourceVideoId: "aaaaaaaaaaa",
  });
  assert.ok(first && second && same);
  assert.notEqual(buildPlaylistTrackIdentity(first), buildPlaylistTrackIdentity(second));
  assert.equal(tracksShareMembership(first, second), false);
  assert.equal(tracksShareMembership(first, same), true);
  assert.equal(first.sourceVideoId, "aaaaaaaaaaa");
});

test("a track without a video ID is the same song as an imported one", () => {
  const plain = { artistName: "Artist", trackName: "Remix", albumName: "Remixes" };
  assert.equal(tracksShareMembership(plain, { ...plain, sourceVideoId: "aaaaaaaaaaa" }), true);
});

test("invalid source video IDs are discarded", () => {
  const track = normalizePlaylistTrack({
    artistName: "Artist",
    trackName: "Track",
    sourceVideoId: "not a valid id",
  });
  assert.ok(track);
  assert.equal(track.sourceVideoId, undefined);
});
