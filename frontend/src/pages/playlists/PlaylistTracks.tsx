import { usePlaylistBulkActions } from "../../contexts/PlaylistBulkActions.ts";
import { lazy, Suspense, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { useNavigate } from "react-router";
import { flowsClient } from "../../utils/api/clients/flows.ts";
import { playlistArtworkClient } from "../../utils/api/clients/playlistArtwork.ts";
import { playlistJobsClient } from "../../utils/api/clients/playlistJobs.ts";
import { staticPlaylistsClient } from "../../utils/api/clients/staticPlaylists.ts";
import { getPlaylistTrackArtworkUrl } from "../../utils/api/playlistUrls.ts";
import {
  getLibraryTrackReplacementJob,
  libraryFavoritesQueryOptions,
  reSearchLibraryTrack,
  updateLibraryFavorites,
  type CustomArtworkResult,
  type LibraryFavoritesResponse,
} from "../../utils/api/endpoints/library.ts";
import {
  resolveLibraryAlbumPath,
  resolveLibraryArtistPath,
} from "../../navigation/resolveLinks.ts";
import { useToast } from "../../contexts/ToastContext";
import { showFavoriteRemoved } from "../../utils/favoriteUndo.ts";
import { queryClient, queryKeys } from "../../queryClient.ts";
import {
  PlaylistTracksPanel,
  type PlaylistTrackTarget,
  type PlaylistPlaybackSource,
} from "./components/playlistTrackComponents.tsx";
import { trackCountLabel } from "../../utils/playlistTrackChanges.ts";
import { playlistTrackSortKey } from "../../utils/playlistTrackSort.ts";
const ManualMissingSearchModal = lazy(() => import("../activity/ManualMissingSearchModal.tsx"));
const LibraryInfoModal = lazy(() => import("../LibraryInfoModal.tsx"));
const ArtworkEditorModal = lazy(() => import("../../components/ArtworkEditorModal.tsx"));
import { useAddTrackToLibrary } from "../../hooks/useAddTrackToLibrary";
import { useAuth } from "../../contexts/AuthContext.tsx";
import { useAudioQueueActions } from "../../contexts/audioQueueContext.ts";
import {
  flowLibraryFile,
  getTrackSearchAction,
  type playlistPlaybackCounts,
} from "../../utils/trackAvailability.ts";
import type { Flow, StaticPlaylist } from "../../utils/playlistStats.ts";
import type { PlaylistTrackRow } from "./playlistPageUtils.ts";
import { getApiErrorMessage } from "../../utils/api/errors.ts";
import { albumPath } from "../../../../lib/albumPath.ts";
import { reorderInPlace } from "../../../../lib/reorderInPlace.ts";
import {
  normalizeNameKey,
  normalizePlaylistTrackEntry,
  reserveUniqueName,
} from "../../utils/staticPlaylists.ts";

const playlistRoutes = staticPlaylistsClient["static-playlists"];
const trackArtwork = playlistArtworkClient["track-artwork"][":jobId"];
const FAVORITES_RESTORE_LIMIT = 500;

type FavoriteSongs = Partial<Pick<LibraryFavoritesResponse, "songIds">>;

type ArtworkEditorState = {
  id: string;
  title: string;
  currentArtwork: string;
  hasCustomArtwork: boolean;
  fallbackArtwork: string;
};

interface PlaylistTracksProps {
  entry: Flow | StaticPlaylist;
  kind: "flow" | "shared";
  playlistCounts?: ReturnType<typeof playlistPlaybackCounts>;
  tracks: PlaylistTrackRow[];
  loading: boolean;
  error: string;
  refresh: () => Promise<void>;
  staticPlaylists: StaticPlaylist[];
  fetchStatus: () => Promise<unknown>;
  emptyMessage?: string;
  playbackSource: PlaylistPlaybackSource;
}

function trimOptional(value: string | null | undefined) {
  return String(value || "").trim() || null;
}

function buildLibraryTrackDownloadPayload(track: PlaylistTrackRow) {
  return {
    artistName: String(track.artistName || "").trim(),
    trackName: String(track.trackName || "").trim(),
    albumName: trimOptional(track.albumName),
    artistMbid: trimOptional(track.artistMbid),
    albumMbid: trimOptional(track.albumMbid),
    releaseMbid: track.releaseMbid || null,
    trackMbid: trimOptional(track.trackMbid),
    releaseYear: track.releaseYear || null,
    durationMs: track.durationMs || null,
    trackNumber: track.trackNumber,
    discNumber: track.discNumber,
    albumTrackCount: track.albumTrackCount,
    albumTrackTitles: track.albumTrackTitles,
  };
}

async function dispatchTrackResearchRequest(params: {
  entryId: string;
  jobId: string;
  isFlow: boolean;
  searchAction: string;
  track: PlaylistTrackRow;
}) {
  const libraryFile = flowLibraryFile(params.track, params.isFlow ? "flow" : "playlist");
  if (libraryFile) {
    await reSearchLibraryTrack(libraryFile.trackId, { albumId: libraryFile.albumId });
    return `Queued a replacement search for ${params.track.trackName || "track"}`;
  }
  if (params.searchAction === "upgrade") {
    const result = await parseResponse(
      playlistJobsClient["quality-upgrades"][":playlistId"][":jobId"].$post({
        param: {
          playlistId: encodeURIComponent(params.entryId),
          jobId: encodeURIComponent(params.jobId),
        },
      }),
    );
    return result.queued === 0
      ? `Upgrade search already queued for ${params.track.trackName}`
      : `Searching for an upgrade to ${params.track.trackName}`;
  }
  await parseResponse(
    params.isFlow
      ? flowsClient.flows[":flowId"].tracks[":jobId"].research.$post({
          param: {
            flowId: encodeURIComponent(params.entryId),
            jobId: encodeURIComponent(params.jobId),
          },
        })
      : playlistRoutes[":playlistId"].tracks[":jobId"].research.$post({
          param: {
            playlistId: encodeURIComponent(params.entryId),
            jobId: encodeURIComponent(params.jobId),
          },
        }),
  );
  return `${params.track.status === "saved" ? "Downloading" : "Re-searching"} ${params.track.trackName}`;
}

function PlaylistTrackModals({
  entryId,
  trackInfo,
  artworkEditor,
  manualReplacement,
  onCloseTrackInfo,
  onCloseArtwork,
  onCloseManual,
  onArtworkSaved,
  onShowSuccess,
  onRefreshAll,
}: {
  entryId: string;
  trackInfo: {
    kind: "track";
    source: "playlist";
    entity: PlaylistTrackRow;
    trackNumber: number | null;
  } | null;
  artworkEditor: ArtworkEditorState | null;
  manualReplacement: ManualReplacement | null;
  onCloseTrackInfo: () => void;
  onCloseArtwork: () => void;
  onCloseManual: () => void;
  onArtworkSaved: (result: CustomArtworkResult) => Promise<void>;
  onShowSuccess: (message: string) => void;
  onRefreshAll: () => Promise<void>;
}) {
  const trackArtworkRequest = (jobId: string) => ({
    param: { jobId: encodeURIComponent(jobId) },
    query: { playlistId: entryId },
  });

  return (
    <>
      {trackInfo ? (
        <Suspense fallback={null}>
          <LibraryInfoModal item={trackInfo} onClose={onCloseTrackInfo} />
        </Suspense>
      ) : null}
      {artworkEditor ? (
        <Suspense fallback={null}>
          <ArtworkEditorModal
            open
            title={artworkEditor.title || "Track"}
            currentArtwork={artworkEditor.currentArtwork}
            hasCustomArtwork={artworkEditor.hasCustomArtwork}
            onClose={onCloseArtwork}
            onUpload={(file) =>
              parseResponse(
                trackArtwork.$put(trackArtworkRequest(artworkEditor.id), {
                  headers: { "Content-Type": file.type || "application/octet-stream" },
                  init: { body: file },
                }),
              )
            }
            onSaveUrl={(url) =>
              parseResponse(
                trackArtwork.url.$put({ ...trackArtworkRequest(artworkEditor.id), json: { url } }),
              )
            }
            onRemove={() =>
              parseResponse(trackArtwork.$delete(trackArtworkRequest(artworkEditor.id)))
            }
            onSaved={onArtworkSaved}
          />
        </Suspense>
      ) : null}
      {manualReplacement ? (
        <Suspense fallback={null}>
          <ManualMissingSearchModal
            onLocalFile={(job) => {
              onShowSuccess(`Added ${job.trackName || "selected track"}`);
              void onRefreshAll();
            }}
            job={manualReplacement.job}
            mode={manualReplacement.job.status === "done" ? "replacement" : "missing"}
            localOnly={
              manualReplacement.job.status === "saved" ||
              (manualReplacement.job.status === "cancelled" &&
                Boolean(manualReplacement.job.requestGroupId))
            }
            playlistId={manualReplacement.playlistId}
            onClose={onCloseManual}
            onQueued={(job) => {
              onShowSuccess(
                `${manualReplacement.job.status === "done" ? "Replacing" : "Downloading"} ${job.trackName || "selected track"}`,
              );
              void onRefreshAll();
            }}
          />
        </Suspense>
      ) : null}
    </>
  );
}

// A flow row that plays a Library file searches through the Library's own job.
type ManualReplacement = { job: PlaylistTrackRow; playlistId: string | null };

const isSyncedEntry = (isFlow: boolean, entry: Flow | StaticPlaylist) =>
  !isFlow && "importSource" in entry && entry.importSource?.syncEnabled === true;

export function PlaylistTracks(rawProps: PlaylistTracksProps) {
  const {
    entry,
    kind,
    tracks,
    loading,
    error,
    refresh,
    staticPlaylists,
    fetchStatus,
    emptyMessage,
    playbackSource,
  } = rawProps;
  const isFlow = kind === "flow";
  const bulkActions = usePlaylistBulkActions();
  const { user, hasPermission } = useAuth();
  const sortStorageKey = playlistTrackSortKey(user?.id, entry.id);
  const { updateQueueArtwork } = useAudioQueueActions();
  const navigate = useNavigate();
  const toast = useToast();
  const { showSuccess, showError } = toast;
  const [reSearchingTrackIds, setReSearchingTrackIds] = useState<Record<string, boolean>>({});
  const [manualReplacement, setManualReplacement] = useState<ManualReplacement | null>(null);
  const [trackInfo, setTrackInfo] = useState<{
    kind: "track";
    source: "playlist";
    entity: PlaylistTrackRow;
    trackNumber: number | null;
  } | null>(null);
  const [artworkEditor, setArtworkEditor] = useState<ArtworkEditorState | null>(null);
  const [playlistMenuSavingKey, setPlaylistMenuSavingKey] = useState("");
  const [playlistMenuError, setPlaylistMenuError] = useState("");
  const addTrackToLibrary = useAddTrackToLibrary();
  const [bulkActionLoading, setBulkActionLoading] = useState(false);
  const canEditArtwork = hasPermission("editAlbumMetadata") || hasPermission("changeMonitoring");

  const favoriteQuery = useQuery(libraryFavoritesQueryOptions);
  const favoriteTrackIds = useMemo(
    () => new Set(favoriteQuery.data?.songIds),
    [favoriteQuery.data],
  );

  const getNextPlaylistName = (baseName: string) =>
    reserveUniqueName(
      new Set(staticPlaylists.map((playlist) => normalizeNameKey(playlist.name)).filter(Boolean)),
      baseName,
    );

  const refreshAll = async () => {
    await fetchStatus();
    await refresh();
  };

  const openTrackArtworkEditor = (track: PlaylistTrackRow) => {
    setArtworkEditor({
      id: track.id,
      title: track.trackName || "Track",
      currentArtwork: track.artworkUrl || "",
      hasCustomArtwork: Boolean(track.customArtworkUrl),
      fallbackArtwork: track.defaultArtworkUrl || "",
    });
  };

  const handleArtworkSaved = async (result: CustomArtworkResult) => {
    if (artworkEditor) {
      updateQueueArtwork(
        { id: artworkEditor.id },
        result.updatedAt
          ? getPlaylistTrackArtworkUrl(entry.id, artworkEditor.id, result.updatedAt)
          : artworkEditor.fallbackArtwork || null,
        result.updatedAt ? "track" : "album",
      );
    }
    await refreshAll();
    showSuccess("Artwork updated");
  };

  const saveTrackToPlaylist = async (track: PlaylistTrackRow, target: PlaylistTrackTarget) => {
    const payload = normalizePlaylistTrackEntry(track);
    if (!payload) {
      showError("Track details are incomplete");
      return;
    }
    if (playlistMenuSavingKey) return;
    setPlaylistMenuError("");
    setPlaylistMenuSavingKey(track.id);
    const targetName =
      target.mode === "new"
        ? String(target.name || "").trim() || getNextPlaylistName(`${payload.artistName} Picks`)
        : staticPlaylists.find((playlist) => playlist.id === target.playlistId)?.name ||
          "the playlist";
    try {
      if (target.mode === "new") {
        await parseResponse(
          playlistRoutes.$post({ json: { name: targetName, tracks: [payload] } }),
        );
      } else {
        await parseResponse(
          playlistRoutes[":playlistId"].tracks.$post({
            param: { playlistId: encodeURIComponent(target.playlistId) },
            json: { tracks: [payload] },
          }),
        );
      }
      showSuccess(`Added ${payload.trackName} to ${targetName}`);
      void refreshAll();
    } catch (err) {
      const message = `Could not add ${payload.trackName} to ${targetName}. Nothing was added. ${getApiErrorMessage(err, "Try again.")}`;
      setPlaylistMenuError(message);
      showError(message);
    } finally {
      setPlaylistMenuSavingKey("");
    }
  };

  const copyTracks = async (selected: PlaylistTrackRow[], target: PlaylistTrackTarget) => {
    const payloads = selected
      .map((track) => normalizePlaylistTrackEntry(track))
      .filter((payload) => payload !== null);
    if (payloads.length === 0) {
      showError("No valid tracks to add");
      return;
    }
    if (bulkActionLoading) return;
    setBulkActionLoading(true);
    const targetName =
      target.mode === "new"
        ? String(target.name || "").trim() || getNextPlaylistName("Playlist")
        : staticPlaylists.find((playlist) => playlist.id === target.playlistId)?.name ||
          "the playlist";
    try {
      if (target.mode === "new") {
        await parseResponse(playlistRoutes.$post({ json: { name: targetName, tracks: payloads } }));
      } else {
        await parseResponse(
          playlistRoutes[":playlistId"].tracks.$post({
            param: { playlistId: encodeURIComponent(target.playlistId) },
            json: { tracks: payloads },
          }),
        );
      }
      showSuccess(`Added ${trackCountLabel(payloads.length)} to ${targetName}`);
      void refreshAll();
    } catch (err) {
      showError(
        `Could not add ${trackCountLabel(payloads.length)} to ${targetName}. Nothing was added. ${getApiErrorMessage(err, "Try again.")}`,
      );
    } finally {
      setBulkActionLoading(false);
    }
  };

  const moveTracks = (selected: PlaylistTrackRow[], target: PlaylistTrackTarget) =>
    bulkActions.moveTracks(
      entry,
      selected,
      target.mode === "new"
        ? { ...target, name: String(target.name || "").trim() || getNextPlaylistName("Playlist") }
        : target,
    );

  const handleDeleteTrack = (track: PlaylistTrackRow) => bulkActions.removeTracks(entry, [track]);

  const isSynced = isSyncedEntry(isFlow, entry);
  const canReorder = !isFlow && !isSynced;

  const handleReorder = async (jobIds: string[]) => {
    const queryKey = queryKeys.playlistJobs(entry.id);
    await queryClient.cancelQueries({ queryKey });
    queryClient.setQueryData<PlaylistTrackRow[]>(queryKey, (rows) =>
      rows ? reorderInPlace(rows, (row) => row.id, jobIds) : rows,
    );
    try {
      await parseResponse(
        playlistRoutes[":playlistId"]["track-order"].$put({
          param: { playlistId: encodeURIComponent(entry.id) },
          json: { jobIds },
        }),
      );
      return true;
    } catch (err) {
      showError(
        `Could not reorder ${entry.name || "the playlist"}. ${getApiErrorMessage(err, "Try again.")}`,
      );
      await refresh();
      return false;
    }
  };

  const handleMoveTrack = async (track: PlaylistTrackRow, edge: "top" | "bottom") => {
    const rest = tracks.flatMap((row) => (row.id === track.id ? [] : [row.id]));
    if (await handleReorder(edge === "top" ? [track.id, ...rest] : [...rest, track.id])) {
      showSuccess(`Moved ${track.trackName} to the ${edge}`);
    }
  };

  const openManualReplacement = async (track: PlaylistTrackRow) => {
    if (!track.id) return;
    const libraryFile = flowLibraryFile(track, isFlow ? "flow" : "playlist");
    if (!libraryFile) return setManualReplacement({ job: track, playlistId: entry.id });
    try {
      const job = await getLibraryTrackReplacementJob(libraryFile.trackId, {
        albumId: libraryFile.albumId,
      });
      setManualReplacement({ job: { ...track, ...job }, playlistId: null });
    } catch (err) {
      showError(getApiErrorMessage(err, "Failed to start a manual search"));
    }
  };

  const handleReSearchTrack = async (track: PlaylistTrackRow, forceReplacementSearch = false) => {
    const jobId = track.id;
    if (!jobId || reSearchingTrackIds[jobId]) return;
    const searchAction = forceReplacementSearch
      ? "replacement"
      : getTrackSearchAction(track, isFlow ? "flow" : "playlist");
    if (!searchAction) return;
    setReSearchingTrackIds((prev) => ({ ...prev, [jobId]: true }));
    if (searchAction === "research") {
      queryClient.setQueryData<PlaylistTrackRow[]>(queryKeys.playlistJobs(entry.id), (prev) =>
        (prev || []).map((job) =>
          job.id === jobId ? { ...job, status: "pending", error: null, streamUrl: null } : job,
        ),
      );
    }
    try {
      const message = await dispatchTrackResearchRequest({
        entryId: entry.id,
        jobId,
        isFlow,
        searchAction,
        track,
      });
      showSuccess(message);
      await refreshAll();
    } catch (err) {
      showError(getApiErrorMessage(err, "Failed to re-search track"));
      await refresh();
    } finally {
      setReSearchingTrackIds(({ [jobId]: _, ...prev }) => prev);
    }
  };

  const getFlowArtistLink = (track: PlaylistTrackRow) =>
    track.artistMbid
      ? { to: `/artist/${track.artistMbid}`, state: { artistName: track.artistName } }
      : null;

  const getFlowAlbumLink = (track: PlaylistTrackRow) =>
    track.albumMbid && track.artistMbid
      ? {
          to: albumPath(track.albumMbid),
          state: {
            artistMbid: track.artistMbid,
            artistName: track.artistName,
            focusReleaseGroup: { id: track.albumMbid, title: track.albumName || "" },
          },
        }
      : null;

  const getArtistLink = (track: PlaylistTrackRow) => {
    if (!track.artistMbid) return null;
    if (isFlow) return getFlowArtistLink(track);
    return { to: resolveLibraryArtistPath({ mbid: track.artistMbid, name: track.artistName }) };
  };

  const getAlbumLink = (track: PlaylistTrackRow) => {
    if (!track.albumMbid) return null;
    if (isFlow && track.artistMbid) return getFlowAlbumLink(track);
    return {
      to: resolveLibraryAlbumPath({
        mbid: track.albumMbid,
        name: track.albumName,
        artistName: track.artistName,
      }),
    };
  };

  const openLink = (link: { to: string | null; state?: unknown } | null) => {
    if (link?.to) navigate(link.to, { state: link.state });
  };
  const handleNavigateArtist = (track: PlaylistTrackRow) => openLink(getArtistLink(track));
  const handleNavigateAlbum = (track: PlaylistTrackRow) => openLink(getAlbumLink(track));

  const handleAddTrackToLibrary = (track: PlaylistTrackRow) =>
    addTrackToLibrary(buildLibraryTrackDownloadPayload(track));

  const getTrackFavoriteId = (track: PlaylistTrackRow) => track.favoriteId ?? "";

  const handleBulkFavorite = async (
    selected: PlaylistTrackRow[],
    nextStarred: boolean,
  ): Promise<Set<string> | null> => {
    const targetIds = Array.from(
      new Set(
        selected
          .map((track) => getTrackFavoriteId(track))
          .filter((id) => Boolean(id) && favoriteTrackIds.has(id) !== nextStarred),
      ),
    );
    if (targetIds.length === 0 || bulkActionLoading) return null;
    const favoriteQueryKey = queryKeys.libraryFavorites;
    const applyIds = (ids: string[], starred: boolean) => {
      const idSet = new Set(ids);
      queryClient.setQueryData<FavoriteSongs>(favoriteQueryKey, (current = {}) => {
        const rest = (current.songIds ?? []).filter((songId) => !idSet.has(songId));
        return { ...current, songIds: starred ? [...rest, ...ids] : rest };
      });
    };
    const refreshLibraryViews = () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.libraryViewPrefix }).catch(() => {});
    };

    setBulkActionLoading(true);
    const appliedIds: string[] = [];
    try {
      await queryClient.cancelQueries({ queryKey: favoriteQueryKey });
      applyIds(targetIds, nextStarred);
      const result = await updateLibraryFavorites(targetIds, nextStarred, {
        onApplied: (changed) => appliedIds.push(...changed),
      });
      const changedIds = Array.isArray(result.changedIds) ? result.changedIds : appliedIds;
      const removedEntries = Array.isArray(result.removed) ? result.removed : [];
      const label = trackCountLabel(changedIds.length);
      if (nextStarred) {
        showSuccess(`Added ${label} to favorites`);
      } else {
        showFavoriteRemoved(toast, {
          name: label,
          removed: removedEntries.length <= FAVORITES_RESTORE_LIMIT ? removedEntries : undefined,
          restore: () => applyIds(changedIds, true),
          revert: () => applyIds(changedIds, false),
          onRestored: refreshLibraryViews,
        });
      }
      return null;
    } catch (err) {
      const appliedSet = new Set(appliedIds);
      const remainingIds = targetIds.filter((id) => !appliedSet.has(id));
      if (remainingIds.length > 0) {
        applyIds(remainingIds, !nextStarred);
      }
      void queryClient.invalidateQueries({ queryKey: favoriteQueryKey }).catch(() => {});
      const partial =
        appliedIds.length > 0
          ? `${trackCountLabel(appliedIds.length)} updated before an error.`
          : "Nothing changed.";
      showError(
        `Could not ${nextStarred ? "add" : "remove"} ${trackCountLabel(targetIds.length)} ${nextStarred ? "to" : "from"} favorites. ${partial} ${getApiErrorMessage(err, "Try again.")}`,
      );
      const remainingIdSet = new Set(remainingIds);
      return new Set(
        selected
          .filter((track) => remainingIdSet.has(getTrackFavoriteId(track)))
          .map((track) => track.id),
      );
    } finally {
      refreshLibraryViews();
      setBulkActionLoading(false);
    }
  };

  const entryLabel = entry.name || "Playlist";
  const editableTrackProps =
    isFlow || isSynced
      ? {}
      : {
          onBulkDelete: (selected: PlaylistTrackRow[]) => bulkActions.removeTracks(entry, selected),
          onBulkMoveToPlaylist: (selected: PlaylistTrackRow[], target: PlaylistTrackTarget) =>
            moveTracks(selected, target),
          onDeleteTrack: handleDeleteTrack,
          onMoveTrackToPlaylist: (track: PlaylistTrackRow, target: PlaylistTrackTarget) =>
            moveTracks([track], target),
        };
  const sharedOnlyProps = isFlow
    ? { excludedPlaylistIds: [] as string[] }
    : {
        sortStorageKey,
        excludedPlaylistIds: [entry.id],
        onBulkAddToPlaylist: (selected: PlaylistTrackRow[], target: PlaylistTrackTarget) =>
          copyTracks(selected, target),
        ...editableTrackProps,
      };
  const reorderProps = canReorder ? { onReorder: handleReorder, onMoveTrack: handleMoveTrack } : {};

  return (
    <>
      <PlaylistTracksPanel<PlaylistTrackRow>
        key={sortStorageKey}
        label={`${entryLabel} tracks`}
        playlistCounts={rawProps.playlistCounts}
        showTrackStatus={isFlow}
        showReasons={isFlow}
        tracks={tracks}
        loading={loading}
        error={error}
        playbackSource={playbackSource}
        emptyMessage={emptyMessage}
        bulkActionLoading={bulkActionLoading}
        onBulkFavorite={handleBulkFavorite}
        playlists={staticPlaylists}
        playlistSavingKey={playlistMenuSavingKey}
        playlistMenuError={playlistMenuError}
        getDefaultPlaylistName={(track) =>
          getNextPlaylistName(`${track?.artistName || "Artist"} Picks`)
        }
        onLoadPlaylists={() => setPlaylistMenuError("")}
        reSearchingTrackIds={reSearchingTrackIds}
        {...(hasPermission("addAlbum") && {
          onReSearchTrack: handleReSearchTrack,
          onManualReSearchTrack: openManualReplacement,
          onAddTrackToLibrary: handleAddTrackToLibrary,
        })}
        onAddTrackToPlaylist={hasPermission("accessPlaylists") ? saveTrackToPlaylist : undefined}
        onViewTrackInfo={(track) =>
          setTrackInfo({
            kind: "track",
            source: "playlist",
            entity: track,
            trackNumber: track.trackNumber,
          })
        }
        onEditTrackArtwork={canEditArtwork ? openTrackArtworkEditor : undefined}
        getTrackFavoriteId={getTrackFavoriteId}
        favoriteTrackIds={favoriteTrackIds}
        onNavigateArtist={handleNavigateArtist}
        onNavigateAlbum={handleNavigateAlbum}
        getArtistLink={getArtistLink}
        getAlbumLink={getAlbumLink}
        {...sharedOnlyProps}
        {...reorderProps}
      />
      <PlaylistTrackModals
        entryId={entry.id}
        trackInfo={trackInfo}
        artworkEditor={artworkEditor}
        manualReplacement={manualReplacement}
        onCloseTrackInfo={() => setTrackInfo(null)}
        onCloseArtwork={() => setArtworkEditor(null)}
        onCloseManual={() => setManualReplacement(null)}
        onArtworkSaved={handleArtworkSaved}
        onShowSuccess={showSuccess}
        onRefreshAll={refreshAll}
      />
    </>
  );
}
