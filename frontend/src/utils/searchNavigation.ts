import {
  albumSearchTexts,
  bestMatch,
  MATCH,
  matchQuality,
  parseSearchQuery,
  type SearchQuery,
} from "../../../lib/searchText.ts";
import { browsePlaylistPath, flowPath, playlistPath } from "../navigation/playlistPaths.ts";
import { albumPath } from "../../../lib/albumPath.ts";
import { playlistSourceLabel, isBrowseProvider } from "../../../lib/browsePlaylists.ts";
import {
  resolveAlbumPath,
  resolveArtistPath,
  resolveLibraryArtistPath,
} from "../navigation/resolveLinks.ts";
import { getArtistRecordId } from "./artistTaste.ts";
import type { toNormalizedAlbum } from "../../../backend/services/providers/metadataMappers.ts";

type AlbumRating = NonNullable<ReturnType<typeof toNormalizedAlbum>["rating"]>;

export type SearchItem = {
  type?: string | null;
  key?: string | number | null;
  id?: string | number | null;
  name?: string | null;
  title?: string | null;
  albumTitle?: string | null;
  artistName?: string | null;
  artistMbid?: string | null;
  libraryArtistId?: string | null;
  artistInLibrary?: boolean | null;
  albumMbid?: string | null;
  libraryTrackId?: string | null;
  libraryAlbumId?: string | null;
  libraryId?: string | null;
  trackMbid?: string | null;
  inLibrary?: boolean | null;
  source?: string | null;
  curator?: string | null;
  score?: number | null;
  recentPlays?: number;
  sortName?: string | null;
  hasMbid?: boolean | null;
  trackCount?: number | null;
  disambiguation?: string | null;
  releaseDate?: string | null;
  firstReleaseDate?: string | null;
  releaseYear?: number | string | null;
  primaryType?: string | null;
  releaseType?: string | null;
  albumType?: string | null;
  secondaryTypes?: string[] | null;
  coverUrl?: string | null;
  imageUrl?: string | null;
  image?: string | null;
  deezerAlbumId?: string | number | null;
  _deezerAlbumId?: string | number | null;
  rating?: AlbumRating | null;
  streamPath?: string | null;
  sourceFlowId?: string | null;
  trackMatch?: { title: string; count: number } | null;
  foreignArtistId?: string | null;
  mbid?: string | null;
  artistId?: string | null;
  durationMs?: number | null;
  status?: string | null;
  country?: string | null;
  labelType?: string | null;
  releaseCount?: number | null;
};

type SearchBuckets<Item extends SearchItem = SearchItem> = {
  query?: string;
  artists?: Item[] | null;
  albums?: Item[] | null;
  tracks?: Item[] | null;
  playlists?: Item[] | null;
};

type CatalogBuckets<Item extends SearchItem = SearchItem> = SearchBuckets<Item> & {
  top?: Item | null;
  labels?: Item[] | null;
};

export function getSearchResultLabel(item: SearchItem | null | undefined) {
  if (!item) return "";
  if (item.type === "artist" || item.type === "playlist" || item.type === "label") {
    return item.name || "";
  }
  if (item.type === "album" || item.type === "track") {
    const title = item.title || "";
    const artist = item.artistName || "";
    return artist ? `${title} — ${artist}` : title;
  }
  return "";
}

export function getSearchResultKey(item: SearchItem | null | undefined, index = 0) {
  if (!item) return `search-item-${index}`;
  return item.key || item.id || `${item.type}:${getSearchResultLabel(item).toLowerCase()}:${index}`;
}

type ArtistFocusState = {
  artistName?: string | null;
  inLibrary?: boolean;
};

function buildArtistFocusState(item: SearchItem | null | undefined): ArtistFocusState;
function buildArtistFocusState<Overrides extends object>(
  item: SearchItem | null | undefined,
  overrides: Overrides,
): ArtistFocusState & Overrides;
function buildArtistFocusState(
  item: SearchItem | null | undefined,
  overrides?: object,
): ArtistFocusState {
  const state: ArtistFocusState = { ...overrides };
  if (item?.artistName || item?.name) state.artistName = item.artistName || item.name;
  if (typeof item?.inLibrary === "boolean") state.inLibrary = item.inLibrary;
  return state;
}

export type ReleaseFocusState = {
  focusReleaseGroup: ReturnType<typeof buildReleaseFocusState>;
};

function resolveFocusReleaseDate(item: SearchItem) {
  if (item.releaseDate) return item.releaseDate;
  if (item.firstReleaseDate) return item.firstReleaseDate;
  return item.releaseYear ? String(item.releaseYear) : "";
}

const EMPTY_RELEASE_FOCUS = {
  title: "",
  firstReleaseDate: "",
  primaryType: "Album",
  secondaryTypes: [] as string[],
  coverUrl: "",
  deezerAlbumId: "",
  rating: null,
};

const resolveItemCoverUrl = (item: SearchItem) =>
  item.coverUrl || item.imageUrl || item.image || "";

function buildReleaseFocusState(
  item: SearchItem | null | undefined,
  releaseGroupMbid: string | number,
) {
  if (!item) return { id: releaseGroupMbid, ...EMPTY_RELEASE_FOCUS };
  const releaseTitle = item.type === "album" ? item.title : item.albumTitle;
  return {
    id: releaseGroupMbid,
    title: releaseTitle || "",
    firstReleaseDate: resolveFocusReleaseDate(item),
    primaryType: item.primaryType || item.releaseType || "Album",
    secondaryTypes: Array.isArray(item.secondaryTypes) ? item.secondaryTypes : [],
    coverUrl: resolveItemCoverUrl(item),
    deezerAlbumId: item._deezerAlbumId || item.deezerAlbumId || "",
    rating: item.rating || null,
  };
}

type ReleaseGroupInput = {
  id?: string | null;
  title?: string | null;
  "first-release-date"?: string | null;
  "primary-type"?: string | null;
  "secondary-types"?: string[] | null;
  _coverUrl?: string | null;
  coverUrl?: string | null;
  _deezerAlbumId?: string | number | null;
  rating?: AlbumRating | null;
};

type NavigationItemOptions = {
  artistMbid?: string | null;
  artistName?: string | null;
  coverUrl?: string;
};

const resolveReleaseGroupCover = (releaseGroup: ReleaseGroupInput, coverUrl: string | undefined) =>
  coverUrl || releaseGroup._coverUrl || releaseGroup.coverUrl || "";

function buildReleaseGroupNavigationItem(
  releaseGroup: ReleaseGroupInput | null | undefined,
  options: NavigationItemOptions = {},
) {
  const { artistMbid, artistName, coverUrl } = options;
  if (!releaseGroup?.id || !artistMbid) return null;
  const secondaryTypes = Array.isArray(releaseGroup["secondary-types"])
    ? releaseGroup["secondary-types"]
    : [];
  return {
    type: "album",
    id: releaseGroup.id,
    title: releaseGroup.title || "",
    artistMbid,
    artistName: artistName || "",
    releaseDate: releaseGroup["first-release-date"] || "",
    primaryType: releaseGroup["primary-type"] || "Album",
    secondaryTypes,
    coverUrl: resolveReleaseGroupCover(releaseGroup, coverUrl),
    deezerAlbumId: releaseGroup._deezerAlbumId || "",
    rating: releaseGroup.rating || null,
  };
}

export function getReleaseGroupLink(
  releaseGroup: ReleaseGroupInput | null | undefined,
  { artistMbid, artistName, coverUrl = "" }: NavigationItemOptions = {},
) {
  const target = getReleaseNavigationTarget(
    buildReleaseGroupNavigationItem(releaseGroup, { artistMbid, artistName, coverUrl }),
  );
  return target ? { to: target.pathname, state: target.state } : null;
}

export function getReleaseNavigationTarget(item: SearchItem | null | undefined) {
  if (!item?.artistMbid) return null;
  const releaseGroupMbid = item.type === "album" ? item.id : item.albumMbid;
  if (!releaseGroupMbid) return null;
  const state: ArtistFocusState & ReleaseFocusState & { artistMbid: string } =
    buildArtistFocusState(item, {
      artistMbid: item.artistMbid,
      focusReleaseGroup: buildReleaseFocusState(item, releaseGroupMbid),
    });
  const trackMbid = item.type === "track" ? item.trackMbid : null;
  return {
    pathname: albumPath(releaseGroupMbid, { track: trackMbid }),
    state,
  };
}

function getLibraryResultPath(item: SearchItem) {
  if (item.source !== "library") return null;
  if (item.type === "artist" && item.libraryId) {
    return `/library/artist/${encodeURIComponent(item.libraryId)}`;
  }
  if (item.type === "album" && item.libraryId) {
    return albumPath(item.id || item.libraryId);
  }
  if (item.type === "track" && item.libraryAlbumId) {
    return albumPath(item.albumMbid || item.libraryAlbumId);
  }
  return null;
}

export function getAlbumCardLink(item: SearchItem) {
  const target = getReleaseNavigationTarget(item);
  if (target) return { to: target.pathname, state: target.state };
  const libraryPath = getLibraryResultPath(item);
  if (libraryPath) return { to: libraryPath };
  if (item.artistMbid) {
    return { to: `/artist/${item.artistMbid}/albums`, state: { artistName: item.artistName } };
  }
  return null;
}

export function getArtistCardPath(item: SearchItem) {
  const libraryPath = item.hasMbid ? null : getLibraryResultPath(item);
  return libraryPath ?? `/artist/${getArtistRecordId(item)}`;
}

export function getTrackAlbumLink(item: SearchItem) {
  const libraryPath = getLibraryResultPath(item);
  if (libraryPath) return { to: libraryPath };
  const target = getReleaseNavigationTarget(item);
  if (target) return { to: target.pathname, state: target.state };
  const resolved = resolveAlbumPath({
    artistName: item.artistName,
    albumName: item.albumTitle,
    deezerAlbumId: item.deezerAlbumId,
    trackName: item.title,
  });
  return resolved ? { to: resolved } : null;
}

export function getTrackArtistLink(item: SearchItem) {
  if (item.libraryArtistId) {
    return {
      to: `/library/artist/${encodeURIComponent(item.libraryArtistId)}`,
      state: { artistName: item.artistName },
    };
  }
  if (item.artistMbid) {
    return { to: `/artist/${item.artistMbid}`, state: { artistName: item.artistName } };
  }
  const resolved =
    item.source === "library"
      ? resolveLibraryArtistPath({ name: item.artistName })
      : resolveArtistPath({ name: item.artistName });
  return resolved ? { to: resolved } : null;
}

function getTrackSearchResultLink(item: SearchItem, query: string) {
  if (item.source === "library" && item.streamPath && !item.albumMbid && !item.libraryAlbumId) {
    return { to: "/library" };
  }
  const album = getTrackAlbumLink(item);
  if (album) return album;
  if (item.artistMbid) {
    return { to: `/artist/${item.artistMbid}`, state: buildArtistFocusState(item) };
  }
  const fallback = [item.artistName, item.title].filter(Boolean).join(" ") || query;
  return { to: `/search?q=${encodeURIComponent(fallback)}&filter=tracks` };
}

function getPlaylistSearchResultLink(item: SearchItem) {
  if (!item.id) return null;
  if (isBrowseProvider(item.source)) {
    return {
      to: browsePlaylistPath(item.source, String(item.id)),
      state: {
        seed: { name: item.name, artworkUrl: item.coverUrl || null, trackCount: item.trackCount },
      },
    };
  }
  return { to: item.sourceFlowId ? flowPath(item.sourceFlowId) : playlistPath(item.id) };
}

function getArtistOrAlbumSearchLink(item: SearchItem, query: string) {
  if (item.type === "artist") {
    if (item.id || item.libraryId)
      return { to: getArtistCardPath(item), state: buildArtistFocusState(item) };
    return { to: `/search?q=${encodeURIComponent(item.name || query)}&filter=artists` };
  }
  const album = getAlbumCardLink(item);
  if (album) return album;
  return { to: `/search?q=${encodeURIComponent(item.title || query)}&filter=albums` };
}

export function getSearchResultLink(item: SearchItem | null | undefined, { query = "" } = {}) {
  if (!item) return null;

  if (item.type === "artist" || item.type === "album") {
    return getArtistOrAlbumSearchLink(item, query);
  }
  if (item.type === "track") return getTrackSearchResultLink(item, query);
  if (item.type === "playlist") return getPlaylistSearchResultLink(item);
  if (item.type === "label" && item.id) return { to: `/label/${item.id}` };
  return null;
}

function resolvePlaylistSourceLabel(source: string | null | undefined) {
  if (source === "library") return "Library";
  return isBrowseProvider(source) ? playlistSourceLabel[source] : null;
}

export function getPlaylistResultDetail(item: SearchItem) {
  if (item.trackMatch) {
    const more = item.trackMatch.count - 1;
    return more > 0
      ? `Has ${item.trackMatch.title} and ${more} more`
      : `Has ${item.trackMatch.title}`;
  }
  const tracks =
    item.trackCount != null ? `${item.trackCount} track${item.trackCount === 1 ? "" : "s"}` : null;
  return (
    [
      resolvePlaylistSourceLabel(item.source),
      item.source === "community" && item.curator ? item.curator : tracks,
    ]
      .filter(Boolean)
      .join(" · ") || null
  );
}

export function navigateFromSearchResult(
  navigate: (to: string, options?: { state: Record<string, unknown> }) => void,
  item: SearchItem | null | undefined,
  { query = "" } = {},
) {
  if (typeof navigate !== "function") return;
  const link = getSearchResultLink(item, { query });
  if (!link) return;
  if (link.state) {
    navigate(link.to, { state: link.state });
    return;
  }
  navigate(link.to);
}

export function getReleaseTypeLabel(item: SearchItem | null | undefined) {
  return item?.primaryType === "Single" || item?.primaryType === "EP" ? item.primaryType : "Album";
}

const matchText = (...parts: unknown[]) =>
  parts
    .map((part) =>
      String(part ?? "")
        .toLowerCase()
        .replace(/[([].*?[)\]]/g, "")
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim(),
    )
    .join("|");

function albumIdentity(item: SearchItem) {
  if (item.id) return `id:${item.id}`;
  if (item.libraryId) return `library:${item.libraryId}`;
  return `text:${matchText(item.artistName, item.title)}`;
}

function resultIdentities(item: SearchItem) {
  if (item.type === "track") {
    return [
      item.libraryTrackId || (item.source === "library" && item.id)
        ? `library:${item.libraryTrackId ?? item.id}`
        : null,
      item.trackMbid ? `mbid:${item.trackMbid}` : null,
      `text:${matchText(item.artistName, item.title, item.albumTitle)}`,
    ].filter((key) => key !== null);
  }
  if (item.type === "album") return [albumIdentity(item)];
  if (item.type === "artist") {
    return [item.id ? `id:${item.id}` : `text:${matchText(item.name)}`];
  }
  return [`key:${item.key ?? item.id}`];
}

function hasDistinctTrackMbids(left: SearchItem | undefined, right: SearchItem) {
  return Boolean(
    left &&
    left.type === "track" &&
    right.type === "track" &&
    left.trackMbid &&
    right.trackMbid &&
    left.trackMbid !== right.trackMbid,
  );
}

export function isSameSearchResult(left: SearchItem | null | undefined, right: SearchItem) {
  if (!left || left.type !== right.type) return false;
  if (hasDistinctTrackMbids(left, right)) return false;
  const keys = new Set(resultIdentities(left));
  return resultIdentities(right).some((key) => keys.has(key));
}

function mergeResults<Item extends SearchItem>(items: Item[]) {
  const merged: Item[] = [];
  const positions = new Map<string, number[]>();
  for (const item of items) {
    const keys = resultIdentities(item).map((key) => item.type + ":" + key);
    let position: number | undefined;
    for (const key of keys) {
      const match = positions
        .get(key)
        ?.find((index) => !hasDistinctTrackMbids(merged[index], item));
      if (match !== undefined) {
        position = match;
        break;
      }
    }
    if (position === undefined) {
      const nextIndex = merged.length;
      for (const key of keys) {
        const list = positions.get(key);
        if (list) list.push(nextIndex);
        else positions.set(key, [nextIndex]);
      }
      merged.push(item);
      continue;
    }
    for (const key of keys) {
      const list = positions.get(key);
      if (!list) positions.set(key, [position]);
      else if (!list.includes(position)) list.push(position);
    }
    merged[position] = { ...item, ...merged[position] };
  }
  return merged;
}

function relevance(query: SearchQuery, item: SearchItem) {
  if (item.type === "artist") return bestMatch(query, item.name, item.sortName);
  if (item.type === "album" || item.type === "track")
    return bestMatch(query, ...albumSearchTexts(item));
  return matchQuality(query, item.name);
}

function searchBucketItems<Item extends SearchItem>(
  bucket: CatalogBuckets<Item> | null | undefined,
  search: SearchQuery | null,
) {
  if (!bucket) return [];
  const items = [
    bucket.artists,
    bucket.tracks,
    bucket.albums,
    bucket.playlists,
    bucket.labels,
  ].flatMap((group) => group ?? []);
  if (bucket.top) items.push(bucket.top);
  if (!bucket.query) return items;
  if (!search) return [];
  const original = parseSearchQuery(bucket.query);
  if (original?.key === search.key) return items;
  if (!original || !search.key.startsWith(original.key)) return [];
  return items.filter((item) => relevance(search, item) >= MATCH.prefix);
}

export function buildSearchSections<Item extends SearchItem>({
  query = "",
  library,
  catalog,
  playlists = [],
}: {
  query?: string;
  library?: SearchBuckets<Item> | null;
  catalog?: CatalogBuckets<Item> | null;
  playlists?: Item[];
}) {
  const search = parseSearchQuery(query);
  const items = mergeResults([
    ...searchBucketItems(library, search),
    ...searchBucketItems(catalog, search),
    ...playlists,
  ]);
  const positions = new Map<string, number>();
  const ranked = items
    .map((item) => {
      const kind = item.type ?? "";
      const index = positions.get(kind) ?? 0;
      positions.set(kind, index + 1);
      return {
        item,
        match: search ? relevance(search, item) : 0,
        plays: item.recentPlays ?? 0,
        owned: Number(Boolean(item.inLibrary)),
        lead: Number(isSameSearchResult(catalog?.top, item)),
        indirect: Number(Boolean(item.trackMatch)),
        index,
      };
    })
    .sort(
      (a, b) =>
        b.match - a.match ||
        a.indirect - b.indirect ||
        b.plays - a.plays ||
        b.owned - a.owned ||
        b.lead - a.lead ||
        a.index - b.index,
    )
    .map((entry) => entry.item);
  const releases = ranked.filter((item) => item.type === "album");
  return {
    ranked,
    top:
      ranked.find(
        (item) => item.type === "artist" || item.type === "album" || item.type === "track",
      ) ?? null,
    artists: ranked.filter((item) => item.type === "artist"),
    albums: releases.filter((album) => getReleaseTypeLabel(album) === "Album"),
    singles: releases.filter((album) => getReleaseTypeLabel(album) !== "Album"),
    songs: ranked.filter((item) => item.type === "track"),
    playlists: ranked.filter((item) => item.type === "playlist"),
    labels: ranked.filter((item) => item.type === "label"),
  };
}
