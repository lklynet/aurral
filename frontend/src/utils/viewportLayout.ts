export const PHONE_LANDSCAPE_MEDIA_QUERY =
  "(orientation: landscape) and (max-height: 500px) and (pointer: coarse)";

export const COMPACT_PHONE_LANDSCAPE_MEDIA_QUERY =
  "(orientation: landscape) and (min-height: 360px) and (max-height: 500px) and (pointer: coarse)";

export function isDesktopPlayerLayout(desktopViewport: boolean, phoneLandscape: boolean) {
  return desktopViewport && !phoneLandscape;
}

export function shouldClosePlayerSheet(desktopViewport: boolean, phoneLandscape: boolean) {
  return isDesktopPlayerLayout(desktopViewport, phoneLandscape);
}
