import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import { splitFeed } from "../../frontend/src/utils/feedSections.ts";

const item = (id: string, group: string) => ({ id, group });
const ids = (items: { id: string }[]) => items.map(({ id }) => id);
const groupOf = (entry: { group: string }) => entry.group;

test("splitFeed leads with the first item, shelves the next eight, and groups the rest", () => {
  const items = [
    item("b", "Today"),
    item("a", "Today"),
    ...Array.from({ length: 9 }, (_, index) => item(`t${index}`, "Today")),
    item("y", "Yesterday"),
  ];
  const { lead, shelf, groups } = splitFeed(items, groupOf);
  assert.equal(lead?.id, "b");
  assert.deepEqual(ids(shelf), ["a", "t0", "t1", "t2", "t3", "t4", "t5", "t6"]);
  assert.deepEqual(
    groups.map((group) => [group.label, ids(group.items)]),
    [
      ["Today", ["t7", "t8"]],
      ["Yesterday", ["y"]],
    ],
  );
});

test("splitFeed skips a shelf with too few items", () => {
  const { lead, shelf, groups } = splitFeed(
    [item("a", "November"), item("b", "November"), item("c", "December")],
    groupOf,
  );
  assert.equal(lead?.id, "a");
  assert.deepEqual(shelf, []);
  assert.deepEqual(
    groups.map((group) => [group.label, ids(group.items)]),
    [
      ["November", ["b"]],
      ["December", ["c"]],
    ],
  );
  assert.equal(splitFeed([], groupOf).lead, undefined);
});
