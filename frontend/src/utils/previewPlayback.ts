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

const FULL_SONG_SEGMENT = "/previews?";
const DIRECT_PREVIEW_SEGMENTS = [
  FULL_SONG_SEGMENT,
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

/** A new song in a radio station, which plays from start to finish or not at all. */
export const isFullSong = (track: Pick<QueueTrack, "isPreview" | "src">) =>
  Boolean(track.isPreview && track.src?.includes(FULL_SONG_SEGMENT));

export function fullPreviewUrl(track: QueueTrack, prepare?: "resolve" | "buffer") {
  if (prepare && isFullSong(track)) return `${track.src}&prepare=${prepare}`;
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

/** False when the server says it can't play the whole song. */
export async function preparePreview(
  track: QueueTrack,
  mode: "resolve" | "buffer",
  signal: AbortSignal,
) {
  const url = fullPreviewUrl(track, mode);
  const response = url && (await fetch(url, { signal }).catch(() => null));
  return !response || response.status !== 404;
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
