export function trackTasteKey(artist?: string | null, title?: string | null) {
  if (!artist || !title) return undefined;
  return "track:" + JSON.stringify([artist.trim().toLowerCase(), title.trim().toLowerCase()]);
}

export function playlistTasteKey(source: { type: string; id: number | string } | null | undefined) {
  if (
    !source ||
    !(source.type === "playlist" || source.type === "flow" || source.type.endsWith("-playlist"))
  )
    return undefined;
  return source.type + ":" + source.id;
}
