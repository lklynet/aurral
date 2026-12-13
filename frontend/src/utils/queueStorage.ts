import { apiPathOf } from "./api/core.ts";
import {
  normalizeQueueTrack,
  normalizeStreamQueueTrack,
  type QueueAction,
  type QueueSource,
  type QueueTrack as ResolvedQueueTrack,
  type QueueTrackInput,
  type RepeatMode,
} from "./audioQueue.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import { unknownList } from "../../../lib/unknownList.ts";
import { serverScoped } from "./server.ts";

export const QUEUE_STORAGE_KEY = serverScoped("aurral.player.queue.v1");

const VERSION = 1;
const MAX_STORED_TRACKS = 200;
const HISTORY_KEPT = 20;
const REPEAT_MODES = new Set<unknown>(["off", "all", "one"]);

type RestoreQueueAction = Extract<QueueAction, { type: "RESTORE_QUEUE" }>;

const isRepeatMode = (value: unknown): value is RepeatMode => REPEAT_MODES.has(value);

type QueueTrack = { entryId?: unknown } & Record<string, unknown>;

interface QueueSnapshot {
  queue: QueueTrack[];
  playbackOrder: number[];
  currentIndex: number;
  isShuffleEnabled: boolean;
  repeatMode: string;
  source?: unknown;
}

function splitQuery(value: string): [string, URLSearchParams | null] {
  const at = value.indexOf("?");
  if (at < 0) return [value, null];
  return [value.slice(0, at), new URLSearchParams(value.slice(at + 1))];
}

function withoutToken(value: string) {
  const [path, params] = splitQuery(value);
  if (!params?.has("token")) return null;
  params.delete("token");
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

function withToken(value: string, token: string | null | undefined) {
  if (!token) return value;
  const [path, params] = splitQuery(value);
  const query = params ?? new URLSearchParams();
  query.set("token", token);
  return `${path}?${query.toString()}`;
}

function storedTrack(track: QueueTrack) {
  const { entryId: _entryId, ...rest } = track;
  const authFields = [];
  for (const [key, value] of Object.entries(rest)) {
    if (typeof value !== "string") continue;
    const stripped = withoutToken(value);
    if (stripped == null) continue;
    rest[key] = stripped;
    authFields.push(key);
  }
  return authFields.length > 0 ? { ...rest, authFields } : rest;
}

const stringOrNull = (value: unknown) => (typeof value === "string" ? value : null);
const numberOrNull = (value: unknown) => (typeof value === "number" ? value : null);
const idOrNull = (value: unknown) =>
  typeof value === "string" || typeof value === "number" ? value : null;
function restoredQuality(value: unknown): QueueTrackInput["quality"] {
  if (typeof value === "string") return value;
  if (!isRecord(value)) return null;
  const nestedQuality = isRecord(value.quality)
    ? { ...value.quality, name: stringOrNull(value.quality.name) }
    : null;
  return {
    ...value,
    format: stringOrNull(value.format),
    bitrate: numberOrNull(value.bitrate),
    sampleRate: numberOrNull(value.sampleRate),
    bitsPerSample: numberOrNull(value.bitsPerSample),
    audioFormat: stringOrNull(value.audioFormat),
    quality: nestedQuality,
  };
}

function restoredDownload(value: unknown): QueueTrackInput["download"] {
  if (!isRecord(value)) return undefined;
  return {
    artistName: typeof value.artistName === "string" ? value.artistName : "",
    trackName: typeof value.trackName === "string" ? value.trackName : "",
    albumName: typeof value.albumName === "string" ? value.albumName : "",
    artistMbid: typeof value.artistMbid === "string" ? value.artistMbid : "",
    albumMbid: typeof value.albumMbid === "string" ? value.albumMbid : "",
    releaseMbid: stringOrNull(value.releaseMbid),
    trackMbid: typeof value.trackMbid === "string" ? value.trackMbid : "",
    releaseYear: stringOrNull(value.releaseYear),
    durationMs: numberOrNull(value.durationMs),
    trackNumber: numberOrNull(value.trackNumber),
    discNumber: numberOrNull(value.discNumber),
    reason: stringOrNull(value.reason),
    libraryTrackId: idOrNull(value.libraryTrackId),
    libraryAlbumId: idOrNull(value.libraryAlbumId),
    artistAliases: [],
  };
}

function restoredTrack(
  track: Record<string, unknown> & { src: string },
  token: string | null | undefined,
): RestoreQueueAction["queue"][number] {
  const { authFields, ...rest } = track;
  rest.src = track.src.replace("/library/canonical-stream/", "/library/stream/");
  for (const key of unknownList(authFields)) {
    if (typeof key !== "string") continue;
    const value = rest[key];
    if (typeof value === "string") rest[key] = withToken(value, token);
  }
  const normalized = normalizeQueueTrack({
    id: idOrNull(rest.id),
    trackId: idOrNull(rest.trackId),
    mbid: stringOrNull(rest.mbid),
    title: stringOrNull(rest.title),
    trackName: stringOrNull(rest.trackName),
    name: stringOrNull(rest.name),
    artist: stringOrNull(rest.artist),
    artistName: stringOrNull(rest.artistName),
    artistId: idOrNull(rest.artistId),
    artistMbid: idOrNull(rest.artistMbid),
    album: stringOrNull(rest.album),
    albumName: stringOrNull(rest.albumName),
    albumId: idOrNull(rest.albumId),
    albumMbid: idOrNull(rest.albumMbid),
    releaseGroupMbid: stringOrNull(rest.releaseGroupMbid),
    artwork: stringOrNull(rest.artwork),
    artworkUrl: stringOrNull(rest.artworkUrl),
    artworkSource: stringOrNull(rest.artworkSource),
    coverUrl: stringOrNull(rest.coverUrl),
    customArtworkUrl: stringOrNull(rest.customArtworkUrl),
    src: stringOrNull(rest.src),
    streamFormat: stringOrNull(rest.streamFormat),
    quality: restoredQuality(rest.quality),
    finalPath: stringOrNull(rest.finalPath),
    durationMs: numberOrNull(rest.durationMs),
    recordHistory: rest.recordHistory === true,
    isPreview: rest.isPreview === true,
    download: restoredDownload(rest.download),
    trackMbid: stringOrNull(rest.trackMbid),
    libraryTrackId: idOrNull(rest.libraryTrackId),
    libraryAlbumId: idOrNull(rest.libraryAlbumId),
    libraryArtistId: idOrNull(rest.libraryArtistId),
    favoriteId: stringOrNull(rest.favoriteId),
  });
  return { ...rest, ...normalized };
}

const positionOrZero = (position: number) =>
  Number.isFinite(position) && position > 0 ? position : 0;

export const remoteQueueKey = (
  remote: { streamPaths: string[]; current: number } | null | undefined,
) => (remote ? JSON.stringify([remote.streamPaths, remote.current]) : null);

export function restoredStreamPositions(
  state: Pick<QueueSnapshot, "playbackOrder"> & { queue: { src?: string | null }[] },
) {
  return state.playbackOrder.filter(
    (queueIndex) => apiPathOf(state.queue[queueIndex]?.src ?? "") != null,
  );
}

export function canResolveRestoredQueue({
  currentIndex,
  revision,
  storedRevision,
  userActions,
  running,
  remoteChanged,
  seen,
  key,
  syncedKey,
}: {
  currentIndex: number;
  revision: number;
  storedRevision: number;
  userActions: number;
  running: boolean;
  remoteChanged: number;
  seen: number;
  key: string | null;
  syncedKey: string | null;
}) {
  return (
    userActions === 0 &&
    !running &&
    currentIndex >= 0 &&
    revision === storedRevision &&
    remoteChanged >= seen &&
    key != null &&
    (syncedKey === key || (syncedKey == null && seen > 0))
  );
}

type RestoredQueueState = {
  queue: {
    entryId: string;
    src?: string | null;
    trackMbid?: string | null;
    isPreview?: boolean;
  }[];
  playbackOrder: number[];
  currentIndex: number;
};

type RemoteQueueTrack = Parameters<typeof normalizeStreamQueueTrack>[0];

const entryAtPosition = (
  state: Pick<RestoredQueueState, "queue" | "playbackOrder">,
  position: number | undefined,
) => (position == null ? null : (state.queue[state.playbackOrder[position] ?? -1] ?? null));

export function resolutionForRestoredQueue(
  state: RestoredQueueState,
  remote: { tracks: RemoteQueueTrack[]; currentIndex: number },
): Extract<QueueAction, { type: "RESOLVE_QUEUE" }> | null {
  const positions = restoredStreamPositions(state);
  if (remote.tracks.length !== positions.length) return null;
  const tracks: (ResolvedQueueTrack | undefined)[] = state.queue.map(() => undefined);
  const fresh = remote.tracks.map((track) => normalizeStreamQueueTrack(track));
  positions.forEach((position, index) => {
    tracks[position] = fresh[index];
  });
  const currentEntryId = entryAtPosition(state, positions[remote.currentIndex])?.entryId ?? null;
  return currentEntryId ? { type: "RESOLVE_QUEUE", tracks, currentEntryId } : null;
}

export function matchedRestoreResolution(
  state: RestoredQueueState,
  remote: { tracks: RemoteQueueTrack[] },
): Extract<QueueAction, { type: "RESOLVE_QUEUE" }> | null {
  const byMbid = new Map<string, RemoteQueueTrack[]>();
  for (const track of remote.tracks) {
    const mbid = String(track.trackMbid ?? "")
      .trim()
      .toLowerCase();
    if (!mbid) continue;
    const candidates = byMbid.get(mbid) ?? [];
    candidates.push(track);
    byMbid.set(mbid, candidates);
  }
  if (byMbid.size === 0) return null;
  const tracks: (ResolvedQueueTrack | undefined)[] = state.queue.map(() => undefined);
  let matched = 0;
  state.playbackOrder.forEach((queueIndex, position) => {
    const entry = state.queue[queueIndex];
    if (!entry || entry.isPreview) return;
    const mbid = String(entry.trackMbid ?? "")
      .trim()
      .toLowerCase();
    const track = mbid ? byMbid.get(mbid)?.shift() : undefined;
    if (!track) return;
    tracks[position] = normalizeStreamQueueTrack(track);
    matched += 1;
  });
  const currentEntryId = entryAtPosition(state, state.currentIndex)?.entryId ?? null;
  return matched > 0 && currentEntryId ? { type: "RESOLVE_QUEUE", tracks, currentEntryId } : null;
}

function storedWindow(state: Pick<QueueSnapshot, "currentIndex" | "playbackOrder">) {
  const start = Math.max(
    0,
    Math.min(state.currentIndex - HISTORY_KEPT, state.playbackOrder.length - MAX_STORED_TRACKS),
  );
  return { start, window: state.playbackOrder.slice(start, start + MAX_STORED_TRACKS) };
}

export function remoteQueueFor(
  state: Pick<QueueSnapshot, "currentIndex" | "playbackOrder"> & {
    queue: { src?: string | null }[];
  },
  position: number,
) {
  if (state.currentIndex < 0) return null;
  const { start, window } = storedWindow(state);
  const paths = window.map((queueIndex) => apiPathOf(state.queue[queueIndex]?.src ?? ""));
  const current = state.currentIndex - start;
  if (!paths[current]) return null;
  return {
    streamPaths: paths.filter((path) => path != null),
    current: paths.slice(0, current).filter((path) => path != null).length,
    positionMs: Math.round(positionOrZero(position) * 1000),
  };
}

export function remoteQueueStep(
  remote: { changed: number; changedBy: string },
  { device, seen, queued }: { device: string; seen: number; queued: boolean },
) {
  if (remote.changedBy === device || remote.changed <= seen) return null;
  return queued ? "offer" : "load";
}

export const deviceName = (device: string) => /^(.+) [0-9a-f]{4,8}$/.exec(device)?.[1] ?? device;

export function serializeQueue(
  state: QueueSnapshot,
  {
    owner,
    position = 0,
    seen = 0,
    remoteKey = null,
    device = null,
  }: {
    owner: string | null;
    position?: number;
    seen?: number;
    remoteKey?: string | null;
    device?: string | null;
  },
) {
  if (owner == null || state.currentIndex < 0 || state.queue.length === 0) return null;
  const { start, window } = storedWindow(state);
  const kept = new Set(window);
  const keptQueue = [...state.queue.entries()].filter(([index]) => kept.has(index));
  const storedIndexOf = new Map<number, number>(
    keptQueue.map(([queueIndex], index): [number, number] => [queueIndex, index]),
  );
  return JSON.stringify({
    version: VERSION,
    owner: String(owner),
    tracks: keptQueue.map(([, track]) => storedTrack(track)),
    playbackOrder: window.map((queueIndex) => storedIndexOf.get(queueIndex)),
    currentIndex: state.currentIndex - start,
    isShuffleEnabled: state.isShuffleEnabled,
    repeatMode: state.repeatMode,
    source: state.source ?? null,
    position: positionOrZero(position),
    seen,
    remoteKey,
    device,
  });
}

const isStoredTrack = (track: unknown): track is Record<string, unknown> & { src: string } =>
  isRecord(track) && typeof track.src === "string" && track.src !== "";

const isQueueSource = (source: unknown): source is QueueSource =>
  isRecord(source) &&
  typeof source.type === "string" &&
  (typeof source.id === "string" || typeof source.id === "number") &&
  (source.href === undefined || typeof source.href === "string");

function isPermutation(order: unknown, length: number): order is number[] {
  if (!Array.isArray(order) || order.length !== length) return false;
  const seen = new Set(order);
  return (
    seen.size === length &&
    order.every((value) => Number.isInteger(value) && value >= 0 && value < length)
  );
}

function parseStoredQueueJson(raw: string, owner: string) {
  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(stored) || stored.version !== VERSION || stored.owner !== owner) return null;
  return stored;
}

function isValidQueueIndex(index: unknown, length: number): index is number {
  return typeof index === "number" && Number.isInteger(index) && index >= 0 && index < length;
}

function parseStoredQueueMetadata(stored: Record<string, unknown>) {
  return {
    isShuffleEnabled: stored.isShuffleEnabled === true,
    repeatMode: isRepeatMode(stored.repeatMode) ? stored.repeatMode : ("off" as const),
    source: isQueueSource(stored.source) ? stored.source : null,
    position: typeof stored.position === "number" ? positionOrZero(stored.position) : 0,
    seen: typeof stored.seen === "number" && Number.isFinite(stored.seen) ? stored.seen : 0,
    remoteKey: typeof stored.remoteKey === "string" ? stored.remoteKey : null,
    device: typeof stored.device === "string" ? stored.device : null,
  };
}

export function parseStoredQueue(
  raw: string | null,
  { owner, token }: { owner: string | null; token?: string | null },
):
  | (Omit<RestoreQueueAction, "type"> & {
      position: number;
      seen: number;
      remoteKey: string | null;
      device: string | null;
    })
  | null {
  if (!raw || owner == null) return null;
  const stored = parseStoredQueueJson(raw, String(owner));
  if (!stored) return null;
  const { playbackOrder, currentIndex } = stored;
  const tracks = unknownList(stored.tracks);
  if (tracks.length === 0 || !tracks.every(isStoredTrack)) return null;
  if (!isPermutation(playbackOrder, tracks.length)) return null;
  if (!isValidQueueIndex(currentIndex, tracks.length)) return null;
  return {
    queue: tracks.map((track) => restoredTrack(track, token)),
    playbackOrder,
    currentIndex,
    ...parseStoredQueueMetadata(stored),
  };
}
