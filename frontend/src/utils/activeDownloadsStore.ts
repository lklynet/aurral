import {
  DOWNLOAD_STATE_MAX_KEY_LENGTH,
  DOWNLOAD_STATE_MAX_TARGETS,
} from "../../../lib/apiContract.ts";
import {
  EMPTY_ACTIVE_DOWNLOADS,
  buildScopedDownloadBatches,
  combineScopedDownloads,
  mergeScopedDownloads,
  normalizeDownloadKey,
  shouldRefetchActiveDownloads,
  type ActiveDownloads,
  type ScopedDownloadTargets,
} from "./activeDownloads.ts";

export type TargetKind = "album" | "artist" | "trackMbid" | "trackName";

type WatchScope = { keys: Set<string>; attached: boolean };

// Coalesce bursty mount/tab-switch additions into one POST without cancelling
// in-flight requests, and throttle follow-up POSTs while scrolling long lists.
const WATCH_COALESCE_MS = 50;
const SCROLL_COALESCE_MS = 150;
const MAX_RESOLVED_TARGETS = 5_000;

export function formatDownloadTargetKey(kind: TargetKind, raw: string | null | undefined) {
  const value = normalizeDownloadKey(raw);
  if (!value || value.length > DOWNLOAD_STATE_MAX_KEY_LENGTH) return "";
  return `${kind}:${value}`;
}

function collectScopedTargets(keys: readonly string[]): ScopedDownloadTargets {
  const targets: ScopedDownloadTargets = {
    albums: [],
    artists: [],
    trackMbids: [],
    trackNames: [],
  };
  for (const key of keys) {
    const separator = key.indexOf(":");
    const kind = key.slice(0, separator);
    const value = key.slice(separator + 1);
    if (kind === "album") targets.albums.push(value);
    else if (kind === "artist") targets.artists.push(value);
    else if (kind === "trackMbid") targets.trackMbids.push(value);
    else if (kind === "trackName") targets.trackNames.push(value);
  }
  return targets;
}

export interface ScopedDownloadStoreDeps {
  getCached: () => ActiveDownloads | undefined;
  setCached: (data: ActiveDownloads) => void;
  invalidate: (refetch?: boolean) => void;
  postBatch: (batch: ScopedDownloadTargets, signal: AbortSignal) => Promise<ActiveDownloads>;
  getAll: (signal: AbortSignal) => Promise<ActiveDownloads>;
  onOfflineComplete: (previous: ActiveDownloads | undefined, next: ActiveDownloads) => void;
  onReconnectedActive: () => void;
  getVisibilityState: () => string;
}

export function createScopedDownloadStore(deps: ScopedDownloadStoreDeps) {
  const scopes = new WeakMap<object, WatchScope>();
  const watchedTargets = new Map<string, number>();
  const resolvedTargets = new Set<string>();
  const resolvedListeners = new Set<() => void>();

  let scopedMode = false;
  let resolvedVersion = 0;
  let nextFetchId = 0;
  let inFlightFetchId = 0;
  let pruneGeneration = 0;
  let committedPruneGeneration = 0;
  let syncTimer: ReturnType<typeof setTimeout> | null = null;

  const clearSyncTimer = () => {
    if (syncTimer === null) return;
    clearTimeout(syncTimer);
    syncTimer = null;
  };

  const hasUnresolvedWatched = () => {
    for (const key of watchedTargets.keys()) {
      if (!resolvedTargets.has(key)) return true;
    }
    return false;
  };

  const scheduleSync = (delayMs: number) => {
    if (syncTimer !== null) return;
    syncTimer = setTimeout(() => {
      syncTimer = null;
      if ((!scopedMode || watchedTargets.size > 0) && inFlightFetchId === 0) {
        deps.invalidate(true);
      }
    }, delayMs);
  };

  const bumpWatched = (key: string, delta: 1 | -1) => {
    const nextCount = (watchedTargets.get(key) ?? 0) + delta;
    if (nextCount > 0) watchedTargets.set(key, nextCount);
    else watchedTargets.delete(key);
    if (
      delta > 0 &&
      nextCount === 1 &&
      scopedMode &&
      !resolvedTargets.has(key) &&
      inFlightFetchId === 0
    ) {
      scheduleSync(WATCH_COALESCE_MS);
    }
  };

  const getScope = (token: object): WatchScope => {
    let scope = scopes.get(token);
    if (!scope) {
      scope = { keys: new Set(), attached: false };
      scopes.set(token, scope);
    }
    return scope;
  };

  const markResolved = (keys: readonly string[]) => {
    let added = false;
    for (const key of keys) {
      if (!resolvedTargets.has(key)) {
        resolvedTargets.add(key);
        added = true;
      }
    }
    if (resolvedTargets.size > MAX_RESOLVED_TARGETS) {
      for (const key of resolvedTargets) {
        if (!watchedTargets.has(key)) resolvedTargets.delete(key);
      }
    }
    if (added) {
      resolvedVersion += 1;
      for (const listener of resolvedListeners) listener();
    }
  };

  const forgetUnwatchedResolved = () => {
    for (const key of resolvedTargets) {
      if (!watchedTargets.has(key)) resolvedTargets.delete(key);
    }
  };

  const scheduleFollowUp = () => {
    if (pruneGeneration > committedPruneGeneration && (!scopedMode || watchedTargets.size > 0)) {
      scheduleSync(0);
      return;
    }
    if (scopedMode && hasUnresolvedWatched()) {
      scheduleSync(SCROLL_COALESCE_MS);
    }
  };

  const isStaleFetch = (signal: AbortSignal, fetchId: number) =>
    signal.aborted || inFlightFetchId !== fetchId;

  async function fetchScoped(
    previous: ActiveDownloads | undefined,
    signal: AbortSignal,
    fetchId: number,
    startPruneGeneration: number,
  ) {
    // Let sibling components in the same React commit finish registering their
    // watched targets before snapshotting watchedTargets into one POST.
    await Promise.resolve();
    if (isStaleFetch(signal, fetchId)) {
      return { committed: false as const, next: previous ?? EMPTY_ACTIVE_DOWNLOADS };
    }
    clearSyncTimer();
    const shouldPrune = startPruneGeneration > committedPruneGeneration;
    if (watchedTargets.size === 0) {
      committedPruneGeneration = startPruneGeneration;
      return {
        committed: true as const,
        next: shouldPrune ? EMPTY_ACTIVE_DOWNLOADS : (previous ?? EMPTY_ACTIVE_DOWNLOADS),
      };
    }
    const sentKeys = [...watchedTargets.keys()];
    const targets = collectScopedTargets(sentKeys);
    const batches = buildScopedDownloadBatches(targets, DOWNLOAD_STATE_MAX_TARGETS);
    const responses: ActiveDownloads[] = [];
    for (const batch of batches) {
      responses.push(await deps.postBatch(batch, signal));
    }
    if (isStaleFetch(signal, fetchId)) {
      return { committed: false as const, next: previous ?? EMPTY_ACTIVE_DOWNLOADS };
    }
    const fetched = combineScopedDownloads(responses);
    committedPruneGeneration = startPruneGeneration;
    markResolved(sentKeys);
    return {
      committed: true as const,
      next: mergeScopedDownloads(previous, fetched, targets, shouldPrune),
    };
  }

  return {
    subscribeResolved(listener: () => void) {
      resolvedListeners.add(listener);
      return () => {
        resolvedListeners.delete(listener);
      };
    },

    getResolvedVersion: () => resolvedVersion,

    isResolved: (key: string) => resolvedTargets.has(key),

    setScopedMode(enabled: boolean) {
      scopedMode = enabled;
    },

    recordTarget(token: object, key: string) {
      const scope = getScope(token);
      if (scope.keys.has(key)) return;
      scope.keys.add(key);
      if (scope.attached) bumpWatched(key, 1);
    },

    attachScope(token: object) {
      const scope = getScope(token);
      if (scope.attached) return;
      scope.attached = true;
      for (const key of scope.keys) bumpWatched(key, 1);
    },

    detachScope(token: object) {
      const scope = scopes.get(token);
      if (!scope?.attached) return;
      scope.attached = false;
      for (const key of scope.keys) bumpWatched(key, -1);
    },

    async fetch(scoped: boolean, signal: AbortSignal): Promise<ActiveDownloads> {
      const previous = deps.getCached();
      clearSyncTimer();
      const fetchId = ++nextFetchId;
      inFlightFetchId = fetchId;
      let committed = false;
      try {
        const startPruneGeneration = pruneGeneration;
        let next: ActiveDownloads;
        if (scoped) {
          const result = await fetchScoped(previous, signal, fetchId, startPruneGeneration);
          committed = result.committed;
          next = result.next;
        } else {
          const fetched = await deps.getAll(signal);
          if (isStaleFetch(signal, fetchId)) {
            return previous ?? EMPTY_ACTIVE_DOWNLOADS;
          }
          committedPruneGeneration = startPruneGeneration;
          committed = true;
          next = fetched;
        }
        if (committed) deps.onOfflineComplete(previous, next);
        return next;
      } finally {
        if (inFlightFetchId === fetchId) {
          inFlightFetchId = 0;
          if (committed) scheduleFollowUp();
        }
      }
    },

    refetch(reconnected = false) {
      pruneGeneration += 1;
      forgetUnwatchedResolved();
      if (!shouldRefetchActiveDownloads(deps.getVisibilityState())) {
        deps.invalidate(false);
        return;
      }
      if (reconnected) deps.onReconnectedActive();
      if (scopedMode && watchedTargets.size === 0) {
        committedPruneGeneration = pruneGeneration;
        deps.setCached(EMPTY_ACTIVE_DOWNLOADS);
        return;
      }
      if (inFlightFetchId !== 0) return;
      clearSyncTimer();
      deps.invalidate(true);
    },
  };
}
