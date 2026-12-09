import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  groupMenuItems,
  type LibraryMenuItem,
} from "../../frontend/src/components/LibraryItemMenu.tsx";

const item = (id: string, extra: Partial<LibraryMenuItem> = {}): LibraryMenuItem => ({
  id,
  label: id,
  ...extra,
});

test("groupMenuItems drops empty groups and places separators only between groups", () => {
  const result = groupMenuItems(
    [null, false, undefined],
    [item("play-next", { separatorBefore: true }), item("queue")],
    [],
    [item("add-to-playlist"), null, item("share")],
    [item("manage"), item("delete", { danger: true })],
  );

  assert.deepEqual(
    result.map((entry) => ({ id: entry.id, sep: Boolean(entry.separatorBefore) })),
    [
      { id: "play-next", sep: false },
      { id: "queue", sep: false },
      { id: "add-to-playlist", sep: true },
      { id: "share", sep: false },
      { id: "manage", sep: true },
      { id: "delete", sep: false },
    ],
  );
});
