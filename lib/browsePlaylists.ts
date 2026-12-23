import { isProfileMixId, playlistSource, type NativeImportProvider } from "./importProviders.ts";

export const BROWSE_PROVIDERS = [
  "deezer",
  "mix",
  "discovery",
  "community",
  "listenbrainz",
] as const;

export type BrowseProvider = (typeof BROWSE_PROVIDERS)[number];
export const browseCoverPath = (provider: BrowseProvider, id: string) =>
  `/api/discover/playlists/${provider}/${encodeURIComponent(id)}/cover`;
export type ShelfScope = "featured" | "all";

export const PLAYLIST_UPDATE_CADENCES = ["daily", "weekly", "monthly"] as const;
export type PlaylistUpdateCadence = (typeof PLAYLIST_UPDATE_CADENCES)[number];

export const BROWSE_IMPORT_PROVIDERS = {
  deezer: "deezer-playlist",
  mix: "aurral-mix",
  discovery: "aurral-discovery",
  community: "aurral-community",
  listenbrainz: "listenbrainz-createdfor",
} as const satisfies Record<BrowseProvider, NativeImportProvider>;

export function playlistSourceIdentity({
  id,
  provider,
}: {
  id: string;
  provider?: BrowseProvider;
}) {
  return { type: provider ? provider + "-playlist" : "playlist", id };
}

export function browsePlaylistSource(
  source?: {
    provider: string;
    externalId?: string | null;
    syncEnabled?: boolean;
  } | null,
) {
  if (!source?.syncEnabled || !source.externalId) return null;
  const normalized = playlistSource(source.provider, source.externalId);
  if (normalized.provider === "listenbrainz-createdfor" && !isProfileMixId(normalized.externalId))
    return null;
  const provider = BROWSE_PROVIDERS.find(
    (key) => BROWSE_IMPORT_PROVIDERS[key] === normalized.provider,
  );
  return provider ? { provider, id: normalized.externalId } : null;
}

export const isBrowseProvider = (value: unknown): value is BrowseProvider =>
  BROWSE_PROVIDERS.some((provider) => provider === value);

export const playlistSourceLabel = {
  mix: "Library",
  discovery: "Discover",
  community: "Discover",
  listenbrainz: "ListenBrainz",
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

export function playlistHighlights<T extends { id: string }>(
  sections: { playlists: T[] }[],
  recommendations: T[],
) {
  const featured = [0, 1].flatMap((i) =>
    sections.flatMap(({ playlists }) => playlists.slice(i, i + 1)),
  );
  const listed = new Set(sections.flatMap(({ playlists }) => playlists.map((p) => p.id)));
  return [...featured, ...recommendations.filter((p) => !listed.has(p.id))].slice(0, 12);
}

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

export function listeningClock(now: number, timeZone: string) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "long",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    hourCycle: "h23",
  });
  const local = (time: number) => {
    const parts = formatter.formatToParts(time);
    const field = (kind: Intl.DateTimeFormatPartTypes) =>
      parts.find((part) => part.type === kind)?.value;
    const hour = Number(field("hour"));
    const period = listeningPeriods.findLast((start) => hour >= start.hour)?.key ?? "night";
    return {
      day: `${field("year")}-${field("month")}-${field("day")}`,
      weekday: field("weekday"),
      period,
    };
  };
  return { ...local(now), timeZone, local };
}
