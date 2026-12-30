const IMAGE_TYPES: Partial<Record<string, string>> = {
  avif: "image/avif",
  gif: "image/gif",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  svg: "image/svg+xml",
  webp: "image/webp",
};

export const MEDIA_SESSION_SEEK_SECONDS = 10;

const MEDIA_KEY_ACTIONS = new Map(
  Object.entries({
    MediaPlayPause: "playpause",
    MediaPlay: "play",
    MediaPause: "pause",
    MediaTrackNext: "nexttrack",
    MediaTrackPrevious: "previoustrack",
  } as const),
);

export function mediaKeyAction(key: string) {
  return MEDIA_KEY_ACTIONS.get(key) ?? null;
}

export function mediaSessionArtwork(src: string | null | undefined, baseUrl: string) {
  if (!src) return [];
  let url;
  try {
    url = new URL(src, baseUrl);
  } catch {
    return [];
  }
  const path = url.pathname.toLowerCase();
  const extension = path.match(/\.([a-z0-9]+)$/)?.[1];
  const type = extension && Object.hasOwn(IMAGE_TYPES, extension) ? IMAGE_TYPES[extension] : null;
  const dimensions = path.match(/(\d{2,4})x(\d{2,4})/);
  const coverArtSize = path.match(/\/front-(\d{2,4})$/)?.[1];
  let sizes: string | null = null;
  if (dimensions) sizes = `${dimensions[1]}x${dimensions[2]}`;
  else if (coverArtSize) sizes = `${coverArtSize}x${coverArtSize}`;
  return [{ src: url.href, ...(sizes && { sizes }), ...(type && { type }) }];
}

export function mediaSessionPosition(duration: number, position: number) {
  if (!Number.isFinite(duration) || duration <= 0) return null;
  const safePosition = Number.isFinite(position) ? position : 0;
  return {
    duration,
    position: Math.min(Math.max(safePosition, 0), duration),
    playbackRate: 1,
  };
}

// Safari sends Pause when a Mac sleeps and Play when it wakes, even to a paused
// player. A Pause that finds the player already paused marks the next Play as
// that wake, not someone pressing Play.
export function createSystemMediaControlGuard() {
  let pausedBySystem = false;

  return {
    allowPlay(isRunning: boolean) {
      if (isRunning || pausedBySystem) {
        pausedBySystem = false;
        return false;
      }
      return true;
    },
    allowPause(isRunning: boolean) {
      pausedBySystem = !isRunning;
      return isRunning;
    },
    reset() {
      pausedBySystem = false;
    },
  };
}
