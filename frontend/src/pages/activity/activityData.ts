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
export type Screen =
  | { view: ActivityView | "groups" | "manage" | "search" }
  | { view: "group"; group: Group };
export const pageSize = 25;
export type Filter = "all" | "remaining" | "completed" | "failed" | "cancelled";

function itemFilters(screen: Screen, filter: Filter) {
  return {
    group: screen.view === "group" ? screen.group.key : undefined,
    remaining: filter === "remaining" ? "1" : undefined,
    status: filter === "remaining" || filter === "all" ? undefined : filter,
  } as const;
}
export async function loadActivity(
  screen: Screen,
  access: boolean,
  page: number,
  q: string,
  filter: Filter,
  signal: AbortSignal,
) {
  const options = { init: { signal } };
  const { view } = screen;
  const paging = { offset: String(page * pageSize), q: q || undefined };
  switch (view) {
    case "manage": {
      const count = async (view: "missing" | "upgrades") =>
        access
          ? (await parseResponse(wanted.$get({ query: { view, count: "1" } }, options))).total
          : 0;
      const [controls, missing, upgrades] = await Promise.all([
        parseResponse(requestsClient.controls.$get(undefined, options)),
        count("missing"),
        count("upgrades"),
      ]);
      return { view, controls, missing, upgrades } as const;
    }
    case "overview":
      return {
        view,
        ...(await parseResponse(requestsClient.overview.$get(undefined, options))),
      } as const;
    case "groups":
      return {
        view,
        ...(await parseResponse(requestsClient.groups.$get({ query: paging }, options))),
      } as const;
    case "missing":
    case "upgrades":
      return {
        view,
        wanted: true,
        ...(await parseResponse(wanted.$get({ query: { view, ...paging } }, options))),
      } as const;
    case "recent":
    case "review":
    case "search":
    case "group":
      return {
        view,
        ...(await parseResponse(
          requestsClient.items.$get(
            {
              query: {
                view,
                ...paging,
                ...itemFilters(screen, filter),
              },
            },
            options,
          ),
        )),
      } as const;
  }
}
export type PanelData = Awaited<ReturnType<typeof loadActivity>>;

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
