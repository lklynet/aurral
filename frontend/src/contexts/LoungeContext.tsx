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
import { writeHostedLoungeId } from "../utils/hostedLounge.ts";
import { useAuth } from "./AuthContext.tsx";
import {
  AudioQueueActionsContext,
  AudioQueueContext,
  useAudioQueue,
  useAudioQueueActions,
} from "./audioQueueContext.ts";
import type { QueueTrackInput } from "../utils/audioQueue.ts";
import { useToast } from "./ToastContext.tsx";
import { useAfterPaint } from "../hooks/useAfterPaint.ts";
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
  toggleGuestManageQueue: () => Promise<void>;
  removeQueuedTrack: (entryId: string) => Promise<boolean>;
  reorderQueue: (entryIds: string[]) => Promise<boolean>;
  regenerateCode: () => Promise<void>;
  kickParticipant: (participantId: string) => Promise<void>;
  searchLibrary: (query: string, signal?: AbortSignal) => Promise<LoungeGuestSearchResult[]>;
  enqueueTrack: (albumId: number, trackId: number) => Promise<boolean>;
};

const EMPTY_LOUNGES: LoungeSummary[] = [];
const EMPTY_ADDED_BY: ReadonlyMap<string, LoungeAddedBy> = new Map();

function isStaleSnapshot(current: LoungeSnapshot, next: LoungeSnapshot) {
  if (current.id !== next.id) return false;
  if (next.revision !== current.revision) return next.revision < current.revision;
  return next.serverTimeMs < current.serverTimeMs;
}

function extractLibraryTrackRefs(input: QueueTrackInput | QueueTrackInput[]) {
  const list = Array.isArray(input) ? input : [input];
  const refs: { albumId: number; trackId: number }[] = [];
  for (const entry of list) {
    const albumId = Number(entry.libraryAlbumId);
    const trackId = Number(entry.libraryTrackId);
    if (
      Number.isSafeInteger(albumId) &&
      albumId > 0 &&
      Number.isSafeInteger(trackId) &&
      trackId > 0
    ) {
      refs.push({ albumId, trackId });
    }
  }
  return { requested: list.length, refs };
}

function LoungeListenerQueueOverride({
  active,
  enqueue,
  children,
}: {
  active: boolean;
  enqueue: (input: QueueTrackInput | QueueTrackInput[]) => false;
  children: ReactNode;
}) {
  const audio = useAudioQueue();
  const audioActions = useAudioQueueActions();
  const listenerAudio = useMemo(
    () => (active ? { ...audio, queueNext: enqueue, addToQueue: enqueue } : audio),
    [active, audio, enqueue],
  );
  const listenerAudioActions = useMemo(
    () => (active ? { ...audioActions, queueNext: enqueue, addToQueue: enqueue } : audioActions),
    [active, audioActions, enqueue],
  );
  if (!active) return children;
  return (
    <AudioQueueContext.Provider value={listenerAudio}>
      <AudioQueueActionsContext.Provider value={listenerAudioActions}>
        {children}
      </AudioQueueActionsContext.Provider>
    </AudioQueueContext.Provider>
  );
}

const LoungeContext = createContext<LoungeContextValue | null>(null);

function resolveLoungeRole(
  visibleLounge: LoungeSnapshot | null,
  userId: number | null,
): LoungeRole {
  if (!visibleLounge || userId == null) return null;
  return visibleLounge.hostUserId === userId ? "host" : "listener";
}

export function LoungeProvider({ children }: { children: ReactNode }) {
  const { user, isAuthenticated } = useAuth();
  const afterPaint = useAfterPaint();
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
  const role = resolveLoungeRole(visibleLounge, userId);

  const clockOffsetRef = useRef(0);
  const loungeRef = useRef<LoungeSnapshot | null>(visibleLounge);
  const roleRef = useRef<LoungeRole>(role);
  const audioRef = useRef(audio);
  const endedIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    loungeRef.current = visibleLounge;
    roleRef.current = role;
    audioRef.current = audio;
  });

  const resetHostState = useCallback(() => {
    writeHostedLoungeId(null);
    setCreatedLoungeId(null);
    setSyncError(null);
  }, []);

  const clearMembership = useCallback(
    (wasListener: boolean) => {
      resetHostState();
      audioRef.current.setPlaybackRate(1);
      if (wasListener && audioRef.current.isPlaying) audioRef.current.togglePlayPause();
    },
    [resetHostState],
  );

  const applySnapshot = useCallback((next: LoungeSnapshot, requireSameActive = false) => {
    if (endedIdsRef.current.has(next.id)) return;
    setLounge((current) => {
      if (requireSameActive && (!current || current.id !== next.id)) return current;
      return current && isStaleSnapshot(current, next) ? current : next;
    });
  }, []);

  const updateActiveLounge = useCallback(
    (next: LoungeSnapshot) => applySnapshot(next, true),
    [applySnapshot],
  );

  const retrySync = useCallback(() => {
    setSyncError(null);
    setSyncRetryNonce((n) => n + 1);
  }, []);

  const handleEndedMessage = useCallback(
    (loungeId: string, reason?: string) => {
      if (reason !== "kicked") endedIdsRef.current.add(loungeId);
      if (loungeRef.current?.id !== loungeId) return;
      const wasListener = roleRef.current === "listener";
      setLounge(null);
      clearMembership(wasListener);
      if (reason === "kicked") showInfo("You were removed from the Lounge.");
      else if (wasListener) showInfo("The host ended the Lounge.");
    },
    [clearMembership, showInfo],
  );

  useWebSocketChannel(
    LOUNGE_CHANNEL,
    (message) => {
      const currentClientId = getWebSocketClientId();
      if (currentClientId) setWsClientId(currentClientId);
      if (message.type === "lounge_list_changed") {
        setLounges(message.lounges);
        return;
      }
      if (message.type === "lounge_sync") {
        setLounges(message.lounges);
        const next =
          message.current && !endedIdsRef.current.has(message.current.id) ? message.current : null;
        if (next) applySnapshot(next);
        else {
          if (loungeRef.current) clearMembership(roleRef.current === "listener");
          setLounge(null);
        }
        return;
      }
      if (message.type === "lounge_state") applySnapshot(message.lounge);
      else if (message.type === "lounge_ended")
        handleEndedMessage(message.loungeId, message.reason);
    },
    { enabled: afterPaint && isAuthenticated && userId != null },
  );

  const startLounge = useCallback(async () => {
    if (!isAuthenticated || userId == null) return null;
    setBusy(true);
    try {
      const { createLoungeSession } = await loadLoungeActions();
      const created = await createLoungeSession(audioRef.current);
      endedIdsRef.current.delete(created.id);
      setWsClientId(getWebSocketClientId());
      writeHostedLoungeId(created.id);
      setCreatedLoungeId(created.id);
      setSyncError(null);
      applySnapshot(created);
      showSuccess("Lounge is live.");
      return created;
    } catch (error) {
      showError(getApiErrorMessage(error, "Couldn't start a Lounge."));
      return null;
    } finally {
      setBusy(false);
    }
  }, [applySnapshot, isAuthenticated, showError, showSuccess, userId]);

  const endLounge = useCallback(async () => {
    const active = loungeRef.current;
    if (!active) return;
    endedIdsRef.current.add(active.id);
    setBusy(true);
    try {
      const { endLoungeSession } = await loadLoungeActions();
      await endLoungeSession(active.id);
      setLounge((current) => (current?.id === active.id ? null : current));
      if (loungeRef.current?.id === active.id) resetHostState();
      showSuccess("Lounge ended.");
    } catch (error) {
      endedIdsRef.current.delete(active.id);
      showError(getApiErrorMessage(error, "Couldn't end the Lounge."));
    } finally {
      setBusy(false);
    }
  }, [resetHostState, showError, showSuccess]);

  const joinLounge = useCallback(
    async (loungeId: string) => {
      endedIdsRef.current.delete(loungeId);
      setBusy(true);
      try {
        const { joinLoungeSession } = await loadLoungeActions();
        const { lounge: joined, clockOffsetMs } = await joinLoungeSession(loungeId);
        clockOffsetRef.current = clockOffsetMs;
        applySnapshot(joined);
        showSuccess(`Joined ${joined.hostName}'s Lounge.`);
        return true;
      } catch (error) {
        showError(getApiErrorMessage(error, "Couldn't join that Lounge."));
        return false;
      } finally {
        setBusy(false);
      }
    },
    [applySnapshot, showError, showSuccess],
  );

  const leaveLounge = useCallback(async () => {
    const active = loungeRef.current;
    if (!active) return;
    setBusy(true);
    try {
      const { leaveLoungeSession } = await loadLoungeActions();
      await leaveLoungeSession(active.id);
      setLounge((current) => (current?.id === active.id ? null : current));
      if (loungeRef.current?.id === active.id) clearMembership(true);
      showInfo("Left the Lounge.");
    } catch (error) {
      showError(getApiErrorMessage(error, "Couldn't leave the Lounge."));
    } finally {
      setBusy(false);
    }
  }, [clearMembership, showError, showInfo]);

  const mutateActive = useCallback(
    async (
      run: (
        actions: Awaited<ReturnType<typeof loadLoungeActions>>,
        active: LoungeSnapshot,
      ) => Promise<LoungeSnapshot>,
      fallbackError: string,
      opts?: { hostOnly?: boolean; success?: string },
    ) => {
      const active = loungeRef.current;
      if (!active || (opts?.hostOnly && roleRef.current !== "host")) return false;
      try {
        updateActiveLounge(await run(await loadLoungeActions(), active));
        if (opts?.success) showSuccess(opts.success);
        return true;
      } catch (error) {
        showError(getApiErrorMessage(error, fallbackError));
        return false;
      }
    },
    [showError, showSuccess, updateActiveLounge],
  );

  const toggleGuestQueue = useCallback(async () => {
    await mutateActive(
      (actions, active) =>
        actions.patchLoungeSettings(active.id, { guestQueueEnabled: !active.guestQueueEnabled }),
      "Couldn't update Lounge settings.",
      { hostOnly: true },
    );
  }, [mutateActive]);

  const toggleGuestManageQueue = useCallback(async () => {
    await mutateActive(
      (actions, active) =>
        actions.patchLoungeSettings(active.id, {
          guestManageQueueEnabled: !active.guestManageQueueEnabled,
        }),
      "Couldn't update Lounge settings.",
      { hostOnly: true },
    );
  }, [mutateActive]);

  const removeQueuedTrack = useCallback(
    (entryId: string) =>
      mutateActive(
        (actions, active) => actions.removeLoungeQueueTrack(active.id, entryId),
        "Couldn't remove that track.",
      ),
    [mutateActive],
  );

  const reorderQueue = useCallback(
    (entryIds: string[]) =>
      mutateActive(
        (actions, active) => actions.reorderLoungeQueue(active.id, entryIds),
        "Couldn't reorder the queue.",
      ),
    [mutateActive],
  );

  const regenerateCode = useCallback(async () => {
    await mutateActive(
      (actions, active) => actions.patchLoungeSettings(active.id, { regenerateCode: true }),
      "Couldn't rotate the access code.",
      { hostOnly: true, success: "Generated a new access code." },
    );
  }, [mutateActive]);

  const kickParticipant = useCallback(
    async (participantId: string) => {
      await mutateActive(
        (actions, active) => actions.kickLoungeParticipant(active.id, participantId),
        "Couldn't remove that listener.",
        { hostOnly: true },
      );
    },
    [mutateActive],
  );

  const searchLibrary = useCallback(async (query: string, signal?: AbortSignal) => {
    const active = loungeRef.current;
    if (!active || !query.trim()) return [];
    const { searchLoungeLibrary } = await loadLoungeActions();
    return searchLoungeLibrary(active.id, query.trim(), signal);
  }, []);

  const enqueueTrack = useCallback(
    (albumId: number, trackId: number) =>
      mutateActive(
        (actions, active) => actions.enqueueLoungeTrack(active.id, albumId, trackId),
        "Couldn't add that track.",
        { success: "Added to Lounge." },
      ),
    [mutateActive],
  );

  const enqueueQueueInputs = useCallback(
    (input: QueueTrackInput | QueueTrackInput[]): false => {
      const active = loungeRef.current;
      if (!active) return false;
      if (!active.guestQueueEnabled) {
        showError("The host locked the queue.");
        return false;
      }
      const { requested, refs } = extractLibraryTrackRefs(input);
      if (!refs.length) {
        showError("Only tracks in this Library can be added to the Lounge.");
        return false;
      }
      const batch = refs.slice(0, 10);
      const [first] = batch;
      void (async () => {
        try {
          const actions = await loadLoungeActions();
          if (first && batch.length === 1 && requested === 1) {
            const next = await actions.enqueueLoungeTrack(active.id, first.albumId, first.trackId);
            updateActiveLounge(next);
            showSuccess("Added to Lounge.");
            return;
          }
          const result = await actions.enqueueLoungeTracks(active.id, batch);
          updateActiveLounge(result.lounge);
          const addedCount = result.added.length;
          if (addedCount < requested) {
            showSuccess(`Added ${addedCount} of ${requested} to Lounge.`);
          } else {
            showSuccess(
              addedCount === 1 ? "Added to Lounge." : `Added ${addedCount} tracks to Lounge.`,
            );
          }
        } catch (error) {
          showError(getApiErrorMessage(error, "Couldn't add to the Lounge."));
        }
      })();
      return false;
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
    for (const track of visibleLounge.queue) map.set(track.entryId, track.addedBy);
    return map;
  }, [visibleLounge]);

  const value = useMemo<LoungeContextValue>(
    () => ({
      lounges: visibleLounges,
      lounge: visibleLounge,
      role,
      busy,
      syncError: visibleLounge && role === "host" ? syncError : null,
      addedByEntryId,
      retrySync,
      startLounge,
      endLounge,
      joinLounge,
      leaveLounge,
      toggleGuestQueue,
      toggleGuestManageQueue,
      removeQueuedTrack,
      reorderQueue,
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
      removeQueuedTrack,
      reorderQueue,
      retrySync,
      role,
      searchLibrary,
      startLounge,
      syncError,
      toggleGuestManageQueue,
      toggleGuestQueue,
      visibleLounge,
      visibleLounges,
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
            onYieldHost={resetHostState}
            onSyncError={setSyncError}
            onUpdateLounge={updateActiveLounge}
            onClearLounge={() => setLounge(null)}
          />
        </Suspense>
      ) : null}
      <LoungeListenerQueueOverride active={role === "listener"} enqueue={enqueueQueueInputs}>
        {children}
      </LoungeListenerQueueOverride>
    </LoungeContext.Provider>
  );
}

export function useLounge() {
  const ctx = useContext(LoungeContext);
  if (!ctx) throw new Error("useLounge must be used within LoungeProvider");
  return ctx;
}
