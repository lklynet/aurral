import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Eye,
  Info,
  ListFilter,
  Pause,
  Play,
  RotateCcw,
  X,
  XCircle,
} from "../../components/icons";
import TooltipButton from "../../components/TooltipButton";
import { DotLoader } from "../../components/DotLoader";
import { isCancelableDownload, type ActivityRequest } from "../../../../lib/activity.ts";
import {
  describeRequestCause,
  downloadClientLabel,
  formatReviewReasonSummary,
  formatTimelineTime,
} from "./activityListUtils";
import Tooltip from "../../components/Tooltip";
import RouteLink from "../../components/RouteLink";
import type { QueueEntry } from "../../utils/audioQueue.ts";

export type ActivityRowActionProps = {
  reviewingJobs: Record<string, "approve" | "deny">;
  controllingJobs: Record<string, "cancel" | "retry">;
  jobErrors: Record<string, string>;
  hasPlaylistAccess: boolean;
  currentTrack: QueueEntry | null;
  isPlaying: boolean;
  onApprove: (jobId: string | null | undefined) => void;
  onDeny: (jobId: string | null | undefined) => void;
  onCancel: (jobId: string | null | undefined) => void;
  onRetry: (jobId: string | null | undefined) => void;
  onManualSearch: (request: ActivityRequest) => void;
  onPreview: (request: ActivityRequest) => void;
  onInfo?: (request: ActivityRequest) => void;
};

const STATUS_META_BY_STATUS: Partial<
  Record<string, { icon: typeof CheckCircle2 | null; fallbackLabel: string; tone: string }>
> = {
  completed: { icon: CheckCircle2, fallbackLabel: "Done", tone: "success" },
  available: { icon: CheckCircle2, fallbackLabel: "Done", tone: "success" },
  unchanged: { icon: CheckCircle2, fallbackLabel: "Unchanged", tone: "muted" },
  failed: { icon: AlertCircle, fallbackLabel: "Failed", tone: "failed" },
  cancelled: { icon: XCircle, fallbackLabel: "Cancelled", tone: "pending" },
  blocked: { icon: Eye, fallbackLabel: "Needs review", tone: "review" },
  processing: { icon: null, fallbackLabel: "In progress", tone: "active" },
};

const DEFAULT_STATUS_META = { icon: Clock, fallbackLabel: "Requested", tone: "pending" };

export function getStatusMeta(request: ActivityRequest) {
  const entry = STATUS_META_BY_STATUS[request.status] ?? DEFAULT_STATUS_META;
  return { icon: entry.icon, label: request.statusLabel || entry.fallbackLabel, tone: entry.tone };
}

export function getRequestTitle(request: ActivityRequest) {
  return (
    String(request.trackName || "").trim() ||
    String(request.albumName || "").trim() ||
    String(request.title || "").trim() ||
    "Activity"
  );
}

function getRequestMeta(request: ActivityRequest, title: string) {
  const artist = String(request.artistName || "").trim();
  const album = String(request.albumName || "").trim();
  const isTrack = Boolean(request.trackName);
  const values = [
    artist,
    describeRequestCause(request) ?? (isTrack && album !== title ? album : null),
  ].filter(Boolean);
  return values.join(" · ") || String(request.subtitle || "").trim() || "Aurral activity";
}

export const isBlockedTrack = (request: ActivityRequest) =>
  request.kind === "track_download" && request.status === "blocked" && !!request.jobId;

export function ActivityStatusIcon({ request }: { request: ActivityRequest }) {
  const status = getStatusMeta(request);
  const StatusIcon = status.icon;
  return (
    <Tooltip content={status.label}>
      <span
        className={`activity-row__status activity-row__status--${status.tone}`}
        aria-label={status.label}
      >
        {StatusIcon ? <StatusIcon aria-hidden="true" /> : <DotLoader size="sm" label={null} />}
      </span>
    </Tooltip>
  );
}

function ReviewActionButtons({
  jobId,
  reviewingJob,
  onApprove,
  onDeny,
}: {
  jobId: string | null | undefined;
  reviewingJob: "approve" | "deny" | undefined;
  onApprove: (jobId: string | null | undefined) => void;
  onDeny: (jobId: string | null | undefined) => void;
}) {
  const isApproving = reviewingJob === "approve";
  const isDenying = reviewingJob === "deny";
  const busy = isApproving || isDenying;
  return (
    <>
      <TooltipButton
        className="native-library-icon-button activity-row__action--approve"
        onClick={() => onApprove(jobId)}
        disabled={busy}
        aria-busy={isApproving}
        label="Approve track"
      >
        {isApproving ? <DotLoader size="sm" label={null} /> : <CheckCircle2 aria-hidden="true" />}
      </TooltipButton>
      <TooltipButton
        className="native-library-icon-button activity-row__action--deny"
        onClick={() => onDeny(jobId)}
        disabled={busy}
        aria-busy={isDenying}
        label="Deny track"
      >
        {isDenying ? <DotLoader size="sm" label={null} /> : <XCircle aria-hidden="true" />}
      </TooltipButton>
    </>
  );
}

function getRetryActionLabel(retrying: boolean, canCancel: boolean) {
  if (retrying) return "Restarting download";
  return canCancel ? "Restart download" : "Retry download";
}

function ControlActionButtons({
  request,
  activeControl,
  canCancel,
  canManualSearch,
  canRetry,
  onCancel,
  onManualSearch,
  onRetry,
}: {
  request: ActivityRequest;
  activeControl: "cancel" | "retry" | undefined;
  canCancel: boolean;
  canManualSearch: boolean;
  canRetry: boolean;
  onCancel: (jobId: string | null | undefined) => void;
  onManualSearch: (request: ActivityRequest) => void;
  onRetry: (jobId: string | null | undefined) => void;
}) {
  const busy = Boolean(activeControl);
  const cancelling = activeControl === "cancel";
  const retrying = activeControl === "retry";
  return (
    <>
      {canCancel ? (
        <TooltipButton
          className="native-library-icon-button activity-row__action--cancel"
          onClick={() => onCancel(request.jobId)}
          disabled={busy}
          aria-busy={cancelling}
          label={cancelling ? "Cancelling download" : "Cancel download"}
        >
          {cancelling ? <DotLoader size="sm" label={null} /> : <X aria-hidden="true" />}
        </TooltipButton>
      ) : null}
      {canManualSearch ? (
        <TooltipButton
          className="native-library-icon-button"
          onClick={() => onManualSearch(request)}
          disabled={busy}
          label="Choose a download manually"
        >
          <ListFilter aria-hidden="true" />
        </TooltipButton>
      ) : null}
      {canRetry ? (
        <TooltipButton
          className="native-library-icon-button"
          onClick={() => onRetry(request.jobId)}
          disabled={busy}
          aria-busy={retrying}
          label={getRetryActionLabel(retrying, canCancel)}
        >
          {retrying ? <DotLoader size="sm" label={null} /> : <RotateCcw aria-hidden="true" />}
        </TooltipButton>
      ) : null}
    </>
  );
}

function resolveRowActionFlags(request: ActivityRequest, hasPlaylistAccess: boolean) {
  const blocked = isBlockedTrack(request);
  const canCancel = Boolean(request.canControl && isCancelableDownload(request));
  const hasJob = request.kind === "track_download" && Boolean(request.jobId) && !request.jobRemoved;
  const canRetry = [
    hasJob,
    request.canControl,
    ["pending", "processing", "failed", "cancelled"].includes(request.status),
    !blocked,
  ].every(Boolean);
  const canManualSearch = [
    hasPlaylistAccess,
    hasJob,
    request.status === "failed",
    !request.upgrade,
  ].every(Boolean);
  return { blocked, canCancel, canRetry, canManualSearch };
}

function resolveReviewTrackName(request: ActivityRequest) {
  return (
    String(request.trackName || "").trim() ||
    request.title.replace(/^Review needed for /, "") ||
    "track"
  );
}

export function ActivityRowActions({
  request,
  reviewingJobs,
  controllingJobs,
  hasPlaylistAccess,
  currentTrack,
  isPlaying,
  onApprove,
  onDeny,
  onCancel,
  onRetry,
  onManualSearch,
  onPreview,
  onInfo,
}: Omit<ActivityRowActionProps, "jobErrors"> & { request: ActivityRequest }) {
  const { blocked, canCancel, canRetry, canManualSearch } = resolveRowActionFlags(
    request,
    hasPlaylistAccess,
  );
  const trackName = resolveReviewTrackName(request);
  const reviewingJob = request.jobId ? reviewingJobs[request.jobId] : undefined;
  const activeControl = request.jobId ? controllingJobs[request.jobId] : undefined;
  const isThisPlaying = currentTrack?.id === String(request.jobId) && isPlaying;

  return (
    <div className="activity-row__actions">
      {blocked && hasPlaylistAccess ? (
        <TooltipButton
          className="native-library-icon-button"
          onClick={() => onPreview({ ...request, trackName })}
          label={isThisPlaying ? "Pause preview" : "Preview track"}
        >
          {isThisPlaying ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
        </TooltipButton>
      ) : null}
      {blocked && request.canReview ? (
        <ReviewActionButtons
          jobId={request.jobId}
          reviewingJob={reviewingJob}
          onApprove={onApprove}
          onDeny={onDeny}
        />
      ) : null}
      <ControlActionButtons
        request={request}
        activeControl={activeControl}
        canCancel={canCancel}
        canManualSearch={canManualSearch}
        canRetry={canRetry}
        onCancel={onCancel}
        onManualSearch={onManualSearch}
        onRetry={onRetry}
      />
      <TooltipButton
        className="native-library-icon-button"
        onClick={() => onInfo?.(request)}
        label={`Show ${getRequestTitle(request)} details`}
      >
        <Info aria-hidden="true" />
      </TooltipButton>
    </div>
  );
}

export default function ActivityRequestRow({
  request,
  jobErrors,
  ...actions
}: ActivityRowActionProps & { request: ActivityRequest }) {
  const blocked = isBlockedTrack(request);
  const displayTitle = getRequestTitle(request);
  const displayMeta = getRequestMeta(request, displayTitle);
  const status = getStatusMeta(request);
  const timelineAt = request.completedAt || request.requestedAt;
  const jobError = request.jobId ? jobErrors[request.jobId] : undefined;
  const reviewReasonSummary = blocked ? formatReviewReasonSummary(request.subtitle) : null;
  const rowLabel = `${displayTitle}${displayMeta ? `, ${displayMeta}` : ""}`;
  const client = downloadClientLabel(request);

  return (
    <article className="activity-row">
      <ActivityStatusIcon request={request} />
      <div className="activity-row__details">
        <h2 className="activity-row__title">
          {request.href ? (
            <Tooltip content={displayTitle}>
              <RouteLink
                to={request.href}
                className="activity-row__title-button"
                aria-label={`Open ${rowLabel}`}
              >
                {displayTitle}
              </RouteLink>
            </Tooltip>
          ) : (
            displayTitle
          )}
        </h2>
        <Tooltip content={displayMeta}>
          <p className="activity-row__meta">{displayMeta}</p>
        </Tooltip>
        {reviewReasonSummary ? (
          <Tooltip content={request.subtitle || reviewReasonSummary}>
            <p className="activity-row__hint">{reviewReasonSummary}</p>
          </Tooltip>
        ) : null}
        {request.sourceFilename ? (
          <Tooltip content={request.sourceFilename}>
            <p className="activity-row__hint">{request.sourceFilename}</p>
          </Tooltip>
        ) : null}
        {jobError ? (
          <span className="activity-row__error" role="alert">
            {jobError}
          </span>
        ) : null}
      </div>
      {client ? (
        <Tooltip content={client}>
          <span className="activity-row__client">{client}</span>
        </Tooltip>
      ) : null}
      <span className={`activity-row__status-label activity-row__status-label--${status.tone}`}>
        {status.label}
      </span>
      <time className="activity-row__time" dateTime={timelineAt || undefined}>
        {formatTimelineTime(timelineAt)}
      </time>
      <ActivityRowActions request={request} {...actions} />
    </article>
  );
}
