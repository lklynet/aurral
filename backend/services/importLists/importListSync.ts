import {
  flowPlaylistConfig,
  invalidateFlowPlaylistConfigCache,
  type StaticPlaylist,
} from "../playlists/flowPlaylistConfig.ts";
import { importListFor, requireImportList } from "./importPlaylist.ts";
import { updateStaticPlaylist } from "../playlists/playlistOperations.ts";
import {
  buildCoreTrackIdentity,
  buildImportTrackIdentity,
  buildPlaylistTrackIdentity,
} from "../playlists/playlistTracks.ts";
import { asAppError } from "../../../lib/errors.ts";
import { logger, safeLogDiagnostic } from "../logger.ts";
import {
  isDownloadOwnerProcess,
  requestDownloadOwner,
} from "../downloadJobs/downloadOwnerClient.ts";

type CodedError = Error & { statusCode?: number; code?: string };
type ImportSource = NonNullable<StaticPlaylist["importSource"]>;
type SyncUser = NonNullable<Parameters<typeof flowPlaylistConfig.canUserAccessStaticPlaylist>[0]>;
type SyncStaticPlaylistImportOptions = { playlistId: string; user?: SyncUser; force?: boolean };

const HOUR_MS = 60 * 60 * 1000;

export function isImportSourceDue(importSource: ImportSource | null | undefined, now = Date.now()) {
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
      { timeoutMs: 5 * 60 * 1000 },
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

function recordEmptyImportSource(
  playlist: StaticPlaylist,
  importSource: ImportSource,
  externalPlaylistId: string,
) {
  flowPlaylistConfig.updateStaticPlaylist(playlist.id, {
    importSource: {
      ...importSource,
      lastSyncAt: Date.now(),
      lastSyncFailedAt: null,
      lastSyncError: null,
    },
  });
  logger.info("playlist-import", "Playlist source is empty for now, so its tracks stay", {
    provider: importSource.provider,
    playlistId: playlist.id,
    externalPlaylistId,
  });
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

function recordImportSourceGone(
  playlist: StaticPlaylist,
  importSource: ImportSource,
  message: string | undefined,
) {
  const latest = flowPlaylistConfig.getStaticPlaylist(playlist.id)?.importSource;
  flowPlaylistConfig.updateStaticPlaylist(playlist.id, {
    importSource: {
      ...(latest || importSource),
      syncEnabled: false,
      lastSyncAt: Date.now(),
      lastSyncError: message || "The source is gone.",
    },
  });
  logger.info("playlist-import", "Playlist source is gone, so sync stopped", {
    provider: importSource.provider,
    playlistId: playlist.id,
  });
  return { skipped: true, reason: "source-gone" };
}

function handleImportSyncError(
  playlist: StaticPlaylist,
  importSource: ImportSource,
  error: unknown,
): "source-gone" {
  const appError = asAppError(error);
  if (appError?.code === "PLAYLIST_SOURCE_GONE") {
    recordImportSourceGone(playlist, importSource, appError.message);
    return "source-gone";
  }
  logger.error("playlist-import", "Playlist import sync failed", {
    provider: importSource.provider,
    playlistName: playlist.name,
    playlistId: playlist.id,
    reason: safeLogDiagnostic(error),
  });
  const lastSyncError = String(appError?.message || "").trim() || "Playlist sync failed";
  const latestSource =
    flowPlaylistConfig.getStaticPlaylist(playlist.id)?.importSource || importSource;
  const disconnected = appError?.statusCode === 401;
  if (!disconnected || latestSource.lastSyncError !== lastSyncError) {
    flowPlaylistConfig.updateStaticPlaylist(playlist.id, {
      importSource: {
        ...latestSource,
        lastSyncError,
        ...(!disconnected && { lastSyncFailedAt: Date.now() }),
      },
    });
  }
  throw error;
}

async function fetchImportSourceForSync(
  importSource: ImportSource,
  ownerUserId: number | undefined,
  externalPlaylistId: string,
) {
  const list = requireImportList(importSource.provider);
  return list
    .fetch({
      userId: ownerUserId,
      externalId: externalPlaylistId,
      externalUsername: importSource.externalUsername,
      forceRefresh: true,
    })
    .catch((error: unknown) => {
      if (list.rotating && asAppError(error)?.code === "PLAYLIST_NOT_FOUND") return null;
      throw error;
    });
}

async function applyFetchedImportSource(
  playlist: StaticPlaylist,
  importSource: ImportSource,
  externalPlaylistId: string,
  source: FetchedImportSource,
) {
  const result = await updateStaticPlaylist({
    playlistId: playlist.id,
    tracks: source.tracks,
    hasTracksUpdate: true,
    hasImportSourceUpdate: true,
    importSource: {
      ...(source.artworkUrl && { artworkUrl: source.artworkUrl }),
      lastSyncAt: Date.now(),
      lastSyncFailedAt: null,
      lastSyncError: null,
      lastSyncTrackCount: source.tracks.length,
    },
    mergeImportSource: true,
  });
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

export async function syncStaticPlaylistImportHere({
  playlistId,
  user,
  force = false,
}: SyncStaticPlaylistImportOptions) {
  const playlist = flowPlaylistConfig.getStaticPlaylist(playlistId);
  const importSource = playlist?.importSource;
  if (!playlist || !importSource) return { skipped: true, reason: "no-import-source" };
  if (!force && !isImportSourceDue(importSource)) return { skipped: true, reason: "not-due" };
  assertSyncPlaylistAccess(user, playlist);
  const ownerUserId = playlist.ownerUserId ?? user?.id;
  try {
    const externalPlaylistId = String(importSource.externalId || "").trim();
    const source = await fetchImportSourceForSync(importSource, ownerUserId, externalPlaylistId);
    if (!source) {
      recordEmptyImportSource(playlist, importSource, externalPlaylistId);
      return { skipped: true, reason: "source-empty" };
    }
    const applied = await applyFetchedImportSource(
      playlist,
      importSource,
      externalPlaylistId,
      source,
    );
    return {
      skipped: false,
      trackCount: applied.trackCount,
      tracksQueued: applied.tracksQueued,
      tracksReused: applied.tracksReused,
    };
  } catch (error) {
    return { skipped: true, reason: handleImportSyncError(playlist, importSource, error) };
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
    if (appError?.statusCode === 401) rejected.add(connectionKey);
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
    return [{ playlist, importSource, ownerUserId }];
  });
}

export async function runDueImportSourceSyncs() {
  const results = [];
  const disconnected = new Map<
    string,
    { provider: string; ownerUserId: number; playlistCount: number }
  >();
  const rejected = new Set<string>();
  for (const { playlist, importSource, ownerUserId } of getDuePlaylistsToSync()) {
    const list = importListFor(importSource.provider);
    const connectionKey = `${list?.label ?? importSource.provider}:${ownerUserId}`;
    if (list?.isConnected && (rejected.has(connectionKey) || !list.isConnected(ownerUserId))) {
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
