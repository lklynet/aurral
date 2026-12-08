import { useCallback, useEffect, useMemo, useRef, type MutableRefObject } from "react";
import { parseResponse } from "hono/client";
import {
  computeExpectedPositionMs,
  computeSyncCorrection,
  type LoungeSnapshot,
  type LoungeTrack,
} from "../../../lib/lounge.ts";
import { useAudioQueue } from "./audioQueueContext.ts";
import { useToast } from "./ToastContext.tsx";
import { loungeClient } from "../utils/api/clients/lounge.ts";
import { buildAuthenticatedApiUrl, resolveAuthenticatedApiAssetUrl } from "../utils/api/core.ts";
import { readApiError } from "../utils/api/errors.ts";
import { isAutoplayEntry, type QueueTrackInput } from "../utils/audioQueue.ts";
import { claimLoungeHost, queueEntryToLoungeInput } from "../utils/loungeActions.ts";
import type { LoungeRole } from "./LoungeContext.tsx";

const HOSTED_LOUNGE_KEY = "aurral:lounge-host-id";
const HOST_RETRY_DELAYS_MS = [1000, 2000, 4000];

const readHostedLoungeId = () => {
  try {
    return window.sessionStorage.getItem(HOSTED_LOUNGE_KEY);
  } catch {
    return null;
  }
};

function loungeTrackToQueueInput(track: LoungeTrack): QueueTrackInput | null {
  if (!track.libraryAlbumId || !track.libraryTrackId) return null;
  return {
    entryId: track.entryId,
    id: String(track.libraryTrackId),
    title: track.title,
    artist: track.artist,
    album: track.album,
    src: buildAuthenticatedApiUrl(
      `/library/stream/${track.libraryAlbumId}/${track.libraryTrackId}`,
    ),
    artwork: resolveAuthenticatedApiAssetUrl(
      track.artworkUrl || `/api/library/artwork/album/${track.libraryAlbumId}`,
    ),
    durationMs: track.durationMs,
    libraryTrackId: track.libraryTrackId,
    libraryAlbumId: track.libraryAlbumId,
    libraryArtistId: track.libraryArtistId,
    trackMbid: track.trackMbid,
    albumMbid: track.albumMbid,
    artistMbid: track.artistMbid,
    recordHistory: true,
  };
}

function buildHostStatePayload(
  loungeId: string,
  wsClientId: string,
  currentAudio: ReturnType<typeof useAudioQueue>,
) {
  const queuedTracks = currentAudio.upcoming
    .filter(({ track }) => !isAutoplayEntry(track))
    .slice(0, 100)
    .map(({ track }) => queueEntryToLoungeInput(track));
  const currentTrack = currentAudio.currentTrack
    ? queueEntryToLoungeInput(currentAudio.currentTrack)
    : null;
  const fingerprint = JSON.stringify({
    l: loungeId,
    s: wsClientId,
    c: currentTrack?.entryId ?? null,
    p: currentAudio.isPlaying,
    q: queuedTracks.map((item) => item.entryId),
  });
  return {
    fingerprint,
    json: {
      playback: {
        currentTrack,
        isPlaying: currentAudio.isPlaying,
        positionMs: Math.max(0, Math.round(currentAudio.getPosition() * 1000)),
      },
      queue: queuedTracks,
      hostClientId: wsClientId,
    },
  };
}

function runClaimWithRetries({
  loungeId,
  wsClientId,
  onSuccess,
  onConflict,
  onExhausted,
}: {
  loungeId: string;
  wsClientId: string;
  onSuccess: (updated: LoungeSnapshot) => void;
  onConflict: () => void;
  onExhausted: () => void;
}) {
  let cancelled = false;
  let retryTimer: number | null = null;
  let attempt = 0;

  const attemptClaim = () => {
    void claimLoungeHost(loungeId, wsClientId)
      .then((updated) => {
        if (!cancelled) onSuccess(updated);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (readApiError(error).error === "host_conflict") {
          onConflict();
          return;
        }
        const delayMs = HOST_RETRY_DELAYS_MS[attempt];
        if (delayMs != null) {
          attempt += 1;
          retryTimer = window.setTimeout(attemptClaim, delayMs);
          return;
        }
        onExhausted();
      });
  };

  attemptClaim();
  return () => {
    cancelled = true;
    if (retryTimer != null) window.clearTimeout(retryTimer);
  };
}

export default function LoungeActiveSync({
  lounge,
  role,
  wsClientId,
  isRestoredHost,
  syncRetryNonce,
  clockOffsetRef,
  onYieldHost,
  onSyncError,
  onUpdateLounge,
  onClearLounge,
}: {
  lounge: LoungeSnapshot;
  role: Exclude<LoungeRole, null>;
  wsClientId: string | null;
  isRestoredHost: boolean;
  syncRetryNonce: number;
  clockOffsetRef: MutableRefObject<number>;
  onYieldHost: () => void;
  onSyncError: (message: string | null) => void;
  onUpdateLounge: (snapshot: LoungeSnapshot) => void;
  onClearLounge: () => void;
}) {
  const audio = useAudioQueue();
  const { showInfo } = useToast();
  const audioRef = useRef(audio);
  const loungeRef = useRef(lounge);
  const ingestedGuestEntriesRef = useRef<Set<string>>(new Set());
  const lastHostFingerprintRef = useRef<string | null>(null);
  const lastListenerEntryRef = useRef<string | null>(null);
  const claimAttemptedKeyRef = useRef<string | null>(null);
  const retryTimerRef = useRef<number | null>(null);
  const retryAttemptsRef = useRef(0);
  const publishSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const hostSyncReadyRef = useRef(false);
  const pushHostStateRef = useRef<(force?: boolean) => Promise<void>>(async () => {});

  const isHostingTab = role === "host" && Boolean(wsClientId) && lounge.hostClientId === wsClientId;
  const hasLocalPlayerState = Boolean(audio.currentTrack) || audio.upcoming.length > 0;
  const serverHasMedia = Boolean(lounge.playback.currentTrack) || lounge.queue.length > 0;
  const hostSyncReady =
    isHostingTab && audio.isHydrated && (!isRestoredHost || hasLocalPlayerState || !serverHasMedia);

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current != null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    audioRef.current = audio;
    loungeRef.current = lounge;
    hostSyncReadyRef.current = hostSyncReady;
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      hostSyncReadyRef.current = false;
      clearRetryTimer();
    };
  }, [clearRetryTimer]);

  useEffect(() => {
    if (!hostSyncReady) {
      clearRetryTimer();
      retryAttemptsRef.current = 0;
    }
    return clearRetryTimer;
  }, [clearRetryTimer, hostSyncReady]);

  useEffect(() => {
    if (role !== "host" || !wsClientId || lounge.hostClientId === wsClientId) return undefined;
    if (readHostedLoungeId() !== lounge.id) return undefined;
    const claimKey = `${lounge.id}:${wsClientId}:${syncRetryNonce}`;
    if (claimAttemptedKeyRef.current === claimKey) return undefined;
    claimAttemptedKeyRef.current = claimKey;

    return runClaimWithRetries({
      loungeId: lounge.id,
      wsClientId,
      onSuccess: (updated) => {
        onSyncError(null);
        onUpdateLounge(updated);
      },
      onConflict: () => {
        onSyncError(null);
        onYieldHost();
      },
      onExhausted: () => {
        claimAttemptedKeyRef.current = null;
        onSyncError("Couldn't reconnect host sync.");
      },
    });
  }, [
    lounge.hostClientId,
    lounge.id,
    onSyncError,
    onUpdateLounge,
    onYieldHost,
    role,
    syncRetryNonce,
    wsClientId,
  ]);

  useEffect(() => {
    if (!hostSyncReady) return;
    const currentAudio = audioRef.current;
    const existingIds = new Set<string>();
    if (currentAudio.currentTrack) existingIds.add(currentAudio.currentTrack.entryId);
    for (const item of currentAudio.upcoming) existingIds.add(item.track.entryId);

    const toAdd: QueueTrackInput[] = [];
    for (const track of lounge.queue) {
      if (!track.entryId.startsWith("lg_")) continue;
      if (existingIds.has(track.entryId)) {
        ingestedGuestEntriesRef.current.add(track.entryId);
        continue;
      }
      if (ingestedGuestEntriesRef.current.has(track.entryId)) continue;
      const mapped = loungeTrackToQueueInput(track);
      if (!mapped) continue;
      ingestedGuestEntriesRef.current.add(track.entryId);
      toAdd.push(mapped);
    }
    if (toAdd.length > 0) {
      currentAudio.addToQueue(toAdd, {
        source: { type: "lounge", id: lounge.id, label: `${lounge.hostName}'s Lounge` },
      });
    }
  }, [hostSyncReady, lounge.hostName, lounge.id, lounge.queue, lounge.revision]);

  const scheduleHostRetry = useCallback(() => {
    if (!mountedRef.current || !hostSyncReadyRef.current) return false;
    const delayMs = HOST_RETRY_DELAYS_MS[retryAttemptsRef.current];
    if (delayMs == null) return false;
    retryAttemptsRef.current += 1;
    retryTimerRef.current = window.setTimeout(() => {
      retryTimerRef.current = null;
      if (mountedRef.current && hostSyncReadyRef.current) void pushHostStateRef.current(true);
    }, delayMs);
    return true;
  }, []);

  const isCurrentHostPublish = useCallback(
    (loungeId: string) =>
      mountedRef.current && hostSyncReadyRef.current && loungeRef.current.id === loungeId,
    [],
  );

  const handlePublishFailure = useCallback(
    (loungeId: string, error: unknown) => {
      if (!isCurrentHostPublish(loungeId)) return;
      if (readApiError(error).error === "host_superseded") {
        retryAttemptsRef.current = 0;
        onSyncError(null);
        onYieldHost();
        return;
      }
      lastHostFingerprintRef.current = null;
      if (!scheduleHostRetry()) {
        onSyncError("Playback sync paused. Listeners may be out of sync.");
      }
    },
    [isCurrentHostPublish, onSyncError, onYieldHost, scheduleHostRetry],
  );

  const pushHostState = useCallback(
    async (force = false) => {
      if (!mountedRef.current || !hostSyncReadyRef.current || !wsClientId) return;
      const active = loungeRef.current;
      const { fingerprint, json } = buildHostStatePayload(active.id, wsClientId, audioRef.current);
      if (!force && fingerprint === lastHostFingerprintRef.current) return;
      lastHostFingerprintRef.current = fingerprint;
      const requestSeq = ++publishSeqRef.current;
      clearRetryTimer();

      try {
        const { lounge: updated } = await parseResponse(
          loungeClient[":id"].state.$put({ param: { id: active.id }, json }),
        );
        if (!isCurrentHostPublish(active.id) || requestSeq !== publishSeqRef.current) return;
        retryAttemptsRef.current = 0;
        onSyncError(null);
        onUpdateLounge(updated);
      } catch (error) {
        if (requestSeq !== publishSeqRef.current) return;
        handlePublishFailure(active.id, error);
      }
    },
    [
      clearRetryTimer,
      handlePublishFailure,
      isCurrentHostPublish,
      onSyncError,
      onUpdateLounge,
      wsClientId,
    ],
  );

  useEffect(() => {
    pushHostStateRef.current = pushHostState;
  });

  useEffect(() => {
    if (!hostSyncReady || syncRetryNonce === 0) return;
    retryAttemptsRef.current = 0;
    lastHostFingerprintRef.current = null;
    void pushHostState(true);
  }, [hostSyncReady, pushHostState, syncRetryNonce]);

  const upcomingSignature = useMemo(() => {
    if (!hostSyncReady) return "";
    return audio.upcoming
      .filter(({ track }) => !isAutoplayEntry(track))
      .map(({ track }) => track.entryId)
      .join(",");
  }, [audio.upcoming, hostSyncReady]);

  useEffect(() => {
    if (!hostSyncReady) return;
    retryAttemptsRef.current = 0;
    void pushHostState(false);
  }, [
    hostSyncReady,
    lounge.id,
    wsClientId,
    audio.currentTrack?.entryId,
    audio.isPlaying,
    upcomingSignature,
    pushHostState,
  ]);

  useEffect(() => {
    if (!hostSyncReady) return undefined;
    return audio.subscribeSeek(() => {
      retryAttemptsRef.current = 0;
      void pushHostState(true);
    });
  }, [hostSyncReady, audio, pushHostState]);

  const syncListenerDrift = useCallback(
    (active: LoungeSnapshot) => {
      const currentAudio = audioRef.current;
      const expectedMs = computeExpectedPositionMs(
        active.playback,
        Date.now() + clockOffsetRef.current,
      );
      if (!active.playback.isPlaying) {
        currentAudio.setPlaybackRate(1);
        if (currentAudio.isPlaying) currentAudio.togglePlayPause();
        if (Math.abs(currentAudio.getPosition() * 1000 - expectedMs) > 250) {
          currentAudio.seek(expectedMs / 1000);
        }
        return;
      }
      if (!currentAudio.isPlaying) {
        currentAudio.togglePlayPause();
        return;
      }
      const correction = computeSyncCorrection(currentAudio.getPosition() * 1000, expectedMs);
      if (correction.action === "seek") {
        currentAudio.setPlaybackRate(1);
        currentAudio.seek(correction.targetMs / 1000);
      } else {
        currentAudio.setPlaybackRate(correction.playbackRate);
      }
    },
    [clockOffsetRef],
  );

  const handleListenerTrackMismatch = useCallback(
    (active: LoungeSnapshot) => {
      const currentAudio = audioRef.current;
      currentAudio.setPlaybackRate(1);
      if (currentAudio.currentTrack && currentAudio.activeSource?.type !== "lounge") {
        void loungeClient[":id"].leave.$post({ param: { id: active.id } }).catch(() => {});
        lastListenerEntryRef.current = null;
        onClearLounge();
        showInfo("Left the Lounge.");
      }
    },
    [onClearLounge, showInfo],
  );

  const loadListenerTrack = useCallback(
    (active: LoungeSnapshot, track: LoungeTrack) => {
      const queueInput = loungeTrackToQueueInput(track);
      if (!queueInput) return;
      const currentAudio = audioRef.current;
      lastListenerEntryRef.current = track.entryId;
      currentAudio.setPlaybackRate(1);
      currentAudio.playTrack(queueInput, {
        source: { type: "lounge", id: active.id, label: `${active.hostName}'s Lounge` },
      });
      const expectedSec =
        computeExpectedPositionMs(active.playback, Date.now() + clockOffsetRef.current) / 1000;
      if (expectedSec > 0.5) currentAudio.seek(expectedSec);
    },
    [clockOffsetRef],
  );

  const syncListenerPlayback = useCallback(() => {
    if (role !== "listener") return;
    const active = loungeRef.current;
    const currentAudio = audioRef.current;
    const track = active.playback.currentTrack;

    if (!track) {
      currentAudio.setPlaybackRate(1);
      if (currentAudio.isPlaying && currentAudio.activeSource?.type === "lounge") {
        currentAudio.togglePlayPause();
      }
      lastListenerEntryRef.current = null;
      return;
    }

    if (lastListenerEntryRef.current !== track.entryId) {
      loadListenerTrack(active, track);
      return;
    }

    if (currentAudio.isLoading || currentAudio.isStarting) return;
    if (currentAudio.currentTrack?.entryId !== track.entryId) {
      handleListenerTrackMismatch(active);
      return;
    }
    syncListenerDrift(active);
  }, [handleListenerTrackMismatch, loadListenerTrack, role, syncListenerDrift]);

  useEffect(() => {
    if (role !== "listener") return undefined;
    syncListenerPlayback();
    const timer = window.setInterval(syncListenerPlayback, 500);
    return () => {
      window.clearInterval(timer);
      audioRef.current.setPlaybackRate(1);
    };
  }, [role, lounge.revision, syncListenerPlayback]);

  return null;
}
