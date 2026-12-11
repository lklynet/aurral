export const PHONE_LANDSCAPE_MEDIA_QUERY =
  "(orientation: landscape) and (max-height: 500px) and (pointer: coarse)";

export function shouldClosePlayerSheet(desktopViewport: boolean, phoneLandscape: boolean) {
  return desktopViewport && !phoneLandscape;
}
