import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { jumpTrail, orbitCurve } from "../../frontend/src/utils/smartRepeat/orbit.ts";
import { InfiniteBeats } from "../../frontend/src/utils/smartRepeat/plan.ts";

const plan = {
  overlap: 2,
  beats: [0, 0.5, 1, 1.5, 2, 2.5, 3],
  lastBranch: 2.5,
  jumps: [
    { exit: 0.5, enter: 1.5, score: 0.9 },
    { exit: 0.5, enter: 2, score: 0.8 },
    { exit: 1, enter: 0, score: 0.9 },
    { exit: 2.5, enter: 0, score: 0.9 },
    { exit: 3, enter: 1, score: 0.9 },
  ],
};

test("Jukebox raises the chance at each eligible beat and forces the designated return", () => {
  const graph = new InfiniteBeats(plan, () => 0.21);
  assert.equal(graph.getNextBeat(graph.beats[0])?.start, 0.5);
  assert.equal(graph.getNextBeat(graph.beats[1])?.start, 0);
  assert.equal(graph.getNextBeat(graph.beats[0])?.start, 0.5);
  assert.equal(graph.getNextBeat(graph.beats[4])?.start, 0);
});

test("adjacent branches rotate through the original matches without a minimum gap", () => {
  const graph = new InfiniteBeats(plan, () => 0);
  const first = graph.getNextBeat();
  assert.equal(graph.getNextBeat(first)?.start, 1.5);
  assert.equal(graph.getNextBeat(first)?.start, 2);
  assert.equal(graph.getNextBeat(first)?.start, 1.5);
  assert.equal(plan.jumps[0]?.enter, 1.5);
});

test("the Smart Repeat dot leaves the playing beat and reaches the destination on the jump", () => {
  const curve = orbitCurve(2, -0.5, 100);
  assert.deepEqual(jumpTrail(curve, 0.36)?.end, curve.start);
  const halfway = jumpTrail(curve, 0.18)?.end;
  assert.ok(halfway);
  assert.ok(halfway.x > curve.start.x && halfway.x < curve.end.x);
  assert.deepEqual(jumpTrail(curve, 0)?.end, curve.end);
  assert.deepEqual(jumpTrail(curve, 0.25, 0)?.end, curve.start);
});
