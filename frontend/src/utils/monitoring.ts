import type { MonitoringRules } from "./monitoringRules.ts";
import { getApiErrorBody, getApiErrorMessage } from "./api/errors.ts";
import { asApiError } from "./api/core.ts";
import { shouldPollAlbumStatus, type AlbumStatus } from "./albumStatus.ts";
import { describeDownloadCount, plural } from "./monitoringRules.ts";

export interface MonitoringPlan {
  queued?: boolean;
  releaseGroupIds?: string[];
  topTracks?: unknown[];
  skipped?: { reason: string }[];
  topTracksError?: string | null;
}

interface MonitoringState {
  monitored?: boolean;
  rules?: MonitoringRules | null;
}

export interface AlbumMonitoredRef {
  managed?: boolean;
  monitored?: boolean | null;
  monitorMode?: string | null;
  metadata?: { monitored?: boolean | null } | null;
  releaseGroupMbid?: string | null;
  mbid?: string | null;
}

interface MonitoringResult {
  monitored?: boolean;
  cancelledJobIds?: string[];
  cleanupFailed?: boolean;
}

const SKIPPED_DETAILS: { reason: string; text: (count: number) => string }[] = [
  { reason: "complete", text: (count) => `${count} already in your library` },
  {
    reason: "covered",
    text: (count) =>
      `${count} skipped because another release has ${count === 1 ? "its" : "their"} songs`,
  },
  {
    reason: "excluded",
    text: (count) => `${count} skipped because you removed ${count === 1 ? "it" : "them"}`,
  },
  {
    reason: "unmonitored",
    text: (count) => `${count} skipped because you stopped watching ${count === 1 ? "it" : "them"}`,
  },
  { reason: "metadata_unavailable", text: (count) => `${count} could not be checked` },
];

const summaryHeadline = (plan: MonitoringPlan, { monitored, rules }: MonitoringState = {}) => {
  if (monitored === false) return "Artist unfollowed";
  const downloads = describeDownloadCount({
    releases: plan.releaseGroupIds?.length || 0,
    tracks: plan.topTracks?.length || 0,
  });
  if (plan.queued && downloads) return `Queued ${downloads} for download`;
  if (rules?.newReleases) return "Checking for new releases";
  return "Nothing new to download";
};

export const summarizeMonitoring = (
  monitoring: MonitoringPlan | null | undefined,
  state: MonitoringState = {},
) => {
  const plan: MonitoringPlan = monitoring || {};
  const counts = new Map<string, number>();
  for (const entry of plan.skipped || []) {
    counts.set(entry.reason, (counts.get(entry.reason) || 0) + 1);
  }
  const details = SKIPPED_DETAILS.flatMap(({ reason, text }) => {
    const count = counts.get(reason);
    return count === undefined ? [] : [text(count)];
  });
  const knownReasons = new Set(SKIPPED_DETAILS.map(({ reason }) => reason));
  const otherCount = [...counts]
    .filter(([reason]) => !knownReasons.has(reason))
    .reduce((total, [, count]) => total + count, 0);
  if (otherCount > 0) details.push(`${otherCount} skipped`);
  if (plan.topTracksError) details.push(plan.topTracksError.replace(/\.$/, ""));
  const headline = summaryHeadline(plan, state);
  return { headline, details, message: [headline, ...details].join(". ") };
};

const METADATA_UNAVAILABLE_MESSAGE =
  "Couldn't load this artist's releases from the metadata service, so your download rules stayed the same. Try again in a moment.";

export const describeMonitoringError = (
  error: unknown,
  fallback = "Could not update artist download rules",
) => {
  if (
    asApiError(error)?.response?.status === 503 &&
    getApiErrorBody(error)?.code === "metadata_unavailable"
  ) {
    return METADATA_UNAVAILABLE_MESSAGE;
  }
  return getApiErrorMessage(error, fallback);
};

export const getAlbumMonitoredState = (album: AlbumMonitoredRef | null) => {
  if (!album?.managed) return null;
  const monitored = album.monitored ?? album.metadata?.monitored;
  return monitored === true && album.monitorMode !== "unmonitored";
};

// Downloading is how missing music starts being watched, so it is never marked as not watched.
export const isUnwatched = (watching: boolean | null, hasMissing: boolean) =>
  watching === false && !hasMissing;

export function watchMenuAction(kind: "album" | "track", watching: boolean, hasMissing: boolean) {
  if (!watching && !isUnwatched(watching, hasMissing)) return null;
  if (watching)
    return {
      label: `Stop watching ${kind}`,
      description: "Keep your files. Stop searches and upgrades.",
    };
  return {
    label: `Watch ${kind}`,
    description:
      kind === "album"
        ? "Find missing tracks. Upgrade if enabled."
        : "Retry if missing. Upgrade if enabled.",
  };
}

export const canDownloadAlbum = (
  album: AlbumMonitoredRef,
  { hasMissingTracks }: { hasMissingTracks: boolean },
) =>
  getAlbumMonitoredState(album) === false &&
  hasMissingTracks &&
  Boolean(album.releaseGroupMbid || album.mbid);

export const shouldConfirmUnmonitor = (status: AlbumStatus | null | undefined) =>
  status == null || shouldPollAlbumStatus(status);

const describeMonitoringResult = (result: MonitoringResult | null | undefined, subject: string) => {
  if (result?.monitored !== false) return { message: `Watching this ${subject}`, warning: false };
  const cancelled = result.cancelledJobIds?.length || 0;
  if (result.cleanupFailed) {
    return {
      message: `Stopped watching this ${subject}. Cancelled ${plural(cancelled, "download")}, but the download client may still hold the work.`,
      warning: true,
    };
  }
  if (cancelled > 0) {
    return {
      message: `Stopped watching this ${subject}. Cancelled ${plural(cancelled, "download")}.`,
      warning: false,
    };
  }
  return { message: `Stopped watching this ${subject}`, warning: false };
};

export const describeAlbumMonitoringResult = (result: MonitoringResult | null | undefined) =>
  describeMonitoringResult(result, "album");

export const describeTrackMonitoringResult = (result: MonitoringResult | null | undefined) =>
  describeMonitoringResult(result, "track");
