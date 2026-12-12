import { CatalogFavoriteButton } from "../components/CatalogFavoriteButton";
import { useMemo, useState } from "react";
import type { AriaRole, ReactNode } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { Check, ListMusic, Plus } from "../components/icons";
import { parseResponse } from "hono/client";
import { discoveryClient } from "../utils/api/clients/discovery.ts";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { asApiError, resolveAuthenticatedApiAssetUrl } from "../utils/api/core.ts";
import { queryClient, queryKeys } from "../queryClient.ts";
import { browsePlaylistQueryOptions } from "../queryOptions.ts";
import { isBrowseProvider, type BrowseProvider } from "../../../lib/browsePlaylists.ts";
import {
  CollectionHeader,
  CollectionPage,
  CollectionPlayButtons,
} from "../components/CollectionHeader";
import { LibraryItemMenu } from "../components/LibraryItemMenu";
import TooltipButton from "../components/TooltipButton";
import Tooltip from "../components/Tooltip";
import RouteLink from "../components/RouteLink";
import {
  SkeletonCollectionHeader,
  SkeletonCollectionTracks,
  SkeletonStatus,
} from "../components/Skeletons";
import { DotLoader } from "../components/DotLoader";
import {
  PlaylistTracksPanel,
  usePlaylistTrackPlayback,
} from "./playlists/components/playlistTrackComponents.tsx";
import { formatTrackTotal } from "./playlists/playlistPageUtils";
import { getApiErrorMessage } from "../utils/api/errors.ts";
import { playlistPath } from "../navigation/playlistPaths";
import { albumPath } from "../../../lib/albumPath.ts";
import { readRouteSeed } from "../navigation/routeSeed.ts";
import { resolveAlbumPath, resolveArtistPath } from "../navigation/resolveLinks.ts";
import { useTrackSaveActions } from "../hooks/useTrackSaveActions";
import { mapPreviewTracks, type PreviewTrack } from "./deezerPreviewTracks.ts";
import { CuratorLink } from "./DiscoverPlaylistSection";

const SAVE_COPY: Record<
  BrowseProvider,
  { add: string; open: string; added: (name: string) => string; unavailable: string }
> = {
  deezer: {
    add: "Add synced playlist",
    open: "Open synced playlist",
    added: (name) => `Added ${name} to your playlists. It syncs with Deezer daily.`,
    unavailable: "Deezer no longer has this playlist.",
  },
  discovery: {
    add: "Add synced playlist",
    open: "Open synced playlist",
    added: (name) =>
      `Added ${name} to your playlists. It syncs daily, and missing songs will download.`,
    unavailable: "This playlist was replaced by a newer one.",
  },
  mix: {
    add: "Add synced playlist",
    open: "Open synced playlist",
    added: (name) => `Added ${name} to your playlists. It syncs daily.`,
    unavailable: "This mix was replaced by a newer one.",
  },
  community: {
    add: "Add synced playlist",
    open: "Open synced playlist",
    added: (name) =>
      `Added ${name} to your playlists. It syncs daily, and missing songs will download.`,
    unavailable: "This playlist is no longer public.",
  },
};

export default function BrowsePlaylistDetailPage() {
  const { provider, playlistId } = useParams();
  if (!isBrowseProvider(provider) || !playlistId) {
    return <Navigate to="/discover/playlists" replace />;
  }
  return (
    <BrowsePlaylistDetail
      key={`${provider}:${playlistId}`}
      provider={provider}
      playlistId={playlistId}
    />
  );
}

function getPreviewArtistLink(track: PreviewTrack) {
  if (track.artistMbid) {
    return {
      to: `/artist/${encodeURIComponent(track.artistMbid)}`,
      state: { artistName: track.artistName },
    };
  }
  const to = resolveArtistPath({ name: track.artistName });
  return to ? { to } : null;
}

function getPreviewAlbumLink(track: PreviewTrack) {
  if (track.albumMbid) {
    return {
      to: albumPath(track.albumMbid),
      state: {
        ...(track.artistMbid && { artistMbid: track.artistMbid }),
        artistName: track.artistName,
        focusReleaseGroup: { id: track.albumMbid, title: track.albumName || "" },
      },
    };
  }
  const to = resolveAlbumPath({
    artistName: track.artistName,
    albumName: track.albumName,
    deezerAlbumId: track.deezerAlbumId,
    trackName: track.trackName,
  });
  return to ? { to } : null;
}

function BrowsePlaylistStateView({ content, role }: { content: ReactNode; role: AriaRole }) {
  return (
    <div className="library-page native-library-page collection-page">
      <div className="native-library-content">
        <div className="native-library-state" role={role}>
          {content}
        </div>
      </div>
    </div>
  );
}

function BrowsePlaylistErrorView({
  error,
  unavailableCopy,
  onRetry,
}: {
  error: Error | null;
  unavailableCopy: string;
  onRetry: () => void;
}) {
  const notFound = asApiError(error)?.response?.status === 404;
  return (
    <BrowsePlaylistStateView
      role="alert"
      content={
        <>
          <strong>{notFound ? "Playlist not found" : "Playlist unavailable"}</strong>
          <span>
            {notFound
              ? unavailableCopy
              : getApiErrorMessage(error, "This playlist didn't load. Try again.")}
          </span>
          {notFound ? (
            <Link className="native-library-state__action" to="/discover/playlists">
              Back to playlists
            </Link>
          ) : (
            <button type="button" className="native-library-state__action" onClick={onRetry}>
              Try again
            </button>
          )}
        </>
      }
    />
  );
}

function BrowsePlaylistMeta({
  provider,
  curator,
  trackTotal,
}: {
  provider: BrowseProvider;
  curator: string | null | undefined;
  trackTotal: number;
}) {
  const totalText = Number.isFinite(trackTotal) ? formatTrackTotal(trackTotal) : null;
  if (provider === "community" && curator) {
    return (
      <>
        By <CuratorLink curator={curator} />
        {totalText ? ` · ${totalText}` : null}
      </>
    );
  }
  return totalText;
}

function BrowsePlaylistAddAction({
  canAdd,
  libraryPlaylistId,
  addLabel,
  ready,
  adding,
  onAdd,
}: {
  canAdd: boolean;
  libraryPlaylistId: string | null;
  addLabel: string;
  ready: boolean;
  adding: boolean;
  onAdd: () => void;
}) {
  if (!canAdd) return null;
  if (libraryPlaylistId) {
    return (
      <Tooltip content={addLabel}>
        <RouteLink
          to={playlistPath(libraryPlaylistId)}
          state={{ created: true }}
          className="native-library-favorite is-active"
          aria-label={addLabel}
        >
          <Check aria-hidden="true" />
        </RouteLink>
      </Tooltip>
    );
  }
  return (
    <TooltipButton
      className="native-library-favorite"
      onClick={onAdd}
      disabled={!ready || adding}
      label={addLabel}
      aria-label={addLabel}
    >
      {adding ? <DotLoader size="sm" label={null} /> : <Plus aria-hidden="true" />}
    </TooltipButton>
  );
}

function BrowsePlaylistCover({
  artworkUrl,
  showArtwork,
  onError,
}: {
  artworkUrl: string | null;
  showArtwork: boolean;
  onError: () => void;
}) {
  if (!showArtwork) {
    return (
      <div className="discover-playlist-detail__cover-fallback">
        <ListMusic className="artist-icon-xl" aria-hidden="true" />
      </div>
    );
  }
  return <img src={artworkUrl ?? undefined} alt="" loading="eager" onError={onError} />;
}

type LoadedBrowsePlaylist = NonNullable<
  Awaited<ReturnType<NonNullable<ReturnType<typeof browsePlaylistQueryOptions>["queryFn"]>>>
>;

function resolveShownPlaylistMeta(
  shown: LoadedBrowsePlaylist | NonNullable<ReturnType<typeof readRouteSeed>>,
  ready: boolean,
  tracksCount: number,
) {
  const trackTotal = ready
    ? tracksCount
    : Number("trackCount" in shown ? shown.trackCount : undefined);
  const subtitle = ("description" in shown ? shown.description : undefined) || null;
  const curator = "curator" in shown ? shown.curator : null;
  const titleLabel = shown.name || "Playlist";
  return { trackTotal, subtitle, curator, titleLabel };
}

function BrowsePlaylistHeaderActions({
  favorite,
  titleLabel,
  ready,
  playback,
  canAdd,
  libraryPlaylistId,
  addLabel,
  adding,
  onAdd,
}: {
  favorite: ReactNode;
  titleLabel: string;
  ready: boolean;
  playback: ReturnType<typeof usePlaylistTrackPlayback>;
  canAdd: boolean;
  libraryPlaylistId: string | null;
  addLabel: string;
  adding: boolean;
  onAdd: () => void;
}) {
  return (
    <>
      <CollectionPlayButtons
        label={titleLabel}
        disabled={!ready || playback.disabled}
        isPlaying={playback.isListPlaying}
        isShuffleEnabled={playback.isShuffleEnabled}
        onPlay={playback.handlePlayAll}
        onShuffle={playback.handleShufflePlay}
      />
      {favorite}
      <BrowsePlaylistAddAction
        canAdd={canAdd}
        libraryPlaylistId={libraryPlaylistId}
        addLabel={addLabel}
        ready={ready}
        adding={adding}
        onAdd={onAdd}
      />
      {ready ? (
        <LibraryItemMenu label={titleLabel} contextMenu={false} items={playback.queueMenuItems} />
      ) : null}
    </>
  );
}

function BrowsePlaylistLoadedContent({
  provider,
  playlist,
  shown,
  tracks,
  playbackSource,
  playback,
  trackSaveActions,
  canAdd,
  savedPlaylistId,
  copy,
  adding,
  failedArtwork,
  onArtworkError,
  onAdd,
  onOpenLink,
}: {
  provider: BrowseProvider;
  playlist: LoadedBrowsePlaylist | undefined;
  shown: LoadedBrowsePlaylist | NonNullable<ReturnType<typeof readRouteSeed>>;
  tracks: PreviewTrack[];
  playbackSource: { type: string; id: string; label: string; recordHistory: boolean };
  playback: ReturnType<typeof usePlaylistTrackPlayback>;
  trackSaveActions: ReturnType<typeof useTrackSaveActions>;
  canAdd: boolean;
  savedPlaylistId: string | null;
  copy: (typeof SAVE_COPY)[BrowseProvider];
  adding: boolean;
  failedArtwork: boolean;
  onArtworkError: () => void;
  onAdd: () => void;
  onOpenLink: (link: { to: string; state?: unknown } | null) => void;
}) {
  const ready = Boolean(playlist);
  const libraryPlaylistId = playlist?.libraryPlaylistId ?? savedPlaylistId;
  const addLabel = libraryPlaylistId ? copy.open : copy.add;
  const artworkUrl = resolveAuthenticatedApiAssetUrl(shown.artworkUrl) || null;
  const showArtwork = Boolean(artworkUrl) && !failedArtwork;
  const { trackTotal, subtitle, curator, titleLabel } = resolveShownPlaylistMeta(
    shown,
    ready,
    tracks.length,
  );

  return (
    <CollectionPage tintSrc={showArtwork ? artworkUrl : null}>
      <CollectionHeader
        cover={
          <BrowsePlaylistCover
            artworkUrl={artworkUrl}
            showArtwork={showArtwork}
            onError={onArtworkError}
          />
        }
        title={shown.name}
        subtitle={subtitle}
        meta={<BrowsePlaylistMeta provider={provider} curator={curator} trackTotal={trackTotal} />}
        actions={
          <BrowsePlaylistHeaderActions
            favorite={
              ready && (
                <CatalogFavoriteButton
                  item={{
                    kind: "playlist",
                    provider,
                    id: playbackSource.id,
                    name: titleLabel,
                    artworkUrl: shown.artworkUrl,
                  }}
                />
              )
            }
            titleLabel={titleLabel}
            ready={ready}
            playback={playback}
            canAdd={canAdd}
            libraryPlaylistId={libraryPlaylistId}
            addLabel={addLabel}
            adding={adding}
            onAdd={onAdd}
          />
        }
      />
      {playlist ? (
        <PlaylistTracksPanel
          label={`${playlist.name} tracks`}
          tracks={tracks}
          loading={false}
          playbackSource={playbackSource}
          emptyMessage="This playlist has no tracks."
          showReasons={playlist.tracks.some((track) => "reason" in track && !!track.reason)}
          onNavigateArtist={(track: PreviewTrack) => onOpenLink(getPreviewArtistLink(track))}
          onNavigateAlbum={(track: PreviewTrack) => onOpenLink(getPreviewAlbumLink(track))}
          getArtistLink={getPreviewArtistLink}
          getAlbumLink={getPreviewAlbumLink}
          {...trackSaveActions}
        />
      ) : (
        <SkeletonStatus label="Loading tracks">
          <SkeletonCollectionTracks count={Math.min(trackTotal || 10, 12)} />
        </SkeletonStatus>
      )}
    </CollectionPage>
  );
}

function useBrowsePlaylistAdd({
  provider,
  playlistId,
  queryKey,
  copy,
}: {
  provider: BrowseProvider;
  playlistId: string;
  queryKey: ReturnType<typeof browsePlaylistQueryOptions>["queryKey"];
  copy: (typeof SAVE_COPY)[BrowseProvider];
}) {
  const { showSuccess, showError } = useToast();
  const [adding, setAdding] = useState(false);
  const [savedPlaylistId, setSavedPlaylistId] = useState<string | null>(null);

  const handleAdd = async () => {
    setAdding(true);
    try {
      const result = await parseResponse(
        discoveryClient.playlists[":provider"][":playlistId"].library.$post({
          param: { provider, playlistId: encodeURIComponent(playlistId) },
        }),
      );
      setSavedPlaylistId(result.playlistId);
      void queryClient.invalidateQueries({ queryKey });
      void queryClient.invalidateQueries({ queryKey: queryKeys.trendingPrefix });
      showSuccess(
        result.alreadyAdded
          ? `${result.name} is already in your playlists`
          : copy.added(result.name),
      );
    } catch (err) {
      showError(
        getApiErrorMessage(err, "Couldn't add this playlist. Nothing was added. Try again."),
      );
    } finally {
      setAdding(false);
    }
  };

  return { adding, savedPlaylistId, handleAdd };
}

function resolveShownPlaylist(
  playlist: LoadedBrowsePlaylist | undefined,
  isPending: boolean,
  routeState: unknown,
) {
  if (playlist) return playlist;
  const seed = readRouteSeed(routeState);
  return isPending && seed?.name ? seed : null;
}

function BrowsePlaylistDetail({
  provider,
  playlistId,
}: {
  provider: BrowseProvider;
  playlistId: string;
}) {
  const copy = SAVE_COPY[provider];
  const { user, hasPermission } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [failedArtwork, setFailedArtwork] = useState(false);
  const playlistQueryOptions = browsePlaylistQueryOptions(user?.id, provider, playlistId);

  const { data: playlist, error, isPending, refetch } = useQuery(playlistQueryOptions);
  const shown = resolveShownPlaylist(playlist, isPending, location.state);
  useDocumentTitle(shown?.name || "Playlist");

  const tracks = useMemo(
    () => mapPreviewTracks(playlist?.tracks, playlistId),
    [playlist?.tracks, playlistId],
  );
  const playbackSource = useMemo(
    () => ({
      type: `${provider}-playlist`,
      id: playlistId,
      label: playlist?.name || "Playlist",
      recordHistory: true,
    }),
    [playlist?.name, playlistId, provider],
  );
  const playback = usePlaylistTrackPlayback({ tracks, playbackSource });
  const trackSaveActions = useTrackSaveActions();
  const { adding, savedPlaylistId, handleAdd } = useBrowsePlaylistAdd({
    provider,
    playlistId,
    queryKey: playlistQueryOptions.queryKey,
    copy,
  });

  const openLink = (link: { to: string; state?: unknown } | null) => {
    if (link) navigate(link.to, link.state ? { state: link.state } : undefined);
  };

  if (isPending && !shown) {
    return (
      <CollectionPage>
        <SkeletonStatus label="Loading playlist" className="native-library-detail">
          <SkeletonCollectionHeader description icons={2} />
          <SkeletonCollectionTracks />
        </SkeletonStatus>
      </CollectionPage>
    );
  }

  if (!shown) {
    return (
      <BrowsePlaylistErrorView
        error={error}
        unavailableCopy={copy.unavailable}
        onRetry={() => void refetch()}
      />
    );
  }

  return (
    <BrowsePlaylistLoadedContent
      provider={provider}
      playlist={playlist}
      shown={shown}
      tracks={tracks}
      playbackSource={playbackSource}
      playback={playback}
      trackSaveActions={trackSaveActions}
      canAdd={hasPermission("accessPlaylists")}
      savedPlaylistId={savedPlaylistId}
      copy={copy}
      adding={adding}
      failedArtwork={failedArtwork}
      onArtworkError={() => setFailedArtwork(true)}
      onAdd={() => void handleAdd()}
      onOpenLink={openLink}
    />
  );
}
