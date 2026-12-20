export const LOUNGE_CHANNEL = "lounge";
export const LOUNGE_MAX_LISTENERS = 32;
export const LOUNGE_MAX_QUEUE_ITEMS = 100;
export const LOUNGE_MAX_GUEST_QUEUED_PER_USER = 10;
export const LOUNGE_ACCESS_CODE_LENGTH = 4;
export const LOUNGE_COLOR_SLOTS = [1, 2, 3, 4, 5, 6] as const;

const LOUNGE_DRIFT_NUDGE_MIN_MS = 80;
const LOUNGE_DRIFT_SEEK_THRESHOLD_MS = 450;
const LOUNGE_DRIFT_MAX_RATE_DELTA = 0.03;

export type LoungeColorSlot = (typeof LOUNGE_COLOR_SLOTS)[number];

export type LoungeAddedBy = {
  participantId: string;
  name: string;
  colorSlot: LoungeColorSlot;
  isHost: boolean;
};

export type LoungeTrack = {
  entryId: string;
  title: string;
  artist: string;
  album: string;
  durationMs: number | null;
  libraryTrackId: number | null;
  libraryAlbumId: number | null;
  libraryArtistId: number | null;
  trackMbid: string | null;
  albumMbid: string | null;
  artistMbid: string | null;
  artworkUrl: string | null;
  guestStreamable: boolean;
  addedBy: LoungeAddedBy;
};

export type LoungeParticipant = {
  id: string;
  name: string;
  kind: "host" | "user" | "guest";
  userId: number | null;
  colorSlot: LoungeColorSlot;
  joinedAt: number;
};

export type LoungePlaybackState = {
  currentTrack: LoungeTrack | null;
  isPlaying: boolean;
  positionMs: number;
  updatedAtMs: number;
};

type LoungeSummaryTrack = {
  title: string;
  artist: string;
  album: string;
  libraryAlbumId: number | null;
  artworkUrl: string | null;
};

export type LoungeSummary = {
  id: string;
  hostUserId: number;
  hostName: string;
  currentTrack: LoungeSummaryTrack | null;
  isPlaying: boolean;
  listenerCount: number;
  guestQueueEnabled: boolean;
  guestManageQueueEnabled: boolean;
  createdAt: number;
};

export type LoungeSnapshot = {
  id: string;
  hostUserId: number;
  hostName: string;
  createdAt: number;
  revision: number;
  guestQueueEnabled: boolean;
  guestManageQueueEnabled: boolean;
  playback: LoungePlaybackState;
  queue: LoungeTrack[];
  participants: LoungeParticipant[];
  serverTimeMs: number;
  accessCode?: string;
  inviteUrl?: string | null;
  tunnelState?: string;
  hostClientId?: string | null;
  browse?: boolean;
};

export type LoungeGuestSearchResult = {
  trackId: number;
  albumId: number;
  artistId: number;
  title: string;
  artist: string;
  album: string;
  durationMs: number | null;
};

export type LoungeBrowseArtist = {
  artistId: number;
  name: string;
  albumCount: number;
};

export type LoungeBrowseAlbum = {
  albumId: number;
  artistId: number;
  title: string;
  artist: string;
  year: number | null;
  trackCount: number;
};

export type LoungeBrowseTrack = LoungeGuestSearchResult & {
  discNumber: number | null;
  trackNumber: number | null;
};

export type LoungeSearchResponse = {
  results: LoungeGuestSearchResult[];
  artists: LoungeBrowseArtist[];
  albums: LoungeBrowseAlbum[];
};

export type LoungeAlbumPage = {
  albums: LoungeBrowseAlbum[];
  nextOffset: number | null;
};

export type LoungeArtistPage = {
  artists: LoungeBrowseArtist[];
  nextOffset: number | null;
};

export type LoungeAlbumDetail = {
  album: LoungeBrowseAlbum;
  tracks: LoungeBrowseTrack[];
};

export type LoungeEndReason = "ended" | "kicked" | "host_disconnected";

export type LoungeChannelPayload =
  | { type: "lounge_sync"; lounges: LoungeSummary[]; current: LoungeSnapshot | null }
  | { type: "lounge_state"; lounge: LoungeSnapshot }
  | { type: "lounge_ended"; loungeId: string; reason: LoungeEndReason }
  | { type: "lounge_list_changed"; lounges: LoungeSummary[] };

const inLibrary = (track: LoungeTrack) => Boolean(track.libraryAlbumId && track.libraryTrackId);

// Why listeners hear nothing while the host plays. The host's app leaves out
// the current track when it's a preview.
export function loungeSilenceReason(
  { playback, hostName }: Pick<LoungeSnapshot, "playback" | "hostName">,
  role: "host" | "listener",
): string | null {
  if (!playback.isPlaying) return null;
  const track = playback.currentTrack;
  if (!track) {
    return role === "host"
      ? "Listeners can't hear previews. Play a downloaded track."
      : `${hostName} is playing a preview, which can't be shared.`;
  }
  if (inLibrary(track) || track.guestStreamable) return null;
  return role === "host"
    ? `Listeners can't hear "${track.title}" because it isn't downloaded.`
    : `${hostName} is playing "${track.title}", which can't be shared.`;
}

export function computeExpectedPositionMs(
  playback: Pick<LoungePlaybackState, "isPlaying" | "positionMs" | "updatedAtMs" | "currentTrack">,
  nowServerMs: number,
): number {
  const base = Math.max(0, Number.isFinite(playback.positionMs) ? playback.positionMs : 0);
  const elapsed = playback.isPlaying ? Math.max(0, nowServerMs - playback.updatedAtMs) : 0;
  const raw = base + elapsed;
  const durationMs = playback.currentTrack?.durationMs;
  if (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0) {
    return Math.min(raw, durationMs);
  }
  return raw;
}

type SyncCorrection =
  | { action: "none"; playbackRate: 1; driftMs: number }
  | { action: "nudge"; playbackRate: number; driftMs: number }
  | { action: "seek"; targetMs: number; playbackRate: 1; driftMs: number };

export function computeSyncCorrection(actualMs: number, expectedMs: number): SyncCorrection {
  const driftMs = expectedMs - actualMs;
  const absDrift = Math.abs(driftMs);
  if (absDrift < LOUNGE_DRIFT_NUDGE_MIN_MS) {
    return { action: "none", playbackRate: 1, driftMs };
  }
  if (absDrift >= LOUNGE_DRIFT_SEEK_THRESHOLD_MS) {
    return { action: "seek", targetMs: Math.max(0, expectedMs), playbackRate: 1, driftMs };
  }
  const ratio =
    (absDrift - LOUNGE_DRIFT_NUDGE_MIN_MS) /
    (LOUNGE_DRIFT_SEEK_THRESHOLD_MS - LOUNGE_DRIFT_NUDGE_MIN_MS);
  const delta = Math.min(LOUNGE_DRIFT_MAX_RATE_DELTA, 0.01 + ratio * 0.02);
  const playbackRate = Number((1 + (driftMs > 0 ? delta : -delta)).toFixed(4));
  return { action: "nudge", playbackRate, driftMs };
}

export type LoungeListenerLoad = {
  entryId: string;
  replacedEntryId: string | null;
  arrived: boolean;
};

/**
 * The player switches songs a moment after it is asked to. Until then it still reports the song
 * being replaced, which must not count as the listener choosing their own music. The queue also
 * changes before the audio, so `arrive` leaves one pass before `sync` may seek.
 */
export function getListenerSyncStep(
  hostEntryId: string,
  load: LoungeListenerLoad | null,
  current: { entryId: string; inLounge: boolean } | null,
): "load" | "wait" | "arrive" | "sync" | "leave" {
  if (load?.entryId !== hostEntryId) return "load";
  if (!current) return "wait";
  if (current.inLounge) {
    if (current.entryId !== hostEntryId) return "wait";
    return load.arrived ? "sync" : "arrive";
  }
  return !load.arrived && current.entryId === load.replacedEntryId ? "wait" : "leave";
}
