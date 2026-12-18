import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { parseListenBrainzPlaylist } from "../../backend/services/importLists/listenbrainzTracks.ts";

test("parseListenBrainzPlaylist maps JSPF tracks, keeps the listed release, and reports skipped entries", () => {
  const { tracks, stats } = parseListenBrainzPlaylist({
    playlist: {
      track: [
        {
          creator: "Artist A",
          title: "Song A",
          album: "Album A",
          duration: 185000,
          identifier: ["https://musicbrainz.org/recording/track-mbid"],
          extension: {
            "https://musicbrainz.org/doc/jspf#track": {
              artist_identifiers: ["https://musicbrainz.org/artist/artist-mbid"],
              release_identifier:
                "https://musicbrainz.org/release/5c1f1a40-29a4-4b3d-9c3e-0e1f2a3b4c5d",
              added_at: "2020-11-27T09:23:33.987076+00:00",
            },
          },
        },
        {
          creator: "Artist A",
          title: "Song A",
          album: "Album A",
          duration: 185000,
          identifier: ["https://musicbrainz.org/recording/track-mbid"],
          extension: {
            "https://musicbrainz.org/doc/jspf#track": {
              artist_identifiers: ["https://musicbrainz.org/artist/artist-mbid"],
              release_identifier:
                "https://musicbrainz.org/release/5c1f1a40-29a4-4b3d-9c3e-0e1f2a3b4c5d",
            },
          },
        },
        { creator: "Artist B" },
      ],
    },
  });

  assert.deepEqual(tracks, [
    {
      artistName: "Artist A",
      trackName: "Song A",
      albumName: "Album A",
      artistMbid: "artist-mbid",
      albumMbid: null,
      trackMbid: "track-mbid",
      releaseYear: null,
      durationMs: 185000,
      artistAliases: [],
      reason: null,
      releaseMbid: "5c1f1a40-29a4-4b3d-9c3e-0e1f2a3b4c5d",
      sourceAddedAt: Date.parse("2020-11-27T09:23:33.987Z"),
    },
  ]);
  assert.deepEqual(stats, { incomplete: 1, duplicate: 1 });
});

test("parseListenBrainzPlaylist uses the primary artist name for a multi-artist credit", () => {
  const { tracks } = parseListenBrainzPlaylist({
    playlist: {
      track: [
        {
          creator: "Marshmello;Lil Peep",
          title: "Spotlight",
          album: "Spotlight",
          identifier: ["https://musicbrainz.org/recording/track-mbid"],
          extension: {
            "https://musicbrainz.org/doc/jspf#track": {
              artist_identifiers: ["https://musicbrainz.org/artist/marshmello-mbid"],
              release_identifier: "https://musicbrainz.org/release/album-mbid",
            },
          },
        },
      ],
    },
  });

  assert.equal(tracks[0]?.artistName, "Marshmello");
  assert.equal(tracks[0]?.sourceAddedAt, "unknown");
});

test("parseListenBrainzPlaylist builds Cover Art Archive URLs from track metadata when valid", () => {
  const { tracks } = parseListenBrainzPlaylist({
    playlist: {
      track: [
        {
          creator: "Slowdive",
          title: "Alison",
          extension: {
            "https://musicbrainz.org/doc/jspf#track": {
              release_identifier:
                "https://musicbrainz.org/release/11111111-1111-4111-8111-111111111111",
              additional_metadata: {
                caa_id: 987654321,
                caa_release_mbid: "22222222-2222-4222-8222-222222222222",
              },
            },
          },
        },
        {
          creator: "Slowdive",
          title: "Machine Gun",
          extension: {
            "https://musicbrainz.org/doc/jspf#track": {
              additional_metadata: {
                caa_id: 0,
                caa_release_mbid: "22222222-2222-4222-8222-222222222222",
              },
            },
          },
        },
      ],
    },
  });

  assert.equal(
    tracks[0]?.artworkUrl,
    "https://coverartarchive.org/release/22222222-2222-4222-8222-222222222222/987654321-500.jpg",
  );
  assert.equal(tracks[1]?.artworkUrl, undefined);
});
