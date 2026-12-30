import { clipUrl, isFullSong } from "./previewPlayback.ts";
import { REPEAT_MODES, type ConnectRepeatMode } from "../../../lib/playerConnect.ts";
import { playlistSourceIdentity, type BrowseProvider } from "../../../lib/browsePlaylists.ts";
import { browsePlaylistPath, playlistPath } from "../navigation/playlistPaths.ts";
import type { InferRequestType } from "hono/client";
import {
  buildAuthenticatedApiUrl,
  resolveApiPath,
  resolveAuthenticatedApiAssetUrl,
} from "./api/core.ts";
import type { libraryRadioClient } from "./api/clients/libraryRadio.ts";
import type { libraryTracksClient } from "./api/clients/libraryTracks.ts";
import { isPlaylistPreview, type PlaylistTrackStatus } from "./trackAvailability.ts";
import type { LibraryTrack } from "./libraryPageData.ts";
import { shuffle } from "../../../lib/shuffle.ts";
import type { buildStaticPlaylistTrackPayload } from "./staticPlaylists.ts";

const STREAM_FORMATS = new Set(["mp3", "mpeg", "m4a", "mp4", "aac", "flac", "ogg", "oga", "wav"]);

export type RadioSeed = Omit<
  InferRequestType<typeof libraryRadioClient.radio.$post>["json"],
  "exclude" | "limit"
>;

type LibraryQueueFilter = Omit<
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
  if (!source) return { type: "page", id: href, href };
  return source.href ? source : { ...source, href };
}

export function withTrackParam(href: string, trackId: string | number) {
  const url = new URL(href, "http://aurral.local");
  url.searchParams.set("track", String(trackId));
  return url.pathname + url.search;
}

export type RepeatMode = ConnectRepeatMode;

export function withoutSmartShuffle(source: QueueSource | null) {
  if (source?.type !== "smart-shuffle") return source;
  return source.href ? withOrigin(null, source.href) : null;
}

export function repeatsTrack(mode: RepeatMode) {
  return mode === "one" || mode === "smart";
}

export function trackEnded(mode: RepeatMode) {
  return repeatsTrack(mode) ? "REPLAY" : "NEXT";
}

export type QueueTrackInput = {
  entryId?: string | null;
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
  if (!track) return null;
  const direct =
    track.streamFormat ||
    extensionFromPath(track.finalPath) ||
    extensionFromPath(track.src) ||
    extensionFromPath(track.streamUrl) ||
    extensionFromPath(track.preview_url);
  if (direct && STREAM_FORMATS.has(direct)) return direct;
  return qualityToFormat(track.quality);
}

function usesTrackArtwork(track: QueueTrackInput) {
  if (track.artworkSource) return track.artworkSource === "track";
  return String(track.artwork || "").includes("/library/artwork/track/");
}

function firstDefined<T>(...values: (T | null | undefined)[]): T | null {
  for (const value of values) {
    if (value != null) return value;
  }
  return null;
}

function trimmedOrNull(...values: unknown[]) {
  const value = firstDefined(...values);
  if (value == null) return null;
  const trimmed = String(value).trim();
  return trimmed || null;
}

function resolveQueueTrackArtwork(track: QueueTrackInput, overrides: QueueTrackInput) {
  const artwork = firstDefined(track.artwork, track.artworkUrl, overrides.artwork);
  const inferredSource = String(artwork || "").includes("/library/artwork/track/") ? "track" : null;
  return {
    artwork,
    artworkSource: firstDefined(track.artworkSource, overrides.artworkSource, inferredSource),
  };
}

function buildQueueTrackIds(
  track: QueueTrackInput,
  merged: {
    artistMbid?: string | number | null;
    albumMbid?: string | number | null;
    trackMbid?: string | null;
  },
) {
  return {
    artistMbid: trimmedOrNull(merged.artistMbid, track.artistMbid, track.artistId),
    albumMbid: trimmedOrNull(
      merged.albumMbid,
      track.albumMbid,
      track.releaseGroupMbid,
      track.albumId,
    ),
    trackMbid: trimmedOrNull(merged.trackMbid),
  };
}

function buildQueueTrackLibraryRefs(track: QueueTrackInput) {
  return {
    libraryTrackId: track.libraryTrackId ?? null,
    libraryAlbumId: track.libraryAlbumId ?? null,
    libraryArtistId: track.libraryArtistId ?? null,
    favoriteId: track.favoriteId ?? null,
  };
}

export function normalizeQueueTrack(track: QueueTrackInput, overrides: QueueTrackInput = {}) {
  const id = String(firstDefined(track.id, track.trackId, track.mbid, overrides.id) ?? "");
  const rawSrc = firstDefined(track.src, track.streamUrl, track.preview_url) ?? "";
  const src = rawSrc.startsWith("/api/") ? resolveApiPath(rawSrc) : rawSrc;
  const merged = {
    entryId: trimmedOrNull(track.entryId, overrides.entryId) ?? undefined,
    id: id || `track-${crypto.randomUUID()}`,
    title: firstDefined(track.title, track.trackName, track.name) ?? "Unknown Track",
    artist: firstDefined(track.artist, track.artistName, overrides.artist) ?? "",
    album: firstDefined(track.album, track.albumName, overrides.album) ?? "",
    ...resolveQueueTrackArtwork(track, overrides),
    src,
    streamFormat: resolveTrackStreamFormat(track),
    quality: firstDefined(track.quality, overrides.quality),
    finalPath: firstDefined(track.finalPath, overrides.finalPath),
    durationMs: firstDefined(track.durationMs, overrides.durationMs),
    recordHistory: track.recordHistory === true || overrides.recordHistory === true,
    isPreview: track.isPreview === true || overrides.isPreview === true,
    download: track.download,
    trackMbid: firstDefined(track.trackMbid, overrides.trackMbid),
    ...buildQueueTrackLibraryRefs(track),
    ...overrides,
  };
  return {
    ...merged,
    ...buildQueueTrackIds(track, merged),
    recordHistory: merged.recordHistory === true,
  };
}

export type QueueTrack = ReturnType<typeof normalizeQueueTrack>;

export function playbackSubtitle(
  track: QueueTrack | null,
  ...parts: (string | null | undefined)[]
) {
  return [track?.isPreview ? "Preview" : "", ...parts].filter(Boolean).join(" · ");
}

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

/** Mixes the songs in evenly, so 5 in a list of 20 come after every fourth. */
export function spreadThrough<T>(tracks: T[], songs: T[]) {
  const total = tracks.length + songs.length;
  const rest = [...tracks];
  const mixed: T[] = [];
  for (const [index, song] of songs.entries()) {
    const position = Math.floor(((index + 1) * total) / songs.length) - 1;
    mixed.push(...rest.splice(0, position - mixed.length), song);
  }
  return [...mixed, ...rest];
}

export type PlaylistOrigin = { provider: BrowseProvider; id: string };

export function playlistPlaybackSource(
  playlist: { id: string; name: string; provider?: BrowseProvider; recordHistory?: boolean },
  catalog?: PlaylistOrigin | null,
) {
  const origin = catalog ?? playlist;
  return {
    ...playlistSourceIdentity(origin),
    label: playlist.name,
    href: origin.provider
      ? browsePlaylistPath(origin.provider, origin.id)
      : playlistPath(playlist.id),
    recordHistory: playlist.recordHistory !== false,
  };
}

function sameRecording(track: QueueTrackInput, current: QueueTrack) {
  if (track.trackMbid && current.trackMbid) return track.trackMbid === current.trackMbid;
  return (
    current.artist !== "" &&
    (track.artist ?? track.artistName) === current.artist &&
    (track.title ?? track.trackName) === current.title &&
    (track.album ?? track.albumName ?? "") === current.album
  );
}

type DownloadPlayer = {
  currentTrack: QueueTrack | null;
  currentIndex: number;
  isPlaying: boolean;
  isStarting: boolean;
};

export function downloadPlaybackAction(track: QueueTrackInput, player: DownloadPlayer) {
  const { currentTrack, currentIndex, isPlaying, isStarting } = player;
  if (!currentTrack || currentIndex < 0 || !(isPlaying || isStarting)) return "play";
  if (!sameRecording(track, currentTrack)) return "queue";
  return currentTrack.isPreview ? "play" : null;
}

export function canFinishDownloadPlayback(
  request: { mode: "play" | "queue"; track: QueueTrackInput },
  start: { entryId: string | null; playing: boolean },
  player: DownloadPlayer,
) {
  if (request.mode === "queue") {
    return player.currentIndex >= 0 && downloadPlaybackAction(request.track, player) !== null;
  }
  return (
    start.entryId === (player.currentTrack?.entryId ?? null) &&
    start.playing === (player.isPlaying || player.isStarting)
  );
}

export function findPlaybackTrack<T extends QueueTrackInput & { status?: PlaylistTrackStatus }>(
  tracks: readonly T[],
  current: QueueTrack | null,
) {
  if (!current) return;
  const exact = tracks.find((track) => String(track.id) === current.id);
  if (exact) return isPlaylistPreview(exact) === current.isPreview ? exact : undefined;
  if (current.isPreview)
    return tracks.find((track) => isPlaylistPreview(track) && sameRecording(track, current));
  if (current.libraryTrackId == null) return;
  const libraryId = String(current.libraryTrackId);
  return tracks.find(
    (track) => !isPlaylistPreview(track) && String(track.libraryTrackId) === libraryId,
  );
}

export function normalizePlaylistQueueTrack(
  track: QueueTrackInput & { status?: PlaylistTrackStatus },
  { recordHistory = track.recordHistory !== false } = {},
) {
  const isPreview = isPlaylistPreview(track);
  return normalizeQueueTrack({
    id: track.id,
    title: track.trackName,
    artist: track.artistName,
    album: track.albumName,
    artwork: track.artworkUrl || track.coverUrl || null,
    artworkSource: track.customArtworkUrl ? "track" : "album",
    src: track.streamUrl,
    finalPath: track.finalPath,
    streamFormat: track.status === "saved" ? "mp3" : track.streamFormat,
    artistMbid: track.artistMbid,
    albumMbid: track.albumMbid,
    trackMbid: track.trackMbid || track.mbid,
    durationMs: track.durationMs,
    libraryTrackId: track.libraryTrackId,
    libraryAlbumId: track.libraryAlbumId,
    libraryArtistId: track.libraryArtistId,
    favoriteId: track.favoriteId,
    recordHistory,
    isPreview,
  });
}

export function normalizePreviewTrack(
  track: QueueTrackInput,
  artistName: string | null | undefined,
  overrides: QueueTrackInput = {},
) {
  const album = track.album ?? track.albumName;
  const durationMs = track.durationMs ?? track.duration_ms;
  return normalizeQueueTrack(
    {
      id: track.id ?? track.mbid,
      title: track.title,
      artist: artistName,
      src: clipUrl(
        track.preview_url,
        artistName,
        track.title,
        durationMs ?? overrides.durationMs,
        album ?? overrides.album,
      ),
      isPreview: true,
      recordHistory: true,
      artwork: resolveAuthenticatedApiAssetUrl(track.artwork ?? track.artworkUrl),
      quality: track.quality,
      artistMbid: track.artistMbid ?? track.artistId,
      album,
      albumMbid: track.albumMbid ?? track.releaseGroupMbid,
      trackMbid: track.trackMbid ?? track.mbid,
      durationMs,
    },
    overrides,
  );
}

export type QueueEntry = QueueTrack & {
  entryId: string;
  queueSource?: QueueSource | null;
  /** Added with Play next or Add to queue, so it plays before the rest of what's playing. */
  queued?: boolean;
};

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
  missingStreak: number;
};

export type ArtworkTarget = {
  id?: string | number | null;
  libraryTrackId?: string | number | null;
  libraryAlbumId?: string | number | null;
};

export type QueueAction =
  | { type: "PLAY_DOWNLOADED"; track: QueueTrack; fromEntryId: string | null }
  | { type: "PROMOTE_PREVIEW"; entryId: string; track: QueueTrack }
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
  | {
      type: "RESOLVE_QUEUE";
      tracks: (QueueTrack | null | undefined)[];
    }
  | { type: "SET_ERROR"; error: string }
  | { type: "CLEAR_ERROR" }
  | { type: "SET_SHUFFLE"; enabled: boolean }
  | { type: "TOGGLE_REPEAT" }
  | { type: "CLEAR_QUEUE" };

const RESTART_THRESHOLD_SECONDS = 3;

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
  let nextEntryId = state.nextEntryId;
  const entries = tracks.map((track) => ({
    ...track,
    entryId: track.entryId || `q${nextEntryId++}`,
  }));
  return [entries, nextEntryId];
}

function entryAt(state: Pick<QueueState, "queue" | "playbackOrder">, position: number) {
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

function upcomingPositions(
  state: Pick<QueueState, "currentIndex" | "playbackOrder" | "repeatMode">,
) {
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

export function getUpcomingTracks(
  state: Pick<QueueState, "queue" | "currentIndex" | "playbackOrder" | "repeatMode">,
) {
  return upcomingPositions(state).flatMap((index) => {
    const track = entryAt(state, index);
    return track ? [{ index, track }] : [];
  });
}

function arrange(state: QueueState, queue: QueueEntry[], playback: QueueEntry[]) {
  const current = currentEntryId(state);
  const naturalQueue = state.isShuffleEnabled ? queue : playback;
  const queueIndexById = new Map(naturalQueue.map((track, index) => [track.entryId, index]));
  const playbackOrder = playback.flatMap((track) => {
    const idx = queueIndexById.get(track.entryId);
    return idx === undefined ? [] : [idx];
  });
  return {
    ...state,
    queue: naturalQueue,
    playbackOrder,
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

function queuedRunEnd(entries: QueueEntry[], from: number) {
  const index = entries.findIndex((entry, at) => at >= from && !entry.queued);
  return index < 0 ? entries.length : index;
}

function playAt(
  state: QueueState,
  index: number,
  autoplay: boolean,
  missingStreak = 0,
): QueueState {
  return {
    ...state,
    currentIndex: index,
    autoplay,
    error: null,
    queueRevision: state.queueRevision + 1,
    missingStreak,
  };
}

function shuffleFrom(state: QueueState, enabled: boolean): QueueState {
  const currentQueueIndex = state.playbackOrder[state.currentIndex];
  if (currentQueueIndex === undefined) return { ...state, isShuffleEnabled: enabled };
  const order = playbackEntries(state);
  const next = state.currentIndex + 1;
  const queued = new Set(order.slice(next, queuedRunEnd(order, next)));
  const reordered = buildPlaybackOrder(state.queue.length, enabled, currentQueueIndex)
    .flatMap((index) => state.queue[index] ?? [])
    .filter((entry) => !queued.has(entry));
  const currentAt = reordered.findIndex((entry) => entry.entryId === currentEntryId(state));
  return arrange({ ...state, isShuffleEnabled: enabled }, state.queue, [
    ...reordered.slice(0, currentAt + 1),
    ...queued,
    ...reordered.slice(currentAt + 1),
  ]);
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
  missingStreak: 0,
};

export function shouldRestartTrack(
  state: Pick<QueueState, "currentIndex" | "repeatMode">,
  position: number,
) {
  return (
    position > RESTART_THRESHOLD_SECONDS || (state.currentIndex <= 0 && state.repeatMode !== "all")
  );
}

function firstTrackIndex(
  tracks: QueueTrack[],
  id: string | number | null | undefined,
  shuffle: boolean | undefined,
) {
  const index = id == null ? -1 : tracks.findIndex((track) => String(track.id) === String(id));
  if (index >= 0) return index;
  return shuffle ? null : 0;
}

function reducePlayQueue(
  state: QueueState,
  action: Extract<QueueAction, { type: "PLAY_QUEUE" }>,
): QueueState {
  const { startTrackId, source } = action;
  if (!Array.isArray(action.tracks) || action.tracks.length === 0) return state;
  const tracks = action.tracks;
  const shuffle =
    action.shuffle === true || (state.isShuffleEnabled && source?.type !== "song-bridge");
  const firstQueueIndex = firstTrackIndex(tracks, startTrackId, action.shuffle);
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

function reduceSetAlbumArtwork(
  state: QueueState,
  action: Extract<QueueAction, { type: "SET_ALBUM_ARTWORK" }>,
): QueueState {
  const updateState = { changed: false };
  const queue = state.queue.map((track) => {
    if (track.artwork || track.albumMbid !== action.albumMbid) return track;
    updateState.changed = true;
    return { ...track, artwork: action.artwork };
  });
  return updateState.changed ? { ...state, queue } : state;
}

function matchesArtworkTarget(track: QueueEntry, target: ArtworkTarget) {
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
}

function reduceUpdateArtwork(
  state: QueueState,
  action: Extract<QueueAction, { type: "UPDATE_ARTWORK" }>,
): QueueState {
  const target = action.target || {};
  const updateState = { changed: false };
  const artwork = action.artwork || null;
  const queue = state.queue.map((track) => {
    if (!matchesArtworkTarget(track, target) || track.artwork === artwork) return track;
    updateState.changed = true;
    return {
      ...track,
      artwork,
      artworkSource: action.artworkSource ?? track.artworkSource ?? null,
    };
  });
  return updateState.changed ? { ...state, queue } : state;
}

function reduceInsertTracks(
  state: QueueState,
  action: Extract<QueueAction, { type: "INSERT_TRACKS" }>,
): QueueState {
  const tracks = action.tracks.map((track) => ({ ...track, queued: true }));
  if (tracks.length === 0) return state;
  if (state.currentIndex < 0 || state.queue.length === 0) {
    return reducePlayQueue(state, { type: "PLAY_QUEUE", tracks, source: action.source ?? null });
  }
  const [entries, nextEntryId] = withEntryIds(state, tracks);
  const order = playbackEntries(state);
  const next = action.position === "next";
  const currentQueueAt =
    state.queue.findIndex((track) => track.entryId === currentEntryId(state)) + 1;
  const playbackAt = next ? state.currentIndex + 1 : queuedRunEnd(order, state.currentIndex + 1);
  const queueAt = next ? currentQueueAt : queuedRunEnd(state.queue, currentQueueAt);
  return {
    ...arrange(
      state,
      [...state.queue.slice(0, queueAt), ...entries, ...state.queue.slice(queueAt)],
      [...order.slice(0, playbackAt), ...entries, ...order.slice(playbackAt)],
    ),
    nextEntryId,
  };
}

function upgradedEntry(entry: QueueEntry, track: QueueTrack): QueueEntry {
  return {
    ...track,
    entryId: entry.entryId,
    ...(entry.queueSource !== undefined && { queueSource: entry.queueSource }),
    ...(entry.queued && { queued: true }),
    recordHistory: entry.recordHistory,
    isPreview: false,
    artwork: track.artwork ?? entry.artwork,
    download: track.download ?? entry.download,
    trackMbid: track.trackMbid ?? entry.trackMbid,
    favoriteId: track.favoriteId ?? entry.favoriteId,
  };
}

function reducePromotePreview(
  state: QueueState,
  { entryId, track }: Extract<QueueAction, { type: "PROMOTE_PREVIEW" }>,
): QueueState {
  if (!entryId || !track.src || track.isPreview) return state;
  const index = state.queue.findIndex((entry) => entry.entryId === entryId && entry.isPreview);
  if (index < 0) return state;
  const existing = state.queue[index];
  if (!existing) return state;
  const queue = state.queue.with(index, upgradedEntry(existing, track));
  return { ...state, queue };
}

function replaceCurrentWithDownloaded(state: QueueState, current: QueueEntry, track: QueueTrack) {
  const [entries, nextEntryId] = withEntryIds(state, [
    { ...track, ...(current.queueSource !== undefined && { queueSource: current.queueSource }) },
  ]);
  const replacement = entries[0];
  if (!replacement) return state;
  const queue = state.queue.map((item) => (item.entryId === current.entryId ? replacement : item));
  return playAt({ ...state, queue, nextEntryId }, state.currentIndex, true);
}

function replacesCurrentTrack(current: QueueEntry, track: QueueTrack) {
  return (
    current.isPreview ||
    (track.libraryTrackId != null &&
      String(current.libraryTrackId ?? "") === String(track.libraryTrackId))
  );
}

function reducePlayDownloaded(
  state: QueueState,
  { track, fromEntryId }: Extract<QueueAction, { type: "PLAY_DOWNLOADED" }>,
) {
  const current = entryAt(state, state.currentIndex);
  if ((current?.entryId ?? null) !== fromEntryId || !track.src || track.isPreview) return state;
  if (!current) return reducePlayQueue(state, { type: "PLAY_QUEUE", tracks: [track] });
  if (replacesCurrentTrack(current, track)) {
    return replaceCurrentWithDownloaded(state, current, track);
  }
  const queued = reduceInsertTracks(state, {
    type: "INSERT_TRACKS",
    tracks: [{ ...track, queueSource: null }],
    position: "next",
  });
  return playAt(queued, queued.currentIndex + 1, true);
}

function reduceExtendQueue(
  state: QueueState,
  action: Extract<QueueAction, { type: "EXTEND_QUEUE" }>,
): QueueState {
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

function reduceReplaceLibraryUpcoming(
  state: QueueState,
  action: Extract<QueueAction, { type: "REPLACE_LIBRARY_UPCOMING" }>,
): QueueState {
  if (state.currentIndex < 0 || !state.isShuffleEnabled) return state;
  const current = entryAt(state, state.currentIndex);
  if (!current) return state;
  const incoming = action.tracks.filter((track) => String(track.id) !== String(current.id));
  const trimmed = withoutUpcoming(
    state,
    (entry) =>
      isAutoplayEntry(entry) ||
      (entry.queueSource === undefined ? state.source : entry.queueSource)?.libraryQueue != null,
  );
  const [entries, nextEntryId] = withEntryIds(trimmed, incoming);
  return {
    ...arrange(trimmed, [...trimmed.queue, ...entries], [...playbackEntries(trimmed), ...entries]),
    source: action.source ?? trimmed.source,
    nextEntryId,
  };
}

function reduceRemoveEntry(
  state: QueueState,
  action: Extract<QueueAction, { type: "REMOVE_ENTRY" }>,
): QueueState {
  if (!action.entryId || action.entryId === currentEntryId(state)) return state;
  if (!state.queue.some((track) => track.entryId === action.entryId)) return state;
  const keep = (track: QueueEntry) => track.entryId !== action.entryId;
  return arrange(state, state.queue.filter(keep), playbackEntries(state).filter(keep));
}

const MISSING_PREVIEWS = 2;
// Radio skips new songs that can't play, but stops when YouTube plays none at all.
export const MISSING_FULL_SONGS = 6;

const missingLimit = (track: QueueEntry | undefined) =>
  track && isFullSong(track) ? MISSING_FULL_SONGS : MISSING_PREVIEWS;

export const skipsQuietly = (track: QueueEntry, { missingStreak }: QueueState) =>
  isFullSong(track) && missingStreak + 1 < MISSING_FULL_SONGS;

function reduceRemoveMissing(
  state: QueueState,
  action: Extract<QueueAction, { type: "REMOVE_MISSING" }>,
): QueueState {
  const order = playbackEntries(state);
  const at = order.findIndex((track) => track.entryId === action.entryId);
  if (at < 0) return state;
  if (at !== state.currentIndex) {
    return reduceRemoveEntry(state, { type: "REMOVE_ENTRY", entryId: action.entryId });
  }
  const current = order[at];
  const keep = (track: QueueEntry) => track.entryId !== action.entryId;
  const playback = order.filter(keep);
  if (playback.length === 0) return reduceClearQueue(state);
  const wraps = at >= playback.length;
  const nextIndex = wraps ? 0 : at;
  const next = playback[nextIndex];
  const missingStreak = current?.isPreview && next?.isPreview ? state.missingStreak + 1 : 0;
  return playAt(
    arrange(state, state.queue.filter(keep), playback),
    nextIndex,
    action.autoplay &&
      (!wraps || state.repeatMode === "all") &&
      missingStreak < missingLimit(current),
    missingStreak,
  );
}

function reduceReorderUpcoming(
  state: QueueState,
  action: Extract<QueueAction, { type: "REORDER_UPCOMING" }>,
): QueueState {
  const order = playbackEntries(state);
  const current = order[state.currentIndex];
  if (!current) return state;
  const upcoming = upcomingPositions(state).flatMap((index) => order[index] ?? []);
  const upcomingById = new Map(upcoming.map((track) => [track.entryId, track]));
  const entryIds = Array.isArray(action.entryIds) ? action.entryIds : [];
  if (entryIds.length !== upcoming.length || new Set(entryIds).size !== entryIds.length) {
    return state;
  }
  const reordered = entryIds.flatMap((entryId) => {
    const entry = upcomingById.get(entryId);
    return entry ? [entry] : [];
  });
  if (reordered.length !== upcoming.length) return state;
  const history = state.repeatMode === "all" ? [] : order.slice(0, state.currentIndex);
  return arrange(state, state.queue, [...history, current, ...reordered]);
}

function reduceClearUpcoming(state: QueueState): QueueState {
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

function reduceRestoreOrder(
  state: QueueState,
  action: Extract<QueueAction, { type: "RESTORE_ORDER" }>,
): QueueState {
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

function reduceRestoreQueue(
  state: QueueState,
  action: Extract<QueueAction, { type: "RESTORE_QUEUE" }>,
): QueueState {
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

function resolvedEntry(entry: QueueEntry, track: QueueTrack): QueueEntry {
  return {
    ...track,
    entryId: entry.entryId,
    ...(entry.queueSource !== undefined && { queueSource: entry.queueSource }),
    ...(entry.queued && { queued: true }),
    recordHistory: entry.recordHistory,
    isPreview: entry.isPreview,
    artwork: track.artwork ?? entry.artwork,
    download: track.download ?? entry.download,
    trackMbid: track.trackMbid ?? entry.trackMbid,
    favoriteId: entry.favoriteId,
  };
}

function reduceResolveQueue(
  state: QueueState,
  action: Extract<QueueAction, { type: "RESOLVE_QUEUE" }>,
): QueueState {
  if (action.tracks.length !== state.queue.length) return state;
  if (action.tracks.every((track) => track === undefined)) return state;
  const queue: QueueEntry[] = [];
  const moved = new Map<number, number>();
  state.queue.forEach((entry, index) => {
    const track = action.tracks[index];
    if (track === null) return;
    moved.set(index, queue.length);
    queue.push(track === undefined ? entry : resolvedEntry(entry, track));
  });
  if (queue.length === 0) return reduceClearQueue(state);
  const playbackOrder = state.playbackOrder.flatMap((index) => {
    const next = moved.get(index);
    return next === undefined ? [] : [next];
  });
  const retainedBefore = state.playbackOrder
    .slice(0, state.currentIndex)
    .filter((index) => moved.has(index));
  const currentIndex = Math.min(retainedBefore.length, playbackOrder.length - 1);
  return {
    ...state,
    queue,
    playbackOrder,
    currentIndex,
    missingStreak: 0,
    error: null,
    queueRevision: state.queueRevision + 1,
  };
}

function reduceClearQueue(state: QueueState): QueueState {
  return {
    ...initialQueueState,
    isShuffleEnabled: state.isShuffleEnabled,
    repeatMode: state.repeatMode,
    queueRevision: state.queueRevision + 1,
    nextEntryId: state.nextEntryId,
  };
}

function reduceNext(state: QueueState): QueueState {
  if (state.queue.length === 0) return state;
  const nextIndex = state.currentIndex + 1;
  if (nextIndex < state.playbackOrder.length) return playAt(state, nextIndex, true);
  return playAt(state, 0, state.repeatMode === "all");
}

function reducePrevious(state: QueueState): QueueState {
  if (state.queue.length === 0) return state;
  if (state.currentIndex > 0) return playAt(state, state.currentIndex - 1, true);
  if (state.repeatMode === "all") return playAt(state, state.playbackOrder.length - 1, true);
  return state;
}

type QueueActionHandlers = {
  [K in QueueAction["type"]]: (
    state: QueueState,
    action: Extract<QueueAction, { type: K }>,
  ) => QueueState;
};

const QUEUE_ACTION_HANDLERS: QueueActionHandlers = {
  PLAY_QUEUE: reducePlayQueue,
  PLAY_DOWNLOADED: reducePlayDownloaded,
  PROMOTE_PREVIEW: reducePromotePreview,
  SET_ALBUM_ARTWORK: reduceSetAlbumArtwork,
  UPDATE_ARTWORK: reduceUpdateArtwork,
  SKIP_TO: (state, action) =>
    action.index < 0 || action.index >= state.playbackOrder.length
      ? state
      : playAt(state, action.index, true),
  NEXT: reduceNext,
  REPLAY: (state) => (state.currentIndex < 0 ? state : playAt(state, state.currentIndex, true)),
  PREVIOUS: reducePrevious,
  INSERT_TRACKS: reduceInsertTracks,
  EXTEND_QUEUE: reduceExtendQueue,
  REPLACE_LIBRARY_UPCOMING: reduceReplaceLibraryUpcoming,
  REMOVE_AUTOPLAY: (state) => withoutUpcoming(state, isAutoplayEntry),
  REMOVE_ENTRY: reduceRemoveEntry,
  REMOVE_MISSING: reduceRemoveMissing,
  REORDER_UPCOMING: reduceReorderUpcoming,
  CLEAR_UPCOMING: reduceClearUpcoming,
  RESTORE_ORDER: reduceRestoreOrder,
  RESTORE_QUEUE: reduceRestoreQueue,
  RESOLVE_QUEUE: reduceResolveQueue,
  SET_ERROR: (state, action) => ({ ...state, error: action.error }),
  CLEAR_ERROR: (state) => ({ ...state, error: null, missingStreak: 0 }),
  SET_SHUFFLE: (state, action) =>
    shuffleFrom(withoutUpcoming(state, isAutoplayEntry), action.enabled),
  TOGGLE_REPEAT: (state) => {
    const repeatMode = REPEAT_MODES[REPEAT_MODES.indexOf(state.repeatMode) + 1] ?? "off";
    const next = repeatMode === "off" ? state : withoutUpcoming(state, isAutoplayEntry);
    return { ...next, repeatMode };
  },
  CLEAR_QUEUE: reduceClearQueue,
};

function dispatchQueueAction<K extends QueueAction["type"]>(
  state: QueueState,
  action: Extract<QueueAction, { type: K }>,
): QueueState {
  return QUEUE_ACTION_HANDLERS[action.type](state, action);
}

export function queueReducer(state: QueueState, action: QueueAction): QueueState {
  return dispatchQueueAction(state, action);
}
