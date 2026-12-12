import type { downloadTrackToLibrary } from "./api/endpoints/library.ts";

const TRACK_DOWNLOAD_ACTION_LABELS: Partial<Record<string, string>> = {
  submitting: "Adding…",
  pending: "Queued",
  processing: "Searching…",
  searching: "Searching…",
  downloading: "Downloading…",
  moving: "Adding to Library…",
  blocked: "Needs review",
  completed: "Downloaded",
  failed: "Retry download",
};

export const trackDownloadActionLabel = (status: string | null | undefined) =>
  TRACK_DOWNLOAD_ACTION_LABELS[status ?? ""] || "Add to Library";

export function trackAddLabel(downloading: boolean, submitting = false) {
  if (downloading) return trackDownloadActionLabel("downloading");
  return trackDownloadActionLabel(submitting ? "submitting" : null);
}

export function formatTrackDownloadMessage(
  trackName: string,
  result: Awaited<ReturnType<typeof downloadTrackToLibrary>>,
) {
  if (result.alreadyOwned) return `${trackName} is already in your Library`;
  if (result.queued) return `Queued ${trackName} for your Library`;
  return `Added ${trackName} to your Library`;
}
