export function playedSongKey(value: unknown) {
  if (typeof value !== "string") return null;
  const encoded = /^(?:song:|album-song:\d+:)(.+)$/.exec(value)?.[1];
  if (!encoded) return null;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}
