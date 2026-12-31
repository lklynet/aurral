import { useCallback, useEffect, useMemo, useRef, type MutableRefObject } from "react";
import { parseResponse } from "hono/client";
import {
  computeExpectedPositionMs,
  computeSyncCorrection,
  getListenerSyncStep,
  loungeSilenceReason,
  type LoungeListenerLoad,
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
import { readHostedLoungeId } from "../utils/hostedLounge.ts";
import { isFullSong } from "../utils/previewPlayback.ts";
import type { LoungeRole } from "./LoungeContext.tsx";

const HOST_RETRY_DELAYS_MS = [1000, 2000, 4000];

function loungeTrackToQueueInput(track: LoungeTrack, loungeId: string): QueueTrackInput | null {
  let id: string;
  let src: string;
  let artwork: string | null;
  if (track.libraryAlbumId && track.libraryTrackId) {
    id = String(track.libraryTrackId);
    src = buildAuthenticatedApiUrl(
      `/library/stream/${track.libraryAlbumId}/${track.libraryTrackId}`,
    );
    artwork = track.artworkUrl || `/api/library/artwork/album/${track.libraryAlbumId}`;
  } else if (track.guestStreamable) {
    id = track.entryId;
    src = buildAuthenticatedApiUrl(
      `/lounge/${encodeURIComponent(loungeId)}/stream/${encodeURIComponent(track.entryId)}`,
    );
    artwork = track.artworkUrl || null;
  } else {
    return null;
  }
  return {
    entryId: track.entryId,
    id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    src,
    artwork: artwork ? resolveAuthenticatedApiAssetUrl(artwork) : null,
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
  audio: ReturnType<typeof useAudioQueue>,
) {
  const queue = audio.upcoming
    .filter(({ track }) => !track.isPreview && !isAutoplayEntry(track))
    .slice(0, 100)
    .map(({ track }) => queueEntryToLoungeInput(track));
  const currentTrack =
    audio.currentTrack && !audio.currentTrack.isPreview
      ? queueEntryToLoungeInput(audio.currentTrack)
      : null;
  const fingerprint = JSON.stringify({
    l: loungeId,
    s: wsClientId,
    c: currentTrack?.entryId ?? null,
    p: audio.isPlaying,
    q: queue.map((item) => item.entryId),
  });
  return {
    fingerprint,
    json: {
      playback: {
        currentTrack,
        isPlaying: audio.isPlaying,
        positionMs: Math.max(0, Math.round(audio.getPosition() * 1000)),
      },
      queue,
      hostClientId: wsClientId,
    },
  };
}

function scheduleWithBackoff<T>({
  run,
  shouldStop,
  onSuccess,
  onExhausted,
}: {
  run: () => Promise<T>;
  shouldStop: (error: unknown) => boolean;
  onSuccess: (value: T) => void;
  onExhausted: () => void;
}) {
  let cancelled = false;
  let timer: number | null = null;
  let attempt = 0;

  const tick = () => {
    void run()
      .then((value) => {
        if (!cancelled) onSuccess(value);
      })
      .catch((error: unknown) => {
        if (cancelled || shouldStop(error)) return;
        const delayMs = HOST_RETRY_DELAYS_MS[attempt];
        if (delayMs != null) {
          attempt += 1;
          timer = window.setTimeout(tick, delayMs);
          return;
        }
        onExhausted();
      });
  };

  tick();
  return () => {
    cancelled = true;
    if (timer != null) window.clearTimeout(timer);
  };
}

function getListenerTrack(audio: ReturnType<typeof useAudioQueue>, loungeId: string) {
  const { currentTrack, activeSource } = audio;
  if (!currentTrack) return null;
  // Every device counts its own queue entries, so a matching id alone could be the listener's song.
  const inLounge = activeSource?.type === "lounge" && activeSource.id === loungeId;
  return { entryId: currentTrack.entryId, inLounge };
}

function loadListenerTrack(
  audio: ReturnType<typeof useAudioQueue>,
  active: LoungeSnapshot,
  track: LoungeTrack,
): LoungeListenerLoad | null {
  const queueInput = loungeTrackToQueueInput(track, active.id);
  if (!queueInput) return null;
  const replacedEntryId = audio.currentTrack?.entryId ?? null;
  audio.setPlaybackRate(1);
  audio.playTrack(queueInput, {
    source: { type: "lounge", id: active.id, label: `${active.hostName}'s Lounge` },
  });
  return { entryId: track.entryId, replacedEntryId, arrived: false };
}

function pauseListener(audio: ReturnType<typeof useAudioQueue>, inLounge = false) {
  audio.setPlaybackRate(1);
  if (audio.isPlaying && inLounge) audio.togglePlayPause();
}

function syncListenerDrift(
  audio: ReturnType<typeof useAudioQueue>,
  active: LoungeSnapshot,
  clockOffsetMs: number,
) {
  if (audio.isLoading || audio.isStarting) return;
  const expectedMs = computeExpectedPositionMs(active.playback, Date.now() + clockOffsetMs);
  if (!active.playback.isPlaying) {
    audio.setPlaybackRate(1);
    if (audio.isPlaying) audio.togglePlayPause();
    if (Math.abs(audio.getPosition() * 1000 - expectedMs) > 250) audio.seek(expectedMs / 1000);
    return;
  }
  if (!audio.isPlaying) {
    audio.togglePlayPause();
    return;
  }
  const correction = computeSyncCorrection(audio.getPosition() * 1000, expectedMs);
  if (correction.action === "seek") {
    audio.setPlaybackRate(1);
    audio.seek(correction.targetMs / 1000);
  } else {
    audio.setPlaybackRate(correction.playbackRate);
  }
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
  const listenerLoadRef = useRef<LoungeListenerLoad | null>(null);
  const cancelPublishRef = useRef<(() => void) | null>(null);

  const isHostingTab = role === "host" && Boolean(wsClientId) && lounge.hostClientId === wsClientId;
  const hasLocalMedia = Boolean(audio.currentTrack) || audio.upcoming.length > 0;
  const serverHasMedia = Boolean(lounge.playback.currentTrack) || lounge.queue.length > 0;
  const hostSyncReady =
    isHostingTab && audio.isHydrated && (!isRestoredHost || hasLocalMedia || !serverHasMedia);

  useEffect(() => {
    audioRef.current = audio;
    loungeRef.current = lounge;
  });

  useEffect(() => {
    if (role !== "host" || !wsClientId || lounge.hostClientId === wsClientId) return undefined;
    if (readHostedLoungeId() !== lounge.id) return undefined;
    return scheduleWithBackoff({
      run: () => claimLoungeHost(lounge.id, wsClientId),
      shouldStop: (error) => {
        if (readApiError(error).error !== "host_conflict") return false;
        onSyncError(null);
        onYieldHost();
        return true;
      },
      onSuccess: (updated) => {
        onSyncError(null);
        onUpdateLounge(updated);
      },
      onExhausted: () => onSyncError("Couldn't reconnect host sync."),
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
    const existingIds = new Set<string>(currentAudio.upcoming.map((item) => item.track.entryId));
    if (currentAudio.currentTrack) existingIds.add(currentAudio.currentTrack.entryId);

    const toAdd: QueueTrackInput[] = [];
    for (const track of lounge.queue) {
      if (!track.entryId.startsWith("lg_") || ingestedGuestEntriesRef.current.has(track.entryId)) {
        continue;
      }
      ingestedGuestEntriesRef.current.add(track.entryId);
      if (existingIds.has(track.entryId)) continue;
      const mapped = loungeTrackToQueueInput(track, lounge.id);
      if (mapped) toAdd.push(mapped);
    }
    if (toAdd.length > 0) {
      currentAudio.addToQueue(toAdd, {
        source: { type: "lounge", id: lounge.id, label: `${lounge.hostName}'s Lounge` },
      });
    }
  }, [hostSyncReady, lounge.hostName, lounge.id, lounge.queue, lounge.revision]);

  const pushHostState = useCallback(
    (force = false) => {
      if (!hostSyncReady || !wsClientId) return;
      const activeId = loungeRef.current.id;
      const { fingerprint } = buildHostStatePayload(activeId, wsClientId, audioRef.current);
      if (!force && fingerprint === lastHostFingerprintRef.current) return;
      lastHostFingerprintRef.current = fingerprint;
      cancelPublishRef.current?.();
      cancelPublishRef.current = scheduleWithBackoff({
        run: async () => {
          const { json } = buildHostStatePayload(activeId, wsClientId, audioRef.current);
          const { lounge: updated } = await parseResponse(
            loungeClient[":id"].state.$put({ param: { id: activeId }, json }),
          );
          return updated;
        },
        shouldStop: (error) => {
          if (readApiError(error).error !== "host_superseded") return false;
          onSyncError(null);
          onYieldHost();
          return true;
        },
        onSuccess: (updated) => {
          onSyncError(null);
          onUpdateLounge(updated);
        },
        onExhausted: () => {
          lastHostFingerprintRef.current = null;
          onSyncError("Playback sync paused. Listeners may be out of sync.");
        },
      });
    },
    [hostSyncReady, onSyncError, onUpdateLounge, onYieldHost, wsClientId],
  );

  useEffect(
    () => () => {
      cancelPublishRef.current?.();
      cancelPublishRef.current = null;
    },
    [hostSyncReady, lounge.id],
  );

  const upcomingSignature = useMemo(
    () =>
      hostSyncReady
        ? audio.upcoming
            .filter(({ track }) => !track.isPreview && !isAutoplayEntry(track))
            .map(({ track }) => track.entryId)
            .join(",")
        : "",
    [audio.upcoming, hostSyncReady],
  );

  // Listeners stream from the host's Library, so they would hear nothing during a new song.
  useEffect(() => {
    if (!hostSyncReady) return;
    const next = audio.upcoming.filter(({ track }) => {
      if (isFullSong(track)) audio.removeFromQueue(track.entryId);
      return !isFullSong(track);
    });
    const playing = audio.isPlaying || audio.isStarting;
    if (playing && next.length > 0 && audio.currentTrack && isFullSong(audio.currentTrack))
      audio.playNext();
  }, [audio, hostSyncReady]);

  useEffect(() => {
    if (hostSyncReady) pushHostState(false);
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
    if (hostSyncReady && syncRetryNonce > 0) pushHostState(true);
  }, [hostSyncReady, pushHostState, syncRetryNonce]);

  useEffect(() => {
    if (!hostSyncReady) return undefined;
    return audio.subscribeSeek(() => pushHostState(true));
  }, [hostSyncReady, audio, pushHostState]);

  const leaveOnLocalPlayback = useCallback(
    (activeId: string) => {
      audioRef.current.setPlaybackRate(1);
      void loungeClient[":id"].leave.$post({ param: { id: activeId } }).catch(() => {});
      listenerLoadRef.current = null;
      onClearLounge();
      showInfo("Left the Lounge.");
    },
    [onClearLounge, showInfo],
  );

  const syncListenerPlayback = useCallback(() => {
    if (role !== "listener") return;
    const active = loungeRef.current;
    const currentAudio = audioRef.current;
    const track = active.playback.currentTrack;
    const current = getListenerTrack(currentAudio, active.id);

    if (!track) {
      pauseListener(currentAudio, current?.inLounge);
      listenerLoadRef.current = null;
      return;
    }

    const load = listenerLoadRef.current;
    const step = getListenerSyncStep(track.entryId, load, current);
    if (step === "load") {
      listenerLoadRef.current = loadListenerTrack(currentAudio, active, track);
    } else if (step === "arrive" && load) {
      load.arrived = true;
    } else if (step === "sync") {
      syncListenerDrift(currentAudio, active, clockOffsetRef.current);
    } else if (step === "leave") {
      leaveOnLocalPlayback(active.id);
    }
  }, [clockOffsetRef, leaveOnLocalPlayback, role]);

  useEffect(() => {
    if (role !== "listener") return undefined;
    syncListenerPlayback();
    const timer = window.setInterval(syncListenerPlayback, 500);
    return () => {
      window.clearInterval(timer);
      audioRef.current.setPlaybackRate(1);
    };
  }, [role, lounge.revision, syncListenerPlayback]);

  const silenceReason = role === "listener" ? loungeSilenceReason(lounge, role) : null;
  useEffect(() => {
    if (silenceReason) showInfo(silenceReason);
  }, [silenceReason, showInfo]);

  return null;
}
