import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { scrolledVolume } from "../../frontend/src/utils/volume.ts";

test("a wheel notch moves the volume by 5%, and a trackpad moves it gradually", () => {
  const after = (volume: number, deltaY: number, deltaMode = 0) =>
    Math.round(scrolledVolume(volume, { deltaY, deltaMode }) * 1000) / 10;
  assert.equal(after(0.5, -100), 55);
  assert.equal(after(0.5, 100), 45);
  assert.equal(after(0.5, -120), 55);
  assert.equal(after(0.5, -3, 1), 55);
  assert.equal(after(0.5, -4), 50.2);
  assert.equal(after(0.98, -100), 100);
  assert.equal(after(0.02, 100), 0);
});
