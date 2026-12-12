export const FAVORITE_FILTERS = ["all", "tracks", "albums", "artists", "playlists"] as const;

export function favoriteFilter(params: URLSearchParams) {
  const type = params.get("type");
  return FAVORITE_FILTERS.find((filter) => filter === type) ?? "all";
}
