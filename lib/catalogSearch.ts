import { rankAlbumCandidates } from "./metadataRanking.ts";
import { selectBestArtistImage } from "./imageRanking.ts";
import {
  MATCH,
  albumSearchTexts,
  parseSearchQuery,
  rankByMatch,
  bestMatch,
  searchKey,
  type MatchQuality,
  type SearchQuery,
} from "./searchText.ts";
import type {
  NormalizedArtist,
  NormalizedSearchLabel,
  NormalizedSearchTrack,
  AlbumSearchItem,
} from "./metadataMappers.ts";

export type CatalogSearchResult = {
  artists: NormalizedArtist[];
  albums: AlbumSearchItem[];
  tracks: NormalizedSearchTrack[];
  labels: NormalizedSearchLabel[];
};
type ProviderArtist = CatalogSearchResult["artists"][number];
type ProviderAlbum = CatalogSearchResult["albums"][number];
type ProviderTrack = CatalogSearchResult["tracks"][number];
type ProviderLabel = CatalogSearchResult["labels"][number];

export type ArtistSearchResult = {
  type: "artist";
  source: "metadata" | "library";
  id: string;
  key: string;
  name: string;
  sortName: string;
  libraryId?: string | null;
  image?: string | null;
  disambiguation?: string | null;
  inLibrary: boolean;
  recentPlays?: number;
  hasMbid: boolean;
};

export type AlbumSearchResult = {
  type: "album";
  source: "metadata" | "library";
  id: string | null;
  key: string;
  title: string;
  artistName: string;
  artistMbid: string | null;
  libraryId?: string;
  releaseDate?: string | null;
  status?: "available";
  primaryType?: string | null;
  secondaryTypes?: string[];
  coverUrl?: string | null;
  inLibrary: boolean;
  recentPlays?: number;
};

export type TrackSearchResult = {
  type: "track";
  source: "library" | "metadata" | "deezer" | "mix" | "discovery";
  id: string;
  key: string;
  title: string;
  artistName: string;
  albumTitle: string | null;
  albumMbid: string | null;
  libraryTrackId?: string | null;
  libraryAlbumId: string | null;
  streamPath: string | null;
  trackMbid?: string | null;
  artistMbid?: string | null;
  artistMbids?: string[];
  libraryArtistId?: string | null;
  releaseYear?: string | null;
  durationMs?: number | null;
  coverUrl?: string | null;
  deezerAlbumId?: string | null;
  inLibrary: boolean;
  recentPlays?: number;
};

export type LabelSearchResult = {
  type: "label";
  source: "metadata";
  id: string;
  key: string;
  name: string;
  labelType: string | null;
  country: string | null;
  disambiguation: string | null;
  releaseCount: number;
  listeners: number;
};

export type UnifiedSearchItem = ArtistSearchResult | AlbumSearchResult | TrackSearchResult;

type Ranked<T> = { item: T; quality: MatchQuality; popularity: number };

export type Catalog = {
  top: UnifiedSearchItem | null;
  artists: ArtistSearchResult[];
  albums: AlbumSearchResult[];
  tracks: TrackSearchResult[];
  labels: LabelSearchResult[];
};

function toArtist(item: ProviderArtist): ArtistSearchResult {
  return {
    type: "artist",
    source: "metadata",
    id: item.id,
    key: item.id,
    name: item.name,
    sortName: item.sortName || item.name,
    image: selectBestArtistImage(item.images)?.url || null,
    disambiguation: item.disambiguation || null,
    inLibrary: false,
    hasMbid: Boolean(item.id),
  };
}

export function applyReleaseTypeFilter<T extends { type: string; secondaryTypes?: string[] }>(
  albums: T[],
  releaseTypes: string[] | string = [],
): T[] {
  const normalizedSet = new Set(
    (Array.isArray(releaseTypes)
      ? releaseTypes
      : String(releaseTypes || "")
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean)
    ).map((value) => String(value)),
  );
  if (normalizedSet.size === 0) return albums;
  return albums.filter((album) => {
    if (normalizedSet.has(album.type)) return true;
    return (album.secondaryTypes || []).some((entry) => normalizedSet.has(entry));
  });
}

export function sortAlbumSearchItems(
  items: AlbumSearchItem[],
  query: string,
  artistName: string,
  sort: string,
) {
  if (sort === "match") return rankAlbumCandidates(query, items, { artistName });
  if (sort === "relevance") {
    const studioFirst = items.toSorted(
      (left, right) =>
        Number(left.secondaryTypes.length > 0) - Number(right.secondaryTypes.length > 0),
    );
    return rankByMatch(parseSearchQuery(query), studioFirst, albumSearchTexts);
  }
  if (sort === "artistAsc") {
    return items.toSorted(
      (left, right) =>
        String(left.artistName || "").localeCompare(String(right.artistName || "")) ||
        String(left.title || "").localeCompare(String(right.title || "")),
    );
  }
  if (sort === "titleAsc") {
    return items.toSorted(
      (left, right) =>
        String(left.title || "").localeCompare(String(right.title || "")) ||
        String(left.artistName || "").localeCompare(String(right.artistName || "")),
    );
  }
  if (sort === "dateDesc") {
    return items.toSorted(
      (left, right) =>
        String(right.releaseDate || "").localeCompare(String(left.releaseDate || "")) ||
        String(left.title || "").localeCompare(String(right.title || "")),
    );
  }
  return items;
}

export function toAlbum(item: ProviderAlbum): AlbumSearchResult {
  return {
    type: "album",
    source: "metadata",
    id: item.id ?? null,
    key: item.id ?? "",
    title: item.title,
    artistName: item.artistName,
    artistMbid: item.artistId,
    primaryType: item.type || null,
    secondaryTypes: item.secondaryTypes,
    releaseDate: item.releaseDate,
    coverUrl: item.coverUrl,
    inLibrary: false,
  };
}

function toSong(track: ProviderTrack): TrackSearchResult {
  return {
    type: "track",
    source: "metadata",
    id: track.recordingId,
    key: track.recordingId,
    title: track.title,
    artistName: track.artistName,
    albumTitle: track.albumTitle,
    albumMbid: track.albumId,
    libraryAlbumId: null,
    streamPath: null,
    trackMbid: track.recordingId,
    artistMbid: track.artistId,
    durationMs: track.durationMs,
    coverUrl: track.cover,
    deezerAlbumId: null,
    inLibrary: false,
  };
}

function toLabel(label: ProviderLabel): LabelSearchResult {
  return {
    type: "label",
    source: "metadata",
    id: label.id,
    key: `label:${label.id}`,
    name: label.name,
    labelType: label.type || null,
    country: label.country || null,
    disambiguation: label.disambiguation || null,
    releaseCount: label.releaseCount,
    listeners: label.listeners,
  };
}

const byRank = <T>(left: Ranked<T>, right: Ranked<T>) =>
  Number(right.quality >= MATCH.prefix) - Number(left.quality >= MATCH.prefix) ||
  Number(right.popularity > 0) - Number(left.popularity > 0) ||
  right.quality - left.quality ||
  right.popularity - left.popularity;

function rankArtists(query: SearchQuery, artists: ProviderArtist[]) {
  const names = new Set<string>();
  return artists
    .filter((artist) => !names.has(searchKey(artist.name)) && names.add(searchKey(artist.name)))
    .map((artist) => ({
      item: toArtist(artist),
      quality: bestMatch(query, artist.name, ...artist.aliases),
      popularity: artist.listeners,
    }))
    .filter(({ quality }) => quality > MATCH.none)
    .sort(byRank);
}

function rankAlbums(query: SearchQuery, albums: ProviderAlbum[]) {
  return albums
    .map((album) => ({
      item: toAlbum(album),
      quality: bestMatch(query, ...albumSearchTexts(album)),
      popularity: album.listeners,
    }))
    .sort((left, right) => right.quality - left.quality || right.popularity - left.popularity);
}

function isStrongArtistTopMatch(artist: Ranked<ArtistSearchResult>, hasSongs: boolean) {
  if (artist.quality < MATCH.prefix) return false;
  return artist.popularity > 0 || (!hasSongs && artist.quality === MATCH.exact);
}

function pickExactSongOrAlbum(
  song: Ranked<TrackSearchResult> | undefined,
  exactAlbum: Ranked<AlbumSearchResult> | null,
) {
  if (!song) return exactAlbum?.item ?? null;
  const albumIsBigger =
    exactAlbum &&
    exactAlbum.popularity > song.popularity &&
    searchKey(exactAlbum.item.artistName) !== searchKey(song.item.artistName);
  return albumIsBigger ? exactAlbum.item : song.item;
}

function pickTop(
  artists: Ranked<ArtistSearchResult>[],
  albums: Ranked<AlbumSearchResult>[],
  songs: Ranked<TrackSearchResult>[],
): UnifiedSearchItem | null {
  const [artist] = artists;
  const [album] = albums;
  if (artist && isStrongArtistTopMatch(artist, songs.length > 0)) return artist.item;
  const [song] = songs
    .filter((entry) => entry.quality === MATCH.exact)
    .sort((left, right) => right.popularity - left.popularity);
  const exactAlbum = album?.quality === MATCH.exact ? album : null;
  const exactChoice = pickExactSongOrAlbum(song, exactAlbum);
  if (exactChoice) return exactChoice;
  return artist?.item ?? album?.item ?? songs[0]?.item ?? null;
}

function mergeCatalogAlbums(primary: ProviderAlbum[], fallback: ProviderAlbum[]) {
  if (!fallback.length) return primary;
  const seen = new Set(primary.map((album) => album.id).filter(Boolean));
  return [...primary, ...fallback.filter((album) => !album.id || !seen.has(album.id))];
}

function rankMergedSongs(query: SearchQuery, primary: ProviderTrack[], fallback: ProviderTrack[]) {
  const toEntry = (track: ProviderTrack, fromPrimary: boolean, order: number) => {
    const item = toSong(track);
    return {
      item,
      quality: bestMatch(query, ...albumSearchTexts(item)),
      popularity: track.listeners,
      fromPrimary,
      order,
    };
  };
  const primaryEntries = primary.map((track, order) => toEntry(track, true, order));
  if (!fallback.length) return primaryEntries;
  const seen = new Set(primary.map((track) => track.recordingId).filter(Boolean));
  const fallbackEntries = fallback
    .filter((track) => !track.recordingId || !seen.has(track.recordingId))
    .map((track, order) => toEntry(track, false, primaryEntries.length + order));
  if (!fallbackEntries.length) return primaryEntries;
  return [...primaryEntries, ...fallbackEntries].sort(
    (left, right) =>
      right.quality - left.quality ||
      Number(right.fromPrimary) - Number(left.fromPrimary) ||
      (left.fromPrimary
        ? left.order - right.order
        : right.popularity - left.popularity || left.order - right.order),
  );
}

export function buildCatalogFromRaw(
  query: SearchQuery,
  result: CatalogSearchResult,
  fallbackTracks: ProviderTrack[] = [],
  fallbackAlbums: ProviderAlbum[] = [],
): Catalog {
  const artists = rankArtists(query, result.artists);
  const albums = rankAlbums(query, mergeCatalogAlbums(result.albums, fallbackAlbums));
  const songs = rankMergedSongs(query, result.tracks, fallbackTracks);
  const top = pickTop(artists, albums, songs);
  const [lead] = artists;
  const clearArtist = top === lead?.item && lead.quality === MATCH.exact && lead.popularity > 0;
  return {
    top,
    artists: artists
      .filter((entry) => !clearArtist || entry.quality === MATCH.exact || entry.popularity > 0)
      .map(({ item }) => item),
    albums: albums.map(({ item }) => item),
    tracks: songs.map(({ item }) => item),
    labels: result.labels.map(toLabel),
  };
}
