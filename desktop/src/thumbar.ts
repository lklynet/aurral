import { nativeImage, nativeTheme, type BrowserWindow } from "electron";
import type { MediaCommand, NowPlaying } from "../../lib/desktop.ts";

const icon = (file: string) => {
  const white = nativeImage.createFromPath(file);
  if (nativeTheme.shouldUseDarkColorsForSystemIntegratedUI) return white;
  const pixels = white.toBitmap();
  for (let index = 0; index < pixels.length; index += 4) pixels.fill(0, index, index + 3);
  return nativeImage.createFromBitmap(pixels, white.getSize());
};

export function updateThumbar(
  window: BrowserWindow | null,
  track: NowPlaying,
  assetPath: (name: string) => string,
  send: (command: MediaCommand) => void,
) {
  if (process.platform !== "win32" || !window || window.isDestroyed()) return;
  // Buttons set while the window is hidden never appear, even after they are set again.
  if (!window.isVisible()) return;
  const button = (name: string, tooltip: string, command: MediaCommand) => ({
    icon: icon(assetPath(`thumbar-${name}.png`)),
    tooltip,
    click: () => send(command),
  });
  window.setThumbarButtons(
    track
      ? [
          button("previous", "Previous", "previous"),
          track.playing ? button("pause", "Pause", "toggle") : button("play", "Play", "toggle"),
          button("next", "Next", "next"),
        ]
      : [],
  );
}
