import {
  flowPlaylistConfig,
  invalidateFlowPlaylistConfigCache,
  isSyncedStaticPlaylist,
  type StaticPlaylist,
} from "../playlists/flowPlaylistConfig.ts";
import { ownerCan } from "../downloadJobs/playlistOwnerStatus.ts";
import { withPlaylistMutationLock } from "../downloadJobs/downloadLocks.ts";
import { importListFor, requireImportList } from "./importPlaylist.ts";
import { creditVideoPerformers } from "./youtubeVideoCredits.ts";
import { updateStaticPlaylist } from "../playlists/playlistOperations.ts";
import {
  buildCoreTrackIdentity,
  buildImportTrackIdentity,
  buildPlaylistTrackIdentity,
} from "../playlists/playlistTracks.ts";
import { filterBlockedArtistsForUser } from "../discovery/feedback.ts";
import { downloadTracker } from "../downloadJobs/downloadTracker.ts";
import { asAppError } from "../../../lib/errors.ts";
import { logger, safeLogDiagnostic } from "../logger.ts";
import {
  SPOTIFY_RATE_LIMITED_CODE,
  SPOTIFY_RENEW_UNAVAILABLE_CODE,
} from "../spotify/spotifyClient.ts";
import {
  isDownloadOwnerProcess,
  requestDownloadOwner,
} from "../downloadJobs/downloadOwnerClient.ts";

type CodedError = Error & { statusCode?: number; code?: string };
type ImportSource = NonNullable<StaticPlaylist["importSource"]>;
type SyncUser = NonNullable<Parameters<typeof flowPlaylistConfig.canUserAccessStaticPlaylist>[0]>;
type SyncStaticPlaylistImportOptions = { playlistId: string; user?: SyncUser; force?: boolean };

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
// Scheduled Spotify requests go out seconds apart, so a long playlist takes many minutes.
const SCHEDULED_SYNC_TIMEOUT_MS = 30 * MINUTE_MS;
const REQUESTED_SYNC_TIMEOUT_MS = 5 * MINUTE_MS;

// Every playlist on the connection would fail the same way, so the rest wait for the next run.
const connectionUnavailable = (error: ReturnType<typeof asAppError>) =>
  error?.statusCode === 401 ||
  error?.code === SPOTIFY_RENEW_UNAVAILABLE_CODE ||
  error?.code === SPOTIFY_RATE_LIMITED_CODE;

function isImportSourceDue(importSource: ImportSource | null | undefined, now = Date.now()) {
  if (!importSource?.syncEnabled) return false;
  const intervalHours = Number(importSource.syncIntervalHours);
  const intervalMs =
    Number.isFinite(intervalHours) && intervalHours > 0 ? intervalHours * HOUR_MS : 24 * HOUR_MS;
  const lastAttemptAt = Math.max(
    Number(importSource.lastSyncAt || 0),
    Number(importSource.lastSyncFailedAt || 0),
  );
  return !lastAttemptAt || now - lastAttemptAt >= intervalMs;
}

export async function syncStaticPlaylistImport(options: SyncStaticPlaylistImportOptions) {
  if (isDownloadOwnerProcess()) return syncStaticPlaylistImportHere(options);
  const { playlistId, user, force = false } = options;
  try {
    const response = await requestDownloadOwner(
      "syncStaticPlaylistImport",
      [
        {
          playlistId,
          user: user && { id: user.id, role: user.role },
          force,
        },
      ],
      { timeoutMs: force ? REQUESTED_SYNC_TIMEOUT_MS : SCHEDULED_SYNC_TIMEOUT_MS },
    );
    if (!response.ok) {
      const error: CodedError = new Error(response.error.message);
      if (response.error.code) error.code = String(response.error.code);
      if (response.error.statusCode) error.statusCode = response.error.statusCode;
      throw error;
    }
    return response.result;
  } finally {
    invalidateFlowPlaylistConfigCache();
  }
}

type FetchedImportSource = Awaited<ReturnType<ReturnType<typeof requireImportList>["fetch"]>>;

async function updateSyncedImportSource(
  playlistId: string,
  buildNext: (current: ImportSource) => ImportSource | null,
) {
  return withPlaylistMutationLock(playlistId, () => {
    invalidateFlowPlaylistConfigCache();
    const current = flowPlaylistConfig.getStaticPlaylist(playlistId);
    if (!current?.importSource || !isSyncedStaticPlaylist(current)) return false;
    const next = buildNext(current.importSource);
    if (!next) return false;
    flowPlaylistConfig.updateStaticPlaylist(playlistId, { importSource: next });
    return true;
  });
}

async function recordEmptyImportSource(
  playlist: StaticPlaylist,
  importSource: ImportSource,
  externalPlaylistId: string,
) {
  const updated = await updateSyncedImportSource(playlist.id, (current) => ({
    ...current,
    lastSyncAt: Date.now(),
    lastSyncFailedAt: null,
    lastSyncError: null,
  }));
  if (!updated) return false;
  logger.info("playlist-import", "Playlist source is empty for now, so its tracks stay", {
    provider: importSource.provider,
    playlistId: playlist.id,
    externalPlaylistId,
  });
  return true;
}

function computeImportSkipStats(stats: FetchedImportSource["stats"], trackCount: number) {
  const sourceSkipped = {
    unavailable: Number(stats.unavailable || 0),
    podcast: Number(stats.podcast || 0),
    incomplete: Number(stats.incomplete || 0),
    duplicate: Number(stats.duplicate || 0),
  };
  const parsedSourceItems = Number(stats.sourceItems);
  const sourceEntryCount = Number.isFinite(parsedSourceItems)
    ? parsedSourceItems
    : trackCount + Object.values(sourceSkipped).reduce((sum, count) => sum + count, 0);
  return { sourceSkipped, sourceEntryCount };
}

function logImportSyncSummary({
  playlist,
  importSource,
  externalPlaylistId,
  source,
  result,
}: {
  playlist: StaticPlaylist;
  importSource: ImportSource;
  externalPlaylistId: string;
  source: FetchedImportSource;
  result: Awaited<ReturnType<typeof updateStaticPlaylist>>;
}) {
  const { tracks, stats, excluded = [] } = source;
  const previousIdentities = new Set(playlist.tracks.map(buildPlaylistTrackIdentity));
  const savedTracks = result.playlist?.tracks || [];
  const currentIdentities = new Set<string>(savedTracks.map(buildPlaylistTrackIdentity));
  const storedTracks = new Set(savedTracks.map(buildImportTrackIdentity));
  const storedSongs = new Set(savedTracks.map(buildCoreTrackIdentity));
  const acceptedNotStored = tracks.filter(
    (track) =>
      !storedTracks.has(buildImportTrackIdentity(track)) &&
      !(!track.albumName && storedSongs.has(buildCoreTrackIdentity(track))),
  );
  const { sourceSkipped, sourceEntryCount } = computeImportSkipStats(stats, tracks.length);
  if (excluded.length > 0) {
    logger.debug("playlist-import", "Source entries excluded from playlist sync", {
      provider: importSource.provider,
      playlistId: playlist.id,
      excludedCount: excluded.length,
      entries: excluded.slice(0, 100),
    });
  }
  if (acceptedNotStored.length > 0) {
    logger.debug("playlist-import", "Accepted source tracks absent from saved playlist", {
      provider: importSource.provider,
      playlistId: playlist.id,
      trackCount: acceptedNotStored.length,
      tracks: acceptedNotStored.slice(0, 100).map((track) => ({
        artistName: track.artistName,
        trackName: track.trackName,
      })),
    });
  }
  const tracksQueued = Number(result.tracksQueued || 0);
  logger.info("playlist-import", "Playlist import sync completed", {
    provider: importSource.provider,
    playlistName: playlist.name,
    playlistId: playlist.id,
    ...(importSource.provider !== "youtube-music-playlist" && { externalPlaylistId }),
    sourceEntryCount,
    acceptedTrackCount: tracks.length,
    spotifyItemOnlyCount: Number(stats.itemOnly || 0),
    acceptedNotStoredCount: acceptedNotStored.length,
    previousTrackCount: playlist.tracks.length,
    playlistTrackCount: savedTracks.length,
    tracksAdded: [...currentIdentities].filter((id) => !previousIdentities.has(id)).length,
    tracksRemoved: [...previousIdentities].filter((id) => !currentIdentities.has(id)).length,
    tracksQueued,
    sourceSkipped,
  });
}

async function recordImportSourceGone(
  playlist: StaticPlaylist,
  importSource: ImportSource,
  message: string | undefined,
) {
  const updated = await updateSyncedImportSource(playlist.id, (current) => ({
    ...current,
    syncEnabled: false,
    lastSyncAt: Date.now(),
    lastSyncError: message || "The source is gone.",
  }));
  if (!updated) return { skipped: true, reason: "detached" };
  logger.info("playlist-import", "Playlist source is gone, so sync stopped", {
    provider: importSource.provider,
    playlistId: playlist.id,
  });
  return { skipped: true, reason: "source-gone" };
}

async function handleImportSyncError(
  playlist: StaticPlaylist,
  importSource: ImportSource,
  error: unknown,
): Promise<string> {
  const appError = asAppError(error);
  if (appError?.code === "PLAYLIST_SOURCE_GONE") {
    return (await recordImportSourceGone(playlist, importSource, appError.message)).reason;
  }
  logger.error("playlist-import", "Playlist import sync failed", {
    provider: importSource.provider,
    playlistName: playlist.name,
    playlistId: playlist.id,
    reason: safeLogDiagnostic(error),
  });
  const lastSyncError = String(appError?.message || "").trim() || "Playlist sync failed";
  const retryNextRun = connectionUnavailable(appError);
  await updateSyncedImportSource(playlist.id, (current) =>
    retryNextRun && current.lastSyncError === lastSyncError
      ? null
      : {
          ...current,
          lastSyncError,
          ...(!retryNextRun && { lastSyncFailedAt: Date.now() }),
        },
  );
  throw error;
}

async function fetchImportSourceForSync(
  importSource: ImportSource,
  ownerUserId: number | undefined,
  externalPlaylistId: string,
  background: boolean,
) {
  const list = requireImportList(importSource.provider);
  return list
    .fetch({
      userId: ownerUserId,
      externalId: externalPlaylistId,
      externalUsername: importSource.externalUsername,
      forceRefresh: true,
      background,
    })
    .catch((error: unknown) => {
      if (list.rotating && asAppError(error)?.code === "PLAYLIST_NOT_FOUND") return null;
      throw error;
    });
}

// A sync also restores songs that were unblocked or lost their download, so those still need a full read.
function isUnchanged(
  playlist: StaticPlaylist,
  importSource: ImportSource,
  version: string | null | undefined,
) {
  if (!version || version !== importSource.sourceVersion) return false;
  const tracks =
    playlist.ownerUserId == null
      ? playlist.tracks
      : filterBlockedArtistsForUser(String(playlist.ownerUserId), playlist.tracks);
  return (
    tracks.length === playlist.tracks.length &&
    tracks.length === importSource.lastSyncTrackCount &&
    tracks.every((track) => downloadTracker.getJob(track.canonicalJobId))
  );
}

async function recordUnchangedImportSource(playlist: StaticPlaylist) {
  const updated = await updateSyncedImportSource(playlist.id, (current) => ({
    ...current,
    lastSyncAt: Date.now(),
    lastSyncFailedAt: null,
    lastSyncError: null,
  }));
  return updated ? "unchanged" : "detached";
}

async function applyFetchedImportSource(
  playlist: StaticPlaylist,
  importSource: ImportSource,
  externalPlaylistId: string,
  fetched: FetchedImportSource,
  sourceVersion: string | null | undefined,
) {
  const source = {
    ...fetched,
    tracks: await creditVideoPerformers(fetched.tracks, playlist.tracks),
  };
  const result = await updateStaticPlaylist({
    playlistId: playlist.id,
    tracks: source.tracks,
    description: source.description,
    hasTracksUpdate: true,
    hasImportSourceUpdate: true,
    importSource: {
      ...(source.artworkUrl && { artworkUrl: source.artworkUrl }),
      lastSyncAt: Date.now(),
      lastSyncFailedAt: null,
      lastSyncError: null,
      lastSyncTrackCount: source.tracks.length,
      sourceVersion,
    },
    mergeImportSource: true,
  });
  if (!result.playlist) return null;
  logImportSyncSummary({ playlist, importSource, externalPlaylistId, source, result });
  return {
    trackCount: source.tracks.length,
    tracksQueued: Number(result.tracksQueued || 0),
    tracksReused: Number(result.tracksReused || 0),
  };
}

function assertSyncPlaylistAccess(user: SyncUser | undefined, playlist: StaticPlaylist) {
  if (!flowPlaylistConfig.canUserAccessStaticPlaylist(user, playlist)) {
    const error: CodedError = new Error("Playlist not found");
    error.statusCode = 404;
    throw error;
  }
}

async function applyOrSkipFetchedImportSource(
  playlist: StaticPlaylist,
  importSource: ImportSource,
  externalPlaylistId: string,
  source: FetchedImportSource | null,
  sourceVersion: string | null | undefined,
) {
  if (!source) {
    const updated = await recordEmptyImportSource(playlist, importSource, externalPlaylistId);
    return { skipped: true, reason: updated ? "source-empty" : "detached" };
  }
  const applied = await applyFetchedImportSource(
    playlist,
    importSource,
    externalPlaylistId,
    source,
    sourceVersion,
  );
  if (!applied) return { skipped: true, reason: "detached" };
  return {
    skipped: false,
    trackCount: applied.trackCount,
    tracksQueued: applied.tracksQueued,
    tracksReused: applied.tracksReused,
  };
}

const syncRequested = (source: ImportSource, force: boolean) => force || isImportSourceDue(source);

async function syncSmart(playlist: StaticPlaylist) {
  const { saveSmartPlaylist } = await import("../smartPlaylists/save.ts");
  const saved =
    playlist.ownerUserId && (await saveSmartPlaylist(playlist.ownerUserId, playlist.id));
  return saved
    ? {
        skipped: false,
        trackCount: saved.trackCount,
        tracksReused: saved.trackCount,
        tracksQueued: 0,
      }
    : { skipped: true, reason: "detached" };
}

async function syncFromSource(
  playlist: StaticPlaylist,
  importSource: ImportSource,
  ownerUserId: number | undefined,
  force: boolean,
) {
  const externalPlaylistId = String(importSource.externalId || "").trim();
  const version = await requireImportList(importSource.provider).version?.(
    ownerUserId,
    externalPlaylistId,
    !force,
  );
  if (!force && isUnchanged(playlist, importSource, version)) {
    return { skipped: true, reason: await recordUnchangedImportSource(playlist) };
  }
  const source = await fetchImportSourceForSync(
    importSource,
    ownerUserId,
    externalPlaylistId,
    !force,
  );
  return applyOrSkipFetchedImportSource(
    playlist,
    importSource,
    externalPlaylistId,
    source,
    version,
  );
}

export async function syncStaticPlaylistImportHere({
  playlistId,
  user,
  force = false,
}: SyncStaticPlaylistImportOptions) {
  const playlist = flowPlaylistConfig.getStaticPlaylist(playlistId);
  const importSource = isSyncedStaticPlaylist(playlist) ? playlist?.importSource : null;
  if (!playlist || !importSource) return { skipped: true, reason: "no-import-source" };
  if (!syncRequested(importSource, force)) return { skipped: true, reason: "not-due" };
  assertSyncPlaylistAccess(user, playlist);
  const ownerUserId = playlist.ownerUserId ?? user?.id;
  try {
    if (importSource.recipe) return await syncSmart(playlist);
    return await syncFromSource(playlist, importSource, ownerUserId, force);
  } catch (error) {
    return { skipped: true, reason: await handleImportSyncError(playlist, importSource, error) };
  }
}

async function syncDuePlaylistEntry(
  playlist: StaticPlaylist,
  ownerUserId: number,
  connectionKey: string,
  rejected: Set<string>,
) {
  try {
    const result = await syncStaticPlaylistImport({
      playlistId: playlist.id,
      user: { id: ownerUserId },
    });
    return { playlistId: playlist.id, ...result };
  } catch (error) {
    const appError = asAppError(error);
    if (connectionUnavailable(appError)) rejected.add(connectionKey);
    return {
      playlistId: playlist.id,
      error: String(appError?.message || "Playlist sync failed"),
    };
  }
}

function getDuePlaylistsToSync() {
  return flowPlaylistConfig.getStaticPlaylists().flatMap((playlist) => {
    const importSource = playlist.importSource;
    const ownerUserId = playlist.ownerUserId;
    if (!importSource?.syncEnabled || !isImportSourceDue(importSource) || ownerUserId == null) {
      return [];
    }
    if (!ownerCan(ownerUserId, "accessPlaylists")) return [];
    return [{ playlist, importSource, ownerUserId }];
  });
}

const syncConnectionKey = (
  list: ReturnType<typeof importListFor>,
  provider: string,
  ownerUserId: number,
  externalId: string,
) => `${list?.connectionKey?.(externalId) ?? list?.label ?? provider}:${ownerUserId}`;

export async function runDueImportSourceSyncs() {
  const results = [];
  const disconnected = new Map<
    string,
    { provider: string; ownerUserId: number; playlistCount: number }
  >();
  const rejected = new Set<string>();
  for (const { playlist, importSource, ownerUserId } of getDuePlaylistsToSync()) {
    const list = importListFor(importSource.provider);
    const externalId = importSource.externalId ?? "";
    const connectionKey = syncConnectionKey(list, importSource.provider, ownerUserId, externalId);
    if (
      list?.isConnected &&
      (rejected.has(connectionKey) || !list.isConnected(ownerUserId, externalId))
    ) {
      const pending = disconnected.get(connectionKey);
      disconnected.set(connectionKey, {
        provider: list.label,
        ownerUserId,
        playlistCount: (pending?.playlistCount || 0) + 1,
      });
      results.push({ playlistId: playlist.id, skipped: true, reason: "not-connected" });
      continue;
    }
    results.push(await syncDuePlaylistEntry(playlist, ownerUserId, connectionKey, rejected));
  }
  for (const details of disconnected.values()) {
    logger.warn(
      "playlist-import",
      "Synced playlists paused until the provider reconnects",
      details,
    );
  }
  return results;
}
