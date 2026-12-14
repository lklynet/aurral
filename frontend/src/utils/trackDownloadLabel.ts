import type { DownloadStatus } from "./activeDownloads";
import type { downloadTrackToLibrary } from "./api/endpoints/library.ts";

export const downloadStatusLabels = {
  submitting: "Adding…",
  pending: "Queued",
  downloading: "Downloading",
  failed: "Download failed",
  blocked: "Needs review",
} satisfies Record<DownloadStatus, string>;

export function trackDownloadActionLabel(status?: DownloadStatus | null, canControl = false) {
  if (!status) return "Add to Library";
  if (canControl && status === "failed") return "Retry download";
  if (canControl && status === "blocked") return "Review download";
  return downloadStatusLabels[status];
}

export function formatTrackDownloadMessage(
  trackName: string,
  result: Awaited<ReturnType<typeof downloadTrackToLibrary>>,
) {
  if (result.alreadyOwned) return `${trackName} is already in your Library`;
  if (result.queued) return `Queued ${trackName} for your Library`;
  return `Added ${trackName} to your Library`;
}
