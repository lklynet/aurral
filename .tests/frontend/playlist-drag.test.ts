import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  PLAYLIST_DRAG_TYPE,
  playlistDragProps,
  playlistDropFor,
} from "../../frontend/src/utils/playlistDrag.ts";

const start = { dataTransfer: { effectAllowed: "", setData: () => {} } };

test("a dropped item adds to the playlist it lands on, until the drag ends", () => {
  const added: string[] = [];
  const drag = playlistDragProps(true, {
    items: [
      {
        id: "add-to-playlist",
        label: "Add to playlist",
        addToPlaylist: ({ playlistId }) => added.push(playlistId),
        excludedPlaylistIds: ["already-in"],
      },
    ],
  });

  drag.onDragStart?.(start);
  playlistDropFor([PLAYLIST_DRAG_TYPE], "road-trip")?.();

  assert.deepEqual(added, ["road-trip"]);
  assert.equal(playlistDropFor(["text/uri-list"], "road-trip"), null);
  assert.equal(playlistDropFor([PLAYLIST_DRAG_TYPE], "already-in"), null);

  drag.onDragEnd?.();
  assert.equal(playlistDropFor([PLAYLIST_DRAG_TYPE], "road-trip"), null);
});

test("nothing is draggable without an add to playlist action or on touch", () => {
  const add = { id: "add-to-playlist", label: "Add to playlist", addToPlaylist: () => {} };

  assert.deepEqual(playlistDragProps(true, { items: [{ id: "open", label: "Open" }] }), {});
  assert.deepEqual(playlistDragProps(false, { items: [add] }), {});
});
