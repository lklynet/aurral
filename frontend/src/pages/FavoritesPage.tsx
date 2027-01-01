import { queryOptions, useQuery } from "@tanstack/react-query";
import { Navigate, useSearchParams } from "react-router";
import { Fragment, type ReactNode } from "react";
import { favoriteFilter } from "../../../lib/favoriteFilter.ts";
import { catalogIdentity } from "../../../lib/catalogIdentity.ts";
import { groupMenuItems, LibraryItemMenu } from "../components/LibraryItemMenu";
import { ChevronDown, Grid3X3, List, Play } from "../components/icons";
import StatePanel from "../components/StatePanel";
import RouteLink from "../components/RouteLink";
import Pagination from "../components/Pagination";
import { SkeletonLibraryGrid, SkeletonTrackList } from "../components/Skeletons";
import { useAuth } from "../contexts/AuthContext";
import { useCollectionTint } from "../hooks/useCollectionTint";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { queryKeys } from "../queryClient";
import { fetchFavoritePage } from "../utils/api/endpoints/library";
import { normalizeLibraryPages, type LibraryTrack } from "../utils/libraryPageData";
import {
  favoriteIdsFromPages,
  favoriteListParams,
  LIBRARY_PAGE_SIZE,
  rememberLibraryChoice,
} from "../utils/libraryViewQuery";
import { useFriendLibrariesRefresh, useLibraryViewData } from "./library/libraryShared";
import { useLibraryActions, type LibraryActions } from "./library/useLibraryActions";
import { CatalogFavoriteCard, catalogArtwork } from "./library/CatalogFavorites";
import { LibraryAlbumCard, LibraryArtistCard } from "./library/LibraryCards";
import { TrackCard } from "../components/TrackCard";
import { useSyncedPlaylists } from "./usePlaylistShelf";
import { useCatalogPlayback } from "../hooks/useCatalogPlayback";
import "./FavoritesPage.css";

type Filter = ReturnType<typeof favoriteFilter>;
type Result = Awaited<ReturnType<typeof loadFavorites>>;

async function loadFavorites(
  type: Filter,
  page: number,
  direction: "asc" | "desc",
  songs: boolean,
  signal: AbortSignal,
) {
  const { pages, ...result } = await fetchFavoritePage(
    {
      type,
      page: String(page),
      pageSize: String(LIBRARY_PAGE_SIZE),
      direction,
      songs: songs ? "1" : undefined,
    },
    signal,
  );
  return {
    ...result,
    library: normalizeLibraryPages(pages),
    favoriteIds: favoriteIdsFromPages(pages),
  };
}

function FavoriteTrack({
  actions,
  track,
  tracks,
  list,
}: {
  actions: LibraryActions;
  track: LibraryTrack;
  tracks: LibraryTrack[];
  list: boolean;
}) {
  return <TrackCard list={list} track={actions.buildLibraryTrackRow(track, 0, tracks)} />;
}

function useFavoriteRows(
  data: Result | undefined,
  actions: LibraryActions,
  tracks: LibraryTrack[],
  row: boolean,
) {
  const playbackFor = useCatalogPlayback();
  const { findSynced } = useSyncedPlaylists();
  const byId = new Map(tracks.map((track) => [track.id, track]));
  const rows: { key: string; artwork?: string | null; content: ReactNode }[] = [];
  for (const entry of data?.entries ?? []) {
    if (entry.kind === "catalog") {
      const { item } = entry;
      rows.push({
        key: catalogIdentity(item),
        artwork: catalogArtwork(item),
        content: (
          <CatalogFavoriteCard
            item={item}
            playbackFor={playbackFor}
            row={row}
            synced={item.kind === "playlist" ? findSynced(item) : undefined}
          />
        ),
      });
      continue;
    }
    const key = entry.kind + ":" + entry.id;
    if (entry.kind === "artists") {
      const artist = actions.artistsById.get(String(entry.id));
      if (artist)
        rows.push({
          key,
          artwork: artist.coverUrl,
          content: (
            <LibraryArtistCard
              artist={artist}
              playbackFor={playbackFor}
              actions={actions}
              row={row}
              detail="Artist"
            />
          ),
        });
    } else if (entry.kind === "albums") {
      const album = actions.albumsById.get(String(entry.id));
      if (album)
        rows.push({
          key,
          artwork: album.coverUrl,
          content: (
            <LibraryAlbumCard
              album={album}
              playbackFor={playbackFor}
              actions={actions}
              row={row}
              detail={["Album", album.albumArtist].filter(Boolean).join(" · ")}
            />
          ),
        });
    } else {
      const track = byId.get(entry.id);
      if (track)
        rows.push({
          key,
          artwork: track.artworkUrl,
          content: <FavoriteTrack actions={actions} track={track} tracks={tracks} list={row} />,
        });
    }
  }
  return rows;
}

function useFavoritesView() {
  const { user, hasFeature } = useAuth();
  const [params, setParams] = useSearchParams();
  const type = favoriteFilter(params);
  const { grid, direction } = favoriteListParams(params, user?.id);
  const page = Math.max(1, Number.parseInt(params.get("page") || "1", 10) || 1);
  const queryKey = queryKeys.libraryView({
    section: "favorites",
    type,
    pageIndex: page,
    direction,
    userId: user?.id,
  });
  const options = queryOptions({
    queryKey,
    queryFn: ({ signal }) =>
      loadFavorites(type, page, direction, hasFeature("songFavorites"), signal),
  });
  const query = useQuery(options);
  const view = useLibraryViewData(query.data, false);
  const actions = useLibraryActions({ libraryQueryKey: options.queryKey, ...view });
  const rows = useFavoriteRows(query.data, actions, view.library.tracks, !grid);

  function search(nextPage: number) {
    const next = new URLSearchParams(params);
    if (nextPage === 1) next.delete("page");
    else next.set("page", String(nextPage));
    return next;
  }

  function changeChoice(
    ...[key, value]: ["dir", keyof typeof sortLabels] | ["view", "grid" | "list"]
  ) {
    const next = search(key === "dir" ? 1 : page);
    if (value === "asc" || value === "list") next.delete(key);
    else next.set(key, value);
    rememberLibraryChoice(user?.id, key, "favorites", value);
    setParams(next, { replace: true, flushSync: true });
  }

  return { query, actions, rows, type, page, direction, grid, search, setParams, changeChoice };
}

function FavoritesContent({ query, rows, type, grid }: ReturnType<typeof useFavoritesView>) {
  if (query.isPending) return grid ? <SkeletonLibraryGrid /> : <SkeletonTrackList count={8} />;
  if (query.isError)
    return (
      <StatePanel
        title="Couldn’t load favorites"
        onRetry={() => query.refetch()}
        retrying={query.isFetching}
      />
    );
  if (!rows.length)
    return (
      <StatePanel
        title={type === "all" ? "No favorites" : "No favorite " + type}
        message="Favorite music to find it here."
      >
        <RouteLink to="/" className="btn btn-primary">
          Start discovering
        </RouteLink>
      </StatePanel>
    );
  const items = rows.map(({ key, content }) => <Fragment key={key}>{content}</Fragment>);
  return grid ? <div className="catalog-grid">{items}</div> : items;
}

const sortLabels = { asc: "Newest first", desc: "Oldest first" };

const layouts = [
  { id: "grid", label: "Grid", icon: Grid3X3 },
  { id: "list", label: "List", icon: List },
] as const;

function FavoritesHeader({
  query: { data },
  actions,
  direction,
  grid,
  changeChoice,
}: ReturnType<typeof useFavoritesView>) {
  const ViewIcon = grid ? Grid3X3 : List;
  const order = sortLabels[direction];
  const layout = grid ? "grid" : "list";
  const items = groupMenuItems(
    (["asc", "desc"] as const).map((value) => ({
      id: value,
      label: sortLabels[value],
      radio: true,
      selected: direction === value,
      onSelect: () => changeChoice("dir", value),
    })),
    layouts.map((item) => ({
      ...item,
      radio: true,
      selected: layout === item.id,
      onSelect: () => changeChoice("view", item.id),
    })),
  );
  const play = () =>
    actions.playLibraryQueue(
      { favorite: true, sort: "favorited", direction, partial: true },
      { label: "Favorite tracks" },
    );
  return (
    <header className="favorites-page__header">
      <h1 className="page-title">Favorites</h1>
      {Boolean(data?.trackTotal) && (
        <button type="button" className="native-library-page-play" onClick={play}>
          <Play aria-hidden="true" />
          Play tracks
        </button>
      )}
      {Boolean(data?.total) && (
        <LibraryItemMenu
          label="Favorites"
          triggerClassName="favorites-page__sort"
          triggerLabel={`Sort and view, ${order}, ${layout}`}
          triggerIcon={
            <>
              <ViewIcon aria-hidden="true" />
              <span>{order}</span>
              <ChevronDown aria-hidden="true" />
            </>
          }
          contextMenu={false}
          items={items}
        />
      )}
    </header>
  );
}

export default function FavoritesPage() {
  useDocumentTitle("Favorites");
  useFriendLibrariesRefresh();
  const view = useFavoritesView();
  const {
    query: { data },
    actions,
    rows,
    page,
    search,
    setParams,
  } = view;
  const tint = useCollectionTint(rows[0]?.artwork);
  const style = tint ? { "--collection-tint": tint } : undefined;
  const pageCount = Math.max(1, Math.ceil((data?.total ?? 0) / LIBRARY_PAGE_SIZE));
  if (data && page > pageCount)
    return (
      <Navigate replace to={{ pathname: "/favorites", search: search(pageCount).toString() }} />
    );
  return (
    <div className="favorites-page" style={style}>
      <FavoritesHeader {...view} />
      <FavoritesContent {...view} />
      {pageCount > 1 && (
        <Pagination
          label="Favorites pages"
          page={page}
          pageCount={pageCount}
          onChange={(value) => setParams(search(value))}
        />
      )}
      {actions.renderModals()}
    </div>
  );
}
