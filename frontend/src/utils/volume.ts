const NOTCH_STEP = 0.05;
const NOTCH_PIXELS = 100;
const LINE_PIXELS = 33;

export function scrolledVolume(
  volume: number,
  { deltaY, deltaMode }: Pick<WheelEvent, "deltaY" | "deltaMode">,
) {
  const notches = (deltaMode === 0 ? deltaY : deltaY * LINE_PIXELS) / NOTCH_PIXELS;
  const step = Math.min(Math.max(notches, -1), 1) * NOTCH_STEP;
  return Math.min(Math.max(volume - step, 0), 1);
}
