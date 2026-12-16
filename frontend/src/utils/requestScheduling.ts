import type { ActivityRequest } from "../../../lib/activity.ts";

const ACTIVITY_ACTIVE_FALLBACK_MS = 15_000;
const ACTIVITY_HISTORY_FALLBACK_MS = 60_000;
const ACTIVITY_ACTIVE_RECONCILE_MS = 60_000;
const ACTIVITY_HISTORY_RECONCILE_MS = 5 * 60_000;
const ACTIVITY_PROGRESS_POLL_MS = 5_000;
const BOOTSTRAP_DISCONNECTED_POLL_MS = 30_000;
const BOOTSTRAP_CONNECTED_POLL_MS = 2 * 60_000;

declare const navigator: Navigator & { connection?: { saveData?: boolean } };

export const getActivityPollIntervalMs = ({
  isConnected,
  hasPendingAnalysis,
  isListLikeView,
  items,
}: {
  isConnected?: boolean;
  hasPendingAnalysis?: boolean;
  isListLikeView?: boolean;
  items?: readonly ActivityRequest[];
} = {}) => {
  if (items?.some((item) => item.kind === "track_download" && item.status === "processing"))
    return ACTIVITY_PROGRESS_POLL_MS;
  if (isConnected && !hasPendingAnalysis) {
    return isListLikeView ? ACTIVITY_ACTIVE_RECONCILE_MS : ACTIVITY_HISTORY_RECONCILE_MS;
  }
  return isListLikeView ? ACTIVITY_ACTIVE_FALLBACK_MS : ACTIVITY_HISTORY_FALLBACK_MS;
};

export const getBootstrapPollIntervalMs = ({ isConnected }: { isConnected?: boolean } = {}) =>
  isConnected ? BOOTSTRAP_CONNECTED_POLL_MS : BOOTSTRAP_DISCONNECTED_POLL_MS;

export const canPrefetchInBackground = () => {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return false;
  if (typeof navigator !== "undefined" && navigator.connection?.saveData === true) return false;
  return true;
};
