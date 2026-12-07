import { useState, useEffect, useMemo } from "react";
import { useAudioQueue } from "../../../contexts/audioQueueContext";
import {
  getArtistPreview,
  type ArtistDetailsResponse,
} from "../../../utils/api/endpoints/artists.ts";
import { resolvePopularTracks, type ResolvedPopularTrack } from "../popularTracks.ts";
import type { OwnedTrack } from "./useArtistDetails.ts";
import type { deezerGetArtistTopTracksById } from "../../../../../backend/services/apiClients/index.ts";

type DeezerPreviewTrack = Awaited<ReturnType<typeof deezerGetArtistTopTracksById>>[number];
type MetadataTopTrack = ArtistDetailsResponse["topTracks"][number];
export type ArtistPreviewTrack = (DeezerPreviewTrack | MetadataTopTrack) & {
  albumMbid?: string | null;
  trackMbid?: string | null;
};

const EMPTY_OWNED_TRACKS: OwnedTrack[] = [];

const PREVIEW_PLAYER_DEFAULTS = {
  loadingDetails: false,
  ownedTracks: EMPTY_OWNED_TRACKS as readonly OwnedTrack[],
  loadingLibraryLookup: false,
};

function canFetchArtistPreview(
  mbid: string | undefined,
  artistName: string,
  initialTracks: MetadataTopTrack[] | undefined,
  loadingDetails: boolean,
) {
  if (!mbid || loadingDetails) return false;
  if (initialTracks && initialTracks.length > 0) return false;
  return Boolean(artistName && artistName !== "Loading artist" && artistName !== "Unknown Artist");
}

type PreviewLoaderDeps = {
  mbid: string | undefined;
  artistName: string;
  initialTracks: MetadataTopTrack[] | undefined;
  loadingDetails: boolean;
  shouldFetch: boolean;
};

function previewDepsChanged(prev: PreviewLoaderDeps, next: PreviewLoaderDeps) {
  return (
    prev.mbid !== next.mbid ||
    prev.artistName !== next.artistName ||
    prev.initialTracks !== next.initialTracks ||
    prev.loadingDetails !== next.loadingDetails ||
    prev.shouldFetch !== next.shouldFetch
  );
}

function previewFetchInputsChanged(prev: PreviewLoaderDeps, next: PreviewLoaderDeps) {
  return (
    prev.mbid !== next.mbid ||
    prev.artistName !== next.artistName ||
    prev.shouldFetch !== next.shouldFetch
  );
}

function resolvePreviewResetState(deps: PreviewLoaderDeps, fetchInputsChanged: boolean) {
  if (!deps.mbid) return { tracks: [] as ArtistPreviewTrack[], loading: false };
  if (deps.loadingDetails) return { loading: true };
  if (deps.initialTracks && deps.initialTracks.length > 0) {
    return { tracks: deps.initialTracks as ArtistPreviewTrack[], loading: false };
  }
  if (!deps.shouldFetch) return { tracks: [] as ArtistPreviewTrack[], loading: false };
  return fetchInputsChanged ? { loading: true } : null;
}

function usePreviewTracksLoader({
  mbid,
  artistName,
  initialTracks,
  loadingDetails,
}: {
  mbid: string | undefined;
  artistName: string;
  initialTracks: MetadataTopTrack[] | undefined;
  loadingDetails: boolean;
}) {
  const shouldFetch = canFetchArtistPreview(mbid, artistName, initialTracks, loadingDetails);
  const [previewTracks, setPreviewTracks] = useState<ArtistPreviewTrack[]>(() =>
    mbid && !loadingDetails && initialTracks?.length ? initialTracks : [],
  );
  const [loadingPreview, setLoadingPreview] = useState(() =>
    Boolean(mbid && (loadingDetails || shouldFetch)),
  );
  const nextDeps: PreviewLoaderDeps = {
    mbid,
    artistName,
    initialTracks,
    loadingDetails,
    shouldFetch,
  };
  const [prevDeps, setPrevDeps] = useState(nextDeps);

  if (previewDepsChanged(prevDeps, nextDeps)) {
    const reset = resolvePreviewResetState(nextDeps, previewFetchInputsChanged(prevDeps, nextDeps));
    setPrevDeps(nextDeps);
    if (reset?.tracks !== undefined) setPreviewTracks(reset.tracks);
    if (reset) setLoadingPreview(reset.loading);
  }

  useEffect(() => {
    if (!shouldFetch || !mbid) return;
    const controller = new AbortController();
    getArtistPreview(mbid, artistName, { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) setPreviewTracks(data.tracks);
      })
      .catch(() => {
        if (!controller.signal.aborted) setPreviewTracks([]);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingPreview(false);
      });
    return () => controller.abort();
  }, [artistName, mbid, shouldFetch]);

  return { previewTracks, setPreviewTracks, loadingPreview, setLoadingPreview };
}

export function usePreviewPlayer(
  mbid: string | undefined,
  artistNameFromNav: string | null | undefined,
  artist: { name?: string | null } | null | undefined,
  rawOptions: {
    initialTracks?: MetadataTopTrack[];
    loadingDetails?: boolean;
    ownedTracks?: readonly OwnedTrack[];
    loadingLibraryLookup?: boolean;
  } = {},
) {
  const { initialTracks, loadingDetails, ownedTracks, loadingLibraryLookup } = {
    ...PREVIEW_PLAYER_DEFAULTS,
    ...rawOptions,
  };
  const artistName = artistNameFromNav || artist?.name || "";
  const { previewTracks, setPreviewTracks, loadingPreview, setLoadingPreview } =
    usePreviewTracksLoader({ mbid, artistName, initialTracks, loadingDetails });
  const [buildingQueue, setBuildingQueue] = useState(false);
  const {
    playQueue,
    playTrack,
    togglePlayPause,
    matchesSource,
    isPlaying,
    isLoading,
    currentTrack,
  } = useAudioQueue();

  const artistSource = mbid ? { type: "artist-all", id: mbid, label: artistName } : null;
  const isArtistQueue = matchesSource(artistSource);
  const playingPreviewId = isArtistQueue ? (currentTrack?.id ?? null) : null;
  const isArtistPlaybackActive = isArtistQueue && (isPlaying || isLoading);
  const resolvedTracks = useMemo(
    () =>
      resolvePopularTracks(previewTracks, ownedTracks, {
        mbid,
        artistName,
        libraryPending: loadingLibraryLookup,
      }),
    [artistName, loadingLibraryLookup, mbid, ownedTracks, previewTracks],
  );
  const playbackQueue = useMemo(
    () => resolvedTracks.flatMap((entry) => (entry.queueTrack ? [entry.queueTrack] : [])),
    [resolvedTracks],
  );
  const currentMatchesQueue = Boolean(
    playingPreviewId &&
    playbackQueue.some((track) => String(track.id) === String(playingPreviewId)),
  );

  const handlePreviewPlay = (entry: ResolvedPopularTrack) => {
    const normalized = entry.queueTrack;
    if (!normalized) return;

    if (String(playingPreviewId) === String(normalized.id)) {
      togglePlayPause();
      return;
    }

    playTrack(normalized, {
      source: artistSource,
      queue: playbackQueue,
    });
  };

  const handlePreviewPlayAll = async () => {
    if (buildingQueue) return;

    if (isArtistQueue && (isPlaying || isLoading || currentMatchesQueue)) {
      togglePlayPause();
      return;
    }

    setBuildingQueue(true);
    try {
      if (playbackQueue.length === 0) return;
      playQueue(playbackQueue, { source: artistSource });
    } finally {
      setBuildingQueue(false);
    }
  };

  const handlePreviewShuffle = () => {
    if (playbackQueue.length > 0) playQueue(playbackQueue, { source: artistSource, shuffle: true });
  };

  return {
    previewTracks,
    resolvedTracks,
    setPreviewTracks,
    loadingPreview,
    buildingQueue,
    setLoadingPreview,
    playingPreviewId,
    isArtistPlaybackActive,
    handlePreviewPlay,
    handlePreviewPlayAll,
    handlePreviewShuffle,
    canPlayPreviews: playbackQueue.length > 0,
  };
}
