import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { nextDockFold, OPEN_DOCK } from "../../frontend/src/utils/dockFold.ts";

const scroll = (tops: number[], range = 2000, from = OPEN_DOCK) =>
  tops.reduce((dock, top) => nextDockFold(dock, top, range), from);
const steps = (from: number, to: number, by = 20) =>
  Array.from(
    { length: Math.abs(to - from) / by },
    (_, i) => from + Math.sign(to - from) * by * (i + 1),
  );

test("scrolling down folds the bar and a short scroll up opens it", () => {
  const down = scroll(steps(0, 400));
  assert.equal(down.folded, true);
  assert.equal(scroll([390, 380], 2000, down).folded, true);
  assert.equal(scroll(steps(400, 360), 2000, down).folded, false);
});

test("small movements leave the bar alone", () => {
  assert.equal(scroll([20, 40, 30, 50, 40]).folded, false);
});

test("the bar is always open at the top and on short pages", () => {
  const down = scroll(steps(0, 400));
  assert.equal(scroll([0], 2000, down).folded, false);
  assert.equal(scroll(steps(0, 120), 120).folded, false);
});

test("springing back from the end of the page does not open the bar", () => {
  const end = scroll(steps(0, 500), 500);
  assert.equal(end.folded, true);
  assert.equal(scroll([540, 580, 540, 500], 500, end).folded, true);
});

test("restoring a scroll position does not fold the bar", () => {
  assert.equal(scroll([600, 600, 600]).folded, false);
});
