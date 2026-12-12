import { useEffect, useRef } from "react";
import { useCatalogColumns } from "../hooks/useCatalogColumns";
import { useQuery } from "@tanstack/react-query";
import { BrowsePlaylistCard } from "./DiscoverPlaylistSection";
import { useSyncedPlaylistIds } from "./usePlaylistShelf";
import { DotLoader } from "../components/DotLoader";
import RouteLink from "../components/RouteLink";
import { SkeletonMusicCard, SkeletonStatus } from "../components/Skeletons";
import StatePanel from "../components/StatePanel";
import { useAuth } from "../contexts/AuthContext";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { discoverPath } from "../navigation/discoverRoute";
import { useSearchParams } from "react-router";
import { useArtistTint } from "../hooks/useCollectionTint";
import { useExploreArtists, matchesGenre } from "./useExploreArtists";
import { RecentlyAdded, PlaylistsForYou, NewReleases, ShowsNearYou } from "./DiscoverHomeRails";
import { madeForYouQueryOptions } from "../queryOptions";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core";
import { discoverGenres } from "../utils/discoverUtils";
import { ArtistCard } from "../components/ArtistCard";
import { useDiscoveryRecommendations } from "./useDiscoveryRecommendations";
import { useCatalogPlayback } from "../hooks/useCatalogPlayback";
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
  const playbackFor = useCatalogPlayback();
  const syncedId = useSyncedPlaylistIds();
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

  return (
    <section>
      <h2 className="artist-section-title--discover">Your mixes</h2>
      <div className="discover-home__mixes">
        {picks.map((mix) => (
          <BrowsePlaylistCard
            key={mix.id}
            row
            playlist={mix}
            playbackFor={playbackFor}
            syncedId={syncedId(mix)}
            detail={MIX_DESCRIPTIONS.get(mix.id) ?? mix.description ?? undefined}
          />
        ))}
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
        <div className="catalog-grid discover-home__artists">
          {Array.from({ length: 12 }, (_, index) => (
            <SkeletonMusicCard key={index} index={index} />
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
  const ordered = discoverGenres(genres, selected);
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

function DiscoverFeed({
  result,
  genre,
}: {
  result: ReturnType<typeof useDiscoveryRecommendations>;
  genre: string;
}) {
  const { data, artistFeedbackLookup, handleDiscoveryFeedback } = result;
  const playbackFor = useCatalogPlayback();
  const { columns, measureGrid } = useCatalogColumns();
  const picks = data?.recommendations ?? [];
  const { artists, limit, sentinel, isFetching, isError, manual, fetchNextPage } =
    useExploreArtists(data, genre, result.hidden);
  const batch = columns * 2;

  function artistGrid(title: string, start: number, end: number) {
    if (start >= artists.length || start >= end) return null;
    return (
      <section>
        <h2 className="artist-section-title--discover">{title}</h2>
        <div
          className="catalog-grid discover-home__artists"
          ref={start === 0 ? measureGrid : undefined}
        >
          {artists.slice(start, end).map((artist) => (
            <ArtistCard
              key={artist.navigateTo || artist.id || artist.name}
              artist={artist}
              subtitle={artist.matchedTags[0] || artist.tags[0]}
              isInLibrary={false}
              onFeedback={handleDiscoveryFeedback}
              artistFeedbackLookup={artistFeedbackLookup}
              playbackFor={playbackFor}
            />
          ))}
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
  useDocumentTitle("For you");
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
        <h1 className="page-title">For you</h1>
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
