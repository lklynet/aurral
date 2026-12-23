const positiveInt = (value?: number | null) =>
  value && value > 0 ? String(Math.round(value)) : "";

const trimmed = (value?: string | null) => value?.trim() ?? "";

function previewParams(
  artist: string,
  track: string,
  durationMs?: number | null,
  album?: string | null,
) {
  const params = new URLSearchParams({ artist, track });
  const duration = positiveInt(durationMs);
  if (duration) params.set("durationMs", duration);
  const title = trimmed(album);
  if (title) params.set("album", title);
  return params;
}

export const CATALOG_PREVIEW_PREFIX = "/catalog/preview?";

export function catalogPreviewPath(
  artist?: string | null,
  track?: string | null,
  durationMs?: number | null,
  album?: string | null,
) {
  return artist && track
    ? `${CATALOG_PREVIEW_PREFIX}${previewParams(artist, track, durationMs, album)}`
    : null;
}

export const deezerPreviewSearchPath = (
  artist: string,
  track: string,
  durationMs?: number | null,
  album?: {
    title?: string | null;
    artist?: string | null;
    position?: number | null;
    disc?: number | null;
  },
) => {
  const params = previewParams(artist, track, durationMs, album?.title);
  if (!params.has("album")) return `/api/deezer/preview?${params}`;
  const albumArtist = trimmed(album?.artist);
  const optional: [string, string][] = [
    ["albumArtist", albumArtist !== artist.trim() ? albumArtist : ""],
    ["position", positiveInt(album?.position)],
    ["disc", positiveInt(album?.disc)],
  ];
  for (const [key, value] of optional) {
    if (value) params.set(key, value);
  }
  return `/api/deezer/preview?${params}`;
};
