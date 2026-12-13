import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { DotLoader } from "../../components/DotLoader";
import { AlertCircle, RefreshCw } from "../../components/icons";
import RouteLink from "../../components/RouteLink";
import { SkeletonStatus, SkeletonTrackList } from "../../components/Skeletons";
import { TrackList } from "../../components/TrackList";
import { songLinks, useSongMenu, useSongSelectionMenu } from "../../components/TrackActions";
import { formatDuration } from "../library/libraryShared";
import { useAudioQueue } from "../../contexts/audioQueueContext";
import { useToast } from "../../contexts/ToastContext";
import { staticPlaylistsClient } from "../../utils/api/clients/staticPlaylists.ts";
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

function recommendedTrackText(track: PreviewTrack) {
  const { albumLink, artistLink } = songLinks(track);
  const subtitle =
    albumLink && artistLink ? (
      <RouteLink {...artistLink}>{track.artistName}</RouteLink>
    ) : (
      track.artistName
    );
  return { titleLink: albumLink, subtitle };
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
  const songMenu = useSongMenu([playlist.id]);
  const selectSongs = useSongSelectionMenu([playlist.id]);
  const { showSuccess, showError } = useToast();
  const { currentTrack, isPlaying, playTrack, togglePlayPause } = useAudioQueue();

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

  const subtitle = resolveSubtitle(query.data?.source, existingTracks.length);

  const status = inView ? query.status : "pending";
  if (status === "success" && visibleTracks.length === 0) return null;

  const rows = visibleTracks.map((track, index) => {
    const active = currentTrack?.id === track.id;
    const adding = addingKey === trackKeyOf(track);
    return {
      key: track.id,
      number: index + 1,
      title: track.trackName,
      ...recommendedTrackText(track),
      cover: { src: track.artworkUrl, label: track.albumName || track.trackName },
      previewOnly: track.isPreview,
      libraryTrackId: track.libraryTrackId,
      active,
      playing: active && isPlaying,
      time: formatDuration(track.durationMs),
      onPlay: track.streamUrl ? () => handlePlay(track) : null,
      trailing: (
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          aria-label={`Add ${track.trackName} to ${playlist.name}`}
          disabled={adding}
          onClick={() => void handleAdd(track)}
        >
          {adding ? <DotLoader size="sm" label={null} /> : "Add"}
        </button>
      ),
      menu: songMenu(track, track.streamUrl ? toQueueInput(track) : null, playbackSource),
    };
  });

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

      {status === "pending" && (
        <SkeletonStatus label="Loading recommendations">
          <SkeletonTrackList count={VISIBLE_COUNT} variant="compact" />
        </SkeletonStatus>
      )}
      {status === "error" && (
        <div className="playlist-recommended__error" role="alert">
          <AlertCircle className="artist-icon-sm" aria-hidden="true" />
          <span>Couldn’t load recommendations.</span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => void query.refetch()}
          >
            Try again
          </button>
        </div>
      )}
      {status === "success" && (
        <TrackList
          rows={rows}
          label="Recommended"
          variant="compact"
          selectionMenu={selectSongs(
            visibleTracks.map((track) => ({
              key: track.id,
              song: track,
              queueTrack: track.streamUrl ? toQueueInput(track) : null,
            })),
            playbackSource,
          )}
        />
      )}
    </section>
  );
}
