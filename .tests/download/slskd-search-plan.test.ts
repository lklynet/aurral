import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import { buildTrackSearchTiers } from "../../backend/services/downloadJobs/trackSearchQueries.ts";
import { hasSlskdSearchCandidates } from "../../backend/services/slskdOrchestrator.ts";

const fataTrack = {
  artistName: "From Autumn to Ashes",
  trackName: "The After Dinner Payback",
  albumName: "The Fiction We Live",
  releaseYear: "2003",
  artistAliases: [],
};

test("buildTrackSearchTiers uses a short album-first search plan", () => {
  const tiers = buildTrackSearchTiers(fataTrack);

  assert.equal(tiers[0]?.name, "base_album");
  assert.deepEqual(tiers[0].queries, ["From Autumn to Ashes The Fiction We Live"]);
  assert.ok(
    tiers.some(
      (tier) =>
        tier.name === "wildcard_album" &&
        tier.queries.includes("*rom *utumn to *shes The Fiction We Live"),
    ),
  );
  const wildcardAlbumIndex = tiers.findIndex((tier) => tier.name === "wildcard_album");
  const albumOnlyIndex = tiers.findIndex((tier) => tier.name === "album_only");
  assert.deepEqual(tiers[albumOnlyIndex]?.queries, ["The Fiction We Live"]);
  assert.ok(wildcardAlbumIndex < albumOnlyIndex);
  assert.ok(
    tiers.some(
      (tier) =>
        tier.name === "album_track" &&
        tier.queries.includes("The Fiction We Live The After Dinner Payback"),
    ),
  );
  assert.equal(albumOnlyIndex, tiers.length - 1);
});

test("hasSlskdSearchCandidates is false when no results are valid candidates", () => {
  const rawResults = Array.from({ length: 60 }, (_, index) => ({
    user: `user-${index}`,
    file: `music\\Artist\\Album\\Track ${index}.flac`,
  }));

  assert.equal(hasSlskdSearchCandidates(rawResults, fataTrack), false);
});

test("hasSlskdSearchCandidates waits for a small floor of valid candidates", () => {
  const validResults = Array.from({ length: 3 }, (_, index) => ({
    user: `valid-user-${index}`,
    file: `music\\From Autumn to Ashes\\The Fiction We Live\\01 The After Dinner Payback.flac`,
    slots: 1,
    speed: 700000,
  }));

  assert.equal(hasSlskdSearchCandidates(validResults.slice(0, 1), fataTrack), false);
  assert.equal(hasSlskdSearchCandidates(validResults, fataTrack), true);
  const silent = validResults.map((entry) => ({ ...entry, length: 240, size: 50000 }));
  assert.equal(hasSlskdSearchCandidates(silent, fataTrack), false);
});

test("Soulseek early exit ignores denied files and blacklisted peers", () => {
  const results = Array.from({ length: 3 }, (_, index) => ({
    user: `peer-${index}`,
    file: "music/From Autumn to Ashes/The Fiction We Live/01 The After Dinner Payback.flac",
    slots: 1,
    speed: 700000,
  }));
  const options = {
    deniedSourceKeys: new Set(results.map((entry) => `${entry.user}\0${entry.file}`.toLowerCase())),
  };
  assert.equal(hasSlskdSearchCandidates(results, fataTrack, options), false);
  assert.equal(
    hasSlskdSearchCandidates(results, fataTrack, {
      isUserBlacklisted: () => true,
    }),
    false,
  );
  const permitted = results.map((entry) => ({ ...entry, user: `allowed-${entry.user}` }));
  assert.equal(hasSlskdSearchCandidates([...results, ...permitted], fataTrack, options), true);
});

test("three peers naming another artist cannot end a Soulseek search", () => {
  const results = ["a", "b", "c"].map((user) => ({
    user,
    file: "Music/The Fiction We Live/01 - Different Band - The After Dinner Payback.flac",
  }));
  assert.equal(hasSlskdSearchCandidates(results, fataTrack, {}), false);
});

test("a single keeps one title search without doubling its title", () => {
  const queries = buildTrackSearchTiers({
    artistName: "Amber Coast",
    albumName: "The 12th - Single",
    trackName: "The 12th",
  }).flatMap((tier) => tier.queries);
  assert.deepEqual(queries, ["Amber Coast The 12th", "*mber *oast The 12th", "The 12th"]);
});

test("three title matches from a different artist cannot end an upgrade search", () => {
  const files = ["a", "b", "c"].map((user) => ({
    user,
    file: "Music/Other Band - 2023 - Back to the Harbour/11 Back to the Harbour.flac",
  }));
  const request = {
    artistName: "Echo Hills",
    trackName: "Back to the Harbour",
    albumName: "Back to the Harbour",
  };
  assert.equal(
    hasSlskdSearchCandidates(files, request, { upgrade: true, currentTier: "mp3-320" }),
    false,
  );
  assert.equal(hasSlskdSearchCandidates(files, request), true);
});
