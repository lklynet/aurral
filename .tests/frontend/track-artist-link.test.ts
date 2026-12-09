import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import { resolveTrackArtistLink } from "../../frontend/src/pages/library/trackArtistLink.ts";

const toLibraryArtist = (artist: { id: number }) => `/library/artist/${artist.id}`;

const variousArtists = {
  id: 7,
  name: "Various Artists",
  mbid: "89ad4ac3-39f7-470e-963a-56509c546377",
};

test("a track with no credit on a regular album links to the album artist", () => {
  assert.equal(
    resolveTrackArtistLink(
      { artistName: "", artistMbid: null, artistMbids: [], libraryArtistId: null },
      { albumArtist: "Daft Punk" },
      { id: 3, name: "Daft Punk", mbid: "daft-mbid" },
      toLibraryArtist,
    ),
    "/library/artist/3",
  );
});

test("a track with a blank or Various Artists credit on a compilation does not link to Various Artists", () => {
  assert.equal(
    resolveTrackArtistLink(
      { artistName: "", artistMbid: null, artistMbids: [], libraryArtistId: null },
      { albumArtist: "Various Artists" },
      variousArtists,
      toLibraryArtist,
    ),
    null,
  );
  assert.equal(
    resolveTrackArtistLink(
      {
        artistName: "Various Artists",
        artistMbid: variousArtists.mbid,
        artistMbids: [],
        libraryArtistId: 7,
      },
      { albumArtist: "Various Artists" },
      variousArtists,
      toLibraryArtist,
    ),
    null,
  );
});

test("a track with its own credit never links to the album artist", () => {
  assert.equal(
    resolveTrackArtistLink(
      { artistName: "Rina Sawayama", artistMbid: null, artistMbids: [], libraryArtistId: null },
      { albumArtist: "Various Artists" },
      variousArtists,
      toLibraryArtist,
    ),
    "/go/artist?name=Rina+Sawayama",
  );
});

test("a track whose tag carried the album artist MBID keeps its own credited artist", () => {
  assert.equal(
    resolveTrackArtistLink(
      {
        artistName: "Fcukers",
        artistMbid: variousArtists.mbid,
        artistMbids: ["guest-mbid"],
        libraryArtistId: 7,
      },
      { albumArtist: "Various Artists" },
      variousArtists,
      toLibraryArtist,
    ),
    "/artist/guest-mbid",
  );
});

test("a track with its own library artist opens that artist's library page", () => {
  assert.equal(
    resolveTrackArtistLink(
      {
        artistName: "Fcukers",
        artistMbid: "guest-mbid",
        artistMbids: ["guest-mbid"],
        libraryArtistId: 42,
      },
      { albumArtist: "Various Artists" },
      variousArtists,
      toLibraryArtist,
    ),
    "/library/artist/42",
  );
});

test("a track keeps a featured album artist when the credit names that artist", () => {
  assert.equal(
    resolveTrackArtistLink(
      {
        artistName: "Daft Punk feat. Pharrell",
        artistMbid: null,
        artistMbids: [],
        libraryArtistId: 3,
      },
      { albumArtist: "Daft Punk" },
      { id: 3, name: "Daft Punk", mbid: "daft-mbid" },
      toLibraryArtist,
    ),
    "/library/artist/3",
  );
});

test("a single credited guest on the album resolves without a track MBID", () => {
  assert.equal(
    resolveTrackArtistLink(
      { artistName: "Guest", artistMbid: null, artistMbids: [], libraryArtistId: null },
      { albumArtist: "Split", creditedArtistMbids: [variousArtists.mbid, "guest-mbid"] },
      { id: 9, name: "Split", mbid: "split-mbid" },
      toLibraryArtist,
    ),
    "/artist/guest-mbid",
  );
});
