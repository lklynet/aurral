import { db } from "../../config/db-sqlite.ts";
import type {
  ConnectedFriendLibrariesRow,
  FriendLibraryDownloadsRow,
  FriendLibraryGrantsRow,
} from "../../db/rows.ts";

export const FRIEND_COLOR_SLOTS = 6;

const FRIEND_PATH_PREFIX = "friend://";

export function buildFriendMediaPath(
  grantId: string,
  remoteAlbumId: number,
  remoteTrackId: number,
) {
  return `${FRIEND_PATH_PREFIX}${grantId}/${remoteAlbumId}/${remoteTrackId}`;
}

export function parseFriendMediaPath(mediaPath: string | null | undefined) {
  if (!mediaPath || !mediaPath.startsWith(FRIEND_PATH_PREFIX)) return null;
  const parts = mediaPath.slice(FRIEND_PATH_PREFIX.length).split("/");
  if (parts.length !== 3) return null;
  const [grantId, albumRaw, trackRaw] = parts;
  const remoteAlbumId = Number(albumRaw);
  const remoteTrackId = Number(trackRaw);
  if (
    !grantId ||
    !Number.isSafeInteger(remoteAlbumId) ||
    remoteAlbumId <= 0 ||
    !Number.isSafeInteger(remoteTrackId) ||
    remoteTrackId <= 0
  ) {
    return null;
  }
  return { grantId, remoteAlbumId, remoteTrackId };
}

const listGrantsStmt = db.prepare<[], FriendLibraryGrantsRow>(
  "SELECT * FROM friend_library_grants ORDER BY handle COLLATE NOCASE",
);
const getGrantStmt = db.prepare<[string], FriendLibraryGrantsRow>(
  "SELECT * FROM friend_library_grants WHERE grant_id = ?",
);
const getGrantByAccountStmt = db.prepare<[string], FriendLibraryGrantsRow>(
  "SELECT * FROM friend_library_grants WHERE account_id = ?",
);
const upsertGrantStmt = db.prepare<[string, string, string, number, number]>(
  `INSERT INTO friend_library_grants (grant_id, account_id, handle, accepted, created_at)
   VALUES (?, ?, ?, ?, ?)
   ON CONFLICT(account_id) DO UPDATE SET
     grant_id = excluded.grant_id,
     handle = excluded.handle,
     accepted = excluded.accepted`,
);
const markGrantAcceptedStmt = db.prepare<[string]>(
  "UPDATE friend_library_grants SET accepted = 1 WHERE grant_id = ?",
);
const deleteGrantStmt = db.prepare<[string]>(
  "DELETE FROM friend_library_grants WHERE grant_id = ?",
);
const deleteAllGrantsStmt = db.prepare<[]>("DELETE FROM friend_library_grants");
const activeGrantCountStmt = db
  .prepare<[], number>("SELECT COUNT(*) FROM friend_library_grants")
  .pluck();
const serverFriendHubOwnerStmt = db
  .prepare<[], number>(
    `SELECT link.user_id
     FROM hub_links AS link
     JOIN users AS u ON u.id = link.user_id
     WHERE u.role = 'admin'
       AND u.status = 'active'
       AND link.linked_at IS NOT NULL
       AND link.broken = 0
     ORDER BY link.linked_at ASC, u.id ASC
     LIMIT 1`,
  )
  .pluck();

export const listLocalFriendGrants = () => listGrantsStmt.all();
export const getLocalFriendGrant = (grantId: string) => getGrantStmt.get(grantId) ?? null;
export const getLocalFriendGrantByAccount = (accountId: string) =>
  getGrantByAccountStmt.get(accountId) ?? null;
export const upsertLocalFriendGrant = (grant: {
  grantId: string;
  accountId: string;
  handle: string;
  accepted: boolean;
  createdAt?: number;
}) => {
  upsertGrantStmt.run(
    grant.grantId,
    grant.accountId,
    grant.handle,
    grant.accepted ? 1 : 0,
    grant.createdAt ?? Date.now(),
  );
};
export const markLocalFriendGrantAccepted = (grantId: string) => {
  markGrantAcceptedStmt.run(grantId);
};
export const deleteLocalFriendGrant = (grantId: string) => {
  deleteGrantStmt.run(grantId);
};
export const deleteAllLocalFriendGrants = () => deleteAllGrantsStmt.run().changes;
export const activeAcceptedGrantCount = () => Number(activeGrantCountStmt.get() ?? 0);
export const serverFriendHubOwnerUserId = () => serverFriendHubOwnerStmt.get() ?? null;

const listConnectedStmt = db.prepare<[], ConnectedFriendLibrariesRow>(
  "SELECT * FROM connected_friend_libraries ORDER BY handle COLLATE NOCASE, created_at",
);
const getConnectedStmt = db.prepare<[string], ConnectedFriendLibrariesRow>(
  "SELECT * FROM connected_friend_libraries WHERE id = ?",
);
const upsertConnectedStmt = db.prepare<
  [string, string, string, string | null, number, string | null, number, number]
>(
  `INSERT INTO connected_friend_libraries
     (id, handle, instance_id, server_name, color_slot, tunnel_url, status, created_at, updated_at)
   VALUES (?, ?, ?, ?, ?, ?, 'syncing', ?, ?)
   ON CONFLICT(id) DO UPDATE SET
     handle = excluded.handle,
     instance_id = excluded.instance_id,
     server_name = excluded.server_name,
     tunnel_url = COALESCE(excluded.tunnel_url, connected_friend_libraries.tunnel_url),
     updated_at = excluded.updated_at`,
);
const updateConnectedStateStmt = db.prepare<
  [string, string | null, number, number, number | null, string | null, number, string]
>(
  `UPDATE connected_friend_libraries
   SET status = ?,
       tunnel_url = COALESCE(?, tunnel_url),
       last_revision = ?,
       track_count = ?,
       last_synced_at = COALESCE(?, last_synced_at),
       last_error = ?,
       updated_at = ?
   WHERE id = ?`,
);
const updateConnectedTunnelStmt = db.prepare<[string | null, number, string]>(
  "UPDATE connected_friend_libraries SET tunnel_url = ?, updated_at = ? WHERE id = ?",
);
const deleteConnectedStmt = db.prepare<[string]>(
  "DELETE FROM connected_friend_libraries WHERE id = ?",
);
const markAllConnectedOfflineStmt = db.prepare<[string, number, string]>(
  `UPDATE connected_friend_libraries
   SET status = 'offline', last_error = ?, updated_at = ?
   WHERE status != 'offline' OR last_error IS NOT ?`,
);

export const listConnectedFriendLibraries = () => listConnectedStmt.all();
export const getConnectedFriendLibrary = (id: string) => getConnectedStmt.get(id) ?? null;

export function nextFriendColorSlot() {
  const used = new Set(listConnectedStmt.all().map((row) => row.color_slot));
  for (let slot = 1; slot <= FRIEND_COLOR_SLOTS; slot += 1) {
    if (!used.has(slot)) return slot;
  }
  return (listConnectedStmt.all().length % FRIEND_COLOR_SLOTS) + 1;
}

export function upsertConnectedFriendLibrary(entry: {
  id: string;
  handle: string;
  instanceId: string;
  serverName?: string | null;
  tunnelUrl?: string | null;
}) {
  const existing = getConnectedStmt.get(entry.id);
  const now = Date.now();
  upsertConnectedStmt.run(
    entry.id,
    entry.handle,
    entry.instanceId,
    entry.serverName ?? null,
    existing?.color_slot ?? nextFriendColorSlot(),
    entry.tunnelUrl ?? null,
    existing?.created_at ?? now,
    now,
  );
  const saved = getConnectedStmt.get(entry.id);
  if (!saved) throw new Error(`Connected friend library ${entry.id} could not be read back`);
  return saved;
}

export function updateConnectedFriendLibraryState(
  id: string,
  state: {
    status: "syncing" | "online" | "offline";
    tunnelUrl?: string | null;
    lastRevision: number;
    trackCount: number;
    lastSyncedAt?: number | null;
    lastError?: string | null;
  },
) {
  updateConnectedStateStmt.run(
    state.status,
    state.tunnelUrl ?? null,
    state.lastRevision,
    state.trackCount,
    state.lastSyncedAt ?? null,
    state.lastError ?? null,
    Date.now(),
    id,
  );
}

export function updateConnectedFriendTunnelUrl(id: string, tunnelUrl: string | null) {
  updateConnectedTunnelStmt.run(tunnelUrl, Date.now(), id);
}

export function deleteConnectedFriendLibrary(id: string) {
  deleteConnectedStmt.run(id);
}

export function markAllConnectedFriendLibrariesOffline(reason: string) {
  return markAllConnectedOfflineStmt.run(reason, Date.now(), reason).changes;
}

const getFriendDownloadStmt = db.prepare<[string], FriendLibraryDownloadsRow>(
  "SELECT * FROM friend_library_downloads WHERE job_id = ?",
);
const saveFriendDownloadStmt = db.prepare<[string, string, number, number, string | null, number]>(
  `INSERT OR REPLACE INTO friend_library_downloads
     (job_id, grant_id, remote_album_id, remote_track_id, format, created_at)
   VALUES (?, ?, ?, ?, ?, ?)`,
);
const deleteFriendDownloadStmt = db.prepare<[string]>(
  "DELETE FROM friend_library_downloads WHERE job_id = ?",
);

export const getFriendLibraryDownload = (jobId: string) => getFriendDownloadStmt.get(jobId) ?? null;
export const saveFriendLibraryDownload = (
  jobId: string,
  entry: { grantId: string; remoteAlbumId: number; remoteTrackId: number; format?: string | null },
) => {
  saveFriendDownloadStmt.run(
    jobId,
    entry.grantId,
    entry.remoteAlbumId,
    entry.remoteTrackId,
    entry.format ?? null,
    Date.now(),
  );
};
export const deleteFriendLibraryDownload = (jobId: string) => {
  deleteFriendDownloadStmt.run(jobId);
};
