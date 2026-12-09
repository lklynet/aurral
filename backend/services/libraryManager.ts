import {
  addAlbum,
  cancelAlbum,
  getAlbumStatus,
  getAlbumStatuses,
  monitorTrack,
  refreshAlbumTags,
  refreshArtistTags,
  requestAlbumFromSearch,
  searchAlbumMissingTracks,
  setAlbumEdition,
  setAlbumMonitoring,
  setTrackMonitoring,
  type RequestAlbumFromSearchInput,
} from "./library/acquisition.ts";
import { deleteAlbum, deleteArtist, deleteTrack } from "./library/deletion.ts";
import {
  acquireReleases,
  addArtist,
  applyArtistMonitoring,
  getArtistMonitoring,
  getMonitoringDefaultsState,
  planArtistMonitoring,
  previewArtistMonitoring,
  previewMonitoringDefaults,
  reconcileMonitoring,
  setArtistMonitoring,
  setMonitoringDefaults,
} from "./library/monitoring.ts";
import {
  albumWantsExpandedEdition,
  buildPlaybackQueueFromLibrary,
  getCachedArtistCount,
  getPlaybackQueue,
  getTracks,
  libraryAlbumForReference,
  libraryAlbumsForArtist,
  libraryArtistFallback,
} from "./library/read.ts";
import type {
  ArtistAddOptions,
  LibraryUser,
  MonitoringInput,
  MonitoringRequest,
} from "./library/shared.ts";
import { listMonitoringExclusions } from "./monitoringStore.ts";

export { buildPlaybackQueueFromLibrary, getCachedArtistCount };

export const libraryManager = {
  getArtist: libraryArtistFallback,
  getAlbums: (artistId: unknown) => libraryAlbumsForArtist(artistId, { includeSharedAlbums: true }),
  getAlbumById: libraryAlbumForReference,
  getTracks,
  getPlaybackQueue,
  albumWantsExpandedEdition,

  addArtist: (mbid: string, artistName: string, options?: ArtistAddOptions) =>
    addArtist(mbid, artistName, options, (id, request) =>
      libraryManager.applyArtistMonitoring(id, request),
    ),
  addAlbum,
  requestAlbumFromSearch: (input?: RequestAlbumFromSearchInput) =>
    requestAlbumFromSearch(input, {
      getArtist: (reference) => libraryManager.getArtist(reference),
      addArtist: (mbid, artistName, options) => libraryManager.addArtist(mbid, artistName, options),
      addAlbum: (artistId, releaseGroupMbid, albumName, options) =>
        libraryManager.addAlbum(artistId, releaseGroupMbid, albumName, options),
    }),
  cancelAlbum,
  searchAlbumMissingTracks,
  setAlbumEdition,
  refreshAlbumTags,
  refreshArtistTags,
  setAlbumMonitoring,
  setTrackMonitoring,
  monitorTrack,
  getAlbumStatus,
  getAlbumStatuses,
  deleteArtist,
  deleteAlbum,
  deleteTrack,

  planArtistMonitoring,
  getArtistMonitoring,
  applyArtistMonitoring: (mbid: string, request: MonitoringRequest | null) =>
    applyArtistMonitoring(mbid, request, (artist, effective) =>
      libraryManager.planArtistMonitoring(artist, effective),
    ),
  setArtistMonitoring: (
    mbid: string,
    options?: {
      monitoring?: MonitoringInput | null;
      artistName?: string | null;
      user?: LibraryUser;
    },
  ) =>
    setArtistMonitoring(mbid, options, (id, request) =>
      libraryManager.applyArtistMonitoring(id, request),
    ),
  previewArtistMonitoring: (
    mbid: string,
    options?: { monitoring?: MonitoringInput | null; artistName?: string | null },
  ) =>
    previewArtistMonitoring(mbid, options, (artist, effective) =>
      libraryManager.planArtistMonitoring(artist, effective),
    ),
  getMonitoringDefaultsState,
  previewMonitoringDefaults: (rules: unknown) =>
    previewMonitoringDefaults(rules, (artist, effective) =>
      libraryManager.planArtistMonitoring(artist, effective),
    ),
  setMonitoringDefaults,
  listMonitoringExclusions,
  acquireReleases,
  reconcileMonitoring: () =>
    reconcileMonitoring(
      (artist, effective) => libraryManager.planArtistMonitoring(artist, effective),
      (options) => libraryManager.acquireReleases(options),
    ),
};
