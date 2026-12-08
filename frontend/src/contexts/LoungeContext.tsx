import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  LOUNGE_CHANNEL,
  type LoungeAddedBy,
  type LoungeGuestSearchResult,
  type LoungeSnapshot,
  type LoungeSummary,
} from "../../../lib/lounge.ts";
import { useAuth } from "./AuthContext.tsx";
import { useAudioQueue } from "./audioQueueContext.ts";
import { useToast } from "./ToastContext.tsx";
import { useWebSocketChannel } from "../hooks/useWebSocket.ts";
import { getApiErrorMessage } from "../utils/api/errors.ts";
import { getWebSocketClientId } from "../utils/webSocketConnection.ts";

const LoungeActiveSync = lazy(() => import("./LoungeActiveSync.tsx"));
const loadLoungeActions = () => import("../utils/loungeActions.ts");

export type LoungeRole = "host" | "listener" | null;

type LoungeContextValue = {
  lounges: LoungeSummary[];
  lounge: LoungeSnapshot | null;
  role: LoungeRole;
  busy: boolean;
  syncError: string | null;
  addedByEntryId: ReadonlyMap<string, LoungeAddedBy>;
  retrySync: () => void;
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
const EMPTY_ADDED_BY: ReadonlyMap<string, LoungeAddedBy> = new Map();
const HOSTED_LOUNGE_KEY = "aurral:lounge-host-id";

const writeHostedLoungeId = (id: string | null) => {
  try {
    if (id) window.sessionStorage.setItem(HOSTED_LOUNGE_KEY, id);
    else window.sessionStorage.removeItem(HOSTED_LOUNGE_KEY);
  } catch {}
};

function isStaleLoungeSnapshot(current: LoungeSnapshot, next: LoungeSnapshot) {
  if (current.id !== next.id) return false;
  if (next.revision !== current.revision) return next.revision < current.revision;
  return next.serverTimeMs < current.serverTimeMs;
}

const LoungeContext = createContext<LoungeContextValue | null>(null);

export function LoungeProvider({ children }: { children: ReactNode }) {
  const { user, isAuthenticated } = useAuth();
  const audio = useAudioQueue();
  const { showError, showInfo, showSuccess } = useToast();
  const [lounges, setLounges] = useState<LoungeSummary[]>([]);
  const [lounge, setLounge] = useState<LoungeSnapshot | null>(null);
  const [wsClientId, setWsClientId] = useState<string | null>(getWebSocketClientId);
  const [createdLoungeId, setCreatedLoungeId] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncRetryNonce, setSyncRetryNonce] = useState(0);
  const [busy, setBusy] = useState(false);

  const userId = isAuthenticated ? (user?.id ?? 0) : null;
  const visibleLounges = userId != null ? lounges : EMPTY_LOUNGES;
  const visibleLounge = userId != null ? lounge : null;
  const role: LoungeRole = useMemo(() => {
    if (!visibleLounge || userId == null) return null;
    return visibleLounge.hostUserId === userId ? "host" : "listener";
  }, [visibleLounge, userId]);
  const visibleSyncError = visibleLounge && role === "host" ? syncError : null;

  const clockOffsetRef = useRef(0);
  const loungeRef = useRef<LoungeSnapshot | null>(visibleLounge);
  const roleRef = useRef<LoungeRole>(role);
  const audioRef = useRef(audio);
  const endingLoungeIdRef = useRef<string | null>(null);
  const endedLoungeIdsRef = useRef<Set<string>>(new Set());
  const membershipEpochRef = useRef(0);

  useEffect(() => {
    loungeRef.current = visibleLounge;
    roleRef.current = role;
    audioRef.current = audio;
  });

  const clearEndedMembership = useCallback((wasListener: boolean) => {
    writeHostedLoungeId(null);
    setCreatedLoungeId(null);
    setSyncError(null);
    audioRef.current.setPlaybackRate(1);
    if (wasListener && audioRef.current.isPlaying) {
      audioRef.current.togglePlayPause();
    }
  }, []);

  const handleHostSuperseded = useCallback(() => {
    writeHostedLoungeId(null);
    setCreatedLoungeId(null);
    setSyncError(null);
  }, []);

  const isEndedOrEnding = useCallback(
    (loungeId: string) =>
      endingLoungeIdRef.current === loungeId || endedLoungeIdsRef.current.has(loungeId),
    [],
  );

  const updateActiveLounge = useCallback(
    (updated: LoungeSnapshot) => {
      setLounge((current) => {
        if (!current || current.id !== updated.id || isEndedOrEnding(updated.id)) return current;
        if (isStaleLoungeSnapshot(current, updated)) return current;
        return updated;
      });
    },
    [isEndedOrEnding],
  );

  const applySyncedLounge = useCallback(
    (next: LoungeSnapshot | null) => {
      const sanitized = next && isEndedOrEnding(next.id) ? null : next;
      if (loungeRef.current && !sanitized) {
        clearEndedMembership(roleRef.current === "listener");
      }
      setLounge((current) => {
        if (sanitized && current && isStaleLoungeSnapshot(current, sanitized)) return current;
        return sanitized;
      });
    },
    [clearEndedMembership, isEndedOrEnding],
  );

  const retrySync = useCallback(() => {
    setSyncError(null);
    setSyncRetryNonce((current) => current + 1);
  }, []);

  const applyLoungeMonotonic = useCallback((next: LoungeSnapshot) => {
    setLounge((current) => (current && isStaleLoungeSnapshot(current, next) ? current : next));
  }, []);

  const handleLoungeEndedMessage = useCallback(
    (loungeId: string, reason?: string) => {
      if (reason !== "kicked") endedLoungeIdsRef.current.add(loungeId);
      if (loungeRef.current?.id !== loungeId) return;
      membershipEpochRef.current += 1;
      const wasListener = roleRef.current === "listener";
      setLounge(null);
      clearEndedMembership(wasListener);
      if (reason === "kicked") {
        showInfo("You were removed from the Lounge.");
      } else if (wasListener) {
        showInfo("The host ended the Lounge.");
      }
    },
    [clearEndedMembership, showInfo],
  );

  useWebSocketChannel(
    LOUNGE_CHANNEL,
    (message) => {
      const currentClientId = getWebSocketClientId();
      if (currentClientId) setWsClientId(currentClientId);
      if (message.type === "lounge_sync") {
        setLounges(message.lounges);
        applySyncedLounge(message.current);
        return;
      }
      if (message.type === "lounge_list_changed") {
        setLounges(message.lounges);
        return;
      }
      if (message.type === "lounge_state") {
        if (isEndedOrEnding(message.lounge.id)) return;
        applyLoungeMonotonic(message.lounge);
        return;
      }
      if (message.type === "lounge_ended") {
        handleLoungeEndedMessage(message.loungeId, message.reason);
      }
    },
    { enabled: isAuthenticated && userId != null },
  );

  const startLounge = useCallback(async () => {
    if (!isAuthenticated || userId == null) return null;
    const epoch = ++membershipEpochRef.current;
    setBusy(true);
    try {
      const { createLoungeSession } = await loadLoungeActions();
      const created = await createLoungeSession(audioRef.current);
      if (membershipEpochRef.current !== epoch || isEndedOrEnding(created.id)) return null;
      endedLoungeIdsRef.current.delete(created.id);
      setWsClientId(getWebSocketClientId());
      writeHostedLoungeId(created.id);
      setCreatedLoungeId(created.id);
      setSyncError(null);
      applyLoungeMonotonic(created);
      showSuccess("Lounge is live.");
      return created;
    } catch (error) {
      showError(getApiErrorMessage(error, "Couldn't start a Lounge."));
      return null;
    } finally {
      setBusy(false);
    }
  }, [applyLoungeMonotonic, isAuthenticated, isEndedOrEnding, showError, showSuccess, userId]);

  const endLounge = useCallback(async () => {
    const active = loungeRef.current;
    if (!active) return;
    const epoch = ++membershipEpochRef.current;
    endingLoungeIdRef.current = active.id;
    setBusy(true);
    try {
      const { endLoungeSession } = await loadLoungeActions();
      await endLoungeSession(active.id);
      endedLoungeIdsRef.current.add(active.id);
      if (membershipEpochRef.current === epoch && loungeRef.current?.id === active.id) {
        writeHostedLoungeId(null);
        setLounge((current) => (current?.id === active.id ? null : current));
        setCreatedLoungeId(null);
        setSyncError(null);
      }
      showSuccess("Lounge ended.");
    } catch (error) {
      showError(getApiErrorMessage(error, "Couldn't end the Lounge."));
    } finally {
      if (endingLoungeIdRef.current === active.id) endingLoungeIdRef.current = null;
      setBusy(false);
    }
  }, [showError, showSuccess]);

  const joinLounge = useCallback(
    async (loungeId: string) => {
      const epoch = ++membershipEpochRef.current;
      endedLoungeIdsRef.current.delete(loungeId);
      setBusy(true);
      try {
        const { joinLoungeSession } = await loadLoungeActions();
        const { lounge: joined, clockOffsetMs } = await joinLoungeSession(loungeId);
        if (membershipEpochRef.current !== epoch || isEndedOrEnding(joined.id)) return false;
        clockOffsetRef.current = clockOffsetMs;
        applyLoungeMonotonic(joined);
        showSuccess(`Joined ${joined.hostName}'s Lounge.`);
        return true;
      } catch (error) {
        showError(getApiErrorMessage(error, "Couldn't join that Lounge."));
        return false;
      } finally {
        setBusy(false);
      }
    },
    [applyLoungeMonotonic, isEndedOrEnding, showError, showSuccess],
  );

  const leaveLounge = useCallback(async () => {
    const active = loungeRef.current;
    if (!active) return;
    const epoch = ++membershipEpochRef.current;
    setBusy(true);
    try {
      const { leaveLoungeSession } = await loadLoungeActions();
      await leaveLoungeSession(active.id);
      if (membershipEpochRef.current === epoch && loungeRef.current?.id === active.id) {
        setLounge((current) => (current?.id === active.id ? null : current));
        clearEndedMembership(true);
      }
      showInfo("Left the Lounge.");
    } catch (error) {
      showError(getApiErrorMessage(error, "Couldn't leave the Lounge."));
    } finally {
      setBusy(false);
    }
  }, [clearEndedMembership, showError, showInfo]);

  const toggleGuestQueue = useCallback(async () => {
    const active = loungeRef.current;
    if (!active || roleRef.current !== "host") return;
    try {
      const { patchLoungeSettings } = await loadLoungeActions();
      updateActiveLounge(
        await patchLoungeSettings(active.id, { guestQueueEnabled: !active.guestQueueEnabled }),
      );
    } catch (error) {
      showError(getApiErrorMessage(error, "Couldn't update Lounge settings."));
    }
  }, [showError, updateActiveLounge]);

  const regenerateCode = useCallback(async () => {
    const active = loungeRef.current;
    if (!active || roleRef.current !== "host") return;
    try {
      const { patchLoungeSettings } = await loadLoungeActions();
      updateActiveLounge(await patchLoungeSettings(active.id, { regenerateCode: true }));
      showSuccess("Generated a new access code.");
    } catch (error) {
      showError(getApiErrorMessage(error, "Couldn't rotate the access code."));
    }
  }, [showError, showSuccess, updateActiveLounge]);

  const kickParticipant = useCallback(
    async (participantId: string) => {
      const active = loungeRef.current;
      if (!active || roleRef.current !== "host") return;
      try {
        const { kickLoungeParticipant } = await loadLoungeActions();
        updateActiveLounge(await kickLoungeParticipant(active.id, participantId));
      } catch (error) {
        showError(getApiErrorMessage(error, "Couldn't remove that listener."));
      }
    },
    [showError, updateActiveLounge],
  );

  const searchLibrary = useCallback(async (query: string) => {
    const active = loungeRef.current;
    if (!active || !query.trim()) return [];
    const { searchLoungeLibrary } = await loadLoungeActions();
    return searchLoungeLibrary(active.id, query.trim());
  }, []);

  const enqueueTrack = useCallback(
    async (albumId: number, trackId: number) => {
      const active = loungeRef.current;
      if (!active) return false;
      try {
        const { enqueueLoungeTrack } = await loadLoungeActions();
        updateActiveLounge(await enqueueLoungeTrack(active.id, albumId, trackId));
        showSuccess("Added to Lounge queue.");
        return true;
      } catch (error) {
        showError(getApiErrorMessage(error, "Couldn't add that track."));
        return false;
      }
    },
    [showError, showSuccess, updateActiveLounge],
  );

  const addedByEntryId = useMemo(() => {
    if (!visibleLounge) return EMPTY_ADDED_BY;
    const map = new Map<string, LoungeAddedBy>();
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
      syncError: visibleSyncError,
      addedByEntryId,
      retrySync,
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
      regenerateCode,
      retrySync,
      role,
      searchLibrary,
      startLounge,
      toggleGuestQueue,
      visibleLounge,
      visibleLounges,
      visibleSyncError,
    ],
  );

  return (
    <LoungeContext.Provider value={value}>
      {visibleLounge && role ? (
        <Suspense fallback={null}>
          <LoungeActiveSync
            lounge={visibleLounge}
            role={role}
            wsClientId={wsClientId}
            isRestoredHost={createdLoungeId !== visibleLounge.id}
            syncRetryNonce={syncRetryNonce}
            clockOffsetRef={clockOffsetRef}
            onYieldHost={handleHostSuperseded}
            onSyncError={setSyncError}
            onUpdateLounge={updateActiveLounge}
            onClearLounge={() => setLounge(null)}
          />
        </Suspense>
      ) : null}
      {children}
    </LoungeContext.Provider>
  );
}

export function useLounge() {
  const ctx = useContext(LoungeContext);
  if (!ctx) throw new Error("useLounge must be used within LoungeProvider");
  return ctx;
}
