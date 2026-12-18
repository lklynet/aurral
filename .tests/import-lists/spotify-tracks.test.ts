import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import {
  parseSpotifyPlaylistItems,
  spotifyIdKeys,
} from "../../backend/services/importLists/spotifyTracks.ts";

test("parseSpotifyPlaylistItems maps spotify playlist entries to aurral tracks", () => {
  const items = [
    {
      track: {
        type: "track",
        name: "Track One",
        duration_ms: 215000,
        artists: [{ name: "Artist A" }],
        album: { name: "Album A" },
        external_ids: { isrc: "gb-aye-06-01498" },
      },
    },
    { track: null },
    {
      track: {
        type: "episode",
        name: "Skip me",
        artists: [{ name: "Podcast" }],
      },
    },
  ];
  assert.deepEqual(spotifyIdKeys(items), ["isrc:GBAYE0601498", null, null]);

  const { tracks } = parseSpotifyPlaylistItems(
    items,
    new Map([
      ["isrc:GBAYE0601498", { trackMbid: "recording", albumMbid: "album", artistMbid: "artist" }],
    ]),
  );
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0]?.artistName, "Artist A");
  assert.equal(tracks[0]?.trackName, "Track One");
  assert.equal(tracks[0]?.albumName, "Album A");
  assert.equal(tracks[0]?.durationMs, 215000);
  assert.equal(tracks[0]?.trackMbid, "recording");
  assert.equal(tracks[0]?.artistMbid, "artist");
  assert.equal(tracks[0]?.albumMbid, "album");
});

test("parseSpotifyPlaylistItems keeps tracks when spotify fields omit type", () => {
  const { tracks } = parseSpotifyPlaylistItems([
    {
      track: {
        name: "No Type Field",
        artists: [{ name: "Artist B" }],
        album: { name: "Album B" },
      },
    },
  ]);
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0]?.trackName, "No Type Field");
});

test("parseSpotifyPlaylistItems accepts current item and legacy track wrappers", () => {
  const { tracks } = parseSpotifyPlaylistItems([
    {
      item: {
        type: "track",
        name: "Current Wrapper",
        artists: [{ name: "Artist A" }],
        album: { name: "Album A" },
      },
    },
    {
      track: {
        type: "track",
        name: "Legacy Wrapper",
        artists: [{ name: "Artist B" }],
        album: { name: "Album B" },
      },
    },
  ]);
  assert.deepEqual(
    tracks.map((track) => track.trackName),
    ["Current Wrapper", "Legacy Wrapper"],
  );
});

test("parseSpotifyPlaylistItems reports skipped spotify entries", () => {
  const { tracks, stats, excluded } = parseSpotifyPlaylistItems([
    { track: null },
    {
      track: {
        type: "episode",
        name: "Podcast ep",
        artists: [{ name: "Host" }],
      },
    },
    {
      track: {
        type: "track",
        name: "Real Song",
        artists: [{ name: "Band" }],
        album: { name: "Album" },
      },
    },
  ]);
  assert.equal(tracks.length, 1);
  assert.equal(stats.unavailable, 1);
  assert.equal(stats.podcast, 1);
  assert.equal(stats.sourceItems, 3);
  assert.deepEqual(
    excluded.map(({ position, reason }) => ({ position, reason })),
    [
      { position: 1, reason: "unavailable" },
      { position: 2, reason: "podcast" },
    ],
  );
});

test("parseSpotifyPlaylistItems identifies duplicate source positions", () => {
  const { tracks, stats, excluded } = parseSpotifyPlaylistItems([
    { track: { name: "Same Song", artists: [{ name: "Artist" }], album: { name: "Album" } } },
    { track: { name: "Same Song", artists: [{ name: "Artist" }], album: { name: "Album" } } },
  ]);
  assert.equal(tracks.length, 1);
  assert.equal(stats.duplicate, 1);
  assert.deepEqual(excluded, [
    {
      position: 2,
      reason: "duplicate",
      artistName: "Artist",
      trackName: "Same Song",
    },
  ]);
});

test("parseSpotifyPlaylistItems keeps the date each track was added and ignores Spotify's 1970 placeholder", () => {
  const item = (name: string, addedAt: string | undefined) => ({
    ...(addedAt !== undefined && { added_at: addedAt }),
    item: { type: "track", name, artists: [{ name: "Artist" }] },
  });
  const { tracks } = parseSpotifyPlaylistItems([
    item("Dated", "2024-03-05T10:20:30Z"),
    item("Placeholder", "1970-01-01T00:00:00Z"),
    item("Missing", undefined),
    item("Garbled", "not a date"),
  ]);

  assert.deepEqual(
    tracks.map((track) => [track.trackName, track.sourceAddedAt]),
    [
      ["Dated", Date.parse("2024-03-05T10:20:30Z")],
      ["Placeholder", "unknown"],
      ["Missing", "unknown"],
      ["Garbled", "unknown"],
    ],
  );
});
