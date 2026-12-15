import { Activity, useState } from "react";
import { useLocation } from "react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  ArrowUpCircle,
  ChevronLeft,
  ChevronRight,
  Music,
  Search,
  SlidersHorizontal,
  X,
} from "../../components/icons";
import TooltipButton from "../../components/TooltipButton";
import { SmartPlaybackIcon } from "../../components/SmartPlaybackIcon.tsx";
import { ConfirmModal } from "../../components/ConfirmModal";
import { Select } from "../../components/Select";
import { useAuth } from "../../contexts/AuthContext";
import { useToast } from "../../contexts/ToastContext";
import { useClampPage } from "../../hooks/usePageParam.ts";
import { useDebouncedValue } from "../../hooks/useDebouncedValue";
import { useWebSocketChannel } from "../../hooks/useWebSocket";
import type { ActivityView } from "../../navigation/activityNavConfig";
import { queryClient, queryKeys } from "../../queryClient";
import { getActivityPollIntervalMs } from "../../utils/requestScheduling";
import { getApiErrorMessage } from "../../utils/api/errors";
import {
  controlDownloads,
  loadActivity,
  pageSize,
  refreshActivity,
  type Filter,
  type PanelData,
  type Screen,
} from "./activityData";
import ActivityRequestRow, { Cover, GroupRow, Label, Line, WantedRow } from "./ActivityRequestRow";
import ActivityRetryAll from "./ActivityRetryAll";
import "./ActivityPanel.css";

const titles = {
  overview: "Activity",
  recent: "Recent",
  review: "Review downloads",
  groups: "In progress",
  manage: "Manage downloads",
  missing: "Missing tracks",
  upgrades: "Quality upgrades",
  search: "Search activity",
};
type Open = (screen: Screen) => void;

function tracks(count: number) {
  return count.toLocaleString() + (count === 1 ? " track" : " tracks");
}

type OverviewData = Extract<PanelData, { view: "overview" }>;

function AudioAnalysisRow({
  completed,
  total,
  paused,
  waitingForResources,
}: NonNullable<OverviewData["analysis"]>) {
  const percent = (completed / total) * 100;
  const count = `${completed.toLocaleString()} of ${total.toLocaleString()} files`;
  return (
    <div className="activity-item">
      <span className="activity-cover activity-analysis">
        <SmartPlaybackIcon mode="shuffle" />
      </span>
      <span className="activity-label">
        <strong>Audio analysis</strong>
        <small>{count}</small>
        {paused && <small>Paused during playback</small>}
        {waitingForResources && <small>Waiting for system resources</small>}
      </span>
      <span
        className="activity-result"
        role="progressbar"
        aria-label="Audio analysis"
        aria-valuenow={completed}
        aria-valuemax={total}
        aria-valuetext={count}
      >
        {percent > 0 && percent < 1 ? "<1" : Math.floor(percent)}%
        <Line percent={percent} />
      </span>
    </div>
  );
}

function InProgress({ data: { groups, analysis }, open }: { data: OverviewData; open: Open }) {
  const more = groups.total - groups.items.length;
  return (
    <>
      <div className="activity-section">
        <h3>In progress</h3>
      </div>
      {groups.items.map((group) => (
        <GroupRow key={group.key} group={group} open={() => open({ view: "group", group })} />
      ))}
      {more > 0 && (
        <button className="activity-more" onClick={() => open({ view: "groups" })}>
          {more.toLocaleString()} more
          <ChevronRight />
        </button>
      )}
      {analysis && <AudioAnalysisRow {...analysis} />}
    </>
  );
}

function Overview({ data, open, manage }: { data: OverviewData; open: Open; manage: boolean }) {
  const { review, groups, recent, paused, analysis } = data;
  const inProgress = groups.total > 0 || !!analysis;
  return (
    <>
      <div className="activity-feed">
        {paused && (
          <button type="button" className="activity-item" onClick={() => open({ view: "manage" })}>
            Downloads paused
            <ChevronRight />
          </button>
        )}
        {!!review.total && (
          <button
            className="activity-item activity-review"
            type="button"
            onClick={() => open({ view: "review" })}
          >
            <span className="activity-pile">
              {review.items.map((item) => (
                <Cover key={item.id} item={item} />
              ))}
            </span>
            <Label
              title={tracks(review.total) + " to review"}
              subtitle={paused ? "Downloads paused" : "Downloads continue"}
            />
            <span className="btn btn-primary">Review</span>
          </button>
        )}
        {inProgress && <InProgress data={data} open={open} />}
        {!!recent.total && (
          <>
            <div className="activity-section">
              <h3>Recent</h3>
              <button className="btn btn-ghost" onClick={() => open({ view: "recent" })}>
                Show all
              </button>
            </div>
            {recent.items.map((item) => (
              <ActivityRequestRow key={item.id} item={item} />
            ))}
          </>
        )}
        {!review.total && !inProgress && !recent.total && (
          <p className="activity-empty">No recent activity</p>
        )}
      </div>
      {(manage || groups.total > 0) && (
        <button type="button" className="activity-manage" onClick={() => open({ view: "manage" })}>
          <SlidersHorizontal />
          Manage downloads
          <ChevronRight />
        </button>
      )}
    </>
  );
}

function Manage({
  data,
  open,
  access,
}: {
  data: Extract<PanelData, { view: "manage" }>;
  open: Open;
  access: boolean;
}) {
  const { user } = useAuth();
  const { controls, missing, upgrades } = data;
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
  return (
    <div className="activity-feed">
      {access && (
        <>
          <button className="activity-item" onClick={() => open({ view: "missing" })}>
            <span className="activity-cover">
              <Music />
            </span>
            <Label
              title="Missing tracks"
              subtitle={missing ? tracks(missing) + " to try again" : "No missing tracks"}
            />
            <ChevronRight />
          </button>
          <button className="activity-item" onClick={() => open({ view: "upgrades" })}>
            <span className="activity-cover">
              <ArrowUpCircle />
            </span>
            <Label
              title="Quality upgrades"
              subtitle={
                upgrades ? tracks(upgrades) + " you can already play" : "No upgrades needed"
              }
            />
            <ChevronRight />
          </button>
        </>
      )}
      {user?.role === "admin" && (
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
      {!access && !(controls.cancelable + controls.retryable) && (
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
    </div>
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

type ListData = Exclude<PanelData, { view: "overview" | "manage" }>;
function Rows({ data, open }: { data: ListData; open: Open }) {
  if (!data.total) return <p className="activity-empty">No results</p>;
  if (data.view === "groups")
    return data.items.map((group) => (
      <GroupRow key={group.key} group={group} open={() => open({ view: "group", group })} />
    ));
  if ("wanted" in data) return data.items.map((job) => <WantedRow key={job.id} job={job} />);
  return data.items.map((item) => (
    <ActivityRequestRow key={item.id} item={item} time={data.view === "recent"} />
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
  const options = view === "recent" ? recentFilters : filters;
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

function useActivityQuery(
  screen: Screen,
  access: boolean,
  page: number,
  q: string,
  filter: Filter,
) {
  const { view } = screen;
  const { user, hasPermission } = useAuth();
  const key = [...queryKeys.activityRequests(user?.id), "panel"];
  const { isConnected } = useWebSocketChannel(
    "playlists",
    (message) => {
      if (message.type === "playlist_status" && !document.hidden) {
        void queryClient.refetchQueries(
          { queryKey: key, type: "active" },
          { cancelRefetch: false },
        );
      }
    },
    {
      enabled:
        (hasPermission("accessFlows") || hasPermission("accessPlaylists")) &&
        view !== "manage" &&
        view !== "upgrades" &&
        view !== "missing",
    },
  );
  return useQuery({
    queryKey: [...key, screen, access, page, q, filter],
    queryFn: ({ signal }) => loadActivity(screen, access, page, q, filter, signal),
    refetchInterval: ({ state: { data } }) =>
      getActivityPollIntervalMs({
        isConnected,
        hasPendingAnalysis: data?.view === "overview" && !!data.analysis,
        isListLikeView: view !== "recent",
        items: data?.view === "group" || data?.view === "search" ? data.items : undefined,
      }),
    staleTime: 0,
    gcTime: 30000,
  });
}

function Results({
  data,
  failed,
  retry,
  open,
}: {
  data?: ListData;
  failed: boolean;
  retry: () => void;
  open: Open;
}) {
  if (failed)
    return (
      <p className="activity-empty">
        Couldn’t load activity.{" "}
        <button className="btn btn-ghost" onClick={retry}>
          Try again
        </button>
      </p>
    );
  if (!data)
    return (
      <p role="status" className="activity-empty">
        Loading activity…
      </p>
    );
  return <Rows data={data} open={open} />;
}
function lastPage(data?: PanelData) {
  if (!data || !("total" in data)) return undefined;
  return Math.max(0, Math.ceil(data.total / pageSize) - 1);
}
function initialSearch(view: Screen["view"], state: unknown) {
  if (view !== "review" || !state || typeof state !== "object" || !("reviewTrack" in state))
    return "";
  return typeof state.reviewTrack === "string" ? state.reviewTrack.slice(0, 200) : "";
}
function ActivityBody({ screen, open, access }: { screen: Screen; open: Open; access: boolean }) {
  const { view } = screen;
  const [page, setPage] = useState(0);
  const state: unknown = useLocation().state;
  const [search, setSearch] = useState(() => initialSearch(view, state));
  const [filter, setFilter] = useState<Filter>(view === "group" ? "remaining" : "all");
  const q = useDebouncedValue(search.trim(), 200);
  const query = useActivityQuery(screen, access, page, q, filter);
  const { data } = query;
  useClampPage(page, lastPage(data), setPage);

  if (data?.view === "overview") return <Overview data={data} open={open} manage={access} />;
  if (data?.view === "manage") return <Manage data={data} open={open} access={access} />;
  const total = data?.total ?? 0;
  return (
    <>
      {view !== "manage" && view !== "overview" && (
        <>
          <label className="activity-find">
            <Search />
            <input
              type="search"
              maxLength={200}
              aria-label="Search activity"
              placeholder={view === "groups" ? "Search downloads" : "Track, artist or album"}
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(0);
              }}
              autoFocus={view === "search"}
            />
          </label>
          <PageControls
            screen={screen}
            page={page}
            total={total}
            filter={filter}
            setFilter={setFilter}
            setPage={setPage}
            q={q}
          />
        </>
      )}
      <div className="activity-feed" key={JSON.stringify([page, q, filter])}>
        <Results
          data={data}
          failed={query.isError}
          retry={() => void query.refetch()}
          open={open}
        />
      </div>
    </>
  );
}

export default function ActivityPanel({
  initial,
  close,
}: {
  initial: ActivityView;
  close: () => void;
}) {
  const { hasPermission, user } = useAuth();
  const access = user?.role === "admin";
  const [stack, setStack] = useState<Screen[]>(() =>
    initial === "overview" ||
    (!access && ["missing", "upgrades"].includes(initial)) ||
    (initial === "review" && !hasPermission("addAlbum"))
      ? []
      : [{ view: initial }],
  );
  const screen: Screen = stack.at(-1) ?? { view: "overview" };
  const title = screen.view === "group" ? screen.group.title : titles[screen.view];
  return (
    <div className="activity-panel">
      <div className="activity-heading">
        {stack.length > 0 && (
          <TooltipButton
            className="btn btn-ghost btn-icon-square"
            label="Back to activity"
            onClick={() => setStack(stack.slice(0, -1))}
          >
            <ChevronLeft />
          </TooltipButton>
        )}
        <h2>{title}</h2>
        {screen.view === "overview" && (
          <TooltipButton
            className="btn btn-ghost btn-icon-square"
            label="Search activity"
            onClick={() => setStack([{ view: "search" }])}
          >
            <Search />
          </TooltipButton>
        )}
        <TooltipButton
          className="btn btn-ghost btn-icon-square"
          label="Close Activity"
          onClick={close}
        >
          <X />
        </TooltipButton>
      </div>
      {(stack.length ? stack : [screen]).map((entry) => (
        <Activity key={entry.view} mode={entry === screen ? "visible" : "hidden"}>
          <ActivityBody
            screen={entry}
            access={access}
            open={(next) => setStack([...stack, next])}
          />
        </Activity>
      ))}
    </div>
  );
}
