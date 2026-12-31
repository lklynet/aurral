import { randomUUID } from "crypto";
import { spotifyClient } from "../spotify/spotifyClient.ts";
import { spotifyConnectionStore } from "../spotify/spotifyConnectionStore.ts";
import { listenBrainzMix } from "../discovery/listenBrainz.ts";
import { getListenHistory } from "../listeningHistory.ts";
import { scrobbleConnectionStore } from "../scrobbleConnectionStore.ts";
import { parseSpotifyPlaylistItems, spotifyIdKeys } from "./spotifyTracks.ts";
import { loadCatalogueIds } from "./catalogueIds.ts";
import { listenbrainzPlaylistClient } from "./listenbrainzPlaylists.ts";
import { lastfmStationClient } from "./lastfmStations.ts";
import {
  extractYoutubePlaylistId,
  validateYoutubePlaylistId,
  youtubeMusicPlaylistClient,
} from "./youtubeMusicPlaylists.ts";
import { requestMediaWorker, shouldOffloadMedia } from "../mediaWorkerClient.ts";
import { getDeezerPlaylist } from "./deezerPlaylists.ts";
import type { BrowseCover } from "../discovery/browseCovers.ts";
import { importAurralPlaylist } from "../discovery/aurralPlaylists.ts";
import { normalizeImportSource } from "../playlists/flowPlaylistConfig.ts";
import { normalizePlaylistTrack, type PlaylistTrack } from "../playlists/playlistTracks.ts";
import { loadRemoteShare } from "../shareLinks/remote.ts";
import { communityPlaylist } from "../publicPlaylists.ts";
import type { ShareManifest } from "../../../lib/shareManifest.ts";
import {
  IMPORT_PROVIDER_LABELS,
  isImportProvider,
  isProfileMixId,
  isNativeImportProvider,
  type NativeImportProvider,
} from "../../../lib/importProviders.ts";
import { playlistOperationQueue } from "../playlists/playlistOperationQueue.ts";
import { importIdentityKey } from "../playlists/importIdentity.ts";
import { playlistOperationQueue as playlistOperationJobs } from "../jobs/queues.ts";
import { parseJobPayload } from "../jobs/queue.ts";
import { logger } from "../logger.ts";
import { pluginImportList } from "../plugins/pluginImportList.ts";

type CodedError = Error & { statusCode?: number };

type ImportStats = {
  sourceItems?: number;
  itemOnly?: number;
  unavailable?: number;
  podcast?: number;
  incomplete: number;
  duplicate: number;
};

type ImportExcluded = ReturnType<typeof parseSpotifyPlaylistItems>["excluded"];

export type ImportedPlaylist = {
  id: string;
  name?: string | null;
  description?: string | null;
  artworkUrl?: string | null;
  tracks: PlaylistTrack[];
  stats: ImportStats;
  excluded?: ImportExcluded;
  externalUsername?: string | null;
};

type ImportReference = {
  userId: number | undefined;
  externalId: string;
  externalUsername?: string | null;
  forceRefresh?: boolean;
  background?: boolean;
};

// A source Aurral imports playlists from, natively or through a plugin.
// Sync skips a source that needs an account the owner has disconnected.
// A rotating source fills slots that empty and refill, so while a slot is
// empty its synced playlist keeps the tracks it has.
export type ImportList = {
  label: string;
  sync: boolean;
  rotating?: boolean;
  isConnected?: (userId: number, externalId: string) => boolean;
  connectionKey?: (externalId: string) => string;
  version?: (
    userId: number | undefined,
    externalId: string,
    background?: boolean,
  ) => Promise<string | null>;
  fetch: (reference: ImportReference) => Promise<ImportedPlaylist>;
};

export const sharedPlaylistTracks = (manifest: ShareManifest) =>
  manifest.tracks
    .map((track) => normalizePlaylistTrack({ ...track, albumName: track.albumTitle }))
    .filter((track) => track !== null);

const listenbrainzConnected = (userId: number) => {
  const connection = scrobbleConnectionStore.getConnection(userId, "listenbrainz");
  return !!connection && !connection.baseUrl;
};

const youtubePlaylistId = (reference: string) =>
  URL.canParse(reference)
    ? extractYoutubePlaylistId(reference)
    : validateYoutubePlaylistId(reference);

const nativeImportLists = {
  "spotify-playlist": {
    isConnected: (userId) => Boolean(spotifyConnectionStore.getConnection(userId)),
    version: (userId, externalId, background) =>
      spotifyClient.getPlaylistVersion(userId, externalId, { background }),
    fetch: async ({ userId, externalId, forceRefresh = false, background }) => {
      const items = await spotifyClient.listPlaylistTracks(userId, externalId, {
        forceRefresh,
        background,
      });
      const artworkUrl = await spotifyClient
        .getPlaylistArtworkUrl(userId, externalId, { background })
        .catch(() => null);
      const ids = await loadCatalogueIds(spotifyIdKeys(items));
      return { ...parseSpotifyPlaylistItems(items, ids), id: externalId, artworkUrl };
    },
  },
  "listenbrainz-playlist": {
    isConnected: listenbrainzConnected,
    fetch: async ({ userId, externalId }) => ({
      ...(await listenbrainzPlaylistClient.getPlaylistTracks(userId, externalId)),
      id: externalId,
    }),
  },
  "listenbrainz-createdfor": {
    rotating: true,
    connectionKey: (id) => (isProfileMixId(id) ? "listenbrainz-profile" : "ListenBrainz"),
    isConnected: (userId, id) =>
      isProfileMixId(id) ? !!getListenHistory(userId).listenbrainz : listenbrainzConnected(userId),
    fetch: async ({ userId, externalId }) => {
      if (userId != null && isProfileMixId(externalId)) {
        const { card, tracks, stats } = await listenBrainzMix(userId, externalId);
        return { id: card.id, name: card.name, tracks, stats };
      }
      return {
        ...(await listenbrainzPlaylistClient.getGeneratedPlaylistTracks(userId, externalId)),
        id: externalId,
      };
    },
  },
  "lastfm-station": {
    fetch: async ({ externalId, externalUsername }) => {
      const { user, ...station } = await lastfmStationClient.getStationTracks(
        externalId,
        externalUsername,
      );
      return { ...station, id: externalId, externalUsername: user };
    },
  },
  "youtube-music-playlist": {
    fetch: ({ externalId, forceRefresh = false }) => {
      const id = youtubePlaylistId(externalId);
      if (shouldOffloadMedia()) {
        return requestMediaWorker("youtubeMusicPlaylist", [id, forceRefresh], {
          timeoutMs: 4 * 60_000,
        });
      }
      return youtubeMusicPlaylistClient.getPlaylist(id, { forceRefresh });
    },
  },
  "deezer-playlist": {
    fetch: async ({ externalId }) => ({
      ...(await getDeezerPlaylist(externalId, { catalogueIds: true })),
      id: externalId,
    }),
  },
  "aurral-discovery": {
    rotating: true,
    fetch: ({ userId, externalId }) => importAurralPlaylist("discovery", userId, externalId),
  },
  "aurral-mix": {
    rotating: true,
    fetch: ({ userId, externalId }) => importAurralPlaylist("mix", userId, externalId),
  },
  "aurral-community": {
    fetch: async ({ externalId }) =>
      importedShare(externalId, (await communityPlaylist(externalId)).manifest),
  },
  "aurral-share": {
    fetch: async ({ externalId }) => {
      const { manifest } = await loadRemoteShare(externalId);
      if (manifest.kind !== "playlist") throw new Error("This share is not a playlist.");
      return importedShare(externalId, manifest);
    },
  },
} satisfies Record<NativeImportProvider, Omit<ImportList, "label" | "sync">>;

function importedShare(id: string, manifest: ShareManifest): ImportedPlaylist {
  const tracks = sharedPlaylistTracks(manifest);
  return {
    id,
    name: manifest.title,
    tracks,
    stats: {
      sourceItems: manifest.tracks.length,
      incomplete: manifest.tracks.length - tracks.length,
      duplicate: 0,
    },
  };
}

export function importListFor(provider: string): ImportList | null {
  if (isNativeImportProvider(provider))
    return { label: IMPORT_PROVIDER_LABELS[provider], sync: true, ...nativeImportLists[provider] };
  return pluginImportList(provider);
}

export function requireImportList(provider: string) {
  const list = importListFor(provider);
  if (list) return list;
  const plugin = isImportProvider(provider);
  const error: CodedError = new Error(
    plugin
      ? "The import plugin is turned off"
      : `Unsupported playlist import provider: ${provider || "unknown"}`,
  );
  error.statusCode = plugin ? 404 : 400;
  throw error;
}

// Only a synced import records where it came from, so only a synced import can repeat one.
function importDedupeKey(
  ownerUserId: number,
  importSource: ReturnType<typeof normalizeImportSource> | null,
) {
  if (!importSource?.externalId) return undefined;
  return importIdentityKey(ownerUserId, { ...importSource, externalId: importSource.externalId });
}

function otherQueuedPlaylistId(operationId: number, playlistId: string) {
  const queued = parseJobPayload(playlistOperationJobs.getJob(operationId)?.payload)?.playlistId;
  return typeof queued === "string" && queued !== playlistId ? queued : null;
}

export async function enqueueImportedPlaylist({
  ownerUserId,
  name,
  sourceName,
  description = null,
  artworkUrl = null,
  browseCover,
  provider,
  externalId,
  externalUsername,
  externalName,
  tracks,
  sourceStats = null,
  syncEnabled,
  syncIntervalHours,
  keepRemovedTracks,
}: {
  ownerUserId: number;
  name: string;
  sourceName: string;
  description?: string | null;
  artworkUrl?: string | null;
  browseCover?: BrowseCover;
  provider: string;
  externalId: string;
  externalUsername?: string | null;
  externalName: string;
  tracks: PlaylistTrack[];
  sourceStats?: ImportStats | null;
  syncEnabled: boolean;
  syncIntervalHours: number;
  keepRemovedTracks: boolean;
}) {
  const safePlaylistId = randomUUID();
  const isSynced = syncEnabled && syncIntervalHours > 0;
  const importSource = isSynced
    ? normalizeImportSource({
        provider,
        externalId,
        externalUsername,
        externalName: externalName || name,
        syncDescription: true,
        artworkUrl,
        syncEnabled: true,
        syncIntervalHours,
        keepRemovedTracks,
        lastSyncAt: Date.now(),
        lastSyncTrackCount: tracks.length,
      })
    : null;
  const result = await playlistOperationQueue.enqueuePayload(
    {
      kind: "static-playlist-create",
      label: "static-playlist:create",
      playlistId: safePlaylistId,
      name,
      sourceName,
      description,
      tracks,
      ownerUserId,
      importSource,
      browseCover,
      ...(!importSource && { importProvider: provider }),
      ...(!importSource && artworkUrl && { artworkUrl }),
    },
    { dedupeKey: importDedupeKey(ownerUserId, importSource) },
  );
  const queuedPlaylistId = otherQueuedPlaylistId(result.operationId, safePlaylistId);
  if (queuedPlaylistId) {
    logger.info("playlist-import", "Playlist import already queued", {
      provider,
      playlistId: queuedPlaylistId,
      operationId: result.operationId,
    });
    return { ...result, playlistId: queuedPlaylistId, tracksQueued: 0, alreadyQueued: true };
  }
  logger.info("playlist-import", "Playlist import queued", {
    provider,
    playlistName: name,
    playlistId: safePlaylistId,
    operationId: result.operationId,
    trackCount: tracks.length,
    ...(sourceStats && { skipped: sourceStats }),
  });
  return {
    ...result,
    playlistId: safePlaylistId,
    tracksQueued: tracks.length,
    alreadyQueued: false,
  };
}
