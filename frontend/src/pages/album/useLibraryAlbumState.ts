import { useCallback, useEffect } from "react";
import { useAlbumMonitoring } from "../../components/AlbumMonitoring";
import {
  invalidateLibraryViews,
  refreshActiveDownloads,
  type MonitoringResult,
} from "../../utils/api/endpoints/library.ts";
import { firstAvailableFile, type LibraryAlbum } from "../../utils/libraryPageData.ts";
import { canDownloadAlbum } from "../../utils/monitoring.ts";
import { queryClient, queryKeys } from "../../queryClient.ts";
import type { useLibraryActions } from "../library/useLibraryActions.tsx";
type LibraryActions = ReturnType<typeof useLibraryActions>;

export function useLibraryAlbumState({
  libraryAlbum,
  actions,
  isPreviewLibrary,
  tracksLoaded = false,
}: {
  libraryAlbum: LibraryAlbum | null;
  actions: LibraryActions;
  isPreviewLibrary: boolean;
  tracksLoaded?: boolean;
}) {
  const {
    getAlbumTracks,
    loadAlbumTracks,
    setLibrary,
    canAddTracks,
    canChangeMonitoring,
    isAlbumDownloading,
  } = actions;

  const albumTracks = getAlbumTracks(libraryAlbum);
  const hasMissingAlbumTracks = Boolean(
    libraryAlbum && albumTracks.some((track) => !firstAvailableFile(track)),
  );
  useEffect(() => {
    if (!libraryAlbum || isPreviewLibrary || tracksLoaded) return;
    loadAlbumTracks(libraryAlbum).catch(() => {});
  }, [isPreviewLibrary, libraryAlbum, loadAlbumTracks, tracksLoaded]);

  const patchAlbum = useCallback(
    (albumId: string | number, patch: Partial<LibraryAlbum>) => {
      setLibrary((current) => ({
        ...current,
        albums: current.albums.map((entry) =>
          String(entry.id) === String(albumId) ? { ...entry, ...patch } : entry,
        ),
      }));
      void invalidateLibraryViews();
      void refreshActiveDownloads();
    },
    [setLibrary],
  );
  const updateAlbumMonitoringState = useCallback(
    (albumId: string | number, result: MonitoringResult) => {
      const monitored = result.monitored === true;
      queryClient.setQueriesData<{ tracks: { monitored?: boolean }[] }>(
        { queryKey: [...queryKeys.libraryAlbumTracksPrefix, String(albumId)] },
        (data) => {
          if (!data || !Array.isArray(data.tracks)) return data;
          return {
            ...data,
            tracks: data.tracks.map((track) => ({ ...track, monitored })),
          };
        },
      );
      patchAlbum(albumId, { monitored, monitorMode: monitored ? "monitored" : "unmonitored" });
    },
    [patchAlbum],
  );
  const albumMonitoring = useAlbumMonitoring({
    album: libraryAlbum,
    enabled: Boolean(libraryAlbum) && !isPreviewLibrary,
    canChange: canChangeMonitoring,
    hasMissingTracks: hasMissingAlbumTracks,
    onChanged: updateAlbumMonitoringState,
  });

  const reloadLibraryAlbumTracks = useCallback(async () => {
    if (!libraryAlbum) return;
    await queryClient.invalidateQueries({
      queryKey: queryKeys.libraryAlbumTracks(
        String(libraryAlbum.id),
        libraryAlbum.releaseGroupMbid || null,
      ),
    });
    await loadAlbumTracks(libraryAlbum).catch(() => {});
  }, [libraryAlbum, loadAlbumTracks]);

  const markAlbumRequested = async () => {
    if (!libraryAlbum) return;
    patchAlbum(libraryAlbum.id, {
      managed: true,
      monitored: true,
      monitorMode: "monitored",
    });
    await reloadLibraryAlbumTracks();
  };

  const managed = libraryAlbum?.managed;
  const albumMonitored = managed ? albumMonitoring.monitored : null;
  const libraryAlbumDownloading = isAlbumDownloading(
    libraryAlbum?.releaseGroupMbid || libraryAlbum?.mbid,
  );
  const canDownloadLibraryAlbum = (hasMissingTracks: boolean) => {
    if (!canAddTracks || isPreviewLibrary || !libraryAlbum || !hasMissingTracks) return false;
    if (!(libraryAlbum.releaseGroupMbid || libraryAlbum.mbid)) return false;
    return !managed || canDownloadAlbum(libraryAlbum, { hasMissingTracks: true });
  };

  return {
    albumTracks,
    albumMonitoring,
    albumMonitored,
    libraryAlbumDownloading,
    canDownloadLibraryAlbum,
    reloadLibraryAlbumTracks,
    markAlbumRequested,
  };
}
