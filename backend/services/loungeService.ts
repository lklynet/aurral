import crypto from "node:crypto";
import { db } from "../config/db-sqlite.ts";
import type {
  LibraryAlbumsRow,
  LibraryArtistsRow,
  LibraryMediaFilesRow,
  LibraryTracksRow,
} from "../db/rows.ts";
import {
  LOUNGE_ACCESS_CODE_LENGTH,
  LOUNGE_COLOR_SLOTS,
  LOUNGE_MAX_GUEST_QUEUED_PER_USER,
  LOUNGE_MAX_LISTENERS,
  LOUNGE_MAX_QUEUE_ITEMS,
  type LoungeAddedBy,
  type LoungeColorSlot,
  type LoungeEndReason,
  type LoungeGuestSearchResult,
  type LoungeParticipant,
  type LoungePlaybackState,
  type LoungeSnapshot,
  type LoungeSummary,
  type LoungeTrack,
} from "../../lib/lounge.ts";
import { hasPeerLocalAlbum, resolvePeerStreamFile } from "./friendLibraries/peerExport.ts";
import { parseLibrarySearch } from "./librarySearchIndex.ts";
import { getShareInstance, SHARE_ORIGIN } from "./shareLinks/store.ts";
import { getShareTunnelState, onShareTunnelStateChange } from "./shareLinks/tunnel.ts";
import { bindLoungeTransport, loungeTransport } from "./loungeTransport.ts";

const CODE_FAIL_WINDOW_MS = 5 * 60 * 1000;
const CODE_FAIL_LIMIT = 5;
const GUEST_DISCONNECT_GRACE_MS = 15_000;
const GUEST_SSE_HEARTBEAT_MS = 20_000;

export class LoungeError extends Error {
  status: 400 | 401 | 403 | 404 | 409 | 429;
  code: string;

  constructor(status: 400 | 401 | 403 | 404 | 409 | 429, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export type LoungeTrackInput = {
  entryId: string;
  title: string;
  artist: string;
  album: string;
  durationMs?: number | null;
  libraryTrackId?: number | null;
  libraryAlbumId?: number | null;
  libraryArtistId?: number | null;
  trackMbid?: string | null;
  albumMbid?: string | null;
  artistMbid?: string | null;
  artworkUrl?: string | null;
};

export type LoungePlaybackInput = {
  currentTrack: LoungeTrackInput | null;
  isPlaying: boolean;
  positionMs: number;
};

export type GuestStreamWriter = {
  send: (event: string, data: unknown) => void;
  comment: (text: string) => void;
  close: () => void;
};

type LocalPlayableTrackRow = {
  track_id: LibraryTracksRow["id"];
  album_id: LibraryAlbumsRow["id"];
  artist_id: LibraryArtistsRow["id"];
  track_mbid: LibraryTracksRow["mbid"];
  album_mbid: LibraryAlbumsRow["mbid"];
  artist_mbid: LibraryArtistsRow["mbid"];
  track_title: LibraryTracksRow["title"];
  track_artist_name: LibraryTracksRow["artist_name"];
  album_title: LibraryAlbumsRow["title"];
  artist_name: LibraryArtistsRow["name"];
  duration_ms: LibraryMediaFilesRow["duration_ms"];
  media_path: LibraryMediaFilesRow["path"];
  media_format: LibraryMediaFilesRow["format"];
};

const findLocalTrackStmt = db.prepare<[number, number, number], LocalPlayableTrackRow>(`
  SELECT
    track.id AS track_id,
    album.id AS album_id,
    artist.id AS artist_id,
    track.mbid AS track_mbid,
    album.mbid AS album_mbid,
    artist.mbid AS artist_mbid,
    track.title AS track_title,
    track.artist_name AS track_artist_name,
    album.title AS album_title,
    artist.name AS artist_name,
    media.duration_ms AS duration_ms,
    media.path AS media_path,
    media.format AS media_format
  FROM library_album_tracks AS album_track
  JOIN library_tracks AS track ON track.id = album_track.track_id
  JOIN library_albums AS album ON album.id = album_track.album_id
  JOIN library_artists AS artist ON artist.id = album.artist_id
  JOIN library_media_files AS media
    ON media.track_id = album_track.track_id
    AND (media.album_id = album_track.album_id OR media.album_id IS NULL)
  WHERE album_track.album_id = ?
    AND album_track.track_id = ?
    AND media.source IN ('aurral', 'readonly')
    AND media.available = 1
  ORDER BY
    CASE WHEN media.album_id = ? THEN 0 ELSE 1 END,
    CASE WHEN media.source = 'aurral' THEN 0 ELSE 1 END,
    media.path
  LIMIT 1
`);

const searchLocalTracksFtsStmt = db.prepare<[string, number], LocalPlayableTrackRow>(`
  SELECT
    track.id AS track_id,
    album.id AS album_id,
    artist.id AS artist_id,
    track.mbid AS track_mbid,
    album.mbid AS album_mbid,
    artist.mbid AS artist_mbid,
    track.title AS track_title,
    track.artist_name AS track_artist_name,
    album.title AS album_title,
    artist.name AS artist_name,
    media.duration_ms AS duration_ms,
    media.path AS media_path,
    media.format AS media_format
  FROM library_search_fts
  JOIN library_search_documents AS doc ON doc.rowid = library_search_fts.rowid
  JOIN library_tracks AS track ON doc.entity_kind = 'track' AND doc.entity_id = track.id
  JOIN library_album_tracks AS album_track ON album_track.track_id = track.id
  JOIN library_albums AS album ON album.id = album_track.album_id
  JOIN library_artists AS artist ON artist.id = album.artist_id
  JOIN library_media_files AS media
    ON media.track_id = album_track.track_id
    AND (media.album_id = album_track.album_id OR media.album_id IS NULL)
  WHERE library_search_fts MATCH ?
    AND media.source IN ('aurral', 'readonly')
    AND media.available = 1
  GROUP BY album.id, track.id
  ORDER BY
    CASE WHEN media.source = 'aurral' THEN 0 ELSE 1 END,
    track.title COLLATE NOCASE
  LIMIT ?
`);

const searchLocalTracksLikeStmt = db.prepare<
  [string, string, string, number],
  LocalPlayableTrackRow
>(`
  SELECT
    track.id AS track_id,
    album.id AS album_id,
    artist.id AS artist_id,
    track.mbid AS track_mbid,
    album.mbid AS album_mbid,
    artist.mbid AS artist_mbid,
    track.title AS track_title,
    track.artist_name AS track_artist_name,
    album.title AS album_title,
    artist.name AS artist_name,
    media.duration_ms AS duration_ms,
    media.path AS media_path,
    media.format AS media_format
  FROM library_tracks AS track
  JOIN library_album_tracks AS album_track ON album_track.track_id = track.id
  JOIN library_albums AS album ON album.id = album_track.album_id
  JOIN library_artists AS artist ON artist.id = album.artist_id
  JOIN library_media_files AS media
    ON media.track_id = album_track.track_id
    AND (media.album_id = album_track.album_id OR media.album_id IS NULL)
  WHERE (
      track.title LIKE ? ESCAPE '\\'
      OR artist.name LIKE ? ESCAPE '\\'
      OR album.title LIKE ? ESCAPE '\\'
    )
    AND media.source IN ('aurral', 'readonly')
    AND media.available = 1
  GROUP BY album.id, track.id
  ORDER BY track.title COLLATE NOCASE
  LIMIT ?
`);

function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, "\\$&");
}

function generateAccessCode() {
  const max = 10 ** LOUNGE_ACCESS_CODE_LENGTH;
  return String(crypto.randomInt(0, max)).padStart(LOUNGE_ACCESS_CODE_LENGTH, "0");
}

function safeCodeEquals(expected: string, actual: string) {
  const normalized = actual.trim();
  if (normalized.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(normalized, "utf8"));
}

function normalizeDisplayName(raw: string, fallback: string) {
  const cleaned = raw.trim().replace(/\s+/g, " ").slice(0, 40);
  return cleaned || fallback;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function optionalPositiveInt(value: unknown): number | null {
  return isPositiveInt(value) ? value : null;
}

function optionalTrimmed(value: string | null | undefined): string | null {
  return value?.trim() || null;
}

function optionalDurationMs(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.round(value))
    : null;
}

function defaultIsLocalTrackPlayable(albumId: number | null, trackId: number | null) {
  if (!isPositiveInt(albumId) || !isPositiveInt(trackId)) return false;
  return Boolean(resolvePeerStreamFile(albumId, trackId));
}

function defaultResolveLocalTrack(albumId: number, trackId: number): LocalPlayableTrackRow | null {
  if (!isPositiveInt(albumId) || !isPositiveInt(trackId)) return null;
  return findLocalTrackStmt.get(albumId, trackId, albumId) ?? null;
}

function defaultSearchLocalTracks(rawQuery: string, limit: number): LoungeGuestSearchResult[] {
  const trimmed = rawQuery.trim();
  if (!trimmed) return [];
  const bounded = Math.max(1, Math.min(30, Math.floor(limit)));
  const parsed = parseLibrarySearch(trimmed);
  let rows: LocalPlayableTrackRow[];
  if (parsed?.match) {
    rows = searchLocalTracksFtsStmt.all(parsed.match, bounded);
  } else {
    const pattern = `%${escapeLike(trimmed)}%`;
    rows = searchLocalTracksLikeStmt.all(pattern, pattern, pattern, bounded);
  }
  return rows.map((row) => ({
    trackId: row.track_id,
    albumId: row.album_id,
    artistId: row.artist_id,
    title: row.track_title,
    artist: row.track_artist_name || row.artist_name,
    album: row.album_title,
    durationMs: row.duration_ms ?? null,
  }));
}

type GuestSession = {
  guestToken: string;
  participantId: string;
  stream: GuestStreamWriter | null;
  heartbeatTimer: NodeJS.Timeout | null;
  disconnectTimer: NodeJS.Timeout | null;
};

type CodeFailureBucket = {
  count: number;
  resetAt: number;
};

type InternalLounge = {
  id: string;
  shareToken: string;
  accessCode: string;
  hostUserId: number;
  hostParticipantId: string;
  hostClientId: string | null;
  hostName: string;
  createdAt: number;
  revision: number;
  guestQueueEnabled: boolean;
  playback: LoungePlaybackState;
  queue: LoungeTrack[];
  participants: Map<string, LoungeParticipant>;
  userParticipantIds: Map<number, string>;
  guestSessionsByToken: Map<string, GuestSession>;
  guestTokenByParticipantId: Map<string, string>;
  codeFailuresByIp: Map<string, CodeFailureBucket>;
  nextColorIndex: number;
};

export type LoungeManagerHooks = {
  now?: () => number;
  buildInviteUrl?: (shareToken: string) => string;
  getTunnelState?: () => string;
  isLocalTrackPlayable?: (albumId: number | null, trackId: number | null) => boolean;
  resolveLocalTrack?: (albumId: number, trackId: number) => LocalPlayableTrackRow | null;
  searchLocalTracks?: (query: string, limit: number) => LoungeGuestSearchResult[];
  hasLocalAlbum?: (albumId: number) => boolean;
  onBroadcastUserState?: (userId: number, snapshot: LoungeSnapshot) => void;
  onNotifyUserEnded?: (userId: number, loungeId: string, reason: LoungeEndReason) => void;
  onBroadcastListChanged?: (lounges: LoungeSummary[]) => void;
  onShareListenerChanged?: () => void;
  isClientConnected?: (clientId: string, userId: number) => boolean;
};

export function createLoungeManager(hooks: LoungeManagerHooks = {}) {
  const now = hooks.now ?? (() => Date.now());
  const buildInviteUrl =
    hooks.buildInviteUrl ??
    ((shareToken: string) => `${SHARE_ORIGIN}/l/${getShareInstance().id}/${shareToken}`);
  const getTunnelState = hooks.getTunnelState ?? (() => getShareTunnelState());
  const isLocalTrackPlayable = hooks.isLocalTrackPlayable ?? defaultIsLocalTrackPlayable;
  const resolveLocalTrack = hooks.resolveLocalTrack ?? defaultResolveLocalTrack;
  const searchLocalTracks = hooks.searchLocalTracks ?? defaultSearchLocalTracks;
  const hasLocalAlbum = hooks.hasLocalAlbum ?? hasPeerLocalAlbum;

  const loungesById = new Map<string, InternalLounge>();
  const loungeIdByToken = new Map<string, string>();
  const loungeIdByHostUser = new Map<number, string>();
  const loungeIdByMemberUser = new Map<number, string>();

  const nextColorSlot = (lounge: InternalLounge): LoungeColorSlot => {
    const slot = LOUNGE_COLOR_SLOTS[lounge.nextColorIndex % LOUNGE_COLOR_SLOTS.length] ?? 1;
    lounge.nextColorIndex += 1;
    return slot;
  };

  const hostAddedBy = (lounge: InternalLounge): LoungeAddedBy => ({
    participantId: lounge.hostParticipantId,
    name: lounge.hostName,
    colorSlot: 1,
    isHost: true,
  });

  const toLoungeTrack = (
    input: LoungeTrackInput,
    addedBy: LoungeAddedBy,
    existingByEntryId?: Map<string, LoungeTrack>,
  ): LoungeTrack => {
    const libraryAlbumId = optionalPositiveInt(input.libraryAlbumId);
    const libraryTrackId = optionalPositiveInt(input.libraryTrackId);
    return {
      entryId: input.entryId,
      title: input.title.trim().slice(0, 300) || "Untitled track",
      artist: input.artist.trim().slice(0, 300) || "Unknown artist",
      album: input.album.trim().slice(0, 300),
      durationMs: optionalDurationMs(input.durationMs),
      libraryTrackId,
      libraryAlbumId,
      libraryArtistId: optionalPositiveInt(input.libraryArtistId),
      trackMbid: optionalTrimmed(input.trackMbid),
      albumMbid: optionalTrimmed(input.albumMbid),
      artistMbid: optionalTrimmed(input.artistMbid),
      artworkUrl: optionalTrimmed(input.artworkUrl),
      guestStreamable: isLocalTrackPlayable(libraryAlbumId, libraryTrackId),
      addedBy: existingByEntryId?.get(input.entryId)?.addedBy ?? addedBy,
    };
  };

  const buildSummary = (lounge: InternalLounge): LoungeSummary => ({
    id: lounge.id,
    hostUserId: lounge.hostUserId,
    hostName: lounge.hostName,
    currentTrack: lounge.playback.currentTrack
      ? {
          title: lounge.playback.currentTrack.title,
          artist: lounge.playback.currentTrack.artist,
          album: lounge.playback.currentTrack.album,
          libraryAlbumId: lounge.playback.currentTrack.libraryAlbumId,
          artworkUrl: lounge.playback.currentTrack.artworkUrl,
        }
      : null,
    isPlaying: lounge.playback.isPlaying,
    listenerCount: lounge.participants.size,
    guestQueueEnabled: lounge.guestQueueEnabled,
    createdAt: lounge.createdAt,
  });

  const buildSnapshot = (
    lounge: InternalLounge,
    audience: "host" | "user" | "guest",
  ): LoungeSnapshot => {
    const base: LoungeSnapshot = {
      id: lounge.id,
      hostUserId: lounge.hostUserId,
      hostName: lounge.hostName,
      createdAt: lounge.createdAt,
      revision: lounge.revision,
      guestQueueEnabled: lounge.guestQueueEnabled,
      playback: { ...lounge.playback },
      queue: lounge.queue.map((track) =>
        audience === "guest" ? { ...track, artworkUrl: null } : track,
      ),
      participants: [...lounge.participants.values()],
      serverTimeMs: now(),
    };
    if (audience === "guest" && base.playback.currentTrack) {
      base.playback = {
        ...base.playback,
        currentTrack: { ...base.playback.currentTrack, artworkUrl: null },
      };
    }
    if (audience === "host") {
      base.accessCode = lounge.accessCode;
      base.inviteUrl = buildInviteUrl(lounge.shareToken);
      base.tunnelState = getTunnelState();
      base.hostClientId = lounge.hostClientId;
    }
    return base;
  };

  const notifyListChanged = () => {
    hooks.onBroadcastListChanged?.(getActiveLounges());
  };

  const broadcastLoungeState = (lounge: InternalLounge) => {
    const hostSnap = buildSnapshot(lounge, "host");
    const userSnap = buildSnapshot(lounge, "user");
    const guestSnap = buildSnapshot(lounge, "guest");
    hooks.onBroadcastUserState?.(lounge.hostUserId, hostSnap);
    for (const userId of lounge.userParticipantIds.keys()) {
      if (userId === lounge.hostUserId) continue;
      hooks.onBroadcastUserState?.(userId, userSnap);
    }
    for (const session of lounge.guestSessionsByToken.values()) {
      try {
        session.stream?.send("state", guestSnap);
      } catch {}
    }
  };

  const clearGuestTimers = (session: GuestSession) => {
    if (session.heartbeatTimer) {
      clearInterval(session.heartbeatTimer);
      session.heartbeatTimer = null;
    }
    if (session.disconnectTimer) {
      clearTimeout(session.disconnectTimer);
      session.disconnectTimer = null;
    }
  };

  const closeGuestSession = (
    lounge: InternalLounge,
    session: GuestSession,
    endReason?: LoungeEndReason,
  ) => {
    clearGuestTimers(session);
    if (session.stream) {
      if (endReason) {
        try {
          session.stream.send("ended", { loungeId: lounge.id, reason: endReason });
        } catch {}
      }
      try {
        session.stream.close();
      } catch {}
      session.stream = null;
    }
    lounge.guestSessionsByToken.delete(session.guestToken);
    lounge.guestTokenByParticipantId.delete(session.participantId);
    lounge.participants.delete(session.participantId);
  };

  const requireLoungeById = (loungeId: string) => {
    const lounge = loungesById.get(loungeId);
    if (!lounge) throw new LoungeError(404, "lounge_not_found", "This Lounge is no longer live.");
    return lounge;
  };

  const requireHostLounge = (loungeId: string, hostUserId: number) => {
    const lounge = requireLoungeById(loungeId);
    if (lounge.hostUserId !== hostUserId) {
      throw new LoungeError(403, "not_host", "Only the host can manage this Lounge.");
    }
    return lounge;
  };

  const requireLoungeByToken = (shareToken: string) => {
    const loungeId = loungeIdByToken.get(shareToken);
    if (!loungeId) throw new LoungeError(404, "lounge_not_found", "This Lounge is no longer live.");
    return requireLoungeById(loungeId);
  };

  const leaveCurrentMembership = (userId: number, exceptLoungeId?: string) => {
    const currentId = loungeIdByMemberUser.get(userId);
    if (!currentId || currentId === exceptLoungeId) return;
    const current = loungesById.get(currentId);
    loungeIdByMemberUser.delete(userId);
    if (!current || current.hostUserId === userId) return;
    const participantId = current.userParticipantIds.get(userId);
    if (!participantId) return;
    current.userParticipantIds.delete(userId);
    current.participants.delete(participantId);
    current.revision += 1;
    broadcastLoungeState(current);
    notifyListChanged();
  };

  const teardownLounge = (lounge: InternalLounge, reason: LoungeEndReason) => {
    loungesById.delete(lounge.id);
    loungeIdByToken.delete(lounge.shareToken);
    if (loungeIdByHostUser.get(lounge.hostUserId) === lounge.id) {
      loungeIdByHostUser.delete(lounge.hostUserId);
    }
    for (const userId of lounge.userParticipantIds.keys()) {
      if (loungeIdByMemberUser.get(userId) === lounge.id) {
        loungeIdByMemberUser.delete(userId);
      }
      hooks.onNotifyUserEnded?.(userId, lounge.id, reason);
    }
    for (const session of [...lounge.guestSessionsByToken.values()]) {
      closeGuestSession(lounge, session, reason);
    }
    lounge.participants.clear();
    lounge.userParticipantIds.clear();
    lounge.codeFailuresByIp.clear();
    hooks.onShareListenerChanged?.();
    notifyListChanged();
  };

  const getActiveLounges = (): LoungeSummary[] =>
    [...loungesById.values()].map(buildSummary).sort((a, b) => b.createdAt - a.createdAt);

  const hasLiveLounges = () => loungesById.size > 0;

  const getLoungeForUser = (userId: number): LoungeSnapshot | null => {
    const hostedId = loungeIdByHostUser.get(userId);
    if (hostedId) {
      const hosted = loungesById.get(hostedId);
      if (hosted) return buildSnapshot(hosted, "host");
    }
    const memberId = loungeIdByMemberUser.get(userId);
    if (memberId) {
      const joined = loungesById.get(memberId);
      if (joined) return buildSnapshot(joined, "user");
    }
    return null;
  };

  const requireLiveHostClient = (
    rawClientId: string | null | undefined,
    userId: number,
  ): string | null => {
    const clientId = optionalTrimmed(rawClientId);
    if (!hooks.isClientConnected) return clientId;
    if (!clientId || !hooks.isClientConnected(clientId, userId)) {
      throw new LoungeError(409, "host_disconnected", "Host connection is not active.");
    }
    return clientId;
  };

  const createLounge = (input: {
    hostUserId: number;
    hostName: string;
    hostClientId?: string | null;
    playback: LoungePlaybackInput;
    queue: LoungeTrackInput[];
    guestQueueEnabled?: boolean;
  }): LoungeSnapshot => {
    const hostClientId = requireLiveHostClient(input.hostClientId, input.hostUserId);
    const existingHostedId = loungeIdByHostUser.get(input.hostUserId);
    if (existingHostedId) {
      const existing = loungesById.get(existingHostedId);
      if (existing) teardownLounge(existing, "ended");
    }
    leaveCurrentMembership(input.hostUserId);

    const timestamp = now();
    const id = crypto.randomBytes(9).toString("base64url");
    const shareToken = crypto.randomBytes(16).toString("base64url");
    const hostName = normalizeDisplayName(input.hostName, "Host");
    const hostParticipantId = `u_${input.hostUserId}`;

    const lounge: InternalLounge = {
      id,
      shareToken,
      accessCode: generateAccessCode(),
      hostUserId: input.hostUserId,
      hostParticipantId,
      hostClientId,
      hostName,
      createdAt: timestamp,
      revision: 1,
      guestQueueEnabled: input.guestQueueEnabled ?? true,
      playback: {
        currentTrack: null,
        isPlaying: Boolean(input.playback.isPlaying),
        positionMs: Math.max(0, Math.round(input.playback.positionMs || 0)),
        updatedAtMs: timestamp,
      },
      queue: [],
      participants: new Map(),
      userParticipantIds: new Map([[input.hostUserId, hostParticipantId]]),
      guestSessionsByToken: new Map(),
      guestTokenByParticipantId: new Map(),
      codeFailuresByIp: new Map(),
      nextColorIndex: 1,
    };

    const hostTag = hostAddedBy(lounge);
    lounge.playback.currentTrack = input.playback.currentTrack
      ? toLoungeTrack(input.playback.currentTrack, hostTag)
      : null;
    lounge.queue = input.queue
      .slice(0, LOUNGE_MAX_QUEUE_ITEMS)
      .map((item) => toLoungeTrack(item, hostTag));
    lounge.participants.set(hostParticipantId, {
      id: hostParticipantId,
      name: hostName,
      kind: "host",
      userId: input.hostUserId,
      colorSlot: 1,
      joinedAt: timestamp,
    });

    loungesById.set(id, lounge);
    loungeIdByToken.set(shareToken, id);
    loungeIdByHostUser.set(input.hostUserId, id);
    loungeIdByMemberUser.set(input.hostUserId, id);

    hooks.onShareListenerChanged?.();
    notifyListChanged();
    return buildSnapshot(lounge, "host");
  };

  const endLounge = (loungeId: string, hostUserId: number) => {
    const lounge = requireHostLounge(loungeId, hostUserId);
    teardownLounge(lounge, "ended");
  };

  const endHostedLoungesForUser = (userId: number, reason: LoungeEndReason = "ended") => {
    const hostedId = loungeIdByHostUser.get(userId);
    if (hostedId) {
      const lounge = loungesById.get(hostedId);
      if (lounge) teardownLounge(lounge, reason);
    }
    leaveCurrentMembership(userId);
  };

  const joinAsUser = (loungeId: string, user: { userId: number; name: string }): LoungeSnapshot => {
    const lounge = requireLoungeById(loungeId);
    if (lounge.hostUserId === user.userId) {
      return buildSnapshot(lounge, "host");
    }
    leaveCurrentMembership(user.userId, lounge.id);

    const existingParticipantId = lounge.userParticipantIds.get(user.userId);
    if (!existingParticipantId) {
      if (lounge.participants.size >= LOUNGE_MAX_LISTENERS) {
        throw new LoungeError(409, "lounge_full", "This Lounge is full right now.");
      }
      const participantId = `u_${user.userId}`;
      const participant: LoungeParticipant = {
        id: participantId,
        name: normalizeDisplayName(user.name, "Listener"),
        kind: "user",
        userId: user.userId,
        colorSlot: nextColorSlot(lounge),
        joinedAt: now(),
      };
      lounge.participants.set(participantId, participant);
      lounge.userParticipantIds.set(user.userId, participantId);
      loungeIdByMemberUser.set(user.userId, lounge.id);
      lounge.revision += 1;
      broadcastLoungeState(lounge);
      notifyListChanged();
    }
    return buildSnapshot(lounge, "user");
  };

  const leaveAsUser = (loungeId: string, userId: number) => {
    const lounge = loungesById.get(loungeId);
    if (!lounge) return;
    if (lounge.hostUserId === userId) {
      teardownLounge(lounge, "ended");
      return;
    }
    const participantId = lounge.userParticipantIds.get(userId);
    if (!participantId) return;
    lounge.userParticipantIds.delete(userId);
    lounge.participants.delete(participantId);
    if (loungeIdByMemberUser.get(userId) === lounge.id) {
      loungeIdByMemberUser.delete(userId);
    }
    lounge.revision += 1;
    broadcastLoungeState(lounge);
    notifyListChanged();
  };

  const claimHostConnection = (
    loungeId: string,
    hostUserId: number,
    rawClientId: string,
  ): LoungeSnapshot => {
    const lounge = requireHostLounge(loungeId, hostUserId);
    const clientId = optionalTrimmed(rawClientId);
    if (!clientId) {
      throw new LoungeError(400, "invalid_host_client", "Missing host connection ID.");
    }
    if (hooks.isClientConnected && !hooks.isClientConnected(clientId, hostUserId)) {
      throw new LoungeError(409, "host_disconnected", "Host connection is not active.");
    }
    if (lounge.hostClientId === clientId) {
      return buildSnapshot(lounge, "host");
    }
    if (
      lounge.hostClientId &&
      (!hooks.isClientConnected || hooks.isClientConnected(lounge.hostClientId, hostUserId))
    ) {
      throw new LoungeError(
        409,
        "host_conflict",
        "Another tab is already controlling playback for this Lounge.",
      );
    }
    lounge.hostClientId = clientId;
    lounge.revision += 1;
    broadcastLoungeState(lounge);
    return buildSnapshot(lounge, "host");
  };

  const assertActiveHostClient = (lounge: InternalLounge, rawClientId?: string | null) => {
    const clientId = requireLiveHostClient(rawClientId, lounge.hostUserId);
    if (lounge.hostClientId && clientId !== lounge.hostClientId) {
      throw new LoungeError(
        409,
        "host_superseded",
        "Another tab is controlling playback for this Lounge.",
      );
    }
    if (hooks.isClientConnected && !lounge.hostClientId) {
      throw new LoungeError(409, "host_disconnected", "Host connection is not active.");
    }
  };

  const updateHostState = (
    loungeId: string,
    hostUserId: number,
    input: {
      playback: LoungePlaybackInput;
      queue: LoungeTrackInput[];
      hostClientId?: string | null;
    },
  ): LoungeSnapshot => {
    const lounge = requireHostLounge(loungeId, hostUserId);
    assertActiveHostClient(lounge, input.hostClientId);
    const existingByEntryId = new Map<string, LoungeTrack>();
    if (lounge.playback.currentTrack) {
      existingByEntryId.set(lounge.playback.currentTrack.entryId, lounge.playback.currentTrack);
    }
    for (const item of lounge.queue) {
      existingByEntryId.set(item.entryId, item);
    }

    const previousTrackKey = lounge.playback.currentTrack?.entryId ?? null;
    const previousPlaying = lounge.playback.isPlaying;
    const hostTag = hostAddedBy(lounge);
    const timestamp = now();

    lounge.playback = {
      currentTrack: input.playback.currentTrack
        ? toLoungeTrack(input.playback.currentTrack, hostTag, existingByEntryId)
        : null,
      isPlaying: Boolean(input.playback.isPlaying),
      positionMs: Math.max(0, Math.round(input.playback.positionMs || 0)),
      updatedAtMs: timestamp,
    };
    lounge.queue = input.queue
      .slice(0, LOUNGE_MAX_QUEUE_ITEMS)
      .map((item) => toLoungeTrack(item, hostTag, existingByEntryId));
    lounge.revision += 1;

    broadcastLoungeState(lounge);
    if (
      (lounge.playback.currentTrack?.entryId ?? null) !== previousTrackKey ||
      lounge.playback.isPlaying !== previousPlaying
    ) {
      notifyListChanged();
    }
    return buildSnapshot(lounge, "host");
  };

  const updateSettings = (
    loungeId: string,
    hostUserId: number,
    input: { guestQueueEnabled?: boolean; regenerateCode?: boolean },
  ): LoungeSnapshot => {
    const lounge = requireHostLounge(loungeId, hostUserId);
    let changed = false;
    if (
      typeof input.guestQueueEnabled === "boolean" &&
      input.guestQueueEnabled !== lounge.guestQueueEnabled
    ) {
      lounge.guestQueueEnabled = input.guestQueueEnabled;
      changed = true;
    }
    if (input.regenerateCode) {
      lounge.accessCode = generateAccessCode();
      lounge.codeFailuresByIp.clear();
      changed = true;
    }
    if (changed) {
      lounge.revision += 1;
      broadcastLoungeState(lounge);
      notifyListChanged();
    }
    return buildSnapshot(lounge, "host");
  };

  const kickParticipant = (
    loungeId: string,
    hostUserId: number,
    participantId: string,
  ): LoungeSnapshot => {
    const lounge = requireHostLounge(loungeId, hostUserId);
    if (participantId === lounge.hostParticipantId) {
      throw new LoungeError(400, "cannot_kick_host", "You cannot remove yourself from the Lounge.");
    }
    const target = lounge.participants.get(participantId);
    if (!target) {
      throw new LoungeError(
        404,
        "participant_not_found",
        "That listener is no longer in the Lounge.",
      );
    }

    if (target.kind === "guest") {
      const guestToken = lounge.guestTokenByParticipantId.get(participantId);
      const session = guestToken ? lounge.guestSessionsByToken.get(guestToken) : null;
      if (session) {
        closeGuestSession(lounge, session, "kicked");
      } else {
        lounge.participants.delete(participantId);
      }
    } else if (target.userId != null) {
      lounge.userParticipantIds.delete(target.userId);
      lounge.participants.delete(participantId);
      if (loungeIdByMemberUser.get(target.userId) === lounge.id) {
        loungeIdByMemberUser.delete(target.userId);
      }
      hooks.onNotifyUserEnded?.(target.userId, lounge.id, "kicked");
    }

    lounge.revision += 1;
    broadcastLoungeState(lounge);
    notifyListChanged();
    return buildSnapshot(lounge, "host");
  };

  const removeQueuedTrack = (
    loungeId: string,
    hostUserId: number,
    entryId: string,
  ): LoungeSnapshot => {
    const lounge = requireHostLounge(loungeId, hostUserId);
    const nextQueue = lounge.queue.filter((item) => item.entryId !== entryId);
    if (nextQueue.length !== lounge.queue.length) {
      lounge.queue = nextQueue;
      lounge.revision += 1;
      broadcastLoungeState(lounge);
    }
    return buildSnapshot(lounge, "host");
  };

  const enqueueTrackInternal = (
    lounge: InternalLounge,
    actor: LoungeAddedBy,
    trackInput: { albumId: number; trackId: number },
  ): LoungeTrack => {
    if (!actor.isHost && !lounge.guestQueueEnabled) {
      throw new LoungeError(403, "queue_locked", "The host has locked guest queueing.");
    }
    if (lounge.queue.length >= LOUNGE_MAX_QUEUE_ITEMS) {
      throw new LoungeError(409, "queue_full", "The Lounge queue is full.");
    }
    if (!actor.isHost) {
      const actorCount = lounge.queue.filter(
        (item) => item.addedBy.participantId === actor.participantId,
      ).length;
      if (actorCount >= LOUNGE_MAX_GUEST_QUEUED_PER_USER) {
        throw new LoungeError(
          429,
          "guest_queue_limit",
          `You can queue up to ${LOUNGE_MAX_GUEST_QUEUED_PER_USER} tracks at a time.`,
        );
      }
    }

    const row = resolveLocalTrack(trackInput.albumId, trackInput.trackId);
    if (!row) {
      throw new LoungeError(404, "track_not_found", "That track is not available in this Library.");
    }

    const entry: LoungeTrack = {
      entryId: `lg_${crypto.randomBytes(8).toString("base64url")}`,
      title: row.track_title,
      artist: row.track_artist_name || row.artist_name,
      album: row.album_title,
      durationMs: row.duration_ms ?? null,
      libraryTrackId: row.track_id,
      libraryAlbumId: row.album_id,
      libraryArtistId: row.artist_id,
      trackMbid: row.track_mbid ?? null,
      albumMbid: row.album_mbid ?? null,
      artistMbid: row.artist_mbid ?? null,
      artworkUrl: `/api/library/artwork/album/${row.album_id}`,
      guestStreamable: true,
      addedBy: actor,
    };

    lounge.queue = [...lounge.queue, entry];
    lounge.revision += 1;
    broadcastLoungeState(lounge);
    return entry;
  };

  const enqueueAsUser = (
    loungeId: string,
    userId: number,
    trackInput: { albumId: number; trackId: number },
  ) => {
    const lounge = requireLoungeById(loungeId);
    const participantId = lounge.userParticipantIds.get(userId);
    const participant = participantId ? lounge.participants.get(participantId) : null;
    if (!participant) {
      throw new LoungeError(403, "not_in_lounge", "Join the Lounge first to add tracks.");
    }
    const track = enqueueTrackInternal(
      lounge,
      {
        participantId: participant.id,
        name: participant.name,
        colorSlot: participant.colorSlot,
        isHost: participant.kind === "host",
      },
      trackInput,
    );
    return {
      track,
      lounge: buildSnapshot(lounge, participant.kind === "host" ? "host" : "user"),
    };
  };

  const getPublicInfoByToken = (shareToken: string) => {
    const loungeId = loungeIdByToken.get(shareToken);
    if (!loungeId) return null;
    const lounge = loungesById.get(loungeId);
    if (!lounge) return null;
    return {
      active: true as const,
      hostName: lounge.hostName,
      listenerCount: lounge.participants.size,
      isPlaying: Boolean(lounge.playback.currentTrack && lounge.playback.isPlaying),
      guestQueueEnabled: lounge.guestQueueEnabled,
    };
  };

  const joinAsGuest = (
    shareToken: string,
    input: { code: string; displayName: string; clientIp: string },
  ) => {
    const lounge = requireLoungeByToken(shareToken);
    const ipKey = input.clientIp || "unknown";
    const timestamp = now();
    const bucket = lounge.codeFailuresByIp.get(ipKey);
    if (bucket && bucket.resetAt > timestamp && bucket.count >= CODE_FAIL_LIMIT) {
      throw new LoungeError(
        429,
        "code_rate_limited",
        "Too many code attempts. Wait a few minutes and try again.",
      );
    }

    if (!safeCodeEquals(lounge.accessCode, input.code)) {
      const nextBucket =
        bucket && bucket.resetAt > timestamp
          ? { count: bucket.count + 1, resetAt: bucket.resetAt }
          : { count: 1, resetAt: timestamp + CODE_FAIL_WINDOW_MS };
      lounge.codeFailuresByIp.set(ipKey, nextBucket);
      throw new LoungeError(401, "invalid_code", "That access code did not match.");
    }

    lounge.codeFailuresByIp.delete(ipKey);
    if (lounge.participants.size >= LOUNGE_MAX_LISTENERS) {
      throw new LoungeError(409, "lounge_full", "This Lounge is full right now.");
    }

    const participantId = `g_${crypto.randomBytes(6).toString("base64url")}`;
    const guestToken = crypto.randomBytes(24).toString("base64url");
    const participant: LoungeParticipant = {
      id: participantId,
      name: normalizeDisplayName(input.displayName, "Guest"),
      kind: "guest",
      userId: null,
      colorSlot: nextColorSlot(lounge),
      joinedAt: timestamp,
    };

    const session: GuestSession = {
      guestToken,
      participantId,
      stream: null,
      heartbeatTimer: null,
      disconnectTimer: null,
    };

    lounge.participants.set(participantId, participant);
    lounge.guestSessionsByToken.set(guestToken, session);
    lounge.guestTokenByParticipantId.set(participantId, guestToken);
    lounge.revision += 1;
    broadcastLoungeState(lounge);
    notifyListChanged();

    return {
      guestToken,
      participant,
      lounge: buildSnapshot(lounge, "guest"),
    };
  };

  const requireGuest = (shareToken: string, guestToken: string | null | undefined) => {
    const lounge = requireLoungeByToken(shareToken);
    const token = guestToken?.trim();
    if (!token) throw new LoungeError(401, "unauthorized", "Enter the access code to join.");
    const session = lounge.guestSessionsByToken.get(token);
    if (!session) {
      throw new LoungeError(401, "unauthorized", "Your Lounge session is no longer active.");
    }
    const participant = lounge.participants.get(session.participantId);
    if (!participant) {
      throw new LoungeError(401, "unauthorized", "Your Lounge session is no longer active.");
    }
    return { lounge, session, participant };
  };

  const leaveAsGuest = (shareToken: string, guestToken: string) => {
    const loungeId = loungeIdByToken.get(shareToken);
    if (!loungeId) return;
    const lounge = loungesById.get(loungeId);
    if (!lounge) return;
    const session = lounge.guestSessionsByToken.get(guestToken);
    if (!session) return;
    closeGuestSession(lounge, session);
    lounge.revision += 1;
    broadcastLoungeState(lounge);
    notifyListChanged();
  };

  const attachGuestStream = (shareToken: string, guestToken: string, writer: GuestStreamWriter) => {
    const { lounge, session } = requireGuest(shareToken, guestToken);
    if (session.disconnectTimer) {
      clearTimeout(session.disconnectTimer);
      session.disconnectTimer = null;
    }
    if (session.heartbeatTimer) {
      clearInterval(session.heartbeatTimer);
      session.heartbeatTimer = null;
    }
    if (session.stream) {
      try {
        session.stream.close();
      } catch {}
    }
    session.stream = writer;
    writer.send("state", buildSnapshot(lounge, "guest"));

    session.heartbeatTimer = setInterval(() => {
      try {
        writer.comment(`keepalive ${now()}`);
      } catch {}
    }, GUEST_SSE_HEARTBEAT_MS);
    session.heartbeatTimer.unref();

    return () => {
      if (session.stream !== writer) return;
      session.stream = null;
      if (session.heartbeatTimer) {
        clearInterval(session.heartbeatTimer);
        session.heartbeatTimer = null;
      }
      session.disconnectTimer = setTimeout(() => {
        if (session.stream !== null) return;
        if (!lounge.guestSessionsByToken.has(session.guestToken)) return;
        closeGuestSession(lounge, session);
        lounge.revision += 1;
        broadcastLoungeState(lounge);
        notifyListChanged();
      }, GUEST_DISCONNECT_GRACE_MS);
      session.disconnectTimer.unref();
    };
  };

  const searchAsGuest = (
    shareToken: string,
    guestToken: string | null | undefined,
    query: string,
    limit = 20,
  ) => {
    const { lounge } = requireGuest(shareToken, guestToken);
    if (!lounge.guestQueueEnabled) {
      throw new LoungeError(403, "queue_locked", "The host has locked guest search and queueing.");
    }
    return searchLocalTracks(query, limit);
  };

  const searchAsUser = (loungeId: string, userId: number, query: string, limit = 20) => {
    const lounge = requireLoungeById(loungeId);
    const participantId = lounge.userParticipantIds.get(userId);
    const participant = participantId ? lounge.participants.get(participantId) : null;
    if (!participant) {
      throw new LoungeError(403, "not_in_lounge", "Join the Lounge first.");
    }
    if (participant.kind !== "host" && !lounge.guestQueueEnabled) {
      throw new LoungeError(403, "queue_locked", "The host has locked guest search and queueing.");
    }
    return searchLocalTracks(query, limit);
  };

  const enqueueAsGuest = (
    shareToken: string,
    guestToken: string | null | undefined,
    trackInput: { albumId: number; trackId: number },
  ) => {
    const { lounge, participant } = requireGuest(shareToken, guestToken);
    const track = enqueueTrackInternal(
      lounge,
      {
        participantId: participant.id,
        name: participant.name,
        colorSlot: participant.colorSlot,
        isHost: false,
      },
      trackInput,
    );
    return {
      track: { ...track, artworkUrl: null },
      lounge: buildSnapshot(lounge, "guest"),
    };
  };

  const findScopedLoungeTrack = (lounge: InternalLounge, entryId: string) => {
    if (lounge.playback.currentTrack?.entryId === entryId) {
      return lounge.playback.currentTrack;
    }
    return lounge.queue.find((item) => item.entryId === entryId) ?? null;
  };

  const resolveGuestStreamEntry = (
    shareToken: string,
    guestToken: string | null | undefined,
    entryId: string,
  ) => {
    const { lounge } = requireGuest(shareToken, guestToken);
    const entry = findScopedLoungeTrack(lounge, entryId);
    if (!entry || !isPositiveInt(entry.libraryAlbumId) || !isPositiveInt(entry.libraryTrackId)) {
      return null;
    }
    const file = resolvePeerStreamFile(entry.libraryAlbumId, entry.libraryTrackId);
    if (!file) return null;
    return { entry, file };
  };

  const resolveGuestArtworkAlbum = (
    shareToken: string,
    guestToken: string | null | undefined,
    albumId: number,
  ) => {
    const { lounge } = requireGuest(shareToken, guestToken);
    if (!isPositiveInt(albumId)) return false;
    if (lounge.playback.currentTrack?.libraryAlbumId === albumId) return true;
    if (lounge.queue.some((item) => item.libraryAlbumId === albumId)) return true;
    if (lounge.guestQueueEnabled && hasLocalAlbum(albumId)) return true;
    return false;
  };

  const resolveGuestTime = (shareToken: string, guestToken: string | null | undefined) => {
    requireGuest(shareToken, guestToken);
    return { serverTimeMs: now() };
  };

  const broadcastHostTunnelState = () => {
    for (const lounge of loungesById.values()) {
      hooks.onBroadcastUserState?.(lounge.hostUserId, buildSnapshot(lounge, "host"));
    }
  };

  const clear = () => {
    for (const lounge of [...loungesById.values()]) {
      teardownLounge(lounge, "ended");
    }
  };

  return {
    getActiveLounges,
    hasLiveLounges,
    getLoungeForUser,
    createLounge,
    endLounge,
    endHostedLoungesForUser,
    joinAsUser,
    leaveAsUser,
    claimHostConnection,
    updateHostState,
    updateSettings,
    kickParticipant,
    removeQueuedTrack,
    enqueueAsUser,
    searchAsUser,
    getPublicInfoByToken,
    joinAsGuest,
    leaveAsGuest,
    attachGuestStream,
    searchAsGuest,
    enqueueAsGuest,
    resolveGuestStreamEntry,
    resolveGuestArtworkAlbum,
    resolveGuestTime,
    broadcastHostTunnelState,
    clear,
  };
}

export const loungeService = createLoungeManager({
  onShareListenerChanged: () => loungeTransport.onShareListenerChanged?.(),
  onBroadcastUserState: (userId, snapshot) =>
    loungeTransport.onBroadcastUserState?.(userId, snapshot),
  onNotifyUserEnded: (userId, loungeId, reason) =>
    loungeTransport.onNotifyUserEnded?.(userId, loungeId, reason),
  onBroadcastListChanged: (lounges) => loungeTransport.onBroadcastListChanged?.(lounges),
  isClientConnected: (clientId, userId) =>
    loungeTransport.isClientConnected ? loungeTransport.isClientConnected(clientId, userId) : true,
});

onShareTunnelStateChange(() => {
  loungeService.broadcastHostTunnelState();
});

bindLoungeTransport({
  onDisconnectUser: (userId) => loungeService.endHostedLoungesForUser(userId),
  getInitialStateForUser: (userId) => ({
    lounges: loungeService.getActiveLounges(),
    current: loungeService.getLoungeForUser(userId),
  }),
});
