import { asAppError } from "../../../lib/errors.ts";
import { SourceBusyError } from "../download/downloadSource.ts";

const YOUTUBE_BREAK_MS = 15 * 60 * 1000;
let limitedUntil = 0;

export function youtubeLimited() {
  return Date.now() < limitedUntil;
}

export function assertYoutubeReady() {
  if (youtubeLimited()) {
    throw new SourceBusyError("YouTube is limiting downloads right now", limitedUntil);
  }
}

export function pauseYoutube() {
  limitedUntil = Date.now() + YOUTUBE_BREAK_MS;
}

export function handleYoutubeRateLimit(error: unknown) {
  if (error instanceof SourceBusyError) throw error;
  if (/rate-limited by YouTube|HTTP Error 429/u.test(asAppError(error)?.message || "")) {
    pauseYoutube();
    assertYoutubeReady();
  }
}
