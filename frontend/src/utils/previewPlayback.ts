import { UUID_REGEX } from "../../../lib/uuid.ts";
import { deezerPreviewSearchPath } from "../../../lib/deezerPreview.ts";
import { buildAuthenticatedApiUrl, resolveAuthenticatedApiAssetUrl } from "./api/core.ts";
import type { QueueTrack } from "./audioQueue.ts";

export function clipUrl(
  url?: string | null,
  artist?: string | null,
  title?: string | null,
  durationMs?: number | null,
) {
  return resolveAuthenticatedApiAssetUrl(
    url || (artist && title ? deezerPreviewSearchPath(artist, title, durationMs) : null),
  );
}

const DIRECT_PREVIEW_SEGMENTS = [
  "/playlists/staging-stream/",
  "/manual-search/preview",
  "/library-files/",
];

function isDirectPreviewSource(src: string | null | undefined) {
  if (!src) return false;
  if (src.startsWith("blob:")) return true;
  return DIRECT_PREVIEW_SEGMENTS.some((segment) => src.includes(segment));
}

export function fullPreviewUrl(track: QueueTrack, prepare?: "resolve" | "buffer") {
  if (!track.isPreview || !track.artist || !track.title || isDirectPreviewSource(track.src))
    return undefined;
  return buildAuthenticatedApiUrl("/previews", {
    artistName: track.artist,
    trackName: track.title,
    albumName: track.album,
    trackMbid: track.trackMbid && UUID_REGEX.test(track.trackMbid) ? track.trackMbid : undefined,
    durationMs: track.durationMs || undefined,
    prepare,
  });
}

export function preparePreview(track: QueueTrack, mode: "resolve" | "buffer", signal: AbortSignal) {
  const url = fullPreviewUrl(track, mode);
  if (url) void fetch(url, { signal, credentials: "same-origin" }).catch(() => undefined);
}
