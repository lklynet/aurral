import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  isCutoffUnmetJob,
  getMissingJobKey,
  isMissingJob,
} from "../../frontend/src/pages/activity/activityMissingUtils.ts";

test("missing activity includes failed and cancelled Aurral jobs but not upgrades", () => {
  assert.equal(isMissingJob({ status: "failed" }), true);
  assert.equal(isMissingJob({ status: "failed", upgradeForJobId: "job-1" }), false);
  assert.equal(isMissingJob({ status: "done" }), false);
  assert.equal(isMissingJob({ status: "failed", monitored: false }), false);
  assert.equal(isMissingJob({ status: "cancelled" }), true);
  assert.equal(isMissingJob({ status: "cancelled", upgradeForJobId: "job-1" }), false);
  assert.equal(isMissingJob({ status: "cancelled", monitored: false }), false);
});

test("cutoff activity includes owned files below the preferred quality", () => {
  assert.equal(
    isCutoffUnmetJob({ status: "done", qualityOwned: true, qualityState: "upgrade" }),
    true,
  );
  assert.equal(
    isCutoffUnmetJob({ status: "done", qualityOwned: true, qualityState: "preferred" }),
    false,
  );
  assert.equal(
    isCutoffUnmetJob({ status: "done", qualityOwned: false, qualityState: "upgrade" }),
    false,
  );
  assert.equal(
    isCutoffUnmetJob({
      status: "done",
      qualityOwned: true,
      qualityState: "upgrade",
      monitored: false,
    }),
    false,
  );
});

test("missing activity keys jobs by id", () => {
  assert.equal(getMissingJobKey({ id: "job-42" }), "job-42");
});
