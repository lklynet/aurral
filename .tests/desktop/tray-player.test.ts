import { expect, test } from "vite-plus/test";
import { trayBounds } from "../../desktop/src/trayBounds.ts";
import { traySongs } from "../../frontend/src/components/TrayPlayer.tsx";

test("the player stays under the menu bar icon, including on a display left of the primary", () => {
  const area = { x: -1440, y: 24, width: 1440, height: 876 };
  const anchor = { x: -812, y: 0, width: 24, height: 24 };
  expect(trayBounds(anchor, area, 380)).toEqual({ x: -980, y: 30, width: 360, height: 380 });
  expect(trayBounds({ ...anchor, x: -26 }, area, 380).x).toBe(-366);
  expect(trayBounds({ ...anchor, x: -1440 }, area, 380).x).toBe(-1434);
});

test("a bottom tray grows upwards and long queues fit in the work area", () => {
  const area = { x: 0, y: 0, width: 1280, height: 640 };
  const anchor = { x: 1210, y: 640, width: 32, height: 40 };
  expect(trayBounds(anchor, area, 300).y).toBe(334);
  expect(trayBounds(anchor, area, 700)).toEqual({ x: 914, y: 6, width: 360, height: 628 });
});

test("tray search keeps the first five playable Library matches and never substitutes previews", () => {
  const tracks = Array.from({ length: 6 }, (_, index) => ({
    id: String(index + 1),
    artistName: "Artist",
    title: "Song",
    libraryAlbumId: "7",
    streamPath: `/library/stream/7/${index + 1}`,
  }));
  const songs = traySongs([{ artistName: "Preview", title: "Clip" }, ...tracks]);
  expect(songs.map((song) => song.libraryTrackId)).toEqual(["1", "2", "3", "4", "5"]);
  expect(songs[0]).toMatchObject({
    album: "",
    artist: "Artist",
    title: "Song",
    libraryAlbumId: "7",
    isPreview: false,
    recordHistory: true,
    src: expect.stringContaining("/library/stream/7/1"),
  });
});
