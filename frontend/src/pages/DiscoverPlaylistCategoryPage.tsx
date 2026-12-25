import { GUEST } from "../utils/server.ts";
import { Navigate, useLocation, useParams, useSearchParams } from "react-router";
import StatePanel from "../components/StatePanel";
import RouteLink from "../components/RouteLink";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { ExploreChannel, ExploreDirectory, LoadingPlaylists, PlaylistGrid } from "./ExploreChannel";
import { ExploreHeading } from "./ExploreSections";
import { explorePath, usePlaylistShelf } from "./usePlaylistShelf";

function useCollection(id: string) {
  const { shelf, community, madeForYou, forYou } = usePlaylistShelf(id);
  if (id === "community")
    return { title: "From the community", source: community, playlists: community.data?.playlists };
  if (id === "made-for-you")
    return { title: "From your Library", source: madeForYou, playlists: madeForYou.data?.mixes };
  return { title: "Playlists for you", source: shelf, playlists: forYou };
}

function Collection({ id }: { id: string }) {
  const { title, source, playlists } = useCollection(id);
  useDocumentTitle(title);
  function content() {
    if (playlists?.length) return <PlaylistGrid playlists={playlists} />;
    if (source.isLoading) return <LoadingPlaylists />;
    if (source.isError)
      return (
        <StatePanel
          role="alert"
          title="Couldn’t load playlists"
          onRetry={() => source.refetch()}
          retrying={source.isFetching}
        />
      );
    return (
      <StatePanel title="No playlists here right now">
        <RouteLink className="btn btn-secondary" to="/discover/playlists">
          All playlists
        </RouteLink>
      </StatePanel>
    );
  }
  return (
    <div className="discover-home">
      {id === "community" ? (
        <ExploreHeading title={title} parent="Playlists" to="/discover/playlists" />
      ) : (
        <ExploreHeading title={title} parent="For you" to="/" />
      )}
      {content()}
    </div>
  );
}

const CHANNEL_IDS = new Set(["moods", "scenes", "labels"]);
const CHANNEL_PREFIXES = ["genre-", "channel-", "mood-", "moment-", "decade-", "playlist-"];

function isExploreChannel(id: string) {
  return CHANNEL_IDS.has(id) || CHANNEL_PREFIXES.some((prefix) => id.startsWith(prefix));
}

export default function DiscoverPlaylistCategoryPage() {
  const id = useParams().categoryId ?? "";
  const { pathname, search } = useLocation();
  const [params] = useSearchParams();
  if (GUEST && id === "made-for-you") return <Navigate replace to="/" />;
  if (["community", "made-for-you", "for-you"].includes(id)) return <Collection key={id} id={id} />;
  if (pathname.startsWith("/discover/playlists/"))
    return <Navigate replace to={explorePath(id) + search} />;
  if (id === "genres" || id === "decades") return <ExploreDirectory decades={id === "decades"} />;
  if (!isExploreChannel(id)) return <ExploreChannel id="home" section={id} />;
  return <ExploreChannel id={id} section={params.get("section") ?? undefined} />;
}
