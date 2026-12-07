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

function validateArtistIds(musicbrainzId: string, deezerArtistId: string): string | null {
  if (musicbrainzId && !MBID_REGEX.test(musicbrainzId)) {
    return "MusicBrainz ID must be a valid UUID.";
  }
  if (deezerArtistId && !/^\d+$/.test(deezerArtistId)) {
    return "Deezer artist ID must be numeric.";
  }
  return null;
}

function firstNonEmpty(...values: (string | null | undefined)[]) {
  for (const value of values) {
    if (value) return value;
  }
  return "";
}

function buildArtistPreviewTrackPayload(
  { track, owned }: ResolvedPopularTrack,
  artistName: string,
  mbid: string | undefined,
) {
  return buildStaticPlaylistTrackPayload({
    artistName,
    trackName: track.title,
    albumName: firstNonEmpty(track.album, owned?.album),
    artistMbid: mbid || "",
    albumMbid: firstNonEmpty(track.albumMbid, owned?.albumMbid),
    trackMbid: firstNonEmpty(track.trackMbid, owned?.trackMbid),
    releaseYear: null,
    durationMs: owned?.durationMs ?? track.duration_ms,
    libraryTrackId: owned?.libraryTrackId ?? null,
    libraryAlbumId: owned?.libraryAlbumId ?? null,
    reason: owned ? null : "Artist preview",
  });
}

function resolveDisplayArtistName(
  artistName: string | undefined,
  artistNameFromNav: string | undefined,
) {
  if (artistName && artistName !== "Loading artist" && artistName !== "Unknown Artist") {
    return artistName;
  }
  return artistNameFromNav || "";
}

function useArtistEditIds({
  mbid,
  artistName,
  setLoadingPreview,
  setPreviewTracks,
  refreshCover,
  showSuccess,
  showError,
}: {
  mbid: string | undefined;
  artistName: string;
  setLoadingPreview: (loading: boolean) => void;
  setPreviewTracks: (tracks: ReturnType<typeof usePreviewPlayer>["previewTracks"]) => void;
  refreshCover: () => Promise<void>;
  showSuccess: (message: string) => void;
  showError: (message: string) => void;
}) {
  const [showEditIdsModal, setShowEditIdsModal] = useState(false);
  const [idsError, setIdsError] = useState("");
  const [idsValues, setIdsValues] = useState({ musicbrainzId: "", deezerArtistId: "" });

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
    if (!mbid || saveArtistOverridesMutation.isPending) return;
    const musicbrainzId = idsValues.musicbrainzId.trim();
    const deezerArtistId = idsValues.deezerArtistId.trim();
    const validationError = validateArtistIds(musicbrainzId, deezerArtistId);
    if (validationError) {
      setIdsError(validationError);
      return;
    }
    setIdsError("");
    setLoadingPreview(true);
    try {
      await saveArtistOverridesMutation.mutateAsync({
        artistMbid: mbid,
        values: {
          musicbrainzId: musicbrainzId || null,
          deezerArtistId: deezerArtistId || null,
        },
      });
      showSuccess("Artist IDs updated");
      setShowEditIdsModal(false);
      const [previewData] = await Promise.all([
        getArtistPreview(mbid, artistName).catch(() => ({ tracks: [] })),
        refreshCover(),
      ]);
      setPreviewTracks(previewData.tracks);
    } catch (err) {
      showError(getApiErrorMessage(err, "Failed to update artist IDs"));
    } finally {
      setLoadingPreview(false);
    }
  };

  return {
    showEditIdsModal,
    setShowEditIdsModal,
    idsError,
    idsValues,
    setIdsValues,
    idsLoading: artistOverridesQuery.isFetching,
    idsSaving: saveArtistOverridesMutation.isPending,
    handleOpenEditIds,
    handleSaveIds,
  };
}

function useArtistPlaylistSave({
  showSuccess,
  showError,
}: {
  showSuccess: (message: string) => void;
  showError: (message: string) => void;
}) {
  const {
    staticPlaylists,
    setStaticPlaylists,
    playlistsLoading: playlistModalLoading,
    playlistsError: playlistModalError,
    setPlaylistsError: setPlaylistModalError,
    loadStaticPlaylists,
  } = useStaticPlaylists();
  const [playlistMenuSavingKey, setPlaylistMenuSavingKey] = useState("");

  const saveTrackToPlaylist = async (
    trackPayload: StaticPlaylistTrackPayload,
    target: PlaylistSelection,
    savingKey: string,
  ) => {
    if (!trackPayload.artistName || !trackPayload.trackName) {
      showError("Track details are incomplete");
      return;
    }
    setPlaylistModalError("");
    setPlaylistMenuSavingKey(String(savingKey || ""));
    try {
      if (target.mode === "new") {
        const name =
          String(target.name || "").trim() ||
          reserveUniquePlaylistName(staticPlaylists, `${trackPayload.artistName} Picks`);
        await parseResponse(
          staticPlaylistsClient["static-playlists"].$post({
            json: { name, tracks: [trackPayload] },
          }),
        );
        showSuccess(`Track saved to ${name}`);
      } else {
        const targetPlaylist = staticPlaylists.find(
          (playlist) => playlist.id === target.playlistId,
        );
        await parseResponse(
          staticPlaylistsClient["static-playlists"][":playlistId"].tracks.$post({
            param: { playlistId: encodeURIComponent(target.playlistId) },
            json: { tracks: [trackPayload] },
          }),
        );
        showSuccess(`Track added to ${targetPlaylist?.name || "playlist"}`);
      }
      const nextPlaylists = await loadStaticPlaylists();
      if (nextPlaylists) setStaticPlaylists(nextPlaylists);
    } catch (err) {
      const message = getApiErrorMessage(err, "Failed to save track to playlist");
      setPlaylistModalError(message);
      showError(message);
    } finally {
      setPlaylistMenuSavingKey("");
    }
  };

  return {
    staticPlaylists,
    playlistModalLoading,
    playlistModalError,
    playlistMenuSavingKey,
    loadStaticPlaylists,
    saveTrackToPlaylist,
  };
}

function ArtistSecondarySections({
  artist,
  mbid,
  artistDisplayName,
  resolvedArtistName,
  artistCoverImage,
  existsInLibrary,
  loadingReleases,
  loadingAppearsOn,
  loadingSimilar,
  loadingPreview,
  showVideos,
  afterPaint,
  canAddAlbum,
  similarArtists,
  previewTracks,
  library,
  onArtistFeedback,
  artistFeedbackLookup,
}: {
  artist: NonNullable<ReturnType<typeof useArtistDetails>["artist"]>;
  mbid: string;
  artistDisplayName: string;
  resolvedArtistName: string;
  artistCoverImage: string | null | undefined;
  existsInLibrary: boolean;
  loadingReleases: boolean;
  loadingAppearsOn: boolean;
  loadingSimilar: boolean;
  loadingPreview: boolean;
  showVideos: boolean;
  afterPaint: boolean;
  canAddAlbum: boolean;
  similarArtists: ReturnType<typeof useArtistDetails>["similarArtists"];
  previewTracks: ReturnType<typeof usePreviewPlayer>["previewTracks"];
  library: ReturnType<typeof useArtistDetailsLibrary>;
  onArtistFeedback: (
    targetArtist: ArtistFeedbackSource,
    action: keyof ReturnType<ReturnType<typeof useArtistTasteFeedback>["getFeedbackFlags"]>,
    options?: { isSelected?: boolean },
  ) => Promise<unknown>;
  artistFeedbackLookup: ReturnType<typeof useArtistTasteFeedback>["lookup"];
}) {
  const showReleases = [
    loadingReleases,
    Boolean(artist["release-groups"]?.length),
    artist.hasArchive,
    library.libraryReleaseGroups.length > 0,
  ].some(Boolean);
  const showAppearsOn = loadingAppearsOn || Boolean(artist["appears-on-release-groups"]?.length);
  const showAfterPaintExtras = [afterPaint, Boolean(resolvedArtistName)].every(Boolean);
  const showVideosSection = [showVideos, !loadingPreview, previewTracks.length > 0].every(Boolean);
  const showSimilarSection = loadingSimilar || similarArtists.length > 0;
  const releaseViewState = { artistName: artist.name, inLibrary: existsInLibrary };

  return (
    <>
      {showReleases ? (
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
          viewAllLink={{ to: `/artist/${artist.id}/albums`, state: releaseViewState }}
        />
      ) : null}

      {showAppearsOn ? (
        <ArtistDetailsAppearsOn
          artist={artist}
          loadingAppearsOn={loadingAppearsOn}
          artistCoverImage={artistCoverImage}
          getAlbumStatus={library.getAlbumStatus}
          canAddAlbum={canAddAlbum}
          handleRequestAlbum={library.handleRequestAlbum}
          requestingAlbum={library.requestingAlbum}
          artistName={artistDisplayName}
          viewAllLink={{ to: `/artist/${artist.id}/appears-on`, state: releaseViewState }}
        />
      ) : null}

      <ArtistAfterPaintBlocks
        enabled={showAfterPaintExtras}
        showVideos={showVideosSection}
        showSimilar={showSimilarSection}
        mbid={mbid}
        artist={artist}
        artistDisplayName={artistDisplayName}
        resolvedArtistName={resolvedArtistName}
        loadingSimilar={loadingSimilar}
        similarArtists={similarArtists}
        previewTracks={previewTracks}
        onArtistFeedback={onArtistFeedback}
        artistFeedbackLookup={artistFeedbackLookup}
      />

      <ArtistDetailsAbout artist={artist} />
    </>
  );
}

function ArtistAfterPaintBlocks({
  enabled,
  showVideos,
  showSimilar,
  mbid,
  artist,
  artistDisplayName,
  resolvedArtistName,
  loadingSimilar,
  similarArtists,
  previewTracks,
  onArtistFeedback,
  artistFeedbackLookup,
}: {
  enabled: boolean;
  showVideos: boolean;
  showSimilar: boolean;
  mbid: string;
  artist: NonNullable<ReturnType<typeof useArtistDetails>["artist"]>;
  artistDisplayName: string;
  resolvedArtistName: string;
  loadingSimilar: boolean;
  similarArtists: ReturnType<typeof useArtistDetails>["similarArtists"];
  previewTracks: ReturnType<typeof usePreviewPlayer>["previewTracks"];
  onArtistFeedback: (
    targetArtist: ArtistFeedbackSource,
    action: keyof ReturnType<ReturnType<typeof useArtistTasteFeedback>["getFeedbackFlags"]>,
    options?: { isSelected?: boolean },
  ) => Promise<unknown>;
  artistFeedbackLookup: ReturnType<typeof useArtistTasteFeedback>["lookup"];
}) {
  return (
    <>
      {enabled ? <ArtistDetailsTour mbid={mbid} artistName={resolvedArtistName} /> : null}
      {showVideos ? (
        <ArtistDetailsVideos mbid={mbid} artistName={artistDisplayName} tracks={previewTracks} />
      ) : null}
      {showSimilar ? (
        <ArtistDetailsSimilar
          loadingSimilar={loadingSimilar}
          similarArtists={similarArtists}
          onArtistFeedback={onArtistFeedback}
          artistFeedbackLookup={artistFeedbackLookup}
        />
      ) : null}
      {enabled ? (
        <>
          <ArtistDetailsPlaylists mbid={mbid} artistName={resolvedArtistName} />
          <ArtistDetailsListening
            mbid={mbid}
            artistName={resolvedArtistName}
            releaseGroups={artist["release-groups"] ?? []}
          />
        </>
      ) : null}
    </>
  );
}

function buildHeroWashStyle(
  artistCoverImage: string | null | undefined,
  heroWash: ArtworkWashValue,
) {
  if (!artistCoverImage || !heroWash) return undefined;
  return {
    "--artwork-wash": `light-dark(${heroWash.light}, ${heroWash.dark})`,
    "--artwork-wash-dark": heroWash.dark,
  };
}

function buildMissingDownloadsAction(
  canAddAlbum: boolean,
  library: ReturnType<typeof useArtistDetailsLibrary>,
) {
  if (!canAddAlbum) return null;
  if (library.missingDownloadCount <= 0 && !library.reSearchingMissingAlbums) return null;
  return {
    count: library.missingDownloadCount,
    pending: library.reSearchingMissingAlbums,
    onFind: library.handleReSearchMissingDownloads,
  };
}

function normalizeSeedImage(artistImageFromNav: string | null | undefined) {
  return artistImageFromNav ? normalizeMediaUrl(artistImageFromNav) || null : null;
}

function ArtistHeroTint({
  enabled,
  src,
  onWash,
}: {
  enabled: boolean;
  src: string | null | undefined;
  onWash: (wash: ArtworkWashValue) => void;
}) {
  if (!enabled || !src) return null;
  return (
    <Suspense fallback={null}>
      <ArtworkTint src={src} onWash={onWash} />
    </Suspense>
  );
}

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
  const { savingKeys: libraryTrackSavingKeys, addTrackToLibrary } = useAddTrackToLibrary();
  const playlistSave = useArtistPlaylistSave({ showSuccess, showError });

  const details = useArtistDetails(mbid, artistNameFromNav, {
    inLibrary,
    seedImage: normalizeSeedImage(artistImageFromNav),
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

  const artistDisplayName = firstNonEmpty(artist?.name, artistNameFromNav);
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
  const showVideos = useArtistVideos();
  const editIds = useArtistEditIds({
    mbid,
    artistName: artistDisplayName,
    setLoadingPreview: preview.setLoadingPreview,
    setPreviewTracks: preview.setPreviewTracks,
    refreshCover,
    showSuccess,
    showError,
  });

  const getDefaultTrackPlaylistName = (
    entry: ResolvedPopularTrack | PlaylistTrackIdentity | null | undefined,
  ) =>
    reserveUniquePlaylistName(
      playlistSave.staticPlaylists,
      `${
        artistDisplayName ||
        (entry && "artistName" in entry ? entry.artistName : undefined) ||
        "Artist"
      } Picks`,
    );

  const buildPreviewTrackPayload = (entry: ResolvedPopularTrack) =>
    buildArtistPreviewTrackPayload(entry, artistDisplayName, mbid);

  const handlePreviewTrackAdd = (entry: ResolvedPopularTrack, target: PlaylistSelection) =>
    playlistSave.saveTrackToPlaylist(buildPreviewTrackPayload(entry), target, entry.id);

  const artistCoverImage = getCoverImage(coverImages);
  const resolvedArtistName = resolveDisplayArtistName(artist?.name, artistNameFromNav);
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

  if (!artist || !mbid) return null;

  const playbackSource = {
    type: "artist",
    id: mbid,
    label: artistDisplayName,
  } as const;

  return (
    <div
      className="artist-details-page artist-overview"
      style={buildHeroWashStyle(artistCoverImage, heroWash)}
    >
      <ArtistHeroTint enabled={afterPaint} src={artistCoverImage} onWash={setHeroWash} />
      <ArtistDetailsHero artist={artist} coverImages={coverImages} onCoverError={refreshCover} />

      <ArtistDetailsActionBar
        library={library}
        mbid={mbid}
        artistName={artistDisplayName}
        existsInLibrary={existsInLibrary}
        librarySummary={librarySummary}
        loadingLibrary={loadingLibrary}
        canChangeMonitoring={canChangeMonitoring}
        canAddArtist={canAddArtist}
        buildingQueue={preview.buildingQueue}
        isArtistPlaybackActive={preview.isArtistPlaybackActive}
        handlePreviewPlayAll={preview.handlePreviewPlayAll}
        handlePreviewShuffle={preview.handlePreviewShuffle}
        canPlayPreviews={preview.canPlayPreviews}
        missingDownloads={buildMissingDownloadsAction(canAddAlbum, library)}
        onEditIds={editIds.handleOpenEditIds}
        onTasteFeedback={handleCurrentArtistTasteFeedback}
        tasteFeedbackUsed={currentArtistFeedback}
        tasteActionPending={tasteActionPending}
      />

      <div className="artist-top">
        <ArtistDetailsPreviewTracks
          mbid={mbid}
          artistName={artistDisplayName}
          loadingPreview={preview.loadingPreview}
          resolvedTracks={preview.resolvedTracks}
          playingPreviewId={preview.playingPreviewId}
          isArtistPlaybackActive={preview.isArtistPlaybackActive}
          handlePreviewPlay={preview.handlePreviewPlay}
          onAddTrackToPlaylist={handlePreviewTrackAdd}
          onAddTrackToLibrary={(entry, trackKey) =>
            addTrackToLibrary(buildPreviewTrackPayload(entry), trackKey)
          }
          libraryTrackSavingKeys={libraryTrackSavingKeys}
          resolveMembershipTrack={buildPreviewTrackPayload}
          playlists={playlistSave.staticPlaylists}
          playlistsLoading={playlistSave.playlistModalLoading}
          playlistSavingKey={playlistSave.playlistMenuSavingKey}
          playlistError={playlistSave.playlistModalError}
          getDefaultPlaylistName={getDefaultTrackPlaylistName}
          onLoadPlaylists={playlistSave.loadStaticPlaylists}
        />

        <ArtistDetailsDownloadTargets
          releaseGroups={artist["release-groups"] ?? []}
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

      <ArtistSecondarySections
        artist={artist}
        mbid={mbid}
        artistDisplayName={artistDisplayName}
        resolvedArtistName={resolvedArtistName}
        artistCoverImage={artistCoverImage}
        existsInLibrary={existsInLibrary}
        loadingReleases={loadingReleases}
        loadingAppearsOn={loadingAppearsOn}
        loadingSimilar={loadingSimilar}
        loadingPreview={preview.loadingPreview}
        showVideos={showVideos}
        afterPaint={afterPaint}
        canAddAlbum={canAddAlbum}
        similarArtists={similarArtists}
        previewTracks={preview.previewTracks}
        library={library}
        onArtistFeedback={handleArtistTasteFeedback}
        artistFeedbackLookup={artistFeedbackLookup}
      />

      <EditArtistIdsModal
        show={editIds.showEditIdsModal}
        loading={editIds.idsLoading}
        saving={editIds.idsSaving}
        values={editIds.idsValues}
        error={editIds.idsError}
        artistName={artist.name}
        onChange={editIds.setIdsValues}
        onClose={() => editIds.setShowEditIdsModal(false)}
        onSave={editIds.handleSaveIds}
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
