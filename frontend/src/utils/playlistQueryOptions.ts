import { queryOptions, skipToken } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { queryKeys } from "../queryClient.ts";
import { playlistJobsClient } from "./api/clients/playlistJobs.ts";
import { pluginsClient } from "./api/clients/plugins.ts";
import { getPlaylistTrackStreamUrl, withAuthenticatedTrackArtwork } from "./api/playlistUrls.ts";

type MaybeText = string | null | undefined;
type ContainingTrack = Parameters<typeof playlistJobsClient.containing.$get>[0]["query"];

export const pluginImportListsQueryOptions = (enabled: boolean) =>
  queryOptions({
    queryKey: queryKeys.pluginImportLists,
    queryFn: ({ signal }) =>
      parseResponse(pluginsClient["import-lists"].$get({}, { init: { signal } })),
    enabled,
  });

export const playlistsContainingQueryOptions = (track: ContainingTrack | null) =>
  queryOptions({
    queryKey: queryKeys.playlistsContaining(track),
    queryFn: track
      ? ({ signal }) =>
          parseResponse(
            playlistJobsClient.containing.$get({ query: track }, { init: { signal } }),
          ).then((result) => new Map(result.playlists.map((entry) => [entry.id, entry.jobId])))
      : skipToken,
    staleTime: 0,
  });

export const playlistJobsQueryOptions = (playlistId: MaybeText) =>
  queryOptions({
    queryKey: queryKeys.playlistJobs(playlistId),
    queryFn: ({ signal }) =>
      parseResponse(
        playlistJobsClient.jobs[":playlistId"].$get(
          { param: { playlistId: encodeURIComponent(playlistId ?? "") }, query: {} },
          { init: { signal } },
        ),
      ).then((jobs) =>
        jobs.map((job) => ({
          ...withAuthenticatedTrackArtwork(job),
          albumName: job.albumName || null,
          reason: job.reason || null,
          streamUrl:
            (job.status === "done" || job.status === "saved") && job.id
              ? getPlaylistTrackStreamUrl(job.id)
              : null,
        })),
      ),
    enabled: Boolean(playlistId),
    staleTime: 15_000,
  });
