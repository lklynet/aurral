import { useCallback, useEffect, useRef, useState } from "react";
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
import { discoverPath } from "../navigation/discoverRoute";
import { browsePlaylistPath } from "../navigation/playlistPaths";
import { useSearchParams } from "react-router";
import { useArtistTint } from "../hooks/useCollectionTint";
import { useExploreArtists, matchesGenre } from "./useExploreArtists";
import { RecentlyAdded, PlaylistsForYou, NewReleases, ShowsNearYou } from "./DiscoverHomeRails";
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

function GenreLinks({ genres, selected }: { genres: string[]; selected: string }) {
  const row = useRef<HTMLElement>(null);
  useEffect(() => {
    const root = row.current;
    if (!root) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          entry.target.toggleAttribute("data-fits", entry.intersectionRatio === 1);
        }
      },
      { root, threshold: 1 },
    );
    for (const link of root.children) observer.observe(link);
    return () => observer.disconnect();
  }, [genres, selected]);

  if (!genres.length && !selected) return null;
  const ordered = selected ? [selected, ...genres.filter((genre) => genre !== selected)] : genres;
  return (
    <nav ref={row} className="discover-home__genres" aria-label="Recommended genres">
      {selected && <RouteLink to="/">All</RouteLink>}
      {ordered.map((genre) => (
        <RouteLink
          key={genre}
          to={discoverPath(genre === selected ? null : genre)}
          aria-current={genre === selected ? "true" : undefined}
        >
          {genre}
        </RouteLink>
      ))}
    </nav>
  );
}

function useArtistColumns() {
  const [columns, setColumns] = useState(6);
  const measureGrid = useCallback((grid: HTMLDivElement | null) => {
    if (!grid) return;
    const observer = new ResizeObserver(() => {
      setColumns(getComputedStyle(grid).gridTemplateColumns.split(" ").length);
    });
    observer.observe(grid);
    return () => observer.disconnect();
  }, []);
  return { columns, measureGrid };
}

function DiscoverFeed({
  result,
  genre,
}: {
  result: ReturnType<typeof useDiscoveryRecommendations>;
  genre: string;
}) {
  const { data, artistFeedbackLookup, handleDiscoveryFeedback } = result;
  const preview = useDiscoverPreview();
  const { columns, measureGrid } = useArtistColumns();
  const picks = data?.recommendations ?? [];
  const { artists, limit, sentinel, isFetching, isError, manual, fetchNextPage } =
    useExploreArtists(data, genre, result.hidden);
  const batch = columns * 2;

  function artistGrid(title: string, start: number, end: number) {
    if (start >= artists.length || start >= end) return null;
    return (
      <section>
        <h2 className="artist-section-title--discover">{title}</h2>
        <div className="discover-home__artists" ref={start === 0 ? measureGrid : undefined}>
          {artists.slice(start, end).map((artist) => {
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
                  id &&
                  preview.available && (
                    <TooltipButton
                      label={active ? `Stop preview of ${artist.name}` : `Preview ${artist.name}`}
                      className="discover-preview"
                      aria-pressed={active}
                      onClick={() => preview.toggle({ kind: "artist", id, name: artist.name })}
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
      </section>
    );
  }

  if (genre && picks.length && !artists.length) {
    return (
      <StatePanel title="No artists in this genre">
        <RouteLink to="/">See all recommendations</RouteLink>
      </StatePanel>
    );
  }

  return (
    <>
      {!picks.length && <RecommendationState result={result} />}
      {genre ? (
        artistGrid(genre, 0, limit)
      ) : (
        <>
          {artistGrid("Recommended artists", 0, batch)}
          <RecentlyAdded />
          <PlaylistsForYou />
          {artistGrid("More artists for you", batch, batch * 2)}
          <NewReleases />
          <ShowsNearYou />
          {artistGrid("Keep exploring", batch * 2, limit)}
        </>
      )}
      <div ref={sentinel}>
        {isFetching && <DotLoader label="Finding more artists" />}
        {manual && (
          <button type="button" className="btn btn-secondary" onClick={() => fetchNextPage()}>
            {isError ? "Retry" : "Keep exploring"}
          </button>
        )}
      </div>
    </>
  );
}

function useDiscoverWash(data: ReturnType<typeof useDiscoveryRecommendations>["data"]) {
  const lead = data?.recommendations[0];
  const tint = useArtistTint(resolveAuthenticatedApiAssetUrl(lead?.image), lead?.id, lead?.name);
  return tint ? { "--collection-tint": tint } : undefined;
}

export default function DiscoverPage() {
  useDocumentTitle("Discover");
  const result = useDiscoveryRecommendations();
  const [params] = useSearchParams();
  const genre = params.get("genre") || "";
  const wash = useDiscoverWash(result.data);
  const genres =
    result.data?.topGenres.filter((tag) =>
      result.data?.recommendations.some((artist) => matchesGenre(artist, tag)),
    ) ?? [];
  return (
    <div className="discover-home" style={wash}>
      <header className="discover-home__header">
        <h1 className="page-title">Discover</h1>
        <GenreLinks genres={genres} selected={genre} />
      </header>
      {!genre && <DiscoverMixes />}
      {result.data?.recommendations.length && (result.error || result.discoveryStatus?.error) ? (
        <p role="status">Couldn’t refresh recommendations. Showing your last picks.</p>
      ) : null}
      <DiscoverFeed key={genre} genre={genre} result={result} />
    </div>
  );
}
