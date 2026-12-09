import "./ActivityPage.css";
import { useState, useEffect, useMemo, useCallback } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { requestsClient } from "../utils/api/clients/requests.ts";
import { playlistJobsClient } from "../utils/api/clients/playlistJobs.ts";
import { playlistWorkerClient } from "../utils/api/clients/playlistWorker.ts";
import { getStagingStreamUrl } from "../utils/api/playlistUrls.ts";
import { useAudioQueue } from "../contexts/audioQueueContext";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { useWebSocketChannel } from "../hooks/useWebSocket";
import { getActivityPollIntervalMs } from "../utils/requestScheduling.ts";
import { PageSectionMobileNav } from "../components/PageSectionMobileNav";
import {
  ACTIVITY_VIEWS,
  DEFAULT_ACTIVITY_VIEW,
  buildActivityPath,
  normalizeActivityView,
} from "../navigation/activityNavConfig";
import {
  buildHistoryListEntries,
  isAlbumActivityRequest,
  type ActivityListEntry,
} from "./activity/activityListUtils";
import ActivityRequestRow from "./activity/ActivityRequestRow";
import ActivityAlbumRow from "./activity/ActivityAlbumRow";
import ActivityStatusTabs from "./activity/ActivityStatusTabs";
import ActivityRetryAll from "./activity/ActivityRetryAll";
import ActivityMissingPage from "./activity/ActivityMissingPage";
import ActivityInfoModal from "./activity/ActivityInfoModal";
import ManualMissingSearchModal, {
  type ManualSearchJob,
} from "./activity/ManualMissingSearchModal";
import ActivityCauses from "./activity/ActivityCauses";
import { getApiErrorText } from "../utils/api/errors.ts";

import { Navigate, useParams, useSearchParams } from "react-router";
import RouteLink from "../components/RouteLink";
import { AlertCircle, Music, Pause, Play, X } from "../components/icons";
import { SkeletonActivityList, SkeletonStatus } from "../components/Skeletons";
import { queryClient, queryKeys } from "../queryClient.ts";
import {
  normalizeActivityStatus,
  retryAllStatus,
  type ActivityRequest,
  type ActivityStatus,
} from "../../../lib/activity.ts";
import StatePanel from "../components/StatePanel";
import { ConfirmModal } from "../components/ConfirmModal";
import Pagination from "../components/Pagination";
import { useClampPage, usePageParam } from "../hooks/usePageParam.ts";

type ActivityPageData = Omit<InferResponseType<typeof requestsClient.page.$get, 200>, "items"> & {
  items: ActivityRequest[];
};

const loadActivityPage = (
  {
    view,
    status,
    cause,
    offset,
    refresh,
  }: {
    view: "queue" | "history";
    status: ActivityStatus | null;
    cause: string | null;
    offset: number;
    refresh: boolean;
  },
  signal: AbortSignal,
): Promise<ActivityPageData> =>
  parseResponse(
    requestsClient.page.$get(
      {
        query: {
          view,
          status: status ?? undefined,
          cause: cause ?? undefined,
          offset: String(offset),
          limit: String(ACTIVITY_PAGE_SIZE),
          refresh: refresh ? "1" : undefined,
        },
      },
      { init: { signal } },
    ),
  );

const ACTIVITY_PAGE_SIZE = 25;

const QUEUE_EMPTY_STATE = {
  title: "Nothing queued",
};

const HISTORY_EMPTY_STATE = {
  title: "No activity yet",
};

function getActivityViewLabel(activeView: string, isCutoffView: boolean) {
  if (activeView === "missing") return isCutoffView ? "Cutoff unmet" : "Missing";
  return ACTIVITY_VIEWS.find((entry) => entry.id === activeView)?.label || "Activity";
}

function getActivityDocumentTitle(activeView: string, isCutoffView: boolean) {
  if (activeView === "queue") return "Queued - Activity";
  if (activeView === "history") return "History - Activity";
  if (activeView === "missing") return `${isCutoffView ? "Cutoff unmet" : "Missing"} - Wanted`;
  return "Activity";
}

function applyDownloadControlUpdate(
  item: ActivityRequest,
  action: "cancel" | "retry",
  cancelling: boolean,
): ActivityRequest {
  const trackLabel = item.trackName || "track";
  if (action === "retry") {
    return {
      ...item,
      status: "processing",
      statusLabel: "Searching",
      title: `Searching for ${trackLabel}`,
      inQueue: true,
      requestedAt: new Date().toISOString(),
    };
  }
  return {
    ...item,
    status: cancelling ? "processing" : "cancelled",
    statusLabel: cancelling ? "Cancelling" : "Cancelled",
    title: cancelling ? `Cancelling ${trackLabel}` : `Cancelled ${trackLabel}`,
    inQueue: cancelling,
  };
}

function ActivityQueueToolbarActions({
  isQueueView,
  canPauseQueue,
  cancelableCount,
  paused,
  pausePending,
  onTogglePause,
  onConfirmCancelAll,
}: {
  isQueueView: boolean;
  canPauseQueue: boolean;
  cancelableCount: number;
  paused: boolean;
  pausePending: boolean;
  onTogglePause: () => void;
  onConfirmCancelAll: () => void;
}) {
  if (!isQueueView || (!canPauseQueue && cancelableCount <= 0)) return null;
  return (
    <div className="activity-toolbar__group activity-toolbar__group--end">
      {canPauseQueue ? (
        <button
          type="button"
          className={`btn ${paused ? "btn-primary" : "btn-secondary"} activity-toolbar__action`}
          aria-label={paused ? "Resume downloads" : "Pause downloads"}
          disabled={pausePending}
          onClick={onTogglePause}
        >
          {paused ? <Play aria-hidden="true" /> : <Pause aria-hidden="true" />}
          <span>{paused ? "Resume" : "Pause"}</span>
        </button>
      ) : null}
      {cancelableCount > 0 ? (
        <button
          type="button"
          className="btn btn-secondary activity-toolbar__action"
          onClick={onConfirmCancelAll}
        >
          <X aria-hidden="true" />
          <span>Cancel all</span>
        </button>
      ) : null}
    </div>
  );
}

function ActivityFeedList({
  listEntries,
  error,
  activeStatus,
  emptyTitle,
  isQueueView,
  pageIndex,
  pageCount,
  activeViewLabel,
  rowProps,
  onChangePage,
}: {
  listEntries: ActivityListEntry[];
  error: string | undefined;
  activeStatus: ActivityStatus | null;
  emptyTitle: string;
  isQueueView: boolean;
  pageIndex: number;
  pageCount: number;
  activeViewLabel: string;
  rowProps: Omit<Parameters<typeof ActivityRequestRow>[0], "request">;
  onChangePage: (page: number) => void;
}) {
  if (listEntries.length === 0) {
    if (error) return null;
    return (
      <StatePanel
        icon={<Music className="artist-icon-lg" />}
        title={activeStatus ? "No matches" : emptyTitle}
      >
        {isQueueView && !activeStatus ? (
          <RouteLink to="/" className="btn btn-primary">
            Start discovering
          </RouteLink>
        ) : null}
      </StatePanel>
    );
  }

  return (
    <div className="activity-list">
      {listEntries.map((entry) => {
        if (entry.type === "date") {
          return (
            <div key={entry.key} className="activity-list__date-group">
              {entry.label}
            </div>
          );
        }
        return isAlbumActivityRequest(entry.request) ? (
          <ActivityAlbumRow key={entry.key} request={entry.request} {...rowProps} />
        ) : (
          <ActivityRequestRow key={entry.key} request={entry.request} {...rowProps} />
        );
      })}
      <Pagination
        page={pageIndex}
        pageCount={pageCount}
        label={`${activeViewLabel} pages`}
        onChange={onChangePage}
      />
    </div>
  );
}

function useActivityJobActions(params: {
  activityQueryKey: readonly unknown[];
  pageQueryKey: readonly unknown[];
  onErrorMessage: (message: string) => void;
  onCancelAllSettled: () => void;
}) {
  const { activityQueryKey, pageQueryKey, onErrorMessage, onCancelAllSettled } = params;
  const [reviewingJobs, setReviewingJobs] = useState<Record<string, "approve" | "deny">>({});
  const [controllingJobs, setControllingJobs] = useState<Record<string, "cancel" | "retry">>({});
  const [jobErrors, setJobErrors] = useState<Record<string, string>>({});

  const updateRequests = useCallback(
    (updater: (prev: ActivityRequest[]) => ActivityRequest[]) => {
      queryClient.setQueryData<ActivityPageData>(pageQueryKey, (current) =>
        current ? { ...current, items: updater(current.items) } : current,
      );
    },
    [pageQueryKey],
  );
  const settleReviewedJob = useCallback(
    async (jobId: string, changes: Partial<ActivityRequest>) => {
      await queryClient.cancelQueries({ queryKey: activityQueryKey });
      updateRequests((prev) =>
        prev.map((r) =>
          r.jobId === jobId
            ? {
                ...r,
                ...changes,
                inQueue: false,
                title: `${changes.statusLabel} ${r.title.replace(/^Review needed for /, "") || "track"}`,
              }
            : r,
        ),
      );
      void queryClient.invalidateQueries({ queryKey: activityQueryKey });
    },
    [activityQueryKey, updateRequests],
  );
  const approveMutation = useMutation({
    mutationFn: (jobId: string) =>
      parseResponse(
        playlistJobsClient.jobs[":jobId"].approve.$post({
          param: { jobId: encodeURIComponent(jobId) },
        }),
      ),
  });
  const denyMutation = useMutation({
    mutationFn: (jobId: string) =>
      parseResponse(
        playlistJobsClient.jobs[":jobId"].deny.$post({
          param: { jobId: encodeURIComponent(jobId) },
        }),
      ),
  });
  const cancelAllMutation = useMutation({
    mutationFn: (cause: string | null) =>
      parseResponse(playlistJobsClient.jobs.cancel.$post({ query: { cause: cause ?? undefined } })),
    onError: () => onErrorMessage("Failed to cancel downloads."),
    onSettled: () => {
      onCancelAllSettled();
      void queryClient.invalidateQueries({ queryKey: activityQueryKey });
    },
  });
  const pauseMutation = useMutation({
    mutationFn: (pause: boolean) =>
      parseResponse(playlistWorkerClient.worker.settings.$put({ json: { paused: pause } })),
    onError: (_, pause) =>
      onErrorMessage(pause ? "Failed to pause downloads." : "Failed to resume downloads."),
    onSettled: () => queryClient.invalidateQueries({ queryKey: activityQueryKey }),
  });

  const reviewBlockedJob = async (jobId: string | null | undefined, action: "approve" | "deny") => {
    if (!jobId || reviewingJobs[jobId]) return;
    setReviewingJobs((prev) => ({ ...prev, [jobId]: action }));
    try {
      if (action === "approve") {
        await approveMutation.mutateAsync(jobId);
        await settleReviewedJob(jobId, { status: "completed", statusLabel: "Downloaded" });
      } else {
        await denyMutation.mutateAsync(jobId);
        await settleReviewedJob(jobId, { status: "failed", statusLabel: "Denied" });
      }
      setJobErrors(({ [jobId]: _, ...rest }) => rest);
    } catch (jobError) {
      setJobErrors((prev) => ({
        ...prev,
        [jobId]:
          getApiErrorText(jobError, "message") ||
          getApiErrorText(jobError, "error") ||
          (action === "approve" ? "Failed to approve" : "Failed to deny"),
      }));
    } finally {
      setReviewingJobs(({ [jobId]: _, ...rest }) => rest);
    }
  };

  const controlDownloadJob = async (
    jobId: string | null | undefined,
    action: "cancel" | "retry",
  ) => {
    if (!jobId || controllingJobs[jobId]) return;
    setControllingJobs((prev) => ({ ...prev, [jobId]: action }));
    try {
      const param = { jobId: encodeURIComponent(jobId) };
      const result =
        action === "cancel"
          ? await parseResponse(playlistJobsClient.jobs[":jobId"].cancel.$post({ param }))
          : await parseResponse(playlistJobsClient.jobs[":jobId"].retry.$post({ param }));
      const cancelling = action === "cancel" && result.status === "cancel_requested";
      updateRequests((prev) =>
        prev.map((item) =>
          item.jobId === jobId ? applyDownloadControlUpdate(item, action, cancelling) : item,
        ),
      );
      setJobErrors(({ [jobId]: _, ...rest }) => rest);
      void queryClient.invalidateQueries({ queryKey: activityQueryKey });
    } catch (jobError) {
      setJobErrors((prev) => ({
        ...prev,
        [jobId]:
          getApiErrorText(jobError, "message") ||
          getApiErrorText(jobError, "error") ||
          (action === "cancel" ? "Failed to cancel" : "Failed to retry"),
      }));
    } finally {
      setControllingJobs(({ [jobId]: _, ...rest }) => rest);
    }
  };

  return {
    reviewingJobs,
    controllingJobs,
    jobErrors,
    cancelAllMutation,
    pauseMutation,
    reviewBlockedJob,
    controlDownloadJob,
  };
}

function useActivityLiveRefresh(
  activityQueryKey: readonly unknown[],
  isMissingView: boolean,
  hasFlowAccess: boolean,
) {
  const refreshFromStatusEvent = useCallback(() => {
    if (document.hidden) return;
    queryClient.refetchQueries({
      queryKey: isMissingView ? queryKeys.wantedJobs : activityQueryKey,
      type: "active",
    });
  }, [activityQueryKey, isMissingView]);
  const { isConnected: activityWsConnected } = useWebSocketChannel(
    "playlists",
    (message) => {
      if (message.type === "playlist_status") refreshFromStatusEvent();
    },
    { enabled: hasFlowAccess },
  );
  useEffect(() => {
    if (activityWsConnected) refreshFromStatusEvent();
  }, [activityWsConnected, refreshFromStatusEvent]);

  useEffect(() => {
    if (isMissingView) return undefined;
    const handleFocus = () => {
      queryClient.refetchQueries({ queryKey: activityQueryKey, type: "active" });
    };
    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        queryClient.refetchQueries({ queryKey: activityQueryKey, type: "active" });
      }
    };
    window.addEventListener("focus", handleFocus);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("focus", handleFocus);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [activityQueryKey, isMissingView]);

  return activityWsConnected;
}

function ActivityPageHeader({
  activeViewLabel,
  activeView,
  isMissingView,
}: {
  activeViewLabel: string;
  activeView: string;
  isMissingView: boolean;
}) {
  return (
    <>
      <header className="activity-page__header">
        <h1 className="page-title">{activeViewLabel}</h1>
      </header>
      {!isMissingView ? (
        <PageSectionMobileNav
          sections={ACTIVITY_VIEWS.filter((entry) => entry.id !== "missing")}
          activeId={activeView}
          label="Activity"
          getSectionPath={buildActivityPath}
          selectId="activity-view-select"
        />
      ) : null}
    </>
  );
}

function ActivityPageModals({
  infoRequest,
  manualSearchJob,
  confirmingCancelAll,
  cause,
  cancelableCount,
  cancellingAll,
  onCloseInfo,
  onCloseManualSearch,
  onManualQueued,
  onManualLocalFile,
  onCancelConfirmAll,
  onConfirmCancelAll,
}: {
  infoRequest: ActivityRequest | null;
  manualSearchJob: ManualSearchJob | null;
  confirmingCancelAll: boolean;
  cause: string | null;
  cancelableCount: number;
  cancellingAll: boolean;
  onCloseInfo: () => void;
  onCloseManualSearch: () => void;
  onManualQueued: (job: ManualSearchJob) => void;
  onManualLocalFile: (job: ManualSearchJob) => void;
  onCancelConfirmAll: () => void;
  onConfirmCancelAll: () => void;
}) {
  return (
    <>
      <ActivityInfoModal item={infoRequest} onClose={onCloseInfo} />
      <ManualMissingSearchModal
        job={manualSearchJob}
        onClose={onCloseManualSearch}
        onQueued={onManualQueued}
        onLocalFile={onManualLocalFile}
      />
      <ConfirmModal
        open={confirmingCancelAll}
        title={cause ? "Cancel these downloads?" : "Cancel all downloads?"}
        body={`${cancelableCount} ${cancelableCount === 1 ? "download" : "downloads"} will stop. You can retry each one from History.`}
        confirmLabel="Cancel all"
        cancelLabel="Keep"
        busyLabel="Cancelling"
        busy={cancellingAll}
        onCancel={onCancelConfirmAll}
        onConfirm={onConfirmCancelAll}
      />
    </>
  );
}

function useActivityPageData(params: {
  userId: number | undefined;
  activeView: string;
  activeStatus: ActivityStatus | null;
  requestedCause: string | null;
  pageIndex: number;
  setPageIndex: (page: number, options?: { replace?: boolean }) => void;
  hasFlowAccess: boolean;
}) {
  const isQueueView = params.activeView === "queue";
  const isHistoryView = params.activeView === "history";
  const isMissingView = params.activeView === "missing";
  const activityQueryKey = useMemo(
    () => queryKeys.activityRequests(params.userId),
    [params.userId],
  );
  const activityWsConnected = useActivityLiveRefresh(
    activityQueryKey,
    isMissingView,
    params.hasFlowAccess,
  );
  const pageView = isHistoryView ? "history" : "queue";
  const pageQueryKey = useMemo(
    () => [
      ...activityQueryKey,
      pageView,
      params.activeStatus,
      params.requestedCause,
      params.pageIndex,
    ],
    [activityQueryKey, pageView, params.activeStatus, params.requestedCause, params.pageIndex],
  );
  const activityQuery = useQuery({
    queryKey: pageQueryKey,
    queryFn: ({ signal }) =>
      loadActivityPage(
        {
          view: pageView,
          status: params.activeStatus,
          cause: params.requestedCause,
          offset: (params.pageIndex - 1) * ACTIVITY_PAGE_SIZE,
          refresh: isQueueView,
        },
        signal,
      ),
    enabled: !isMissingView,
    placeholderData: (previous) => (previous?.view === pageView ? previous : undefined),
    staleTime: isQueueView ? 0 : 30_000,
    refetchInterval: isMissingView
      ? false
      : getActivityPollIntervalMs({
          isConnected: activityWsConnected,
          isListLikeView: isQueueView,
        }),
    refetchIntervalInBackground: false,
  });
  const page = activityQuery.data;
  const pageCount = Math.ceil((page?.matching ?? 0) / ACTIVITY_PAGE_SIZE);
  useClampPage(
    params.pageIndex,
    page && !activityQuery.isPlaceholderData ? Math.max(pageCount, 1) : undefined,
    params.setPageIndex,
  );
  const visibleRequests = page?.items;
  const listEntries = useMemo(() => {
    if (!visibleRequests) return [];
    if (isQueueView) {
      return visibleRequests.map((request): ActivityListEntry => ({
        type: "item",
        request,
        key: request.id,
      }));
    }
    return buildHistoryListEntries(visibleRequests);
  }, [isQueueView, visibleRequests]);

  return { activityQueryKey, pageQueryKey, activityQuery, page, pageCount, listEntries };
}

function resolveActivityError(localError: string | null, queryError: Error | null) {
  return localError || getApiErrorText(queryError, "message") || queryError?.message;
}

function normalizeLoadedPage(page: ActivityPageData | undefined) {
  if (!page) {
    return {
      cancelableCount: 0,
      retryableCount: 0,
      paused: false,
      activeCause: null,
      causes: [],
      total: 0,
      filters: [],
    };
  }
  return {
    cancelableCount: page.cancelable,
    retryableCount: page.retryable ?? 0,
    paused: page.paused,
    activeCause: page.cause,
    causes: page.causes,
    total: page.total,
    filters: page.filters,
  };
}

function ActivityStatusBanners({
  isQueueView,
  paused,
  error,
  onRetryLoad,
}: {
  isQueueView: boolean;
  paused: boolean;
  error: string | undefined;
  onRetryLoad: () => void;
}) {
  return (
    <>
      {isQueueView && paused ? (
        <p className="activity-paused" role="status">
          <Pause aria-hidden="true" />
          Downloads are paused. Tracks already downloading will finish.
        </p>
      ) : null}
      {error ? (
        <StatePanel
          role="alert"
          icon={<AlertCircle />}
          title="Couldn’t load activity"
          message={error !== "Failed to load activity." ? error : null}
          onRetry={onRetryLoad}
        />
      ) : null}
    </>
  );
}

function ActivityLoadedView({
  header,
  page,
  isQueueView,
  isAdmin,
  canPauseQueue,
  hasFlowAccess,
  activeStatus,
  activeViewLabel,
  pageIndex,
  pageCount,
  listEntries,
  error,
  currentTrack,
  isPlaying,
  jobActions,
  infoRequest,
  manualSearchJob,
  confirmingCancelAll,
  onSetFilter,
  onSetActiveStatus,
  onRetryLoad,
  onChangePage,
  onOpenConfirmCancelAll,
  onCloseConfirmCancelAll,
  onSelectManualSearch,
  onCloseManualSearch,
  onManualQueued,
  onManualLocalFile,
  onPreview,
  onSelectInfo,
}: {
  header: ReturnType<typeof ActivityPageHeader>;
  page: ActivityPageData | undefined;
  isQueueView: boolean;
  isAdmin: boolean;
  canPauseQueue: boolean;
  hasFlowAccess: boolean;
  activeStatus: ActivityStatus | null;
  activeViewLabel: string;
  pageIndex: number;
  pageCount: number;
  listEntries: ActivityListEntry[];
  error: string | undefined;
  currentTrack: ReturnType<typeof useAudioQueue>["currentTrack"];
  isPlaying: boolean;
  jobActions: ReturnType<typeof useActivityJobActions>;
  infoRequest: ActivityRequest | null;
  manualSearchJob: ManualSearchJob | null;
  confirmingCancelAll: boolean;
  onSetFilter: (key: "status" | "cause", value: string | null) => void;
  onSetActiveStatus: (status: string | null) => void;
  onRetryLoad: () => void;
  onChangePage: (page: number) => void;
  onOpenConfirmCancelAll: () => void;
  onCloseConfirmCancelAll: () => void;
  onSelectManualSearch: (job: ManualSearchJob) => void;
  onCloseManualSearch: () => void;
  onManualQueued: (job: ManualSearchJob) => void;
  onManualLocalFile: (job: ManualSearchJob) => void;
  onPreview: (request: ActivityRequest) => void;
  onSelectInfo: (request: ActivityRequest | null) => void;
}) {
  const { cancelableCount, retryableCount, paused, activeCause, causes, total, filters } =
    normalizeLoadedPage(page);
  const retryStatus = retryAllStatus(activeStatus);
  const emptyTitle = (isQueueView ? QUEUE_EMPTY_STATE : HISTORY_EMPTY_STATE).title;

  return (
    <div className="activity-page">
      {header}
      <ActivityCauses
        causes={causes}
        active={activeCause}
        isAdmin={isAdmin}
        onSelect={(cause) => onSetFilter("cause", cause)}
      />
      <ActivityStatusTabs
        total={total}
        filters={filters}
        active={activeStatus}
        onChange={onSetActiveStatus}
        action={
          <>
            <ActivityQueueToolbarActions
              isQueueView={isQueueView}
              canPauseQueue={canPauseQueue}
              cancelableCount={cancelableCount}
              paused={paused}
              pausePending={jobActions.pauseMutation.isPending}
              onTogglePause={() => jobActions.pauseMutation.mutate(!paused)}
              onConfirmCancelAll={onOpenConfirmCancelAll}
            />
            {retryStatus && retryableCount > 0 ? (
              <ActivityRetryAll status={retryStatus} count={retryableCount} />
            ) : null}
          </>
        }
      />
      <ActivityStatusBanners
        isQueueView={isQueueView}
        paused={paused}
        error={error}
        onRetryLoad={onRetryLoad}
      />
      <ActivityFeedList
        listEntries={listEntries}
        error={error}
        activeStatus={activeStatus}
        emptyTitle={emptyTitle}
        isQueueView={isQueueView}
        pageIndex={pageIndex}
        pageCount={pageCount}
        activeViewLabel={activeViewLabel}
        rowProps={{
          reviewingJobs: jobActions.reviewingJobs,
          controllingJobs: jobActions.controllingJobs,
          hasPlaylistAccess: hasFlowAccess,
          jobErrors: jobActions.jobErrors,
          currentTrack,
          isPlaying,
          onApprove: (jobId) => void jobActions.reviewBlockedJob(jobId, "approve"),
          onDeny: (jobId) => void jobActions.reviewBlockedJob(jobId, "deny"),
          onCancel: (jobId) => void jobActions.controlDownloadJob(jobId, "cancel"),
          onRetry: (jobId) => void jobActions.controlDownloadJob(jobId, "retry"),
          onManualSearch: ({ jobId, trackName, artistName }) => {
            if (jobId) onSelectManualSearch({ id: jobId, trackName, artistName });
          },
          onPreview,
          onInfo: onSelectInfo,
        }}
        onChangePage={onChangePage}
      />
      <ActivityPageModals
        infoRequest={infoRequest}
        manualSearchJob={manualSearchJob}
        confirmingCancelAll={confirmingCancelAll}
        cause={activeCause}
        cancelableCount={cancelableCount}
        cancellingAll={jobActions.cancelAllMutation.isPending}
        onCloseInfo={() => onSelectInfo(null)}
        onCloseManualSearch={onCloseManualSearch}
        onManualQueued={onManualQueued}
        onManualLocalFile={onManualLocalFile}
        onCancelConfirmAll={onCloseConfirmCancelAll}
        onConfirmCancelAll={() => jobActions.cancelAllMutation.mutate(activeCause)}
      />
    </div>
  );
}

function resolveActivityViewState(viewParam: string | undefined, searchParams: URLSearchParams) {
  const activeView = normalizeActivityView(viewParam);
  const isCutoffView = searchParams.get("tab") === "cutoff";
  return {
    activeView,
    activeStatus: normalizeActivityStatus(activeView, searchParams.get("status")),
    requestedCause: activeView === "queue" ? searchParams.get("cause") : null,
    isQueueView: activeView === "queue",
    isHistoryView: activeView === "history",
    isMissingView: activeView === "missing",
    isCutoffView,
    shouldRedirectView: Boolean(viewParam && activeView !== viewParam),
    activeViewLabel: getActivityViewLabel(activeView, isCutoffView),
  };
}

function ActivityPage() {
  const { view: viewParam } = useParams();
  const { user, hasFeature } = useAuth();
  const isAdmin = user?.role === "admin";
  const canPauseQueue = isAdmin && hasFeature("queuePause");
  const hasFlowAccess = isAdmin || Boolean(user?.permissions.accessPlaylists);
  const [localError, setLocalError] = useState<string | null>(null);
  const [infoRequest, setInfoRequest] = useState<ActivityRequest | null>(null);
  const [manualSearchJob, setManualSearchJob] = useState<ManualSearchJob | null>(null);
  const { showSuccess } = useToast();
  const [confirmingCancelAll, setConfirmingCancelAll] = useState(false);

  const { playTrack, currentTrack, isPlaying, togglePlayPause } = useAudioQueue();

  const [searchParams, setSearchParams] = useSearchParams();
  const [pageIndex, setPageIndex] = usePageParam();
  const {
    activeView,
    activeStatus,
    requestedCause,
    isQueueView,
    isHistoryView,
    isMissingView,
    isCutoffView,
    shouldRedirectView,
    activeViewLabel,
  } = resolveActivityViewState(viewParam, searchParams);
  useDocumentTitle(getActivityDocumentTitle(activeView, isCutoffView));

  const data = useActivityPageData({
    userId: user?.id,
    activeView,
    activeStatus,
    requestedCause,
    pageIndex,
    setPageIndex,
    hasFlowAccess,
  });

  const setFilter = (key: "status" | "cause", value: string | null) =>
    setSearchParams(
      (current) => {
        const params = new URLSearchParams(current);
        params.delete("page");
        if (value) params.set(key, value);
        else params.delete(key);
        return params;
      },
      { replace: true },
    );
  const setActiveStatus = (status: string | null) => setFilter("status", status);

  const jobActions = useActivityJobActions({
    activityQueryKey: data.activityQueryKey,
    pageQueryKey: data.pageQueryKey,
    onErrorMessage: setLocalError,
    onCancelAllSettled: () => setConfirmingCancelAll(false),
  });

  const handleReviewPreview = useCallback(
    ({ jobId, trackName, artistName, albumName, albumMbid }: ActivityRequest) => {
      const trackId = String(jobId);
      if (currentTrack?.id === trackId) {
        togglePlayPause();
        return;
      }
      playTrack({
        id: trackId,
        src: getStagingStreamUrl(trackId),
        title: trackName || "Track",
        artist: artistName || "Artist",
        album: albumName || "",
        albumMbid,
      });
    },
    [currentTrack?.id, playTrack, togglePlayPause],
  );

  if (!viewParam) return <Navigate to={buildActivityPath(DEFAULT_ACTIVITY_VIEW)} replace />;
  if (shouldRedirectView) return <Navigate to={buildActivityPath(activeView)} replace />;

  const header = (
    <ActivityPageHeader
      activeViewLabel={activeViewLabel}
      activeView={activeView}
      isMissingView={isMissingView}
    />
  );

  if (isMissingView) {
    return (
      <div className="activity-page">
        {header}
        <ActivityMissingPage />
      </div>
    );
  }
  if (data.activityQuery.isPending) {
    return (
      <div className="activity-page">
        {header}
        <ActivityStatusTabs
          total={null}
          filters={[]}
          active={activeStatus}
          onChange={setActiveStatus}
        />
        <SkeletonStatus label="Loading activity">
          <SkeletonActivityList count={8} dateGroup={isHistoryView} />
        </SkeletonStatus>
      </div>
    );
  }

  return (
    <ActivityLoadedView
      header={header}
      page={data.page}
      isQueueView={isQueueView}
      isAdmin={isAdmin}
      canPauseQueue={canPauseQueue}
      hasFlowAccess={hasFlowAccess}
      activeStatus={activeStatus}
      activeViewLabel={activeViewLabel}
      pageIndex={pageIndex}
      pageCount={data.pageCount}
      listEntries={data.listEntries}
      error={resolveActivityError(localError, data.activityQuery.error)}
      currentTrack={currentTrack}
      isPlaying={isPlaying}
      jobActions={jobActions}
      infoRequest={infoRequest}
      manualSearchJob={manualSearchJob}
      confirmingCancelAll={confirmingCancelAll}
      onSetFilter={setFilter}
      onSetActiveStatus={setActiveStatus}
      onRetryLoad={() => {
        setLocalError(null);
        void data.activityQuery.refetch();
      }}
      onChangePage={setPageIndex}
      onOpenConfirmCancelAll={() => setConfirmingCancelAll(true)}
      onCloseConfirmCancelAll={() => setConfirmingCancelAll(false)}
      onSelectManualSearch={setManualSearchJob}
      onCloseManualSearch={() => setManualSearchJob(null)}
      onManualQueued={(job) => {
        void queryClient.invalidateQueries({ queryKey: data.activityQueryKey });
        showSuccess(`Downloading ${job.trackName || "selected track"}`);
      }}
      onManualLocalFile={(job) => {
        void queryClient.invalidateQueries({ queryKey: data.activityQueryKey });
        showSuccess(`Added ${job.trackName || "selected track"}`);
      }}
      onPreview={handleReviewPreview}
      onSelectInfo={setInfoRequest}
    />
  );
}

export default ActivityPage;
