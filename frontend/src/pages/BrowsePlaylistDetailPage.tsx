import { useShareMenuItem } from "../hooks/useShareAction.ts";
import { GUEST } from "../utils/server.ts";
import { ListenBrainzCredit, ListenBrainzDetails } from "./ListenBrainzCredit";
import { RelatedPlaylists } from "./ExploreSections";
import { PlaylistSyncAction, type LoadedBrowsePlaylist } from "./PlaylistSync";
import { playlistPlaybackSource } from "../utils/audioQueue";
import { CatalogFavoriteButton } from "../components/CatalogFavoriteButton";
import ArtworkImage from "../components/ArtworkImage.tsx";
import { useMemo, useState } from "react";
import type { AriaRole, ReactNode } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { ListMusic } from "../components/icons";
import { useAuth } from "../contexts/AuthContext";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { asApiError, resolveAuthenticatedApiAssetUrl } from "../utils/api/core.ts";
import { browsePlaylistQueryOptions } from "../queryOptions.ts";
import {
  playlistSourceLabel,
  isBrowseProvider,
  type BrowseProvider,
  type PlaylistUpdateCadence,
} from "../../../lib/browsePlaylists.ts";
import RelativeTime from "../components/RelativeTime";
import { CollectionPage } from "../components/CollectionHeader";
import { PlaylistHeader } from "./playlists/components/PlaylistHeader";
import { useSyncedPlaylists } from "./usePlaylistShelf";
import { playlistPath } from "../navigation/playlistPaths";
import {
  SkeletonCollectionHeader,
  SkeletonCollectionTracks,
  SkeletonStatus,
} from "../components/Skeletons";
import {
  PlaylistTracksPanel,
  usePlaylistTrackPlayback,
} from "./playlists/components/playlistTrackComponents.tsx";
import { getApiErrorMessage } from "../utils/api/errors.ts";
import { readRouteSeed } from "../navigation/routeSeed.ts";
import { useTrackSaveActions } from "../hooks/useTrackSaveActions";
import {
  getPreviewAlbumLink,
  getPreviewArtistLink,
  mapPreviewTracks,
  type PreviewTrack,
} from "./deezerPreviewTracks.ts";
import { CuratorLink } from "./DiscoverPlaylistSection";

const unavailable = {
  listenbrainz: "This ListenBrainz mix isn’t available for your current profile.",
  deezer: "Deezer no longer has this playlist.",
  discovery: "This playlist was replaced by a newer one.",
  mix: "This mix was replaced by a newer one.",
  community: "This playlist is no longer public.",
} satisfies Record<BrowseProvider, string>;

export default function BrowsePlaylistDetailPage() {
  const { provider, playlistId } = useParams();
  const { search, hash } = useLocation();
  const { findSynced, loading } = useSyncedPlaylists();
  if (
    !isBrowseProvider(provider) ||
    !playlistId ||
    (GUEST && provider !== "discovery" && provider !== "community")
  ) {
    return <Navigate to="/discover/playlists" replace />;
  }
  if (loading) return <PlaylistSkeleton />;
  const synced = findSynced({ provider, id: playlistId });
  if (synced) {
    return <Navigate to={{ pathname: playlistPath(synced.playlist.id), search, hash }} replace />;
  }
  return (
    <BrowsePlaylistDetail
      key={`${provider}:${playlistId}`}
      provider={provider}
      playlistId={playlistId}
    />
  );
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

function PlaylistSkeleton() {
  return (
    <CollectionPage className="playlist-page">
      <SkeletonStatus label="Loading playlist" className="native-library-detail">
        <SkeletonCollectionHeader description icons={2} />
        <SkeletonCollectionTracks />
      </SkeletonStatus>
    </CollectionPage>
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
  return (
    <ArtworkImage
      src={artworkUrl ?? ""}
      thumbnail={false}
      alt=""
      loading="eager"
      onError={onError}
    />
  );
}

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

const cadenceLabel = {
  daily: "Updates daily",
  weekly: "Updates weekly",
  monthly: "Updates monthly",
} satisfies Record<PlaylistUpdateCadence, string>;

function playlistScheduleDetails(
  playlist: Pick<LoadedBrowsePlaylist, "updatedAt" | "updateCadence"> | undefined,
): ReactNode[] {
  if (!playlist) return [];
  return [
    playlist.updatedAt ? (
      <span key="updated" className="native-library-detail__meta-item">
        Updated <RelativeTime value={playlist.updatedAt} unit="day" />
      </span>
    ) : null,
    playlist.updateCadence ? (
      <span key="cadence" className="native-library-detail__meta-item">
        {cadenceLabel[playlist.updateCadence]}
      </span>
    ) : null,
  ];
}

function usePlaylistCredit(
  playlist: LoadedBrowsePlaylist | undefined,
  provider: BrowseProvider,
  curator: string | null,
) {
  const [open, setOpen] = useState(false);
  if (playlist && "listenBrainzSeed" in playlist && playlist.listenBrainzSeed) {
    return {
      source: <ListenBrainzCredit open={open} toggle={() => setOpen(!open)} />,
      details: open && (
        <ListenBrainzDetails artist={playlist.listenBrainzSeed} close={() => setOpen(false)} />
      ),
    };
  }
  return {
    source:
      provider === "community" && curator ? (
        <CuratorLink curator={curator} />
      ) : (
        playlistSourceLabel[provider]
      ),
  };
}

function BrowsePlaylistLoadedContent({
  provider,
  playlist,
  shown,
  tracks,
  playbackSource,
  playback,
  trackSaveActions,
  failedArtwork,
  onArtworkError,
  onOpenLink,
}: {
  provider: BrowseProvider;
  playlist: LoadedBrowsePlaylist | undefined;
  shown: LoadedBrowsePlaylist | NonNullable<ReturnType<typeof readRouteSeed>>;
  tracks: PreviewTrack[];
  playbackSource: { type: string; id: string; label: string; recordHistory: boolean };
  playback: ReturnType<typeof usePlaylistTrackPlayback>;
  trackSaveActions: ReturnType<typeof useTrackSaveActions>;
  failedArtwork: boolean;
  onArtworkError: () => void;
  onOpenLink: (link: { to: string; state?: unknown } | null) => void;
}) {
  const ready = Boolean(playlist);
  const artworkUrl = resolveAuthenticatedApiAssetUrl(shown.artworkUrl) || null;
  const showArtwork = Boolean(artworkUrl) && !failedArtwork;
  const { trackTotal, subtitle, curator, titleLabel } = resolveShownPlaylistMeta(
    shown,
    ready,
    tracks.length,
  );

  const share = useShareMenuItem();
  const credit = usePlaylistCredit(playlist, provider, curator);
  return (
    <CollectionPage className="playlist-page" tintSrc={showArtwork ? artworkUrl : null}>
      <PlaylistHeader
        cover={
          <BrowsePlaylistCover
            artworkUrl={artworkUrl}
            showArtwork={showArtwork}
            onError={onArtworkError}
          />
        }
        title={titleLabel}
        description={subtitle}
        source={credit.source}
        trackTotal={trackTotal}
        details={playlistScheduleDetails(playlist)}
        playback={playback}
        items={
          GUEST
            ? [share({ kind: "playlist", provider, playlistId: playbackSource.id }, titleLabel)]
            : []
        }
      >
        {playlist && (
          <>
            <CatalogFavoriteButton
              item={{
                kind: "playlist",
                provider,
                id: playbackSource.id,
                name: titleLabel,
                artworkUrl: shown.artworkUrl,
                trackCount: trackTotal,
                curator,
              }}
            />
            <PlaylistSyncAction
              provider={provider}
              playlistId={playbackSource.id}
              playlist={playlist}
            />
          </>
        )}
      </PlaylistHeader>
      {credit.details}
      {playlist ? (
        <PlaylistTracksPanel
          label={`${playlist.name} tracks`}
          playlistCounts={playback.counts}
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
      {playlist && provider === "discovery" && <RelatedPlaylists id={playlist.id} />}
    </CollectionPage>
  );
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
  const { user } = useAuth();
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
    () => playlistPlaybackSource({ provider, id: playlistId, name: playlist?.name || "Playlist" }),
    [playlist?.name, playlistId, provider],
  );
  const playback = usePlaylistTrackPlayback({ tracks, playbackSource });
  const trackSaveActions = useTrackSaveActions();
  const openLink = (link: { to: string; state?: unknown } | null) => {
    if (link) navigate(link.to, link.state ? { state: link.state } : undefined);
  };

  if (isPending && !shown) return <PlaylistSkeleton />;

  if (!shown) {
    return (
      <BrowsePlaylistErrorView
        error={error}
        unavailableCopy={unavailable[provider]}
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
      failedArtwork={failedArtwork}
      onArtworkError={() => setFailedArtwork(true)}
      onOpenLink={openLink}
    />
  );
}
