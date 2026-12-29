import { GUEST } from "../utils/server.ts";
import { lazy, Suspense, useEffect, useMemo, useRef, type RefObject } from "react";
import { usePlaylistShelf } from "./usePlaylistShelf";
import { MusicNeighbor } from "./MusicNeighbor";
import { DiscoverMixes } from "./DiscoverMixes";
import { useCatalogColumns } from "../hooks/useCatalogColumns";
import { DotLoader } from "../components/DotLoader";
import RouteLink from "../components/RouteLink";
import { SkeletonMusicCard, SkeletonStatus } from "../components/Skeletons";
import StatePanel from "../components/StatePanel";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { discoverPath } from "../navigation/discoverRoute";
import { useSearchParams } from "react-router";
import { useArtistTint } from "../hooks/useCollectionTint";
import { useExploreArtists, matchesGenre } from "./useExploreArtists";
import { RecentlyAdded, PlaylistsForYou, NewReleases, ShowsNearYou } from "./DiscoverHomeRails";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core";
import { discoverGenres } from "../utils/discoverUtils";
import { ArtistCard } from "../components/ArtistCard";
import { useArtistLibraryLookup } from "../hooks/useArtistLibraryLookup";
import { useDiscoveryRecommendations } from "./useDiscoveryRecommendations";
import { useCatalogPlayback } from "../hooks/useCatalogPlayback";
import { useAfterPaint } from "../hooks/useAfterPaint.ts";

const SongPicks = lazy(() =>
  import("./ExploreSections").then((module) => ({ default: module.SongPicks })),
);
const PluginContextualSections = lazy(() => import("../components/PluginContextualSections"));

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

function GenreLinks({
  data,
  selected,
}: {
  data: ReturnType<typeof useDiscoveryRecommendations>["data"];
  selected: string;
}) {
  const genres =
    data?.topGenres.filter((tag) =>
      data.recommendations.some((artist) => matchesGenre(artist, tag)),
    ) ?? [];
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
  }, [data, selected]);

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

function DiscoverLoadMore({
  sentinel,
  isFetching,
  manual,
  isError,
  onFetchNextPage,
}: {
  sentinel: RefObject<HTMLDivElement | null>;
  isFetching: boolean;
  manual: boolean;
  isError: boolean;
  onFetchNextPage: () => void;
}) {
  return (
    <div ref={sentinel}>
      {isFetching && <DotLoader label="Finding more artists" />}
      {manual && (
        <button type="button" className="btn btn-secondary" onClick={onFetchNextPage}>
          {isError ? "Retry" : "Keep exploring"}
        </button>
      )}
    </div>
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
  const afterPaint = useAfterPaint();
  const playbackFor = useCatalogPlayback();
  const { columns, measureGrid } = useCatalogColumns();
  const hasPicks = Boolean(data?.recommendations.length);
  const { artists, limit, sentinel, isFetching, isError, manual, fetchNextPage } =
    useExploreArtists(data, genre, result.hidden);
  const visibleArtists = useMemo(() => artists.slice(0, limit), [artists, limit]);
  const inLibrary = useArtistLibraryLookup(visibleArtists);
  const batch = columns;

  function artistGrid(title: string, start: number, end: number) {
    if (start >= artists.length || start >= end) return null;
    return (
      <section>
        <h2 className="artist-section-title--discover">{title}</h2>
        {start === 0 && <GenreLinks data={data} selected={genre} />}
        <div
          className="catalog-grid discover-home__artists"
          ref={start === 0 ? measureGrid : undefined}
        >
          {artists.slice(start, end).map((artist) => (
            <ArtistCard
              key={artist.navigateTo || artist.id || artist.name}
              artist={artist}
              subtitle={artist.matchedTags[0] || artist.tags[0]}
              isInLibrary={inLibrary(artist)}
              onFeedback={handleDiscoveryFeedback}
              artistFeedbackLookup={artistFeedbackLookup}
              playbackFor={playbackFor}
            />
          ))}
        </div>
      </section>
    );
  }

  if (genre && hasPicks && !artists.length) {
    return (
      <StatePanel title="No artists in this genre">
        <RouteLink to="/">See all recommendations</RouteLink>
      </StatePanel>
    );
  }

  return (
    <>
      {hasPicks ? (
        artistGrid(genre || "Recommended artists", 0, genre ? limit : batch)
      ) : (
        <RecommendationState result={result} />
      )}
      {!genre && (
        <>
          <HomeSections afterPaint={afterPaint} />
          {afterPaint ? (
            <>
              {artistGrid("More artists for you", batch, batch * 2)}
              <ShowsNearYou />
              {artistGrid("Keep exploring", batch * 2, limit)}
            </>
          ) : null}
        </>
      )}
      <DiscoverLoadMore
        sentinel={sentinel}
        isFetching={isFetching}
        manual={manual}
        isError={isError}
        onFetchNextPage={() => fetchNextPage()}
      />
    </>
  );
}

function HomeSections({ afterPaint }: { afterPaint: boolean }) {
  const { shelf, forYou } = usePlaylistShelf();
  const data = shelf.data;
  return (
    <>
      {afterPaint && data ? (
        <Suspense fallback={null}>
          <SongPicks data={data} />
        </Suspense>
      ) : null}
      {!GUEST && <RecentlyAdded maxItems={afterPaint ? undefined : 8} />}
      {afterPaint ? (
        <>
          <NewReleases />
          {!GUEST && <DiscoverMixes />}
          <PlaylistsForYou forYou={forYou} />
          {!GUEST && <MusicNeighbor />}
          <Suspense fallback={null}>
            <PluginContextualSections placement="discover" />
          </Suspense>
        </>
      ) : null}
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
  return (
    <div className="discover-home" style={wash}>
      <header className="discover-home__header">
        <h1 className="page-title">For you</h1>
      </header>
      {result.data?.recommendations.length && (result.error || result.discoveryStatus?.error) ? (
        <p role="status">Couldn’t refresh recommendations. Showing your last picks.</p>
      ) : null}
      <DiscoverFeed key={genre} genre={genre} result={result} />
    </div>
  );
}
