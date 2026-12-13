import type { NativeImportProvider } from "./importProviders.ts";

export const BROWSE_PROVIDERS = ["deezer", "mix", "discovery", "community"] as const;

export type BrowseProvider = (typeof BROWSE_PROVIDERS)[number];
export type ShelfScope = "featured" | "all";

export const BROWSE_IMPORT_PROVIDERS = {
  deezer: "deezer-playlist",
  mix: "aurral-mix",
  discovery: "aurral-discovery",
  community: "aurral-community",
} as const satisfies Record<BrowseProvider, NativeImportProvider>;

export const isBrowseProvider = (value: unknown): value is BrowseProvider =>
  BROWSE_PROVIDERS.some((provider) => provider === value);

export const playlistSourceLabel = {
  mix: "Library",
  discovery: "Discover",
  community: "Discover",
  deezer: "Deezer",
} satisfies Record<BrowseProvider, string>;

export const decadeLabel = (decade: number) =>
  `${decade >= 2000 ? decade : String(decade).slice(2)}s`;

export const listeningPeriods = [
  { hour: 5, key: "morning" },
  { hour: 12, key: "afternoon" },
  { hour: 17, key: "evening" },
  { hour: 22, key: "night" },
] as const;

export const BLEND_MIX_PREFIX = "blend-";
export const TIME_MIX_PREFIX = "time-";
export const ERA_MIX_PREFIX = "era-";
export const LISTENS_MIX_PREFIX = "listens-";
export const FRIEND_BLEND_MIX_PREFIX = "friend-blend-";

export function withCommunityPicks<T, U extends { id: string }>(
  editorial: T[],
  community: U[],
  recommended: string[],
) {
  const playlists: (T | U)[] = [...editorial];
  const byId = new Map(community.map((playlist) => [playlist.id, playlist]));
  for (const [index, id] of recommended.entries()) {
    const pick = byId.get(id);
    if (pick) playlists.splice(2 + index * 4, 0, pick);
  }
  return playlists;
}
