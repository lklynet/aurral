import { QueryClient, type QueryKey } from "@tanstack/react-query";
import type { ShelfScope } from "../../lib/browsePlaylists.ts";

type MaybeId = string | number | null | undefined;
type MaybeText = string | null | undefined;
type LibraryViewOptions = {
  type?: string;
  userId?: number;
  preview?: boolean;
  section?: string;
  pageIndex?: number;
  query?: string;
  genre?: string;
  status?: string | null;
  artist?: string;
  sort?: string;
  direction?: string;
  albumId?: MaybeId;
  artistId?: MaybeId;
};

const LIBRARY_PAGE_QUERY_KEY: QueryKey = ["library", "page"];
const LIBRARY_VIEW_QUERY_KEY = ["library", "view"] as const;
const LIBRARY_ALBUM_TRACKS_QUERY_KEY = ["library", "tracks"];
let libraryPageGeneration = 0;
let libraryFavoritesGeneration = 0;

export const bumpLibraryPageGeneration = () => {
  libraryPageGeneration += 1;
};

export const getLibraryFavoritesGeneration = () => libraryFavoritesGeneration;

export const bumpLibraryFavoritesGeneration = () => {
  libraryFavoritesGeneration += 1;
  return libraryFavoritesGeneration;
};

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      gcTime: typeof window === "undefined" ? Infinity : 5 * 60 * 1000,
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
      retry: 0,
      staleTime: 30 * 1000,
    },
  },
});

const discoveryPlaylists = ["discovery", "playlists"] as const;

export const queryKeys = {
  authBootstrap: ["auth", "bootstrap"],
  discovery: (userId: MaybeId): QueryKey => ["discovery", "home", userId || null],
  discoveryStatusPrefix: ["discovery", "status"],
  discoveryPlaylists,
  discoveryStatus: (userId: MaybeId): QueryKey => ["discovery", "status", userId || null],
  playlistShelf: (userId: MaybeId, scope?: ShelfScope, category?: string): QueryKey =>
    scope
      ? [...discoveryPlaylists, "shelf", userId || null, scope, ...(category ? [category] : [])]
      : [...discoveryPlaylists, "shelf", userId || null],
  listenBrainz: (userId: MaybeId): QueryKey => [
    ...discoveryPlaylists,
    "listenbrainz",
    userId || null,
  ],
  communityPlaylists: (userId: MaybeId): QueryKey => [
    ...discoveryPlaylists,
    "community",
    userId || null,
  ],
  madeForYou: (userId: MaybeId): QueryKey => [
    ...discoveryPlaylists,
    "made-for-you",
    userId || null,
  ],
  browsePlaylist: (userId: MaybeId, provider: string, playlistId: MaybeId): QueryKey => [
    ...discoveryPlaylists,
    "playlist",
    userId || null,
    provider,
    playlistId,
  ],
  trendingPrefix: ["discovery", "trending"],
  trendingCharts: (userId: MaybeId): QueryKey => [
    "discovery",
    "trending",
    "charts",
    userId || null,
  ],
  trendingGenre: (genreId: MaybeId): QueryKey => ["discovery", "trending", "genre", genreId],
  appHealth: ["app", "health"],
  appSettings: ["settings", "app"],
  playlistFileSettings: ["settings", "playlist-files"],
  downloadClientSettings: ["settings", "download-clients"],
  managedSlskd: ["settings", "slskd-managed"],
  activityRequests: (userId: MaybeId): QueryKey => ["activity", "requests", userId || null],
  shareLinks: (userId: MaybeId): QueryKey => ["share-links", userId || null],
  lyrics: (track: Record<string, string | undefined>): QueryKey => ["lyrics", track],
  trackPulse: (lookup: Record<string, string | undefined> | null): QueryKey => [
    "track-pulse",
    lookup,
  ],
  listeningHistory: (userId: MaybeId): QueryKey => ["auth", "listening-history", userId || null],
  libraryPrefix: ["library"],
  catalogFavorites: ["library", "catalog-favorites"],
  libraryFavorites: ["library", "favorites"],
  trackFavorites: ["library", "favorites", "tracks"],
  libraryAlbumsPrefix: ["library", "albums"],
  libraryArtist: (mbid: MaybeText): QueryKey => ["library", "artist", mbid || null],
  libraryArtistAppearances: (artistId: MaybeId): QueryKey => [
    "library",
    "artist-appearances",
    artistId ? String(artistId) : null,
  ],
  libraryMatches: (
    kind: "artist" | "album" | "track",
    id: string | number,
    query: string,
  ): QueryKey => ["library", "matches", kind, id, query],
  artistMonitoring: (mbid: MaybeText): QueryKey => [
    "library",
    "artist",
    mbid || null,
    "monitoring",
  ],
  monitoringDefaults: ["library", "monitoring", "defaults"],
  monitoringExclusionsPrefix: ["library", "monitoring", "exclusions"],
  monitoringExclusions: (artistMbid: MaybeText): QueryKey => [
    "library",
    "monitoring",
    "exclusions",
    artistMbid || null,
  ],
  libraryLookupDetails: (mbid: MaybeText): QueryKey => ["library", "lookup-details", mbid || null],
  libraryView: (
    options: LibraryViewOptions,
  ): readonly [...typeof LIBRARY_VIEW_QUERY_KEY, LibraryViewOptions] => [
    ...LIBRARY_VIEW_QUERY_KEY,
    options,
  ],
  libraryLookup: (id: string): QueryKey => ["library", "lookup", id],
  libraryLookupBatch: (ids: string[]): QueryKey => ["library", "lookup-batch", [...ids].sort()],
  readyDownload: (jobId: string | null) => ["library", "ready-download", jobId] as const,
  libraryViewPrefix: LIBRARY_VIEW_QUERY_KEY,
  libraryPagePrefix: LIBRARY_PAGE_QUERY_KEY,
  libraryPage: (options: unknown): QueryKey => [
    ...LIBRARY_PAGE_QUERY_KEY,
    libraryPageGeneration,
    options,
  ],
  libraryAlbumLookup: (ids: MaybeText[]): QueryKey => ["library", "album-lookup", [...ids].sort()],
  libraryAlbumLookupPrefix: ["library", "album-lookup"],
  libraryAlbumTracksPrefix: LIBRARY_ALBUM_TRACKS_QUERY_KEY,
  libraryAlbumTracks: (albumId: string, releaseGroupMbid: MaybeText): QueryKey => [
    ...LIBRARY_ALBUM_TRACKS_QUERY_KEY,
    albumId,
    releaseGroupMbid || null,
  ],
  nearbyShows: (userId: MaybeId): QueryKey => ["shows", "nearby", userId],
  releases: (): QueryKey => ["library", "releases"],
  releaseFeed: (userId: MaybeId, when: string): QueryKey => [
    "library",
    "releases",
    when,
    userId || null,
  ],
  playlistStatus: ["playlists", "status"],
  playlistRecommendations: ["playlist-recommendations"],
  playlistsContaining: (track: object | null): QueryKey => ["playlists", "containing", track],
  flowTemplates: (userId: MaybeId): QueryKey => ["playlists", "flow-templates", userId || null],
  playlistJobs: (flowId?: MaybeId): QueryKey => ["playlists", "jobs", flowId || "all"],
  wantedJobs: ["playlists", "wanted"],
  playlistArtworkRevisions: ["playlists", "artwork-revisions"],
  playlistImportPrefix: (source: string): QueryKey => ["playlists", "import", source],
  spotifyImportStatus: ["playlists", "spotify-import-status"],
  playlistImportList: (source: string, username?: MaybeText): QueryKey => [
    "playlists",
    "import",
    source,
    "playlists",
    username || null,
  ],
  playlistImportPreview: (source: string, playlistId: MaybeId, options: unknown): QueryKey => [
    "playlists",
    "import",
    source,
    "preview",
    playlistId || null,
    options,
  ],
  artistCover: (mbid: MaybeText): QueryKey => ["artists", "cover", mbid || null],
  releaseGroupDetails: (id: MaybeText): QueryKey => ["artists", "release-group", id],
  releaseGroupTracks: (id: MaybeText, release: MaybeText = null): QueryKey => [
    "artists",
    "release-group-tracks",
    id,
    release || null,
  ],
  releaseGroupEditions: (id: MaybeText): QueryKey => ["artists", "release-group-editions", id],
  releaseGroupPreviews: (id: MaybeText, hints: unknown): QueryKey => [
    "artists",
    "release-group-previews",
    id,
    hints,
  ],
  artistDetails: (
    mbid: MaybeText,
    options: {
      artistName?: string;
      mode?: string;
      releaseTypes?: string[];
      appearsOnLimit?: number;
    } = {},
  ): QueryKey => [
    "artists",
    "details",
    mbid || null,
    options.artistName || "",
    options.mode || "",
    Array.isArray(options.releaseTypes) ? options.releaseTypes : [],
    options.appearsOnLimit || null,
  ],
  artistDetailsPrefix: ["artists", "details"],
  artistOverrides: (mbid: MaybeText): QueryKey => ["artists", "overrides", mbid || null],
  artistSimilar: (mbid: MaybeText, artistName: MaybeText, limit: number): QueryKey => [
    "artists",
    "similar",
    mbid || null,
    artistName || "",
    limit,
  ],
  artistSimilarPrefix: ["artists", "similar"],
  artistAppearsOn: (mbid: MaybeText): QueryKey => ["artists", "appears-on", mbid || null],
  artistArchive: (
    mbid: MaybeText,
    options?: { q: string; page: number; size: number; sort: string; dir: string },
  ): QueryKey => ["artists", "archive", mbid || null, ...(options ? [options] : [])],
  artistPlaylists: (mbid: MaybeText, artistName: MaybeText): QueryKey => [
    ...discoveryPlaylists,
    "artist",
    mbid || null,
    artistName || "",
  ],
  artistPlaylistsPrefix: [...discoveryPlaylists, "artist"],
  artistShows: (mbid?: MaybeText): QueryKey => ["artists", "shows", ...(mbid ? [mbid] : [])],
  artistListening: (mbid: MaybeText, artistName: MaybeText): QueryKey => [
    "artists",
    "listening",
    mbid || null,
    artistName || "",
  ],
  activeDownloads: ["downloads", "active"],
  downloadStatus: (ids: MaybeId[]): QueryKey => ["library", "download-status", [...ids].sort()],
  albumStatus: (albumId: MaybeId): QueryKey => ["library", "aurral-album-status", String(albumId)],
  searchCatalog: (query: string, scope: string, options: unknown): QueryKey => [
    "search",
    scope,
    query,
    options,
  ],
  searchUnified: (query: string, limit: number, musicbrainz?: string): QueryKey =>
    musicbrainz
      ? ["search", "unified", query, limit, musicbrainz]
      : ["search", "unified", query, limit],
  searchLibrary: (query: string, limit: number): QueryKey => ["search", "library", query, limit],
  searchPlaylists: (query: string): QueryKey => [...discoveryPlaylists, "search", query],
  searchLabels: (query: string): QueryKey => ["search", "labels", query],
  labelPrefix: ["label"],
  labelDetail: (mbid: MaybeText, type: string, sort: string): QueryKey => [
    "label",
    mbid || null,
    type || "all",
    sort || "dateDesc",
  ],
  storageHealth: ["settings", "storage-health"],
  supporter: (userId: MaybeId) => ["settings", "supporter", userId],
  settingsTasks: ["settings", "tasks"],
  logsRoot: ["settings", "logs"],
  logProblems: ["settings", "logs", "problems"],
  logTriageKeys: ["settings", "logs", "triage-keys"],
  logs: (filters: Record<string, string>): QueryKey => ["settings", "logs", "lines", filters],
  prowlarrIndexers: ["settings", "prowlarr-indexers"],
  tasteFeedback: (userId: MaybeId): QueryKey => ["discovery", "feedback", userId],
  exploreArtists: (userId: MaybeId): QueryKey => ["discovery", "explore", userId],
  blockedTags: (userId: MaybeId): QueryKey => ["discovery", "blocked-tags", userId],
  spotifyHistory: (userId: MaybeId): QueryKey => ["discovery", "spotify-history", userId],
  scrobbleStatus: ["scrobbling", "status"],
  historyServers: (userId: MaybeId): QueryKey => ["history-servers", userId || null],
  plex: (userId: MaybeId): QueryKey => ["plex", userId || null],
  plugins: ["settings", "plugins"],
  pluginCatalog: ["settings", "plugins", "catalog"],
  pluginDevKeys: ["settings", "plugins", "dev-keys"],
  pluginImportLists: ["plugins", "import-lists"],
  pluginActions: (userId: MaybeId): QueryKey => ["plugins", "actions", userId || null],
  pluginAlbumGroups: (albumId: MaybeId): QueryKey => ["plugins", "album-groups", albumId || null],
  pluginPage: (userId: MaybeId, pluginId: string, page: string): QueryKey => [
    "plugins",
    "page",
    userId || null,
    pluginId,
    page,
  ],
  pluginSections: (userId: MaybeId, placement: string, targetKey: string): QueryKey => [
    "plugins",
    "sections",
    userId || null,
    placement,
    targetKey,
  ],
  pluginSearch: (userId: MaybeId, query: string): QueryKey => [
    "plugins",
    "search",
    userId || null,
    query,
  ],
  pluginPersonal: (userId: MaybeId): QueryKey => ["plugins", "personal", userId || null],
  apiKey: ["auth", "api-key"],
  myApiKey: (userId: MaybeId): QueryKey => ["users", "me", "api-key", userId || null],
  myBlend: (userId: MaybeId): QueryKey => ["users", "me", "blend", userId || null],
  phoneSignInCode: ["auth", "phone-sign-in-code"],
  desktopNetworkAddress: ["desktop", "network-address"],
  mySessions: (userId: MaybeId): QueryKey => ["auth", "sessions", userId || null],
  playlistPeople: (playlistId: string, memberIds: number[]): QueryKey => [
    "playlists",
    "people",
    playlistId,
    memberIds,
  ],
  myPlaylistOrder: (userId: MaybeId): QueryKey => ["users", "me", "playlist-order", userId || null],
  myIdentities: (userId: MaybeId): QueryKey => ["auth", "identities", userId || null],
  hubLink: (userId: MaybeId): QueryKey => ["hub-link", userId || null],
  connectStatus: ["settings", "connect"],
  ownShareOrigin: ["settings", "own-share-origin"],
  connectBackup: ["settings", "connect", "backup"],
  connectAccount: (userId: MaybeId): QueryKey => ["settings", "connect", "account", userId || null],
  publicPlaylists: (userId: MaybeId): QueryKey => ["hub-link", "public", userId || null],
  tasteExclusions: (userId: MaybeId): QueryKey => ["taste-exclusions", userId || null],
  friends: (userId: MaybeId): QueryKey => ["hub-link", "friends", userId || null],
  hubProfiles: (userId: MaybeId): QueryKey => ["hub-link", "profiles", userId || null],
  hubProfile: (userId: MaybeId, handle: string): QueryKey => [
    ...queryKeys.hubProfiles(userId),
    handle,
  ],
  people: (userId: MaybeId): QueryKey => ["people", userId || null],
  person: (userId: MaybeId, username: string, range = "30d"): QueryKey => [
    "people",
    userId || null,
    username,
    range,
  ],
  poolStats: (): QueryKey => ["people", "pool-stats"],
  manualMissingSearchSources: (jobId: MaybeId, mode: string, playlistId: MaybeId): QueryKey => [
    "playlists",
    "manual-search-sources",
    jobId || null,
    mode,
    playlistId || null,
  ],
  users: ["auth", "users"],
};
