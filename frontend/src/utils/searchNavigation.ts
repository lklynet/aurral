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

export function buildArtistFocusState(item: SearchItem | null | undefined): ArtistFocusState;
export function buildArtistFocusState<Overrides extends object>(
  item: SearchItem | null | undefined,
  overrides: Overrides,
): ArtistFocusState & Overrides;
export function buildArtistFocusState(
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

export function buildReleaseGroupNavigationItem(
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
  if (item.source === "library" && item.streamPath && !item.albumMbid) {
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
    if (item.id) return { to: `/artist/${item.id}`, state: buildArtistFocusState(item) };
    return { to: `/search?q=${encodeURIComponent(item.name || query)}&filter=artists` };
  }
  const target = getReleaseNavigationTarget(item);
  if (target) return { to: target.pathname, state: target.state };
  return { to: `/search?q=${encodeURIComponent(item.title || query)}&filter=albums` };
}

export function getSearchResultLink(item: SearchItem | null | undefined, { query = "" } = {}) {
  if (!item) return null;

  const libraryPath = getLibraryResultPath(item);
  if (libraryPath) return { to: libraryPath };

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

function dedupeKey(item: SearchItem) {
  if (item.id) return `${item.type}:${item.id}`;
  return item.key ? String(item.key) : null;
}

function dedupe<Item extends SearchItem>(items: Item[], seen: Set<string>) {
  return items.filter((item) => {
    const key = dedupeKey(item);
    if (!key) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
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

export function isSameSearchResult(left: SearchItem | null | undefined, right: SearchItem) {
  if (!left || left.type !== right.type) return false;
  const keys = new Set(resultIdentities(left));
  return resultIdentities(right).some((key) => keys.has(key));
}

function mergeLibraryFirst<Item extends SearchItem>(library: Item[], catalog: Item[]) {
  const merged: Item[] = [];
  const positions = new Map<string, number>();
  for (const item of [...library, ...catalog]) {
    const keys = resultIdentities(item);
    const position = keys.map((key) => positions.get(key)).find((found) => found !== undefined);
    if (position === undefined) {
      for (const key of keys) positions.set(key, merged.length);
      merged.push(item);
      continue;
    }
    for (const key of keys) positions.set(key, position);
    merged[position] = { ...item, ...merged[position] };
  }
  return merged;
}

const bucketItems = <Item extends SearchItem>(
  buckets: SearchBuckets<Item> | null | undefined,
  key: keyof SearchBuckets<Item>,
): Item[] => buckets?.[key] ?? [];

export function buildSearchSections<Item extends SearchItem>({
  library,
  catalog,
  playlists = [],
}: {
  library?: SearchBuckets<Item> | null;
  catalog?: CatalogBuckets<Item> | null;
  playlists?: Item[];
}) {
  const artists = mergeLibraryFirst(
    bucketItems(library, "artists"),
    bucketItems(catalog, "artists"),
  );
  const releases = mergeLibraryFirst(
    bucketItems(library, "albums"),
    bucketItems(catalog, "albums"),
  );
  const songs = mergeLibraryFirst(bucketItems(library, "tracks"), bucketItems(catalog, "tracks"));
  const catalogTop = catalog?.top ?? null;
  const owned = catalogTop
    ? [...artists, ...releases, ...songs].find((item) => isSameSearchResult(catalogTop, item))
    : undefined;
  return {
    top: catalogTop && owned ? { ...catalogTop, ...owned } : catalogTop,
    artists,
    albums: releases.filter((album) => getReleaseTypeLabel(album) === "Album"),
    singles: releases.filter((album) => getReleaseTypeLabel(album) !== "Album"),
    songs,
    playlists: mergeLibraryFirst(bucketItems(library, "playlists"), playlists),
    labels: catalog?.labels ?? [],
  };
}

export function buildUnifiedSuggestionSections<Item extends SearchItem>({
  library,
  catalog,
}: {
  library?: SearchBuckets<Item> | null;
  catalog?: CatalogBuckets<Item> | null;
}) {
  const seen = new Set<string>();
  const libraryItems = [
    ...dedupe(bucketItems(library, "artists"), new Set()),
    ...dedupe([...bucketItems(library, "albums"), ...bucketItems(library, "tracks")], seen),
  ];
  return [
    { key: "library", label: "Your Library", items: libraryItems },
    { key: "top", label: "Search", items: dedupe(catalog?.top ? [catalog.top] : [], seen) },
    { key: "artists", label: "Artists", items: dedupe(bucketItems(catalog, "artists"), seen) },
    { key: "tracks", label: "Songs", items: dedupe(bucketItems(catalog, "tracks"), seen) },
    {
      key: "playlists",
      label: "Playlists",
      items: dedupe(bucketItems(library, "playlists"), seen),
    },
    { key: "albums", label: "Albums", items: dedupe(bucketItems(catalog, "albums"), seen) },
    { key: "labels", label: "Labels", items: dedupe(catalog?.labels ?? [], seen) },
  ].filter((section) => section.items.length > 0);
}

export function flattenSuggestionSections<Item extends SearchItem>(
  sections: { key: string; label: string; items: Item[] }[],
) {
  const rows: (
    | { kind: "header"; key: string; label: string }
    | { kind: "item"; key: string; item: Item }
  )[] = [];
  for (const section of sections) {
    rows.push({
      kind: "header",
      key: `header:${section.key}`,
      label: section.label,
    });
    section.items.forEach((item, index) => {
      rows.push({
        kind: "item",
        key: `${section.key}:${getSearchResultKey(item, index)}`,
        item,
      });
    });
  }
  return rows;
}
