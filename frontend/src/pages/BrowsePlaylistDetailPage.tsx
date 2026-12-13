import { RelatedPlaylists } from "./ExploreSections";
import { PlaylistSyncAction, type LoadedBrowsePlaylist } from "./PlaylistSync";
import { CatalogFavoriteButton } from "../components/CatalogFavoriteButton";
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
} from "../../../lib/browsePlaylists.ts";
import {
  CollectionHeader,
  CollectionPage,
  CollectionPlayButtons,
} from "../components/CollectionHeader";
import { LibraryItemMenu } from "../components/LibraryItemMenu";
import {
  SkeletonCollectionHeader,
  SkeletonCollectionTracks,
  SkeletonStatus,
} from "../components/Skeletons";
import {
  PlaylistTracksPanel,
  usePlaylistTrackPlayback,
} from "./playlists/components/playlistTrackComponents.tsx";
import { formatTrackTotal } from "./playlists/playlistPageUtils";
import { PlaylistTrackCount } from "./playlists/components/PlaylistTrackCount";
import { getApiErrorMessage } from "../utils/api/errors.ts";
import { albumPath } from "../../../lib/albumPath.ts";
import { readRouteSeed } from "../navigation/routeSeed.ts";
import { resolveAlbumPath, resolveArtistPath } from "../navigation/resolveLinks.ts";
import { useTrackSaveActions } from "../hooks/useTrackSaveActions";
import { mapPreviewTracks, type PreviewTrack } from "./deezerPreviewTracks.ts";
import { CuratorLink } from "./DiscoverPlaylistSection";

const unavailable = {
  deezer: "Deezer no longer has this playlist.",
  discovery: "This playlist was replaced by a newer one.",
  mix: "This mix was replaced by a newer one.",
  community: "This playlist is no longer public.",
} satisfies Record<BrowseProvider, string>;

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
  counts,
}: {
  provider: BrowseProvider;
  curator: string | null | undefined;
  trackTotal: number;
  counts?: ReturnType<typeof usePlaylistTrackPlayback>["counts"];
}) {
  const source =
    provider === "community" && curator ? (
      <CuratorLink curator={curator} />
    ) : (
      playlistSourceLabel[provider]
    );
  if (counts?.full && counts.previews)
    return (
      <>
        {source} · {formatTrackTotal(trackTotal)}
        <br />
        {counts.full} in Library · {counts.previews}{" "}
        {counts.previews === 1 ? "preview" : "previews"}
        {counts.unavailable > 0 && ` · ${counts.unavailable} unavailable`}
      </>
    );

  const totalText = counts ? (
    <PlaylistTrackCount counts={counts} />
  ) : (
    Number.isFinite(trackTotal) && formatTrackTotal(trackTotal)
  );
  if (provider === "mix") return totalText;
  return (
    <>
      {source}
      {totalText ? <> · {totalText}</> : null}
    </>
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
        meta={
          <BrowsePlaylistMeta
            provider={provider}
            curator={curator}
            trackTotal={trackTotal}
            counts={ready ? playback.counts : undefined}
          />
        }
        actions={
          <>
            <CollectionPlayButtons
              label={titleLabel}
              previewOnly={playback.previewOnly}
              preview={playback.preview}
              disabled={!ready || playback.disabled}
              isPlaying={playback.isListPlaying}
              isShuffleEnabled={playback.isShuffleEnabled}
              onPlay={playback.handlePlayAll}
              onShuffle={playback.handleShufflePlay}
            />
            {playlist ? (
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
                <LibraryItemMenu
                  label={titleLabel}
                  contextMenu={false}
                  items={playback.queueMenuItems}
                />
              </>
            ) : null}
          </>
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
