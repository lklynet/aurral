import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import {
  buildPlaylistTrackIdentity,
  normalizePlaylistTrack,
  tracksShareMembership,
} from "../../backend/services/playlists/playlistTracks.ts";

test("a source video ID is normalized and stored with its metadata", () => {
  const track = normalizePlaylistTrack({
    artistName: "Artist",
    trackName: "Remix",
    sourceVideoId: "aaaaaaaaaaa",
    sourceMetadata: {
      title: "Remix (Official Video)",
      channel: "Artist Channel",
      albumName: "Remixes",
      durationMs: 180_400,
      thumbnailUrl: "https://example.test/thumb.jpg",
    },
  });
  assert.ok(track);
  assert.equal(track.sourceVideoId, "aaaaaaaaaaa");
  assert.deepEqual(track.sourceMetadata, {
    title: "Remix (Official Video)",
    channel: "Artist Channel",
    albumName: "Remixes",
    durationMs: 180_400,
    thumbnailUrl: "https://example.test/thumb.jpg",
  });
});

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
});

test("a legacy track without a video ID is not matched to an exact source", () => {
  const legacy = normalizePlaylistTrack({
    artistName: "Artist",
    trackName: "Remix",
    albumName: "Remixes",
  });
  const exact = normalizePlaylistTrack({
    artistName: "Artist",
    trackName: "Remix",
    albumName: "Remixes",
    sourceVideoId: "aaaaaaaaaaa",
  });
  assert.ok(legacy && exact);
  assert.equal(tracksShareMembership(legacy, exact), false);
  assert.equal(tracksShareMembership(legacy, legacy), true);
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
