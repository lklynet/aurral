import { useState } from "react";
import { Navigate, useLocation } from "react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { ChevronLeft, ChevronRight, Pause, Play, Search, X } from "../../components/icons";
import TooltipButton from "../../components/TooltipButton";
import { ConfirmModal } from "../../components/ConfirmModal";
import StatePanel from "../../components/StatePanel";
import { Select } from "../../components/Select";
import { useAuth } from "../../contexts/AuthContext";
import { useToast } from "../../contexts/ToastContext";
import { useClampPage } from "../../hooks/usePageParam.ts";
import { activityView, activityViews, activityPath } from "../../navigation/activityNavConfig";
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
  type ListData,
  type Screen,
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
  group: "No tracks remaining",
  review: "No tracks to review",
  history: "No recent activity",
  missing: "No missing tracks",
  upgrades: "No upgrades needed",
};

function QueueControls({ isConnected }: { isConnected: boolean }) {
  const { user } = useAuth();
  const admin = user?.role === "admin";
  const {
    data: controls,
    isError,
    refetch,
  } = useQuery({
    queryKey: [...queryKeys.activityRequests(user?.id), "live", "controls"],
    queryFn: ({ signal }) =>
      parseResponse(requestsClient.controls.$get(undefined, { init: { signal } })),
    refetchInterval: getActivityPollIntervalMs({ isConnected, isListLikeView: true }),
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
  if (!controls) return null;
  return (
    <>
      {admin ? (
        <button
          className="btn btn-secondary"
          disabled={change.isPending}
          onClick={() => change.mutate(controls.paused ? "resume" : "pause")}
        >
          {controls.paused ? <Play aria-hidden="true" /> : <Pause aria-hidden="true" />}
          {controls.paused ? "Resume" : "Pause"}
        </button>
      ) : (
        controls.paused && <span>Downloads paused</span>
      )}
      {controls.cancelable > 0 && (
        <button
          className="btn btn-danger"
          disabled={change.isPending}
          onClick={() => setConfirm(true)}
        >
          <X aria-hidden="true" />
          Cancel all
        </button>
      )}
      {controls.retryable > 0 && <ActivityRetryAll status="cancelled" count={controls.retryable} />}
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
    <button className="btn btn-primary" onClick={() => action.mutate()} disabled={action.isPending}>
      <Search aria-hidden="true" />
      Search all
    </button>
  );
}

function Results({
  data,
  screen,
  isConnected,
  filtered,
}: {
  data?: ListData;
  screen: Screen;
  isConnected: boolean;
  filtered: boolean;
}) {
  if (!data)
    return (
      <p role="status" className="activity-empty">
        Loading activity…
      </p>
    );
  if (!data.total) return <StatePanel title={filtered ? "No results" : empty[data.view]} />;
  if (data.view === "queue")
    return data.items.map((group) =>
      group.track ? (
        <ActivityRequestRow key={group.key} item={group.track} screen={screen} />
      ) : (
        <GroupRow key={group.key} group={group}>
          <ActivityList screen={{ view: "group", group }} isConnected={isConnected} />
        </GroupRow>
      ),
    );
  if ("wanted" in data) return data.items.map((job) => <WantedRow key={job.id} job={job} />);
  return data.items.map((item) => <ActivityRequestRow key={item.id} item={item} screen={screen} />);
}

const recentFilters = [
  { value: "all", label: "All history" },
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
}: {
  screen: Screen;
  page: number;
  total: number;
  filter: Filter;
  setFilter: (value: Filter) => void;
  setPage: (value: number) => void;
}) {
  const { view } = screen;
  const filters = screen.view === "group" && screen.group.added ? groupFilters : undefined;
  const options = view === "history" ? recentFilters : filters;
  if (!options && total <= pageSize && !page) return null;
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

function reviewTrack(view: Screen["view"], state: unknown) {
  if (view !== "review" || !state || typeof state !== "object" || !("reviewTrack" in state))
    return "";
  return typeof state.reviewTrack === "string" ? state.reviewTrack.slice(0, 200) : "";
}
function useActivityList(
  screen: Screen,
  page: number,
  q: string,
  filter: Filter,
  isConnected: boolean,
) {
  const { user } = useAuth();
  const { view } = screen;
  const scope = view === "missing" || view === "upgrades" ? "wanted" : "live";
  const group = screen.view === "group" ? screen.group.key : undefined;
  return useQuery({
    queryKey: [...queryKeys.activityRequests(user?.id), scope, view, group, page, q, filter],
    queryFn: ({ signal }) => loadActivity(screen, page, q, filter, signal),
    refetchInterval: ({ state: { data } }) =>
      getActivityPollIntervalMs({
        isConnected,
        isListLikeView: view !== "history",
        items: progressItems(data),
      }),
    staleTime: 0,
    gcTime: 30000,
  });
}

function progressItems(data?: ListData) {
  if (!data || "wanted" in data) return;
  return data.view === "queue"
    ? data.items.flatMap((group) => (group.track ? [group.track] : []))
    : data.items;
}

function ActivityList({
  screen,
  isConnected,
  header,
}: {
  screen: Screen;
  isConnected: boolean;
  header?: (total: number) => React.ReactNode;
}) {
  const [page, setPage] = useState(0);
  const defaultFilter = screen.view === "group" ? "remaining" : "all";
  const [filter, setFilter] = useState<Filter>(defaultFilter);
  const q = reviewTrack(screen.view, useLocation().state);
  const { data, isError, refetch } = useActivityList(screen, page, q, filter, isConnected);
  const total = data?.total ?? 0;
  useClampPage(page, data ? Math.max(0, Math.ceil(total / pageSize) - 1) : undefined, setPage);
  return (
    <>
      {header?.(total)}
      {q && (
        <ActivityLink className="btn btn-ghost" view="review" replace>
          <ChevronLeft />
          All reviews
        </ActivityLink>
      )}
      <PageControls
        screen={screen}
        page={page}
        total={total}
        filter={filter}
        setFilter={setFilter}
        setPage={setPage}
      />
      {isError ? (
        <StatePanel role="alert" title="Couldn’t load activity" onRetry={refetch} />
      ) : (
        <Results
          data={data}
          screen={screen}
          isConnected={isConnected}
          filtered={!!q || !["remaining", "all"].includes(filter)}
        />
      )}
    </>
  );
}

export default function ActivityPage() {
  const { pathname, search } = useLocation();
  const view = activityView(pathname, search);
  const { user, hasPermission } = useAuth();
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
      <ActivityList
        key={view}
        screen={{ view }}
        isConnected={isConnected}
        header={(total) => (
          <>
            <div className="feed-page__title-row">
              <h1 className="page-title">Activity</h1>
              <div className="activity-actions">
                {view === "queue" && <QueueControls isConnected={isConnected} />}
                {(view === "missing" || view === "upgrades") && total > 0 && (
                  <SearchAll view={view} />
                )}
              </div>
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
            {data?.paused && view !== "queue" && (
              <ActivityLink className="btn btn-ghost">
                Downloads paused
                <ChevronRight />
              </ActivityLink>
            )}
            {view === "queue" && data && <BackgroundActivity data={data} showImports={false} />}
          </>
        )}
      />
    </div>
  );
}
