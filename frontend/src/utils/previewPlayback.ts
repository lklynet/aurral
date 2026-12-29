import { GUEST } from "./server.ts";
import { UUID_REGEX } from "../../../lib/uuid.ts";
import {
  CATALOG_PREVIEW_PREFIX,
  catalogPreviewPath,
  deezerPreviewSearchPath,
} from "../../../lib/deezerPreview.ts";
import {
  apiPathOf,
  buildAuthenticatedApiUrl,
  resolveAuthenticatedApiAssetUrl,
} from "./api/core.ts";
import type { QueueTrack } from "./audioQueue.ts";

export function clipUrl(
  url?: string | null,
  artist?: string | null,
  title?: string | null,
  durationMs?: number | null,
  album?: string | null,
) {
  if (GUEST)
    return url?.startsWith(CATALOG_PREVIEW_PREFIX)
      ? url
      : (catalogPreviewPath(artist, title, durationMs, album) ?? "");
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
  // Only plugins link outside Aurral, and their recording may not be the catalog's.
  if (URL.canParse(src) && !apiPathOf(src)) return true;
  return DIRECT_PREVIEW_SEGMENTS.some((segment) => src.includes(segment));
}

export function fullPreviewUrl(track: QueueTrack, prepare?: "resolve" | "buffer") {
  if (
    GUEST ||
    !track.isPreview ||
    !track.artist ||
    !track.title ||
    isDirectPreviewSource(track.src)
  )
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

export function previewClips(track: QueueTrack, src: string, supportsFallback: boolean) {
  if (!track.isPreview || isDirectPreviewSource(src)) return { src };
  if (GUEST) {
    return {
      src,
      findClip: () => import("./guestClip.ts").then(({ findGuestClip }) => findGuestClip(src)),
    };
  }
  if (!supportsFallback || !track.artist || !track.title) return { src };
  const primary = src.includes("/deezer/preview?")
    ? src
    : resolveAuthenticatedApiAssetUrl(
        deezerPreviewSearchPath(track.artist, track.title, track.durationMs, {
          title: track.album,
        }),
      );
  const fallbackClipSrc = /\/deezer\/preview\/\d+\.mp3(?:\?|$)/.test(src)
    ? src
    : primary + "&provider=deezer";
  return { src: primary, fallbackClipSrc };
}
