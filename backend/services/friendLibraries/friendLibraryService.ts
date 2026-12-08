import * as v from "valibot";
import { asAppError } from "../../../lib/errors.ts";
import { db } from "../../config/db-sqlite.ts";
import type {
  HubLinksRow,
  LibraryAlbumsRow,
  LibraryArtistsRow,
  LibraryTracksRow,
} from "../../db/rows.ts";
import { dbOps, userOps } from "../../db/helpers/index.ts";
import { activeConnectOrigin } from "../connect/connectClient.ts";
import { friendLists, handleOf } from "../hubFriends.ts";
import { hubLinksEnabled } from "../hubLink.ts";
import {
  buildFallbackIdentityKey,
  buildIdentityKey,
  findLibraryAlbumByArtistTitle,
  findLibraryAlbumByReleaseMbid,
  findLibraryAlbumTrack,
  hideAllFriendLibraryMedia,
  linkLibraryAlbumTrack,
  purgeFriendLibraryMedia,
  removeLibraryMediaFiles,
  setFriendLibraryMediaAvailable,
  upsertLibraryAlbum,
  upsertLibraryArtist,
  upsertLibraryMediaFile,
  upsertLibraryTrack,
  withLibraryScan,
} from "../libraryMediaStore.ts";
import { rebuildLibraryGenreStats } from "../libraryQueryService.ts";
import { rebuildLibrarySearchIndex } from "../librarySearchIndex.ts";
import { logger } from "../logger.ts";
import { syncShareListener } from "../shareLinks/shareListener.ts";
import { hasCloudflared } from "../shareLinks/tunnel.ts";
import { websocketService } from "../websocketService.ts";
import {
  buildFriendMediaPath,
  deleteAllLocalFriendGrants,
  deleteConnectedFriendLibrary,
  deleteLocalFriendGrant,
  getConnectedFriendLibrary,
  listConnectedFriendLibraries,
  listLocalFriendGrants,
  markAllConnectedFriendLibrariesOffline,
  updateConnectedFriendLibraryState,
  updateConnectedFriendTunnelUrl,
  upsertConnectedFriendLibrary,
  upsertLocalFriendGrant,
} from "./friendLibraryStore.ts";
import {
  callFriendHub,
  clearPeerTokenCache,
  fetchHubFriendLibraries,
  fetchPeer,
  FriendLibraryError,
  incomingShareSchema,
  outgoingShareSchema,
  resolveFriendHubLink,
} from "./peerClient.ts";

const peerManifestSchema = v.object({
  revision: v.number(),
  artists: v.array(
    v.object({
      id: v.number(),
      mbid: v.nullable(v.string()),
      name: v.string(),
      sortName: v.nullable(v.string()),
    }),
  ),
  albums: v.array(
    v.object({
      id: v.number(),
      artistId: v.number(),
      mbid: v.nullable(v.string()),
      releaseGroupMbid: v.nullable(v.string()),
      title: v.string(),
      albumArtist: v.nullable(v.string()),
      releaseDate: v.nullable(v.string()),
    }),
  ),
  tracks: v.array(
    v.object({
      id: v.number(),
      albumId: v.number(),
      mbid: v.nullable(v.string()),
      title: v.string(),
      artistName: v.nullable(v.string()),
      artistMbid: v.optional(v.nullable(v.string())),
      artistMbids: v.optional(v.array(v.string())),
      artistTag: v.nullable(v.string()),
      discNumber: v.number(),
      trackNumber: v.number(),
      format: v.nullable(v.string()),
      size: v.number(),
      durationMs: v.nullable(v.number()),
      mtimeMs: v.nullable(v.number()),
    }),
  ),
});

const OFFER_NOTICE_PREFIX = "library-share:";

const forgetOfferNotice = db.prepare<[string]>(
  "DELETE FROM inbox_items WHERE kind = 'friend' AND source_key = ?",
);
const forgetStaleOfferNotices = db.prepare<[string]>(
  `DELETE FROM inbox_items
   WHERE kind = 'friend' AND source_key LIKE 'library-share:%'
     AND source_key NOT IN (SELECT value FROM json_each(?))`,
);
const existingFriendPathsStmt = db
  .prepare<[string], string>(
    "SELECT path FROM library_media_files WHERE source = 'friend' AND friend_library_id = ?",
  )
  .pluck();
const existingArtistByKeyStmt = db.prepare<[string], LibraryArtistsRow>(
  "SELECT * FROM library_artists WHERE identity_key = ?",
);
const updateFriendOnlyArtistStmt = db.prepare<[string, string | null, number, number]>(
  "UPDATE library_artists SET name = ?, sort_name = ?, updated_at = ? WHERE id = ?",
);
const insertFriendArtistStmt = db.prepare<
  [string, string | null, string, string | null, number, number],
  LibraryArtistsRow
>(
  `INSERT INTO library_artists (identity_key, mbid, name, sort_name, created_at, updated_at)
   VALUES (?, ?, ?, ?, ?, ?)
   RETURNING *`,
);
const existingAlbumByKeyStmt = db.prepare<[string], LibraryAlbumsRow>(
  "SELECT * FROM library_albums WHERE identity_key = ?",
);
const existingTrackByKeyStmt = db.prepare<[string], LibraryTracksRow>(
  "SELECT * FROM library_tracks WHERE identity_key = ?",
);
const pruneMovedAlbumTrackPositionStmt = db.prepare<[number, number, number, number]>(
  `DELETE FROM library_album_tracks
   WHERE album_id = ? AND track_id = ? AND (disc_number != ? OR track_number != ?)`,
);
const artistProtectedFromPeerStmt = db
  .prepare<[number, number, number, string], number>(
    `SELECT CASE WHEN EXISTS (
       SELECT 1 FROM library_management WHERE entity_kind = 'artist' AND entity_id = ?
     ) OR EXISTS (
       SELECT 1
       FROM library_albums AS album
       JOIN library_management AS management
         ON management.entity_kind = 'album' AND management.entity_id = album.id
       WHERE album.artist_id = ?
     ) OR EXISTS (
       SELECT 1
       FROM library_albums AS album
       JOIN library_album_tracks AS album_track ON album_track.album_id = album.id
       JOIN library_media_files AS media
         ON media.track_id = album_track.track_id
         AND (media.album_id = album.id OR media.album_id IS NULL)
       WHERE album.artist_id = ?
         AND (media.source != 'friend' OR media.friend_library_id IS NULL OR media.friend_library_id != ?)
     ) THEN 1 ELSE 0 END`,
  )
  .pluck();
const albumProtectedFromPeerStmt = db
  .prepare<[number, number, string], number>(
    `SELECT CASE WHEN EXISTS (
       SELECT 1 FROM library_management WHERE entity_kind = 'album' AND entity_id = ?
     ) OR EXISTS (
       SELECT 1
       FROM library_album_tracks AS album_track
       JOIN library_media_files AS media
         ON media.track_id = album_track.track_id
         AND (media.album_id = album_track.album_id OR media.album_id IS NULL)
       WHERE album_track.album_id = ?
         AND (media.source != 'friend' OR media.friend_library_id IS NULL OR media.friend_library_id != ?)
     ) THEN 1 ELSE 0 END`,
  )
  .pluck();
const trackProtectedFromPeerStmt = db
  .prepare<[number, string], number>(
    `SELECT CASE WHEN EXISTS (
       SELECT 1
       FROM library_media_files AS media
       WHERE media.track_id = ?
         AND (media.source != 'friend' OR media.friend_library_id IS NULL OR media.friend_library_id != ?)
     ) THEN 1 ELSE 0 END`,
  )
  .pluck();

function isSameActiveHubLink(expected: { user_id: number; token: string } | null) {
  if (!expected) return false;
  const current = resolveFriendHubLink();
  return Boolean(
    current && current.user_id === expected.user_id && current.token === expected.token,
  );
}

function notifyFriendLibrariesUpdated() {
  websocketService.broadcast("library", { type: "friend_libraries_updated" });
}

function refreshFriendLibraryIndexes() {
  rebuildLibrarySearchIndex();
  rebuildLibraryGenreStats();
}

function reconcileLocalGrants(
  outgoing: {
    id: string;
    handle: string;
    accountId: string;
    createdAt: number;
    acceptedAt: number | null;
  }[],
) {
  const remoteIds = new Set(outgoing.map((item) => item.id));
  let changed = false;

  for (const local of listLocalFriendGrants()) {
    if (!remoteIds.has(local.grant_id)) {
      deleteLocalFriendGrant(local.grant_id);
      changed = true;
    }
  }
  for (const item of outgoing) {
    const existing = listLocalFriendGrants().find((row) => row.grant_id === item.id);
    const accepted = item.acceptedAt !== null;
    if (!existing || Boolean(existing.accepted) !== accepted || existing.handle !== item.handle) {
      upsertLocalFriendGrant({
        grantId: item.id,
        accountId: item.accountId,
        handle: item.handle,
        accepted,
        createdAt: item.createdAt,
      });
      changed = true;
    }
  }

  if (changed) void syncShareListener();
}

function syncPendingOfferInboxNotices(
  incoming: { id: string; handle: string; acceptedAt: number | null; createdAt: number }[],
) {
  const pending = incoming.filter((item) => item.acceptedAt === null);
  const keys = pending.map((item) => `${OFFER_NOTICE_PREFIX}${item.id}`);
  const admins = userOps
    .getAllUsers()
    .filter((user) => user.role === "admin" && user.status === "active");

  db.transaction(() => {
    forgetStaleOfferNotices.run(JSON.stringify(keys));
    for (const admin of admins) {
      for (const offer of pending) {
        dbOps.upsertInboxItem({
          userId: admin.id,
          kind: "friend",
          sourceKey: `${OFFER_NOTICE_PREFIX}${offer.id}`,
          title: `@${offer.handle}`,
          subtitle: "Shared their library with you",
          href: "?settings=library",
          metadata: {
            handle: offer.handle,
            grantId: offer.id,
            libraryShare: true,
            at: offer.createdAt,
          },
        });
      }
    }
  })();
}

function disconnectLocalFriendLibrary(grantId: string) {
  clearPeerTokenCache(grantId);
  purgeFriendLibraryMedia(grantId);
  deleteConnectedFriendLibrary(grantId);
  forgetOfferNotice.run(`${OFFER_NOTICE_PREFIX}${grantId}`);
  refreshFriendLibraryIndexes();
  notifyFriendLibrariesUpdated();
}

export async function getFriendLibrariesOverview(_userId?: number) {
  const available = hubLinksEnabled();
  const link = resolveFriendHubLink();
  const connectedLocal = listConnectedFriendLibraries();
  const cloudflaredInstalled = await hasCloudflared();
  const connectUrl = activeConnectOrigin();

  if (!available || !link) {
    return {
      linked: false,
      hubAvailable: available,
      canHostTunnel: Boolean(connectUrl) || cloudflaredInstalled,
      usingConnect: Boolean(connectUrl),
      connectShareLimit: 5,
      connected: connectedLocal.map((row) => ({
        id: row.id,
        handle: row.handle,
        instanceId: row.instance_id,
        serverName: row.server_name,
        colorSlot: row.color_slot,
        status: row.status,
        trackCount: row.track_count,
        lastSyncedAt: row.last_synced_at,
        lastError: row.last_error,
      })),
      pendingIncoming: [] as {
        id: string;
        handle: string;
        instanceId: string;
        serverName: string | null;
        createdAt: number;
      }[],
      outgoing: listLocalFriendGrants().map((row) => ({
        id: row.grant_id,
        handle: row.handle,
        accepted: row.accepted === 1,
        createdAt: row.created_at,
      })),
      eligibleFriends: [] as { handle: string }[],
    };
  }

  const [hubData, friendsData] = await Promise.all([
    fetchHubFriendLibraries(link),
    friendLists(link.user_id).catch(() => ({ state: "none" as const })),
  ]);

  if (!isSameActiveHubLink(link)) {
    return {
      linked: false,
      hubAvailable: hubLinksEnabled(),
      canHostTunnel: Boolean(connectUrl) || cloudflaredInstalled,
      usingConnect: Boolean(connectUrl),
      connectShareLimit: 5,
      connected: listConnectedFriendLibraries().map((row) => ({
        id: row.id,
        handle: row.handle,
        instanceId: row.instance_id,
        serverName: row.server_name,
        colorSlot: row.color_slot,
        status: row.status,
        trackCount: row.track_count,
        lastSyncedAt: row.last_synced_at,
        lastError: row.last_error,
      })),
      pendingIncoming: [] as {
        id: string;
        handle: string;
        instanceId: string;
        serverName: string | null;
        createdAt: number;
      }[],
      outgoing: listLocalFriendGrants().map((row) => ({
        id: row.grant_id,
        handle: row.handle,
        accepted: row.accepted === 1,
        createdAt: row.created_at,
      })),
      eligibleFriends: [] as { handle: string }[],
    };
  }

  reconcileLocalGrants(hubData.outgoing);
  syncPendingOfferInboxNotices(hubData.incoming);

  const incomingById = new Map(hubData.incoming.map((item) => [item.id, item]));
  for (const row of connectedLocal) {
    if (!incomingById.has(row.id)) {
      disconnectLocalFriendLibrary(row.id);
    }
  }

  const freshConnected = listConnectedFriendLibraries();
  const connectedIds = new Set(freshConnected.map((row) => row.id));
  const outgoingHandles = new Set(hubData.outgoing.map((item) => item.handle));
  const mutualFriends =
    friendsData.state === "linked" ? friendsData.friends.map((friend) => friend.handle) : [];

  return {
    linked: true,
    hubAvailable: true,
    canHostTunnel: Boolean(connectUrl) || cloudflaredInstalled,
    usingConnect: hubData.connectActive || Boolean(connectUrl),
    connectShareLimit: hubData.connectShareLimit,
    connected: freshConnected.map((row) => ({
      id: row.id,
      handle: row.handle,
      instanceId: row.instance_id,
      serverName: row.server_name,
      colorSlot: row.color_slot,
      status: row.status,
      trackCount: row.track_count,
      lastSyncedAt: row.last_synced_at,
      lastError: row.last_error,
    })),
    pendingIncoming: hubData.incoming
      .filter((item) => item.acceptedAt === null || !connectedIds.has(item.id))
      .map((item) => ({
        id: item.id,
        handle: item.handle,
        instanceId: item.instanceId,
        serverName: item.serverName,
        createdAt: item.createdAt,
      })),
    outgoing: hubData.outgoing.map((item) => ({
      id: item.id,
      handle: item.handle,
      accepted: item.acceptedAt !== null,
      createdAt: item.createdAt,
    })),
    eligibleFriends: mutualFriends
      .filter((handle) => !outgoingHandles.has(handle))
      .map((handle) => ({ handle })),
  };
}

export async function offerFriendLibraryShare(_userId: number, handleInput: string) {
  const link = resolveFriendHubLink();
  if (!link) throw new FriendLibraryError("Link an aurral.org account first.", 409);
  const handle = handleOf(handleInput);
  const response = await callFriendHub(link, "PUT", `/v1/friend-libraries/${handle}`);
  const parsed = v.safeParse(outgoingShareSchema, await response.json().catch(() => null));
  if (!parsed.success) {
    throw new FriendLibraryError("aurral.org returned an unexpected response.", 502);
  }
  if (!isSameActiveHubLink(link)) {
    throw new FriendLibraryError("Link an aurral.org account first.", 409);
  }
  upsertLocalFriendGrant({
    grantId: parsed.output.id,
    accountId: parsed.output.accountId,
    handle: parsed.output.handle,
    accepted: parsed.output.acceptedAt !== null,
    createdAt: parsed.output.createdAt,
  });
  await syncShareListener();
  return parsed.output;
}

export async function acceptFriendLibraryOffer(_userId: number, grantId: string) {
  const link = resolveFriendHubLink();
  if (!link) throw new FriendLibraryError("Link an aurral.org account first.", 409);
  const response = await callFriendHub(link, "POST", `/v1/friend-libraries/${grantId}/accept`);
  const parsed = v.safeParse(incomingShareSchema, await response.json().catch(() => null));
  if (!parsed.success) {
    throw new FriendLibraryError("aurral.org returned an unexpected response.", 502);
  }
  if (!isSameActiveHubLink(link)) {
    throw new FriendLibraryError("Link an aurral.org account first.", 409);
  }
  upsertConnectedFriendLibrary({
    id: parsed.output.id,
    handle: parsed.output.handle,
    instanceId: parsed.output.instanceId,
    serverName: parsed.output.serverName,
    tunnelUrl: parsed.output.tunnelUrl,
  });
  forgetOfferNotice.run(`${OFFER_NOTICE_PREFIX}${grantId}`);
  void syncConnectedFriendLibrary(parsed.output.id, link.user_id);
  return getConnectedFriendLibrary(parsed.output.id);
}

export async function removeFriendLibraryShare(_userId: number, grantId: string) {
  const link = resolveFriendHubLink();
  if (link) {
    await callFriendHub(link, "DELETE", `/v1/friend-libraries/${grantId}`).catch((error) => {
      if (error instanceof FriendLibraryError && error.status === 404) return;
      throw error;
    });
  }
  deleteLocalFriendGrant(grantId);
  if (getConnectedFriendLibrary(grantId)) {
    disconnectLocalFriendLibrary(grantId);
  } else {
    forgetOfferNotice.run(`${OFFER_NOTICE_PREFIX}${grantId}`);
  }
  await syncShareListener();
}

const inFlightFriendSyncs = new Map<
  string,
  Promise<
    | { status: "missing" }
    | { status: "offline" }
    | { status: "online"; changed: boolean; trackCount?: number }
  >
>();

export function syncConnectedFriendLibrary(
  grantId: string,
  userId?: number,
  expectedLink?: HubLinksRow,
) {
  const existing = inFlightFriendSyncs.get(grantId);
  if (existing) return existing;
  const run = runSyncConnectedFriendLibrary(grantId, userId, expectedLink).finally(() => {
    if (inFlightFriendSyncs.get(grantId) === run) {
      inFlightFriendSyncs.delete(grantId);
    }
  });
  inFlightFriendSyncs.set(grantId, run);
  return run;
}

type ParsedPeerManifest = v.InferOutput<typeof peerManifestSchema>;

function applyFriendStatusUpdate(
  grantId: string,
  initiatingLink: HubLinksRow,
  {
    available,
    status,
    lastError,
    lastSyncedAt,
  }: {
    available: boolean;
    status: "online" | "offline";
    lastError: string | null;
    lastSyncedAt?: number | null;
  },
) {
  const applied = db.transaction(() => {
    if (!isSameActiveHubLink(initiatingLink)) return null;
    const current = getConnectedFriendLibrary(grantId);
    if (!current) return null;
    const mediaChanged = setFriendLibraryMediaAvailable(grantId, available);
    const statusChanged = current.status !== status;
    updateConnectedFriendLibraryState(grantId, {
      status,
      lastRevision: current.last_revision,
      trackCount: current.track_count,
      ...(lastSyncedAt !== undefined && { lastSyncedAt }),
      lastError,
    });
    return { mediaChanged, statusChanged };
  })();
  if (!applied) return null;
  if (applied.mediaChanged > 0) refreshFriendLibraryIndexes();
  if (applied.mediaChanged > 0 || applied.statusChanged) notifyFriendLibrariesUpdated();
  return applied;
}

function resolveFriendAlbumIdentityKey(
  album: ParsedPeerManifest["albums"][number],
  localArtistIdentityKey: string,
  releaseAlbum: LibraryAlbumsRow | null,
) {
  if (releaseAlbum?.identity_key) return releaseAlbum.identity_key;
  if (album.releaseGroupMbid) return buildIdentityKey("release-group", album.releaseGroupMbid);
  if (album.mbid) return buildIdentityKey("album", album.mbid);
  return buildFallbackIdentityKey("album", localArtistIdentityKey, album.title);
}

function isArtistProtectedFromPeer(artistId: number, grantId: string) {
  return Boolean(artistProtectedFromPeerStmt.get(artistId, artistId, artistId, grantId));
}

function maybeUpdateFriendOnlyArtist(
  existingArtist: LibraryArtistsRow,
  artist: ParsedPeerManifest["artists"][number],
  grantId: string,
): LibraryArtistsRow {
  const nextSortName = artist.sortName ?? null;
  const changed = existingArtist.name !== artist.name || nextSortName !== existingArtist.sort_name;
  if (!changed || isArtistProtectedFromPeer(existingArtist.id, grantId)) {
    return existingArtist;
  }
  const sortName = artist.sortName ?? existingArtist.sort_name;
  updateFriendOnlyArtistStmt.run(artist.name, sortName, Date.now(), existingArtist.id);
  return { ...existingArtist, name: artist.name, sort_name: sortName };
}

function upsertPeerArtist(
  artist: ParsedPeerManifest["artists"][number],
  grantId: string,
): LibraryArtistsRow {
  const identityKey = artist.mbid
    ? buildIdentityKey("mbid", artist.mbid)
    : buildFallbackIdentityKey("artist", artist.name);
  const existingArtist = identityKey ? existingArtistByKeyStmt.get(identityKey) : undefined;
  if (existingArtist) {
    return maybeUpdateFriendOnlyArtist(existingArtist, artist, grantId);
  }
  const fallbackKey = artist.mbid ? buildFallbackIdentityKey("artist", artist.name) : null;
  const fallbackArtist = fallbackKey ? existingArtistByKeyStmt.get(fallbackKey) : undefined;
  if (fallbackArtist && identityKey && isArtistProtectedFromPeer(fallbackArtist.id, grantId)) {
    const timestamp = Date.now();
    const inserted = insertFriendArtistStmt.get(
      identityKey,
      artist.mbid,
      artist.name,
      artist.sortName ?? null,
      timestamp,
      timestamp,
    );
    if (inserted) return inserted;
  }
  return upsertLibraryArtist({
    identityKey,
    mbid: artist.mbid,
    name: artist.name,
    sortName: artist.sortName,
  });
}

function findExistingPeerAlbum(
  album: ParsedPeerManifest["albums"][number],
  localArtist: LibraryArtistsRow,
) {
  const untagged = !album.releaseGroupMbid && !album.mbid;
  const titledAlbum = untagged ? findLibraryAlbumByArtistTitle(localArtist.id, album.title) : null;
  const releaseAlbum = findLibraryAlbumByReleaseMbid(album.releaseGroupMbid) ?? titledAlbum ?? null;
  const identityKey = resolveFriendAlbumIdentityKey(album, localArtist.identity_key, releaseAlbum);
  const existingAlbum =
    releaseAlbum ?? (identityKey ? existingAlbumByKeyStmt.get(identityKey) : undefined);
  return { identityKey, existingAlbum };
}

function upsertPeerAlbum(
  album: ParsedPeerManifest["albums"][number],
  localArtist: LibraryArtistsRow,
  remoteArtist: ParsedPeerManifest["artists"][number] | undefined,
  grantId: string,
) {
  const { identityKey, existingAlbum } = findExistingPeerAlbum(album, localArtist);
  const preserveAlbum = Boolean(
    existingAlbum && albumProtectedFromPeerStmt.get(existingAlbum.id, existingAlbum.id, grantId),
  );
  const row =
    preserveAlbum && existingAlbum
      ? existingAlbum
      : upsertLibraryAlbum({
          identityKey,
          mbid: album.mbid,
          releaseGroupMbid: album.releaseGroupMbid,
          artistId: localArtist.id,
          title: album.title,
          albumArtist: album.albumArtist ?? remoteArtist?.name ?? null,
          releaseDate: album.releaseDate,
        });
  return { row, protected: preserveAlbum };
}

function resolvePeerTrackIdentity(
  track: ParsedPeerManifest["tracks"][number],
  localAlbum: LibraryAlbumsRow,
  discNumber: number,
  trackNumber: number,
) {
  const listedTrack = track.mbid
    ? null
    : findLibraryAlbumTrack(localAlbum.identity_key, {
        title: track.title,
        discNumber,
        trackNumber,
      });
  if (listedTrack?.identity_key) {
    return { identityKey: listedTrack.identity_key, existingTrack: listedTrack };
  }
  const identityKey = track.mbid
    ? buildIdentityKey("recording", track.mbid)
    : buildFallbackIdentityKey(
        "track",
        localAlbum.identity_key,
        discNumber,
        trackNumber,
        track.title,
      );
  const existingTrack =
    listedTrack ?? (identityKey ? existingTrackByKeyStmt.get(identityKey) : undefined);
  return { identityKey, existingTrack };
}

function isTrackProtectedFromPeer(
  existingTrack: LibraryTracksRow | null | undefined,
  grantId: string,
) {
  if (!existingTrack) return false;
  return (
    existingTrack.monitored === 1 ||
    Boolean(trackProtectedFromPeerStmt.get(existingTrack.id, grantId))
  );
}

function upsertPeerTrack({
  track,
  localAlbumEntry,
  remoteAlbum,
  remoteArtist,
  grantId,
  scanId,
  seenPaths,
}: {
  track: ParsedPeerManifest["tracks"][number];
  localAlbumEntry: { row: LibraryAlbumsRow; protected: boolean };
  remoteAlbum: ParsedPeerManifest["albums"][number];
  remoteArtist: ParsedPeerManifest["artists"][number] | null;
  grantId: string;
  scanId: number;
  seenPaths: Set<string>;
}) {
  const localAlbum = localAlbumEntry.row;
  const discNumber = track.discNumber || 1;
  const trackNumber = track.trackNumber || 0;
  const artistName = track.artistName ?? remoteArtist?.name ?? remoteAlbum.albumArtist;
  const { identityKey, existingTrack } = resolvePeerTrackIdentity(
    track,
    localAlbum,
    discNumber,
    trackNumber,
  );
  const upsertedTrack =
    existingTrack && isTrackProtectedFromPeer(existingTrack, grantId)
      ? existingTrack
      : upsertLibraryTrack({
          identityKey,
          mbid: track.mbid,
          title: track.title,
          artistName,
          artistMbid: track.artistMbid ?? null,
          artistMbids: track.artistMbids ?? null,
          monitored: false,
        });
  if (!localAlbumEntry.protected) {
    pruneMovedAlbumTrackPositionStmt.run(localAlbum.id, upsertedTrack.id, discNumber, trackNumber);
  }
  linkLibraryAlbumTrack({
    albumId: localAlbum.id,
    trackId: upsertedTrack.id,
    discNumber,
    trackNumber,
    keepPosition: localAlbumEntry.protected,
  });
  const mediaPath = buildFriendMediaPath(grantId, track.albumId, track.id);
  seenPaths.add(mediaPath);
  upsertLibraryMediaFile({
    trackId: upsertedTrack.id,
    albumId: localAlbum.id,
    source: "friend",
    path: mediaPath,
    format: track.format,
    size: track.size,
    mtimeMs: track.mtimeMs,
    durationMs: track.durationMs,
    artistTag: track.artistTag,
    available: true,
    scanId,
    friendLibraryId: grantId,
  });
}

function isConnectedSyncCursorCurrent(
  grantId: string,
  initiatingLink: HubLinksRow,
  startedSyncedAt: number | null,
  startedRevision: number,
) {
  if (!isSameActiveHubLink(initiatingLink)) return false;
  const current = getConnectedFriendLibrary(grantId);
  if (!current) return false;
  return current.last_synced_at === startedSyncedAt && current.last_revision === startedRevision;
}

function importPeerManifestInTransaction({
  grantId,
  initiatingLink,
  startedSyncedAt,
  startedRevision,
  manifest,
  scanId,
  seenPaths,
}: {
  grantId: string;
  initiatingLink: HubLinksRow;
  startedSyncedAt: number | null;
  startedRevision: number;
  manifest: ParsedPeerManifest;
  scanId: number;
  seenPaths: Set<string>;
}) {
  if (!isConnectedSyncCursorCurrent(grantId, initiatingLink, startedSyncedAt, startedRevision)) {
    return false;
  }
  const artistById = new Map(manifest.artists.map((artist) => [artist.id, artist]));
  const albumById = new Map(manifest.albums.map((album) => [album.id, album]));
  const localArtists = new Map<number, LibraryArtistsRow>();
  const localAlbums = new Map<number, { row: LibraryAlbumsRow; protected: boolean }>();

  for (const artist of manifest.artists) {
    localArtists.set(artist.id, upsertPeerArtist(artist, grantId));
  }
  for (const album of manifest.albums) {
    const localArtist = localArtists.get(album.artistId);
    if (!localArtist) continue;
    localAlbums.set(
      album.id,
      upsertPeerAlbum(album, localArtist, artistById.get(album.artistId), grantId),
    );
  }
  for (const track of manifest.tracks) {
    const localAlbumEntry = localAlbums.get(track.albumId);
    const remoteAlbum = albumById.get(track.albumId);
    if (!localAlbumEntry || !remoteAlbum) continue;
    upsertPeerTrack({
      track,
      localAlbumEntry,
      remoteAlbum,
      remoteArtist: artistById.get(remoteAlbum.artistId) ?? null,
      grantId,
      scanId,
      seenPaths,
    });
  }
  const stalePaths = existingFriendPathsStmt
    .all(grantId)
    .filter((existingPath) => !seenPaths.has(existingPath));
  if (stalePaths.length > 0) removeLibraryMediaFiles("friend", stalePaths);
  updateConnectedFriendLibraryState(grantId, {
    status: "online",
    lastRevision: manifest.revision,
    trackCount: seenPaths.size,
    lastSyncedAt: Date.now(),
    lastError: null,
  });
  return true;
}

function offlineErrorForPeerResponse(response: Response | null) {
  if (!response) return "Server is offline or unreachable.";
  if (response.status === 401 || response.status === 403)
    return "Access denied by friend's server.";
  return `Friend server returned ${response.status}.`;
}

function isFriendConnectionActive(grantId: string, initiatingLink: HubLinksRow) {
  return isSameActiveHubLink(initiatingLink) && Boolean(getConnectedFriendLibrary(grantId));
}

function markFriendOfflineStatus(grantId: string, initiatingLink: HubLinksRow, lastError: string) {
  const applied = applyFriendStatusUpdate(grantId, initiatingLink, {
    available: false,
    status: "offline",
    lastError,
  });
  return applied ? { status: "offline" as const } : { status: "missing" as const };
}

async function scanPeerManifest({
  grantId,
  initiatingLink,
  startedSyncedAt,
  startedRevision,
  manifest,
}: {
  grantId: string;
  initiatingLink: HubLinksRow;
  startedSyncedAt: number | null;
  startedRevision: number;
  manifest: ParsedPeerManifest;
}) {
  const seenPaths = new Set<string>();
  const scanState = { appliedManifest: false };
  await withLibraryScan("friend", `friend://${grantId}`, async (scanId) => {
    scanState.appliedManifest = db.transaction(() =>
      importPeerManifestInTransaction({
        grantId,
        initiatingLink,
        startedSyncedAt,
        startedRevision,
        manifest,
        scanId,
        seenPaths,
      }),
    )();
    return {
      filesSeen: manifest.tracks.length,
      filesIndexed: scanState.appliedManifest ? seenPaths.size : 0,
      filesFailed: 0,
    };
  });
  return { applied: scanState.appliedManifest, trackCount: seenPaths.size };
}

async function fetchPeerManifestResponse({
  grantId,
  initiatingLink,
  startedRevision,
  userId,
}: {
  grantId: string;
  initiatingLink: HubLinksRow;
  startedRevision: number;
  userId?: number;
}) {
  const sinceQuery = startedRevision > 0 ? `?since=${startedRevision}` : "";
  const response = await fetchPeer(grantId, `/share/library/manifest${sinceQuery}`, {
    timeoutMs: 30_000,
    userId,
    link: initiatingLink,
  });
  if (!isFriendConnectionActive(grantId, initiatingLink)) {
    return { kind: "result" as const, result: { status: "missing" as const } };
  }
  if (response?.status === 304) {
    const applied = applyFriendStatusUpdate(grantId, initiatingLink, {
      available: true,
      status: "online",
      lastError: null,
      lastSyncedAt: Date.now(),
    });
    return {
      kind: "result" as const,
      result: applied
        ? { status: "online" as const, changed: applied.mediaChanged > 0 }
        : { status: "missing" as const },
    };
  }
  if (!response?.ok) {
    return {
      kind: "result" as const,
      result: markFriendOfflineStatus(
        grantId,
        initiatingLink,
        offlineErrorForPeerResponse(response),
      ),
    };
  }
  const parsed = v.safeParse(peerManifestSchema, await response.json().catch(() => null));
  if (!isFriendConnectionActive(grantId, initiatingLink)) {
    return { kind: "result" as const, result: { status: "missing" as const } };
  }
  if (!parsed.success) {
    return {
      kind: "result" as const,
      result: markFriendOfflineStatus(
        grantId,
        initiatingLink,
        "Received an invalid catalog from friend's server.",
      ),
    };
  }
  return { kind: "manifest" as const, manifest: parsed.output };
}

async function runSyncConnectedFriendLibrary(
  grantId: string,
  userId?: number,
  expectedLink?: HubLinksRow,
) {
  const initiatingLink = expectedLink ?? resolveFriendHubLink();
  const connected = getConnectedFriendLibrary(grantId);
  if (!initiatingLink || !isSameActiveHubLink(initiatingLink) || !connected) {
    return { status: "missing" as const };
  }
  const fetched = await fetchPeerManifestResponse({
    grantId,
    initiatingLink,
    startedRevision: connected.last_revision,
    userId,
  });
  if (fetched.kind === "result") return fetched.result;

  const { applied, trackCount } = await scanPeerManifest({
    grantId,
    initiatingLink,
    startedSyncedAt: connected.last_synced_at,
    startedRevision: connected.last_revision,
    manifest: fetched.manifest,
  });
  if (!applied) return { status: "missing" as const };
  refreshFriendLibraryIndexes();
  notifyFriendLibrariesUpdated();
  return { status: "online" as const, changed: true, trackCount };
}

async function clearFriendLibrariesWhenUnlinked() {
  const grantsRemoved = deleteAllLocalFriendGrants();
  const mediaHidden = hideAllFriendLibraryMedia();
  const librariesMarkedOffline = markAllConnectedFriendLibrariesOffline(
    hubLinksEnabled() ? "aurral.org account unlinked." : "aurral.org accounts are turned off.",
  );
  clearPeerTokenCache();
  if (mediaHidden > 0) refreshFriendLibraryIndexes();
  if (grantsRemoved > 0) await syncShareListener();
  if (grantsRemoved > 0 || mediaHidden > 0 || librariesMarkedOffline > 0) {
    notifyFriendLibrariesUpdated();
  }
}

async function reconcileConnectedFriendLibrary(
  connectedId: string,
  incomingById: Map<string, { id: string; acceptedAt: number | null; tunnelUrl: string | null }>,
  link: HubLinksRow,
) {
  const current = getConnectedFriendLibrary(connectedId);
  if (!current) return;
  const remote = incomingById.get(current.id);
  if (!remote || remote.acceptedAt === null) {
    disconnectLocalFriendLibrary(current.id);
    return;
  }
  if (remote.tunnelUrl && remote.tunnelUrl !== current.tunnel_url) {
    updateConnectedFriendTunnelUrl(current.id, remote.tunnelUrl);
  }
  await syncConnectedFriendLibrary(current.id, link.user_id, link);
}

export async function syncAllFriendLibraries() {
  const link = resolveFriendHubLink();
  if (!hubLinksEnabled() || !link) {
    await clearFriendLibrariesWhenUnlinked();
    return;
  }

  try {
    const hubData = await fetchHubFriendLibraries(link);
    if (!isSameActiveHubLink(link)) return;
    reconcileLocalGrants(hubData.outgoing);
    syncPendingOfferInboxNotices(hubData.incoming);

    const incomingById = new Map(hubData.incoming.map((item) => [item.id, item]));
    for (const connected of listConnectedFriendLibraries()) {
      if (!isSameActiveHubLink(link)) return;
      await reconcileConnectedFriendLibrary(connected.id, incomingById, link);
    }
  } catch (error) {
    logger.info("friends", "Friend library sync skipped", {
      error: asAppError(error)?.message,
    });
  }
}
