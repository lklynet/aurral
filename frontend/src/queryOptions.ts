import { queryOptions } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { queryKeys } from "./queryClient.ts";
import { artistsClient } from "./utils/api/clients/artists.ts";
import { backupClient } from "./utils/api/clients/backup.ts";
import { connectClient } from "./utils/api/clients/connect.ts";
import { discoveryClient } from "./utils/api/clients/discovery.ts";
import type { BrowseProvider } from "../../lib/browsePlaylists.ts";
import { normalizeDiscoveryData } from "./utils/discoverUtils.ts";
import { settingsClient } from "./utils/api/clients/settings.ts";
import { usersClient } from "./utils/api/clients/users.ts";
import { lookupAlbumsInLibraryBatch } from "./utils/api/endpoints/library.ts";
export {
  playlistJobsQueryOptions,
  pluginImportListsQueryOptions,
} from "./utils/playlistQueryOptions.ts";

type MaybeId = string | number | null | undefined;
type MaybeText = string | null | undefined;

export const connectStatusQueryOptions = queryOptions({
  queryKey: queryKeys.connectStatus,
  queryFn: ({ signal }) => parseResponse(connectClient.$get({}, { init: { signal } })),
});

export const connectBackupQueryOptions = queryOptions({
  queryKey: queryKeys.connectBackup,
  queryFn: ({ signal }) => parseResponse(backupClient.connect.$get({}, { init: { signal } })),
});

export const connectAccountQueryOptions = (userId: MaybeId) =>
  queryOptions({
    queryKey: queryKeys.connectAccount(userId),
    queryFn: ({ signal }) => parseResponse(connectClient.account.$get({}, { init: { signal } })),
  });

export const discoveryQueryOptions = (userId: MaybeId) =>
  queryOptions({
    queryKey: queryKeys.discovery(userId),
    queryFn: async ({ signal }) =>
      normalizeDiscoveryData(
        await parseResponse(discoveryClient.$get({ query: {} }, { init: { signal } })),
      ),
    staleTime: 30_000,
  });

export const listeningHistoryQueryOptions = (userId: MaybeId) =>
  queryOptions({
    queryKey: queryKeys.listeningHistory(userId),
    queryFn: ({ signal }) =>
      parseResponse(usersClient.me["listening-history"].$get({}, { init: { signal } })),
    enabled: userId != null,
    staleTime: 30_000,
  });

export { playlistStatusQueryOptions } from "./utils/playlistOrderQuery.ts";

export const spotifyHistoryQueryOptions = (userId: MaybeId) =>
  queryOptions({
    queryKey: queryKeys.spotifyHistory(userId),
    queryFn: async ({ signal }) =>
      (await parseResponse(discoveryClient["spotify-import"].$get({}, { init: { signal } })))
        .summary,
    enabled: userId != null,
    staleTime: 30_000,
  });

export const appSettingsQueryOptions = () =>
  queryOptions({
    queryKey: queryKeys.appSettings,
    queryFn: ({ signal }) => parseResponse(settingsClient.$get({}, { init: { signal } })),
    staleTime: 30_000,
  });

export const exploreQueryOptions = (userId: MaybeId, category = "home", section?: string) =>
  queryOptions({
    queryKey: [...queryKeys.playlistShelf(userId), "explore", category, section],
    enabled: userId != null,
    queryFn: ({ signal }) =>
      parseResponse(
        discoveryClient.playlists.explore.$get(
          {
            query: {
              category,
              section,
              timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            },
          },
          { init: { signal } },
        ),
      ),
    staleTime: 10 * 60_000,
  });

export const playlistDirectoryQueryOptions = (userId: MaybeId) =>
  queryOptions({
    queryKey: queryKeys.playlistShelf(userId, "all", "directory"),
    enabled: userId != null,
    queryFn: ({ signal }) =>
      parseResponse(discoveryClient.playlists.directory.$get(undefined, { init: { signal } })),
    staleTime: 60 * 60 * 1000,
  });

export const madeForYouQueryOptions = (userId: MaybeId) =>
  queryOptions({
    queryKey: queryKeys.madeForYou(userId),
    enabled: userId != null,
    queryFn: ({ signal }) =>
      parseResponse(
        discoveryClient.playlists["made-for-you"].$get(
          { query: { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone } },
          { init: { signal } },
        ),
      ),
    staleTime: 10 * 60 * 1000,
    gcTime: 10 * 60 * 1000,
  });

export const communityPlaylistsQueryOptions = (userId: MaybeId) =>
  queryOptions({
    queryKey: queryKeys.communityPlaylists(userId),
    queryFn: ({ signal }) =>
      parseResponse(
        discoveryClient.playlists.community.$get(
          { query: { catalog: "aurral" } },
          { init: { signal } },
        ),
      ),
    staleTime: 10 * 60 * 1000,
    gcTime: 10 * 60 * 1000,
  });

export const browsePlaylistQueryOptions = (
  userId: MaybeId,
  provider: BrowseProvider,
  playlistId: string,
) =>
  queryOptions({
    queryKey: queryKeys.browsePlaylist(userId, provider, playlistId),
    queryFn: ({ signal }) =>
      parseResponse(
        discoveryClient.playlists[":provider"][":playlistId"].$get(
          { param: { provider, playlistId: encodeURIComponent(playlistId) } },
          { init: { signal } },
        ),
      ),
    staleTime: 5 * 60 * 1000,
  });

export const trendingChartsQueryOptions = (userId: MaybeId) =>
  queryOptions({
    queryKey: queryKeys.trendingCharts(userId),
    queryFn: ({ signal }) =>
      parseResponse(discoveryClient.trending.$get(undefined, { init: { signal } })),
    staleTime: 30 * 60 * 1000,
  });

export const trendingGenreQueryOptions = (genreId: string) =>
  queryOptions({
    queryKey: queryKeys.trendingGenre(genreId),
    queryFn: ({ signal }) =>
      parseResponse(
        discoveryClient.trending.genres[":genreId"].$get(
          { param: { genreId: encodeURIComponent(genreId) } },
          { init: { signal } },
        ),
      ),
    staleTime: 30 * 60 * 1000,
  });

export const libraryAlbumLookupQueryOptions = (releaseGroupMbid: MaybeText) =>
  queryOptions({
    queryKey: queryKeys.libraryAlbumLookup(releaseGroupMbid ? [releaseGroupMbid] : []),
    queryFn: ({ signal }) =>
      lookupAlbumsInLibraryBatch([releaseGroupMbid], { signal, bypassCache: true }),
    enabled: Boolean(releaseGroupMbid),
    staleTime: 15_000,
  });

export const releaseGroupDetailsQueryOptions = (releaseMbid: MaybeText) =>
  queryOptions({
    queryKey: queryKeys.releaseGroupDetails(releaseMbid),
    queryFn: ({ signal }) =>
      parseResponse(
        artistsClient["release-group"][":mbid"].$get(
          { param: { mbid: encodeURIComponent(releaseMbid ?? "") } },
          { init: { signal } },
        ),
      ),
    enabled: Boolean(releaseMbid),
    staleTime: 5 * 60 * 1000,
  });
