import { useSearchParams } from "react-router";
import { matchesArtistKeys } from "../../../lib/artistMatch";
import { AlertCircle } from "../components/icons";
import StatePanel from "../components/StatePanel";
import { SkeletonLibraryGrid, SkeletonStatus } from "../components/Skeletons";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useDiscoveryRecommendations } from "./useDiscoveryRecommendations";
import { useCatalogPlayback } from "../hooks/useCatalogPlayback";
import { ArtistCard } from "../components/ArtistCard";
import { DiscoverRail } from "../components/DiscoverRail";
import { DiscoverPlaylistSection } from "./DiscoverPlaylistSection";
import { DiscoverMixes } from "./DiscoverMixes";
import { playlistCategoryPath, usePlaylistShelf } from "./usePlaylistShelf";
import { Decades, EditorialRail, ExploreAll, SongPicks } from "./ExploreSections";
import { ExploreSearch } from "./ExploreSearch";
import { NewReleases } from "./DiscoverHomeRails";
import { ExploreChannel } from "./ExploreChannel";

function ArtistsToDiscover() {
  const { data, hidden, artistFeedbackLookup, handleDiscoveryFeedback } =
    useDiscoveryRecommendations();
  const playbackFor = useCatalogPlayback();
  const artists = data?.recommendations
    .filter((artist) => !matchesArtistKeys(artist, hidden))
    .slice(0, 16);
  if (!artists?.length) return null;
  return (
    <DiscoverRail title="Artists to discover" viewAllTo="/">
      {artists.map((artist) => (
        <ArtistCard
          key={artist.navigateTo || artist.id || artist.name}
          artist={artist}
          isInLibrary={false}
          artistFeedbackLookup={artistFeedbackLookup}
          onFeedback={handleDiscoveryFeedback}
          playbackFor={playbackFor}
        />
      ))}
    </DiscoverRail>
  );
}

function PlaylistRows({
  explore,
  feed,
}: {
  explore: boolean;
  feed: ReturnType<typeof usePlaylistShelf>;
}) {
  const { shelf, community, forYou } = feed;
  const data = shelf.data;
  const personal = (
    <DiscoverPlaylistSection
      title={explore ? "Picked for you" : "Playlists for you"}
      playlists={forYou}
      viewAllTo={playlistCategoryPath("for-you")}
    />
  );
  const otherLists = community.data?.playlists.filter((p) => !forYou.includes(p)).slice(0, 16);
  const rail = (id: string) => data && <EditorialRail data={data} id={id} exclude={forYou} />;
  return (
    <>
      {!explore && personal}
      {data && <ExploreAll data={data} full={explore} />}
      {shelf.isPending ? (
        <SkeletonStatus label="Loading playlists">
          <SkeletonLibraryGrid count={6} kind="playlist" className="catalog-grid" />
        </SkeletonStatus>
      ) : (
        !data && (
          <StatePanel
            role="alert"
            icon={<AlertCircle />}
            title="Couldn’t load playlists"
            retrying={shelf.isFetching}
            onRetry={() => shelf.refetch()}
          />
        )
      )}
      {rail("fresh")}
      {explore ? personal : <DiscoverMixes />}
      {data && <Decades data={data} />}
      {explore && <ArtistsToDiscover />}
      {rail("outside")}
      {rail("seasonal")}
      {data && <SongPicks data={data} />}
      {rail("year")}
      {explore && <NewReleases />}
      <DiscoverPlaylistSection
        title="From the community"
        playlists={otherLists}
        viewAllTo={playlistCategoryPath("community")}
      />
      {rail("eras")}
      {rail("blends")}
      {rail("cuts")}
    </>
  );
}

function PlaylistFeed({ explore }: { explore: boolean }) {
  const feed = usePlaylistShelf();
  const content = <PlaylistRows feed={feed} explore={explore} />;
  const title = explore ? "Explore" : "Playlists";
  useDocumentTitle(title);
  return (
    <div className="discover-home">
      <h1 className="page-title">{title}</h1>
      {explore ? <ExploreSearch data={feed.shelf.data}>{content}</ExploreSearch> : content}
    </div>
  );
}

export default function DiscoverPlaylistsPage({ explore = false }: { explore?: boolean }) {
  const [params] = useSearchParams();
  const section = params.get("section");
  if (explore && section) return <ExploreChannel id="home" section={section} />;
  return <PlaylistFeed explore={explore} />;
}
