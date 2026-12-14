import { EventEmitter } from "node:events";
import type { Readable, Writable } from "node:stream";

export const playbackActivity = new EventEmitter<{ change: [active: boolean] }>();
let quiet = new AbortController();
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

function audioTransferred() {
  if (release) {
    release.refresh();
    return;
  }
  setPlaybackActive(true);
  release = setTimeout(() => {
    release = undefined;
    setPlaybackActive(false);
  }, 15_000);
  release.unref();
}

export function trackAudioTransfer(response: Writable) {
  response.once("pipe", (source: Readable) => {
    source.on("data", audioTransferred);
    response.once("unpipe", () => source.off("data", audioTransferred));
  });
}
