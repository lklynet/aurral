import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  recordLearnedRowSize,
  virtualSliceStyle,
} from "../../frontend/src/components/TrackList.tsx";

test("recordLearnedRowSize keeps the baseline row height instead of jumping to taller rows", () => {
  const sizes = new Map<string, number>();

  recordLearnedRowSize(sizes, "collection", 76);
  assert.equal(sizes.get("collection"), 76);

  recordLearnedRowSize(sizes, "collection", 56);
  assert.equal(sizes.get("collection"), 56);

  recordLearnedRowSize(sizes, "collection", 76);
  assert.equal(sizes.get("collection"), 56);

  recordLearnedRowSize(sizes, "collection", 0);
  recordLearnedRowSize(sizes, "collection", Number.NaN);
  assert.equal(sizes.get("collection"), 56);
});

test("virtualSliceStyle positions the rendered slice via translateY without mutating flow padding", () => {
  assert.deepEqual(virtualSliceStyle(448), {
    position: "absolute",
    insetInline: 0,
    top: 0,
    transform: "translateY(448px)",
  });
});
