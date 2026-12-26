import { expect, test } from "vite-plus/test";
import { windowTitle } from "../../desktop/src/windowTitle.ts";

test("the window title names the track, says when it is paused, and is Aurral otherwise", () => {
  const track = { title: "Forever", artist: "Stratovarius", playing: true };
  expect(windowTitle(track)).toBe("Forever · Stratovarius · Aurral");
  expect(windowTitle({ ...track, playing: false })).toBe(
    "(Paused) Forever · Stratovarius · Aurral",
  );
  expect(windowTitle({ ...track, artist: "" })).toBe("Forever · Aurral");
  expect(windowTitle(null)).toBe("Aurral");
});
