import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { nextJump } from "../../frontend/src/utils/smartRepeat/plan.ts";

test("a late activation waits for a safe exit and consecutive jumps vary the landing", () => {
  const first = { exit: 135, enter: 60, score: 0.94 };
  const other = { exit: 148, enter: 22, score: 0.87 };
  const plan = { overlap: 2, jumps: [first, other] };
  assert.equal(nextJump(plan, 0), first);
  assert.equal(nextJump(plan, 61, first), other);
  assert.equal(nextJump(plan, 132), other);
  assert.equal(nextJump(plan, 145), undefined);
});
