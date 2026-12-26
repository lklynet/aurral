import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  moveToFolder,
  playlistGroups,
  sidebarRows,
} from "../../frontend/src/utils/sidebarFolders.ts";
import { applyCustomOrder } from "../../frontend/src/utils/playlistOrder.ts";

test("a custom order leads and anything it doesn't name keeps its own order after it", () => {
  const items = ["a", "b", "c", "d", "e"].map((id) => ({ id }));

  assert.deepEqual(
    applyCustomOrder(items, ["d", "gone", "b"]).map(({ id }) => id),
    ["d", "b", "a", "c", "e"],
  );
});

test("personal folders use sidebar order, hide collapsed contents and keep loose entries", () => {
  const entries = ["c", "b", "a", "new"].map((id) => ({ id, name: id }));
  const folders = [
    { name: "First", ids: ["a", "b", "gone"], collapsed: false },
    { name: "Later", ids: ["c"], collapsed: true },
  ];
  const names = (groups: typeof folders) => sidebarRows(entries, groups).map((row) => row.name);
  const rows = sidebarRows(entries, folders);
  assert.deepEqual(names(folders), ["First", "b", "a", "Later", "new"]);
  assert.ok(rows[0] && "count" in rows[0] && rows[0].count === 2);
  const moved = moveToFolder(folders, ["a", "new"], "Later");
  assert.deepEqual(names(moved), ["First", "b", "Later"]);
  assert.deepEqual(names(moveToFolder(moved, ["a"])), ["First", "b", "Later", "a"]);
  assert.deepEqual(names([]), ["c", "b", "a", "new"]);
});

test("the playlist grid keeps sort order, new imports and collapsed counts without moving Flows", () => {
  const entries = ["b", "new", "a"].map((id) => ({ id, name: id }));
  const folders = [
    { name: "Sets", ids: ["a", "flow", "b"], collapsed: true },
    { name: "Empty", ids: [], collapsed: false },
  ];
  const { groups, loose } = playlistGroups(entries, folders);
  assert.deepEqual(
    groups.map((group) => group.items.map((item) => item.id)),
    [["b", "a"], []],
  );
  assert.deepEqual(
    loose.map((item) => item.id),
    ["new"],
  );
  const moved = moveToFolder(folders, ["new"], "Sets");
  assert.deepEqual(playlistGroups(entries, moved).loose, []);
  assert.deepEqual(moved[0]?.ids, ["a", "flow", "b", "new"]);
  assert.deepEqual(playlistGroups(entries, []).loose, entries);
});
