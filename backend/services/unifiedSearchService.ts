import {
  buildCatalogFromRaw,
  type Catalog,
  type CatalogSearchResult,
  type ArtistSearchResult,
  type AlbumSearchResult,
  type TrackSearchResult,
  type UnifiedSearchItem,
} from "../../lib/catalogSearch.ts";
export type { TrackSearchResult, UnifiedSearchItem } from "../../lib/catalogSearch.ts";
import { db } from "../config/db-sqlite.ts";
import type { PlayEventsRow } from "../db/rows.ts";
import { resolveTrackPerformer } from "../../lib/artistCredit.ts";
import { canAccessCollections } from "../../lib/permissions.ts";
import type { RequestUser } from "../middleware/requestUser.ts";
import createCache from "./apiClients/simpleCache.ts";
import { searchDeezerPlaylists } from "./importLists/deezerPlaylists.ts";
import { catalogSearch } from "./discovery/catalogPlaylists.ts";
import { getCommunityPlaylists } from "./discovery/browsePlaylists.ts";
import { flowPlaylistConfig } from "./playlists/flowPlaylistConfig.ts";
import { buildCustomArtworkUrl, getCustomArtworkMap } from "./customArtworkService.ts";
import { buildLibraryArtworkUrl, getLibraryArtworkVersions } from "./libraryArtwork.ts";
import {
  getLibraryAlbumIdsByReference,
  getLibraryArtistMbids,
  getLibrarySearchPage,
} from "./libraryQueryService.ts";
import { ownedAlbumsForSongs } from "./ownedAlbum.ts";
import { withOwnedTracks } from "./queueTracks.ts";
import { logger, safeLogDiagnostic } from "./logger.ts";
import { searchMusicbrainzCatalog, searchUnifiedCatalog } from "./providers/metadataProvider.ts";
import { parsePositiveInt } from "./searchService.ts";
import { withCoverUrls } from "./releaseGroupCoverService.ts";
import { parseSearchQuery } from "../../lib/searchText.ts";
import {
  CATALOG_PLAYLIST_LIMIT,
  matchingPlaylists,
  searchLocalPlaylists,
  toPlaylistResult,
  type PlaylistSearchResult,
  type CatalogPlaylist,
} from "../../lib/playlistSearch.ts";

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 30;
const CATALOG_WINDOW = 30;
const MIN_USER_PLAYLIST_TRACKS = 20;

type MusicbrainzSearchScope = "all" | "tracks" | "albums";

const catalogCache = createCache<Catalog>(60, 200);
const rawCatalogCache = createCache<CatalogSearchResult>(60, 200);

const bucketLimit = (limit: unknown) => Math.min(MAX_LIMIT, parsePositiveInt(limit, DEFAULT_LIMIT));

const providerQuery = (query: string) => query.trim().replace(/\s+/g, " ").toLowerCase();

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

function libraryAlbumCovers(albumIds: string[]) {
  const versions = getLibraryArtworkVersions("album", albumIds);
  const customArtwork = getCustomArtworkMap("album", albumIds);
  return (id: number | string) => {
    const custom = customArtwork.get(String(id));
    return custom
      ? buildCustomArtworkUrl("album", id, custom)
      : buildLibraryArtworkUrl("album", id, versions.get(String(id)));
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
  const missing = songs.filter((song) => !ownedByKey.has(song.key));
  const ownedAlbumByKey = new Map(
    ownedAlbumsForSongs(
      missing.map((song) => ({ ...song, trackName: song.title, albumName: song.albumTitle })),
    ).flatMap((album, index) => {
      const song = missing[index];
      return album && song ? [[song.key, album] as const] : [];
    }),
  );
  const albumCover = libraryAlbumCovers([...ownedAlbumByKey.values()].map(({ id }) => String(id)));
  const ownedSongFields = (key: string) => {
    const owned = ownedByKey.get(key);
    if (owned) {
      return {
        inLibrary: true,
        streamPath: owned.streamPath,
        libraryTrackId: String(owned.libraryTrackId),
        libraryAlbumId: String(owned.libraryAlbumId),
        libraryArtistId: owned.libraryArtistId != null ? String(owned.libraryArtistId) : null,
      };
    }
    const album = ownedAlbumByKey.get(key);
    return (
      album && {
        albumTitle: album.title,
        albumMbid: album.releaseGroupMbid,
        libraryAlbumId: String(album.id),
        releaseYear: album.release_date?.slice(0, 4) || null,
        coverUrl: albumCover(album.id),
      }
    );
  };
  const mark = <T extends UnifiedSearchItem | null>(item: T): T => {
    if (!item) return item;
    if (item.type === "artist" && ownedArtists.has(item.id)) return { ...item, inLibrary: true };
    if (item.type === "album" && item.id && ownedAlbums.has(item.id)) {
      return { ...item, inLibrary: true };
    }
    if (item.type === "track") return { ...item, ...ownedSongFields(item.key) };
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

function searchPlaylists(text: string, user: RequestUser | undefined, limit: number) {
  const query = parseSearchQuery(text);
  if (!query || !canAccessCollections(user)) return [];
  return searchLocalPlaylists(
    query,
    limit,
    flowPlaylistConfig.getListedStaticPlaylists(user),
    flowPlaylistConfig.getListedFlows(user),
  );
}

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
  const byName = (playlists: CatalogPlaylist[]) => matchingPlaylists(query, playlists);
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
  const albumCover = libraryAlbumCovers(albumIds);
  const artistVersions = getLibraryArtworkVersions(
    "artist",
    page.artists.map((artist) => artist.id),
  );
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
