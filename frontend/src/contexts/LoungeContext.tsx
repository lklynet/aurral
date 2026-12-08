import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { parseResponse } from "hono/client";
import {
  computeExpectedPositionMs,
  computeSyncCorrection,
  LOUNGE_CHANNEL,
  type LoungeAddedBy,
  type LoungeGuestSearchResult,
  type LoungeSnapshot,
  type LoungeSummary,
  type LoungeTrack,
} from "../../../lib/lounge.ts";
import { useAuth } from "./AuthContext.tsx";
import { useAudioQueue } from "./audioQueueContext.ts";
import { useToast } from "./ToastContext.tsx";
import { useWebSocketChannel } from "../hooks/useWebSocket.ts";
import { loungeClient } from "../utils/api/clients/lounge.ts";
import { buildAuthenticatedApiUrl, resolveAuthenticatedApiAssetUrl } from "../utils/api/core.ts";
import { readApiError } from "../utils/api/errors.ts";
import { isAutoplayEntry, type QueueEntry, type QueueTrackInput } from "../utils/audioQueue.ts";

export type LoungeRole = "host" | "listener" | null;

type LoungeContextValue = {
  lounges: LoungeSummary[];
  lounge: LoungeSnapshot | null;
  role: LoungeRole;
  busy: boolean;
  addedByEntryId: ReadonlyMap<string, LoungeAddedBy>;
  refreshLounges: () => Promise<void>;
  startLounge: () => Promise<LoungeSnapshot | null>;
  endLounge: () => Promise<void>;
  joinLounge: (loungeId: string) => Promise<boolean>;
  leaveLounge: () => Promise<void>;
  toggleGuestQueue: () => Promise<void>;
  regenerateCode: () => Promise<void>;
  kickParticipant: (participantId: string) => Promise<void>;
  searchLibrary: (query: string) => Promise<LoungeGuestSearchResult[]>;
  enqueueTrack: (albumId: number, trackId: number) => Promise<boolean>;
};

const EMPTY_LOUNGES: LoungeSummary[] = [];

const LoungeContext = createContext<LoungeContextValue | null>(null);

function toPositiveInt(value: string | number | null | undefined): number | null {
  const num = Number(value);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function queueEntryToLoungeInput(track: QueueEntry) {
  return {
    entryId: track.entryId,
    title: track.title || "Untitled track",
    artist: track.artist || "Unknown artist",
    album: track.album || "",
    durationMs:
      typeof track.durationMs === "number" && Number.isFinite(track.durationMs)
        ? Math.max(0, Math.round(track.durationMs))
        : null,
    libraryTrackId: toPositiveInt(track.libraryTrackId),
    libraryAlbumId: toPositiveInt(track.libraryAlbumId),
    libraryArtistId: toPositiveInt(track.libraryArtistId),
    trackMbid: track.trackMbid ?? null,
    albumMbid: track.albumMbid ?? null,
    artistMbid: track.artistMbid ?? null,
    artworkUrl: track.artwork ?? null,
  };
}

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

export function LoungeProvider({ children }: { children: ReactNode }) {
  const { user, isAuthenticated } = useAuth();
  const audio = useAudioQueue();
  const { showError, showInfo, showSuccess } = useToast();
  const [lounges, setLounges] = useState<LoungeSummary[]>([]);
  const [lounge, setLounge] = useState<LoungeSnapshot | null>(null);
  const [busy, setBusy] = useState(false);

  const userId = isAuthenticated ? (user?.id ?? 0) : null;
  const visibleLounges = userId != null ? lounges : EMPTY_LOUNGES;
  const visibleLounge = userId != null ? lounge : null;
  const role: LoungeRole = useMemo(() => {
    if (!visibleLounge || userId == null) return null;
    return visibleLounge.hostUserId === userId ? "host" : "listener";
  }, [visibleLounge, userId]);

  const clockOffsetRef = useRef(0);
  const hostedLoungeIdRef = useRef<string | null>(null);
  const ingestedGuestEntriesRef = useRef<Set<string>>(new Set());
  const lastHostFingerprintRef = useRef<string | null>(null);
  const lastListenerEntryRef = useRef<string | null>(null);
  const wasConnectedRef = useRef(false);
  const loungeRef = useRef<LoungeSnapshot | null>(visibleLounge);
  const roleRef = useRef<LoungeRole>(role);
  const audioRef = useRef(audio);

  const isHostingThisTab = (snapshot: LoungeSnapshot | null) =>
    Boolean(
      snapshot &&
      userId != null &&
      snapshot.hostUserId === userId &&
      hostedLoungeIdRef.current === snapshot.id,
    );

  useEffect(() => {
    loungeRef.current = visibleLounge;
    roleRef.current = role;
    audioRef.current = audio;
  });

  const syncClockOffset = useCallback(async () => {
    try {
      const start = Date.now();
      const body = await parseResponse(loungeClient.time.$get());
      const rtt = Date.now() - start;
      clockOffsetRef.current = body.serverTimeMs + rtt / 2 - Date.now();
    } catch {}
  }, []);

  const clearEndedMembership = useCallback((wasListener: boolean) => {
    hostedLoungeIdRef.current = null;
    ingestedGuestEntriesRef.current.clear();
    lastHostFingerprintRef.current = null;
    lastListenerEntryRef.current = null;
    audioRef.current.setPlaybackRate(1);
    if (wasListener && audioRef.current.isPlaying) {
      audioRef.current.togglePlayPause();
    }
  }, []);

  const ingestGuestQueuedTracks = useCallback((snapshot: LoungeSnapshot) => {
    const currentAudio = audioRef.current;
    const existingIds = new Set<string>();
    if (currentAudio.currentTrack) existingIds.add(currentAudio.currentTrack.entryId);
    for (const item of currentAudio.upcoming) existingIds.add(item.track.entryId);

    const toAdd: QueueTrackInput[] = [];
    for (const track of snapshot.queue) {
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
        source: { type: "lounge", id: snapshot.id, label: `${snapshot.hostName}'s Lounge` },
      });
    }
  }, []);

  const refreshLounges = useCallback(async () => {
    if (!isAuthenticated || userId == null) return;
    try {
      const data = await parseResponse(loungeClient.$get());
      setLounges(data.lounges);
      if (loungeRef.current && !data.current) {
        clearEndedMembership(roleRef.current === "listener");
      }
      setLounge(data.current);
      if (
        data.current &&
        data.current.hostUserId === userId &&
        hostedLoungeIdRef.current === data.current.id
      ) {
        ingestGuestQueuedTracks(data.current);
      }
    } catch {}
  }, [clearEndedMembership, ingestGuestQueuedTracks, isAuthenticated, userId]);

  useEffect(() => {
    if (userId != null) return;
    hostedLoungeIdRef.current = null;
    ingestedGuestEntriesRef.current.clear();
    lastHostFingerprintRef.current = null;
    lastListenerEntryRef.current = null;
    audioRef.current.setPlaybackRate(1);
  }, [userId]);

  const { isConnected } = useWebSocketChannel(
    LOUNGE_CHANNEL,
    (message) => {
      if (message.type === "lounge_list_changed") {
        setLounges(message.lounges);
        return;
      }
      if (message.type === "lounge_state") {
        setLounge(message.lounge);
        if (isHostingThisTab(message.lounge)) {
          ingestGuestQueuedTracks(message.lounge);
        }
        return;
      }
      if (message.type === "lounge_ended") {
        if (loungeRef.current?.id !== message.loungeId) return;
        const wasListener = roleRef.current === "listener";
        setLounge(null);
        clearEndedMembership(wasListener);
        if (message.reason === "kicked") {
          showInfo("You were removed from the Lounge.");
        } else if (wasListener) {
          showInfo("The host ended the Lounge.");
        }
      }
    },
    { enabled: isAuthenticated && userId != null },
  );

  useEffect(() => {
    const reconnected = !wasConnectedRef.current && isConnected;
    wasConnectedRef.current = isConnected;
    if (reconnected && loungeRef.current) {
      void refreshLounges();
    }
  }, [isConnected, refreshLounges]);

  const pushHostState = useCallback(async (force = false) => {
    const active = loungeRef.current;
    if (!active || roleRef.current !== "host" || hostedLoungeIdRef.current !== active.id) return;
    const currentAudio = audioRef.current;
    const queuedTracks = currentAudio.upcoming
      .filter(({ track }) => !isAutoplayEntry(track))
      .slice(0, 100)
      .map(({ track }) => queueEntryToLoungeInput(track));
    const currentTrack = currentAudio.currentTrack
      ? queueEntryToLoungeInput(currentAudio.currentTrack)
      : null;
    const fingerprint = JSON.stringify({
      c: currentTrack?.entryId ?? null,
      p: currentAudio.isPlaying,
      q: queuedTracks.map((item) => item.entryId),
    });
    if (!force && fingerprint === lastHostFingerprintRef.current) return;
    lastHostFingerprintRef.current = fingerprint;

    try {
      const { lounge: updated } = await parseResponse(
        loungeClient[":id"].state.$put({
          param: { id: active.id },
          json: {
            playback: {
              currentTrack,
              isPlaying: currentAudio.isPlaying,
              positionMs: Math.max(0, Math.round(currentAudio.getPosition() * 1000)),
            },
            queue: queuedTracks,
          },
        }),
      );
      setLounge(updated);
    } catch {}
  }, []);

  const upcomingSignature = useMemo(
    () =>
      audio.upcoming
        .filter(({ track }) => !isAutoplayEntry(track))
        .map(({ track }) => track.entryId)
        .join(","),
    [audio.upcoming],
  );

  useEffect(() => {
    if (role !== "host") return;
    void pushHostState(false);
  }, [role, audio.currentTrack?.entryId, audio.isPlaying, upcomingSignature, pushHostState]);

  useEffect(() => {
    if (role !== "host") return undefined;
    return audio.subscribeSeek(() => {
      void pushHostState(true);
    });
  }, [role, audio, pushHostState]);

  const syncListenerDrift = useCallback((active: LoungeSnapshot) => {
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
  }, []);

  const handleListenerTrackMismatch = useCallback(
    (active: LoungeSnapshot) => {
      const currentAudio = audioRef.current;
      currentAudio.setPlaybackRate(1);
      if (currentAudio.currentTrack && currentAudio.activeSource?.type !== "lounge") {
        void loungeClient[":id"].leave.$post({ param: { id: active.id } }).catch(() => {});
        setLounge(null);
        lastListenerEntryRef.current = null;
        showInfo("Left the Lounge.");
      }
    },
    [showInfo],
  );

  const loadListenerTrack = useCallback((active: LoungeSnapshot, track: LoungeTrack) => {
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
  }, []);

  const syncListenerPlayback = useCallback(() => {
    const active = loungeRef.current;
    if (!active || roleRef.current !== "listener") return;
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
  }, [handleListenerTrackMismatch, loadListenerTrack, syncListenerDrift]);

  useEffect(() => {
    if (role !== "listener") return undefined;
    syncListenerPlayback();
    const timer = window.setInterval(syncListenerPlayback, 500);
    return () => {
      window.clearInterval(timer);
      audioRef.current.setPlaybackRate(1);
    };
  }, [role, lounge?.revision, syncListenerPlayback]);

  const startLounge = useCallback(async () => {
    if (!isAuthenticated || userId == null) return null;
    setBusy(true);
    try {
      const currentAudio = audioRef.current;
      const queuedTracks = currentAudio.upcoming
        .filter(({ track }) => !isAutoplayEntry(track))
        .slice(0, 100)
        .map(({ track }) => queueEntryToLoungeInput(track));
      const currentTrack = currentAudio.currentTrack
        ? queueEntryToLoungeInput(currentAudio.currentTrack)
        : null;
      const { lounge: created } = await parseResponse(
        loungeClient.$post({
          json: {
            playback: {
              currentTrack,
              isPlaying: currentAudio.isPlaying,
              positionMs: Math.max(0, Math.round(currentAudio.getPosition() * 1000)),
            },
            queue: queuedTracks,
            guestQueueEnabled: true,
          },
        }),
      );
      hostedLoungeIdRef.current = created.id;
      ingestedGuestEntriesRef.current.clear();
      lastHostFingerprintRef.current = JSON.stringify({
        c: currentTrack?.entryId ?? null,
        p: currentAudio.isPlaying,
        q: queuedTracks.map((item) => item.entryId),
      });
      setLounge(created);
      showSuccess("Lounge is live.");
      return created;
    } catch (error) {
      showError(readApiError(error).error || "Couldn't start a Lounge.");
      return null;
    } finally {
      setBusy(false);
    }
  }, [isAuthenticated, showError, showSuccess, userId]);

  const endLounge = useCallback(async () => {
    const active = loungeRef.current;
    if (!active) return;
    setBusy(true);
    try {
      await parseResponse(loungeClient[":id"].$delete({ param: { id: active.id } }));
      setLounge(null);
      hostedLoungeIdRef.current = null;
      ingestedGuestEntriesRef.current.clear();
      lastHostFingerprintRef.current = null;
      showSuccess("Lounge ended.");
    } catch (error) {
      showError(readApiError(error).error || "Couldn't end the Lounge.");
    } finally {
      setBusy(false);
    }
  }, [showError, showSuccess]);

  const joinLounge = useCallback(
    async (loungeId: string) => {
      setBusy(true);
      try {
        await syncClockOffset();
        const { lounge: joined } = await parseResponse(
          loungeClient[":id"].join.$post({ param: { id: loungeId } }),
        );
        lastListenerEntryRef.current = null;
        setLounge(joined);
        showSuccess(`Joined ${joined.hostName}'s Lounge.`);
        return true;
      } catch (error) {
        showError(readApiError(error).error || "Couldn't join that Lounge.");
        return false;
      } finally {
        setBusy(false);
      }
    },
    [showError, showSuccess, syncClockOffset],
  );

  const leaveLounge = useCallback(async () => {
    const active = loungeRef.current;
    if (!active) return;
    setBusy(true);
    try {
      await parseResponse(loungeClient[":id"].leave.$post({ param: { id: active.id } }));
      setLounge(null);
      lastListenerEntryRef.current = null;
      audioRef.current.setPlaybackRate(1);
      if (audioRef.current.isPlaying) audioRef.current.togglePlayPause();
      showInfo("Left the Lounge.");
    } catch (error) {
      showError(readApiError(error).error || "Couldn't leave the Lounge.");
    } finally {
      setBusy(false);
    }
  }, [showError, showInfo]);

  const toggleGuestQueue = useCallback(async () => {
    const active = loungeRef.current;
    if (!active || roleRef.current !== "host") return;
    try {
      const { lounge: updated } = await parseResponse(
        loungeClient[":id"].settings.$patch({
          param: { id: active.id },
          json: { guestQueueEnabled: !active.guestQueueEnabled },
        }),
      );
      setLounge(updated);
    } catch (error) {
      showError(readApiError(error).error || "Couldn't update Lounge settings.");
    }
  }, [showError]);

  const regenerateCode = useCallback(async () => {
    const active = loungeRef.current;
    if (!active || roleRef.current !== "host") return;
    try {
      const { lounge: updated } = await parseResponse(
        loungeClient[":id"].settings.$patch({
          param: { id: active.id },
          json: { regenerateCode: true },
        }),
      );
      setLounge(updated);
      showSuccess("Generated a new access code.");
    } catch (error) {
      showError(readApiError(error).error || "Couldn't rotate the access code.");
    }
  }, [showError, showSuccess]);

  const kickParticipant = useCallback(
    async (participantId: string) => {
      const active = loungeRef.current;
      if (!active || roleRef.current !== "host") return;
      try {
        const { lounge: updated } = await parseResponse(
          loungeClient[":id"].participants[":participantId"].$delete({
            param: { id: active.id, participantId },
          }),
        );
        setLounge(updated);
      } catch (error) {
        showError(readApiError(error).error || "Couldn't remove that listener.");
      }
    },
    [showError],
  );

  const searchLibrary = useCallback(async (query: string) => {
    const active = loungeRef.current;
    if (!active || !query.trim()) return [];
    const data = await parseResponse(
      loungeClient[":id"].search.$get({
        param: { id: active.id },
        query: { q: query.trim(), limit: "12" },
      }),
    );
    return data.results;
  }, []);

  const enqueueTrack = useCallback(
    async (albumId: number, trackId: number) => {
      const active = loungeRef.current;
      if (!active) return false;
      try {
        const { lounge: updated } = await parseResponse(
          loungeClient[":id"].queue.$post({
            param: { id: active.id },
            json: { albumId, trackId },
          }),
        );
        setLounge(updated);
        showSuccess("Added to Lounge queue.");
        return true;
      } catch (error) {
        showError(readApiError(error).error || "Couldn't add that track.");
        return false;
      }
    },
    [showError, showSuccess],
  );

  const addedByEntryId = useMemo(() => {
    const map = new Map<string, LoungeAddedBy>();
    if (!visibleLounge) return map;
    if (visibleLounge.playback.currentTrack) {
      map.set(
        visibleLounge.playback.currentTrack.entryId,
        visibleLounge.playback.currentTrack.addedBy,
      );
    }
    for (const track of visibleLounge.queue) {
      map.set(track.entryId, track.addedBy);
    }
    return map;
  }, [visibleLounge]);

  const value = useMemo<LoungeContextValue>(
    () => ({
      lounges: visibleLounges,
      lounge: visibleLounge,
      role,
      busy,
      addedByEntryId,
      refreshLounges,
      startLounge,
      endLounge,
      joinLounge,
      leaveLounge,
      toggleGuestQueue,
      regenerateCode,
      kickParticipant,
      searchLibrary,
      enqueueTrack,
    }),
    [
      addedByEntryId,
      busy,
      endLounge,
      enqueueTrack,
      joinLounge,
      kickParticipant,
      leaveLounge,
      refreshLounges,
      regenerateCode,
      role,
      searchLibrary,
      startLounge,
      toggleGuestQueue,
      visibleLounge,
      visibleLounges,
    ],
  );

  return <LoungeContext.Provider value={value}>{children}</LoungeContext.Provider>;
}

export function useLounge() {
  const ctx = useContext(LoungeContext);
  if (!ctx) throw new Error("useLounge must be used within LoungeProvider");
  return ctx;
}
