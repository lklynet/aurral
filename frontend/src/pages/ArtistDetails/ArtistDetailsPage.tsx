import { GUEST } from "../../utils/server.ts";
import { lazy, Suspense, useCallback, useId, useMemo, useState } from "react";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  artistPlaylistsQueryOptions,
  extractYoutubeChannelId,
  getArtistPreview,
  updateArtistOverrides,
} from "../../utils/api/endpoints/artists.ts";
import { useAfterPaint } from "../../hooks/useAfterPaint.ts";
import { parseResponse } from "hono/client";
import { artistsClient } from "../../utils/api/clients/artists.ts";
import { buildTasteArtist, getCoverImage, ownedAlbumKey } from "./utils";
import type { ArtworkWashValue } from "../../components/ArtworkTint.tsx";
import { useArtistTasteFeedback } from "../../hooks/useArtistTasteFeedback";

import { useParams } from "react-router";
import { AlertCircle, X } from "../../components/icons";
import { DotLoader } from "../../components/DotLoader";
import { normalizeMediaUrl } from "../../utils/normalizeMediaUrl";
import { useToast } from "../../contexts/ToastContext";
import { useAuth } from "../../contexts/AuthContext";
import { useDocumentTitle } from "../../hooks/useDocumentTitle";
import { useModalDialog } from "../../hooks/useModalDialog.ts";
import { SkeletonLibraryArtist } from "../../components/Skeletons";
import { useLibraryArtist, type LocalArtist } from "../library/useLibraryArtist";
import { EmptyState } from "../library/libraryShared";
import { useArtistDetails } from "./hooks/useArtistDetails";
import { useArtistRouteState } from "./hooks/useArtistRouteState.ts";
import { usePreviewPlayer } from "./hooks/usePreviewPlayer";
import { useArtistDetailsLibrary } from "./hooks/useArtistDetailsLibrary";
import { ArtistDetailsHero } from "./components/ArtistDetailsHero";
import { ArtistDetailsActionBar } from "./components/ArtistDetailsActionBar";
import { ArtistDetailsVideos } from "./components/ArtistDetailsVideos";
import PluginContextualSections from "../../components/PluginContextualSections";
import { useArtistVideos } from "./artistVideosSetting.ts";
import { artistFiles } from "./popularTracks.ts";
import "./ArtistDetailsPage.css";
import { ArtistDetailsReleaseGroups } from "./components/ArtistDetailsReleaseGroups";
import { ArtistDetailsAppearsOn } from "./components/ArtistDetailsAppearsOn";
import { ArtistDetailsPreviewTracks } from "./components/ArtistDetailsPreviewTracks";
import { ArtistDetailsAbout } from "./components/ArtistDetailsAbout";
import { ArtistDetailsSimilar } from "./components/ArtistDetailsSimilar";
import { DiscoverPlaylistSection } from "../DiscoverPlaylistSection";
import { ArtistDetailsTour } from "./components/ArtistDetailsTour";
import { ArtistDetailsListening } from "./components/ArtistDetailsListening";
import { queryKeys } from "../../queryClient.ts";
import TooltipButton from "../../components/TooltipButton";
import RouteLink from "../../components/RouteLink";
import type { ArtistFeedbackSource } from "../../utils/artistTaste.ts";
import { getApiErrorMessage } from "../../utils/api/errors.ts";
import { ModalBackdrop } from "../../components/ModalBackdrop";

const ArtworkTint = lazy(() => import("../../components/ArtworkTint.tsx"));
const StatePanel = lazy(() => import("../../components/StatePanel"));
const MBID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function ArtistDetailsPlaylists({ mbid, artistName }: { mbid: string; artistName: string }) {
  const { data } = useQuery(artistPlaylistsQueryOptions(mbid, artistName));
  return (
    <DiscoverPlaylistSection
      title={`Featuring ${artistName}`}
      className="artist-section"
      playlists={data?.playlists}
    />
  );
}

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

function ArtistSecondarySections({
  artist,
  mbid,
  artistDisplayName,
  resolvedArtistName,
  loadingSimilar,
  showVideos,
  afterPaint,
  similarArtists,
  onArtistFeedback,
  artistFeedbackLookup,
}: {
  artist: NonNullable<ReturnType<typeof useArtistDetails>["artist"]>;
  mbid: string;
  artistDisplayName: string;
  resolvedArtistName: string;
  loadingSimilar: boolean;
  showVideos: boolean;
  afterPaint: boolean;
  similarArtists: ReturnType<typeof useArtistDetails>["similarArtists"];
  onArtistFeedback: (
    targetArtist: ArtistFeedbackSource,
    action: keyof ReturnType<ReturnType<typeof useArtistTasteFeedback>["getFeedbackFlags"]>,
    options?: { isSelected?: boolean },
  ) => Promise<unknown>;
  artistFeedbackLookup: ReturnType<typeof useArtistTasteFeedback>["lookup"];
}) {
  const showAfterPaintExtras = afterPaint && Boolean(resolvedArtistName);
  const showVideosSection = showVideos && showAfterPaintExtras;
  const showSimilarSection = loadingSimilar || similarArtists.length > 0;

  return (
    <>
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
  onArtistFeedback: (
    targetArtist: ArtistFeedbackSource,
    action: keyof ReturnType<ReturnType<typeof useArtistTasteFeedback>["getFeedbackFlags"]>,
    options?: { isSelected?: boolean },
  ) => Promise<unknown>;
  artistFeedbackLookup: ReturnType<typeof useArtistTasteFeedback>["lookup"];
}) {
  const youtubeChannelId = extractYoutubeChannelId(artist);
  return (
    <>
      {enabled ? <ArtistDetailsTour mbid={mbid} /> : null}
      {showVideos ? (
        <ArtistDetailsVideos
          mbid={mbid}
          artistName={artistDisplayName}
          channelId={youtubeChannelId}
        />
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
          {!GUEST && (
            <ArtistDetailsListening
              mbid={mbid}
              artistName={resolvedArtistName}
              releaseGroups={artist["release-groups"] ?? []}
            />
          )}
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
  const { artistId, mbid } = useParams();
  if (!artistId) return <ArtistOverview key={mbid} mbid={mbid} />;
  return (
    <LibraryArtist key={artistId} artistId={artistId}>
      {(local) => <ArtistOverview mbid={local.mbid} initialLibrary={local} />}
    </LibraryArtist>
  );
}

const countLabel = (count: number, unit: string) =>
  count ? `${count.toLocaleString()} ${unit}${count === 1 ? "" : "s"}` : "";

type ArtistData = ReturnType<typeof useArtistDetails>;

function artistIdentity(
  details: ArtistData,
  local: LocalArtist | undefined,
  nameFromNav: string | undefined,
) {
  const artist = local ? { ...details.artist, name: local.name, id: local.mbid } : details.artist;
  const artistDisplayName = firstNonEmpty(artist?.name, nameFromNav);
  const libraryId = local?.id ?? details.libraryArtistId;
  return {
    artist,
    artistDisplayName,
    libraryId,
    artistCoverImage: local?.coverUrl || getCoverImage(details.coverImages),
    unavailable: !local && !details.libraryArtist,
    resolvedArtistName: resolveDisplayArtistName(artist?.name, nameFromNav),
  };
}

function artistSummary(albums: number, tracks: number) {
  const counts = [countLabel(albums, "album"), countLabel(tracks, "track")]
    .filter(Boolean)
    .join(" · ");
  return counts ? counts + " in Library" : undefined;
}

function isLocalOnlyArtistView(
  ownedSongs: boolean,
  ownedAlbums: boolean,
  ownedAppearsOn: boolean,
  hasLocalAppearsOn: boolean,
) {
  return ownedSongs && ownedAlbums && (ownedAppearsOn || !hasLocalAppearsOn);
}

function useArtistView(mbid?: string, local?: LocalArtist) {
  const [ownedSongs, setOwnedSongs] = useState(Boolean(local?.trackCount));
  const [ownedAlbums, setOwnedAlbums] = useState(Boolean(local?.albums.length));
  const [appearsOnChoice, setAppearsOnChoice] = useState<boolean | null>(null);
  const ownedAppearsOn = appearsOnChoice ?? Boolean(local);
  const localOnly = isLocalOnlyArtistView(
    ownedSongs,
    ownedAlbums,
    ownedAppearsOn,
    Boolean(local?.hasAppearsOn),
  );
  const catalogMbid = localOnly ? undefined : mbid;
  const routeState = useArtistRouteState();
  const details = useArtistDetails(catalogMbid, local?.name ?? routeState.artistName, {
    inLibrary: local ? true : routeState.inLibrary,
    seedImage: local?.coverUrl ?? normalizeSeedImage(routeState.artistImage),
    similar: true,
    libraryMbid: mbid,
  });
  return {
    mbid,
    artistNameFromNav: routeState.artistName,
    ownedSongs,
    setOwnedSongs,
    ownedAlbums,
    setOwnedAlbums,
    appearsOnChoice,
    setAppearsOnChoice,
    details,
    catalogMbid,
    showExtras: !localOnly && !details.error,
  };
}

function useArtistFeedback(artist: ArtistData["artist"], artistDisplayName: string) {
  const {
    lookup: artistFeedbackLookup,
    getFeedbackFlags,
    submitFeedback,
  } = useArtistTasteFeedback();
  type TasteAction = keyof ReturnType<typeof getFeedbackFlags>;
  const [tasteActionPending, setTasteActionPending] = useState<TasteAction | null>(null);
  const tasteArtist = useMemo(
    () =>
      buildTasteArtist({
        id: artist?.id,
        name: artistDisplayName,
        tags: artist?.tags,
        genres: artist?.genres,
      }),
    [artist?.genres, artist?.id, artist?.tags, artistDisplayName],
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

  return {
    artistFeedbackLookup,
    handleArtistTasteFeedback,
    handleCurrentArtistTasteFeedback,
    currentArtistFeedback,
    tasteActionPending,
  };
}

function LibraryArtist({
  artistId,
  children,
  fallback,
}: {
  artistId: string;
  children: (local: LocalArtist) => ReactNode;
  fallback?: ReactNode;
}) {
  const view = useLibraryArtist(artistId);
  if (view.loading) return <SkeletonLibraryArtist label="Loading artist" />;
  if (view.local) return children(view.local);
  if (fallback) return fallback;
  if (!view.error) {
    return <EmptyState title="Not found" message="This item is no longer in the Library." />;
  }
  return (
    <div className="native-library-state" role="alert">
      <strong>Library unavailable</strong>
      <span>{getApiErrorMessage(view.error, "Couldn’t load this artist.")}</span>
      <button
        type="button"
        className="native-library-state__action"
        onClick={() => void view.retry()}
      >
        Try again
      </button>
    </div>
  );
}

function ArtistOverview({ mbid, initialLibrary }: { mbid?: string; initialLibrary?: LocalArtist }) {
  const view = useArtistView(mbid, initialLibrary);
  if (initialLibrary) return <ArtistContent view={view} local={initialLibrary} />;
  if (view.details.loadingLibraryLookup) return <SkeletonLibraryArtist label="Loading artist" />;
  const artistId = view.details.libraryArtistId;
  const catalog = <ArtistContent view={view} />;
  if (!artistId) return catalog;
  return (
    <LibraryArtist artistId={artistId} fallback={catalog}>
      {(local) => <ArtistContent view={view} local={local} />}
    </LibraryArtist>
  );
}

function artistPluginTarget(
  libraryId: string | number | null | undefined,
  catalogMbid: string | null | undefined,
  mbid: string | null | undefined,
  artistDisplayName: string,
) {
  return {
    artistId: libraryId,
    artistMbid: catalogMbid || mbid,
    artistName: artistDisplayName,
  };
}

function appearsOnViewAllLink(
  catalogMbid: string | undefined,
  artist: NonNullable<ArtistData["artist"]>,
  existsInLibrary: boolean,
) {
  if (!catalogMbid || !artist.id) return null;
  return {
    to: `/artist/${artist.id}/appears-on`,
    state: { artistName: artist.name, inLibrary: existsInLibrary },
  };
}

function resolveArtistSummary(
  local: LocalArtist | undefined,
  ownedReleaseCount: number,
  ownedFileCount: number,
) {
  return local
    ? artistSummary(local.albumCount, local.trackCount)
    : artistSummary(ownedReleaseCount, ownedFileCount);
}

function ArtistUnavailableState({ error }: { error: string }) {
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

function resolveAppearsOnState(
  local: LocalArtist | undefined,
  details: ArtistData,
  appearsOnChoice: boolean | null,
  catalogMbid: string | undefined,
) {
  const tracks = local?.appearsOnTracks ?? details.appearsOnTracks;
  return {
    tracks,
    owned: appearsOnChoice ?? Boolean(local?.hasAppearsOn || tracks.length > 0),
    loading: Boolean(catalogMbid) && details.loadingAppearsOn,
    loaded: Boolean(catalogMbid) && !details.loadingAppearsOn,
  };
}

function shouldShowAddArtist(local: LocalArtist | undefined, details: ArtistData) {
  return !local && !details.existsInLibrary && !details.loadingLibraryLookup;
}

function ArtistContent({
  view,
  local,
}: {
  view: ReturnType<typeof useArtistView>;
  local?: LocalArtist;
}) {
  const {
    mbid,
    ownedSongs,
    setOwnedSongs,
    ownedAlbums,
    setOwnedAlbums,
    appearsOnChoice,
    setAppearsOnChoice,
    details,
    catalogMbid,
  } = view;
  const {
    unavailable,
    artist,
    artistDisplayName,
    artistCoverImage,
    resolvedArtistName,
    libraryId,
  } = artistIdentity(details, local, view.artistNameFromNav);
  const afterPaint = useAfterPaint();
  const [heroWash, setHeroWash] = useState<ArtworkWashValue>(null);
  const { showSuccess, showError, showInfo } = useToast();
  const { hasPermission } = useAuth();

  const canAddArtist = hasPermission("addArtist");
  const canAddAlbum = hasPermission("addAlbum");
  const canChangeMonitoring = hasPermission("changeMonitoring");
  const { refreshCover, similarArtists, error, loadingSimilar, loadingReleases, existsInLibrary } =
    details;

  useDocumentTitle(artistDisplayName);

  const {
    artistFeedbackLookup,
    handleArtistTasteFeedback,
    handleCurrentArtistTasteFeedback,
    currentArtistFeedback,
    tasteActionPending,
  } = useArtistFeedback(artist, artistDisplayName);
  const library = useArtistDetailsLibrary({
    ...details,
    showSuccess,
    showError,
    showInfo,
  });

  const files = useMemo(
    () => artistFiles(details.ownedTracks, mbid ?? "", artistDisplayName),
    [details.ownedTracks, mbid, artistDisplayName],
  );
  const preview = usePreviewPlayer(catalogMbid, artistDisplayName, {
    initialTracks: details.topTracks,
    loadingDetails: loadingReleases,
    catalogError: Boolean(error),
    ownedTracks: files,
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

  const ownedReleases = useMemo(() => {
    const ids = new Set(details.ownedAlbums.map(ownedAlbumKey));
    return library.libraryReleaseGroups.filter((release) => ids.has(release.id));
  }, [library.libraryReleaseGroups, details.ownedAlbums]);
  const appearsOn = resolveAppearsOnState(local, details, appearsOnChoice, catalogMbid);
  const summary = resolveArtistSummary(local, ownedReleases.length, files.length);
  if (error && unavailable) return <ArtistUnavailableState error={error} />;
  if (!artist) return null;

  return (
    <div
      className="artist-details-page artist-overview"
      style={buildHeroWashStyle(artistCoverImage, heroWash)}
    >
      {local?.modals}
      <ArtistHeroTint enabled={afterPaint} src={artistCoverImage} onWash={setHeroWash} />
      <ArtistDetailsHero
        artist={artist}
        heroImage={artistCoverImage}
        summary={summary}
        onCoverError={refreshCover}
      >
        {local?.scanProgress}
        <ArtistDetailsActionBar
          local={local}
          library={library}
          mbid={mbid}
          artistName={artistDisplayName}
          showAdd={shouldShowAddArtist(local, details)}
          canChangeMonitoring={canChangeMonitoring}
          canAddArtist={canAddArtist}
          player={preview}
          missingDownloads={buildMissingDownloadsAction(canAddAlbum, library)}
          onEditIds={editIds.handleOpenEditIds}
          onTasteFeedback={handleCurrentArtistTasteFeedback}
          tasteFeedbackUsed={currentArtistFeedback}
          tasteActionPending={tasteActionPending}
        />
      </ArtistDetailsHero>

      {error ? (
        <p className="artist-section" role="alert">
          Couldn’t load the catalog. Your Library is still available.
        </p>
      ) : null}
      <ArtistDetailsPreviewTracks
        mbid={mbid}
        local={local}
        files={files}
        owned={ownedSongs}
        onChange={setOwnedSongs}
        libraryId={libraryId}
        artistName={artistDisplayName}
        loadingPreview={preview.loadingPreview}
        resolvedTracks={preview.resolvedTracks}
        playback={preview.playback}
      />

      <ArtistDetailsReleaseGroups
        artist={artist}
        mbid={mbid}
        local={local}
        loading={loadingReleases}
        artistCoverImage={artistCoverImage}
        library={library}
        ownedReleases={ownedReleases}
        canAddAlbum={canAddAlbum}
        owned={ownedAlbums}
        onChange={setOwnedAlbums}
      />

      <ArtistDetailsAppearsOn
        artist={artist}
        mbid={mbid}
        local={local}
        appearsOnTracks={appearsOn.tracks}
        loadingAppearsOn={appearsOn.loading}
        catalogLoaded={appearsOn.loaded}
        artistCoverImage={artistCoverImage}
        getAlbumStatus={library.getAlbumStatus}
        canAddAlbum={canAddAlbum}
        handleRequestAlbum={library.handleRequestAlbum}
        requestingAlbum={library.requestingAlbum}
        artistName={artistDisplayName}
        viewAllLink={appearsOnViewAllLink(catalogMbid, artist, existsInLibrary)}
        owned={appearsOn.owned}
        onChange={setAppearsOnChoice}
      />

      {catalogMbid && view.showExtras ? (
        <ArtistSecondarySections
          artist={artist}
          mbid={catalogMbid}
          artistDisplayName={artistDisplayName}
          resolvedArtistName={resolvedArtistName}
          loadingSimilar={loadingSimilar}
          showVideos={showVideos}
          afterPaint={afterPaint}
          similarArtists={similarArtists}
          onArtistFeedback={handleArtistTasteFeedback}
          artistFeedbackLookup={artistFeedbackLookup}
        />
      ) : null}

      <PluginContextualSections
        placement="artist"
        target={artistPluginTarget(libraryId, catalogMbid, mbid, artistDisplayName)}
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
