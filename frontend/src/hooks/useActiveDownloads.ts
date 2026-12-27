import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import {
  DOWNLOAD_STATE_MAX_KEY_LENGTH,
  DOWNLOAD_STATE_MAX_TARGETS,
} from "../../../lib/apiContract.ts";
import { useAuth } from "../contexts/AuthContext.tsx";
import { queryClient, queryKeys } from "../queryClient.ts";
import {
  ACTIVE_DOWNLOAD_POLL_MS,
  EMPTY_ACTIVE_DOWNLOADS,
  activeDownloadsPollInterval,
  buildScopedDownloadBatches,
  combineScopedDownloads,
  hasActiveDownloads,
  indexActiveDownloads,
  isAlbumDownloading,
  isArtistDownloading,
  isTrackDownloading,
  mergeScopedDownloads,
  normalizeActiveDownloads,
  normalizeDownloadKey,
  shouldRefetchActiveDownloads,
  trackDownload,
  trackRecordingId,
  type ActiveDownloadTrack,
  type ActiveDownloads,
  type ScopedDownloadTargets,
} from "../utils/activeDownloads.ts";
import { libraryDownloadsClient } from "../utils/api/clients/libraryDownloads.ts";
import { refreshTrackAvailability } from "../utils/libraryScanRefresh";
import { GUEST } from "../utils/server.ts";
import { isWebSocketOpen } from "../utils/webSocketConnection";
import { useWebSocketStatus } from "./useWebSocket.ts";

type TargetKind = "album" | "artist" | "trackMbid" | "trackName";

// Coalesce bursty mount/tab-switch additions into one POST without cancelling
// in-flight requests, and throttle follow-up POSTs while scrolling long lists.
const WATCH_COALESCE_MS = 50;
const SCROLL_COALESCE_MS = 150;
const MAX_RESOLVED_TARGETS = 5_000;

const watchedTargets = new Map<string, number>();
const resolvedTargets = new Set<string>();
const committedWatchSets = new WeakSet<Set<string>>();

let scopedEnabled = false;
let fetchInFlight = false;
let watchDirty = false;
let refreshPending = false;
let pruneUnwatched = false;
let syncTimer: ReturnType<typeof setTimeout> | null = null;

function formatTargetKey(kind: TargetKind, raw: string | null | undefined) {
  const value = normalizeDownloadKey(raw);
  if (!value || value.length > DOWNLOAD_STATE_MAX_KEY_LENGTH) return "";
  return `${kind}:${value}`;
}

function getCachedDownloads() {
  return queryClient.getQueryData<ActiveDownloads>(queryKeys.activeDownloads);
}

function clearSyncTimer() {
  if (syncTimer === null) return;
  clearTimeout(syncTimer);
  syncTimer = null;
}

function invalidateActiveDownloads() {
  void queryClient.invalidateQueries(
    { queryKey: queryKeys.activeDownloads },
    { cancelRefetch: false },
  );
}

function scheduleWatchSync(delayMs: number) {
  if (syncTimer !== null) return;
  syncTimer = setTimeout(() => {
    syncTimer = null;
    if ((!scopedEnabled || watchedTargets.size > 0) && !fetchInFlight) {
      invalidateActiveDownloads();
    }
  }, delayMs);
}

function bumpWatchedTarget(key: string, delta: 1 | -1) {
  const nextCount = (watchedTargets.get(key) ?? 0) + delta;
  if (nextCount > 0) watchedTargets.set(key, nextCount);
  else watchedTargets.delete(key);
  if (delta > 0 && nextCount === 1 && scopedEnabled) {
    watchDirty = true;
    if (!fetchInFlight) scheduleWatchSync(WATCH_COALESCE_MS);
  }
}

function syncWatchedTargets(previous: Set<string> | null, next: Set<string>) {
  for (const key of next) {
    if (!previous?.has(key)) bumpWatchedTarget(key, 1);
  }
  for (const key of previous ?? []) {
    if (!next.has(key)) bumpWatchedTarget(key, -1);
  }
  committedWatchSets.add(next);
  return next;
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

function markTargetsResolved(keys: readonly string[]) {
  for (const key of keys) resolvedTargets.add(key);
  if (resolvedTargets.size <= MAX_RESOLVED_TARGETS) return;
  for (const key of resolvedTargets) {
    if (!watchedTargets.has(key)) resolvedTargets.delete(key);
  }
}

function forgetUnwatchedResolvedTargets() {
  for (const key of resolvedTargets) {
    if (!watchedTargets.has(key)) resolvedTargets.delete(key);
  }
}

async function fetchScopedBatches(targets: ScopedDownloadTargets): Promise<ActiveDownloads> {
  const batches = buildScopedDownloadBatches(targets, DOWNLOAD_STATE_MAX_TARGETS);
  const responses: ActiveDownloads[] = [];
  for (const batch of batches) {
    const response = await parseResponse(
      libraryDownloadsClient.downloads.state.$post({ json: batch }),
    );
    responses.push(normalizeActiveDownloads(response));
  }
  return combineScopedDownloads(responses);
}

function notifyOfflineCompletion(previous: ActiveDownloads | undefined, next: ActiveDownloads) {
  if (isWebSocketOpen() || !hasActiveDownloads(previous)) return;
  const index = sharedIndex(next);
  const trackFinished = previous?.tracks.some((track) => !isTrackDownloading(index, track));
  const albumFinished = previous?.albums.some((id) => !isAlbumDownloading(index, id));
  if (trackFinished || albumFinished) refreshTrackAvailability();
}

function scheduleFollowUpSync() {
  if (refreshPending && (!scopedEnabled || watchedTargets.size > 0)) {
    refreshPending = false;
    scheduleWatchSync(0);
    return;
  }
  if (scopedEnabled && watchDirty && watchedTargets.size > 0) {
    scheduleWatchSync(SCROLL_COALESCE_MS);
  }
}

async function fetchActiveDownloads(scoped: boolean, signal: AbortSignal) {
  const previous = getCachedDownloads();
  clearSyncTimer();
  watchDirty = false;
  refreshPending = false;
  if (scoped) {
    // Let sibling components in the same React commit finish registering their
    // watched targets before snapshotting watchedTargets into one POST.
    await Promise.resolve();
    if (signal.aborted) return previous ?? EMPTY_ACTIVE_DOWNLOADS;
    clearSyncTimer();
    watchDirty = false;
    if (watchedTargets.size === 0) {
      return pruneUnwatched ? EMPTY_ACTIVE_DOWNLOADS : (previous ?? EMPTY_ACTIVE_DOWNLOADS);
    }
  }

  fetchInFlight = true;
  try {
    let next: ActiveDownloads;
    if (scoped) {
      const sentKeys = [...watchedTargets.keys()];
      const targets = collectScopedTargets(sentKeys);
      const shouldPrune = pruneUnwatched;
      pruneUnwatched = false;
      const fetched = await fetchScopedBatches(targets);
      markTargetsResolved(sentKeys);
      next = mergeScopedDownloads(previous, fetched, targets, shouldPrune);
    } else {
      const response = await parseResponse(
        libraryDownloadsClient.downloads.state.$get(undefined, { init: { signal } }),
      );
      next = normalizeActiveDownloads(response);
    }
    notifyOfflineCompletion(previous, next);
    return next;
  } finally {
    fetchInFlight = false;
    scheduleFollowUpSync();
  }
}

const indexes = new WeakMap<object, ReturnType<typeof indexActiveDownloads>>();

function sharedIndex(data: Parameters<typeof indexActiveDownloads>[0]) {
  if (!data) return indexActiveDownloads(data);
  const cached = indexes.get(data);
  if (cached) return cached;
  const index = indexActiveDownloads(data);
  indexes.set(data, index);
  return index;
}

export function refetchActiveDownloads(reconnected = false) {
  if (typeof document !== "undefined" && !shouldRefetchActiveDownloads(document.visibilityState)) {
    return;
  }
  pruneUnwatched = true;
  forgetUnwatchedResolvedTargets();
  if (reconnected && hasActiveDownloads(getCachedDownloads())) refreshTrackAvailability();
  if (scopedEnabled && watchedTargets.size === 0) {
    queryClient.setQueryData(queryKeys.activeDownloads, EMPTY_ACTIVE_DOWNLOADS);
    return;
  }
  if (fetchInFlight) {
    refreshPending = true;
    return;
  }
  clearSyncTimer();
  invalidateActiveDownloads();
}

export function currentTrackDownload(track: ActiveDownloadTrack) {
  const current = getCachedDownloads();
  return current && trackDownload(sharedIndex(current), track);
}

export function useActiveDownloads() {
  const scoped = useAuth().hasFeature("scopedDownloadState");
  const isConnected = useWebSocketStatus();
  const heldTargetsRef = useRef<Set<string> | null>(null);
  const renderedTargets = new Set<string>();

  const watchTarget = (kind: TargetKind, raw: string | null | undefined) => {
    const key = formatTargetKey(kind, raw);
    if (!scoped || !key || renderedTargets.has(key)) return;
    renderedTargets.add(key);
    if (committedWatchSets.has(renderedTargets)) bumpWatchedTarget(key, 1);
  };

  useEffect(() => {
    scopedEnabled = scoped;
    heldTargetsRef.current = syncWatchedTargets(heldTargetsRef.current, renderedTargets);
  });

  useEffect(
    () => () => {
      heldTargetsRef.current = syncWatchedTargets(heldTargetsRef.current, new Set());
    },
    [],
  );

  const { data, isError } = useQuery({
    queryKey: queryKeys.activeDownloads,
    queryFn: ({ signal }) => fetchActiveDownloads(scoped, signal),
    enabled: !GUEST,
    staleTime: ACTIVE_DOWNLOAD_POLL_MS,
    structuralSharing: false,
    refetchInterval: (query) =>
      activeDownloadsPollInterval(isConnected, hasActiveDownloads(query.state.data)),
  });

  const index = sharedIndex(data);
  const canBePending = scoped && !GUEST && !isError;

  const isKeyPending = (kind: TargetKind, raw: string | null | undefined) => {
    if (!canBePending) return false;
    const key = formatTargetKey(kind, raw);
    return Boolean(key) && !resolvedTargets.has(key);
  };

  return {
    isAlbumDownloading: (albumMbid: string | null | undefined) => {
      watchTarget("album", albumMbid);
      return isAlbumDownloading(index, albumMbid);
    },
    isArtistDownloading: (artistMbid: string | null | undefined) => {
      watchTarget("artist", artistMbid);
      return isArtistDownloading(index, artistMbid);
    },
    trackDownload: (track: ActiveDownloadTrack) => {
      watchTarget("trackMbid", trackRecordingId(track));
      watchTarget("trackName", track.trackName ?? track.title);
      return trackDownload(index, track);
    },
    isAlbumStatePending: (albumMbid: string | null | undefined) => {
      watchTarget("album", albumMbid);
      return isKeyPending("album", albumMbid);
    },
    isTrackStatePending: (track: ActiveDownloadTrack) => {
      const recordingId = trackRecordingId(track);
      const trackName = track.trackName ?? track.title;
      watchTarget("trackMbid", recordingId);
      watchTarget("trackName", trackName);
      return isKeyPending("trackMbid", recordingId) || isKeyPending("trackName", trackName);
    },
  };
}
