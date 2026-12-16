import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  buildRecipeFromFacets,
  parseRecipeFacets,
  toggleDecade,
  toggleGenre,
  toggleListening,
} from "../../frontend/src/pages/playlists/smart/facets.ts";
import type { SmartRecipe } from "../../lib/smartPlaylist.ts";

test("facets round-trip genres, contiguous and disjoint decades, comma artists, and listening filters", () => {
  const initial = parseRecipeFacets(null);
  assert.equal(initial.sort, "Shuffle");
  assert.equal(initial.limit, 50);

  let genres = toggleGenre([], "Shoegaze");
  genres = toggleGenre(genres, "Indie Rock");
  genres = toggleGenre(genres, "shoegaze");
  assert.deepEqual(genres, ["Indie Rock"]);
  genres = toggleGenre(genres, "Shoegaze");

  let decades = toggleDecade([], 1990);
  decades = toggleDecade(decades, 2000);
  decades = toggleDecade(decades, 2020);
  assert.deepEqual(decades, [1990, 2000, 2020]);

  let listening = toggleListening(initial.listening, "favorites");
  listening = toggleListening(listening, "notPlayedRecently");
  listening = toggleListening(listening, "neverPlayed");
  assert.equal(listening.notPlayedRecently, false);
  assert.equal(listening.neverPlayed, true);
  listening = toggleListening(listening, "addedRecently");

  const recipe = buildRecipeFromFacets({
    ...initial,
    genres,
    decades,
    artists: ["Tyler, The Creator", "Slowdive"],
    listening,
    seeds: [42],
    limit: 25,
    perArtist: 2,
  });

  assert.deepEqual(recipe.rules, [
    { field: "genre", op: "is", value: "Indie Rock, Shoegaze" },
    { field: "year", op: "between", value: "1990", to: "2009" },
    { field: "year", op: "between", value: "2020", to: "2029" },
    { field: "artist", op: "is", value: "Tyler, The Creator" },
    { field: "artist", op: "is", value: "Slowdive" },
    { field: "favorite", op: "is", value: "Favorite track" },
    { field: "lastPlayed", op: "never", value: "" },
    { field: "added", op: "in the last", value: "30" },
  ]);

  const reparsed = parseRecipeFacets(recipe);
  assert.deepEqual(reparsed.genres, ["Indie Rock", "Shoegaze"]);
  assert.deepEqual(reparsed.decades, [1990, 2000, 2020]);
  assert.deepEqual(reparsed.artists, ["Tyler, The Creator", "Slowdive"]);
  assert.deepEqual(reparsed.listening, {
    favorites: true,
    notPlayedRecently: false,
    neverPlayed: true,
    addedRecently: true,
  });
  assert.deepEqual(reparsed.otherRules, []);
  assert.equal(reparsed.perArtist, 2);
});

test("editing a saved smart playlist preserves custom rules and match-any recipes", () => {
  const custom: SmartRecipe = {
    match: "all",
    rules: [
      { field: "genre", op: "is", value: "Ambient" },
      { field: "bpm", op: "under", value: "95" },
      { field: "year", op: "between", value: "1993", to: "1997" },
    ],
    seeds: [],
    sort: "Most played",
    limit: 37,
  };
  const parsed = parseRecipeFacets(custom);
  assert.deepEqual(parsed.genres, ["Ambient"]);
  assert.deepEqual(parsed.decades, []);
  assert.deepEqual(parsed.otherRules, [
    { field: "bpm", op: "under", value: "95" },
    { field: "year", op: "between", value: "1993", to: "1997" },
  ]);
  assert.deepEqual(buildRecipeFromFacets(parsed), custom);

  const matchAny: SmartRecipe = {
    match: "any",
    rules: [
      { field: "genre", op: "is", value: "Jazz" },
      { field: "favorite", op: "is", value: "Favorite track" },
    ],
    seeds: [],
    sort: "Title",
    limit: 50,
  };
  const parsedAny = parseRecipeFacets(matchAny);
  assert.equal(parsedAny.match, "any");
  assert.deepEqual(parsedAny.genres, []);
  assert.deepEqual(parsedAny.otherRules, matchAny.rules);
  assert.deepEqual(buildRecipeFromFacets(parsedAny), matchAny);
});
