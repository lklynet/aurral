import { queryOptions } from "@tanstack/react-query";
import { parseResponse, type InferRequestType, type InferResponseType } from "hono/client";
import {
  apiFetchWithin,
  buildAuthenticatedApiUrl,
  resolveAuthenticatedApiAssetUrl,
} from "../core.ts";
import { libraryClient } from "../clients/library.ts";
import { libraryAlbumsClient } from "../clients/libraryAlbums.ts";
import { libraryArtistsClient } from "../clients/libraryArtists.ts";
import type { libraryArtworkClient } from "../clients/libraryArtwork.ts";
import { libraryDownloadsClient } from "../clients/libraryDownloads.ts";
import { libraryMatchesClient } from "../clients/libraryMatches.ts";
import { libraryMiscClient } from "../clients/libraryMisc.ts";
import { libraryTracksClient } from "../clients/libraryTracks.ts";
import {
  bumpLibraryFavoritesGeneration,
  bumpLibraryPageGeneration,
  getLibraryFavoritesGeneration,
  queryClient,
  queryKeys,
} from "../../../queryClient.ts";
import {
  addActiveDownload,
  normalizeActiveDownloads,
  type ActiveDownloads,
} from "../../activeDownloads.ts";
import {
  clearBootLibraryHome,
  clearBootResponses,
  consumeBootLibraryHome,
  peekBootLibraryHome,
} from "../../bootPrefetch.ts";
import type { requestLibraryTrack } from "../../../../../backend/services/libraryTrackRequests.ts";
import type { LibraryStatus } from "../../../../../lib/libraryStatus.ts";

type SignalOptions = { signal?: AbortSignal };

type KeysOfUnion<T> = T extends unknown ? keyof T : never;
type WithAbsentKeys<T, All = T> = T extends object
  ? T & { [Key in Exclude<KeysOfUnion<All>, keyof T>]?: undefined }
  : T;

type LibraryPageOptions = {
  kind?: string;
  page?: number | string;
  pageSize?: number;
  query?: string;
  genre?: string;
  status?: LibraryStatus | null;
  sort?: string;
  direction?: string;
  artistId?: string | number;
  albumId?: string | number;
  source?: string;
  favorite?: boolean;
  availableOnly?: boolean | null;
};

type ArtworkEntity = {
  coverUrl?: string | null;
  defaultCoverUrl?: string | null;
  artworkUrl?: string | null;
  customArtworkUrl?: string | null;
};

type ArtistMonitoringInput = NonNullable<
  NonNullable<Parameters<typeof libraryArtistsClient.artists.$post>[0]>["json"]["monitoring"]
>;

type ActiveDownloadStart = Parameters<typeof addActiveDownload>[1];

export type LibraryPageResponse = InferResponseType<typeof libraryClient.$get, 200>;
export type LibraryHomeResponse = InferResponseType<typeof libraryClient.home.$get, 200>;
export type LibraryFavoritesResponse = InferResponseType<typeof libraryClient.favorites.$get, 200>;
export type ArtistsInLibrary = InferResponseType<typeof libraryMiscClient.lookup.batch.$post, 200>;

export type MonitoringResult = {
  monitored: boolean;
  albumId?: string;
  cancelledJobIds?: string[];
  cleanupFailed?: boolean;
};

export type CustomArtworkResult =
  | InferResponseType<(typeof libraryArtworkClient.artwork)[":kind"][":id"]["$put"], 200>
  | (InferResponseType<(typeof libraryArtworkClient.artwork)[":kind"][":id"]["$delete"], 200> & {
      updatedAt?: undefined;
    });

export const slowLibraryFetch = apiFetchWithin(90_000);

const mergeSignals = (
  callerSignal: AbortSignal | undefined,
  querySignal: AbortSignal | undefined,
) => {
  if (callerSignal && querySignal) return AbortSignal.any([callerSignal, querySignal]);
  return callerSignal || querySignal;
};

export const libraryPageParams = (options: LibraryPageOptions = {}) =>
  Object.fromEntries(
    Object.entries({
      kind: options.kind,
      page: options.page,
      pageSize: options.pageSize,
      query: options.query,
      genre: options.genre,
      status: options.status,
      sort: options.sort,
      direction: options.direction,
      artistId: options.artistId,
      albumId: options.albumId,
      favorite: options.favorite ? "true" : undefined,
      source: options.source || "all",
      // Tri-state: an explicit boolean forces the filter, while `undefined` omits
      // the param so the backend shows what can be played and what Aurral is fetching.
      availableOnly:
        options.availableOnly == null ? undefined : String(options.availableOnly === true),
    }).filter(
      (entry): entry is [string, string | number] =>
        entry[1] !== undefined && entry[1] !== null && entry[1] !== "",
    ),
  );

const asQuery = (params: Record<string, string | number>) =>
  Object.fromEntries(Object.entries(params).map(([key, value]) => [key, String(value)]));

const withAuthenticatedArtwork = <T extends object>(entity: T & ArtworkEntity): T =>
  entity && typeof entity === "object"
    ? {
        ...entity,
        ...(entity.coverUrl && { coverUrl: resolveAuthenticatedApiAssetUrl(entity.coverUrl) }),
        ...(entity.defaultCoverUrl && {
          defaultCoverUrl: resolveAuthenticatedApiAssetUrl(entity.defaultCoverUrl),
        }),
        ...(entity.artworkUrl && {
          artworkUrl: resolveAuthenticatedApiAssetUrl(entity.artworkUrl),
        }),
        ...(entity.customArtworkUrl && {
          customArtworkUrl: resolveAuthenticatedApiAssetUrl(entity.customArtworkUrl),
        }),
      }
    : entity;

const withAuthenticatedArtworkList = <T extends object>(entities: T[]) =>
  entities.map(withAuthenticatedArtwork);

const authenticatedCollections = <
  Artist extends object,
  Album extends object,
  Track extends object,
>(library: {
  artists?: Artist[];
  albums?: Album[];
  tracks?: Track[];
}) => ({
  ...(Array.isArray(library.artists) && { artists: withAuthenticatedArtworkList(library.artists) }),
  ...(Array.isArray(library.albums) && { albums: withAuthenticatedArtworkList(library.albums) }),
  ...(Array.isArray(library.tracks) && { tracks: withAuthenticatedArtworkList(library.tracks) }),
});

export async function fetchFavoritePage(
  query: InferRequestType<typeof libraryClient.favorites.page.$get>["query"],
  signal: AbortSignal,
) {
  const { pages, ...result } = await parseResponse(
    libraryClient.favorites.page.$get({ query }, { init: { signal } }),
  );
  return {
    ...result,
    pages: pages.map((page) => ({ ...page, ...authenticatedCollections(page) })),
  };
}

const withAuthenticatedLibraryArtwork = (library: LibraryPageResponse): LibraryPageResponse => ({
  ...library,
  ...authenticatedCollections(library),
});

const withAuthenticatedLibraryHomeArtwork = (home: LibraryHomeResponse): LibraryHomeResponse => ({
  ...home,
  ...authenticatedCollections(home),
});

export function peekPreloadedLibraryHome(source?: string): LibraryHomeResponse | null {
  const raw = peekBootLibraryHome(source || "");
  if (!raw || typeof raw !== "object" || !("rails" in raw)) return null;
  return withAuthenticatedLibraryHomeArtwork(raw);
}

export async function fetchLibraryHome(
  { source, limit }: { source?: string; limit?: number } = {},
  { signal }: SignalOptions = {},
): Promise<LibraryHomeResponse> {
  const normalizedSource = source || "";
  if (limit === undefined || limit === 20) {
    const preloaded = consumeBootLibraryHome(normalizedSource);
    const preloadedData = preloaded ? await preloaded : null;
    if (preloadedData && typeof preloadedData === "object" && "rails" in preloadedData) {
      return withAuthenticatedLibraryHomeArtwork(preloadedData);
    }
  }
  const query = {
    compact: "true",
    source: normalizedSource || "all",
    ...(limit !== undefined && { limit: String(limit) }),
  };
  return parseResponse(libraryClient.home.$get({ query }, { init: { signal } })).then(
    withAuthenticatedLibraryHomeArtwork,
  );
}

type LibraryPageKind = LibraryPageResponse["kind"];
type LibraryPageOf<Kind extends LibraryPageKind> = Extract<LibraryPageResponse, { kind: Kind }>;

export function fetchLibraryPage<Kind extends LibraryPageKind>(
  options: LibraryPageOptions & { kind: Kind },
  io?: SignalOptions,
): Promise<LibraryPageOf<Kind>>;
export function fetchLibraryPage(
  options?: LibraryPageOptions,
  io?: SignalOptions,
): Promise<LibraryPageResponse>;
export function fetchLibraryPage(
  options: LibraryPageOptions = {},
  { signal }: SignalOptions = {},
): Promise<LibraryPageResponse> {
  return parseResponse(
    libraryClient.$get(
      { query: { ...asQuery(libraryPageParams(options)), compact: "true" } },
      { init: { signal } },
    ),
  ).then(withAuthenticatedLibraryArtwork);
}

export function getLibraryPage<Kind extends LibraryPageKind>(
  options: LibraryPageOptions & { kind: Kind },
  io?: SignalOptions,
): Promise<LibraryPageOf<Kind>>;
export function getLibraryPage(
  options?: LibraryPageOptions,
  io?: SignalOptions,
): Promise<LibraryPageResponse>;
export function getLibraryPage(
  options: LibraryPageOptions = {},
  { signal }: SignalOptions = {},
): Promise<LibraryPageResponse> {
  const params = libraryPageParams(options);
  return queryClient.fetchQuery({
    queryKey: queryKeys.libraryPage(params),
    queryFn: ({ signal: querySignal }) =>
      fetchLibraryPage(options, { signal: mergeSignals(signal, querySignal) }),
    staleTime: 15_000,
  });
}

export const clearLibraryPageCache = () => {
  clearBootLibraryHome();
  clearBootResponses();
  bumpLibraryPageGeneration();
  return queryClient.removeQueries({
    queryKey: queryKeys.libraryPagePrefix,
    predicate: (query) => query.state.fetchStatus !== "fetching",
  });
};

export const invalidateLibraryViews = () => {
  clearLibraryPageCache();
  void queryClient.invalidateQueries({
    queryKey: queryKeys.libraryAlbumTracksPrefix,
    refetchType: "none",
  });
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.libraryPagePrefix }),
    queryClient.invalidateQueries({ queryKey: queryKeys.libraryViewPrefix }),
  ]);
};

const invalidateLibraryAfter = async <T>(request: Promise<T>): Promise<T> => {
  const result = await request;
  clearLibraryPageCache();
  void queryClient.invalidateQueries({ queryKey: queryKeys.libraryPrefix });
  return result;
};

export const updateLibraryArtistMbid = (artistId: string | number, mbid: string | null) =>
  invalidateLibraryAfter(
    parseResponse(
      libraryMatchesClient.artists[":id"].mbid.$put({
        param: { id: encodeURIComponent(artistId) },
        json: { mbid },
      }),
    ),
  );

export const fetchLibraryArtistMatches = (
  artistId: string | number,
  q: string,
  { signal }: SignalOptions,
) =>
  parseResponse(
    libraryMatchesClient.artists[":id"].matches.$get(
      { param: { id: encodeURIComponent(artistId) }, query: { q } },
      { init: { signal } },
    ),
  );

export const fetchLibraryAlbumMatches = (
  albumId: string | number,
  q: string,
  { signal }: SignalOptions,
) =>
  parseResponse(
    libraryMatchesClient.albums[":id"].matches.$get(
      { param: { id: encodeURIComponent(albumId) }, query: { q } },
      { init: { signal } },
    ),
  );

export const updateLibraryAlbumReleaseGroup = (albumId: string | number, mbid: string | null) =>
  invalidateLibraryAfter(
    parseResponse(
      libraryMatchesClient.albums[":id"]["release-group"].$put({
        param: { id: encodeURIComponent(albumId) },
        json: { mbid },
      }),
    ),
  );

export const fetchLibraryTrackMatches = (trackId: string | number, { signal }: SignalOptions) =>
  parseResponse(
    libraryMatchesClient.tracks[":id"].matches.$get(
      { param: { id: encodeURIComponent(trackId) } },
      { init: { signal } },
    ),
  );

export const updateLibraryTrackRecording = (trackId: string | number, mbid: string) =>
  invalidateLibraryAfter(
    parseResponse(
      libraryMatchesClient.tracks[":id"].recording.$put({
        param: { id: encodeURIComponent(trackId) },
        json: { mbid },
      }),
    ),
  );

export const getLibraryCustomArtworkUrl = (
  kind: "album" | "track",
  id: string | number,
  version: string | number = "current",
) =>
  buildAuthenticatedApiUrl(
    `/library/artwork/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`,
    { v: version },
  );

let latestLibraryFavorites: {
  generation: number;
  data: LibraryFavoritesResponse;
} | null = null;
let libraryFavoritesRefresh: Promise<unknown> | null = null;
let libraryFavoritesWrite: Promise<unknown> = Promise.resolve();

const fetchLibraryFavorites = ({ signal }: SignalOptions = {}) =>
  parseResponse(libraryClient.favorites.$get(undefined, { init: { signal } })).then((favorites) =>
    Object.hasOwn(favorites, "library")
      ? {
          ...favorites,
          library: { ...favorites.library, ...authenticatedCollections(favorites.library) },
        }
      : favorites,
  );

export const libraryFavoritesQueryOptions = queryOptions({
  queryKey: queryKeys.libraryFavorites,
  queryFn: ({ signal }) => fetchLibraryFavorites({ signal }),
  staleTime: 30_000,
});

export const trackFavoritesQuery = (userId: number | undefined, ids: string) =>
  queryOptions({
    queryKey: [...queryKeys.trackFavorites, userId, ids],
    enabled: userId != null && userId > 0 && ids.length > 0,
    staleTime: 30_000,
    queryFn: ({ signal }) =>
      parseResponse(libraryClient.favorites.tracks.$get({ query: { ids } }, { init: { signal } })),
  });

const waitForLibraryFavoritesRefresh = async () => {
  let waited = false;
  while (libraryFavoritesRefresh) {
    waited = true;
    const pending = libraryFavoritesRefresh;
    await pending;
  }
  return waited;
};

export const getLibraryFavorites = async ({ signal }: SignalOptions = {}) => {
  const generation = getLibraryFavoritesGeneration();
  const data = await queryClient.fetchQuery({
    queryKey: queryKeys.libraryFavorites,
    queryFn: ({ signal: querySignal }) =>
      fetchLibraryFavorites({ signal: mergeSignals(signal, querySignal) }),
    staleTime: 30_000,
  });
  const waitedForRefresh = await waitForLibraryFavoritesRefresh();
  const currentGeneration = getLibraryFavoritesGeneration();
  if (generation === currentGeneration && !waitedForRefresh) return data;
  const latest =
    latestLibraryFavorites?.generation === currentGeneration ? latestLibraryFavorites.data : null;
  const repaired = latest || queryClient.getQueryData(queryKeys.libraryFavorites) || data;
  queryClient.setQueryData(queryKeys.libraryFavorites, repaired);
  return repaired;
};

export const clearLibraryFavoritesCache = () => {
  bumpLibraryFavoritesGeneration();
  latestLibraryFavorites = null;
};

const writeLibraryFavorites = <T>(send: () => Promise<T>): Promise<T> => {
  const generation = bumpLibraryFavoritesGeneration();
  const write = libraryFavoritesWrite.then(async () => {
    try {
      const data = await send();
      void queryClient.invalidateQueries({ queryKey: queryKeys.trackFavorites });
      void queryClient.invalidateQueries({ queryKey: queryKeys.catalogFavorites });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.libraryView({ section: "favorites" }),
      });
      if (generation !== getLibraryFavoritesGeneration()) return data;
      try {
        const refreshed = await fetchLibraryFavorites();
        if (generation !== getLibraryFavoritesGeneration()) return data;
        latestLibraryFavorites = { generation, data: refreshed };
        queryClient.setQueryData(queryKeys.libraryFavorites, refreshed);
      } catch {
        if (generation === getLibraryFavoritesGeneration()) {
          latestLibraryFavorites = null;
          queryClient.invalidateQueries({ queryKey: queryKeys.libraryFavorites });
        }
      }
      return data;
    } catch (error) {
      if (generation === getLibraryFavoritesGeneration()) {
        latestLibraryFavorites = null;
      }
      throw error;
    } finally {
      clearLibraryPageCache();
    }
  });
  const pending = write.catch(() => {});
  libraryFavoritesWrite = pending;
  libraryFavoritesRefresh = pending;
  pending.then(() => {
    if (libraryFavoritesRefresh === pending) libraryFavoritesRefresh = null;
  });
  return write;
};

const FAVORITES_BATCH_SIZE = 100;

const postLibraryFavorites = (ids: string[], starred: boolean) =>
  parseResponse(libraryClient.favorites.$post({ json: { ids, starred } }));

export const updateLibraryFavorites = (
  ids: string[],
  starred: boolean,
  options?: { onApplied?: (changedIds: string[]) => void },
): Promise<WithAbsentKeys<Awaited<ReturnType<typeof postLibraryFavorites>>>> =>
  writeLibraryFavorites(async () => {
    if (ids.length <= FAVORITES_BATCH_SIZE) {
      const result = await postLibraryFavorites(ids, starred);
      options?.onApplied?.(Array.isArray(result.changedIds) ? result.changedIds : ids);
      return result;
    }
    const changedIds: string[] = [];
    const removed: { id: string; starredAt: number }[] = [];
    for (let offset = 0; offset < ids.length; offset += FAVORITES_BATCH_SIZE) {
      const batch = ids.slice(offset, offset + FAVORITES_BATCH_SIZE);
      const result = await postLibraryFavorites(batch, starred);
      const applied = Array.isArray(result.changedIds) ? result.changedIds : batch;
      changedIds.push(...applied);
      options?.onApplied?.(applied);
      if (Array.isArray(result.removed)) removed.push(...result.removed);
    }
    return { changedIds, removed: removed.length > 0 ? removed : undefined };
  });

export const restoreLibraryFavorites = (
  favorites: NonNullable<
    InferRequestType<typeof libraryClient.favorites.restore.$post>["json"]["favorites"]
  >,
) =>
  writeLibraryFavorites(() =>
    parseResponse(libraryClient.favorites.restore.$post({ json: { favorites } })),
  );

const fetchLibraryArtist = (mbid: string | null, { signal }: SignalOptions = {}) =>
  parseResponse(
    libraryArtistsClient.artists[":mbid"].$get(
      { param: { mbid: encodeURIComponent(String(mbid)) } },
      { init: { signal } },
    ),
  );

export type LibraryArtist = Awaited<ReturnType<typeof fetchLibraryArtist>>;

const fetchLibraryArtistLookup = (
  mbid: string | null | undefined,
  { signal, artistName }: SignalOptions & { artistName?: string | null } = {},
) =>
  parseResponse(
    libraryMiscClient.lookup[":mbid"].$get(
      {
        param: { mbid: encodeURIComponent(String(mbid)) },
        query: artistName?.trim() ? { artistName: artistName.trim() } : {},
      },
      { init: { signal } },
    ),
  );

export const fetchLibraryArtistAppearances = (
  artistId: string | number,
  { signal }: SignalOptions = {},
) =>
  parseResponse(
    libraryClient.artists[":artistId"].appearances.$get(
      { param: { artistId: encodeURIComponent(String(artistId)) } },
      { init: { signal } },
    ),
  );

export const lookupArtistInLibrary = (
  mbid: string | null | undefined,
  {
    signal,
    bypassCache = false,
    artistName,
  }: SignalOptions & { bypassCache?: boolean; artistName?: string | null } = {},
) => {
  if (signal && !bypassCache) return fetchLibraryArtistLookup(mbid, { signal, artistName });
  return queryClient.fetchQuery({
    queryKey: queryKeys.libraryLookupDetails(mbid),
    queryFn: ({ signal: querySignal }) =>
      fetchLibraryArtistLookup(mbid, { signal: querySignal, artistName }),
    staleTime: bypassCache ? 0 : 15_000,
  });
};

export const readLibraryLookupCache = (mbids: string[] | null | undefined) => {
  const result: ArtistsInLibrary = {};
  if (!Array.isArray(mbids)) return result;
  mbids.forEach((id) => {
    const value = queryClient.getQueryData<boolean>(queryKeys.libraryLookup(id));
    if (value !== undefined) result[id] = value;
  });
  return result;
};

const writeLibraryLookupCache = (lookup: ArtistsInLibrary) => {
  Object.entries(lookup).forEach(([id, value]) => {
    queryClient.setQueryData(queryKeys.libraryLookup(id), value);
  });
};

const LIBRARY_LOOKUP_BATCH_SIZE = 100;

export const libraryLookupBatchQuery = (mbids: string[] | null | undefined) => {
  const ids = [...new Set((Array.isArray(mbids) ? mbids : []).filter(Boolean))].sort();
  return {
    queryKey: queryKeys.libraryLookupBatch(ids),
    queryFn: async ({ signal }: { signal?: AbortSignal }) => {
      const lookup: ArtistsInLibrary = {};
      for (let index = 0; index < ids.length; index += LIBRARY_LOOKUP_BATCH_SIZE) {
        Object.assign(
          lookup,
          await parseResponse(
            libraryMiscClient.lookup.batch.$post(
              { json: { mbids: ids.slice(index, index + LIBRARY_LOOKUP_BATCH_SIZE) } },
              { init: { signal } },
            ),
          ),
        );
      }
      writeLibraryLookupCache(lookup);
      return lookup;
    },
    staleTime: 60_000,
  };
};

const fetchAlbumsInLibrary = (mbids: string[], signal: AbortSignal | undefined) =>
  parseResponse(
    libraryMiscClient.albums.lookup.batch.$post({ json: { mbids } }, { init: { signal } }),
  );

type AlbumsInLibrary = Awaited<ReturnType<typeof fetchAlbumsInLibrary>>;

export const libraryAlbumLookupQuery = (ids: string[]) =>
  queryOptions({
    queryKey: queryKeys.libraryAlbumLookup(ids),
    queryFn: ({ signal }) => fetchAlbumsInLibrary(ids, signal),
    staleTime: 15_000,
  });

export const lookupAlbumsInLibraryBatch = (
  mbids: (string | null | undefined)[] | null | undefined,
  { signal, bypassCache = false }: SignalOptions & { bypassCache?: boolean } = {},
) => {
  const ids = [
    ...new Set((Array.isArray(mbids) ? mbids : []).filter((mbid): mbid is string => Boolean(mbid))),
  ].sort();
  if (!ids.length) return Promise.resolve<AlbumsInLibrary>({});
  if (bypassCache) return fetchAlbumsInLibrary(ids, signal);
  return queryClient.fetchQuery(libraryAlbumLookupQuery(ids));
};

export const refreshActiveDownloads = () =>
  queryClient.invalidateQueries({ queryKey: queryKeys.activeDownloads });

const markDownloadStarted = (started: ActiveDownloadStart) => {
  queryClient.setQueryData<ActiveDownloads>(queryKeys.activeDownloads, (current) =>
    addActiveDownload(current, started),
  );
  void refreshActiveDownloads();
};

const refreshActiveDownloadsAfter = async <T>(request: Promise<T>): Promise<T> => {
  try {
    return await request;
  } finally {
    void refreshActiveDownloads();
  }
};

type AlbumRequestPayload = {
  albumMbid: string;
  albumName: string | null | undefined;
  artistMbid?: string | null;
  artistName?: string | null;
  releaseMbid?: string | null;
};

const postAlbumRequest = (payload: AlbumRequestPayload) =>
  parseResponse(
    libraryAlbumsClient.albums.request.$post({ json: payload }, { fetch: slowLibraryFetch }),
  );

type WithAbsentAlbumKeys<T> = {
  [Key in keyof T]: Key extends "album" ? WithAbsentKeys<T[Key]> : T[Key];
};

export type AlbumRequestResult = WithAbsentKeys<
  WithAbsentAlbumKeys<Awaited<ReturnType<typeof postAlbumRequest>>>
>;

export const requestAlbumFromSearch = async (
  payload: AlbumRequestPayload,
): Promise<AlbumRequestResult> => {
  const started = { albumMbid: payload.albumMbid, artistMbid: payload.artistMbid };
  const previous = queryClient.getQueryData(queryKeys.activeDownloads);
  const optimistic = queryClient.setQueryData<ActiveDownloads>(
    queryKeys.activeDownloads,
    (current) => addActiveDownload(current, started),
  );
  try {
    const result = await postAlbumRequest(payload);
    if (result.status === "available") {
      void refreshActiveDownloads();
    } else {
      markDownloadStarted(started);
    }
    return result;
  } catch (error) {
    if (queryClient.getQueryData(queryKeys.activeDownloads) === optimistic) {
      queryClient.setQueryData(
        queryKeys.activeDownloads,
        previous ?? normalizeActiveDownloads(previous),
      );
    }
    void refreshActiveDownloads();
    throw error;
  }
};

export const updateLibraryArtist = (
  mbid: string,
  data: { monitoring?: ArtistMonitoringInput; artistName?: string },
) =>
  refreshActiveDownloadsAfter(
    parseResponse(
      libraryArtistsClient.artists[":mbid"].$put({
        param: { mbid: encodeURIComponent(mbid) },
        json: data,
      }),
    ),
  );

const postTrackDownload = (track: Parameters<typeof requestLibraryTrack>[0]) =>
  parseResponse(libraryDownloadsClient.downloads.track.$post({ json: track }));

export const prepareTrackDownload = (track: Parameters<typeof requestLibraryTrack>[0]) =>
  libraryDownloadsClient.downloads.track.prepare.$post({ json: track }).catch(() => undefined);

export const downloadTrackToLibrary = async (
  track: Parameters<typeof requestLibraryTrack>[0],
): Promise<WithAbsentKeys<Awaited<ReturnType<typeof postTrackDownload>>>> => {
  const result = await postTrackDownload(track);
  if (result.queued) {
    markDownloadStarted({
      track: {
        mbid: track.trackMbid || null,
        albumMbid: track.albumMbid,
        albumName: track.albumName,
        artistName: track.artistName,
        trackName: track.trackName,
      },
    });
  } else {
    void refreshActiveDownloads();
  }
  return result;
};

export const getLibraryTrackReplacementJob = (
  trackId: string | number,
  { albumId }: { albumId?: string | number } = {},
) =>
  parseResponse(
    libraryDownloadsClient.downloads.tracks[":trackId"]["replacement-job"].$post({
      param: { trackId: encodeURIComponent(trackId) },
      json: { albumId },
    }),
  );

export const reSearchLibraryAlbum = (albumId: string | number) =>
  refreshActiveDownloadsAfter(
    parseResponse(
      libraryDownloadsClient.albums[":albumId"].research.$post({
        param: { albumId: encodeURIComponent(albumId) },
      }),
    ),
  );

export const reSearchLibraryTrack = (
  trackId: string | number,
  { albumId }: { albumId?: string | number } = {},
) =>
  refreshActiveDownloadsAfter(
    parseResponse(
      libraryDownloadsClient.downloads.tracks[":trackId"].research.$post({
        param: { trackId: encodeURIComponent(trackId) },
        json: { albumId },
      }),
    ),
  );

const fetchDownloadStatus = (ids: string[], signal: AbortSignal | undefined) =>
  parseResponse(
    libraryDownloadsClient.downloads.status.$get(
      { query: { albumIds: ids.join(",") } },
      { init: { signal } },
    ),
  );

export const getDownloadStatus = async (
  albumIds: string | null | undefined | (string | null | undefined)[],
  { signal, bypassCache = false }: SignalOptions & { bypassCache?: boolean } = {},
) => {
  const ids = [
    ...new Set(
      (Array.isArray(albumIds) ? albumIds : [albumIds]).filter((id): id is string => Boolean(id)),
    ),
  ].sort();
  if (!ids.length) return {};
  if (bypassCache) return fetchDownloadStatus(ids, signal);
  return queryClient.fetchQuery({
    queryKey: queryKeys.downloadStatus(ids),
    queryFn: ({ signal: querySignal }) => fetchDownloadStatus(ids, querySignal),
    staleTime: 4_000,
  });
};

export const cancelAlbum = (albumId: string | number) =>
  refreshActiveDownloadsAfter(
    parseResponse(
      libraryAlbumsClient.albums[":albumId"].cancel.$post({
        param: { albumId: encodeURIComponent(albumId) },
      }),
    ),
  );

export const setAlbumEdition = (albumId: string | number, releaseMbid: string) =>
  parseResponse(
    libraryAlbumsClient.albums[":albumId"].edition.$put({
      param: { albumId: encodeURIComponent(albumId) },
      json: { releaseMbid },
    }),
  );

export const refreshLibraryAlbumTags = (albumId: string | number) =>
  parseResponse(
    libraryAlbumsClient.albums[":albumId"]["refresh-tags"].$post({
      param: { albumId: encodeURIComponent(albumId) },
    }),
  );

export const refreshLibraryArtistTags = (artistId: string | number) =>
  parseResponse(
    libraryArtistsClient.artists[":mbid"]["refresh-tags"].$post({
      param: { mbid: encodeURIComponent(artistId) },
    }),
  );

export const setAlbumMonitoring = (
  albumId: string | number,
  monitored: boolean,
): Promise<MonitoringResult> =>
  refreshActiveDownloadsAfter(
    parseResponse(
      libraryAlbumsClient.albums[":albumId"].$put({
        param: { albumId: encodeURIComponent(albumId) },
        json: { monitored },
      }),
    ),
  );

export const setTrackMonitoring = async (
  trackId: string | number,
  monitored: boolean,
  albumId?: string | number | null,
): Promise<MonitoringResult> => {
  const result = await refreshActiveDownloadsAfter(
    parseResponse(
      libraryTracksClient.tracks[":trackId"].$put({
        param: { trackId: encodeURIComponent(trackId) },
        json: {
          monitored,
          ...(albumId != null && String(albumId).trim() !== "" && { albumId }),
        },
      }),
    ),
  );
  if (!("monitored" in result)) throw new Error("Could not update whether you watch this track");
  return result;
};
