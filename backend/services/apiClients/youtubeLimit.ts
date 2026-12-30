import { asAppError } from "../../../lib/errors.ts";
import { SourceBusyError } from "../download/downloadSource.ts";

const YOUTUBE_BREAK_MS = 15 * 60 * 1000;
// A worker process that starts during a limit learns about it from the main server.
let limitedUntil = Number(process.env.AURRAL_YOUTUBE_LIMITED_UNTIL) || 0;
let tellOtherProcesses: () => void = () => {};

// YouTube limits the whole server, so a limit one process meets stops the others too.
export function onYoutubePaused(listener: () => void) {
  tellOtherProcesses = listener;
}

export const youtubeLimitedUntil = () => limitedUntil;

export function youtubeLimited() {
  return Date.now() < limitedUntil;
}

export function assertYoutubeReady() {
  if (youtubeLimited()) {
    throw new SourceBusyError("YouTube is limiting downloads right now", limitedUntil);
  }
}

export function pauseYoutubeHere() {
  limitedUntil = Date.now() + YOUTUBE_BREAK_MS;
}

export function pauseYoutube() {
  pauseYoutubeHere();
  tellOtherProcesses();
}

export function handleYoutubeRateLimit(error: unknown) {
  if (error instanceof SourceBusyError) throw error;
  if (/rate-limited by YouTube|HTTP Error 429/u.test(asAppError(error)?.message || "")) {
    pauseYoutube();
    assertYoutubeReady();
  }
}
