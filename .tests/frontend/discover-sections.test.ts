import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { discoverSections } from "../../frontend/src/pages/discoverSections.ts";
import { discoveryArtist } from "../../lib/recommendationPipeline.ts";

const pick = (name: string) => discoveryArtist({ name });
const names = (artists: { name: string }[]) => artists.map(({ name }) => name).join("");
const feed = [..."ABCDEFGH"].map((name) => pick(name));
const split = (recent: string, hidden: string[] = []) => {
  const picks = [...recent].map((name) => pick(name));
  const sections = discoverSections(feed, picks, new Set(hidden.map((name) => `name:${name}`)), 3);
  return [names(sections.recent), names(sections.loved), names(sections.more)];
};

test("each artist shows in one section, and the best matches keep their place", () => {
  assert.deepEqual(split("AXEYZ"), ["XEY", "ABC", "DFGH"]);
});

test("a scrolling recent row can be short, but not nearly empty", () => {
  const split = (recent: string) =>
    names(
      discoverSections(
        feed,
        [...recent].map((name) => pick(name)),
        new Set(),
        3,
        2,
      ).recent,
    );
  assert.equal(split("XY"), "XY");
  assert.equal(split("X"), "");
});

test("a recent row that can't be filled gives its artists back to the feed", () => {
  assert.deepEqual(split("EX"), ["", "ABC", "DEFGH"]);
  assert.deepEqual(split("DEX", ["x"]), ["", "ABC", "DEFGH"]);
});
