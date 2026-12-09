import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { useNavigate } from "react-router";
import ArtworkImage from "../../components/ArtworkImage";
import { DotLoader } from "../../components/DotLoader";
import {
  AlertCircle,
  Download,
  ListEnd,
  ListStart,
  Music,
  Pause,
  Play,
  RefreshCw,
  User,
} from "../../components/icons";
import {
  groupMenuItems,
  LibraryItemMenu,
  type LibraryMenuItem,
} from "../../components/LibraryItemMenu";
import PreviewChip from "../../components/PreviewChip";
import RouteLink from "../../components/RouteLink";
import { SkeletonStatus } from "../../components/Skeletons";
import Tooltip from "../../components/Tooltip";
import { useAudioQueue } from "../../contexts/audioQueueContext";
import { useAuth } from "../../contexts/AuthContext";
import { useToast } from "../../contexts/ToastContext";
import { resolveAlbumPath, resolveArtistPath } from "../../navigation/resolveLinks.ts";
import { albumPath } from "../../../../lib/albumPath.ts";
import { staticPlaylistsClient } from "../../utils/api/clients/staticPlaylists.ts";
import { downloadTrackToLibrary } from "../../utils/api/endpoints/library.ts";
import { getApiErrorMessage } from "../../utils/api/errors.ts";
import { normalizePlaylistQueueTrack } from "../../utils/audioQueue";
import type { StaticPlaylist } from "../../utils/playlistStats.ts";
import { mapPreviewTracks, type PreviewTrack } from "../deezerPreviewTracks.ts";
import type { PlaylistTrackRow } from "./playlistPageUtils.ts";

const VISIBLE_COUNT = 10;
const POOL_LIMIT = 30;
const STALE_TIME_MS = 10 * 60 * 1000;

const sharedPlaylist = staticPlaylistsClient["static-playlists"][":playlistId"];

const trackKeyOf = (track: Pick<PreviewTrack, "artistName" | "trackName">) =>
  `${track.artistName.trim().toLowerCase()}\u0001${track.trackName.trim().toLowerCase()}`;

function getArtistLink(track: PreviewTrack) {
  if (track.artistMbid) {
    return {
      to: `/artist/${encodeURIComponent(track.artistMbid)}`,
      state: { artistName: track.artistName },
    };
  }
  const to = resolveArtistPath({ name: track.artistName });
  return to ? { to } : null;
}

function getAlbumLink(track: PreviewTrack) {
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

function RecommendedCover({
  track,
  active,
  playing,
  onPlay,
}: {
  track: PreviewTrack;
  active: boolean;
  playing: boolean;
  onPlay: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const canPlay = Boolean(track.streamUrl);
  const playLabel = active && playing ? `Pause ${track.trackName}` : `Play ${track.trackName}`;

  return (
    <div className={`playlist-recommended__cover${active ? " is-active" : ""}`}>
      {track.artworkUrl && !failed ? (
        <ArtworkImage
          src={track.artworkUrl}
          alt=""
          sizes="40px"
          className="playlist-recommended__cover-img"
          onError={() => setFailed(true)}
        />
      ) : (
        <div className="playlist-recommended__cover-fallback" aria-hidden="true">
          <Music className="artist-icon-sm" />
        </div>
      )}
      {canPlay ? (
        <button
          type="button"
          className="playlist-recommended__play"
          aria-label={playLabel}
          onClick={onPlay}
        >
          {active && playing ? (
            <Pause className="artist-icon-sm" aria-hidden="true" />
          ) : (
            <Play className="artist-icon-sm" aria-hidden="true" />
          )}
        </button>
      ) : null}
    </div>
  );
}

function RecommendedAlbumCell({
  albumName,
  albumLink,
}: {
  albumName: string | null;
  albumLink: ReturnType<typeof getAlbumLink>;
}) {
  if (!albumName) return <div className="playlist-recommended__album" />;
  return (
    <div className="playlist-recommended__album">
      {albumLink ? (
        <RouteLink to={albumLink.to} state={albumLink.state} className="playlist-recommended__link">
          {albumName}
        </RouteLink>
      ) : (
        albumName
      )}
    </div>
  );
}

function RecommendedBody({
  loading,
  error,
  visibleTracks,
  currentTrackId,
  isPlaying,
  addingKey,
  canDownload,
  onRetry,
  onPlay,
  onQueueNext,
  onAddToQueue,
  onAdd,
  onDownload,
}: {
  loading: boolean;
  error: boolean;
  visibleTracks: PreviewTrack[];
  currentTrackId: string | number | null | undefined;
  isPlaying: boolean;
  addingKey: string | null;
  canDownload: boolean;
  onRetry: () => void;
  onPlay: (track: PreviewTrack) => void;
  onQueueNext: (track: PreviewTrack) => void;
  onAddToQueue: (track: PreviewTrack) => void;
  onAdd: (track: PreviewTrack) => void;
  onDownload: (track: PreviewTrack) => void;
}) {
  if (loading) return <RecommendedSkeleton />;
  if (error) {
    return (
      <div className="playlist-recommended__error" role="alert">
        <AlertCircle className="artist-icon-sm" aria-hidden="true" />
        <span>Couldn&apos;t load recommendations.</span>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onRetry}>
          Try again
        </button>
      </div>
    );
  }
  return (
    <div className="playlist-recommended__list">
      {visibleTracks.map((track) => {
        const key = trackKeyOf(track);
        const active = currentTrackId === track.id;
        return (
          <RecommendedRow
            key={track.id}
            track={track}
            active={active}
            playing={active && isPlaying}
            adding={addingKey === key}
            canDownload={canDownload}
            onPlay={() => onPlay(track)}
            onQueueNext={() => onQueueNext(track)}
            onAddToQueue={() => onAddToQueue(track)}
            onAdd={() => onAdd(track)}
            onDownload={() => onDownload(track)}
          />
        );
      })}
    </div>
  );
}

function RecommendedRow({
  track,
  active,
  playing,
  adding,
  canDownload,
  onPlay,
  onQueueNext,
  onAddToQueue,
  onAdd,
  onDownload,
}: {
  track: PreviewTrack;
  active: boolean;
  playing: boolean;
  adding: boolean;
  canDownload: boolean;
  onPlay: () => void;
  onQueueNext: () => void;
  onAddToQueue: () => void;
  onAdd: () => void;
  onDownload: () => void;
}) {
  const navigate = useNavigate();
  const artistLink = getArtistLink(track);
  const albumLink = getAlbumLink(track);

  const menuItems = useMemo(
    (): LibraryMenuItem[] =>
      groupMenuItems(
        track.streamUrl
          ? [
              {
                id: "play-next",
                label: "Play next",
                icon: ListStart,
                onSelect: onQueueNext,
              },
              {
                id: "add-to-queue",
                label: "Add to queue",
                icon: ListEnd,
                onSelect: onAddToQueue,
              },
            ]
          : [],
        [
          !track.libraryOwned && canDownload
            ? {
                id: "download",
                label: "Add to library",
                icon: Download,
                onSelect: onDownload,
              }
            : null,
          artistLink
            ? {
                id: "artist",
                label: "Go to artist",
                icon: User,
                onSelect: () =>
                  navigate(
                    artistLink.to,
                    artistLink.state ? { state: artistLink.state } : undefined,
                  ),
              }
            : null,
          albumLink
            ? {
                id: "album",
                label: "Go to album",
                icon: Music,
                onSelect: () =>
                  navigate(albumLink.to, albumLink.state ? { state: albumLink.state } : undefined),
              }
            : null,
        ],
      ),
    [
      albumLink,
      artistLink,
      canDownload,
      navigate,
      onAddToQueue,
      onDownload,
      onQueueNext,
      track.libraryOwned,
      track.streamUrl,
    ],
  );

  return (
    <div
      className={`playlist-recommended__row${active ? " is-active" : ""}`}
      data-library-menu-target
    >
      <RecommendedCover track={track} active={active} playing={playing} onPlay={onPlay} />
      <div className="playlist-recommended__main">
        <div className="playlist-recommended__title">{track.trackName}</div>
        <div className="playlist-recommended__subline">
          {track.libraryOwned ? (
            <Tooltip content="In your Library">
              <span className="playlist-recommended__library-dot" aria-label="In your Library" />
            </Tooltip>
          ) : (
            <PreviewChip />
          )}
          {artistLink ? (
            <RouteLink
              to={artistLink.to}
              state={artistLink.state}
              className="playlist-recommended__link"
            >
              {track.artistName}
            </RouteLink>
          ) : (
            <span className="playlist-recommended__artist">{track.artistName}</span>
          )}
        </div>
      </div>
      <RecommendedAlbumCell albumName={track.albumName} albumLink={albumLink} />
      <div className="playlist-recommended__actions">
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={adding}
          onClick={onAdd}
        >
          {adding ? <DotLoader size="sm" label={null} /> : "Add"}
        </button>
        {menuItems.length > 0 ? (
          <LibraryItemMenu label={track.trackName} items={menuItems} />
        ) : null}
      </div>
    </div>
  );
}

function RecommendedSkeleton() {
  return (
    <SkeletonStatus label="Loading recommendations" className="playlist-recommended__skeletons">
      {Array.from({ length: VISIBLE_COUNT }, (_, index) => (
        <div key={index} className="playlist-recommended__skeleton-row">
          <div className="skeleton playlist-recommended__skeleton-cover" />
          <div className="playlist-recommended__skeleton-text">
            <div className="skeleton playlist-recommended__skeleton-title" />
            <div className="skeleton playlist-recommended__skeleton-artist" />
          </div>
          <div className="skeleton playlist-recommended__skeleton-album" />
          <div className="skeleton playlist-recommended__skeleton-btn" />
        </div>
      ))}
    </SkeletonStatus>
  );
}

function sliceVisibleTracks(tracks: PreviewTrack[], offset: number) {
  if (tracks.length <= VISIBLE_COUNT) return tracks;
  const safeOffset = offset % tracks.length;
  const slice = tracks.slice(safeOffset, safeOffset + VISIBLE_COUNT);
  if (slice.length === VISIBLE_COUNT) return slice;
  return [...slice, ...tracks.slice(0, VISIBLE_COUNT - slice.length)];
}

function resolveSubtitle(source: string | undefined, existingCount: number) {
  if (source === "discover" || (!source && existingCount === 0)) {
    return "Based on your Discover recommendations";
  }
  return "Based on what's in this playlist";
}

function useSectionInView() {
  const ref = useRef<HTMLElement>(null);
  const [inView, setInView] = useState(() => typeof IntersectionObserver === "undefined");

  useEffect(() => {
    const node = ref.current;
    if (!node || inView || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setInView(true);
          observer.disconnect();
        }
      },
      { rootMargin: "240px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [inView]);

  return { ref, inView };
}

export function PlaylistRecommendedSection({
  playlist,
  existingTracks,
  onTrackAdded,
}: {
  playlist: StaticPlaylist;
  existingTracks: PlaylistTrackRow[];
  onTrackAdded: () => Promise<unknown>;
}) {
  const { ref: containerRef, inView } = useSectionInView();
  const [refreshCount, setRefreshCount] = useState(0);
  const [windowOffset, setWindowOffset] = useState(0);
  const [addedKeys, setAddedKeys] = useState<Set<string>>(() => new Set());
  const [addingKey, setAddingKey] = useState<string | null>(null);
  const { hasPermission } = useAuth();
  const { showSuccess, showError } = useToast();
  const { currentTrack, isPlaying, playTrack, togglePlayPause, queueNext, addToQueue } =
    useAudioQueue();

  const query = useQuery({
    queryKey: ["playlist-recommendations", playlist.id, refreshCount],
    enabled: inView,
    staleTime: STALE_TIME_MS,
    queryFn: async () =>
      parseResponse(
        sharedPlaylist.recommendations.$get({
          param: { playlistId: encodeURIComponent(playlist.id) },
          query: {
            limit: String(POOL_LIMIT),
            ...(refreshCount > 0 && { refresh: "1" }),
          },
        }),
      ),
  });

  const existingKeys = useMemo(() => {
    const keys = new Set<string>(addedKeys);
    for (const track of existingTracks) {
      keys.add(trackKeyOf(track));
    }
    return keys;
  }, [addedKeys, existingTracks]);

  const availableTracks = useMemo(() => {
    const mapped = mapPreviewTracks(query.data?.tracks, `rec-${playlist.id}-${refreshCount}`);
    return mapped.filter((track) => !existingKeys.has(trackKeyOf(track)));
  }, [existingKeys, playlist.id, query.data?.tracks, refreshCount]);

  const visibleTracks = useMemo(
    () => sliceVisibleTracks(availableTracks, windowOffset),
    [availableTracks, windowOffset],
  );

  const playbackSource = useMemo(
    () => ({
      type: "playlist-recommendations",
      id: playlist.id,
      label: `${playlist.name} · Recommended`,
    }),
    [playlist.id, playlist.name],
  );

  const toQueueInput = useCallback(
    (track: PreviewTrack) =>
      normalizePlaylistQueueTrack(track, {
        recordHistory: playlist.recordHistory !== false && track.libraryOwned,
      }),
    [playlist.recordHistory],
  );

  const handlePlay = useCallback(
    (track: PreviewTrack) => {
      if (!track.streamUrl) return;
      if (currentTrack?.id === track.id) {
        togglePlayPause();
        return;
      }
      const playableQueue = visibleTracks
        .filter((entry) => Boolean(entry.streamUrl))
        .map(toQueueInput);
      playTrack(toQueueInput(track), { queue: playableQueue, source: playbackSource });
    },
    [currentTrack?.id, playTrack, playbackSource, toQueueInput, togglePlayPause, visibleTracks],
  );

  const handleRefresh = useCallback(() => {
    if (windowOffset + VISIBLE_COUNT < availableTracks.length) {
      setWindowOffset((current) => current + VISIBLE_COUNT);
      return;
    }
    setWindowOffset(0);
    setRefreshCount((current) => current + 1);
  }, [availableTracks.length, windowOffset]);

  const handleAdd = useCallback(
    async (track: PreviewTrack) => {
      const key = trackKeyOf(track);
      setAddingKey(key);
      try {
        await parseResponse(
          sharedPlaylist.tracks.$post({
            param: { playlistId: encodeURIComponent(playlist.id) },
            json: {
              tracks: [
                {
                  artistName: track.artistName,
                  trackName: track.trackName,
                  albumName: track.albumName,
                  artistMbid: track.artistMbid,
                  albumMbid: track.albumMbid,
                  trackMbid: track.trackMbid,
                  durationMs: track.durationMs,
                  libraryTrackId: track.libraryTrackId,
                  libraryAlbumId: track.libraryAlbumId,
                },
              ],
            },
          }),
        );
        setAddedKeys((current) => {
          const next = new Set(current);
          next.add(key);
          return next;
        });
        showSuccess(`Added ${track.trackName} to ${playlist.name}`);
        await onTrackAdded();
      } catch (error) {
        showError(getApiErrorMessage(error, `Failed to add ${track.trackName}`));
      } finally {
        setAddingKey((current) => (current === key ? null : current));
      }
    },
    [onTrackAdded, playlist.id, playlist.name, showError, showSuccess],
  );

  const handleDownload = useCallback(
    async (track: PreviewTrack) => {
      try {
        const result = await downloadTrackToLibrary({
          artistName: track.artistName,
          trackName: track.trackName,
          albumName: track.albumName,
          artistMbid: track.artistMbid,
          albumMbid: track.albumMbid,
          trackMbid: track.trackMbid,
          durationMs: track.durationMs,
        });
        if (result.alreadyOwned) showSuccess(`${track.trackName} is already in your Library`);
        else if (result.queued) showSuccess(`Queued ${track.trackName} for your Library`);
        else showSuccess(`Added ${track.trackName} to your Library`);
      } catch (error) {
        showError(getApiErrorMessage(error, `Failed to download ${track.trackName}`));
      }
    },
    [showError, showSuccess],
  );

  const subtitle = resolveSubtitle(query.data?.source, existingTracks.length);

  const showEmpty = inView && !query.isPending && !query.isError && visibleTracks.length === 0;
  if (showEmpty) return null;

  const canDownload = hasPermission("downloadMusic");

  return (
    <section
      ref={containerRef}
      className="playlist-recommended"
      aria-labelledby="playlist-recommended-heading"
    >
      <div className="playlist-recommended__header">
        <div>
          <h2 id="playlist-recommended-heading" className="playlist-recommended__heading">
            Recommended
          </h2>
          <p className="playlist-recommended__subtitle">{subtitle}</p>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={query.isFetching}
          onClick={handleRefresh}
        >
          <RefreshCw className="artist-icon-sm" aria-hidden="true" />
          <span>Refresh</span>
        </button>
      </div>

      <RecommendedBody
        loading={!inView || query.isPending}
        error={query.isError}
        visibleTracks={visibleTracks}
        currentTrackId={currentTrack?.id}
        isPlaying={isPlaying}
        addingKey={addingKey}
        canDownload={canDownload}
        onRetry={() => void query.refetch()}
        onPlay={handlePlay}
        onQueueNext={(track) => {
          queueNext(toQueueInput(track), { source: playbackSource });
          showSuccess(`Playing ${track.trackName} next`);
        }}
        onAddToQueue={(track) => {
          addToQueue(toQueueInput(track), { source: playbackSource });
          showSuccess(`Added ${track.trackName} to queue`);
        }}
        onAdd={(track) => void handleAdd(track)}
        onDownload={(track) => void handleDownload(track)}
      />
    </section>
  );
}
