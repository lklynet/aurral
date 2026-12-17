import { browsePlaylistPath } from "../navigation/playlistPaths";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation, useSearchParams } from "react-router";
import { useAuth } from "../contexts/AuthContext";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useCatalogPlayback } from "../hooks/useCatalogPlayback";
import { exploreQueryOptions, playlistDirectoryQueryOptions } from "../queryOptions";
import { withCommunityPicks } from "../../../lib/browsePlaylists";
import { SkeletonLibraryGrid, SkeletonStatus } from "../components/Skeletons";
import StatePanel from "../components/StatePanel";
import RouteLink from "../components/RouteLink";
import {
  BrowsePlaylistCard,
  DiscoverPlaylistSection,
  type BrowseShelfPlaylist,
} from "./DiscoverPlaylistSection";
import { explorePath, useCommunityPlaylists, useSyncedPlaylists } from "./usePlaylistShelf";
import {
  EditorialRail,
  ExploreHeading,
  ChannelAlbums,
  ChannelArtists,
  Topics,
  TopicTiles,
  type ExploreData,
} from "./ExploreSections";
import { ExploreFilter, ExploreSearch } from "./ExploreSearch";

export function PlaylistGrid({ playlists }: { playlists: BrowseShelfPlaylist[] }) {
  const { findSynced } = useSyncedPlaylists();
  const playbackFor = useCatalogPlayback();
  const [term, setTerm] = useState("");
  const [limit, setLimit] = useState(48);
  const query = term.trim().toLowerCase();
  const visible = playlists.filter(
    (p) =>
      p.name.toLowerCase().includes(query) ||
      Boolean(p.description && p.description.toLowerCase().includes(query)),
  );
  return (
    <>
      {playlists.length > 30 && (
        <ExploreFilter
          label={`Filter ${playlists.length} playlists`}
          value={term}
          onChange={(value) => {
            setTerm(value);
            setLimit(48);
          }}
        />
      )}
      <div className="catalog-grid">
        {visible.slice(0, limit).map((p) => (
          <BrowsePlaylistCard
            key={p.provider + ":" + p.id}
            playlist={p}
            synced={findSynced(p)}
            playbackFor={playbackFor}
          />
        ))}
      </div>
      {visible.length > limit && (
        <button
          type="button"
          className="btn btn-secondary explore-more"
          onClick={() => setLimit(limit + 48)}
        >
          Show more
        </button>
      )}
      {!visible.length && <StatePanel title="No matching playlists" />}
    </>
  );
}

export function LoadingPlaylists() {
  return (
    <SkeletonStatus label="Loading playlists">
      <SkeletonLibraryGrid count={12} kind="playlist" className="catalog-grid" />
    </SkeletonStatus>
  );
}

function AllGenres() {
  const { user } = useAuth();
  const directory = useQuery(playlistDirectoryQueryOptions(user?.id));
  const [letter, select] = useState("A");
  const groups = Object.groupBy(
    directory.data ?? [],
    (g) => g.name[0]?.match(/[a-z]/i)?.[0]?.toUpperCase() ?? "#",
  );
  const letters = Object.keys(groups).sort();
  const current = groups[letter] ? letter : letters[0];
  if (directory.isPending) return <LoadingPlaylists />;
  if (directory.isError)
    return (
      <StatePanel
        title="Couldn’t load genres"
        role="alert"
        onRetry={() => directory.refetch()}
        retrying={directory.isFetching}
      />
    );
  if (!current) return null;
  return (
    <section>
      <h2 className="artist-section-title--discover">All {directory.data.length} genres</h2>
      <div className="explore-letters">
        {letters.map((l) => (
          <button
            className="btn btn-secondary"
            key={l}
            type="button"
            aria-pressed={current === l}
            onClick={() => select(l)}
          >
            {l}
          </button>
        ))}
      </div>
      <div className="explore-directory">
        {groups[current]
          ?.sort((a, b) => a.name.localeCompare(b.name))
          .map((g) => (
            <RouteLink key={g.key} to={explorePath("genre-" + g.key)}>
              {g.name}
            </RouteLink>
          ))}
      </div>
    </section>
  );
}

export function ExploreDirectory({ decades }: { decades: boolean }) {
  const { user } = useAuth();
  const shelf = useQuery(exploreQueryOptions(user?.id, decades ? "decades" : "home"));
  const data = shelf.data;
  const title = decades ? "Decades" : "Genres";
  useDocumentTitle(title);
  return (
    <div className="discover-home">
      <ExploreHeading title={title} />
      {shelf.isPending && <LoadingPlaylists />}
      {(shelf.isError || data === null) && (
        <StatePanel
          title="Couldn’t load Explore"
          role="alert"
          onRetry={() => shelf.refetch()}
          retrying={shelf.isFetching}
        />
      )}
      {data &&
        (decades ? (
          <>
            <TopicTiles topics={data.decades} decades />
            {data.sections.map((row) => (
              <DiscoverPlaylistSection
                key={row.id}
                title={row.name}
                playlists={row.playlists}
                viewAllTo={explorePath(row.id)}
              />
            ))}
            {!data.decades.length && <StatePanel title="No decades here right now" />}
          </>
        ) : (
          <ExploreSearch data={data}>
            <TopicTiles topics={data.genres} />
            <AllGenres />
          </ExploreSearch>
        ))}
    </div>
  );
}

function useChannelPicks(data: ExploreData) {
  const community = useCommunityPlaylists(Boolean(data.genre || data.decade));
  const shelf = community.data;
  const row = data.sections.find((s) => s.id === "picks");
  const entries = row?.playlists ?? [];
  if (!row || !shelf || !("styles" in shelf)) return entries;
  const { styles } = shelf;
  const creators = new Set<string>();
  const hits = shelf.playlists.filter((p) => {
    const style = styles[p.id];
    if (!style || !p.curator || creators.has(p.curator)) return false;
    if (
      !(data.genre && style.genres.includes(data.genre)) &&
      !(data.decade && style.decades.includes(data.decade))
    )
      return false;
    creators.add(p.curator);
    return true;
  });
  return withCommunityPicks(
    entries,
    hits,
    hits.slice(0, 4).map((p) => p.id),
  );
}

export function ExploreChannel({ id, section }: { id: string; section?: string }) {
  const { user } = useAuth();
  const { data, isError, isPending, isFetching, refetch } = useQuery(
    exploreQueryOptions(user?.id, id, section),
  );
  if (isPending) return <LoadingPlaylists />;
  if (isError)
    return (
      <StatePanel
        title="Couldn’t load Explore"
        role="alert"
        onRetry={() => refetch()}
        retrying={isFetching}
      />
    );
  if (!data || (section && !data.sections.length))
    return (
      <StatePanel title="No playlists here right now">
        <RouteLink to={explorePath()}>Explore</RouteLink>
      </StatePanel>
    );
  return <ChannelContent id={id} data={data} section={section} />;
}

function channelParent(id: string, data: ExploreData, expanded: boolean, pathname: string) {
  if (pathname === "/discover/playlists") return { parent: "Playlists", to: pathname };
  if (expanded) {
    const to = id.startsWith("playlist-")
      ? browsePlaylistPath("discovery", id.slice(9))
      : explorePath(id);
    return { parent: data.name, to };
  }
  if (id === "moods" || id === "scenes" || id === "labels") {
    return { parent: "Explore", to: explorePath() };
  }
  if (id.startsWith("mood-") || id.startsWith("moment-")) {
    return { parent: "Moods & Moments", to: explorePath("moods") };
  }
  return data.decade
    ? { parent: "Decades", to: explorePath("decades") }
    : { parent: "Genres", to: explorePath("genres") };
}

function ChannelContent({
  id,
  section,
  data,
}: {
  id: string;
  section?: string;
  data: ExploreData;
}) {
  const picks = useChannelPicks(data);
  const [params] = useSearchParams();
  const row = data.sections.find((s) => s.id === section);
  const title = row?.name ?? data.name;
  useDocumentTitle(title);
  const { pathname } = useLocation();
  const parent = channelParent(id, data, !!row, pathname);
  return (
    <div className="discover-home">
      <ExploreHeading title={title} {...parent} />
      {row ? (
        <PlaylistGrid key={id + section} playlists={row.id === "picks" ? picks : row.playlists} />
      ) : (
        <ChannelSections data={data} id={id} picks={picks} year={params.get("year")} />
      )}
    </div>
  );
}

const HUB_CHANNELS = new Set(["moods", "scenes", "labels"]);

function ChannelLead({
  id,
  lead,
  picks,
}: {
  id: string;
  lead: ExploreData["sections"][number] | undefined;
  picks: BrowseShelfPlaylist[];
}) {
  if (!lead) return null;
  if (id === "labels") return <PlaylistGrid key={id} playlists={picks} />;
  return (
    <DiscoverPlaylistSection
      title={lead.name}
      playlists={picks}
      viewAllTo={explorePath(id, "picks")}
    />
  );
}

function selectedDecadePlaylists(data: ExploreData, year: string | null) {
  if (!year || !data.genre) return undefined;
  return data.sections
    .find((s) => s.id === "decades")
    ?.playlists.filter((p) => p.id.startsWith(year + "s-"));
}

function ChannelSections({
  data,
  id,
  picks,
  year,
}: {
  data: ExploreData;
  id: string;
  picks: BrowseShelfPlaylist[];
  year: string | null;
}) {
  const lead = data.sections.find((s) => s.id === "picks");
  const isHub = HUB_CHANNELS.has(id);
  const exact = selectedDecadePlaylists(data, year);
  const remaining = data.sections.filter((s) => s !== lead && !(data.decade && s.id === "years"));
  return (
    <>
      {id === "moods" && data.moods.length > 0 && <TopicTiles topics={data.moods} />}
      {!!exact?.length && <DiscoverPlaylistSection title="Selected decade" playlists={exact} />}
      <ChannelLead id={id} lead={lead} picks={picks} />
      {!isHub && <ChannelArtists data={data} />}
      {data.decade && <EditorialRail data={data} id="years" category={id} />}
      {!isHub && <ChannelAlbums data={data} />}
      {remaining.map((s) => (
        <EditorialRail key={s.id} id={s.id} data={data} category={id} />
      ))}
      {id !== "moods" && (
        <Topics
          title="Keep exploring"
          topics={data.genres}
          more={explorePath("genres")}
          label="All genres"
        />
      )}
      <Topics
        title={data.decade ? "Other decades" : "Browse decades"}
        topics={data.decades.filter((d) => d.id !== id).slice(0, 6)}
        decades
        more={explorePath("decades")}
      />
    </>
  );
}
