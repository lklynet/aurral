import type { ReactNode } from "react";
import type { TrackDownloadAction } from "../hooks/useTrackDownload";
import TooltipButton from "./TooltipButton";
import { downloadStatusLabels } from "../utils/trackDownloadLabel";
import type { DownloadStatus } from "../utils/activeDownloads";
import { AlertCircle, Clock, Download, RotateCcw } from "./icons";

const icons = {
  pending: Clock,
  submitting: Clock,
  downloading: Download,
  failed: AlertCircle,
  blocked: AlertCircle,
};
export function TrackDownloadStatus({
  status,
  separator = true,
}: {
  status?: DownloadStatus;
  separator?: boolean;
}) {
  if (!status) return null;
  const Icon = icons[status];
  return (
    <span className="track-download-status" data-status={status}>
      {separator ? <span aria-hidden="true">·</span> : null}
      <Icon aria-hidden="true" />
      {downloadStatusLabels[status]}
    </span>
  );
}

export function TrackDownloadDetail({
  children,
  status,
}: {
  children: ReactNode;
  status?: DownloadStatus;
}) {
  if (!status) return children;
  return (
    <span className="track-download-detail">
      {children ? <span>{children}</span> : null}
      <TrackDownloadStatus status={status} separator={!!children} />
    </span>
  );
}

const actionIcons = {
  pending: Clock,
  submitting: Clock,
  downloading: Download,
  failed: RotateCcw,
  blocked: AlertCircle,
};

export function downloadMenuItem(download?: TrackDownloadAction | null) {
  if (!download) return null;
  const { label, status, disabled, onSelect, onPrepare, onPrepareNow, onCancelPrepare } = download;
  return {
    id: "add-library",
    label,
    disabled,
    onSelect,
    onPrepare,
    onPrepareNow,
    onCancelPrepare,
    icon: status ? actionIcons[status] : Download,
  };
}

export function TrackDownloadButton({
  title,
  download,
}: {
  title: string;
  download: TrackDownloadAction;
}) {
  if (download.disabled) return null;
  const Icon = download.status ? actionIcons[download.status] : Download;
  return (
    <TooltipButton
      className={`native-library-track__download${download.status ? "" : " native-library-track__hover-action"}`}
      onClick={download.onSelect}
      onPointerDown={download.onPrepareNow}
      onMouseEnter={download.onPrepare}
      onMouseLeave={download.onCancelPrepare}
      onFocus={download.onPrepare}
      onBlur={download.onCancelPrepare}
      label={download.label}
      aria-label={`${download.label}: ${title}`}
    >
      <Icon aria-hidden="true" />
    </TooltipButton>
  );
}
