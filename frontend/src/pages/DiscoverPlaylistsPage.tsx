import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router";
import { matchesArtistKeys } from "../../../lib/artistMatch";
import { playlistHighlights, withCommunityPicks } from "../../../lib/browsePlaylists";
import { useAuth } from "../contexts/AuthContext";
import { exploreQueryOptions } from "../queryOptions";
import StatePanel from "../components/StatePanel";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useArtistLibraryLookup } from "../hooks/useArtistLibraryLookup";
import { useDiscoveryRecommendations } from "./useDiscoveryRecommendations";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { useCatalogPlayback } from "../hooks/useCatalogPlayback";
import { ArtistCard } from "../components/ArtistCard";
import { DiscoverRail } from "../components/DiscoverRail";
import { DiscoverPlaylistSection } from "./DiscoverPlaylistSection";
import { explorePath, playlistCategoryPath, useCommunityPlaylists } from "./usePlaylistShelf";
import {
  EditorialRail,
  ExploreHeading,
  ExploreShortcuts,
  Topics,
  type ExploreData,
} from "./ExploreSections";
import { ExploreSearch } from "./ExploreSearch";
import { ExploreChannel, LoadingPlaylists } from "./ExploreChannel";

function ArtistsToDiscover() {
  const { data, hidden, artistFeedbackLookup, handleDiscoveryFeedback } =
    useDiscoveryRecommendations();
  const playbackFor = useCatalogPlayback();
  const picks = useMemo(() => {
    const artists = data?.recommendations.filter((artist) => !matchesArtistKeys(artist, hidden));
    if (!artists?.length) return [];
    const byGenre = new Map(
      artists.map((artist) => [artist.tags[0] || artist.matchedTags[0], artist]),
    );
    return [...new Set([...byGenre.values(), ...artists])].slice(0, 16);
  }, [data?.recommendations, hidden]);
  const inLibrary = useArtistLibraryLookup(picks);
  if (!picks.length) return null;
  return (
    <DiscoverRail title="Artists to explore">
      {picks.map((artist) => (
        <ArtistCard
          key={artist.navigateTo || artist.id || artist.name}
          artist={artist}
          subtitle={artist.tags[0] || artist.matchedTags[0]}
          isInLibrary={inLibrary(artist)}
          artistFeedbackLookup={artistFeedbackLookup}
          onFeedback={handleDiscoveryFeedback}
          playbackFor={playbackFor}
        />
      ))}
    </DiscoverRail>
  );
}

function ExploreRows({ data }: { data: ExploreData }) {
  const compact = useMediaQuery("(max-width: 1000px)");
  return (
    <>
      <EditorialRail data={data} id="now-moment" />
      <EditorialRail data={data} id="fresh" />
      {data.hasEditorialCatalog && data.moods.length > 0 && (
        <Topics
          title="Moods & moments"
          topics={data.moods.slice(0, compact ? 9 : 10)}
          more={explorePath("moods")}
          label="All moods"
        />
      )}
      <Topics
        title="Browse genres"
        topics={data.genres.slice(0, compact ? 9 : 10)}
        more={explorePath("genres")}
        label={data.hasEditorialCatalog ? "All genres" : `All ${data.genreCount} genres`}
      />
      <ArtistsToDiscover />
      <Topics
        title="Browse decades"
        decades
        topics={data.decades.slice(0, 6)}
        more={explorePath("decades")}
      />
    </>
  );
}

function PlaylistRows({ explore, data }: { explore: boolean; data?: ExploreData | null }) {
  const { data: community } = useCommunityPlaylists();
  const shared = community?.playlists ?? [];
  const sections = data?.sections ?? [];
  const recommended = community && "recommended" in community ? community.recommended : [];
  const picks =
    explore || !data
      ? []
      : withCommunityPicks(
          playlistHighlights(sections, data.forYou),
          shared,
          recommended.slice(0, Math.min(3, Math.floor(shared.length / 2))),
        );
  return (
    <>
      {!explore && <DiscoverPlaylistSection title="Playlist picks" playlists={picks} />}
      <DiscoverPlaylistSection
        title="From the community"
        playlists={shared.filter((p) => !picks.includes(p)).slice(0, 16)}
        viewAllTo={playlistCategoryPath("community")}
      />
      {data &&
        sections
          .filter((s) => !explore || (s.id !== "fresh" && s.id !== "now-moment"))
          .map((s) => <EditorialRail key={s.id} data={data} id={s.id} exclude={picks} />)}
    </>
  );
}

function PlaylistFeed({ explore }: { explore: boolean }) {
  const { user } = useAuth();
  const shelf = useQuery(exploreQueryOptions(user?.id));
  const data = shelf.data;
  useDocumentTitle(explore ? "Explore" : "Playlists");
  const rows = (
    <>
      {explore && <ExploreShortcuts data={data} />}
      {shelf.isPending && <LoadingPlaylists />}
      {(shelf.isError || data === null) && (
        <StatePanel
          role="alert"
          title="Couldn’t load playlists"
          retrying={shelf.isFetching}
          onRetry={() => shelf.refetch()}
        />
      )}
      {explore && data && <ExploreRows data={data} />}
      <PlaylistRows explore={explore} data={data} />
    </>
  );
  return (
    <div className="discover-home">
      {explore ? <h1 className="page-title">Explore</h1> : <ExploreHeading title="Playlists" />}
      {explore ? <ExploreSearch data={data}>{rows}</ExploreSearch> : rows}
    </div>
  );
}

export default function DiscoverPlaylistsPage({ explore = false }: { explore?: boolean }) {
  const [params] = useSearchParams();
  const section = params.get("section");
  if (section) return <ExploreChannel id="home" section={section} />;
  return <PlaylistFeed explore={explore} />;
}
