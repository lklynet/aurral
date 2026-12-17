import { db } from "../config/db-sqlite.ts";
import type { PlayEventsRow } from "../db/rows.ts";
import { resolveTrackPerformer } from "../../lib/artistCredit.ts";
import { canAccessCollections } from "../../lib/permissions.ts";
import type { RequestUser } from "../middleware/requestUser.ts";
import createCache from "./apiClients/simpleCache.ts";
import { searchDeezerPlaylists } from "./importLists/deezerPlaylists.ts";
import { catalogSearch } from "./discovery/catalogPlaylists.ts";
import { getCommunityPlaylists } from "./discovery/browsePlaylists.ts";
import type { BrowseProvider } from "../../lib/browsePlaylists.ts";
import { flowPlaylistConfig, type StaticPlaylist } from "./playlists/flowPlaylistConfig.ts";
import { buildCustomArtworkUrl, getCustomArtworkMap } from "./customArtworkService.ts";
import { selectBestArtistImage } from "./imageRanking.ts";
import { buildLibraryArtworkUrl, getLibraryArtworkVersions } from "./libraryArtwork.ts";
import {
  getLibraryAlbumIdsByReference,
  getLibraryArtistMbids,
  getLibrarySearchPage,
} from "./libraryQueryService.ts";
import { withOwnedTracks } from "./queueTracks.ts";
import { logger, safeLogDiagnostic } from "./logger.ts";
import { searchMusicbrainzCatalog, searchUnifiedCatalog } from "./providers/metadataProvider.ts";
import { parsePositiveInt } from "./searchService.ts";
import { withCoverUrls } from "./releaseGroupCoverService.ts";
import {
  MATCH,
  albumSearchTexts,
  bestMatch,
  matchQuality,
  parseSearchQuery,
  searchDocument,
  searchKey,
  type MatchQuality,
  type SearchQuery,
} from "../../lib/searchText.ts";

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 30;
const CATALOG_WINDOW = 30;
const CATALOG_PLAYLIST_LIMIT = 12;
const MIN_USER_PLAYLIST_TRACKS = 20;

export type MusicbrainzSearchScope = "all" | "tracks" | "albums";

const catalogCache = createCache<Catalog>(60, 200);
const rawCatalogCache = createCache<CatalogSearchResult>(60, 200);

type CatalogSearchResult = Awaited<ReturnType<typeof searchUnifiedCatalog>>;
type ProviderArtist = CatalogSearchResult["artists"][number];
type ProviderAlbum = CatalogSearchResult["albums"][number];
type ProviderTrack = CatalogSearchResult["tracks"][number];
type ProviderLabel = CatalogSearchResult["labels"][number];

type ArtistSearchResult = {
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

type AlbumSearchResult = {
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

export type PlaylistSearchResult = {
  type: "playlist";
  source: "library" | BrowseProvider;
  curator?: string | null;
  id: string;
  key: string;
  name: string;
  trackCount: number | null;
  sourceFlowId: string | null;
  coverUrl: string | null;
  trackMatch: { title: string; count: number } | null;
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

type Catalog = {
  top: UnifiedSearchItem | null;
  artists: ArtistSearchResult[];
  albums: AlbumSearchResult[];
  tracks: TrackSearchResult[];
  labels: LabelSearchResult[];
};

const bucketLimit = (limit: unknown) => Math.min(MAX_LIMIT, parsePositiveInt(limit, DEFAULT_LIMIT));

const providerQuery = (query: string) => query.trim().replace(/\s+/g, " ").toLowerCase();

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

function toAlbum(item: ProviderAlbum): AlbumSearchResult {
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

function buildCatalogFromRaw(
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

async function fetchRawCatalog(text: string, signal: AbortSignal | undefined) {
  const cached = rawCatalogCache.get(text);
  if (cached) return { result: cached, available: true };
  try {
    const result = await searchUnifiedCatalog(text, { limit: CATALOG_WINDOW, signal });
    rawCatalogCache.set(text, result);
    return { result, available: true };
  } catch (error) {
    signal?.throwIfAborted();
    logger.info("search", "Catalog search failed", { reason: safeLogDiagnostic(error) });
    return {
      result: { artists: [], albums: [], tracks: [], labels: [] },
      available: false,
    };
  }
}

async function searchCatalog(
  text: string,
  signal: AbortSignal | undefined,
  musicbrainz: MusicbrainzSearchScope | undefined,
) {
  const query = parseSearchQuery(text);
  if (!query) return null;
  const primary = await fetchRawCatalog(text, signal);
  if (!musicbrainz) {
    if (!primary.available) {
      return {
        catalog: { top: null, artists: [], albums: [], tracks: [], labels: [] },
        complete: false,
        available: false,
      };
    }
    return {
      catalog: buildCatalogFromRaw(query, primary.result),
      complete: true,
      available: true,
    };
  }
  const mb = await searchMusicbrainzCatalog(text, {
    includeTracks: musicbrainz !== "albums",
    includeAlbums: musicbrainz !== "tracks",
    signal,
  });
  const hasMbHits = mb.albums.length > 0 || mb.tracks.length > 0;
  if (!primary.available && !hasMbHits) {
    return {
      catalog: { top: null, artists: [], albums: [], tracks: [], labels: [] },
      complete: false,
      available: false,
    };
  }
  return {
    catalog: buildCatalogFromRaw(query, primary.result, mb.tracks, mb.albums),
    complete: primary.available && !mb.failed,
    available: true,
  };
}

function withLibraryState(catalog: Catalog, limit: number): Catalog {
  const artists = catalog.artists.slice(0, limit);
  const albums = catalog.albums.slice(0, limit);
  const tracks = catalog.tracks.slice(0, limit);
  const ownedArtists = getLibraryArtistMbids({
    source: "all",
    availableOnly: false,
    mbids: [...artists, catalog.top].flatMap((item) => (item?.type === "artist" ? [item.id] : [])),
  });
  const ownedAlbums = getLibraryAlbumIdsByReference(
    [...albums, catalog.top].flatMap((item) => (item?.type === "album" ? [item.id] : [])),
  );
  const songs = catalog.top?.type === "track" ? [...tracks, catalog.top] : tracks;
  const ownedByKey = new Map(
    withOwnedTracks(
      songs.map((song) => ({
        key: song.key,
        trackMbid: song.trackMbid,
        artistMbid: song.artistMbid,
        artistName: song.artistName,
        trackName: song.title,
      })),
    ).flatMap((entry) => (entry.owned ? [[entry.key, entry.owned] as const] : [])),
  );
  const mark = <T extends UnifiedSearchItem | null>(item: T): T => {
    if (!item) return item;
    if (item.type === "artist" && ownedArtists.has(item.id)) return { ...item, inLibrary: true };
    if (item.type === "album" && item.id && ownedAlbums.has(item.id)) {
      return { ...item, inLibrary: true };
    }
    if (item.type === "track") {
      const owned = ownedByKey.get(item.key);
      if (owned) {
        return {
          ...item,
          inLibrary: true,
          streamPath: owned.streamPath,
          libraryTrackId: String(owned.libraryTrackId),
          libraryAlbumId: String(owned.libraryAlbumId),
          libraryArtistId: owned.libraryArtistId != null ? String(owned.libraryArtistId) : null,
        };
      }
    }
    return item;
  };
  const listed = (album: AlbumSearchResult) => ({
    artistName: album.artistName,
    albumTitle: album.title,
  });
  const [top = null] =
    catalog.top?.type === "album" ? withCoverUrls([catalog.top], listed) : [catalog.top];
  return {
    top: mark(top),
    artists: artists.map(mark),
    albums: withCoverUrls(albums, listed).map(mark),
    tracks: tracks.map(mark),
    labels: catalog.labels.slice(0, limit),
  };
}

export async function searchUnified(
  rawQuery: unknown,
  {
    limit,
    signal,
    musicbrainz,
  }: { limit?: unknown; signal?: AbortSignal; musicbrainz?: MusicbrainzSearchScope } = {},
) {
  const query = providerQuery(String(rawQuery ?? ""));
  const perBucket = bucketLimit(limit);
  const respond = (catalog: Catalog, status: "ok" | "unavailable" = "ok") => ({
    query,
    status,
    ...withLibraryState(catalog, perBucket),
  });
  const cacheKey = musicbrainz ? `${query}\0mb:${musicbrainz}` : query;
  const cached = catalogCache.get(cacheKey);
  if (cached) return respond(cached);
  const result = query ? await searchCatalog(query, signal, musicbrainz) : null;
  if (!result) return respond({ top: null, artists: [], albums: [], tracks: [], labels: [] });
  if (result.complete) catalogCache.set(cacheKey, result.catalog);
  return respond(result.catalog, result.available ? "ok" : "unavailable");
}

type LibraryPage = ReturnType<typeof getLibrarySearchPage>;
type LibraryAlbum = LibraryPage["albums"]["albums"][number];

const playlistTrackKeys = new WeakMap<StaticPlaylist, string[]>();

function findTrackMatch(query: SearchQuery, playlist: StaticPlaylist) {
  let keys = playlistTrackKeys.get(playlist);
  if (!keys) {
    keys = playlist.tracks.map((track) => searchDocument(track.artistName, track.trackName));
    playlistTrackKeys.set(playlist, keys);
  }
  let title: string | null = null;
  let count = 0;
  for (const [index, key] of keys.entries()) {
    if (!query.terms.every((term) => key.includes(term))) continue;
    title ??= playlist.tracks[index]?.trackName ?? null;
    count += 1;
  }
  return title ? { title, count } : null;
}

function searchPlaylists(
  text: string,
  user: RequestUser | undefined,
  limit: number,
): PlaylistSearchResult[] {
  const query = parseSearchQuery(text);
  if (!query || !canAccessCollections(user)) return [];
  const minimum = query.key.length < 3 ? MATCH.prefix : MATCH.words;
  const hits: { quality: MatchQuality; item: PlaylistSearchResult }[] = [];
  for (const flow of flowPlaylistConfig.getFlowsForUser(user)) {
    const quality = matchQuality(query, flow.name);
    if (quality < minimum) continue;
    hits.push({
      quality,
      item: {
        type: "playlist",
        source: "library",
        id: flow.id,
        key: `flow:${flow.id}`,
        name: flow.name,
        trackCount: null,
        sourceFlowId: flow.id,
        coverUrl: null,
        trackMatch: null,
      },
    });
  }
  for (const playlist of flowPlaylistConfig.getStaticPlaylistsForUser(user)) {
    const quality = matchQuality(query, playlist.name);
    const nameMatches = quality >= minimum;
    const trackMatch =
      nameMatches || minimum === MATCH.prefix ? null : findTrackMatch(query, playlist);
    if (!nameMatches && !trackMatch) continue;
    hits.push({
      quality: nameMatches ? quality : MATCH.none,
      item: {
        type: "playlist",
        source: "library",
        id: playlist.id,
        key: `playlist:${playlist.id}`,
        name: playlist.name,
        trackCount: playlist.tracks.length,
        sourceFlowId: null,
        coverUrl: null,
        trackMatch,
      },
    });
  }
  return hits
    .sort((left, right) => right.quality - left.quality)
    .slice(0, limit)
    .map(({ item }) => item);
}

type CatalogPlaylist = {
  provider: BrowseProvider;
  curator?: string | null;
  id: string;
  name: string;
  trackCount: number;
  artworkUrl: string | null;
};

const toPlaylistResult = (playlist: CatalogPlaylist): PlaylistSearchResult => ({
  type: "playlist",
  ...(playlist.curator && { curator: playlist.curator }),
  source: playlist.provider,
  id: playlist.id,
  key: `${playlist.provider}-playlist:${playlist.id}`,
  name: playlist.name,
  trackCount: playlist.trackCount,
  sourceFlowId: null,
  coverUrl: playlist.artworkUrl,
  trackMatch: null,
});

export async function searchCatalogPlaylists(
  rawQuery: unknown,
  generated: CatalogPlaylist[] | Promise<CatalogPlaylist[]> = [],
  nativeUserId?: number,
): Promise<PlaylistSearchResult[]> {
  const text = providerQuery(String(rawQuery ?? ""));
  const query = parseSearchQuery(
    nativeUserId === undefined ? text : text.replace(/\b19(\d0)['’]?s\b/gi, "$1s"),
  );
  if (!query) return [];
  const byName = (playlists: CatalogPlaylist[]) =>
    playlists
      .map((playlist) => ({ playlist, quality: matchQuality(query, playlist.name) }))
      .filter(({ quality }) => quality > MATCH.none)
      .sort((left, right) => right.quality - left.quality)
      .map(({ playlist }) => playlist);
  if (nativeUserId !== undefined) {
    const [local, editions, community] = await Promise.all([
      generated,
      catalogSearch(nativeUserId, query, CATALOG_PLAYLIST_LIMIT).catch((error: unknown) => {
        logger.info("search", "Playlist catalogue unavailable", {
          reason: safeLogDiagnostic(error),
        });
        return [];
      }),
      getCommunityPlaylists(),
    ]);
    return byName([...local, ...editions, ...community.playlists])
      .slice(0, CATALOG_PLAYLIST_LIMIT)
      .map(toPlaylistResult);
  }
  const [generatedPlaylists, searched] = await Promise.all([
    generated,
    searchDeezerPlaylists(text).then(
      (playlists) => ({ ok: true as const, playlists }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
  ]);
  const own = byName(generatedPlaylists);
  if (!searched.ok && !own.length) throw searched.error;
  const deezer = searched.ok ? searched.playlists : { editors: [], others: [] };
  const fromDeezer = (playlist: Omit<CatalogPlaylist, "provider">): CatalogPlaylist => ({
    ...playlist,
    provider: "deezer",
  });
  return [
    ...own,
    ...byName(deezer.editors.map(fromDeezer)),
    ...deezer.others
      .filter((playlist) => playlist.trackCount >= MIN_USER_PLAYLIST_TRACKS)
      .map(fromDeezer),
  ]
    .slice(0, CATALOG_PLAYLIST_LIMIT)
    .map(toPlaylistResult);
}

const recentListening = db.prepare<[number], Pick<PlayEventsRow, "artist" | "album" | "title">>(
  "SELECT artist, album, title FROM play_events WHERE user_id = ? ORDER BY played_at DESC LIMIT 100",
);

function weightRecentMatches(userId: number, matches: UnifiedSearchItem[]) {
  if (!matches.length) return;
  const plays = recentListening.all(userId);
  if (!plays.length) return;
  const counts = new Map<string, number>();
  const key = (artist: string, type: "artist" | "album" | "track", title = "") =>
    [artist, type, title].join("\0").toLowerCase();
  const count = (id: string) => counts.set(id, (counts.get(id) ?? 0) + 1);
  for (const play of plays) {
    count(key(play.artist, "artist"));
    if (play.album) count(key(play.artist, "album", play.album));
    count(key(play.artist, "track", play.title));
  }
  for (const item of matches) {
    const id =
      item.type === "artist"
        ? key(item.name, item.type)
        : key(item.artistName, item.type, item.title);
    const total = counts.get(id);
    if (total) item.recentPlays = total;
  }
}

export function searchLibrary(
  rawQuery: unknown,
  { limit, user }: { limit?: unknown; user?: RequestUser } = {},
) {
  const query = String(rawQuery ?? "").trim();
  const perBucket = bucketLimit(limit);
  if (!query) return { query, artists: [], albums: [], tracks: [], playlists: [] };
  const page = getLibrarySearchPage({
    source: "all",
    availableOnly: true,
    query,
    artistLimit: perBucket,
    albumLimit: perBucket,
    songLimit: perBucket,
  });
  const libraryArtists = new Map(
    [...page.artists, ...page.albums.artists, ...page.tracks.artists].map((artist) => [
      String(artist.id),
      artist,
    ]),
  );
  const describeAlbum = (album: LibraryAlbum) => {
    const artist = libraryArtists.get(String(album.artistId));
    return {
      libraryId: String(album.id),
      title: album.title,
      artistName: artist?.name || album.albumArtist || "Unknown Artist",
      artistMbid: artist?.mbid || null,
      releaseGroupMbid: album.releaseGroupMbid || null,
      releaseDate: album.releaseDate || null,
    };
  };
  const albumsById = new Map(
    [...page.albums.albums, ...page.tracks.albums].map((album) => [String(album.id), album]),
  );
  const albumIds = [...albumsById.keys()];
  const albumVersions = getLibraryArtworkVersions("album", albumIds);
  const customAlbumArtwork = getCustomArtworkMap("album", albumIds);
  const artistVersions = getLibraryArtworkVersions(
    "artist",
    page.artists.map((artist) => artist.id),
  );
  const albumCover = (id: number | string) => {
    const custom = customAlbumArtwork.get(String(id));
    return custom
      ? buildCustomArtworkUrl("album", id, custom)
      : buildLibraryArtworkUrl("album", id, albumVersions.get(String(id)));
  };
  const artists: ArtistSearchResult[] = page.artists.map((artist) => ({
    type: "artist",
    source: "library",
    id: artist.mbid || String(artist.id),
    libraryId: String(artist.id),
    key: `library-artist:${artist.id}`,
    name: artist.name,
    sortName: artist.sortName || artist.name,
    image: buildLibraryArtworkUrl("artist", artist.id, artistVersions.get(String(artist.id))),
    inLibrary: true,
    hasMbid: Boolean(artist.mbid),
  }));
  const albums: AlbumSearchResult[] = page.albums.albums.map((album) => {
    const details = describeAlbum(album);
    return {
      type: "album",
      source: "library",
      id: details.releaseGroupMbid,
      libraryId: details.libraryId,
      key: `library-album:${details.libraryId}`,
      title: details.title,
      artistName: details.artistName,
      artistMbid: details.artistMbid,
      releaseDate: details.releaseDate,
      coverUrl: albumCover(album.id),
      status: "available",
      inLibrary: true,
    };
  });
  const resolveLibraryTrackArtistId = (
    track: (typeof page.tracks.tracks)[number],
    inheritedAlbumArtist: boolean,
    album: ReturnType<typeof albumsById.get>,
  ) => {
    if (track.libraryArtistId != null) return String(track.libraryArtistId);
    if (!track.artistMbid && inheritedAlbumArtist && album) return String(album.artistId);
    return null;
  };
  const buildLibraryTrackAlbumFields = (
    trackId: number,
    album: ReturnType<typeof albumsById.get>,
    details: ReturnType<typeof describeAlbum> | null,
  ) => {
    const releaseYear = String(details?.releaseDate || "").match(/^\d{4}/)?.[0] || null;
    if (!album || !details) {
      return {
        albumTitle: null,
        albumMbid: null,
        libraryAlbumId: null,
        releaseYear,
        coverUrl: null,
        streamPath: null,
      };
    }
    return {
      albumTitle: details.title || null,
      albumMbid: details.releaseGroupMbid || null,
      libraryAlbumId: details.libraryId || null,
      releaseYear,
      coverUrl: albumCover(album.id),
      streamPath: `/library/stream/${encodeURIComponent(album.id)}/${encodeURIComponent(trackId)}`,
    };
  };
  const toLibraryTrackResult = (track: (typeof page.tracks.tracks)[number]): TrackSearchResult => {
    const album = track.albums
      .map((entry) => albumsById.get(String(entry.albumId)))
      .find((entry) => entry !== undefined);
    const details = album ? describeAlbum(album) : null;
    const performer = resolveTrackPerformer(track, details);
    const libraryArtistId = resolveLibraryTrackArtistId(
      track,
      performer.inheritedAlbumArtist,
      album,
    );
    const durationFile = track.files.find((file) => Number(file.durationMs) > 0);
    return {
      type: "track",
      source: "library",
      id: String(track.id),
      key: `library-track:${track.id}`,
      title: track.title,
      artistName: track.artistName || details?.artistName || "Unknown Artist",
      ...buildLibraryTrackAlbumFields(track.id, album, details),
      trackMbid: track.mbid || null,
      artistMbid: performer.mbid,
      ...(track.artistMbids?.length && { artistMbids: track.artistMbids }),
      ...(libraryArtistId && { libraryArtistId }),
      durationMs: durationFile?.durationMs ?? null,
      inLibrary: true,
    };
  };
  const tracks: TrackSearchResult[] = page.tracks.tracks.map(toLibraryTrackResult);
  if (user?.id) weightRecentMatches(user.id, [...artists, ...albums, ...tracks]);
  return { query, artists, albums, tracks, playlists: searchPlaylists(query, user, perBucket) };
}
