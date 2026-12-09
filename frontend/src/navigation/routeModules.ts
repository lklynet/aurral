export type TrackedModule<T> = (() => Promise<T>) & {
  isLoaded: () => boolean;
  getResolved: () => T | null;
};

const trackLoad = <T>(load: () => Promise<T>): TrackedModule<T> => {
  let loaded = false;
  let resolved: T | null = null;
  let inflight: Promise<T> | null = null;
  return Object.assign(
    () => {
      if (resolved) return Promise.resolve(resolved);
      if (!inflight) {
        inflight = load()
          .then((module) => {
            loaded = true;
            resolved = module;
            return module;
          })
          .catch((error) => {
            inflight = null;
            throw error;
          });
      }
      return inflight;
    },
    {
      isLoaded: () => loaded,
      getResolved: () => resolved,
    },
  );
};

export const routeModules = {
  wrapped: trackLoad(() => import("../pages/WrappedPage")),
  friend: trackLoad(() => import("../pages/FriendPage")),
  person: trackLoad(() => import("../pages/PersonPage")),
  search: trackLoad(() => import("../pages/SearchResultsPage")),
  discover: trackLoad(() => import("../pages/DiscoverPage")),
  shows: trackLoad(() => import("../pages/ShowsPage")),
  library: trackLoad(() => import("../pages/LibraryPage")),
  artist: trackLoad(() => import("../pages/ArtistDetails/ArtistDetailsPage")),
  artistReleases: trackLoad(() => import("../pages/ArtistDetails/ArtistReleaseListPage")),
  album: trackLoad(() => import("../pages/album/AlbumPage")),
  label: trackLoad(() => import("../pages/LabelPage")),
  activity: trackLoad(() => import("../pages/ActivityPage")),
  playlists: trackLoad(() => import("../pages/playlists/PlaylistsPage")),
  playlist: trackLoad(() => import("../pages/playlists/PlaylistDetailPage")),
  flows: trackLoad(() => import("../pages/playlists/FlowsPage")),
  flow: trackLoad(() => import("../pages/playlists/FlowDetailPage")),
  playlistRedirect: trackLoad(() => import("../pages/playlists/PlaylistRedirect")),
  discoverPlaylists: trackLoad(() => import("../pages/DiscoverPlaylistsPage")),
  discoverPlaylistCategory: trackLoad(() => import("../pages/DiscoverPlaylistCategoryPage")),
  browsePlaylist: trackLoad(() => import("../pages/BrowsePlaylistDetailPage")),
  news: trackLoad(() => import("../pages/NewsPage")),
  releases: trackLoad(() => import("../pages/ReleasesPage")),
  recommended: trackLoad(() => import("../pages/RecommendedPage")),
  trending: trackLoad(() => import("../pages/TrendingPage")),
  trendingGenre: trackLoad(() => import("../pages/TrendingGenrePage")),
  resolveLink: trackLoad(() => import("../pages/ResolveLinkPage")),
  shareImport: trackLoad(() => import("../pages/ShareImportPage")),
};
