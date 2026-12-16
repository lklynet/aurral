import { Activity, useState } from "react";
import { Navigate, useLocation } from "react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { ChevronLeft, ChevronRight, Search, SlidersHorizontal } from "../../components/icons";
import TooltipButton from "../../components/TooltipButton";
import { ConfirmModal } from "../../components/ConfirmModal";
import { ModalShell } from "../../components/PlaylistModals";
import StatePanel from "../../components/StatePanel";
import { Select } from "../../components/Select";
import { useAuth } from "../../contexts/AuthContext";
import { useToast } from "../../contexts/ToastContext";
import { useClampPage } from "../../hooks/usePageParam.ts";
import { useDebouncedValue } from "../../hooks/useDebouncedValue";
import {
  activityView,
  activityViews,
  activityPath,
  type ActivityView,
} from "../../navigation/activityNavConfig";
import ActivityLink from "../../navigation/ActivityLink";
import { queryKeys } from "../../queryClient";
import { getActivityPollIntervalMs } from "../../utils/requestScheduling";
import { getApiErrorMessage } from "../../utils/api/errors";
import { requestsClient } from "../../utils/api/clients/requests";
import {
  controlDownloads,
  loadActivity,
  pageSize,
  refreshActivity,
  useActivitySnapshot,
  type Filter,
  type Group,
  type ListData,
  type Screen,
  type Snapshot,
} from "./activityData";
import ActivityRequestRow, { GroupRow, WantedRow } from "./ActivityRequestRow";
import ActivityRetryAll from "./ActivityRetryAll";
import { BackgroundActivity } from "./ActivitySummary";
import "./ActivityPanel.css";

const titles = {
  queue: "Queue",
  review: "Review",
  history: "History",
  missing: "Missing",
  upgrades: "Upgrades",
};
const empty = {
  queue: "No downloads in the queue",
  groups: "No downloads in the queue",
  group: "No tracks remaining",
  review: "No tracks to review",
  history: "No recent activity",
  missing: "No missing tracks",
  upgrades: "No upgrades needed",
  search: "No results",
};

function Manage() {
  const { user } = useAuth();
  const admin = user?.role === "admin";
  const {
    data: controls,
    isError,
    refetch,
  } = useQuery({
    queryKey: [...queryKeys.activityRequests(user?.id), "controls"],
    queryFn: ({ signal }) =>
      parseResponse(requestsClient.controls.$get(undefined, { init: { signal } })),
    staleTime: 0,
  });
  const [confirm, setConfirm] = useState(false);
  const { showError } = useToast();
  const change = useMutation({
    mutationFn: controlDownloads,
    onSuccess: () => {
      setConfirm(false);
      refreshActivity();
    },
    onError: (error) => showError(getApiErrorMessage(error, "Couldn’t update downloads.")),
  });
  if (isError) return <StatePanel role="alert" title="Couldn’t load downloads" onRetry={refetch} />;
  if (!controls) return <p role="status">Loading downloads…</p>;
  return (
    <>
      {admin && (
        <button
          className="activity-option"
          disabled={change.isPending}
          onClick={() => change.mutate(controls.paused ? "resume" : "pause")}
        >
          {controls.paused ? "Resume downloads" : "Pause downloads"}
        </button>
      )}
      {controls.cancelable > 0 && (
        <button className="activity-option" onClick={() => setConfirm(true)}>
          Cancel all downloads
        </button>
      )}
      {controls.retryable > 0 && <ActivityRetryAll status="cancelled" count={controls.retryable} />}
      {!admin && !(controls.cancelable + controls.retryable) && (
        <p className="activity-empty">No downloads to manage</p>
      )}
      <ConfirmModal
        open={confirm}
        title="Cancel all downloads?"
        body={
          controls.cancelable.toLocaleString() +
          (controls.cancelable === 1 ? " download will stop." : " downloads will stop.")
        }
        confirmLabel="Cancel all"
        cancelLabel="Keep"
        busyLabel="Cancelling"
        busy={change.isPending}
        onCancel={() => setConfirm(false)}
        onConfirm={() => change.mutate("cancel")}
      />
    </>
  );
}
function SearchAll({ view }: { view: "missing" | "upgrades" }) {
  const { showError, showSuccess } = useToast();
  const action = useMutation({
    mutationFn: () => controlDownloads(view),
    onSuccess: () => {
      showSuccess("Searching in the background");
      refreshActivity();
    },
    onError: (error) => showError(getApiErrorMessage(error, "Couldn’t start the search.")),
  });
  return (
    <button className="btn btn-ghost" onClick={() => action.mutate()} disabled={action.isPending}>
      Search all
    </button>
  );
}

function Results({
  data,
  open,
  filtered,
}: {
  data: ListData;
  open: (group: Group) => void;
  filtered: boolean;
}) {
  if (!data.total) return <StatePanel title={filtered ? "No results" : empty[data.view]} />;
  if (data.view === "groups")
    return data.items.map((group) => (
      <GroupRow key={group.key} group={group} open={() => open(group)} />
    ));
  if ("wanted" in data) return data.items.map((job) => <WantedRow key={job.id} job={job} />);
  return data.items.map((item) => (
    <ActivityRequestRow key={item.id} item={item} time={data.view === "history"} />
  ));
}

const recentFilters = [
  { value: "all", label: "All activity" },
  { value: "completed", label: "Completed" },
  { value: "failed", label: "Failed" },
  { value: "cancelled", label: "Cancelled" },
] as const;
const groupFilters = [
  { value: "remaining", label: "Remaining" },
  { value: "all", label: "All tracks" },
] as const;

function PageControls({
  screen,
  page,
  total,
  filter,
  setFilter,
  setPage,
  q,
}: {
  screen: Screen;
  page: number;
  total: number;
  filter: Filter;
  setFilter: (value: Filter) => void;
  setPage: (value: number) => void;
  q: string;
}) {
  const { view } = screen;
  const filters = screen.view === "group" && screen.group.added !== null ? groupFilters : undefined;
  const options = view === "history" ? recentFilters : filters;
  return (
    <div className="activity-pages">
      {options && (
        <Select<Filter>
          aria-label="Filter activity"
          options={options}
          value={filter}
          onChange={(next) => {
            setFilter(next);
            setPage(0);
          }}
        />
      )}
      {(view === "missing" || view === "upgrades") && total > 0 && !q && <SearchAll view={view} />}
      <span>
        {total > 0 &&
          (page * pageSize + 1).toLocaleString() +
            "–" +
            Math.min(total, (page + 1) * pageSize).toLocaleString() +
            " of " +
            total.toLocaleString()}
      </span>
      {(page > 0 || total > pageSize) && (
        <>
          <TooltipButton
            className="btn btn-ghost btn-icon-square"
            label="Previous page"
            disabled={!page}
            onClick={() => setPage(page - 1)}
          >
            <ChevronLeft />
          </TooltipButton>
          <TooltipButton
            className="btn btn-ghost btn-icon-square"
            label="Next page"
            disabled={(page + 1) * pageSize >= total}
            onClick={() => setPage(page + 1)}
          >
            <ChevronRight />
          </TooltipButton>
        </>
      )}
    </div>
  );
}

function initialSearch(view: Screen["view"], state: unknown) {
  if (view !== "review" || !state || typeof state !== "object" || !("reviewTrack" in state))
    return "";
  return typeof state.reviewTrack === "string" ? state.reviewTrack.slice(0, 200) : "";
}
function useActivityList(
  screen: Screen,
  page: number,
  search: string,
  filter: Filter,
  isConnected: boolean,
) {
  const { user } = useAuth();
  const { view } = screen;
  const q = useDebouncedValue(search, 200);
  const settled = q === search;
  const scope = view === "missing" || view === "upgrades" ? "wanted" : "live";
  const query = useQuery({
    enabled: settled,
    queryKey: [...queryKeys.activityRequests(user?.id), scope, screen, page, q, filter],
    queryFn: ({ signal }) => loadActivity(screen, page, q, filter, signal),
    refetchInterval: ({ state: { data } }) =>
      getActivityPollIntervalMs({
        isConnected,
        isListLikeView: view !== "history",
        items: data && data.view !== "groups" && !("wanted" in data) ? data.items : undefined,
      }),
    staleTime: 0,
    gcTime: 30000,
  });
  return {
    data: settled ? query.data : undefined,
    isError: settled && query.isError,
    refetch: query.refetch,
  };
}

function ActivityList({
  screen,
  isConnected,
  open,
  controls,
}: {
  screen: Screen;
  isConnected: boolean;
  open: (group: Group) => void;
  controls?: React.ReactNode;
}) {
  const { view } = screen;
  const [page, setPage] = useState(0);
  const state: unknown = useLocation().state;
  const [search, setSearch] = useState(() => initialSearch(view, state));
  const [filter, setFilter] = useState<Filter>(view === "group" ? "remaining" : "all");
  const q = search.trim();
  const { data, isError, refetch } = useActivityList(screen, page, q, filter, isConnected);
  const total = data?.total ?? 0;
  useClampPage(page, data ? Math.max(0, Math.ceil(total / pageSize) - 1) : undefined, setPage);
  return (
    <>
      <div className="activity-tools">
        <label className="activity-find">
          <Search />
          <input
            type="search"
            maxLength={200}
            aria-label="Search activity"
            placeholder="Search activity"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(0);
            }}
          />
        </label>
        {controls}
        <PageControls
          screen={screen}
          page={page}
          total={total}
          filter={filter}
          setFilter={setFilter}
          setPage={setPage}
          q={q}
        />
      </div>
      {isError && <StatePanel role="alert" title="Couldn’t load activity" onRetry={refetch} />}
      {!isError && !data && (
        <p role="status" className="activity-empty">
          Loading activity…
        </p>
      )}
      {!isError && data && (
        <Results
          data={data}
          open={open}
          filtered={!!q || (filter !== "remaining" && filter !== "all")}
        />
      )}
    </>
  );
}

const queueViews = [
  { value: "queue", label: "Tracks" },
  { value: "groups", label: "Groups" },
  { value: "search", label: "All activity" },
] as const;
function ActivityContent({
  view,
  isConnected,
  data,
}: {
  view: ActivityView;
  isConnected: boolean;
  data?: Snapshot;
}) {
  const { hasFeature } = useAuth();
  const enabled = hasFeature("activityQueue");
  const [mode, setMode] = useState<"queue" | "groups" | "search">(enabled ? "queue" : "groups");
  const [group, setGroup] = useState<Group>();
  const screen = view === "queue" ? mode : view;
  return (
    <>
      {screen === "queue" && data && <BackgroundActivity data={data} />}
      <Activity mode={group ? "hidden" : "visible"}>
        <ActivityList
          key={screen}
          screen={{ view: screen }}
          open={setGroup}
          isConnected={isConnected}
          controls={
            view === "queue" && (
              <Select
                aria-label="Queue view"
                options={enabled ? queueViews : queueViews.slice(1)}
                value={mode}
                onChange={setMode}
              />
            )
          }
        />
      </Activity>
      {group && (
        <>
          <button className="btn btn-ghost" onClick={() => setGroup(undefined)}>
            <ChevronLeft />
            {group.title}
          </button>
          <ActivityList
            screen={{ view: "group", group }}
            open={setGroup}
            isConnected={isConnected}
          />
        </>
      )}
    </>
  );
}

export default function ActivityPage() {
  const { pathname, search } = useLocation();
  const view = activityView(pathname, search);
  const { user, hasPermission } = useAuth();
  const [manage, setManage] = useState(false);
  const {
    snapshot: { data },
    isConnected,
  } = useActivitySnapshot("page");
  const views = activityViews.filter((tab) => {
    if (tab === "missing" || tab === "upgrades") return user?.role === "admin";
    return tab !== "review" || hasPermission("addAlbum");
  });
  if (!views.includes(view)) return <Navigate replace to={activityPath("queue")} />;
  const counts = { queue: data?.queue?.total, review: data?.review.total };
  return (
    <div className="activity-page">
      <div className="feed-page__title-row">
        <h1 className="page-title">Activity</h1>
        <button className="btn btn-ghost" onClick={() => setManage(true)}>
          <SlidersHorizontal />
          Manage downloads
        </button>
      </div>
      <nav className="activity-tabs" aria-label="Activity views">
        {views.map((tab) => {
          const count = tab === "queue" || tab === "review" ? counts[tab] : null;
          return (
            <ActivityLink
              key={tab}
              view={tab}
              replace
              aria-current={view === tab ? "page" : undefined}
            >
              {titles[tab]}
              {!!count && <span>{count.toLocaleString()}</span>}
            </ActivityLink>
          );
        })}
      </nav>
      {data?.paused && (
        <button className="btn btn-ghost" onClick={() => setManage(true)}>
          Downloads paused
          <ChevronRight />
        </button>
      )}
      <ActivityContent data={data} key={view} view={view} isConnected={isConnected} />
      {manage && (
        <ModalShell open title="Manage downloads" onClose={() => setManage(false)}>
          <Manage />
        </ModalShell>
      )}
    </div>
  );
}
