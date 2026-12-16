import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  matchesReleaseGroupSearch,
  matchesReleaseGroupTab,
  matchesDiscographyTab,
  releasePageOptions,
} from "../../frontend/src/pages/ArtistDetails/releaseFilters.ts";

const release = (
  primaryType: string,
  secondaryTypes: string[] = [],
  title: string = "Release",
) => ({
  title,
  "primary-type": primaryType,
  "secondary-types": secondaryTypes,
});

test("hiding other releases applies across the regular release tabs", () => {
  const studioAlbum = release("Album");
  const liveAlbum = release("Album", ["Live"]);
  const remixAlbum = release("Album", ["Remix"]);
  const studioCompilation = release("Album", ["Compilation"]);
  const studioEp = release("EP");
  const liveEp = release("EP", ["Live"]);
  const liveCompilation = release("Album", ["Compilation", "Live"]);
  const unclassified = { ...studioAlbum, typeKnown: false };

  assert.equal(matchesReleaseGroupTab(studioAlbum, "albums"), true);
  assert.equal(matchesReleaseGroupTab(liveAlbum, "all"), true);
  assert.equal(matchesReleaseGroupTab(liveAlbum, "all", false), false);
  assert.equal(matchesReleaseGroupTab(liveAlbum, "albums"), true);
  assert.equal(matchesReleaseGroupTab(liveAlbum, "albums", false), false);
  assert.equal(matchesReleaseGroupTab(remixAlbum, "albums", false), false);
  assert.equal(matchesReleaseGroupTab(studioCompilation, "compilations", false), true);
  assert.equal(matchesReleaseGroupTab(studioEp, "singles"), true);
  assert.equal(matchesReleaseGroupTab(liveEp, "singles"), true);
  assert.equal(matchesReleaseGroupTab(liveEp, "singles", false), false);
  assert.equal(matchesReleaseGroupTab(liveCompilation, "compilations"), true);
  assert.equal(matchesReleaseGroupTab(liveCompilation, "compilations", false), false);
  assert.equal(matchesReleaseGroupTab(unclassified, "albums"), false);
  assert.equal(matchesReleaseGroupTab(unclassified, "all"), true);
  assert.equal(matchesReleaseGroupTab(unclassified, "all", false), false);
});

test("studio albums, singles, and compilations use the same categories on both artist views", () => {
  const studioAlbum = release("Album", [], "Studio");
  const liveAlbum = release("Album", ["Live"], "Live");
  const remixSingle = release("Single", ["Remix"], "Remix");
  const compilation = release("Album", ["Compilation"]);
  const liveCompilation = release("Album", ["Live", "Compilation"]);
  assert.equal(matchesDiscographyTab(studioAlbum, "albums"), true);
  assert.equal(matchesDiscographyTab(liveAlbum, "albums"), false);
  assert.equal(matchesDiscographyTab(remixSingle, "singles"), false);
  assert.equal(matchesDiscographyTab(compilation, "compilations"), true);
  assert.equal(matchesDiscographyTab(liveCompilation, "compilations"), false);
});

test("release search matches titles without case or surrounding whitespace", () => {
  const item = release("Album", [], "Live at Leeds");

  assert.equal(matchesReleaseGroupSearch(item, "  LEEDS "), true);
  assert.equal(matchesReleaseGroupSearch(item, "studio"), false);
});

test("a saved page size only applies when the release list supports it", () => {
  assert.deepEqual(releasePageOptions(48, false), { pageSize: 24, pageSizes: [24] });
  assert.deepEqual(releasePageOptions(48, true), { pageSize: 48, pageSizes: [24, 48, 96] });
  assert.equal(releasePageOptions(50, true).pageSize, 24);
});
