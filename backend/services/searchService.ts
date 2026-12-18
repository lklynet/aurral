import { getTagArtists } from "./musicDataSource/index.ts";
import { buildImageProxyUrl } from "./imageProxyService.ts";
import { selectBestArtistImage } from "./imageRanking.ts";
import { withCoverUrls } from "./releaseGroupCoverService.ts";
import { getLibraryArtistMbids } from "./libraryQueryService.ts";
import { getLibraryReadModelForAlbumReferences } from "./libraryReadModel.ts";
import {
  searchAlbums as providerSearchAlbums,
  searchArtists as providerSearchArtists,
  searchLabels as providerSearchLabels,
} from "./providers/metadataProvider.ts";
import {
  PRIMARY_RELEASE_TYPES as PRIMARY_RELEASE_TYPE_LIST,
  SECONDARY_RELEASE_TYPES as SECONDARY_RELEASE_TYPE_LIST,
} from "./apiClients/musicbrainz.ts";

export function parsePositiveInt(value: unknown, fallback: number) {
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

type TagArtist = Awaited<ReturnType<typeof getTagArtists>>["artists"][number];
type ProviderArtist = Awaited<ReturnType<typeof providerSearchArtists>>["items"][number];
type ProviderAlbum = Awaited<ReturnType<typeof providerSearchAlbums>>["items"][number];

const ALL_RELEASE_TYPES = new Set([...PRIMARY_RELEASE_TYPE_LIST, ...SECONDARY_RELEASE_TYPE_LIST]);

export function normalizeAlbumReleaseTypesFilter(releaseTypes: unknown) {
  const values: unknown[] = Array.isArray(releaseTypes)
    ? releaseTypes
    : String(releaseTypes || "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);
  return [
    ...new Set(
      values.filter(
        (value): value is string => typeof value === "string" && ALL_RELEASE_TYPES.has(value),
      ),
    ),
  ];
}

function normalizeAlbumSearchSort(value: unknown) {
  const normalized = String(value || "").trim();
  return ["relevance", "dateDesc", "artistAsc", "titleAsc"].includes(normalized)
    ? normalized
    : "relevance";
}

function normalizeArtistItem(item: ProviderArtist) {
  const image = selectBestArtistImage(item.images);
  return {
    type: "artist",
    id: item.id,
    name: item.name,
    sortName: item.sortName || item.name,
    image: image?.url || null,
    imageUrl: image?.url || null,
    artistType: item.type || null,
    country: null,
    area: null,
    begin: null,
    end: null,
    disambiguation: item.disambiguation || null,
    tags: Array.isArray(item.genres) ? item.genres : [],
    genres: Array.isArray(item.genres) ? item.genres : [],
    inLibrary: false,
    score: 0,
  };
}

function normalizeAlbumItem(item: ProviderAlbum) {
  return {
    type: "album",
    id: item.id,
    title: item.title || "Untitled Release",
    artistName: item.artistName || "Unknown Artist",
    artistMbid: item.artistId || null,
    releaseDate: item.releaseDate || null,
    primaryType: item.type || null,
    secondaryTypes: Array.isArray(item.secondaryTypes) ? item.secondaryTypes : [],
    coverUrl: item.coverUrl || null,
    inLibrary: false,
    status: "missing",
    score: item.score || 0,
  };
}

function countAlbumAvailability(
  tracks: ReturnType<typeof getLibraryReadModelForAlbumReferences>["tracks"],
) {
  const trackCounts = new Map<string, { total: number; available: number }>();
  for (const track of tracks) {
    const key = String(track.albumId);
    const current = trackCounts.get(key) ?? { total: 0, available: 0 };
    current.total += 1;
    if (track.available) current.available += 1;
    trackCounts.set(key, current);
  }
  return trackCounts;
}

export function albumStatusesByReference(references: string[]) {
  const statuses = new Map<string, "available" | "partial">();
  if (!references.length) return statuses;
  const { albums, tracks } = getLibraryReadModelForAlbumReferences({
    source: "all",
    availableOnly: false,
    references,
  });
  const trackCounts = countAlbumAvailability(tracks);
  for (const album of albums) {
    const counts = trackCounts.get(String(album.id)) ?? { total: 0, available: 0 };
    const status: "available" | "partial" =
      album.trackListComplete === false || counts.total > counts.available || counts.available === 0
        ? "partial"
        : "available";
    for (const ref of [album.mbid, album.releaseGroupMbid, album.identityKey]) {
      const value = String(ref || "").trim();
      if (value && !statuses.has(value)) statuses.set(value, status);
    }
  }
  return statuses;
}

export async function searchArtists(query: unknown, limit: unknown = 24, offset: unknown = 0) {
  const limitInt = parsePositiveInt(limit, 24);
  const offsetInt = Math.max(0, Number.parseInt(String(offset), 10) || 0);
  const result = await providerSearchArtists(String(query || "").trim(), {
    limit: limitInt,
    offset: offsetInt,
  });
  const ownedArtists = getLibraryArtistMbids({
    source: "all",
    availableOnly: false,
    mbids: result.items.map((item) => item.id),
  });
  return {
    scope: "artist" as const,
    query,
    count: result.count,
    offset: result.offset,
    items: result.items.map((item) => ({
      ...normalizeArtistItem(item),
      inLibrary: ownedArtists.has(item.id),
    })),
  };
}

export async function searchAlbums(
  query: unknown,
  limit: unknown = 24,
  offset: unknown = 0,
  releaseTypes: unknown = [],
  sort: unknown = "relevance",
  options: { includeMusicbrainz?: boolean; signal?: AbortSignal } = {},
) {
  const limitInt = parsePositiveInt(limit, 24);
  const offsetInt = Math.max(0, Number.parseInt(String(offset), 10) || 0);
  const normalizedSort = normalizeAlbumSearchSort(sort);
  const selectedReleaseTypes = normalizeAlbumReleaseTypesFilter(releaseTypes);
  const result = await providerSearchAlbums(String(query || "").trim(), {
    limit: limitInt,
    offset: offsetInt,
    releaseTypes: selectedReleaseTypes,
    sort: normalizedSort,
    includeMusicbrainz: options.includeMusicbrainz,
    signal: options.signal,
  });
  const statuses = albumStatusesByReference(
    result.items.map((item) => item.id).filter((id): id is string => Boolean(id)),
  );
  return {
    scope: "album" as const,
    query,
    sort: normalizedSort,
    count: result.count,
    offset: result.offset,
    hasMore: result.offset + result.items.length < result.count,
    items: withCoverUrls(
      result.items.map((item) => {
        const status = item.id ? statuses.get(item.id) : undefined;
        return {
          ...normalizeAlbumItem(item),
          inLibrary: status !== undefined,
          status: status ?? "missing",
        };
      }),
    ),
  };
}

function toTagArtistItem(artist: TagArtist, tag: string) {
  const image = buildImageProxyUrl(artist.image);
  return {
    type: "artist",
    id: artist.mbid || null,
    name: artist.name || "Unknown Artist",
    sortName: artist.name || "Unknown Artist",
    image,
    imageUrl: image,
    artistType: null,
    country: null,
    area: null,
    begin: null,
    end: null,
    disambiguation: null,
    tags: [tag],
    genres: [tag],
    inLibrary: false,
    score: 0,
  };
}

export async function searchTags(query: unknown, limit: unknown = 24, offset: unknown = 0) {
  const tag = String(query || "")
    .trim()
    .replace(/^#/, "");
  const limitInt = parsePositiveInt(limit, 24);
  const offsetInt = Math.max(0, Number.parseInt(String(offset), 10) || 0);

  if (!tag) {
    return {
      scope: "tag" as const,
      query: "",
      count: 0,
      offset: offsetInt,
      items: [],
    };
  }

  const { artists, hasMore } = await getTagArtists(tag, { limit: limitInt, offset: offsetInt });
  const ownedArtists = getLibraryArtistMbids({
    source: "all",
    availableOnly: false,
    mbids: artists.map((artist) => artist.mbid).filter(Boolean),
  });
  const items = artists.map((artist) => ({
    ...toTagArtistItem(artist, tag),
    inLibrary: Boolean(artist.mbid && ownedArtists.has(artist.mbid)),
  }));
  return {
    scope: "tag" as const,
    query: tag,
    count: offsetInt + items.length + (hasMore ? 1 : 0),
    offset: offsetInt,
    hasMore,
    items,
  };
}

export async function searchLabels(query: unknown, limit: unknown = 24, offset: unknown = 0) {
  const limitInt = parsePositiveInt(limit, 24);
  const offsetInt = Math.max(0, Number.parseInt(String(offset), 10) || 0);
  const result = await providerSearchLabels(String(query || "").trim(), {
    limit: limitInt,
    offset: offsetInt,
  });
  return {
    scope: "label" as const,
    query,
    count: result.count,
    offset: result.offset,
    hasMore: result.offset + result.items.length < result.count,
    items: result.items.map((item) => ({
      type: "label" as const,
      id: item.id,
      name: item.name,
      labelType: item.type,
      country: item.country,
      disambiguation: item.disambiguation || null,
      releaseCount: item.releaseCount,
      listeners: item.listeners,
    })),
  };
}
