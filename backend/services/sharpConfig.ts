const SHARP_CONCURRENCY = Math.max(
  1,
  Math.min(4, Math.floor(Number(process.env.AURRAL_SHARP_CONCURRENCY) || 2)),
);

import type Sharp from "sharp";

let sharpReady: Promise<typeof Sharp> | undefined;

export default function getSharp() {
  if (process.platform === "darwin" && !process.env.PANGOCAIRO_BACKEND) {
    // CoreText ignores sharp's fontfile option on macOS; fontconfig loads bundled fonts.
    process.env.PANGOCAIRO_BACKEND = "fontconfig";
  }
  return (sharpReady ||= import("sharp").then(({ default: sharp }) => {
    sharp.concurrency(SHARP_CONCURRENCY);
    sharp.cache(false);
    return sharp;
  }));
}
