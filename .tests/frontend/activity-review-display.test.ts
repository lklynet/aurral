import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import { formatReviewReasonSummary } from "../../frontend/src/pages/activity/activityListUtils.ts";

test("formatReviewReasonSummary turns blocked reason into a readable line", () => {
  assert.equal(
    formatReviewReasonSummary(
      "blocked-duration-mismatch: title=100, artist=70, album=100, actualDurationMs=207752, expectedDurationMs=282973",
    ),
    "This version is 75 seconds shorter than expected.",
  );
});
