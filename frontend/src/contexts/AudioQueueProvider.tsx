import { GUEST } from "../utils/server.ts";
import { useGuestArtwork } from "../utils/guestArtwork.ts";
import { playlistTasteKey } from "../../../lib/tasteProfile.ts";
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { getBrowserStorage, getMediaSession } from "../utils/browserCapabilities.ts";
import {
  AUTOPLAY_SOURCE,
  getUpcomingTracks,
  isAutoplayEntry,
  radioSeedFor,
  initialQueueState,
  normalizeQueueTrack,
  normalizeStreamQueueTrack,
  playbackSubtitle,
  queueReducer,
  shouldRestartTrack,
  repeatsTrack,
  trackEnded,
  withOrigin,
  withoutSmartShuffle,
  spreadThrough,
  skipsQuietly,
  MISSING_FULL_SONGS,
} from "../utils/audioQueue";
import type {
  ArtworkTarget,
  LibraryQueueSpec,
  QueueAction,
  QueueEntry,
  QueueSource,
  QueueState,
  QueueTrack,
  QueueTrackInput,
  RadioSeed,
} from "../utils/audioQueue";
import {
  AudioActiveContext,
  AudioConnectContext,
  AudioOutputContext,
  AudioQueueActionsContext,
  AudioQueueContext,
  AudioVolumeContext,
} from "./audioQueueContext";
import { executeConnectCommand } from "./connectCommandRouter.ts";
import { useRoutedAudioValues } from "./connectRouting.ts";
import { useAudioOutputController } from "./useAudioOutputController";
import { usePlaybackConnect } from "./usePlaybackConnect.ts";
import { useAuth } from "./AuthContext";
import { useToast } from "./ToastContext";
import { apiPathOf, getRequestToken } from "../utils/api/core";
import {
  QUEUE_STORAGE_KEY,
  deviceName,
  parseStoredQueue,
  remoteQueueFor,
  remoteQueueStep,
  serializeQueue,
  stableQueueRef,
} from "../utils/queueStorage";
import { parseResponse } from "hono/client";
import { playQueueClient } from "../utils/api/clients/playQueue.ts";
import { useWebSocketChannel } from "../hooks/useWebSocket";
import { playEventsClient } from "../utils/api/clients/playEvents.ts";
import { libraryRadioClient } from "../utils/api/clients/libraryRadio.ts";
import { libraryTracksClient } from "../utils/api/clients/libraryTracks.ts";
import {
  fullPreviewUrl,
  isFullSong,
  preparePreview,
  previewClips,
} from "../utils/previewPlayback.ts";
import { readHostedLoungeId } from "../utils/hostedLounge.ts";
import { UUID_REGEX } from "../../../lib/uuid.ts";
import { useAfterPaint } from "../hooks/useAfterPaint.ts";
import { createAudioEngine, flacFallback } from "../utils/audioEngine";
import {
  MEDIA_SESSION_SEEK_SECONDS,
  createSystemMediaControlGuard,
  mediaKeyAction,
  mediaSessionArtwork,
  mediaSessionPosition,
} from "../utils/mediaSession";
import { desktop } from "../utils/desktop.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import { getAppRoutePath } from "../utils/basePath.ts";
import { serverScoped } from "../utils/server.ts";
import {
  buildTransferPayload,
  createLocalDeviceIdentity,
  deserializeTransferPayload,
} from "../utils/connectDevice.ts";
import type { ConnectCommand, ConnectTransferPayload } from "../../../lib/playerConnect.ts";
import type { AudioPlayAttemptResult } from "../utils/audioEngine.ts";

const SHARED_VOLUME_KEY = "aurral.preview.volume";
const SHARED_MUTED_KEY = "aurral.preview.muted";
const DEFAULT_VOLUME = 0.7;
const PRELOAD_LEAD_SECONDS = 20;
const PREVIEW_BUFFER_AFTER_SECONDS = 5;
const POSITION_SAVE_MS = 5000;
const REMOTE_SAVE_MS = 30000;
const AUTOPLAY_KEY = "aurral.player.autoplay";
const LEVELING_KEY = "aurral.player.leveling";
const RADIO_REFILL_AT = 2;
const AUTOPLAY_SEED_TRACKS = 5;
const RADIO_EXCLUDE_LIMIT = 500;
const LIBRARY_QUEUE_BATCH_SIZE = 50;
const LIBRARY_EXCLUDE_LIMIT = 2000;
const PASSIVE_ACTIONS = new Set([
  "SET_ALBUM_ARTWORK",
  "UPDATE_ARTWORK",
  "PROMOTE_PREVIEW",
  "SET_ERROR",
  "RESTORE_QUEUE",
]);
const NON_STRUCTURAL_QUEUE_ACTIONS = new Set([
  "SET_ALBUM_ARTWORK",
  "UPDATE_ARTWORK",
  "PROMOTE_PREVIEW",
  "SET_ERROR",
  "CLEAR_ERROR",
]);

type StoredAudio = { volume: number; muted: boolean };
type LoadTrackOptions = { flac?: boolean; autoplay?: boolean };

function normalizeVolume(value: string | number) {
  const parsed = Number.parseFloat(String(value));
  if (!Number.isFinite(parsed)) return DEFAULT_VOLUME;
  return Math.max(0, Math.min(1, parsed));
}

function readStoredAudio() {
  const storage = getBrowserStorage("local");
  const storedVolume = storage?.getItem(SHARED_VOLUME_KEY);
  const storedMuted = storage?.getItem(SHARED_MUTED_KEY);
  const volume = storedVolume == null ? DEFAULT_VOLUME : normalizeVolume(storedVolume);
  if (volume <= 0) return { volume: DEFAULT_VOLUME, muted: storedMuted !== "false" };
  return { volume, muted: storedMuted === "true" };
}

function writeStoredAudio(audio: StoredAudio) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SHARED_VOLUME_KEY, String(audio.volume));
    window.localStorage.setItem(SHARED_MUTED_KEY, String(audio.muted));
  } catch {}
}

function useRendererVolume() {
  const [audio, setAudio] = useState(readStoredAudio);
  const audioRef = useRef(audio);

  useEffect(() => {
    audioRef.current = audio;
  }, [audio]);

  const update = useCallback((change: Partial<StoredAudio>, persist: boolean) => {
    const next = { ...audioRef.current, ...change };
    audioRef.current = next;
    setAudio((previous) =>
      previous.volume === next.volume && previous.muted === next.muted ? previous : next,
    );
    if (persist) writeStoredAudio(next);
  }, []);

  const setVolume = useCallback(
    (nextVolume: string | number) => {
      const volume = normalizeVolume(nextVolume);
      update(volume > 0 ? { volume, muted: false } : { muted: true }, true);
    },
    [update],
  );

  const setVolumeRemote = useCallback(
    (nextVolume: string | number) => {
      const volume = normalizeVolume(nextVolume);
      update(volume > 0 ? { volume, muted: false } : { muted: true }, false);
    },
    [update],
  );

  const setMuted = useCallback(
    (muted: boolean) => update({ muted: Boolean(muted) }, true),
    [update],
  );
  const setMutedRemote = useCallback(
    (muted: boolean) => update({ muted: Boolean(muted) }, false),
    [update],
  );
  const toggleMute = useCallback(() => update({ muted: !audioRef.current.muted }, true), [update]);
  const toggleMuteRemote = useCallback(
    () => update({ muted: !audioRef.current.muted }, false),
    [update],
  );

  return {
    ...audio,
    setVolume,
    setVolumeRemote,
    setMuted,
    setMutedRemote,
    toggleMute,
    toggleMuteRemote,
  };
}

function readFlag(key: string) {
  try {
    return window.localStorage.getItem(key) !== "false";
  } catch {
    return true;
  }
}

function writeFlag(key: string, enabled: boolean) {
  try {
    window.localStorage.setItem(key, String(enabled));
  } catch {}
}

const fetchRemoteQueue = () =>
  parseResponse(playQueueClient.$get()).then(
    ({ queue }) => queue,
    () => undefined,
  );

type RemoteQueue = NonNullable<Awaited<ReturnType<typeof fetchRemoteQueue>>>;

async function fetchRadio(
  seed: RadioSeed,
  { queue = [], newSongs, failed }: { queue?: QueueEntry[]; newSongs: boolean; failed: string[] },
) {
  const exclude = queue
    .flatMap((entry) => (entry.libraryTrackId == null ? [] : [String(entry.libraryTrackId)]))
    .slice(-RADIO_EXCLUDE_LIMIT);
  const heard = queue
    .flatMap(({ isPreview, trackMbid }) =>
      isPreview && trackMbid && UUID_REGEX.test(trackMbid) ? [trackMbid] : [],
    )
    .concat(failed)
    .slice(-RADIO_EXCLUDE_LIMIT);
  const station = await parseResponse(
    libraryRadioClient.radio.$post({
      json: { ...seed, exclude, ...(newSongs && { newSongs, heard }) },
    }),
  );
  return spreadThrough(
    station.tracks.map(normalizeStreamQueueTrack),
    newSongs
      ? station.newSongs.map((song) => normalizeStreamQueueTrack({ ...song, isPreview: true }))
      : [],
  );
}

async function fetchLibraryQueue(
  spec: LibraryQueueSpec,
  { shuffle, offset, queue = [] }: { shuffle: boolean; offset?: number; queue?: QueueEntry[] },
) {
  const exclude = shuffle
    ? queue
        .flatMap((entry) => (entry.libraryTrackId == null ? [] : [String(entry.libraryTrackId)]))
        .slice(-LIBRARY_EXCLUDE_LIMIT)
    : undefined;
  const { tracks, hasMore } = await parseResponse(
    libraryTracksClient.tracks.queue.$post({
      json: {
        kind: spec.kind,
        source: spec.source,
        query: spec.query,
        genre: spec.genre,
        status: spec.status,
        artistId: spec.artistId,
        favorite: spec.favorite,
        sort: spec.sort,
        direction: shuffle ? undefined : spec.direction,
        shuffle,
        offset: shuffle ? undefined : (offset ?? spec.nextOffset ?? 0),
        limit: LIBRARY_QUEUE_BATCH_SIZE,
        exclude,
      },
    }),
  );
  return { tracks: tracks.map(normalizeStreamQueueTrack), hasMore };
}

const playEventFields = (track: QueueEntry) => ({
  trackId: track.id,
  title: track.title,
  artist: track.artist,
  album: track.album,
  albumId: track.libraryAlbumId,
  artistMbid: track.artistMbid,
  albumMbid: track.albumMbid,
  trackMbid: track.trackMbid,
  durationMs: track.durationMs,
});

function buildDesktopNowPlaying(
  track: QueueEntry | null,
  snapshot: { duration: number; isPlaying: boolean; isStarting: boolean },
  position: number,
) {
  if (!track) return null;
  const durationMs =
    snapshot.duration > 0 ? Math.round(snapshot.duration * 1000) : (track.durationMs ?? 0);
  return {
    title: track.title || "",
    artist: playbackSubtitle(track, track.artist),
    playing: snapshot.isPlaying || snapshot.isStarting,
    positionMs: Math.round(position * 1000),
    ...(track.album && { album: track.album }),
    ...(track.artwork && { artwork: track.artwork }),
    ...(durationMs > 0 && { durationMs }),
  };
}

function sendNowPlaying(track: QueueEntry) {
  if (!track.recordHistory || track.isPreview) return;
  playEventsClient["now-playing"]
    .$post({ json: { ...playEventFields(track), streamPath: apiPathOf(track.src ?? "") } })
    .catch(() => {});
}

function recordPlay(track: QueueEntry, source: QueueSource | null) {
  if (!track.recordHistory) return;
  parseResponse(
    playEventsClient.$post({
      json: {
        ...playEventFields(track),
        playedAt: Date.now(),
        source: "native-player",
        playlistKey: playlistTasteKey(source),
      },
    }),
  ).catch(() => {});
}

function resolveDirectLibraryTracks(
  spec: LibraryQueueSpec,
  options: {
    first?: QueueTrackInput | null;
    initialTracks?: QueueTrackInput[];
    startTrackId?: string | number | null;
  },
  shouldShuffle: boolean,
): { tracks: QueueTrackInput[]; startTrackId?: string | number | null } | null {
  if (options.first) return { tracks: [options.first] };
  if (options.initialTracks?.length && (!shouldShuffle || !spec.partial)) {
    return { tracks: options.initialTracks, startTrackId: options.startTrackId ?? null };
  }
  return null;
}

function trackAt(state: QueueState, playbackIndex: number) {
  const queueIndex = state.playbackOrder[playbackIndex];
  return queueIndex == null ? null : (state.queue[queueIndex] ?? null);
}

function trackSignature(state: QueueState, track: QueueEntry) {
  return `${state.queueRevision}:${track.entryId}:${track.src}`;
}

const undecodable = (error: MediaError | null) =>
  error != null &&
  (error.code === error.MEDIA_ERR_DECODE || error.code === error.MEDIA_ERR_SRC_NOT_SUPPORTED);

const isMissing = (src: string) =>
  fetch(src, { method: "HEAD", credentials: "same-origin", redirect: "manual" })
    .then((response) => response.status === 404)
    .catch(() => false);

function readStoredQueue(owner: string | null) {
  try {
    return parseStoredQueue(window.localStorage.getItem(QUEUE_STORAGE_KEY), {
      owner,
      token: getRequestToken(),
    });
  } catch {
    return null;
  }
}

function resumePosition(restored: QueueState, track: QueueEntry | null, position: number) {
  return track && track.entryId === trackAt(restored, restored.currentIndex)?.entryId
    ? position
    : 0;
}

type SavedQueue = NonNullable<ReturnType<typeof readStoredQueue>>;
type PendingResolve = { owner: string; saved: SavedQueue; retry: boolean };

const RESOLVED_TRACK_FIELDS = [
  "src",
  "title",
  "artist",
  "album",
  "artwork",
  "durationMs",
  "libraryTrackId",
  "libraryAlbumId",
  "libraryArtistId",
  "streamFormat",
] as const;

function buildInitialRestore(owner: string | null) {
  const empty = {
    owner: null as string | null,
    pending: null as PendingResolve | null,
    restored: initialQueueState,
    resumeAt: null as { entryId: string; position: number } | null,
    seen: 0,
  };
  if (!owner) return empty;
  const saved = readStoredQueue(owner);
  if (!saved) return empty;
  const restored = queueReducer(initialQueueState, { type: "RESTORE_QUEUE", ...saved });
  const track = trackAt(restored, restored.currentIndex);
  const position = resumePosition(restored, track, saved.position);
  return {
    owner,
    pending: { owner, saved, retry: false },
    restored,
    resumeAt: track ? { entryId: track.entryId, position } : null,
    seen: saved.seen,
  };
}

function hasResolvedTrackChanges(before: QueueEntry | undefined, after: QueueEntry | undefined) {
  if (!before || !after) return true;
  return RESOLVED_TRACK_FIELDS.some((field) => before[field] !== after[field]);
}

function hasResolvedQueueChanges(current: QueueState, next: QueueState) {
  if (current.queue.length !== next.queue.length || current.currentIndex !== next.currentIndex) {
    return true;
  }
  return current.queue.some((before, index) => hasResolvedTrackChanges(before, next.queue[index]));
}

async function resolveSavedQueue(
  saved: NonNullable<ReturnType<typeof readStoredQueue>>,
  signal: AbortSignal,
): Promise<QueueAction | null> {
  if (signal.aborted) return null;
  const refs = saved.queue.map(stableQueueRef);
  if (!refs.some(Boolean)) return null;
  try {
    const { tracks } = await parseResponse(
      playQueueClient.resolve.$post(
        { json: { refs } },
        { init: { signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) } },
      ),
    );
    if (tracks.length !== refs.length) return null;
    return {
      type: "RESOLVE_QUEUE",
      tracks: tracks.map((track, index) => {
        if (!refs[index]) return undefined;
        return track ? normalizeStreamQueueTrack(track) : null;
      }),
    };
  } catch {
    return null;
  }
}

function writeStoredQueue(value: string | null) {
  try {
    if (value) window.localStorage.setItem(QUEUE_STORAGE_KEY, value);
    else window.localStorage.removeItem(QUEUE_STORAGE_KEY);
  } catch {
    try {
      window.localStorage.removeItem(QUEUE_STORAGE_KEY);
    } catch {}
  }
}

function buildBaseLibraryQueueSpec(
  spec: LibraryQueueSpec,
  shouldShuffle: boolean,
): LibraryQueueSpec {
  if (!shouldShuffle) return spec;
  const { direction: _direction, nextOffset: _offset, ...filters } = spec;
  return { ...filters, hasMore: spec.partial || spec.hasMore };
}

function resolveRefillableLibrarySpec(state: QueueState, exhausted: boolean) {
  if (exhausted || repeatsTrack(state.repeatMode)) return null;
  const librarySource = state.source?.libraryQueue ? state.source : null;
  const librarySpec = librarySource?.libraryQueue;
  if (!librarySource || !librarySpec || librarySpec.hasMore !== true) return null;
  const remainingAfterCurrent = state.playbackOrder.length - 1 - state.currentIndex;
  if (remainingAfterCurrent > RADIO_REFILL_AT) return null;
  if (!state.isShuffleEnabled && librarySpec.nextOffset == null) return null;
  return { librarySource, librarySpec };
}

function buildRefilledLibrarySource(
  librarySource: QueueSource,
  librarySpec: LibraryQueueSpec,
  shuffle: boolean,
  offset: number,
  addedCount: number,
  hasMore: boolean,
): QueueSource {
  return {
    ...librarySource,
    libraryQueue: shuffle
      ? {
          source: librarySpec.source,
          query: librarySpec.query,
          genre: librarySpec.genre,
          status: librarySpec.status,
          artistId: librarySpec.artistId,
          favorite: librarySpec.favorite,
          sort: librarySpec.sort,
          partial: true,
          hasMore,
        }
      : { ...librarySpec, nextOffset: offset + addedCount, hasMore },
  };
}

function recentNonPreviewTracks(state: QueueState) {
  return state.playbackOrder
    .slice(Math.max(0, state.currentIndex - AUTOPLAY_SEED_TRACKS + 1), state.currentIndex + 1)
    .flatMap((queueIndex) => state.queue[queueIndex] ?? [])
    .filter((entry) => !entry.isPreview)
    .reverse();
}

function resolveActiveRadioStation(state: QueueState, currentTrack: QueueEntry) {
  const station = currentTrack.queueSource === undefined ? state.source : currentTrack.queueSource;
  return station?.type === "radio" && station.seed ? station : null;
}

function resolveRadioRefillSource(
  state: QueueState,
  currentTrack: QueueEntry,
  upcoming: { track: QueueEntry }[],
  autoplayEnabled: boolean,
) {
  if (state.repeatMode !== "off" || upcoming.length > RADIO_REFILL_AT) return null;
  const radio = resolveActiveRadioStation(state, currentTrack);
  if (!radio && !(autoplayEnabled && upcoming.every(({ track }) => isAutoplayEntry(track)))) {
    return null;
  }
  return {
    radio,
    seed: radio?.seed ?? radioSeedFor(recentNonPreviewTracks(state)),
    queueSource: radio ?? AUTOPLAY_SOURCE,
  };
}

function mediaSessionPlaybackState(isActive: boolean, isPlayingOrStarting: boolean) {
  if (!isActive) return "none" as const;
  return isPlayingOrStarting ? ("playing" as const) : ("paused" as const);
}

function ownerKeyForUser(user: ReturnType<typeof useAuth>["user"]) {
  if (!user || GUEST) return null;
  return String(user.id ?? user.username ?? "local");
}

function buildUpdatedLibraryQueueSource(
  source: QueueSource,
  baseSpec: LibraryQueueSpec,
  shouldShuffle: boolean,
  trackCount: number,
  hasMore: boolean,
): QueueSource {
  return {
    ...source,
    libraryQueue: shouldShuffle
      ? { ...baseSpec, hasMore, partial: hasMore || baseSpec.partial }
      : { ...baseSpec, nextOffset: (baseSpec.nextOffset ?? 0) + trackCount, hasMore },
  };
}

function deriveLocalTrackMeta(
  state: QueueState,
  playback: { isPlaying: boolean; isStarting: boolean },
) {
  const currentTrack = trackAt(state, state.currentIndex);
  const isActive = Boolean(currentTrack);
  const isPlayingOrStarting = playback.isPlaying || playback.isStarting;
  const missingArtworkMbid = currentTrack && !currentTrack.artwork ? currentTrack.albumMbid : null;
  const activeSource =
    currentTrack?.queueSource !== undefined ? currentTrack.queueSource : state.source;
  return {
    currentTrack,
    isActive,
    isPlayingOrStarting,
    missingArtworkMbid,
    currentArtist: currentTrack?.artist || "",
    currentAlbum: currentTrack?.album || "",
    activeSource,
  };
}

function resolveOutputLabel(output: ReturnType<typeof useAudioOutputController>) {
  return output.airplayWireless ? "AirPlay" : output.selectedLabel;
}

function shouldShowPlayerBar(
  isActive: boolean,
  queueElsewhere: unknown,
  otherDevicesCount: number,
) {
  return isActive || Boolean(queueElsewhere) || otherDevicesCount > 0;
}

export function AudioQueueProvider({ children }: { children: ReactNode }) {
  const [engine] = useState(createAudioEngine);
  const [systemMediaGuard] = useState(createSystemMediaControlGuard);
  const playback = useSyncExternalStore(engine.subscribe, engine.getSnapshot, engine.getSnapshot);
  const { user, hasFeature } = useAuth();
  const afterPaint = useAfterPaint();
  const fullPreviews = hasFeature("fullPreviews");
  const { showInfo, showError } = useToast();
  const outputValue = useAudioOutputController(engine, showError);
  const owner = ownerKeyForUser(user);
  const [initialRestore] = useState(() => buildInitialRestore(owner));
  const ownsQueueRef = useRef(false);
  const restoredOwnerRef = useRef<string | null>(initialRestore.owner);
  const pendingResolveRef = useRef<PendingResolve | null>(initialRestore.pending);
  const [hydratedOwner, setHydratedOwner] = useState<string | null>(null);
  const resumeAtRef = useRef<{ entryId: string; position: number } | null>(initialRestore.resumeAt);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const [identity] = useState(createLocalDeviceIdentity);
  const device = identity.writerId;
  const remoteSentRef = useRef<{ key: string; positionMs: number; at: number } | null>(null);
  const remoteSeenRef = useRef(initialRestore.seen);
  const userActionsRef = useRef(0);
  const [remoteOffer, setRemoteOffer] = useState<RemoteQueue | null>(null);
  const remoteOfferRef = useRef(remoteOffer);
  const pullsRef = useRef(0);
  const isControllingRemoteRef = useRef(false);
  const liveWriterIdsRef = useRef(new Set<string>());

  const {
    volume,
    muted,
    setVolume,
    setVolumeRemote,
    setMuted,
    setMutedRemote,
    toggleMute,
    toggleMuteRemote,
  } = useRendererVolume();
  const [autoplayEnabled, setAutoplayState] = useState(() => readFlag(AUTOPLAY_KEY));
  const [levelingEnabled, setLevelingState] = useState(() => readFlag(LEVELING_KEY));
  const autoplayRef = useRef(autoplayEnabled);
  const refillRef = useRef<{ entryId: string; queue: QueueEntry[] } | null>(null);
  const radioRequestRef = useRef(0);
  const failedSongsRef = useRef({ ids: [] as string[], inARow: 0 });
  const libraryRequestRef = useRef(0);
  const libraryExhaustedRef = useRef(false);

  const pendingUndosRef = useRef(new Map<string, { expectedRevision: number; run: () => void }>());
  const undoSeqRef = useRef(0);

  const [state, applyAction] = useReducer(queueReducer, initialRestore.restored);
  const dispatch = useCallback((action: QueueAction) => {
    if (!PASSIVE_ACTIONS.has(action.type)) {
      ownsQueueRef.current = true;
      userActionsRef.current += 1;
    }
    if (!NON_STRUCTURAL_QUEUE_ACTIONS.has(action.type)) {
      pendingUndosRef.current.clear();
    }
    if (
      action.type === "PLAY_QUEUE" ||
      action.type === "SET_SHUFFLE" ||
      action.type === "CLEAR_QUEUE"
    ) {
      libraryExhaustedRef.current = false;
    }
    applyAction(action);
  }, []);
  const stateRef = useRef(state);

  const loadedSignatureRef = useRef<string | null>(null);

  const loadTrackRef = useRef<
    (s: QueueState, playbackIndex: number, options?: LoadTrackOptions) => void
  >(() => {});

  // Every new song failing means YouTube is the problem, so the station stays in the Library.
  const noteFullSong = useCallback(
    (track: QueueEntry, playable: boolean) => {
      if (!isFullSong(track)) return;
      const { ids, inARow } = failedSongsRef.current;
      failedSongsRef.current = {
        ids: playable || !track.trackMbid ? ids : [...ids, track.trackMbid],
        inARow: playable ? 0 : inARow + 1,
      };
      if (failedSongsRef.current.inARow < MISSING_FULL_SONGS) return;
      for (const upcoming of getUpcomingTracks(stateRef.current)) {
        if (isFullSong(upcoming.track))
          dispatch({ type: "REMOVE_ENTRY", entryId: upcoming.track.entryId });
      }
    },
    [dispatch],
  );

  const wantsNewSongs = useCallback(
    () =>
      hasFeature("radioNewSongs") &&
      !readHostedLoungeId() &&
      failedSongsRef.current.inARow < MISSING_FULL_SONGS,
    [hasFeature],
  );

  const consumeResumePosition = useCallback((entryId: string) => {
    const resumeAt = resumeAtRef.current;
    if (resumeAt?.entryId === entryId) return resumeAt.position;
    resumeAtRef.current = null;
    return 0;
  }, []);

  const loadTrack = useCallback(
    (s: QueueState, playbackIndex: number, options: LoadTrackOptions = {}) => {
      const flac = options.flac ?? false;
      const autoplay = options.autoplay ?? true;
      const track = trackAt(s, playbackIndex);
      if (!track?.src) return;
      const original = track.src;
      const src = flac ? flacFallback(original) : original;
      if (!src) return;
      const signature = trackSignature(s, track);
      if (loadedSignatureRef.current === signature) return;
      loadedSignatureRef.current = signature;
      const startAt = consumeResumePosition(track.entryId);
      engine.load({
        ...previewClips(track, src, hasFeature("deezerClipFallback")),
        duration: (track.durationMs ?? 0) / 1000,
        canTranscode: hasFeature("streamTranscoding"),
        isPreview: track.isPreview,
        fullSong: isFullSong(track),
        fullPreviewSrc: fullPreviews ? fullPreviewUrl(track) : undefined,
        autoplay,
        startAt,
        onLoadError: async (error, askedToPlay) => {
          loadedSignatureRef.current = null;
          // The saved stream may have moved. Wait for the fresh one before giving up on the song.
          const pending = pendingResolveRef.current;
          if (pending) {
            pending.retry = true;
            resumeAtRef.current = { entryId: track.entryId, position: engine.getPosition() };
            return;
          }
          const missing = track.isPreview || (!flac && (await isMissing(src)));
          const cur = stateRef.current;
          if (trackAt(cur, cur.currentIndex)?.entryId !== track.entryId) return;
          if (missing) {
            resumeAtRef.current = null;
            noteFullSong(track, false);
            dispatch({ type: "REMOVE_MISSING", entryId: track.entryId, autoplay: askedToPlay });
            if (skipsQuietly(track, cur)) return;
            showInfo(
              track.isPreview
                ? `No preview found for ${track.title}`
                : `Removed ${track.title} from the queue because its file is missing`,
            );
            return;
          }
          if (!flac && undecodable(error) && flacFallback(original)) {
            loadTrackRef.current(stateRef.current, playbackIndex, {
              flac: true,
              autoplay: askedToPlay,
            });
            return;
          }
          resumeAtRef.current = null;
          dispatch({ type: "SET_ERROR", error: "Couldn't play this track." });
          engine.pause();
        },
        onStart: () => {
          if (stateRef.current.missingStreak > 0) dispatch({ type: "CLEAR_ERROR" });
          noteFullSong(track, true);
          sendNowPlaying(track);
        },
        onPlayed: () =>
          recordPlay(track, track.queueSource === undefined ? s.source : track.queueSource),
        onEnd: () => {
          const cur = stateRef.current;
          if (cur.currentIndex < 0) return;
          const action: QueueAction = { type: trackEnded(cur.repeatMode) };
          const next = queueReducer(cur, action);
          if (next.autoplay) loadTrackRef.current(next, next.currentIndex);
          dispatch(action);
        },
      });
    },
    [consumeResumePosition, dispatch, engine, fullPreviews, hasFeature, noteFullSong, showInfo],
  );

  const loadTrackAtIndex = useCallback(
    (playbackIndex: number, options?: LoadTrackOptions) =>
      loadTrack(stateRef.current, playbackIndex, options),
    [loadTrack],
  );

  useEffect(() => {
    remoteOfferRef.current = remoteOffer;
    autoplayRef.current = autoplayEnabled;
    stateRef.current = state;
    loadTrackRef.current = loadTrack;
  });

  useEffect(() => {
    if (state.currentIndex < 0) {
      engine.unload();
      loadedSignatureRef.current = null;
      return;
    }
    if (!state.autoplay && state.missingStreak >= 2) {
      loadedSignatureRef.current = null;
      engine.unload();
      return;
    }
    loadTrackAtIndex(state.currentIndex, { autoplay: state.autoplay });
  }, [
    state.autoplay,
    state.currentIndex,
    state.missingStreak,
    state.queueRevision,
    engine,
    loadTrackAtIndex,
  ]);

  const upcomingTrack = useMemo(() => {
    if (state.currentIndex < 0 || repeatsTrack(state.repeatMode)) return null;
    const next = queueReducer(state, { type: "NEXT" });
    return next.autoplay ? trackAt(next, next.currentIndex) : null;
  }, [state]);

  useEffect(() => {
    if (!upcomingTrack?.isPreview || !fullPreviews) return;
    const controller = new AbortController();
    engine.afterListening(
      PREVIEW_BUFFER_AFTER_SECONDS,
      async () => {
        const playable = await preparePreview(upcomingTrack, "buffer", controller.signal);
        if (controller.signal.aborted || !isFullSong(upcomingTrack)) return;
        noteFullSong(upcomingTrack, playable);
        // Radio moves on to the next song instead of playing half a minute of this one.
        if (!playable) dispatch({ type: "REMOVE_ENTRY", entryId: upcomingTrack.entryId });
      },
      controller.signal,
    );
    return () => controller.abort();
  }, [dispatch, engine, fullPreviews, noteFullSong, upcomingTrack, state.queueRevision]);

  useEffect(() => {
    const src = upcomingTrack?.src;
    if (!src || (upcomingTrack.isPreview && fullPreviews)) {
      engine.discardPreload();
      return;
    }
    if (!playback.isPlaying) return;
    const preloadUpcoming = () => {
      const { duration } = engine.getSnapshot();
      if (!duration || duration - engine.getPosition() > PRELOAD_LEAD_SECONDS) return;
      window.clearInterval(interval);
      engine.preload(src);
      if (GUEST)
        void import("../utils/guestClip.ts").then(({ findGuestClip }) => findGuestClip(src));
    };
    const interval = window.setInterval(preloadUpcoming, 1000);
    preloadUpcoming();
    return () => window.clearInterval(interval);
  }, [engine, fullPreviews, playback.isPlaying, upcomingTrack, state.queueRevision]);

  useEffect(() => {
    engine.setSmartRepeat(
      hasFeature("smartRepeat") && state.repeatMode === "smart" && state.source?.type !== "lounge",
    );
  }, [engine, hasFeature, state.repeatMode, state.source?.type]);

  useEffect(
    () => () => {
      loadedSignatureRef.current = null;
      engine.unload();
    },
    [engine],
  );

  useEffect(() => {
    engine.setVolume(volume);
    engine.setMuted(muted);
  }, [engine, muted, volume]);

  useEffect(() => engine.setLeveling(levelingEnabled), [engine, levelingEnabled]);

  const setLevelingEnabled = useCallback((enabled: boolean) => {
    setLevelingState(enabled);
    writeFlag(LEVELING_KEY, enabled);
  }, []);

  const setShuffleEnabled = useCallback(
    (enabled: boolean) => {
      const before = stateRef.current;
      const current = before.currentIndex >= 0 ? trackAt(before, before.currentIndex) : null;
      const librarySpec = before.source?.libraryQueue;

      refillRef.current = null;
      libraryRequestRef.current += 1;
      dispatch({ type: "SET_SHUFFLE", enabled });

      if (!enabled || !current || current.isPreview || !librarySpec?.partial) return;
      const request = ++libraryRequestRef.current;
      const shuffledSpec = buildBaseLibraryQueueSpec(librarySpec, true);
      fetchLibraryQueue(shuffledSpec, { shuffle: true, queue: [current] })
        .then(({ tracks, hasMore }) => {
          const latest = stateRef.current;
          if (
            request !== libraryRequestRef.current ||
            !ownsQueueRef.current ||
            !latest.isShuffleEnabled
          ) {
            return;
          }
          if (!latest.source?.libraryQueue) return;
          const nextSource: QueueSource = {
            ...latest.source,
            libraryQueue: { ...shuffledSpec, hasMore },
          };
          if (tracks.length === 0) {
            libraryExhaustedRef.current = true;
            return;
          }
          dispatch({
            type: "REPLACE_LIBRARY_UPCOMING",
            tracks: tracks.map((track) => ({ ...track, queueSource: nextSource })),
            source: nextSource,
          });
        })
        .catch(() => {});
    },
    [dispatch],
  );

  const toggleShuffle = useCallback(() => {
    setShuffleEnabled(!stateRef.current.isShuffleEnabled);
  }, [setShuffleEnabled]);

  const toggleRepeat = useCallback(() => {
    refillRef.current = null;
    dispatch({ type: "TOGGLE_REPEAT" });
  }, [dispatch]);

  const playQueue = useCallback(
    (
      tracks: QueueTrackInput[],
      {
        startTrackId = null,
        source: nextSource = null,
        shuffle = false,
      }: {
        startTrackId?: string | number | null;
        source?: QueueSource | null;
        shuffle?: boolean;
      } = {},
    ) => {
      const normalized = (Array.isArray(tracks) ? tracks : [])
        .map((track) => normalizeQueueTrack(track))
        .filter((track) => track.src);
      if (normalized.length === 0) return false;
      dispatch({
        type: "PLAY_QUEUE",
        tracks: normalized,
        startTrackId,
        shuffle,
        source: withOrigin(nextSource, getAppRoutePath()),
      });
      return true;
    },
    [dispatch],
  );

  const playTrack = useCallback(
    (
      track: QueueTrackInput,
      options: { queue?: QueueTrackInput[]; source?: QueueSource | null } = {},
    ) => {
      const normalized = normalizeQueueTrack(track);
      if (!normalized.src) return false;
      const contextTracks = (
        Array.isArray(options.queue) && options.queue.length > 0 ? options.queue : [track]
      )
        .map((entry) => normalizeQueueTrack(entry))
        .filter((entry) => entry.src);
      if (contextTracks.length === 0) return false;
      return playQueue(contextTracks, {
        startTrackId: normalized.id,
        source: options.source ?? null,
      });
    },
    [playQueue],
  );

  const startRadio = useCallback(
    async (
      seed: RadioSeed,
      { label, first }: { label: string; first?: QueueTrackInput | null },
    ) => {
      const source: QueueSource = {
        type: "radio",
        id: JSON.stringify(seed),
        label: `${label} radio`,
        seed,
      };
      refillRef.current = null;
      const request = ++radioRequestRef.current;
      failedSongsRef.current = { ids: [], inARow: 0 };
      if (first && playQueue([first], { source })) return true;
      const revision = stateRef.current.queueRevision;
      const tracks = await fetchRadio(seed, {
        newSongs: wantsNewSongs(),
        failed: failedSongsRef.current.ids,
      });
      if (request !== radioRequestRef.current || stateRef.current.queueRevision !== revision) {
        return true;
      }
      return playQueue(tracks, { source });
    },
    [playQueue, wantsNewSongs],
  );

  const startLibraryQueue = useCallback(
    async (
      spec: LibraryQueueSpec,
      options: {
        label: string;
        shuffle?: boolean;
        first?: QueueTrackInput | null;
        initialTracks?: QueueTrackInput[];
        startTrackId?: string | number | null;
      },
    ) => {
      const shouldShuffle = Boolean(options.shuffle) || stateRef.current.isShuffleEnabled;
      const baseSpec = buildBaseLibraryQueueSpec(spec, shouldShuffle);
      const source: QueueSource = {
        type: "native-library",
        id: "library",
        label: options.label,
        libraryQueue: baseSpec,
      };
      refillRef.current = null;
      libraryExhaustedRef.current = false;
      const request = ++libraryRequestRef.current;

      const direct = resolveDirectLibraryTracks(spec, options, shouldShuffle);
      if (direct) {
        return playQueue(direct.tracks, {
          startTrackId: direct.startTrackId,
          source,
          shuffle: shouldShuffle,
        });
      }

      const revision = stateRef.current.queueRevision;
      const offset = shouldShuffle ? undefined : (baseSpec.nextOffset ?? 0);
      const { tracks, hasMore } = await fetchLibraryQueue(baseSpec, {
        shuffle: shouldShuffle,
        offset,
      });
      if (request !== libraryRequestRef.current || stateRef.current.queueRevision !== revision) {
        return true;
      }
      if (tracks.length === 0) return false;
      const nextSource = buildUpdatedLibraryQueueSource(
        source,
        baseSpec,
        shouldShuffle,
        tracks.length,
        hasMore,
      );
      return playQueue(tracks, { source: nextSource, shuffle: shouldShuffle });
    },
    [playQueue],
  );

  const setAutoplayEnabled = useCallback(
    (enabled: boolean) => {
      setAutoplayState(enabled);
      writeFlag(AUTOPLAY_KEY, enabled);
      refillRef.current = null;
      if (!enabled) dispatch({ type: "REMOVE_AUTOPLAY" });
    },
    [dispatch],
  );

  const insertTracks = useCallback(
    (
      tracks: QueueTrackInput | QueueTrackInput[],
      position: "next" | "end",
      { source: nextSource = null }: { source?: QueueSource | null } = {},
    ) => {
      const source = withOrigin(nextSource, getAppRoutePath());
      const normalized = (Array.isArray(tracks) ? tracks : [tracks])
        .map((track) => normalizeQueueTrack(track))
        .filter((track) => track.src)
        .map((track) => ({ ...track, queueSource: source }));
      if (!normalized.length) return false;
      const started = stateRef.current.currentIndex < 0;
      dispatch({ type: "INSERT_TRACKS", tracks: normalized, position, source });
      return started ? "started" : "queued";
    },
    [dispatch],
  );

  const queueNext = useCallback(
    (tracks: QueueTrackInput | QueueTrackInput[], options?: { source?: QueueSource | null }) =>
      insertTracks(tracks, "next", options),
    [insertTracks],
  );

  const addToQueue = useCallback(
    (tracks: QueueTrackInput | QueueTrackInput[], options?: { source?: QueueSource | null }) =>
      insertTracks(tracks, "end", options),
    [insertTracks],
  );

  const removeFromQueue = useCallback(
    (entryId: string) => {
      dispatch({ type: "REMOVE_ENTRY", entryId });
    },
    [dispatch],
  );

  const reorderUpcoming = useCallback(
    (entryIds: string[]) => {
      dispatch({ type: "REORDER_UPCOMING", entryIds });
    },
    [dispatch],
  );

  const clearUpcoming = useCallback(() => {
    const { queue, playbackOrder, isShuffleEnabled, source } = stateRef.current;
    dispatch({ type: "CLEAR_UPCOMING" });
    return () =>
      dispatch({ type: "RESTORE_ORDER", queue, playbackOrder, isShuffleEnabled, source });
  }, [dispatch]);

  const updateQueueArtwork = useCallback(
    (target: ArtworkTarget, artwork: string | null, artworkSource: string | null = null) => {
      dispatch({ type: "UPDATE_ARTWORK", target, artwork, artworkSource });
    },
    [dispatch],
  );

  const togglePlayPause = useCallback(() => {
    const { queue, error } = stateRef.current;
    if (queue.length === 0) return;
    if (error) {
      dispatch({ type: "CLEAR_ERROR" });
      loadedSignatureRef.current = null;
      loadTrackAtIndex(stateRef.current.currentIndex);
      return;
    }
    const snapshot = engine.getSnapshot();
    if (snapshot.isPlaying || snapshot.isStarting) {
      engine.pause();
      return;
    }
    if (loadedSignatureRef.current) {
      engine.play();
      return;
    }
    if (stateRef.current.currentIndex >= 0) {
      if (stateRef.current.missingStreak > 0) dispatch({ type: "CLEAR_ERROR" });
      loadTrackAtIndex(stateRef.current.currentIndex);
    }
  }, [dispatch, engine, loadTrackAtIndex]);

  const playNext = useCallback(() => {
    dispatch({ type: "NEXT" });
  }, [dispatch]);

  const updatePositionState = useCallback(
    (position = engine.getPosition()) => {
      const mediaSession = getMediaSession();
      if (!mediaSession || typeof mediaSession.setPositionState !== "function") return;
      const positionState =
        stateRef.current.currentIndex >= 0
          ? mediaSessionPosition(engine.getSnapshot().duration, position)
          : null;
      try {
        if (positionState) mediaSession.setPositionState(positionState);
        else mediaSession.setPositionState();
      } catch {}
    },
    [engine],
  );

  const syncDesktopNowPlaying = useCallback(
    (position = engine.getPosition()) => {
      if (!desktop) return;
      const s = stateRef.current;
      const track = trackAt(s, s.currentIndex);
      desktop.send("nowPlaying:set", buildDesktopNowPlaying(track, engine.getSnapshot(), position));
    },
    [engine],
  );

  const seek = useCallback(
    (position: number) => {
      const { duration } = engine.getSnapshot();
      if (!Number.isFinite(position)) return;
      const target = Math.max(0, duration > 0 ? Math.min(position, duration) : position);
      engine.seek(target);
      updatePositionState(target);
      syncDesktopNowPlaying(target);
    },
    [engine, syncDesktopNowPlaying, updatePositionState],
  );

  const playPrevious = useCallback(() => {
    const s = stateRef.current;
    if (s.queue.length === 0) return;
    if (shouldRestartTrack(s, engine.getPosition())) {
      seek(0);
      return;
    }
    dispatch({ type: "PREVIOUS" });
  }, [dispatch, engine, seek]);

  const skipTo = useCallback(
    (playbackIndex: number) => {
      if (playbackIndex === stateRef.current.currentIndex) return;
      dispatch({ type: "SKIP_TO", index: playbackIndex });
    },
    [dispatch],
  );

  const isRunning = useCallback(() => {
    const snapshot = engine.getSnapshot();
    return snapshot.isPlaying || snapshot.isStarting;
  }, [engine]);

  const positionOf = useCallback(
    (s: QueueState, track: QueueEntry | null | undefined) => {
      if (!track) return 0;
      if (loadedSignatureRef.current?.startsWith(`${s.queueRevision}:${track.entryId}:`)) {
        return engine.getPosition();
      }
      const resumeAt = resumeAtRef.current;
      return resumeAt?.entryId === track.entryId ? resumeAt.position : 0;
    },
    [engine],
  );

  const clearQueue = useCallback(() => {
    const stopped = stateRef.current;
    const track = trackAt(stopped, stopped.currentIndex);
    const position = positionOf(stopped, track);
    const wasRunning = isRunning();
    loadedSignatureRef.current = null;
    dispatch({ type: "CLEAR_QUEUE" });
    engine.unload();
    remoteSentRef.current = null;
    if (owner) {
      playQueueClient.$delete({ json: { device, changed: remoteSeenRef.current } }).catch(() => {});
    }
    return () => {
      if (!track) return;
      const action: QueueAction = {
        type: "RESTORE_QUEUE",
        queue: stopped.queue,
        playbackOrder: stopped.playbackOrder,
        currentIndex: stopped.currentIndex,
        source: stopped.source,
        isShuffleEnabled: stopped.isShuffleEnabled,
        repeatMode: stopped.repeatMode,
        autoplay: wasRunning,
      };
      const restored = queueReducer(stateRef.current, action);
      const restoredTrack = trackAt(restored, restored.currentIndex);
      if (!restoredTrack) return;
      resumeAtRef.current = { entryId: restoredTrack.entryId, position };
      dispatch(action);
    };
  }, [device, dispatch, engine, isRunning, owner, positionOf]);

  const markSaved = useCallback((changed: number) => {
    remoteSeenRef.current = Math.max(remoteSeenRef.current, changed);
    setRemoteOffer((offer) => (offer && offer.changed <= changed ? null : offer));
  }, []);

  const pushRemote = useCallback(
    (s: QueueState, position: number) => {
      const remote = remoteQueueFor(s, position);
      if (!remote) return;
      const key = JSON.stringify([remote.streamPaths, remote.current]);
      const sent = remoteSentRef.current;
      const now = Date.now();
      if (sent?.key === key) {
        const moved = Math.abs(sent.positionMs - remote.positionMs) >= 1000;
        if (!moved || (isRunning() && now - sent.at < REMOTE_SAVE_MS)) return;
      }
      const pending = { key, positionMs: remote.positionMs, at: now };
      remoteSentRef.current = pending;
      const sentFor = restoredOwnerRef.current;
      parseResponse(
        playQueueClient.$put({ json: { ...remote, device } }, { init: { keepalive: true } }),
      )
        .then(({ changed }) => {
          if (!changed || restoredOwnerRef.current !== sentFor) return;
          markSaved(changed);
          if (
            remoteSentRef.current !== pending ||
            !ownsQueueRef.current ||
            isControllingRemoteRef.current
          )
            return;
          const current = stateRef.current;
          const position = positionOf(current, trackAt(current, current.currentIndex));
          writeStoredQueue(
            serializeQueue(current, { owner: sentFor, position, seen: remoteSeenRef.current }),
          );
        })
        .catch(() => {
          if (remoteSentRef.current === pending) remoteSentRef.current = null;
        });
    },
    [device, isRunning, markSaved, positionOf],
  );

  const saveQueue = useCallback(() => {
    if (
      !ownsQueueRef.current ||
      !owner ||
      restoredOwnerRef.current !== owner ||
      isControllingRemoteRef.current
    ) {
      return;
    }
    const s = stateRef.current;
    const position = positionOf(s, trackAt(s, s.currentIndex));
    writeStoredQueue(serializeQueue(s, { owner, position, seen: remoteSeenRef.current }));
    pushRemote(s, position);
  }, [owner, positionOf, pushRemote]);

  const takeRemote = useCallback(
    (queue: RemoteQueue, autoplay: boolean) => {
      if (!owner) return;
      remoteSeenRef.current = Math.max(remoteSeenRef.current, queue.changed);
      remoteSentRef.current = null;
      setRemoteOffer(null);
      const tracks = queue.tracks.map(normalizeStreamQueueTrack);
      const action: QueueAction = {
        type: "RESTORE_QUEUE",
        queue: tracks,
        playbackOrder: tracks.map((_, index) => index),
        currentIndex: queue.currentIndex,
        autoplay,
      };
      const position = queue.positionMs / 1000;
      const restored = queueReducer(
        queueReducer(stateRef.current, { type: "CLEAR_QUEUE" }),
        action,
      );
      const track = trackAt(restored, restored.currentIndex);
      ownsQueueRef.current = false;
      loadedSignatureRef.current = null;
      engine.unload();
      resumeAtRef.current = track ? { entryId: track.entryId, position } : null;
      applyAction({ type: "CLEAR_QUEUE" });
      applyAction(action);
      writeStoredQueue(serializeQueue(restored, { owner, position, seen: remoteSeenRef.current }));
    },
    [engine, owner],
  );

  const applyPulledRemote = useCallback(
    (queue: RemoteQueue | null) => {
      if (!queue || liveWriterIdsRef.current.has(queue.changedBy)) {
        setRemoteOffer(null);
        return;
      }
      const step = remoteQueueStep(queue, {
        device,
        seen: remoteSeenRef.current,
        queued: stateRef.current.currentIndex >= 0,
      });
      if (step === "load") takeRemote(queue, false);
      else if (step === "offer") {
        setRemoteOffer((offer) => (offer?.changed === queue.changed ? offer : queue));
      } else setRemoteOffer(null);
    },
    [device, takeRemote],
  );

  const pullRemote = useCallback(async () => {
    if (!owner || hydratedOwner !== owner || restoredOwnerRef.current !== owner || isRunning())
      return;
    const actions = userActionsRef.current;
    const pull = ++pullsRef.current;
    const queue = await fetchRemoteQueue();
    const stale =
      queue === undefined ||
      pull !== pullsRef.current ||
      restoredOwnerRef.current !== owner ||
      userActionsRef.current !== actions ||
      isRunning();
    if (stale) return;
    applyPulledRemote(queue);
  }, [applyPulledRemote, hydratedOwner, isRunning, owner]);

  const pickUpRemote = useCallback(() => {
    if (!remoteOffer) return;
    userActionsRef.current += 1;
    takeRemote(remoteOffer, true);
  }, [remoteOffer, takeRemote]);

  const canResolveQueue = hasFeature("queueResolution");
  useEffect(() => {
    const previousOwner = restoredOwnerRef.current;
    if (previousOwner === owner) return;
    restoredOwnerRef.current = owner;
    let cur = stateRef.current;
    if (previousOwner != null) {
      ownsQueueRef.current = false;
      remoteSentRef.current = null;
      remoteSeenRef.current = 0;
      setRemoteOffer(null);
      resumeAtRef.current = null;
      loadedSignatureRef.current = null;
      engine.unload();
      cur = queueReducer(cur, { type: "CLEAR_QUEUE" });
      applyAction({ type: "CLEAR_QUEUE" });
    }
    pendingResolveRef.current = null;
    if (!owner || cur.currentIndex >= 0) return;
    const saved = readStoredQueue(owner);
    if (!saved) return;
    remoteSeenRef.current = saved.seen;
    const action: QueueAction = { type: "RESTORE_QUEUE", ...saved };
    const restored = queueReducer(cur, action);
    const track = trackAt(restored, restored.currentIndex);
    const position = resumePosition(restored, track, saved.position);
    resumeAtRef.current = track ? { entryId: track.entryId, position } : null;
    pendingResolveRef.current = { owner, saved, retry: false };
    applyAction(action);
  }, [engine, owner]);

  const applyResolvedQueue = useCallback(
    (resolution: QueueAction, resolvedOwner: string, autoplay: boolean) => {
      const cur = stateRef.current;
      const next = queueReducer(cur, resolution);
      if (!hasResolvedQueueChanges(cur, next)) return false;
      const before = trackAt(cur, cur.currentIndex);
      const track = trackAt(next, next.currentIndex);
      const position = resumePosition(cur, track, positionOf(cur, before));
      if (autoplay && track && track.entryId === before?.entryId && track.src === before.src) {
        // The signature includes the revision, so carry it over or the playing song restarts.
        if (loadedSignatureRef.current) loadedSignatureRef.current = trackSignature(next, track);
      } else {
        resumeAtRef.current = track ? { entryId: track.entryId, position } : null;
      }
      if (autoplay) loadTrack(next, next.currentIndex);
      applyAction(resolution);
      writeStoredQueue(
        serializeQueue(next, { owner: resolvedOwner, position, seen: remoteSeenRef.current }),
      );
      const removed = cur.queue.length - next.queue.length;
      if (removed > 0) {
        showInfo(`Removed ${removed} unavailable track${removed === 1 ? "" : "s"} from the queue`);
      }
      return true;
    },
    [loadTrack, positionOf, showInfo],
  );

  useEffect(() => {
    if (!afterPaint) return undefined;
    const controller = new AbortController();
    const actions = userActionsRef.current;
    const pending = pendingResolveRef.current?.owner === owner ? pendingResolveRef.current : null;
    const resolve = async () => {
      if (!pending || !owner) return;
      const resolution = canResolveQueue
        ? await resolveSavedQueue(pending.saved, controller.signal)
        : null;
      if (controller.signal.aborted) return;
      pendingResolveRef.current = null;
      const applied =
        resolution !== null &&
        userActionsRef.current === actions &&
        applyResolvedQueue(resolution, owner, pending.retry || isRunning());
      if (!applied && pending.retry) loadTrackAtIndex(stateRef.current.currentIndex);
    };
    queueMicrotask(async () => {
      await resolve();
      if (!controller.signal.aborted) setHydratedOwner(owner);
    });
    return () => controller.abort();
  }, [afterPaint, applyResolvedQueue, canResolveQueue, isRunning, loadTrackAtIndex, owner]);

  useEffect(() => {
    if (!owner || !afterPaint) return undefined;
    void pullRemote();
    const handleVisible = () => {
      if (document.visibilityState === "visible") void pullRemote();
    };
    document.addEventListener("visibilitychange", handleVisible);
    return () => document.removeEventListener("visibilitychange", handleVisible);
  }, [afterPaint, owner, pullRemote]);

  useWebSocketChannel(
    "play-queue",
    (message) => {
      if (message.type !== "play_queue_changed") return;
      if (message.changedBy === device) markSaved(message.changed);
      else void pullRemote();
    },
    { enabled: afterPaint && Boolean(owner) },
  );

  useEffect(() => {
    saveQueue();
  }, [saveQueue, state]);

  const {
    currentTrack,
    isActive,
    isPlayingOrStarting,
    missingArtworkMbid,
    currentArtist,
    currentAlbum,
    activeSource,
  } = deriveLocalTrackMeta(state, playback);

  useEffect(() => {
    if (!isPlayingOrStarting) {
      saveQueue();
      return undefined;
    }
    systemMediaGuard.reset();
    resumeAtRef.current = null;
    ownsQueueRef.current = true;
    if (remoteOfferRef.current) {
      remoteSentRef.current = null;
      setRemoteOffer(null);
    }
    channelRef.current?.postMessage({ type: "playing" });
    const interval = window.setInterval(saveQueue, POSITION_SAVE_MS);
    return () => window.clearInterval(interval);
  }, [isPlayingOrStarting, saveQueue, systemMediaGuard]);

  useEffect(() => {
    const handleHide = () => {
      if (document.visibilityState === "hidden") saveQueue();
    };
    window.addEventListener("pagehide", saveQueue);
    document.addEventListener("visibilitychange", handleHide);
    return () => {
      window.removeEventListener("pagehide", saveQueue);
      document.removeEventListener("visibilitychange", handleHide);
    };
  }, [saveQueue]);

  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return undefined;
    const channel = new BroadcastChannel(serverScoped(`aurral.player:${owner ?? "anon"}`));
    channel.onmessage = (event: MessageEvent<unknown>) => {
      if (!isRecord(event.data) || event.data.type !== "playing") return;
      ownsQueueRef.current = false;
      pullsRef.current += 1;
      setRemoteOffer(null);
      const snapshot = engine.getSnapshot();
      if (snapshot.isPlaying || snapshot.isStarting) engine.pause();
    };
    channelRef.current = channel;
    return () => {
      channelRef.current = null;
      channel.close();
    };
  }, [engine, owner]);

  const upcoming = useMemo(() => getUpcomingTracks(state), [state]);

  const markRefillIfNeeded = useCallback((entryId: string, queue: QueueEntry[]) => {
    if (refillRef.current?.entryId === entryId && refillRef.current.queue === queue) return false;
    refillRef.current = { entryId, queue };
    return true;
  }, []);

  useEffect(() => {
    if (!isPlayingOrStarting || !currentTrack) return;
    if (currentTrack.isPreview && !isFullSong(currentTrack)) return;
    const { queue } = state;
    const entryId = currentTrack.entryId;
    const libraryRefill = resolveRefillableLibrarySpec(state, libraryExhaustedRef.current);

    if (libraryRefill) {
      if (!markRefillIfNeeded(entryId, queue)) return;
      const { librarySource, librarySpec } = libraryRefill;
      const revision = state.queueRevision;
      const shuffle = state.isShuffleEnabled;
      const offset = librarySpec.nextOffset ?? 0;
      fetchLibraryQueue(librarySpec, { shuffle, offset, queue })
        .then(({ tracks, hasMore }) => {
          const latest = stateRef.current;
          if (!ownsQueueRef.current || latest.queue !== queue) return;
          if (latest.isShuffleEnabled !== shuffle || repeatsTrack(latest.repeatMode)) return;
          if (tracks.length === 0) {
            libraryExhaustedRef.current = true;
            return;
          }
          const nextSource = buildRefilledLibrarySource(
            librarySource,
            librarySpec,
            shuffle,
            offset,
            tracks.length,
            hasMore,
          );
          const ranOut = !latest.autoplay && latest.queueRevision !== revision;
          dispatch({
            type: "EXTEND_QUEUE",
            tracks: tracks.map((track) => ({ ...track, queueSource: nextSource })),
            source: nextSource,
          });
          if (ranOut) dispatch({ type: "SKIP_TO", index: latest.playbackOrder.length });
        })
        .catch(() => {});
      return;
    }

    const radioRefill = resolveRadioRefillSource(state, currentTrack, upcoming, autoplayEnabled);
    if (!radioRefill || !markRefillIfNeeded(entryId, queue)) return;
    const revision = state.queueRevision;
    // Autoplay carries on an album or playlist, so it stays in the Library.
    const newSongs = Boolean(radioRefill.radio) && wantsNewSongs();
    fetchRadio(radioRefill.seed, { queue, newSongs, failed: failedSongsRef.current.ids })
      .then((tracks) => {
        const latest = stateRef.current;
        if (!ownsQueueRef.current || tracks.length === 0) return;
        if (latest.queue !== queue || latest.repeatMode !== "off") return;
        if (!radioRefill.radio && !autoplayRef.current) return;
        const ranOut = !latest.autoplay && latest.queueRevision !== revision;
        dispatch({
          type: "EXTEND_QUEUE",
          tracks: tracks.map((track) => ({ ...track, queueSource: radioRefill.queueSource })),
        });
        if (ranOut) dispatch({ type: "SKIP_TO", index: latest.playbackOrder.length });
      })
      .catch(() => {});
  }, [
    autoplayEnabled,
    currentTrack,
    dispatch,
    isPlayingOrStarting,
    markRefillIfNeeded,
    state,
    upcoming,
    wantsNewSongs,
  ]);

  useEffect(() => {
    if (!missingArtworkMbid) return undefined;
    let cancelled = false;
    void import("../utils/api/endpoints/artists.ts")
      .then(({ getReleaseGroupCover }) =>
        getReleaseGroupCover(missingArtworkMbid, {
          artistName: currentArtist,
          albumTitle: currentAlbum,
        }),
      )
      .then(({ images }) => {
        const artwork = images[0]?.image;
        if (!cancelled && artwork) {
          dispatch({ type: "SET_ALBUM_ARTWORK", albumMbid: missingArtworkMbid, artwork });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [dispatch, currentAlbum, currentArtist, missingArtworkMbid]);

  const { src: mediaArtwork } = useGuestArtwork(currentTrack?.artwork);
  useEffect(() => {
    if (!("mediaSession" in navigator) || typeof MediaMetadata === "undefined") return;
    navigator.mediaSession.metadata = currentTrack
      ? new MediaMetadata({
          title: currentTrack.title || "",
          artist: playbackSubtitle(currentTrack, currentTrack.artist),
          album: currentTrack.album || "",
          artwork: mediaSessionArtwork(mediaArtwork, window.location.href),
        })
      : null;
  }, [currentTrack, mediaArtwork]);

  useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    navigator.mediaSession.playbackState = mediaSessionPlaybackState(isActive, isPlayingOrStarting);
  }, [isActive, isPlayingOrStarting]);

  useEffect(() => {
    syncDesktopNowPlaying();
  }, [
    currentTrack,
    isActive,
    isPlayingOrStarting,
    playback.duration,
    playback.isLoading,
    syncDesktopNowPlaying,
  ]);

  useEffect(() => {
    updatePositionState();
  }, [
    currentTrack,
    isActive,
    playback.duration,
    playback.isLoading,
    playback.isPlaying,
    updatePositionState,
  ]);

  useEffect(() => {
    if (!isActive) return undefined;
    const mediaSession = getMediaSession();
    const isRunning = () => {
      const snapshot = engine.getSnapshot();
      return snapshot.isPlaying || snapshot.isStarting;
    };
    const seekBy = (offset: number) => seek(engine.getPosition() + offset);
    const handlers = {
      play: () => {
        if (systemMediaGuard.allowPlay(isRunning())) togglePlayPause();
      },
      pause: () => {
        if (systemMediaGuard.allowPause(isRunning())) togglePlayPause();
      },
      nexttrack: playNext,
      previoustrack: playPrevious,
      seekto: (details: MediaSessionActionDetails) => {
        if (details.seekTime !== undefined) seek(details.seekTime);
      },
      seekforward: (details: MediaSessionActionDetails) =>
        seekBy(details.seekOffset || MEDIA_SESSION_SEEK_SECONDS),
      seekbackward: (details: MediaSessionActionDetails) =>
        seekBy(-(details.seekOffset || MEDIA_SESSION_SEEK_SECONDS)),
      stop: clearQueue,
    } satisfies Partial<Record<MediaSessionAction, MediaSessionActionHandler>>;
    const handleMediaKey = (event: KeyboardEvent) => {
      const action = mediaKeyAction(event.key);
      if (!action || event.defaultPrevented || event.repeat) return;
      event.preventDefault();
      systemMediaGuard.reset();
      if (action === "playpause") togglePlayPause();
      else handlers[action]();
    };
    window.addEventListener("keydown", handleMediaKey);
    const stopTrayCommands = desktop?.on("media:command", (command) => {
      if (command === "toggle") togglePlayPause();
      else if (command === "next") playNext();
      else playPrevious();
    });
    const actionEntries: readonly [MediaSessionAction, MediaSessionActionHandler][] = [
      ["play", handlers.play],
      ["pause", handlers.pause],
      ["previoustrack", handlers.previoustrack],
      ["nexttrack", handlers.nexttrack],
      ["seekto", handlers.seekto],
      ["seekforward", handlers.seekforward],
      ["seekbackward", handlers.seekbackward],
      ["stop", handlers.stop],
    ];
    for (const [action, handler] of actionEntries) {
      try {
        mediaSession?.setActionHandler(action, handler);
      } catch {}
    }
    return () => {
      window.removeEventListener("keydown", handleMediaKey);
      stopTrayCommands?.();
      for (const [action] of actionEntries) {
        try {
          mediaSession?.setActionHandler(action, null);
        } catch {}
      }
    };
  }, [
    clearQueue,
    engine,
    isActive,
    playNext,
    playPrevious,
    seek,
    systemMediaGuard,
    togglePlayPause,
  ]);

  const pauseLocal = useCallback(() => {
    const snapshot = engine.getSnapshot();
    if (snapshot.isPlaying || snapshot.isStarting) engine.pause();
  }, [engine]);

  const playLocal = useCallback((): Promise<AudioPlayAttemptResult> => {
    const currentState = stateRef.current;
    if (currentState.queue.length === 0 || currentState.currentIndex < 0) {
      return Promise.resolve("failed");
    }
    if (currentState.error) {
      dispatch({ type: "CLEAR_ERROR" });
      loadedSignatureRef.current = null;
      loadTrack(currentState, currentState.currentIndex, { autoplay: true });
      return engine.waitForPlayResult();
    }
    if (loadedSignatureRef.current) {
      engine.play();
      return engine.waitForPlayResult();
    }
    if (currentState.missingStreak > 0) dispatch({ type: "CLEAR_ERROR" });
    loadTrack(currentState, currentState.currentIndex, { autoplay: true });
    return engine.waitForPlayResult();
  }, [dispatch, engine, loadTrack]);

  const exportLocalSnapshot = useCallback((): ConnectTransferPayload | null => {
    const s = stateRef.current;
    const track = trackAt(s, s.currentIndex);
    return buildTransferPayload({
      queue: s.queue,
      playbackOrder: s.playbackOrder,
      currentIndex: s.currentIndex,
      position: positionOf(s, track),
      isShuffleEnabled: s.isShuffleEnabled,
      repeatMode: s.repeatMode,
      source: s.source,
      autoplay: isRunning(),
    });
  }, [isRunning, positionOf]);

  const importLocalSnapshot = useCallback(
    async (snapshot: ConnectTransferPayload) => {
      const restored = deserializeTransferPayload(snapshot);
      const action: QueueAction = {
        type: "RESTORE_QUEUE",
        queue: restored.queue,
        playbackOrder: restored.playbackOrder,
        currentIndex: restored.currentIndex,
        source: withoutSmartShuffle(restored.source),
        isShuffleEnabled: restored.isShuffleEnabled,
        repeatMode: restored.repeatMode,
        autoplay: restored.autoplay,
      };
      const cleared = queueReducer(stateRef.current, { type: "CLEAR_QUEUE" });
      const nextState = queueReducer(cleared, action);
      const track = trackAt(nextState, nextState.currentIndex);
      ownsQueueRef.current = true;
      libraryExhaustedRef.current = false;
      refillRef.current = null;
      pendingUndosRef.current.clear();
      userActionsRef.current += 1;
      remoteSentRef.current = null;
      setRemoteOffer(null);
      loadedSignatureRef.current = null;
      engine.unload();
      resumeAtRef.current = track ? { entryId: track.entryId, position: restored.position } : null;
      let playPromise: Promise<AudioPlayAttemptResult> = Promise.resolve("paused");
      if (track && nextState.currentIndex >= 0) {
        loadTrack(nextState, nextState.currentIndex, { autoplay: restored.autoplay });
        playPromise = engine.waitForPlayResult();
      }
      applyAction({ type: "CLEAR_QUEUE" });
      applyAction(action);
      const playResult = await playPromise;
      return {
        ok: playResult !== "failed",
        autoplayBlocked: playResult === "blocked",
        revision: nextState.queueRevision,
      };
    },
    [engine, loadTrack],
  );

  const clearLocalSilently = useCallback(() => {
    loadedSignatureRef.current = null;
    ownsQueueRef.current = false;
    resumeAtRef.current = null;
    pendingUndosRef.current.clear();
    engine.unload();
    applyAction({ type: "CLEAR_QUEUE" });
    writeStoredQueue(null);
  }, [engine]);

  useEffect(() => {
    pendingUndosRef.current.clear();
  }, [owner]);

  const registerUndo = useCallback((run: () => void, expectedRevision: number) => {
    const token = `undo_${Date.now()}_${++undoSeqRef.current}`;
    const map = pendingUndosRef.current;
    map.set(token, { expectedRevision, run });
    while (map.size > 8) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    return token;
  }, []);

  const runUndo = useCallback((token: string, currentRevision: number) => {
    const entry = pendingUndosRef.current.get(token);
    if (!entry || entry.expectedRevision !== currentRevision) return false;
    pendingUndosRef.current.delete(token);
    entry.run();
    return true;
  }, []);

  const executeLocalCommand = useCallback(
    (command: ConnectCommand, meta?: { requestId: string; toClientId: string }) =>
      executeConnectCommand(
        command,
        {
          getRevision: () => stateRef.current.queueRevision,
          isRunning,
          togglePlayPause,
          playLocal,
          pauseLocal,
          playNext,
          playPrevious,
          seek,
          setVolumeRemote,
          setMutedRemote,
          toggleMuteRemote,
          setShuffleEnabled,
          toggleShuffle,
          toggleRepeat,
          setAutoplayEnabled,
          skipTo,
          removeFromQueue,
          getUpcomingEntryIds: () =>
            getUpcomingTracks(stateRef.current).map(({ track }) => track.entryId),
          reorderUpcoming,
          clearQueue,
          clearUpcoming,
          registerUndo,
          runUndo,
          playQueue,
          queueNext,
          addToQueue,
          startRadio,
          startLibraryQueue,
          exportSnapshot: exportLocalSnapshot,
          importSnapshot: importLocalSnapshot,
        },
        meta,
      ),
    [
      addToQueue,
      clearQueue,
      clearUpcoming,
      exportLocalSnapshot,
      importLocalSnapshot,
      isRunning,
      pauseLocal,
      playLocal,
      playNext,
      playPrevious,
      playQueue,
      queueNext,
      registerUndo,
      removeFromQueue,
      reorderUpcoming,
      runUndo,
      seek,
      setAutoplayEnabled,
      setMutedRemote,
      setShuffleEnabled,
      setVolumeRemote,
      skipTo,
      startLibraryQueue,
      startRadio,
      toggleMuteRemote,
      togglePlayPause,
      toggleRepeat,
      toggleShuffle,
    ],
  );

  const localOutputLabel = resolveOutputLabel(outputValue);

  const connect = usePlaybackConnect({
    owner: afterPaint ? owner : null,
    identity,
    engine,
    outputLabel: localOutputLabel,
    state,
    playback,
    volume,
    muted,
    autoplayEnabled,
    getLocalPosition: () =>
      positionOf(stateRef.current, trackAt(stateRef.current, stateRef.current.currentIndex)),
    pauseLocal,
    exportLocalSnapshot,
    importLocalSnapshot,
    clearLocalSilently,
    executeLocalCommand,
    showInfo,
    showError,
  });

  useEffect(() => {
    isControllingRemoteRef.current = connect.connectValue.isControllingRemote;
    liveWriterIdsRef.current = new Set(connect.connectValue.devices.map((entry) => entry.writerId));
  }, [connect.connectValue.devices, connect.connectValue.isControllingRemote]);

  const queueElsewhere = useMemo(() => {
    const track = remoteOffer?.tracks[remoteOffer.currentIndex];
    if (!remoteOffer || !track) return null;
    if (connect.connectValue.devices.some((entry) => entry.writerId === remoteOffer.changedBy)) {
      return null;
    }
    return {
      device: deviceName(remoteOffer.changedBy),
      title: track.title,
      position: remoteOffer.positionMs / 1000,
      savedAt: remoteOffer.changed,
    };
  }, [connect.connectValue.devices, remoteOffer]);

  const localVolume = useMemo(
    () => ({
      volume,
      muted,
      setVolume,
      setMuted,
      toggleMute,
    }),
    [muted, setMuted, setVolume, toggleMute, volume],
  );

  const getLocalPosition = useCallback(
    () => positionOf(stateRef.current, trackAt(stateRef.current, stateRef.current.currentIndex)),
    [positionOf],
  );

  const localActions = useMemo(
    () => ({
      capturePlayback: engine.capturePlayback,
      getPosition: getLocalPosition,
      getBufferedEnd: engine.getBufferedEnd,
      setPlaybackRate: engine.setPlaybackRate,
      subscribeSeek: engine.subscribeSeek,
      seek,
      setPlaybackRate: engine.setPlaybackRate,
      setVolume,
      setMuted,
      toggleMute,
      setShuffleEnabled,
      toggleRepeat,
      setAutoplayEnabled,
      setLevelingEnabled,
      startRadio,
      startLibraryQueue,
      playQueue,
      playTrack,
      togglePlayPause,
      playNext,
      playPrevious,
      clearQueue,
      skipTo,
      toggleShuffle,
      queueNext,
      addToQueue,
      removeFromQueue,
      reorderUpcoming,
      clearUpcoming,
      updateQueueArtwork,
      pickUpQueueElsewhere: pickUpRemote,
    }),
    [
      addToQueue,
      clearQueue,
      clearUpcoming,
      engine,
      getLocalPosition,
      pickUpRemote,
      playNext,
      playPrevious,
      playQueue,
      playTrack,
      queueNext,
      removeFromQueue,
      reorderUpcoming,
      seek,
      setAutoplayEnabled,
      setLevelingEnabled,
      setMuted,
      setShuffleEnabled,
      setVolume,
      skipTo,
      startLibraryQueue,
      startRadio,
      toggleMute,
      togglePlayPause,
      toggleRepeat,
      toggleShuffle,
      updateQueueArtwork,
    ],
  );

  const localState = useMemo(
    () => ({
      playDownloaded: (track: QueueTrack, fromEntryId: string | null) =>
        dispatch({ type: "PLAY_DOWNLOADED", track, fromEntryId }),
      promotePreview: (entryId: string, track: QueueTrack) =>
        dispatch({ type: "PROMOTE_PREVIEW", entryId, track }),
      queue: state.queue,
      upcoming,
      currentTrack,
      currentIndex: state.currentIndex,
      source: state.source,
      activeSource: activeSource ?? null,
      playbackError: state.error,
      isActive,
      isHydrated: Boolean(owner) && hydratedOwner === owner,
      isPlaying: playback.isPlaying,
      isLoading: playback.isLoading,
      isStarting: playback.isStarting,
      smartRepeat: playback.smartRepeat,
      duration: playback.duration || (currentTrack?.durationMs ?? 0) / 1000,
      isShuffleEnabled: state.isShuffleEnabled,
      repeatMode: state.repeatMode,
      autoplayEnabled,
      levelingEnabled,
      queueElsewhere,
    }),
    [
      activeSource,
      dispatch,
      autoplayEnabled,
      currentTrack,
      hydratedOwner,
      isActive,
      levelingEnabled,
      owner,
      playback.duration,
      playback.isLoading,
      playback.isPlaying,
      playback.isStarting,
      playback.smartRepeat,
      queueElsewhere,
      state.currentIndex,
      state.error,
      state.isShuffleEnabled,
      state.queue,
      state.repeatMode,
      state.source,
      upcoming,
    ],
  );

  const { volumeValue, actionsValue, value } = useRoutedAudioValues({
    isControllingRemote: connect.connectValue.isControllingRemote,
    controlledId: connect.controlledId,
    remoteView: connect.remoteView,
    remoteDeviceName: connect.connectValue.controlledDevice?.name ?? null,
    canSetLocalVolume: identity.canSetVolume,
    localVolume,
    localActions,
    localState,
    sendCommandTo: connect.sendCommand,
    sendRemoteCommand: connect.sendRemoteCommand,
    sendRemoteVolume: connect.sendRemoteVolume,
    sendRemoteSeek: connect.sendRemoteSeek,
    getRemotePosition: connect.getRemotePosition,
    getRemoteBufferedEnd: connect.getRemoteBufferedEnd,
    subscribeRemoteSeek: connect.subscribeRemoteSeek,
    showInfo,
    showError,
  });

  const hasPlayerBar = shouldShowPlayerBar(
    value.isActive,
    queueElsewhere,
    connect.connectValue.otherDevices.length,
  );

  return (
    <AudioActiveContext.Provider value={hasPlayerBar}>
      <AudioQueueActionsContext.Provider value={actionsValue}>
        <AudioVolumeContext.Provider value={volumeValue}>
          <AudioOutputContext.Provider value={outputValue}>
            <AudioConnectContext.Provider value={connect.connectValue}>
              <AudioQueueContext.Provider value={value}>{children}</AudioQueueContext.Provider>
            </AudioConnectContext.Provider>
          </AudioOutputContext.Provider>
        </AudioVolumeContext.Provider>
      </AudioQueueActionsContext.Provider>
    </AudioActiveContext.Provider>
  );
}
