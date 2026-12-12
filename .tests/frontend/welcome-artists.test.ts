import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { insertRelatedArtists } from "../../frontend/src/utils/welcomeArtists.ts";

test("related artists go directly after their pick even when requests finish out of order", () => {
  const artist = (id: string) => ({ id, name: id });
  const a = { ...artist("A"), picked: true };
  const b = { ...artist("B"), picked: true };
  const grid = [a, b, artist("C")];
  const afterB = insertRelatedArtists(grid, b, ["D", "E", "F", "G", "H"].map(artist));
  const afterA = insertRelatedArtists(
    afterB,
    a,
    ["B", "D", "I", "I", "J", "K", "L", "M"].map(artist),
  );
  const unpicked = [artist("A"), ...afterB.slice(1)];
  assert.equal(insertRelatedArtists(unpicked, a, [artist("I")]), unpicked);
  assert.deepEqual(
    afterA.map(({ id }) => id),
    ["A", "I", "J", "K", "L", "B", "D", "E", "F", "G", "C"],
  );
});
