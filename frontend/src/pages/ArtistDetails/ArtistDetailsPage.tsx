import { lazy, Suspense, useCallback, useId, useMemo, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { getArtistPreview, updateArtistOverrides } from "../../utils/api/endpoints/artists.ts";
import { useAddTrackToLibrary } from "../../hooks/useAddTrackToLibrary";
import { useAfterPaint } from "../../hooks/useAfterPaint.ts";
import { parseResponse } from "hono/client";
import { artistsClient } from "../../utils/api/clients/artists.ts";
import { staticPlaylistsClient } from "../../utils/api/clients/staticPlaylists.ts";
import { buildTasteArtist, getCoverImage } from "./utils";
import type { ArtworkWashValue } from "../../components/ArtworkTint.tsx";
import { useArtistTasteFeedback } from "../../hooks/useArtistTasteFeedback";
import { useStaticPlaylists } from "../../hooks/useStaticPlaylists";

import { useParams } from "react-router";
import { AlertCircle, X } from "../../components/icons";
import { DotLoader } from "../../components/DotLoader";
import { normalizeMediaUrl } from "../../utils/normalizeMediaUrl";
import { useToast } from "../../contexts/ToastContext";
import { useAuth } from "../../contexts/AuthContext";
import { useDocumentTitle } from "../../hooks/useDocumentTitle";
import { useModalDialog } from "../../hooks/useModalDialog.ts";
import { useArtistDetails } from "./hooks/useArtistDetails";
import { useArtistRouteState } from "./hooks/useArtistRouteState.ts";
import { usePreviewPlayer } from "./hooks/usePreviewPlayer";
import { useArtistDetailsLibrary } from "./hooks/useArtistDetailsLibrary";
import { ArtistDetailsHero } from "./components/ArtistDetailsHero";
import { ArtistDetailsActionBar } from "./components/ArtistDetailsActionBar";
import { ArtistDetailsVideos } from "./components/ArtistDetailsVideos";
import { useArtistVideos } from "./artistVideosSetting.ts";
import { matchesDiscographyTab } from "./releaseFilters.ts";
import "./ArtistDetailsPage.css";
import { ArtistDetailsDownloadTargets } from "./components/ArtistDetailsDownloadTargets";
import { ArtistDetailsReleaseGroups } from "./components/ArtistDetailsReleaseGroups";
import { ArtistDetailsAppearsOn } from "./components/ArtistDetailsAppearsOn";
import { ArtistDetailsPreviewTracks } from "./components/ArtistDetailsPreviewTracks";
import { ArtistDetailsAbout } from "./components/ArtistDetailsAbout";
import { ArtistDetailsSimilar } from "./components/ArtistDetailsSimilar";
import { ArtistDetailsPlaylists } from "./components/ArtistDetailsPlaylists";
import { ArtistDetailsTour } from "./components/ArtistDetailsTour";
import { ArtistDetailsListening } from "./components/ArtistDetailsListening";
import { queryKeys } from "../../queryClient.ts";
import TooltipButton from "../../components/TooltipButton";
import RouteLink from "../../components/RouteLink";
import type { PlaylistSelection, PlaylistTrackIdentity } from "../../components/TrackPlaylistMenu";
import type { ResolvedPopularTrack } from "./popularTracks.ts";
import type { ArtistFeedbackSource } from "../../utils/artistTaste.ts";
import { getApiErrorMessage } from "../../utils/api/errors.ts";
import {
  buildStaticPlaylistTrackPayload,
  reserveUniquePlaylistName,
} from "../../utils/staticPlaylists.ts";
import { ModalBackdrop } from "../../components/ModalBackdrop";

const ArtworkTint = lazy(() => import("../../components/ArtworkTint.tsx"));
const StatePanel = lazy(() => import("../../components/StatePanel"));
const MBID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function ArtistDetailsPage() {
  const { mbid } = useParams();
  const afterPaint = useAfterPaint();
  const [heroWash, setHeroWash] = useState<ArtworkWashValue>(null);
  const {
    artistName: artistNameFromNav,
    artistImage: artistImageFromNav,
    inLibrary,
  } = useArtistRouteState();
  const { showSuccess, showError, showInfo } = useToast();
  const { hasPermission } = useAuth();
  const [showEditIdsModal, setShowEditIdsModal] = useState(false);
  const [idsError, setIdsError] = useState("");
  const [idsValues, setIdsValues] = useState({
    musicbrainzId: "",
    deezerArtistId: "",
  });
  const {
    staticPlaylists,
    setStaticPlaylists,
    playlistsLoading: playlistModalLoading,
    playlistsError: playlistModalError,
    setPlaylistsError: setPlaylistModalError,
    loadStaticPlaylists,
  } = useStaticPlaylists();
  const [playlistMenuSavingKey, setPlaylistMenuSavingKey] = useState("");
  const { savingKeys: libraryTrackSavingKeys, addTrackToLibrary } = useAddTrackToLibrary();

  const artistOverridesQuery = useQuery({
    queryKey: queryKeys.artistOverrides(mbid),
    queryFn: ({ signal }) =>
      parseResponse(
        artistsClient[":mbid"].overrides.$get(
          { param: { mbid: encodeURIComponent(mbid ?? "") } },
          { init: { signal } },
        ),
      ),
    enabled: false,
    staleTime: 30_000,
  });
  const saveArtistOverridesMutation = useMutation({
    mutationFn: ({
      artistMbid,
      values,
    }: {
      artistMbid: string;
      values: Parameters<typeof updateArtistOverrides>[1];
    }) => updateArtistOverrides(artistMbid, values),
  });
  const { mutateAsync: saveArtistOverrides } = saveArtistOverridesMutation;
  const idsLoading = artistOverridesQuery.isFetching;
  const idsSaving = saveArtistOverridesMutation.isPending;

  const details = useArtistDetails(mbid, artistNameFromNav, {
    inLibrary,
    seedImage: artistImageFromNav ? normalizeMediaUrl(artistImageFromNav) || null : null,
    similar: true,
  });
  const canAddArtist = hasPermission("addArtist");
  const {
    lookup: artistFeedbackLookup,
    getFeedbackFlags,
    submitFeedback,
  } = useArtistTasteFeedback();
  type TasteAction = keyof ReturnType<typeof getFeedbackFlags>;
  const [tasteActionPending, setTasteActionPending] = useState<TasteAction | null>(null);
  const canAddAlbum = hasPermission("addAlbum");
  const canChangeMonitoring = hasPermission("changeMonitoring");
  const {
    artist,
    coverImages,
    refreshCover,
    similarArtists,
    error,
    loadingSimilar,
    loadingLibrary,
    loadingReleases,
    loadingAppearsOn,
    existsInLibrary,
    libraryArtistId,
  } = details;

  const artistDisplayName = artist?.name || artistNameFromNav || "";
  useDocumentTitle(artistDisplayName);

  const tasteArtist = useMemo(
    () =>
      buildTasteArtist({
        id: artist?.id || mbid,
        name: artistDisplayName,
        tags: artist?.tags,
        genres: artist?.genres,
      }),
    [artist?.genres, artist?.id, artist?.tags, artistDisplayName, mbid],
  );

  const currentArtistFeedback = useMemo(
    () => getFeedbackFlags(tasteArtist),
    [getFeedbackFlags, tasteArtist],
  );

  const handleArtistTasteFeedback = useCallback(
    async (
      targetArtist: ArtistFeedbackSource,
      action: TasteAction,
      { isSelected = false } = {},
    ) => {
      setTasteActionPending(action);
      try {
        return await submitFeedback(targetArtist, action, {
          isSelected,
          sourceContext: "artist_page",
          seedArtistName: tasteArtist.name,
        });
      } finally {
        setTasteActionPending(null);
      }
    },
    [submitFeedback, tasteArtist.name],
  );

  const handleCurrentArtistTasteFeedback = useCallback(
    async (action: TasteAction) => {
      await handleArtistTasteFeedback(tasteArtist, action, {
        isSelected: !!currentArtistFeedback[action],
      });
    },
    [currentArtistFeedback, handleArtistTasteFeedback, tasteArtist],
  );

  const library = useArtistDetailsLibrary({
    ...details,
    showSuccess,
    showError,
    showInfo,
  });

  const preview = usePreviewPlayer(mbid, artistNameFromNav, artist, {
    initialTracks: details.topTracks,
    loadingDetails: loadingReleases,
    ownedTracks: details.ownedTracks,
    loadingLibraryLookup: details.loadingLibraryLookup,
  });
  const {
    previewTracks,
    resolvedTracks,
    loadingPreview,
    buildingQueue,
    setLoadingPreview,
    playingPreviewId,
    isArtistPlaybackActive,
    handlePreviewPlay,
    handlePreviewPlayAll,
    handlePreviewShuffle,
    canPlayPreviews,
    setPreviewTracks,
  } = preview;
  const showVideos = useArtistVideos();

  const handleOpenEditIds = async () => {
    if (!mbid) return;
    setShowEditIdsModal(true);
    setIdsError("");
    try {
      const { data } = await artistOverridesQuery.refetch({ throwOnError: true });
      setIdsValues({
        musicbrainzId: data?.musicbrainzId || "",
        deezerArtistId: data?.deezerArtistId || "",
      });
    } catch (err) {
      showError(getApiErrorMessage(err, "Failed to load artist IDs"));
    }
  };

  const handleSaveIds = async () => {
    if (!mbid || idsSaving) return;
    const musicbrainzId = idsValues.musicbrainzId.trim();
    const deezerArtistId = idsValues.deezerArtistId.trim();
    if (musicbrainzId && !MBID_REGEX.test(musicbrainzId)) {
      setIdsError("MusicBrainz ID must be a valid UUID.");
      return;
    }
    if (deezerArtistId && !/^\d+$/.test(deezerArtistId)) {
      setIdsError("Deezer artist ID must be numeric.");
      return;
    }
    setIdsError("");
    setLoadingPreview(true);
    try {
      await saveArtistOverrides({
        artistMbid: mbid,
        values: {
          musicbrainzId: musicbrainzId || null,
          deezerArtistId: deezerArtistId || null,
        },
      });
      showSuccess("Artist IDs updated");
      setShowEditIdsModal(false);
      const name = artist?.name || artistNameFromNav || "";
      const [previewData] = await Promise.all([
        getArtistPreview(mbid, name).catch(() => ({ tracks: [] })),
        refreshCover(),
      ]);
      setPreviewTracks(previewData?.tracks || []);
    } catch (err) {
      showError(getApiErrorMessage(err, "Failed to update artist IDs"));
    } finally {
      setLoadingPreview(false);
    }
  };

  const getDefaultTrackPlaylistName = (
    entry: ResolvedPopularTrack | PlaylistTrackIdentity | null | undefined,
  ) =>
    reserveUniquePlaylistName(
      staticPlaylists,
      `${
        artist?.name ||
        artistNameFromNav ||
        (entry && "artistName" in entry ? entry.artistName : undefined) ||
        "Artist"
      } Picks`,
    );

  const buildPreviewTrackPayload = ({ track, owned }: ResolvedPopularTrack) =>
    buildStaticPlaylistTrackPayload({
      artistName: artist?.name || artistNameFromNav || "",
      trackName: track.title,
      albumName: track.album || owned?.album || "",
      artistMbid: mbid || "",
      albumMbid: track.albumMbid || owned?.albumMbid || "",
      trackMbid: track.trackMbid || owned?.trackMbid || "",
      releaseYear: null,
      durationMs: owned?.durationMs ?? track?.duration_ms,
      libraryTrackId: owned?.libraryTrackId ?? null,
      libraryAlbumId: owned?.libraryAlbumId ?? null,
      reason: owned ? null : "Artist preview",
    });

  const saveTrackToPlaylist = async (
    trackPayload: StaticPlaylistTrackPayload,
    target: PlaylistSelection,
    savingKey: string,
  ) => {
    if (!trackPayload?.artistName || !trackPayload?.trackName) {
      showError("Track details are incomplete");
      return;
    }
    setPlaylistModalError("");
    setPlaylistMenuSavingKey(String(savingKey || ""));
    try {
      if (target?.mode === "new") {
        const name =
          String(target?.name || "").trim() ||
          reserveUniquePlaylistName(staticPlaylists, `${trackPayload.artistName} Picks`);
        await parseResponse(
          staticPlaylistsClient["static-playlists"].$post({
            json: {
              name,
              tracks: [trackPayload],
            },
          }),
        );
        showSuccess(`Track saved to ${name}`);
      } else {
        const targetPlaylist = staticPlaylists.find(
          (playlist) => playlist.id === target?.playlistId,
        );
        await parseResponse(
          staticPlaylistsClient["static-playlists"][":playlistId"].tracks.$post({
            param: { playlistId: encodeURIComponent(target.playlistId) },
            json: {
              tracks: [trackPayload],
            },
          }),
        );
        showSuccess(`Track added to ${targetPlaylist?.name || "playlist"}`);
      }
      const nextPlaylists = await loadStaticPlaylists();
      if (nextPlaylists) {
        setStaticPlaylists(nextPlaylists);
      }
    } catch (err) {
      const message = getApiErrorMessage(err, "Failed to save track to playlist");
      setPlaylistModalError(message);
      showError(message);
    } finally {
      setPlaylistMenuSavingKey("");
    }
  };

  const handlePreviewTrackAdd = (entry: ResolvedPopularTrack, target: PlaylistSelection) => {
    const payload = buildPreviewTrackPayload(entry);
    return saveTrackToPlaylist(payload, target, entry.id);
  };

  const artistCoverImage = getCoverImage(coverImages);
  const resolvedArtistName =
    artist?.name && artist.name !== "Loading artist" && artist.name !== "Unknown Artist"
      ? artist.name
      : artistNameFromNav || "";
  const { getAlbumStatus } = library;
  const librarySummary = useMemo(() => {
    if (!existsInLibrary || !libraryArtistId) return null;
    const albums = (artist?.["release-groups"] ?? []).filter((release) =>
      matchesDiscographyTab(release, "albums"),
    );
    const owned = albums.flatMap((releaseGroup) => {
      const status = releaseGroup.id ? getAlbumStatus(releaseGroup.id) : null;
      return status?.status === "available" ? [status] : [];
    });
    return {
      to: `/library/artist/${encodeURIComponent(libraryArtistId)}`,
      owned: owned.length,
      total: albums.length,
      incomplete: owned.filter((status) => status.partial).length,
    };
  }, [artist, existsInLibrary, getAlbumStatus, libraryArtistId]);

  if (error) {
    return (
      <Suspense fallback={null}>
        <StatePanel
          role="alert"
          icon={<AlertCircle />}
          title="Couldn’t load this artist"
          message={error}
        >
          <RouteLink to="/search" className="btn btn-secondary">
            Back to search
          </RouteLink>
        </StatePanel>
      </Suspense>
    );
  }

  if (!artist) {
    return null;
  }

  const playbackSource = {
    type: "artist",
    id: mbid!,
    label: artistDisplayName,
  } as const;

  return (
    <div
      className="artist-details-page artist-overview"
      style={
        artistCoverImage && heroWash
          ? {
              "--artwork-wash": `light-dark(${heroWash.light}, ${heroWash.dark})`,
              "--artwork-wash-dark": heroWash.dark,
            }
          : undefined
      }
    >
      {afterPaint && artistCoverImage ? (
        <Suspense fallback={null}>
          <ArtworkTint src={artistCoverImage} onWash={setHeroWash} />
        </Suspense>
      ) : null}
      <ArtistDetailsHero artist={artist} coverImages={coverImages} onCoverError={refreshCover} />

      <ArtistDetailsActionBar
        library={library}
        mbid={mbid!}
        artistName={artist?.name || artistNameFromNav || ""}
        existsInLibrary={existsInLibrary}
        librarySummary={librarySummary}
        loadingLibrary={loadingLibrary}
        canChangeMonitoring={canChangeMonitoring}
        canAddArtist={canAddArtist}
        buildingQueue={buildingQueue}
        isArtistPlaybackActive={isArtistPlaybackActive}
        handlePreviewPlayAll={handlePreviewPlayAll}
        handlePreviewShuffle={handlePreviewShuffle}
        canPlayPreviews={canPlayPreviews}
        missingDownloads={
          canAddAlbum && (library.missingDownloadCount > 0 || library.reSearchingMissingAlbums)
            ? {
                count: library.missingDownloadCount,
                pending: library.reSearchingMissingAlbums,
                onFind: library.handleReSearchMissingDownloads,
              }
            : null
        }
        onEditIds={handleOpenEditIds}
        onTasteFeedback={handleCurrentArtistTasteFeedback}
        tasteFeedbackUsed={currentArtistFeedback}
        tasteActionPending={tasteActionPending}
      />

      <div className="artist-top">
        <ArtistDetailsPreviewTracks
          mbid={mbid!}
          artistName={artist?.name || artistNameFromNav || ""}
          loadingPreview={loadingPreview}
          resolvedTracks={resolvedTracks}
          playingPreviewId={playingPreviewId}
          isArtistPlaybackActive={isArtistPlaybackActive}
          handlePreviewPlay={handlePreviewPlay}
          onAddTrackToPlaylist={handlePreviewTrackAdd}
          onAddTrackToLibrary={(entry, trackKey) =>
            addTrackToLibrary(buildPreviewTrackPayload(entry), trackKey)
          }
          libraryTrackSavingKeys={libraryTrackSavingKeys}
          resolveMembershipTrack={buildPreviewTrackPayload}
          playlists={staticPlaylists}
          playlistsLoading={playlistModalLoading}
          playlistSavingKey={playlistMenuSavingKey}
          playlistError={playlistModalError}
          getDefaultPlaylistName={getDefaultTrackPlaylistName}
          onLoadPlaylists={loadStaticPlaylists}
        />

        <ArtistDetailsDownloadTargets
          releaseGroups={artist?.["release-groups"] || []}
          getAlbumStatus={library.getAlbumStatus}
          artist={artist}
          artistCoverImage={artistCoverImage}
          canAddAlbum={canAddAlbum}
          requestingAlbum={library.requestingAlbum}
          handleRequestAlbum={library.handleRequestAlbum}
          playbackSource={playbackSource}
          artistName={artistDisplayName}
        />
      </div>

      {(loadingReleases ||
        Boolean(artist["release-groups"]?.length) ||
        artist.hasArchive ||
        library.libraryReleaseGroups.length > 0) && (
        <ArtistDetailsReleaseGroups
          artist={artist}
          loadingReleases={loadingReleases}
          artistCoverImage={artistCoverImage}
          getAlbumStatus={library.getAlbumStatus}
          libraryReleaseGroups={library.libraryReleaseGroups}
          missingDownloadCount={library.missingDownloadCount}
          reSearchingMissingAlbums={library.reSearchingMissingAlbums}
          onReSearchMissingDownloads={canAddAlbum ? library.handleReSearchMissingDownloads : null}
          canAddAlbum={canAddAlbum}
          handleRequestAlbum={library.handleRequestAlbum}
          requestingAlbum={library.requestingAlbum}
          artistName={artistDisplayName}
          viewAllLink={{
            to: `/artist/${artist.id}/albums`,
            state: { artistName: artist.name, inLibrary: existsInLibrary },
          }}
        />
      )}

      {(loadingAppearsOn ||
        (artist["appears-on-release-groups"] &&
          artist["appears-on-release-groups"].length > 0)) && (
        <ArtistDetailsAppearsOn
          artist={artist}
          loadingAppearsOn={loadingAppearsOn}
          artistCoverImage={artistCoverImage}
          getAlbumStatus={library.getAlbumStatus}
          canAddAlbum={canAddAlbum}
          handleRequestAlbum={library.handleRequestAlbum}
          requestingAlbum={library.requestingAlbum}
          artistName={artistDisplayName}
          viewAllLink={{
            to: `/artist/${artist.id}/appears-on`,
            state: { artistName: artist.name, inLibrary: existsInLibrary },
          }}
        />
      )}

      {afterPaint && resolvedArtistName ? (
        <ArtistDetailsTour mbid={mbid!} artistName={resolvedArtistName} />
      ) : null}

      {showVideos && !loadingPreview && previewTracks.length > 0 ? (
        <ArtistDetailsVideos mbid={mbid!} artistName={artistDisplayName} tracks={previewTracks} />
      ) : null}

      {(loadingSimilar || similarArtists.length > 0) && (
        <ArtistDetailsSimilar
          loadingSimilar={loadingSimilar}
          similarArtists={similarArtists}
          onArtistFeedback={handleArtistTasteFeedback}
          artistFeedbackLookup={artistFeedbackLookup}
        />
      )}

      {afterPaint && resolvedArtistName ? (
        <ArtistDetailsPlaylists mbid={mbid!} artistName={resolvedArtistName} />
      ) : null}

      {afterPaint && resolvedArtistName ? (
        <ArtistDetailsListening
          mbid={mbid!}
          artistName={resolvedArtistName}
          releaseGroups={artist["release-groups"] ?? []}
        />
      ) : null}

      <ArtistDetailsAbout artist={artist} />

      <EditArtistIdsModal
        show={showEditIdsModal}
        loading={idsLoading}
        saving={idsSaving}
        values={idsValues}
        error={idsError}
        artistName={artist?.name}
        onChange={setIdsValues}
        onClose={() => setShowEditIdsModal(false)}
        onSave={handleSaveIds}
      />
    </div>
  );
}

export default ArtistDetailsPage;

type StaticPlaylistTrackPayload = ReturnType<typeof buildStaticPlaylistTrackPayload>;

type EditArtistIdsModalProps = {
  show: boolean;
  loading: boolean;
  saving: boolean;
  values: { musicbrainzId: string; deezerArtistId: string };
  error: string;
  artistName: string | undefined;
  onChange: Dispatch<SetStateAction<{ musicbrainzId: string; deezerArtistId: string }>>;
  onClose: () => void;
  onSave: () => void;
};

function EditArtistIdsModal({
  show,
  loading,
  saving,
  values,
  error,
  artistName,
  onChange,
  onClose,
  onSave,
}: EditArtistIdsModalProps) {
  const titleId = useId();
  const { dialogRef, handleBackdropClick } = useModalDialog({
    open: show,
    onClose,
    closeDisabled: saving,
  });

  if (!show) return null;
  return (
    <ModalBackdrop onClick={handleBackdropClick}>
      <div
        ref={dialogRef}
        className="artist-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div className="artist-modal__header">
          <h3 id={titleId} className="artist-modal__title">
            Edit artist IDs
          </h3>
          <TooltipButton
            type="button"
            className="btn btn-ghost btn-icon-square"
            onClick={onClose}
            aria-label="Close"
            title="Close"
          >
            <X className="artist-icon-md" aria-hidden="true" />
          </TooltipButton>
        </div>
        {artistName ? <p className="artist-modal__subcopy">{artistName}</p> : null}
        <div className="artist-modal__fields">
          <div>
            <label className="artist-field-label">MusicBrainz ID</label>
            <input
              type="text"
              value={values.musicbrainzId}
              disabled={loading || saving}
              onChange={(e) =>
                onChange((prev) => ({
                  ...prev,
                  musicbrainzId: e.target.value,
                }))
              }
              placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
              className="artist-input"
            />
          </div>
          <div>
            <label className="artist-field-label">Deezer artist ID</label>
            <input
              type="text"
              value={values.deezerArtistId}
              disabled={loading || saving}
              onChange={(e) =>
                onChange((prev) => ({
                  ...prev,
                  deezerArtistId: e.target.value,
                }))
              }
              placeholder="Numeric Deezer ID"
              className="artist-input"
            />
          </div>
          <p className="artist-subtext">Leave both fields blank to clear overrides.</p>
          {error && <div className="artist-error-text">{error}</div>}
        </div>
        <div className="artist-modal__actions">
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={onSave}
            disabled={loading || saving}
          >
            {saving ? <DotLoader size="sm" label={null} /> : null}
            {saving ? "Saving..." : "Save IDs"}
          </button>
        </div>
      </div>
    </ModalBackdrop>
  );
}
