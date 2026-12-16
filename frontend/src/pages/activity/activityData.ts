import { useQuery } from "@tanstack/react-query";
import { useAuth } from "../../contexts/AuthContext";
import { useWebSocketChannel } from "../../hooks/useWebSocket";
import { getActivityPollIntervalMs } from "../../utils/requestScheduling";
import { parseResponse, type InferResponseType } from "hono/client";
import { requestsClient } from "../../utils/api/clients/requests.ts";
import { playlistJobsClient } from "../../utils/api/clients/playlistJobs.ts";
import { playlistWorkerClient } from "../../utils/api/clients/playlistWorker.ts";
import { flowsClient } from "../../utils/api/clients/flows.ts";
import { staticPlaylistsClient } from "../../utils/api/clients/staticPlaylists.ts";
import { queryClient, queryKeys } from "../../queryClient.ts";
import type { ActivityView } from "../../navigation/activityNavConfig.ts";

const wanted = playlistJobsClient.wanted.page;
export type Wanted = InferResponseType<typeof wanted.$get, 200>["items"][number];
export type Group = InferResponseType<typeof requestsClient.groups.$get, 200>["items"][number];
export type Screen = { view: ActivityView | "groups" | "search" } | { view: "group"; group: Group };
export const pageSize = 25;
export type Filter = "all" | "remaining" | "completed" | "failed" | "cancelled";

async function loadSnapshot(queue: boolean, counts: boolean, signal: AbortSignal) {
  const options = { init: { signal } };
  if (queue) {
    const data = await parseResponse(
      requestsClient.snapshot.$get({ query: { counts: counts ? "1" : undefined } }, options),
    );
    return { ...data, groups: null };
  }
  const data = await parseResponse(requestsClient.overview.$get(undefined, options));
  return {
    ...data,
    queue: null,
    imports: null,
    added: data.recent.items
      .filter((item) => item.status === "completed" && item.kind === "track_download")
      .slice(0, 2),
  };
}

export function useActivitySnapshot(surface: "panel" | "page") {
  const { user, hasFeature, hasPermission } = useAuth();
  const counts = surface === "page";
  const queue = hasFeature("activityQueue");
  const key = queryKeys.activityRequests(user?.id);
  const { isConnected } = useWebSocketChannel(
    "playlists",
    (message) => {
      if (message.type === "playlist_status" && !document.hidden)
        void queryClient.refetchQueries(
          { queryKey: [...key, "live"], type: "active" },
          { cancelRefetch: false },
        );
    },
    { enabled: hasPermission("accessFlows") || hasPermission("accessPlaylists") },
  );
  const snapshot = useQuery({
    queryKey: [...key, "live", "snapshot", queue, counts],
    queryFn: ({ signal }) => loadSnapshot(queue, counts, signal),
    refetchInterval: ({ state: { data } }) =>
      getActivityPollIntervalMs({
        isConnected,
        hasPendingAnalysis: !!data?.analysis,
        isListLikeView: true,
        items: data?.queue?.items,
      }),
    gcTime: 30000,
    staleTime: 0,
  });
  return { snapshot, isConnected };
}
export type Snapshot = Awaited<ReturnType<typeof loadSnapshot>>;

export async function loadActivity(
  screen: Screen,
  page: number,
  q: string,
  filter: Filter,
  signal: AbortSignal,
) {
  const options = { init: { signal } };
  const { view } = screen;
  const paging = { offset: String(page * pageSize), q: q || undefined };
  if (view === "groups")
    return {
      view,
      ...(await parseResponse(requestsClient.groups.$get({ query: paging }, options))),
    } as const;
  if (view === "missing" || view === "upgrades")
    return {
      view,
      wanted: true,
      ...(await parseResponse(wanted.$get({ query: { view, ...paging } }, options))),
    } as const;
  return {
    view,
    ...(await parseResponse(
      requestsClient.items.$get(
        {
          query: {
            view: view === "history" ? "recent" : view,
            ...paging,
            group: screen.view === "group" ? screen.group.key : undefined,
            remaining: filter === "remaining" ? "1" : undefined,
            status: filter === "remaining" || filter === "all" ? undefined : filter,
          },
        },
        options,
      ),
    )),
  } as const;
}
export type ListData = Awaited<ReturnType<typeof loadActivity>>;

export function refreshActivity() {
  void queryClient.invalidateQueries({ queryKey: queryKeys.activeDownloads });
  void queryClient.invalidateQueries({ queryKey: ["activity"] });
  void queryClient.invalidateQueries({ queryKey: queryKeys.playlistStatus });
}

export async function searchWanted(job: Wanted, staticPlaylist: boolean) {
  const playlistId = encodeURIComponent(job.playlistType);
  const jobId = encodeURIComponent(job.id);
  if (job.status === "done") {
    await parseResponse(
      playlistJobsClient["quality-upgrades"][":playlistId"][":jobId"].$post({
        param: { playlistId, jobId },
      }),
    );
  } else if (staticPlaylist) {
    await parseResponse(
      staticPlaylistsClient["static-playlists"][":playlistId"].tracks[":jobId"].research.$post({
        param: { playlistId, jobId },
      }),
    );
  } else {
    await parseResponse(
      flowsClient.flows[":flowId"].tracks[":jobId"].research.$post({
        param: { flowId: playlistId, jobId },
      }),
    );
  }
}

export async function controlDownloads(
  action: "pause" | "resume" | "cancel" | "missing" | "upgrades",
) {
  switch (action) {
    case "pause":
    case "resume":
      await parseResponse(
        playlistWorkerClient.worker.settings.$put({ json: { paused: action === "pause" } }),
      );
      break;
    case "cancel":
      await parseResponse(playlistJobsClient.jobs.cancel.$post({ query: {} }));
      break;
    case "missing":
      await parseResponse(playlistJobsClient["research-missing"].$post());
      break;
    case "upgrades":
      await parseResponse(playlistJobsClient["quality-upgrades"].$post());
      break;
  }
}
