import { FACTORY_MONITOR_RULES } from "../../backend/services/monitoring.ts";
import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  buildArtistMonitoringItems,
  describeArtistMonitoring,
  describeArtistMonitoringChange,
  isArtistMonitored,
} from "../../frontend/src/utils/artistMonitoring.ts";
import { requireFixture } from "../playlists/fixtures.ts";

test("the artist menu toggles following and opens download rules separately", () => {
  const selected: { monitoring: { monitored: boolean } }[] = [];
  const edits: string[] = [];
  const menu = (monitored: boolean) =>
    buildArtistMonitoringItems({
      state: { added: true, monitored, useDefault: false },
      onSelect: (request) => selected.push(request),
      onEditRules: () => edits.push("rules"),
    });
  const following = menu(true);
  assert.deepEqual(
    following.map((item) => item.label),
    ["Unfollow artist", "Download rules…"],
  );
  requireFixture(following[0]).onSelect();
  requireFixture(following[1]).onSelect();
  const follow = requireFixture(menu(false)[0]);
  assert.equal(follow.label, "Follow artist");
  assert.match(follow.description ?? "", /download/i);
  follow.onSelect();
  assert.deepEqual(selected, [
    { monitoring: { monitored: false } },
    { monitoring: { monitored: true } },
  ]);
  assert.deepEqual(edits, ["rules"]);
});

test("an artist not yet in the library reads as not monitored", () => {
  assert.equal(isArtistMonitored({ added: false, monitored: true }), false);
  assert.equal(describeArtistMonitoring({ added: true, monitored: false }), "Not following");
  assert.equal(
    describeArtistMonitoring({ added: true, monitored: true, useDefault: true }),
    "Following",
  );
  assert.equal(
    describeArtistMonitoring({ added: true, monitored: true, useDefault: false }),
    "Custom rules",
  );
});

test("results never name a manager", () => {
  const name = "Boards of Canada";
  assert.equal(
    describeArtistMonitoringChange({ name, request: { monitoring: { monitored: false } } }),
    "Unfollowed Boards of Canada",
  );
  assert.equal(
    describeArtistMonitoringChange({
      name,
      request: { monitoring: { monitored: true, useDefault: false } },
      response: {
        monitored: true,
        useDefault: false,
        rules: { ...FACTORY_MONITOR_RULES, newReleases: true },
        monitoring: {
          releaseGroupIds: ["a", "b"],
          topTracks: [{ title: "Roygbiv" }],
          skipped: [],
          queued: true,
        },
      },
    }),
    "Following Boards of Canada with custom rules. Queued 2 releases and 1 top track for download",
  );
});
