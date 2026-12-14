import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { createJumpSelector } from "../../frontend/src/utils/smartRepeat/plan.ts";

test("branches throughout the track and always takes the last way back", () => {
  const first = { exit: 30, enter: 65, score: 0.94 };
  const other = { exit: 80, enter: 22, score: 0.87 };
  const last = { exit: 148, enter: 60, score: 0.91 };
  const plan = { overlap: 2, jumps: [first, other, last] };
  assert.equal(createJumpSelector(plan, () => 0)(0), first);
  assert.equal(createJumpSelector(plan, () => 0.21)(0), other);
  assert.equal(createJumpSelector(plan, () => 0.99)(0), last);
  assert.equal(createJumpSelector(plan, () => 0)(65.5, first), last);
  assert.equal(createJumpSelector(plan)(132), last);
  assert.equal(createJumpSelector(plan)(145), undefined);
});

test("a short loop stays available once the overlap has finished", () => {
  const jump = { exit: 165.6, enter: 141.5, score: 0.85 };
  const plan = { overlap: 1.34, jumps: [jump] };
  assert.equal(createJumpSelector(plan)(142.3, jump), jump);
});

test("nearby beats in the same passage cannot trap the listener in one short loop", () => {
  const first = { exit: 165.6, enter: 141.5, score: 0.85 };
  const nearby = { exit: 166, enter: 140, score: 0.88 };
  const last = { exit: 225, enter: 10, score: 0.83 };
  const select = createJumpSelector({ overlap: 1.34, jumps: [first, nearby, last] }, () => 0);
  assert.equal(select(142.3, first), last);
});

test("a branch rotates through its best matches without changing the cached plan", () => {
  const first = { exit: 150, enter: 45, score: 0.9 };
  const other = { exit: 150, enter: 10, score: 0.85 };
  const plan = { overlap: 2, jumps: [first, other] };
  const select = createJumpSelector(plan);
  assert.equal(select(0), first);
  assert.equal(select(46, first), other);
  assert.equal(select(11, other), first);
  assert.deepEqual(plan.jumps, [first, other]);
});
