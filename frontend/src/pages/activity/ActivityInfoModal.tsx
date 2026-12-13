import { useId, type ReactNode } from "react";
import { X } from "../../components/icons";
import TooltipButton from "../../components/TooltipButton";
import { useModalDialog } from "../../hooks/useModalDialog.ts";
import { formatDateTime } from "../../utils/dateTime.ts";
import { lookupLabel, type ActivityRequest } from "../../../../lib/activity.ts";
import { ModalBackdrop } from "../../components/ModalBackdrop";
import { describeRequestCause } from "./activityListUtils";

const text = (value: unknown) => String(value ?? "").trim();

type ActivityInfoItem = Partial<Omit<ActivityRequest, "completedAt">> & {
  completedAt?: string | number | null;
};

const formatTimestamp = (value: string | number | null | undefined) => {
  if (value == null || value === "") return "";
  const raw = text(value);
  const date = new Date(/^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : value);
  if (Number.isNaN(date.getTime())) return "";
  return formatDateTime(date, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
};

const SOURCE_LABELS: Partial<Record<string, string>> = {
  lidarr: "Lidarr",
  aurral: "Aurral",
};

const formatSource = (item: ActivityInfoItem) => {
  if (item.sourceSummary) return item.sourceSummary;
  if (item.albumGrab) return text(item.actualDownloadSource) || "Unknown";
  const source = text(item.downloadSource || item.downloadClient || item.source);
  if (!source || source === "unknown") return "";
  return lookupLabel(SOURCE_LABELS, source) || source;
};

const formatKind = (kind: string | null | undefined) => {
  const labels: Partial<Record<string, string>> = {
    album_requested: "Album request",
    album_download: "Album download",
    track_download: "Track download",
    playlist_import: "Playlist import",
    track_reused_aurral: "Reused track",
    track_reused_lidarr: "Reused track",
  };
  return lookupLabel(labels, kind) || text(kind).replace(/[_-]+/g, " ");
};

const formatQualityState = (state: string | null | undefined) => {
  const labels: Partial<Record<string, string>> = {
    "below-floor": "Below floor",
    upgrade: "Upgrade available",
    preferred: "Preferred",
    external: "External file",
  };
  return lookupLabel(labels, state) || text(state);
};

const formatDownloadMethod = (item: ActivityInfoItem) => {
  if (item.downloadMethodLabel) return item.downloadMethodLabel;
  if (item.downloadMethod === "album") return "Album download";
  if (item.downloadMethod === "track") return "Individual track download";
  return null;
};

const formatRemovedNote = (item: ActivityInfoItem) => {
  if (!item.jobRemoved) return null;
  if (item.status !== "failed" && item.status !== "cancelled") return null;
  return "Removed. Request the track again to download it.";
};

function getSummaryRows(item: ActivityInfoItem) {
  return [
    ["Status", item.statusLabel || item.status],
    ["Type", item.upgrade ? "Quality upgrade" : formatKind(item.kind)],
    ["Reason", item.upgrade ? null : describeRequestCause(item)],
    ["Download method", formatDownloadMethod(item)],
    ["Progress", item.progressLabel],
    ["Artist", item.artistName],
    ["Album", item.albumName],
    ["Track", item.trackName],
    ["Operation", item.playlistName || item.playlistId || item.playlistType],
    ["Source", formatSource(item)],
    ["Previous quality", item.upgrade?.fromQuality],
  ];
}

function getRows(item: ActivityInfoItem) {
  return [
    ...getSummaryRows(item),
    ["Quality", item.qualityLabel],
    ["Quality state", formatQualityState(item.qualityState)],
    ["Requested", formatTimestamp(item.requestedAt || item.createdAt)],
    ["Completed", formatTimestamp(item.completedAt)],
    ["Requester", item.requestedBy?.username || item.requestedBy?.id],
    ["Source file", item.sourceFilename],
    ["Release", item.releaseTitle],
    ["Details", item.error || item.subtitle],
    ["Request", formatRemovedNote(item)],
    ["Track fallback", item.albumGrab?.fallbackReason],
    ["Previous errors", item.previousErrors?.join("; ")],
    ["ID", item.jobId || item.id],
  ].filter(([, value]) => text(value));
}

export default function ActivityInfoModal({
  item,
  children,
  onClose,
}: {
  children?: ReactNode;
  item: ActivityInfoItem | null | undefined;
  onClose: () => void;
}) {
  const titleId = useId();
  const { dialogRef, handleBackdropClick } = useModalDialog({
    open: Boolean(item),
    onClose,
  });

  if (!item) return null;

  const title = text(item.trackName || item.albumName || item.title) || "Activity details";
  const rows = getRows(item);

  return (
    <ModalBackdrop onClick={handleBackdropClick}>
      <section
        ref={dialogRef}
        className="artist-modal activity-info-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div className="artist-modal__header">
          <h2 id={titleId} className="artist-modal__title">
            {title}
          </h2>
          <TooltipButton
            className="btn btn-ghost btn-icon-square"
            onClick={onClose}
            label="Close details"
          >
            <X className="artist-icon-md" aria-hidden="true" />
          </TooltipButton>
        </div>
        <dl className="activity-info-modal__rows">
          {rows.map(([label, value]) => (
            <div className="activity-info-modal__row" key={label}>
              <dt>{label}</dt>
              <dd>{text(value)}</dd>
            </div>
          ))}
        </dl>
        {children}
      </section>
    </ModalBackdrop>
  );
}
