export const deezerPreviewSearchPath = (
  artist: string,
  track: string,
  durationMs?: number | null,
) =>
  `/api/deezer/preview?${new URLSearchParams({
    artist,
    track,
    ...(durationMs && durationMs > 0 && { durationMs: String(Math.round(durationMs)) }),
  })}`;
