import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { formatBackupDate } from "../../frontend/src/utils/backupDate.ts";

test("backup dates say today and yesterday by the calendar, across clock changes", () => {
  const at = (day: number, hour: number) => new Date(2026, 2, day, hour, 30);
  // US clocks go forward on March 8, which makes that day 23 hours long.
  const now = at(9, 0);
  assert.match(formatBackupDate(at(9, 0).getTime(), now), /^Today, /);
  assert.match(formatBackupDate(at(8, 3).getTime(), now), /^Yesterday, /);
  assert.doesNotMatch(formatBackupDate(at(7, 23).getTime(), now), /^(?:Today|Yesterday)/);
});
