import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import { getArtistType } from "../../frontend/src/pages/ArtistDetails/utils.ts";
import { appearsOnHeadingView } from "../../frontend/src/pages/ArtistDetails/components/ArtistDetailsAppearsOn.tsx";

test("artist types that are not known labels show as written", () => {
  assert.equal(getArtistType("Person"), "Solo artist");
  assert.equal(getArtistType("constructor"), "constructor");
  assert.equal(getArtistType(null), null);
});

test("Appears on heading switches between catalog and In Library only when both sides exist", () => {
  assert.deepEqual(
    appearsOnHeadingView({
      mbid: "artist-1",
      owned: true,
      loadingAppearsOn: false,
      catalogLoaded: true,
      hasCatalogItems: true,
      hasLibrary: true,
    }),
    { catalog: "Appears on", library: "In Library", owned: true, empty: false },
  );

  assert.deepEqual(
    appearsOnHeadingView({
      mbid: "artist-1",
      owned: true,
      loadingAppearsOn: false,
      catalogLoaded: false,
      hasCatalogItems: false,
      hasLibrary: true,
    }),
    { catalog: "Appears on", library: "In Library", owned: true, empty: false },
  );

  assert.deepEqual(
    appearsOnHeadingView({
      mbid: "artist-1",
      owned: true,
      loadingAppearsOn: false,
      catalogLoaded: true,
      hasCatalogItems: false,
      hasLibrary: true,
    }),
    { catalog: undefined, library: "Appears on", owned: true, empty: false },
  );

  assert.deepEqual(
    appearsOnHeadingView({
      mbid: undefined,
      owned: true,
      loadingAppearsOn: false,
      catalogLoaded: false,
      hasCatalogItems: false,
      hasLibrary: true,
    }),
    { catalog: undefined, library: "Appears on", owned: true, empty: false },
  );

  assert.deepEqual(
    appearsOnHeadingView({
      mbid: "artist-1",
      owned: false,
      loadingAppearsOn: false,
      catalogLoaded: true,
      hasCatalogItems: true,
      hasLibrary: false,
    }),
    { catalog: "Appears on", library: undefined, owned: false, empty: false },
  );

  assert.deepEqual(
    appearsOnHeadingView({
      mbid: "artist-1",
      owned: false,
      loadingAppearsOn: false,
      catalogLoaded: true,
      hasCatalogItems: false,
      hasLibrary: false,
    }),
    { catalog: undefined, library: undefined, owned: false, empty: true },
  );
});
