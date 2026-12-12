import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import ArtworkImage from "../components/ArtworkImage";
import { DotLoader } from "../components/DotLoader";
import { SoundWave, ListMusic, Pause, Play, Stop } from "../components/icons";
import RouteLink from "../components/RouteLink";
import { SkeletonDiscoverCard, SkeletonStatus } from "../components/Skeletons";
import StatePanel from "../components/StatePanel";
import TooltipButton from "../components/TooltipButton";
import { useAudioQueue } from "../contexts/audioQueueContext";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { browsePlaylistPath } from "../navigation/playlistPaths";
import { useSectionNav } from "../navigation/useSectionNav";
import { queryClient } from "../queryClient";
import { browsePlaylistQueryOptions, madeForYouQueryOptions } from "../queryOptions";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core";
import { normalizePlaylistQueueTrack } from "../utils/audioQueue";
import { getArtistFeedbackFlags } from "../utils/discoveryFeedback";
import { ArtistCard } from "./DiscoverCards";
import { mapPreviewTracks } from "./deezerPreviewTracks";
import { useDiscoveryRecommendations } from "./useDiscoveryRecommendations";
import { useDiscoverPreview } from "./useDiscoverPreview";
import "./DiscoverPage.css";

const MIX_DESCRIPTIONS = new Map([
  ["on-repeat", "Monthly favorites"],
  ["rewind", "Earlier this year"],
  ["rediscover", "Old favorites"],
  ["unplayed", "Unheard tracks"],
]);

const MIX_ORDER = [...MIX_DESCRIPTIONS.keys()];
const PAGE_SIZE = 36;

function DiscoverMixes() {
  const { user } = useAuth();
  const { data, isError, refetch, isFetching } = useQuery(madeForYouQueryOptions(user?.id));
  const { matchesSource, isPlaying, isLoading, playQueue, togglePlayPause } = useAudioQueue();
  const { showError } = useToast();
  const [loading, setLoading] = useState<string | null>(null);
  const mixes = data?.mixes.filter((mix) => mix.trackCount > 0) ?? [];
  const priority = (id: string) =>
    MIX_ORDER.includes(id) ? MIX_ORDER.indexOf(id) : MIX_ORDER.length;
  const picks = mixes.sort((a, b) => priority(a.id) - priority(b.id)).slice(0, 4);

  if (!picks.length) {
    return isError ? (
      <StatePanel
        role="alert"
        title="Couldn’t load your mixes"
        onRetry={() => refetch()}
        retrying={isFetching}
      />
    ) : null;
  }

  const play = async (mix: (typeof picks)[number]) => {
    const source = { type: "mix-playlist", id: mix.id, label: mix.name };
    if (matchesSource(source)) {
      togglePlayPause();
      return;
    }
    setLoading(mix.id);
    try {
      const playlist = await queryClient.fetchQuery(
        browsePlaylistQueryOptions(user?.id, mix.provider, mix.id),
      );
      const tracks = mapPreviewTracks(playlist.tracks, mix.id)
        .filter((track) => track.libraryOwned && track.streamUrl)
        .map((track) => normalizePlaylistQueueTrack(track, { recordHistory: true }));
      if (!tracks.length) {
        showError("This mix has no playable tracks.");
        return;
      }
      playQueue(tracks, { source });
    } catch {
      showError("Couldn’t play this mix. Try again.");
    } finally {
      setLoading(null);
    }
  };

  return (
    <section>
      <h2 className="artist-section-title--discover">Your mixes</h2>
      <div className="discover-home__mixes">
        {picks.map((mix) => {
          const playing =
            matchesSource({ type: "mix-playlist", id: mix.id }) && (isPlaying || isLoading);
          const Icon = playing ? Pause : Play;
          const cover = resolveAuthenticatedApiAssetUrl(mix.artworkUrl);
          return (
            <div key={mix.id} className="discover-mix">
              <RouteLink
                to={browsePlaylistPath(mix.provider, mix.id)}
                state={{ seed: mix }}
                className="discover-mix__link"
              >
                {cover ? (
                  <ArtworkImage className="discover-mix__art" src={cover} alt="" />
                ) : (
                  <ListMusic className="discover-mix__art" aria-hidden="true" />
                )}
                <div className="discover-mix__text">
                  <span>{mix.name}</span>
                  <span>{MIX_DESCRIPTIONS.get(mix.id) ?? mix.description}</span>
                </div>
              </RouteLink>
              <TooltipButton
                className="discover-mix__play"
                label={`${playing ? "Pause" : "Play"} ${mix.name}`}
                disabled={loading !== null}
                onClick={() => play(mix)}
              >
                {loading === mix.id ? (
                  <DotLoader size="sm" label={null} />
                ) : (
                  <Icon aria-hidden="true" />
                )}
              </TooltipButton>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function RecommendationState({
  result,
}: {
  result: ReturnType<typeof useDiscoveryRecommendations>;
}) {
  const { isPending, discoveryStatus, error, isFetching, refetch } = result;

  if (isPending || discoveryStatus?.isUpdating) {
    return (
      <SkeletonStatus
        label={discoveryStatus?.updateProgressMessage || "Building your recommendations"}
      >
        <div className="discover-home__artists">
          {Array.from({ length: 12 }, (_, index) => (
            <SkeletonDiscoverCard key={index} index={index} />
          ))}
        </div>
      </SkeletonStatus>
    );
  }
  if (error || discoveryStatus?.error) {
    return (
      <StatePanel
        role="alert"
        title="Couldn’t load recommendations"
        message={error || discoveryStatus?.error}
        onRetry={() => refetch()}
        retrying={isFetching}
      />
    );
  }
  return (
    <StatePanel
      title="Find artists you love"
      message="Play or favorite music to shape your recommendations."
    >
      <RouteLink to="/search" className="btn btn-primary">
        Search artists
      </RouteLink>
    </StatePanel>
  );
}

function RecommendedArtists() {
  const result = useDiscoveryRecommendations();
  const { data, error, discoveryStatus, artistFeedbackLookup, handleDiscoveryFeedback } = result;
  const preview = useDiscoverPreview();
  const [limit, setLimit] = useState(PAGE_SIZE);
  const sentinel = useRef<HTMLDivElement>(null);
  const artists = data?.recommendations ?? [];
  const hasMore = artists.length > limit;
  useEffect(() => {
    if (!hasMore || !sentinel.current) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) setLimit((count) => count + PAGE_SIZE);
      },
      { rootMargin: "500px" },
    );
    observer.observe(sentinel.current);
    return () => observer.disconnect();
  }, [hasMore, limit]);

  if (!artists.length) return <RecommendationState result={result} />;
  return (
    <>
      {error || discoveryStatus?.error ? (
        <p role="status">Couldn’t refresh recommendations. Showing your last picks.</p>
      ) : null}
      <div className="discover-home__artists">
        {artists.slice(0, limit).map((artist) => {
          const id = artist.navigateTo || artist.id;
          const active = preview.id === id;
          const Icon = active ? Stop : SoundWave;
          return (
            <ArtistCard
              key={id || artist.name}
              artist={{ ...artist, metaText: artist.matchedTags[0] || artist.tags[0] }}
              isInLibrary={false}
              onFeedback={handleDiscoveryFeedback}
              feedbackUsed={getArtistFeedbackFlags(artistFeedbackLookup, artist)}
              preview={
                id && (
                  <TooltipButton
                    label={active ? `Stop preview of ${artist.name}` : `Preview ${artist.name}`}
                    className="discover-preview"
                    aria-pressed={active}
                    onClick={() => preview.toggle(id, artist.name)}
                  >
                    {active && preview.loading ? (
                      <DotLoader size="sm" label={null} />
                    ) : (
                      <Icon aria-hidden="true" />
                    )}
                  </TooltipButton>
                )
              }
            />
          );
        })}
      </div>
      {hasMore && <div ref={sentinel} />}
    </>
  );
}

export default function DiscoverPage() {
  useDocumentTitle("Discover");
  const nav = useSectionNav();
  return (
    <div className="discover-home">
      <header className="discover-home__header">
        <h1 className="page-title">Discover</h1>
        <nav aria-label={nav?.label}>
          {nav?.items
            .filter((item) => item.id !== "home")
            .map((item) => (
              <RouteLink key={item.id} to={item.path}>
                {item.label}
              </RouteLink>
            ))}
        </nav>
      </header>
      <DiscoverMixes />
      <section>
        <h2 className="artist-section-title--discover">Recommended artists</h2>
        <RecommendedArtists />
      </section>
    </div>
  );
}
