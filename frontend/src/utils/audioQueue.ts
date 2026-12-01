import type { InferRequestType } from "hono/client";
import {
  buildAuthenticatedApiUrl,
  resolveApiPath,
  resolveAuthenticatedApiAssetUrl,
} from "./api/core.ts";
import type { libraryRadioClient } from "./api/clients/libraryRadio.ts";
import type { libraryTracksClient } from "./api/clients/libraryTracks.ts";
import type { LibraryTrack } from "./libraryPageData.ts";
import { shuffle } from "../../../lib/shuffle.ts";
import type { buildStaticPlaylistTrackPayload } from "./staticPlaylists.ts";

const STREAM_FORMATS = new Set(["mp3", "mpeg", "m4a", "mp4", "aac", "flac", "ogg", "oga", "wav"]);

export type RadioSeed = Omit<
  InferRequestType<typeof libraryRadioClient.radio.$post>["json"],
  "exclude" | "limit"
>;

export type LibraryQueueFilter = Omit<
  InferRequestType<typeof libraryTracksClient.tracks.queue.$post>["json"],
  "exclude" | "limit" | "offset" | "shuffle"
>;

export type LibraryQueueSpec = LibraryQueueFilter & {
  nextOffset?: number;
  hasMore?: boolean;
  partial?: boolean;
};

export type QueueSource = {
  type: string;
  id: string | number;
  label?: string;
  seed?: RadioSeed;
  libraryQueue?: LibraryQueueSpec;
  href?: string;
};

export const AUTOPLAY_SOURCE: QueueSource = { type: "autoplay", id: "autoplay", label: "Autoplay" };

export function withOrigin(source: QueueSource | null, href: string): QueueSource | null {
  if (source?.type === "radio" || source?.type === AUTOPLAY_SOURCE.type) return source;
  return source ? { ...source, href } : { type: "page", id: href, href };
}

export function withTrackParam(href: string, trackId: string | number) {
  const url = new URL(href, "http://aurral.local");
  url.searchParams.set("track", String(trackId));
  return url.pathname + url.search;
}

export type RepeatMode = "off" | "all" | "one";

export type QueueTrackInput = {
  id?: string | number | null;
  trackId?: string | number | null;
  mbid?: string | null;
  title?: string | null;
  trackName?: string | null;
  name?: string | null;
  artist?: string | null;
  artistName?: string | null;
  artistId?: string | number | null;
  artistMbid?: string | number | null;
  album?: string | null;
  albumName?: string | null;
  albumId?: string | number | null;
  albumMbid?: string | number | null;
  releaseGroupMbid?: string | null;
  artwork?: string | null;
  artworkUrl?: string | null;
  artworkSource?: string | null;
  coverUrl?: string | null;
  customArtworkUrl?: string | null;
  src?: string | null;
  streamUrl?: string | null;
  preview_url?: string | null;
  streamFormat?: string | null;
  quality?: string | NonNullable<LibraryTrack["files"][number]["quality"]> | null;
  finalPath?: string | null;
  durationMs?: number | null;
  duration_ms?: number | null;
  recordHistory?: boolean;
  isPreview?: boolean;
  download?: ReturnType<typeof buildStaticPlaylistTrackPayload> | null;
  trackMbid?: string | null;
  libraryTrackId?: string | number | null;
  libraryAlbumId?: string | number | null;
  libraryArtistId?: string | number | null;
  favoriteId?: string | null;
};

function extensionFromPath(value: unknown) {
  const [path = ""] = String(value || "").split("?");
  return path.toLowerCase().match(/\.([a-z0-9]+)$/i)?.[1] || null;
}

function qualityToFormat(quality: unknown) {
  const normalized = String(quality || "").toLowerCase();
  if (!normalized) return null;
  if (normalized.includes("flac")) return "flac";
  if (normalized.includes("alac")) return "m4a";
  if (normalized.includes("mp3")) return "mp3";
  if (normalized.includes("aac") || normalized.includes("m4a")) return "m4a";
  if (normalized.includes("ogg") || normalized.includes("vorbis")) return "ogg";
  return null;
}

export function resolveTrackStreamFormat(track: QueueTrackInput | null | undefined) {
  const direct =
    track?.streamFormat ||
    extensionFromPath(track?.finalPath) ||
    extensionFromPath(track?.src) ||
    extensionFromPath(track?.streamUrl) ||
    extensionFromPath(track?.preview_url);
  if (direct && STREAM_FORMATS.has(direct)) return direct;
  return qualityToFormat(track?.quality);
}

function usesTrackArtwork(track: QueueTrackInput) {
  if (track?.artworkSource) return track.artworkSource === "track";
  return String(track?.artwork || "").includes("/library/artwork/track/");
}

export function normalizeQueueTrack(track: QueueTrackInput, overrides: QueueTrackInput = {}) {
  const id = String(track?.id ?? track?.trackId ?? track?.mbid ?? overrides.id ?? "");
  const rawSrc = track?.src ?? track?.streamUrl ?? track?.preview_url ?? "";
  const src = rawSrc.startsWith("/api/") ? resolveApiPath(rawSrc) : rawSrc;
  const artwork = track?.artwork ?? track?.artworkUrl ?? overrides.artwork ?? null;
  const artworkSource =
    track?.artworkSource ??
    overrides.artworkSource ??
    (String(artwork || "").includes("/library/artwork/track/") ? "track" : null);
  const merged = {
    id: id || `track-${crypto.randomUUID()}`,
    title: track?.title ?? track?.trackName ?? track?.name ?? "Unknown Track",
    artist: track?.artist ?? track?.artistName ?? overrides.artist ?? "",
    album: track?.album ?? track?.albumName ?? overrides.album ?? "",
    artwork,
    artworkSource,
    src,
    streamFormat: resolveTrackStreamFormat(track),
    quality: track?.quality ?? overrides.quality ?? null,
    finalPath: track?.finalPath ?? overrides.finalPath ?? null,
    durationMs: track?.durationMs ?? overrides.durationMs ?? null,
    recordHistory: track?.recordHistory === true || overrides.recordHistory === true,
    isPreview: track?.isPreview === true || overrides.isPreview === true,
    download: track?.download,
    trackMbid: track?.trackMbid ?? overrides.trackMbid ?? null,
    libraryTrackId: track?.libraryTrackId ?? null,
    libraryAlbumId: track?.libraryAlbumId ?? null,
    libraryArtistId: track?.libraryArtistId ?? null,
    favoriteId: track?.favoriteId ?? null,
    ...overrides,
  };
  return {
    ...merged,
    artistMbid:
      String(merged.artistMbid ?? track?.artistMbid ?? track?.artistId ?? "").trim() || null,
    albumMbid:
      String(
        merged.albumMbid ?? track?.albumMbid ?? track?.releaseGroupMbid ?? track?.albumId ?? "",
      ).trim() || null,
    trackMbid: String(merged.trackMbid ?? "").trim() || null,
    recordHistory: merged.recordHistory === true,
  };
}

type QueueTrack = ReturnType<typeof normalizeQueueTrack>;

export const normalizeStreamQueueTrack = ({
  streamPath,
  artworkUrl,
  ...track
}: QueueTrackInput & { streamPath: string; artworkUrl?: string | null }) =>
  normalizeQueueTrack({
    ...track,
    src: buildAuthenticatedApiUrl(streamPath),
    artwork: resolveAuthenticatedApiAssetUrl(artworkUrl),
    recordHistory: true,
  });

export function normalizePlaylistQueueTrack(
  track: QueueTrackInput,
  overrides: QueueTrackInput = {},
) {
  return normalizeQueueTrack(
    {
      id: track.id,
      title: track.trackName,
      artist: track.artistName,
      album: track.albumName,
      artwork: track.artworkUrl || track.coverUrl || null,
      artworkSource: track.customArtworkUrl ? "track" : "album",
      src: track.streamUrl,
      finalPath: track.finalPath,
      streamFormat: track.streamFormat,
      artistMbid: track.artistMbid,
      albumMbid: track.albumMbid,
      trackMbid: track.trackMbid || track.mbid,
      durationMs: track.durationMs,
      libraryTrackId: track.libraryTrackId,
      libraryAlbumId: track.libraryAlbumId,
      favoriteId: track.favoriteId,
      recordHistory: track?.recordHistory !== false,
      isPreview: track.isPreview,
    },
    overrides,
  );
}

export function normalizePreviewTrack(
  track: QueueTrackInput,
  artistName: string | null | undefined,
  overrides: QueueTrackInput = {},
) {
  return normalizeQueueTrack(
    {
      id: track?.id ?? track?.mbid,
      title: track?.title,
      artist: artistName,
      src: resolveAuthenticatedApiAssetUrl(track?.preview_url),
      isPreview: true,
      artwork: resolveAuthenticatedApiAssetUrl(track?.artwork ?? track?.artworkUrl),
      quality: track?.quality,
      artistMbid: track?.artistMbid ?? track?.artistId,
      album: track?.album ?? track?.albumName,
      albumMbid: track?.albumMbid ?? track?.releaseGroupMbid,
      trackMbid: track?.trackMbid ?? track?.mbid,
      durationMs: track?.durationMs ?? track?.duration_ms,
    },
    overrides,
  );
}

export type QueueEntry = QueueTrack & { entryId: string; queueSource?: QueueSource | null };

export function radioSeedFor(
  tracks: Pick<QueueTrack, "libraryTrackId" | "artist" | "artistMbid">[],
): RadioSeed {
  const trackIds = tracks.flatMap((track) =>
    track.libraryTrackId == null ? [] : [String(track.libraryTrackId)],
  );
  const artists = tracks.flatMap((track) =>
    track.libraryTrackId == null && track.artist
      ? [{ mbid: track.artistMbid, name: track.artist }]
      : [],
  );
  return { trackIds: [...new Set(trackIds)], artists };
}

const endStation = <T extends QueueSource | null | undefined>(source: T) =>
  source?.seed || source?.libraryQueue
    ? {
        type: source.type,
        id: source.id,
        label: source.label,
        ...(source.href !== undefined && { href: source.href }),
      }
    : source;

export const isAutoplayEntry = (entry: Pick<QueueEntry, "queueSource">) =>
  entry.queueSource?.type === AUTOPLAY_SOURCE.type;

export type QueueState = {
  queue: QueueEntry[];
  currentIndex: number;
  source: QueueSource | null;
  error: string | null;
  isShuffleEnabled: boolean;
  playbackOrder: number[];
  repeatMode: RepeatMode;
  autoplay: boolean;
  queueRevision: number;
  nextEntryId: number;
};

export type ArtworkTarget = {
  id?: string | number | null;
  libraryTrackId?: string | number | null;
  libraryAlbumId?: string | number | null;
};

export type QueueAction =
  | {
      type: "PLAY_QUEUE";
      tracks: QueueTrack[];
      startTrackId?: string | number | null;
      shuffle?: boolean;
      source?: QueueSource | null;
    }
  | { type: "SET_ALBUM_ARTWORK"; albumMbid: string | number; artwork: string }
  | {
      type: "UPDATE_ARTWORK";
      target?: ArtworkTarget;
      artwork?: string | null;
      artworkSource?: string | null;
    }
  | { type: "SKIP_TO"; index: number }
  | { type: "NEXT" }
  | { type: "REPLAY" }
  | { type: "PREVIOUS" }
  | {
      type: "INSERT_TRACKS";
      tracks: (QueueTrack & { queueSource?: QueueSource | null })[];
      position: "next" | "end";
      source?: QueueSource | null;
    }
  | {
      type: "EXTEND_QUEUE";
      tracks: (QueueTrack & { queueSource?: QueueSource | null })[];
      source?: QueueSource | null;
    }
  | {
      type: "REPLACE_LIBRARY_UPCOMING";
      tracks: (QueueTrack & { queueSource?: QueueSource | null })[];
      source?: QueueSource | null;
    }
  | { type: "REMOVE_AUTOPLAY" }
  | { type: "REMOVE_ENTRY"; entryId: string }
  | { type: "REMOVE_MISSING"; entryId: string; autoplay: boolean }
  | { type: "REORDER_UPCOMING"; entryIds: string[] }
  | { type: "CLEAR_UPCOMING" }
  | {
      type: "RESTORE_ORDER";
      queue: QueueEntry[];
      playbackOrder: number[];
      isShuffleEnabled: boolean;
      source?: QueueSource | null;
    }
  | {
      type: "RESTORE_QUEUE";
      queue: QueueTrack[];
      playbackOrder: number[];
      currentIndex: number;
      source?: QueueSource | null;
      isShuffleEnabled?: boolean;
      repeatMode?: RepeatMode;
      autoplay?: boolean;
    }
  | { type: "SET_ERROR"; error: string }
  | { type: "CLEAR_ERROR" }
  | { type: "SET_SHUFFLE"; enabled: boolean }
  | { type: "TOGGLE_REPEAT" }
  | { type: "CLEAR_QUEUE" };

const RESTART_THRESHOLD_SECONDS = 3;
const NEXT_REPEAT_MODE: Record<RepeatMode, RepeatMode> = { off: "all", all: "one", one: "off" };

function buildPlaybackOrder(
  trackCount: number,
  shuffled: boolean,
  firstQueueIndex: number | null | undefined,
) {
  const indices = Array.from({ length: trackCount }, (_, index) => index);
  if (!shuffled) return indices;
  if (firstQueueIndex == null) return shuffle(indices);
  return [firstQueueIndex, ...shuffle(indices.filter((index) => index !== firstQueueIndex))];
}

function withEntryIds(
  state: Pick<QueueState, "nextEntryId">,
  tracks: QueueTrack[],
): [QueueEntry[], number] {
  let nextEntryId = state.nextEntryId ?? 0;
  const entries = tracks.map((track) => ({ ...track, entryId: `q${nextEntryId++}` }));
  return [entries, nextEntryId];
}

function entryAt(state: QueueState, position: number) {
  const queueIndex = state.playbackOrder[position];
  return queueIndex === undefined ? undefined : state.queue[queueIndex];
}

function playbackEntries(state: QueueState) {
  return state.playbackOrder.flatMap((queueIndex) => {
    const entry = state.queue[queueIndex];
    return entry ? [entry] : [];
  });
}

function currentEntryId(state: QueueState) {
  return entryAt(state, state.currentIndex)?.entryId ?? null;
}

function upcomingPositions(state: QueueState) {
  if (state.currentIndex < 0) return [];
  const positions: number[] = [];
  for (let index = state.currentIndex + 1; index < state.playbackOrder.length; index += 1) {
    positions.push(index);
  }
  if (state.repeatMode === "all") {
    for (let index = 0; index < state.currentIndex; index += 1) positions.push(index);
  }
  return positions;
}

export function getUpcomingTracks(state: QueueState) {
  return upcomingPositions(state).flatMap((index) => {
    const track = entryAt(state, index);
    return track ? [{ index, track }] : [];
  });
}

function arrange(state: QueueState, queue: QueueEntry[], playback: QueueEntry[]) {
  const current = currentEntryId(state);
  const naturalQueue = state.isShuffleEnabled ? queue : playback;
  const queueIndexById = new Map(naturalQueue.map((track, index) => [track.entryId, index]));
  return {
    ...state,
    queue: naturalQueue,
    playbackOrder: playback.map((track) => queueIndexById.get(track.entryId)!),
    currentIndex: playback.findIndex((track) => track.entryId === current),
  };
}

function withoutUpcoming(state: QueueState, matches: (entry: QueueEntry) => boolean) {
  const order = playbackEntries(state);
  const removed = new Set(
    upcomingPositions(state).flatMap((index) => {
      const entry = order[index];
      return entry && matches(entry) ? [entry.entryId] : [];
    }),
  );
  if (removed.size === 0) return state;
  const keep = (track: QueueEntry) => !removed.has(track.entryId);
  return arrange(state, state.queue.filter(keep), order.filter(keep));
}

function firstAutoplayAt(entries: QueueEntry[], from: number) {
  const index = entries.findIndex((entry, at) => at >= from && isAutoplayEntry(entry));
  return index < 0 ? entries.length : index;
}

function playAt(state: QueueState, index: number, autoplay: boolean): QueueState {
  return {
    ...state,
    currentIndex: index,
    autoplay,
    error: null,
    queueRevision: state.queueRevision + 1,
  };
}

function shuffleFrom(state: QueueState, enabled: boolean): QueueState {
  const currentQueueIndex = state.playbackOrder[state.currentIndex];
  if (currentQueueIndex === undefined) return { ...state, isShuffleEnabled: enabled };
  return {
    ...state,
    isShuffleEnabled: enabled,
    playbackOrder: buildPlaybackOrder(state.queue.length, enabled, currentQueueIndex),
    currentIndex: enabled ? 0 : currentQueueIndex,
  };
}

export const initialQueueState: QueueState = {
  queue: [],
  currentIndex: -1,
  source: null,
  error: null,
  isShuffleEnabled: false,
  playbackOrder: [],
  repeatMode: "off",
  autoplay: true,
  queueRevision: 0,
  nextEntryId: 0,
};

export function shouldRestartTrack(
  state: Pick<QueueState, "currentIndex" | "repeatMode">,
  position: number,
) {
  return (
    position > RESTART_THRESHOLD_SECONDS || (state.currentIndex <= 0 && state.repeatMode !== "all")
  );
}

export function queueReducer(state: QueueState, action: QueueAction): QueueState {
  switch (action.type) {
    case "PLAY_QUEUE": {
      const { tracks, startTrackId, source } = action;
      if (!Array.isArray(tracks) || tracks.length === 0) return state;
      const shuffle = action.shuffle === true || state.isShuffleEnabled;
      const startQueueIndex =
        startTrackId == null
          ? -1
          : tracks.findIndex((track) => String(track.id) === String(startTrackId));
      const firstQueueIndex =
        startQueueIndex >= 0 ? startQueueIndex : action.shuffle === true ? null : 0;
      const playbackOrder = buildPlaybackOrder(tracks.length, shuffle, firstQueueIndex);
      const [queue, nextEntryId] = withEntryIds(state, tracks);
      return playAt(
        {
          ...state,
          queue,
          nextEntryId,
          playbackOrder,
          source: source ?? null,
          isShuffleEnabled: shuffle,
        },
        shuffle ? 0 : (firstQueueIndex ?? 0),
        true,
      );
    }
    case "SET_ALBUM_ARTWORK": {
      let changed = false;
      const queue = state.queue.map((track) => {
        if (track.artwork || track.albumMbid !== action.albumMbid) return track;
        changed = true;
        return { ...track, artwork: action.artwork };
      });
      return changed ? { ...state, queue } : state;
    }
    case "UPDATE_ARTWORK": {
      const target = action.target || {};
      const matches = (track: QueueEntry) => {
        if (target.libraryTrackId != null) {
          return String(track.libraryTrackId ?? "") === String(target.libraryTrackId);
        }
        if (target.libraryAlbumId != null) {
          return (
            !usesTrackArtwork(track) &&
            String(track.libraryAlbumId ?? "") === String(target.libraryAlbumId)
          );
        }
        return target.id != null && String(track.id) === String(target.id);
      };
      let changed = false;
      const artwork = action.artwork || null;
      const queue = state.queue.map((track) => {
        if (!matches(track) || track.artwork === artwork) return track;
        changed = true;
        return {
          ...track,
          artwork,
          artworkSource: action.artworkSource ?? track.artworkSource ?? null,
        };
      });
      return changed ? { ...state, queue } : state;
    }
    case "SKIP_TO":
      if (action.index < 0 || action.index >= state.playbackOrder.length) return state;
      return playAt(state, action.index, true);
    case "NEXT": {
      if (state.queue.length === 0) return state;
      const nextIndex = state.currentIndex + 1;
      if (nextIndex < state.playbackOrder.length) return playAt(state, nextIndex, true);
      return playAt(state, 0, state.repeatMode === "all");
    }
    case "REPLAY":
      if (state.currentIndex < 0) return state;
      return playAt(state, state.currentIndex, true);
    case "PREVIOUS": {
      if (state.queue.length === 0) return state;
      if (state.currentIndex > 0) return playAt(state, state.currentIndex - 1, true);
      if (state.repeatMode === "all") return playAt(state, state.playbackOrder.length - 1, true);
      return state;
    }
    case "INSERT_TRACKS": {
      const tracks = Array.isArray(action.tracks) ? action.tracks : [];
      if (tracks.length === 0) return state;
      if (state.currentIndex < 0 || state.queue.length === 0) {
        return queueReducer(state, { type: "PLAY_QUEUE", tracks, source: action.source ?? null });
      }
      const [entries, nextEntryId] = withEntryIds(state, tracks);
      const order = playbackEntries(state);
      const next = action.position === "next";
      const currentQueueAt =
        state.queue.findIndex((track) => track.entryId === currentEntryId(state)) + 1;
      const playbackAt = next
        ? state.currentIndex + 1
        : firstAutoplayAt(order, state.currentIndex + 1);
      const queueAt = next ? currentQueueAt : firstAutoplayAt(state.queue, currentQueueAt);
      return {
        ...arrange(
          state,
          [...state.queue.slice(0, queueAt), ...entries, ...state.queue.slice(queueAt)],
          [...order.slice(0, playbackAt), ...entries, ...order.slice(playbackAt)],
        ),
        nextEntryId,
      };
    }
    case "EXTEND_QUEUE": {
      const tracks =
        state.repeatMode === "off"
          ? action.tracks
          : action.tracks.filter((track) => !isAutoplayEntry(track));
      if (tracks.length === 0 || state.currentIndex < 0) return state;
      const [entries, nextEntryId] = withEntryIds(state, tracks);
      return {
        ...arrange(state, [...state.queue, ...entries], [...playbackEntries(state), ...entries]),
        ...(action.source !== undefined && { source: action.source }),
        nextEntryId,
      };
    }
    case "REPLACE_LIBRARY_UPCOMING": {
      if (state.currentIndex < 0 || !state.isShuffleEnabled) return state;
      const current = entryAt(state, state.currentIndex);
      if (!current) return state;
      const incoming = action.tracks.filter((track) => String(track.id) !== String(current.id));
      const trimmed = withoutUpcoming(
        state,
        (entry) =>
          isAutoplayEntry(entry) ||
          (entry.queueSource === undefined ? state.source : entry.queueSource)?.libraryQueue !=
            null,
      );
      const [entries, nextEntryId] = withEntryIds(trimmed, incoming);
      return {
        ...arrange(
          trimmed,
          [...trimmed.queue, ...entries],
          [...playbackEntries(trimmed), ...entries],
        ),
        source: action.source ?? trimmed.source,
        nextEntryId,
      };
    }
    case "REMOVE_AUTOPLAY":
      return withoutUpcoming(state, isAutoplayEntry);
    case "REMOVE_ENTRY": {
      if (!action.entryId || action.entryId === currentEntryId(state)) return state;
      if (!state.queue.some((track) => track.entryId === action.entryId)) return state;
      const keep = (track: QueueEntry) => track.entryId !== action.entryId;
      return arrange(state, state.queue.filter(keep), playbackEntries(state).filter(keep));
    }
    case "REMOVE_MISSING": {
      const order = playbackEntries(state);
      const at = order.findIndex((track) => track.entryId === action.entryId);
      if (at < 0) return state;
      if (at !== state.currentIndex) {
        return queueReducer(state, { type: "REMOVE_ENTRY", entryId: action.entryId });
      }
      const keep = (track: QueueEntry) => track.entryId !== action.entryId;
      const playback = order.filter(keep);
      if (playback.length === 0) return queueReducer(state, { type: "CLEAR_QUEUE" });
      const wraps = at >= playback.length;
      return playAt(
        arrange(state, state.queue.filter(keep), playback),
        wraps ? 0 : at,
        action.autoplay && (!wraps || state.repeatMode === "all"),
      );
    }
    case "REORDER_UPCOMING": {
      const order = playbackEntries(state);
      const current = order[state.currentIndex];
      if (!current) return state;
      const upcoming = upcomingPositions(state).flatMap((index) => order[index] ?? []);
      const upcomingById = new Map(upcoming.map((track) => [track.entryId, track]));
      const entryIds = Array.isArray(action.entryIds) ? action.entryIds : [];
      if (
        entryIds.length !== upcoming.length ||
        new Set(entryIds).size !== entryIds.length ||
        !entryIds.every((entryId) => upcomingById.has(entryId))
      ) {
        return state;
      }
      const history = state.repeatMode === "all" ? [] : order.slice(0, state.currentIndex);
      return arrange(state, state.queue, [
        ...history,
        current,
        ...entryIds.map((entryId) => upcomingById.get(entryId)!),
      ]);
    }
    case "CLEAR_UPCOMING": {
      const cleared = withoutUpcoming(state, (entry) => !isAutoplayEntry(entry));
      return {
        ...cleared,
        source: endStation(cleared.source),
        queue: cleared.queue.map((entry) =>
          entry.queueSource?.seed || entry.queueSource?.libraryQueue
            ? { ...entry, queueSource: endStation(entry.queueSource) }
            : entry,
        ),
      };
    }
    case "RESTORE_ORDER": {
      const current = currentEntryId(state);
      const { queue, playbackOrder, isShuffleEnabled, source } = action;
      const currentIndex = playbackOrder.findIndex(
        (queueIndex) => queue[queueIndex]?.entryId === current,
      );
      if (current == null || currentIndex < 0) return state;
      return {
        ...state,
        queue,
        playbackOrder,
        isShuffleEnabled,
        currentIndex,
        ...(source !== undefined && { source }),
      };
    }
    case "RESTORE_QUEUE": {
      if (state.currentIndex >= 0 || !Array.isArray(action.queue) || action.queue.length === 0) {
        return state;
      }
      const [queue, nextEntryId] = withEntryIds(state, action.queue);
      return playAt(
        {
          ...state,
          queue,
          nextEntryId,
          playbackOrder: action.playbackOrder,
          source: action.source ?? null,
          isShuffleEnabled: action.isShuffleEnabled === true,
          repeatMode: action.repeatMode ?? state.repeatMode,
        },
        action.currentIndex,
        action.autoplay === true,
      );
    }
    case "SET_ERROR":
      return { ...state, error: action.error };
    case "CLEAR_ERROR":
      return { ...state, error: null };
    case "SET_SHUFFLE": {
      if (state.queue.length === 0 || state.currentIndex < 0) {
        return { ...state, isShuffleEnabled: action.enabled };
      }
      return shuffleFrom(withoutUpcoming(state, isAutoplayEntry), action.enabled);
    }
    case "TOGGLE_REPEAT": {
      const repeatMode = NEXT_REPEAT_MODE[state.repeatMode];
      const next = repeatMode === "off" ? state : withoutUpcoming(state, isAutoplayEntry);
      return { ...next, repeatMode };
    }
    case "CLEAR_QUEUE":
      return {
        ...initialQueueState,
        isShuffleEnabled: state.isShuffleEnabled,
        repeatMode: state.repeatMode,
        queueRevision: state.queueRevision + 1,
        nextEntryId: state.nextEntryId,
      };
    default:
      return state;
  }
}
