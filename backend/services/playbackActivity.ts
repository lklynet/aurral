import { EventEmitter } from "node:events";

export const playbackActivity = new EventEmitter<{ change: [active: boolean] }>();
let quiet = new AbortController();
let streams = 0;
let release: NodeJS.Timeout | undefined;

export function playbackSignal() {
  return quiet.signal;
}

export function setPlaybackActive(active: boolean) {
  if (active === quiet.signal.aborted) return;
  if (active) quiet.abort();
  else quiet = new AbortController();
  playbackActivity.emit("change", active);
}

export async function duringPlayback<T>(send: () => Promise<T>) {
  clearTimeout(release);
  streams++;
  setPlaybackActive(true);
  try {
    return await send();
  } finally {
    if (--streams === 0) {
      release = setTimeout(() => setPlaybackActive(false), 15_000);
      release.unref();
    }
  }
}
