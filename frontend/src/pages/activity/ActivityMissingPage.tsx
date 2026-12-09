import { useCallback, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { getApiErrorMessage, getApiErrorText } from "../../utils/api/errors.ts";
import {
  AlertCircle,
  ArrowUpCircle,
  CheckCircle2,
  Info,
  ListFilter,
  RotateCcw,
  Search,
} from "../../components/icons";
import { DotLoader } from "../../components/DotLoader";
import { SkeletonActivityList, SkeletonStatus } from "../../components/Skeletons";
import TooltipButton from "../../components/TooltipButton";
import { useToast } from "../../contexts/ToastContext";
import { formatDateTime } from "../../utils/dateTime.ts";
import { useSearchParams } from "react-router";
import { PageSectionMobileNav } from "../../components/PageSectionMobileNav";
import { parseResponse } from "hono/client";
import { flowsClient } from "../../utils/api/clients/flows.ts";
import { playlistJobsClient } from "../../utils/api/clients/playlistJobs.ts";
import { staticPlaylistsClient } from "../../utils/api/clients/staticPlaylists.ts";
import { withAuthenticatedTrackArtwork } from "../../utils/api/playlistUrls.ts";
import { queryClient, queryKeys } from "../../queryClient.ts";
import { usePlaylistStatusQuery } from "../../hooks/usePlaylistStatusQuery.ts";
import { buildWantedPath, WANTED_VIEWS } from "../../navigation/activityNavConfig";
import ActivityToolbar from "./ActivityToolbar";
import ActivityInfoModal from "./ActivityInfoModal";
import ManualMissingSearchModal from "./ManualMissingSearchModal";
import { getMissingJobKey, isCutoffUnmetJob, isMissingJob } from "./activityMissingUtils.ts";
import Tooltip from "../../components/Tooltip";
import type { PlaylistStatus } from "../../utils/playlistStats.ts";
import StatePanel from "../../components/StatePanel";
import Pagination from "../../components/Pagination";
import { useClampPage, usePageParam } from "../../hooks/usePageParam.ts";

const WANTED_PAGE_SIZE = 25;

const fetchMissingJobs = (signal?: AbortSignal) =>
  parseResponse(playlistJobsClient.wanted.$get(undefined, { init: { signal } })).then((jobs) =>
    jobs.map(withAuthenticatedTrackArtwork),
  );

type MissingPageJob = Awaited<ReturnType<typeof fetchMissingJobs>>[number];

type MissingInfoJob = MissingPageJob & { playlistName: string };

const toPlaylistInfo = (status: PlaylistStatus | undefined) => {
  const entries = [
    ...(Array.isArray(status?.flows) ? status.flows : []).map((entry) => ({
      ...entry,
      kind: "flow",
    })),
    ...(Array.isArray(status?.staticPlaylists) ? status.staticPlaylists : []).map((entry) => ({
      ...entry,
      kind: "playlist",
    })),
  ];
  return new Map(entries.map((entry) => [String(entry.id), entry]));
};

type JobDateInput = string | number | null | undefined;

type PlaylistInfo =
  ReturnType<typeof toPlaylistInfo> extends Map<string, infer Entry> ? Entry : never;

const toJobDate = (value: JobDateInput) => {
  if (value == null || (typeof value === "string" && !value.trim())) return null;
  const numericValue = Number(value);
  const date = new Date(Number.isFinite(numericValue) ? numericValue : value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const formatJobDate = (value: JobDateInput) => {
  const date = toJobDate(value);
  if (!date) return "";
  return formatDateTime(date, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
};

function resolveMissingJobCopy(
  job: MissingPageJob,
  isMissing: boolean,
  isWorking: boolean,
  operationLabel: string,
) {
  if (isWorking) {
    return {
      hint: isMissing ? "Adding re-search to Queue" : "Adding upgrade search to Queue",
      statusLabel: isMissing ? "Re-searching" : "Queuing upgrade",
      actionLabel: "Queuing search",
    };
  }
  if (isMissing) {
    return {
      hint: job.error || operationLabel,
      statusLabel: "Missing",
      actionLabel: "Re-search track",
    };
  }
  const qualityReason = job.qualityState === "below-floor" ? "Below cutoff" : "Upgrade available";
  return {
    hint: `${job.qualityLabel || "Unknown quality"} · ${qualityReason}`,
    statusLabel: "Cutoff unmet",
    actionLabel: "Search for upgrade",
  };
}

function MissingJobActionIcon({
  isWorking,
  isMissing,
}: {
  isWorking: boolean;
  isMissing: boolean;
}) {
  if (isWorking) return <DotLoader size="sm" label={null} />;
  return isMissing ? <RotateCcw aria-hidden="true" /> : <Search aria-hidden="true" />;
}

function MissingJobRow({
  job,
  playlist,
  isWorking,
  onAction,
  onInfo,
  onManualSearch,
}: {
  job: MissingPageJob;
  playlist: PlaylistInfo | undefined;
  isWorking: boolean;
  onAction: (job: MissingPageJob) => void;
  onInfo: (job: MissingInfoJob) => void;
  onManualSearch: (job: MissingPageJob) => void;
}) {
  const isMissing = isMissingJob(job);
  const operationLabel = playlist?.name || "Aurral operation";
  const meta = [job.artistName, job.albumName].filter(Boolean).join(" · ") || operationLabel;
  const { hint, statusLabel, actionLabel } = resolveMissingJobCopy(
    job,
    isMissing,
    isWorking,
    operationLabel,
  );
  const StatusIcon = isMissing ? AlertCircle : ArrowUpCircle;
  const statusTone = isMissing ? "failed" : "pending";
  const trackLabel = job.trackName || "Unknown track";

  return (
    <article className="activity-row">
      <Tooltip content={statusLabel}>
        <span
          className={`activity-row__status activity-row__status--${statusTone}`}
          aria-label={statusLabel}
        >
          <StatusIcon aria-hidden="true" />
        </span>
      </Tooltip>
      <div className="activity-row__details">
        <Tooltip content={trackLabel}>
          <h2 className="activity-row__title">{trackLabel}</h2>
        </Tooltip>
        <Tooltip content={meta}>
          <p className="activity-row__meta">{meta}</p>
        </Tooltip>
        <Tooltip content={job.error || hint}>
          <p className="activity-row__hint">{hint}</p>
        </Tooltip>
      </div>
      <span className={`activity-row__status-label activity-row__status-label--${statusTone}`}>
        {statusLabel}
      </span>
      <time className="activity-row__time" dateTime={toJobDate(job.createdAt)?.toISOString()}>
        {formatJobDate(job.createdAt)}
      </time>
      <div className="activity-row__actions">
        {isMissing ? (
          <TooltipButton
            className="native-library-icon-button"
            onClick={() => onManualSearch(job)}
            disabled={isWorking}
            label="Choose a download manually"
          >
            <ListFilter aria-hidden="true" />
          </TooltipButton>
        ) : null}
        <TooltipButton
          className="native-library-icon-button"
          onClick={() => onAction(job)}
          disabled={isWorking}
          label={actionLabel}
        >
          <MissingJobActionIcon isWorking={isWorking} isMissing={isMissing} />
        </TooltipButton>
        <TooltipButton
          className="native-library-icon-button"
          onClick={() => onInfo({ ...job, playlistName: operationLabel })}
          label={`Show ${job.trackName || "track"} details`}
        >
          <Info aria-hidden="true" />
        </TooltipButton>
      </div>
    </article>
  );
}

function SearchAllButton({
  searchingAll,
  showingCutoff,
  hasActionableJobs,
  onClick,
}: {
  searchingAll: boolean;
  showingCutoff: boolean;
  hasActionableJobs: boolean;
  onClick: () => void;
}) {
  let icon = <RotateCcw aria-hidden="true" />;
  if (searchingAll) icon = <DotLoader size="sm" label={null} />;
  else if (showingCutoff) icon = <ArrowUpCircle aria-hidden="true" />;

  let label = "Search all";
  if (searchingAll) label = showingCutoff ? "Queuing upgrades" : "Re-searching all";

  return (
    <button
      type="button"
      className="btn btn-secondary activity-toolbar__action"
      onClick={onClick}
      disabled={searchingAll || !hasActionableJobs}
      aria-busy={searchingAll}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
}

function resolveMissingEmptyCopy(hasFilter: boolean, showingCutoff: boolean) {
  if (hasFilter) {
    return {
      title: "No tracks match your filter",
      message: `${showingCutoff ? "No cutoff-unmet" : "No missing"} tracks match your filter.`,
    };
  }
  if (showingCutoff) {
    return {
      title: "No cutoff gaps",
      message: "Every track meets the quality cutoff or has an upgrade in progress.",
    };
  }
  return {
    title: "No missing tracks",
    message: "Every requested track is available or in progress.",
  };
}

function MissingJobsContent({
  error,
  visibleJobs,
  pagedJobs,
  playlistInfo,
  workingIds,
  hasFilter,
  showingCutoff,
  pageIndex,
  pageCount,
  onRetry,
  onAction,
  onInfo,
  onManualSearch,
  onChangePage,
}: {
  error: string;
  visibleJobs: MissingPageJob[];
  pagedJobs: MissingPageJob[];
  playlistInfo: Map<string, PlaylistInfo>;
  workingIds: Record<string, boolean>;
  hasFilter: boolean;
  showingCutoff: boolean;
  pageIndex: number;
  pageCount: number;
  onRetry: () => void;
  onAction: (job: MissingPageJob) => void;
  onInfo: (job: MissingInfoJob) => void;
  onManualSearch: (job: MissingPageJob) => void;
  onChangePage: (page: number) => void;
}) {
  if (error) {
    return (
      <StatePanel
        role="alert"
        icon={<AlertCircle />}
        title="Couldn’t load wanted tracks"
        message={error}
        onRetry={onRetry}
      />
    );
  }
  if (visibleJobs.length === 0) {
    const copy = resolveMissingEmptyCopy(hasFilter, showingCutoff);
    return (
      <StatePanel
        icon={<CheckCircle2 className="artist-icon-lg" />}
        title={copy.title}
        message={copy.message}
      />
    );
  }
  return (
    <div className="activity-list">
      {pagedJobs.map((job) => (
        <MissingJobRow
          key={getMissingJobKey(job)}
          job={job}
          playlist={playlistInfo.get(String(job.playlistType))}
          isWorking={workingIds[getMissingJobKey(job)] === true}
          onAction={onAction}
          onInfo={onInfo}
          onManualSearch={onManualSearch}
        />
      ))}
      <Pagination
        page={pageIndex}
        pageCount={pageCount}
        label={`${showingCutoff ? "Cutoff unmet" : "Missing"} pages`}
        onChange={onChangePage}
      />
    </div>
  );
}

function resolveWantedLoadError(jobsError: Error | null, statusError: Error | null) {
  return (
    getApiErrorText(jobsError, "message") ||
    getApiErrorText(statusError, "message") ||
    jobsError?.message ||
    statusError?.message ||
    ""
  );
}

export default function ActivityMissingPage() {
  const [searchParams] = useSearchParams();
  const { showError, showSuccess } = useToast();
  const [infoJob, setInfoJob] = useState<MissingInfoJob | null>(null);
  const [manualSearchJob, setManualSearchJob] = useState<MissingPageJob | null>(null);
  const [workingIds, setWorkingIds] = useState<Record<string, boolean>>({});
  const [filterValue, setFilterValue] = useState("");
  const [searchingAll, setSearchingAll] = useState(false);
  const [pageIndex, setPageIndex] = usePageParam();
  const jobsQueryKey = queryKeys.wantedJobs;
  const jobsQuery = useQuery({
    queryKey: jobsQueryKey,
    queryFn: ({ signal }) => fetchMissingJobs(signal),
    staleTime: 15_000,
  });
  const statusQuery = usePlaylistStatusQuery();
  const jobs = useMemo(() => jobsQuery.data ?? [], [jobsQuery.data]);
  const playlistInfo = useMemo(() => toPlaylistInfo(statusQuery.data), [statusQuery.data]);
  const loading = jobsQuery.isPending || statusQuery.isPending;
  const error = resolveWantedLoadError(jobsQuery.error, statusQuery.error);
  const activeTab = searchParams.get("tab") === "cutoff" ? "cutoff" : "missing";
  const showingCutoff = activeTab === "cutoff";
  const filterPlaceholder = showingCutoff ? "Filter cutoff unmet" : "Filter missing tracks";
  const wantedMobileNav = (
    <PageSectionMobileNav
      sections={WANTED_VIEWS}
      activeId={activeTab}
      label="Wanted"
      getSectionPath={buildWantedPath}
      selectId="wanted-view-select"
    />
  );

  const loadJobs = useCallback(async () => {
    await Promise.all([jobsQuery.refetch(), statusQuery.fetchStatus()]);
  }, [jobsQuery, statusQuery]);

  const visibleJobs = useMemo(() => {
    const query = filterValue.trim().toLocaleLowerCase();
    return jobs.filter((job) => {
      if (showingCutoff ? !isCutoffUnmetJob(job) : !isMissingJob(job)) return false;
      if (!query) return true;
      return [job.trackName, job.artistName, job.albumName, job.error]
        .filter(Boolean)
        .join(" ")
        .toLocaleLowerCase()
        .includes(query);
    });
  }, [filterValue, jobs, showingCutoff]);
  const pageCount = Math.ceil(visibleJobs.length / WANTED_PAGE_SIZE);
  useClampPage(pageIndex, loading ? undefined : Math.max(pageCount, 1), setPageIndex);
  const pagedJobs = visibleJobs.slice(
    (pageIndex - 1) * WANTED_PAGE_SIZE,
    pageIndex * WANTED_PAGE_SIZE,
  );
  const changeFilter = (value: string) => {
    setFilterValue(value);
    if (pageIndex > 1) setPageIndex(1, { replace: true });
  };
  const actionableJobs = jobs.filter((job) =>
    showingCutoff ? isCutoffUnmetJob(job) : isMissingJob(job),
  );
  const hasActionableJobs = actionableJobs.length > 0;

  const handleAction = async (job: MissingPageJob) => {
    const id = getMissingJobKey(job);
    if (!id || workingIds[id]) return;
    const isMissing = isMissingJob(job);
    setWorkingIds((current) => ({ ...current, [id]: true }));
    try {
      if (isMissing) {
        const playlist = playlistInfo.get(String(job.playlistType));
        const playlistId = encodeURIComponent(job.playlistType);
        const jobId = encodeURIComponent(job.id);
        await parseResponse(
          playlist?.kind === "playlist"
            ? staticPlaylistsClient["static-playlists"][":playlistId"].tracks[
                ":jobId"
              ].research.$post({ param: { playlistId, jobId } })
            : flowsClient.flows[":flowId"].tracks[":jobId"].research.$post({
                param: { flowId: playlistId, jobId },
              }),
        );
      } else {
        await parseResponse(
          playlistJobsClient["quality-upgrades"][":playlistId"][":jobId"].$post({
            param: {
              playlistId: encodeURIComponent(job.playlistType),
              jobId: encodeURIComponent(job.id),
            },
          }),
        );
      }
      queryClient.setQueryData<MissingPageJob[]>(jobsQueryKey, (current) =>
        (current ?? []).filter((entry) => getMissingJobKey(entry) !== id),
      );
      setWorkingIds((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      });
      showSuccess(
        isMissing
          ? `Re-searching ${job.trackName || "track"}`
          : `Upgrade search queued for ${job.trackName || "track"}`,
      );
    } catch (requestError) {
      setWorkingIds((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      });
      showError(
        getApiErrorMessage(
          requestError,
          isMissing ? "Failed to re-search track" : "Failed to search for an upgrade",
        ),
      );
    }
  };

  const handleSearchAll = useCallback(async () => {
    if (searchingAll || !hasActionableJobs) return;
    setSearchingAll(true);
    setWorkingIds((current) =>
      Object.fromEntries([
        ...Object.entries(current),
        ...actionableJobs.map((job) => [getMissingJobKey(job), true] as const),
      ]),
    );
    try {
      const ids = new Set(actionableJobs.map(getMissingJobKey));
      if (showingCutoff) {
        await parseResponse(playlistJobsClient["quality-upgrades"].$post());
        setWorkingIds((current) => {
          const next = { ...current };
          for (const id of ids) delete next[id];
          return next;
        });
        void jobsQuery.refetch();
        showSuccess("Searching for upgrades in the background");
      } else {
        await parseResponse(playlistJobsClient["research-missing"].$post());
        queryClient.setQueryData<MissingPageJob[]>(queryKeys.wantedJobs, (current) =>
          (current ?? []).filter((entry) => !ids.has(getMissingJobKey(entry))),
        );
        setWorkingIds((current) => {
          const next = { ...current };
          for (const id of ids) delete next[id];
          return next;
        });
        showSuccess(`Re-searching ${ids.size} missing track${ids.size === 1 ? "" : "s"}`);
      }
    } catch (requestError) {
      setWorkingIds((current) => {
        const next = { ...current };
        for (const job of actionableJobs) {
          delete next[getMissingJobKey(job)];
        }
        return next;
      });
      showError(
        getApiErrorMessage(
          requestError,
          showingCutoff ? "Failed to search for upgrades" : "Failed to re-search missing tracks",
        ),
      );
    } finally {
      setSearchingAll(false);
    }
  }, [
    actionableJobs,
    hasActionableJobs,
    jobsQuery,
    searchingAll,
    showingCutoff,
    showError,
    showSuccess,
  ]);

  const searchAllButton = (
    <SearchAllButton
      searchingAll={searchingAll}
      showingCutoff={showingCutoff}
      hasActionableJobs={hasActionableJobs}
      onClick={() => void handleSearchAll()}
    />
  );

  if (loading) {
    return (
      <section className="activity-page__missing" aria-label="Wanted tracks">
        {wantedMobileNav}
        <ActivityToolbar
          filterValue={filterValue}
          onFilterChange={changeFilter}
          action={searchAllButton}
          placeholder={filterPlaceholder}
        />
        <SkeletonStatus label="Loading wanted tracks">
          <SkeletonActivityList count={8} hint actions={3} />
        </SkeletonStatus>
      </section>
    );
  }

  return (
    <section className="activity-page__missing" aria-label="Wanted tracks">
      {wantedMobileNav}
      <ActivityToolbar
        filterValue={filterValue}
        onFilterChange={changeFilter}
        action={searchAllButton}
        placeholder={filterPlaceholder}
      />
      <MissingJobsContent
        error={error}
        visibleJobs={visibleJobs}
        pagedJobs={pagedJobs}
        playlistInfo={playlistInfo}
        workingIds={workingIds}
        hasFilter={filterValue.trim().length > 0}
        showingCutoff={showingCutoff}
        pageIndex={pageIndex}
        pageCount={pageCount}
        onRetry={() => void loadJobs()}
        onAction={(job) => void handleAction(job)}
        onInfo={setInfoJob}
        onManualSearch={setManualSearchJob}
        onChangePage={setPageIndex}
      />
      <ActivityInfoModal item={infoJob} onClose={() => setInfoJob(null)} />
      <ManualMissingSearchModal
        job={manualSearchJob}
        onClose={() => setManualSearchJob(null)}
        onQueued={(job) => {
          const id = getMissingJobKey(job);
          queryClient.setQueryData<MissingPageJob[]>(jobsQueryKey, (current) =>
            (current ?? []).filter((entry) => getMissingJobKey(entry) !== id),
          );
          showSuccess(`Downloading ${job.trackName || "selected track"}`);
        }}
        onLocalFile={(job) => {
          const id = getMissingJobKey(job);
          queryClient.setQueryData<MissingPageJob[]>(jobsQueryKey, (current) =>
            (current ?? []).filter((entry) => getMissingJobKey(entry) !== id),
          );
          showSuccess(`Added ${job.trackName || "selected track"}`);
        }}
      />
    </section>
  );
}
