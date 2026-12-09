const positiveInt = (value?: number | null) =>
  value && value > 0 ? String(Math.round(value)) : "";

const trimmed = (value?: string | null) => value?.trim() ?? "";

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
  const params = new URLSearchParams({ artist, track });
  const duration = positiveInt(durationMs);
  if (duration) params.set("durationMs", duration);
  const albumTitle = trimmed(album?.title);
  if (!albumTitle) return `/api/deezer/preview?${params}`;
  const albumArtist = trimmed(album?.artist);
  const optional: [string, string][] = [
    ["album", albumTitle],
    ["albumArtist", albumArtist !== artist.trim() ? albumArtist : ""],
    ["position", positiveInt(album?.position)],
    ["disc", positiveInt(album?.disc)],
  ];
  for (const [key, value] of optional) {
    if (value) params.set(key, value);
  }
  return `/api/deezer/preview?${params}`;
};
