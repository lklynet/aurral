import { use, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { queryKeys } from "../../queryClient.ts";
import { DotLoader } from "../../components/DotLoader";
import { AlertCircle, RefreshCw } from "../../components/icons";
import RouteLink from "../../components/RouteLink";
import { SkeletonStatus, SkeletonTrackList } from "../../components/Skeletons";
import { TrackList } from "../../components/TrackList";
import { songLinks, useSongMenu, useSongSelectionMenu } from "../../components/TrackActions";
import { formatDuration } from "../library/libraryShared";
import { useTrackPlayback } from "../../hooks/useTrackPlayback";
import { playlistQueue } from "../../utils/trackAvailability";
import { MainScrollContext } from "../../contexts/mainScrollContext.ts";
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
  const scroller = use(MainScrollContext);
  const anchor = useRef<{ top: number; scrollTop: number } | null>(null);
  useLayoutEffect(() => {
    const main = scroller?.current;
    const section = containerRef.current;
    const before = anchor.current;
    anchor.current = null;
    if (main && section && before && main.scrollTop === before.scrollTop) {
      main.scrollBy({ top: section.getBoundingClientRect().top - before.top, behavior: "instant" });
    }
  }, [existingTracks.length, containerRef, scroller]);

  const [refreshCount, setRefreshCount] = useState(0);
  const [windowOffset, setWindowOffset] = useState(0);
  const [addedKeys, setAddedKeys] = useState<Set<string>>(() => new Set());
  const [addingKey, setAddingKey] = useState<string | null>(null);
  const songMenu = useSongMenu([playlist.id]);
  const selectSongs = useSongSelectionMenu([playlist.id]);
  const { showSuccess, showError } = useToast();

  const query = useInfiniteQuery({
    queryKey: [...queryKeys.playlistRecommendations, playlist.id, refreshCount],
    enabled: inView,
    staleTime: STALE_TIME_MS,
    initialPageParam: refreshCount > 0,
    queryFn: ({ pageParam: refresh }) =>
      parseResponse(
        sharedPlaylist.recommendations.$get({
          param: { playlistId: encodeURIComponent(playlist.id) },
          query: {
            limit: String(POOL_LIMIT),
            ...(refresh && { refresh: "1" }),
          },
        }),
      ),
    getNextPageParam: () => true,
  });

  const availableTracks = useMemo(() => {
    const seen = new Set(addedKeys);
    for (const track of existingTracks) seen.add(trackKeyOf(track));
    const tracks = query.data?.pages.flatMap((page) => page.tracks);
    return mapPreviewTracks(tracks, `rec-${playlist.id}-${refreshCount}`).filter((track) => {
      const key = trackKeyOf(track);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [addedKeys, existingTracks, playlist.id, query.data, refreshCount]);

  const visibleTracks = useMemo(
    () => availableTracks.slice(windowOffset, windowOffset + VISIBLE_COUNT),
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
        recordHistory: playlist.recordHistory !== false,
      }),
    [playlist.recordHistory],
  );

  const { playback } = useTrackPlayback(playbackSource, () =>
    playlistQueue(visibleTracks).map(toQueueInput),
  );

  const handleRefresh = useCallback(() => {
    if (windowOffset + 2 * VISIBLE_COUNT <= availableTracks.length) {
      setWindowOffset((current) => current + VISIBLE_COUNT);
      return;
    }
    setWindowOffset(0);
    setRefreshCount((current) => current + 1);
  }, [availableTracks.length, windowOffset]);

  async function handleAdd(track: PreviewTrack) {
    const key = trackKeyOf(track);
    const main = scroller?.current;
    const section = containerRef.current;
    if (main && section) {
      anchor.current = { top: section.getBoundingClientRect().top, scrollTop: main.scrollTop };
    }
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
      if (availableTracks.length <= windowOffset + VISIBLE_COUNT) {
        await query.fetchNextPage({ cancelRefetch: false });
      }
      setAddedKeys((current) => new Set(current).add(key));
      showSuccess(`Added ${track.trackName} to ${playlist.name}`);
      await onTrackAdded();
    } catch (error) {
      anchor.current = null;
      showError(getApiErrorMessage(error, `Failed to add ${track.trackName}`));
    } finally {
      setAddingKey((current) => (current === key ? null : current));
    }
  }

  const subtitle = resolveSubtitle(query.data?.pages[0]?.source, existingTracks.length);

  const status = inView ? query.status : "pending";
  if (status === "success" && visibleTracks.length === 0 && !addedKeys.size) return null;

  const rows = visibleTracks.map((track, index) => {
    const queueTrack = track.streamUrl ? toQueueInput(track) : null;
    const adding = addingKey === trackKeyOf(track);
    return {
      key: track.id,
      number: index + 1,
      title: track.trackName,
      ...recommendedTrackText(track),
      cover: { src: track.artworkUrl, label: track.albumName || track.trackName },
      previewOnly: track.isPreview,
      libraryTrackId: track.libraryTrackId,
      ...playback(queueTrack),
      time: formatDuration(track.durationMs),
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
      ...songMenu(track, queueTrack, playbackSource),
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
      {status === "error" && !visibleTracks.length && (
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
      {inView && visibleTracks.length > 0 && (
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
