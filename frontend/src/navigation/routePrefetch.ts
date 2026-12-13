import { matchPath, type Params } from "react-router";
import type { FetchQueryOptions, QueryKey } from "@tanstack/react-query";
import { queryClient } from "../queryClient.ts";
import { canPrefetchInBackground } from "../utils/requestScheduling.ts";
import { routeModules } from "./routeModules.ts";
import { parseAlbumRef } from "../../../lib/albumPath.ts";
import { syncedPlaylistLookup } from "./playlistPaths.ts";
import { isBrowseProvider } from "../../../lib/browsePlaylists.ts";

const loadQueryOptions = () => import("../queryOptions.ts");

const FAILURE_COOLDOWN_MS = 30_000;

type RouteContext = {
  userId: number | null;
  canAccessPlaylists?: boolean;
  search: URLSearchParams;
};

const prefetchable = <TData, TKey extends QueryKey>(
  options: FetchQueryOptions<TData, Error, TData, TKey> & { enabled?: unknown },
) => ({
  queryKey: options.queryKey,
  enabled: options.enabled,
  prefetch: () => queryClient.prefetchQuery(options),
});

const libraryView = async (
  view: { albumId?: string; artistId?: string; section?: string },
  { search, userId }: RouteContext,
) => {
  if (search.get("preview") === "1") return [];
  const { libraryListParams, libraryViewQueryOptions, readLibraryChoice, resolveLibrarySection } =
    await import("../utils/libraryViewQuery.ts");
  const { albumId, artistId } = view;
  if (albumId || artistId) return [prefetchable(libraryViewQueryOptions({ albumId, artistId }))];
  const section = resolveLibrarySection(view.section);
  const { sort, direction, pageIndex, pageSize, artist, status } = libraryListParams(
    section,
    search,
    readLibraryChoice(userId, "sort", section),
  );
  return [
    prefetchable(
      libraryViewQueryOptions({
        section,
        pageIndex,
        pageSize,
        sort,
        direction,
        query: (search.get("q") || "").trim().toLocaleLowerCase(),
        genre: search.get("genre") || "",
        status,
        artist,
      }),
    ),
  ];
};

const ROUTES = [
  { path: "/", module: routeModules.discover },
  { path: "/discover/explore", module: routeModules.discoverPlaylists },
  { path: "/discover/explore/:categoryId", module: routeModules.discoverPlaylistCategory },
  {
    path: "/discover/playlists/:provider/:playlistId",
    module: routeModules.browsePlaylist,
    queries: async (
      { provider, playlistId }: Params<string>,
      { userId, canAccessPlaylists }: RouteContext,
    ) => {
      if (!isBrowseProvider(provider) || !playlistId) return [];
      const { browsePlaylistQueryOptions, playlistJobsQueryOptions, playlistStatusQueryOptions } =
        await loadQueryOptions();
      if (canAccessPlaylists) {
        const status = await queryClient.ensureQueryData(playlistStatusQueryOptions());
        const lookup = syncedPlaylistLookup(status.staticPlaylists, userId);
        const saved = lookup({ provider, id: playlistId });
        if (saved) return [prefetchable(playlistJobsQueryOptions(saved.id))];
      }
      return [prefetchable(browsePlaylistQueryOptions(userId, provider, playlistId))];
    },
  },
  {
    path: "/discover/playlists/:categoryId",
    module: routeModules.discoverPlaylistCategory,
    queries: async ({ categoryId }: Params<string>, { userId }: RouteContext) => {
      const { madeForYouQueryOptions, exploreQueryOptions, communityPlaylistsQueryOptions } =
        await loadQueryOptions();
      if (categoryId === "made-for-you") return [prefetchable(madeForYouQueryOptions(userId))];
      if (categoryId === "community") return [prefetchable(communityPlaylistsQueryOptions(userId))];
      return categoryId === "for-you"
        ? [prefetchable(exploreQueryOptions(userId, categoryId))]
        : [];
    },
  },
  {
    path: "/discover/playlists",
    module: routeModules.discoverPlaylists,
    queries: async (_params: Params<string>, { userId }: RouteContext) => {
      const { exploreQueryOptions } = await loadQueryOptions();
      return [prefetchable(exploreQueryOptions(userId))];
    },
  },
  { path: "/favorites", module: routeModules.favorites },
  { path: "/discover/releases", module: routeModules.releases },
  {
    path: "/discover/trending/genres/:genreId",
    module: routeModules.trendingGenre,
    queries: async ({ genreId }: Params<string>) => {
      if (!genreId) return [];
      const { trendingGenreQueryOptions } = await loadQueryOptions();
      return [prefetchable(trendingGenreQueryOptions(genreId))];
    },
  },
  {
    path: "/discover/trending",
    module: routeModules.trending,
    queries: async (_params: Params<string>, { userId }: RouteContext) => {
      const { trendingChartsQueryOptions } = await loadQueryOptions();
      return [prefetchable(trendingChartsQueryOptions(userId))];
    },
  },
  {
    path: "/library/playlists/:playlistId",
    module: routeModules.playlist,
    queries: async ({ playlistId }: Params<string>) => {
      const { playlistJobsQueryOptions, playlistStatusQueryOptions } = await loadQueryOptions();
      return [
        prefetchable(playlistStatusQueryOptions()),
        prefetchable(playlistJobsQueryOptions(playlistId)),
      ];
    },
  },
  {
    path: "/library/playlists",
    module: routeModules.playlists,
    queries: async () => {
      const { playlistStatusQueryOptions } = await loadQueryOptions();
      return [prefetchable(playlistStatusQueryOptions())];
    },
  },
  {
    path: "/album/:ref",
    module: routeModules.album,
    queries: ({ ref }: Params<string>, context: RouteContext) =>
      parseAlbumRef(ref) ? libraryView({ albumId: ref }, context) : [],
  },
  {
    path: "/library/artist/:artistId",
    module: routeModules.artist,
    queries: ({ artistId }: Params<string>, context: RouteContext) =>
      libraryView({ artistId }, context),
  },
  {
    path: "/library/:section?",
    module: routeModules.library,
    queries: ({ section }: Params<string>, context: RouteContext) =>
      libraryView({ section }, context),
  },
  {
    path: "/flows/:flowId",
    module: routeModules.flow,
    queries: async ({ flowId }: Params<string>) => {
      const { playlistJobsQueryOptions, playlistStatusQueryOptions } = await loadQueryOptions();
      return [
        prefetchable(playlistStatusQueryOptions()),
        prefetchable(playlistJobsQueryOptions(flowId)),
      ];
    },
  },
  {
    path: "/flows",
    module: routeModules.flows,
    queries: async () => {
      const { playlistStatusQueryOptions } = await loadQueryOptions();
      return [prefetchable(playlistStatusQueryOptions())];
    },
  },
  { path: "/artist/:mbid/albums", module: routeModules.artistReleases },
  { path: "/artist/:mbid/appears-on", module: routeModules.artistReleases },
  { path: "/artist/:mbid", module: routeModules.artist },
  { path: "/activity/:view", module: routeModules.activity },
  { path: "/search", module: routeModules.search },
  { path: "/shows/:filter", module: routeModules.shows },
  {
    path: "/go/:kind",
    module: routeModules.resolveLink,
    queries: async ({ kind }: Params<string>, { search }: RouteContext) => {
      if (!kind) return [];
      const { resolveLinkQueryOptions } = await import("./resolveLinks.ts");
      return [prefetchable(resolveLinkQueryOptions(kind, search))];
    },
  },
];

const parseTarget = (to: unknown) => {
  if (typeof to !== "string" || !to.startsWith("/") || to.startsWith("//")) return null;
  const url = new URL(to, "http://aurral.local");
  return { pathname: url.pathname, search: url.searchParams };
};

const coolingDown = (queryKey: QueryKey) => {
  const state = queryClient.getQueryState(queryKey);
  return state?.status === "error" && Date.now() - state.errorUpdatedAt < FAILURE_COOLDOWN_MS;
};

const matchRoute = (pathname: string) => {
  for (const route of ROUTES) {
    const match = matchPath({ path: route.path, end: true }, pathname);
    if (match) return { route, match };
  }
  return null;
};

export function isRouteModuleLoaded(to: string) {
  const target = parseTarget(to);
  const matched = target ? matchRoute(target.pathname) : null;
  return Boolean(matched?.route.module.isLoaded());
}

export function prefetchRouteModule(to: unknown): Promise<unknown> | null {
  const target = parseTarget(to);
  if (!target) return null;
  const matched = matchRoute(target.pathname);
  return matched ? matched.route.module().catch(() => null) : null;
}

export async function prefetchRoute(
  to: unknown,
  { userId = null, canAccessPlaylists }: Partial<Omit<RouteContext, "search">> = {},
) {
  const target = parseTarget(to);
  if (!target || !canPrefetchInBackground()) return;
  const matched = matchRoute(target.pathname);
  if (matched) {
    const { route, match } = matched;
    const work: Promise<unknown>[] = [route.module().catch(() => null)];
    if (route.queries) {
      const options = await Promise.resolve(
        route.queries(match.params, { userId, canAccessPlaylists, search: target.search }),
      ).catch(() => []);
      for (const option of options) {
        if (option.enabled === false || coolingDown(option.queryKey)) continue;
        work.push(option.prefetch());
      }
    }
    await Promise.all(work);
  }
}
