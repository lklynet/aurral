import { queryOptions, useQuery } from "@tanstack/react-query";
import { Navigate, useSearchParams, type To } from "react-router";
import type { ReactNode } from "react";
import { favoriteFilter } from "../../../lib/favoriteFilter.ts";
import { catalogIdentity } from "../../../lib/catalogFavorite.ts";
import { FavoriteButton } from "../components/FavoriteButton";
import { groupMenuItems, LibraryItemMenu } from "../components/LibraryItemMenu";
import { ChevronDown, Grid3X3, List, Play, Pause, SoundWave, Stop } from "../components/icons";
import RouteLink from "../components/RouteLink";
import Pagination from "../components/Pagination";
import { SkeletonLibraryGrid, SkeletonTrackList } from "../components/Skeletons";
import { useAuth } from "../contexts/AuthContext";
import { useCollectionTint } from "../hooks/useCollectionTint";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useCatalogFavoriteChange, type CatalogFavorite } from "../hooks/useCatalogFavorites";
import { queryKeys } from "../queryClient";
import { fetchFavoritePage } from "../utils/api/endpoints/library";
import {
  normalizeLibraryPages,
  type LibraryArtist,
  type LibraryAlbum,
  type LibraryTrack,
} from "../utils/libraryPageData";
import { favoriteIdsFromPages, LIBRARY_PAGE_SIZE } from "../utils/libraryViewQuery";
import {
  Cover,
  EmptyState,
  useFriendLibrariesRefresh,
  useLibraryViewData,
} from "./library/libraryShared";
import { useLibraryActions, type LibraryActions } from "./library/useLibraryActions";
import { favoriteLink, catalogArtwork, CatalogMenu } from "./library/CatalogFavorites";
import { previewId, useDiscoverPreview } from "./useDiscoverPreview";
import "./FavoritesPage.css";

type Filter = ReturnType<typeof favoriteFilter>;
type Result = Awaited<ReturnType<typeof loadFavorites>>;

async function loadFavorites(
  type: Filter,
  page: number,
  direction: "asc" | "desc",
  signal: AbortSignal,
) {
  const { pages, ...result } = await fetchFavoritePage(
    { type, page: String(page), pageSize: String(LIBRARY_PAGE_SIZE), direction },
    signal,
  );
  return {
    ...result,
    library: normalizeLibraryPages(pages),
    favoriteIds: favoriteIdsFromPages(pages),
  };
}

type RowProps = {
  name: string;
  detail: ReactNode;
  artwork?: string | null;
  round?: boolean;
  link: { to: To; state?: unknown };
  onPlay?: () => void;
  playing?: boolean;
  preview?: boolean;
  loading?: boolean;
  onRemove: () => void;
  pending: boolean;
  menu: ReactNode;
};
function Row({
  name,
  detail,
  artwork,
  round,
  link,
  onPlay,
  playing,
  preview,
  loading,
  onRemove,
  pending,
  menu,
}: RowProps) {
  const start = preview ? { Icon: SoundWave, label: "Preview" } : { Icon: Play, label: "Play" };
  const stop = preview ? { Icon: Stop, label: "Stop preview" } : { Icon: Pause, label: "Pause" };
  const { Icon, label } = playing ? stop : start;
  return (
    <div className="favorite-row" data-library-menu-target data-artwork-scope>
      <RouteLink {...link} className="favorite-row__link">
        <span className={"favorite-row__art" + (round ? " is-round" : "")} data-artwork>
          <Cover src={artwork} label={name} compact round={round} loading="lazy" />
        </span>
        <span className="favorite-row__copy">
          <span>{name}</span>
          <span>{detail}</span>
        </span>
      </RouteLink>
      {onPlay && (
        <button
          type="button"
          className="favorite-row__play"
          aria-label={label + " " + name}
          onClick={onPlay}
          disabled={loading}
        >
          <Icon aria-hidden="true" />
          <span>{label}</span>
        </button>
      )}
      <FavoriteButton active pending={pending} onClick={onRemove} label={name} />
      {menu}
    </div>
  );
}

function artistRow(actions: LibraryActions, artist: LibraryArtist): RowProps {
  const name = artist.name || "Artist";
  const load = () => actions.loadArtistTracks(artist);
  const items = groupMenuItems(
    actions.collectionQueueItems(load, false, {
      seed: { artists: [{ id: String(artist.id) }] },
      label: name,
    }),
    [
      actions.collectionAddToPlaylistItem({
        key: "artist:" + artist.id,
        label: name,
        defaultName: name + " Picks",
        load,
      }),
      actions.shareMenuItem({ kind: "artist", entity: artist }),
      actions.artistMonitoringMenuItem(artist),
    ],
    actions.pluginMenuItems("artist", { artistId: artist.id }),
  );
  return {
    name,
    detail: "Artist",
    round: true,
    link: { to: actions.libraryArtistPath(artist) },
    artwork: artist.coverUrl,
    onPlay: () => actions.playCollection(load),
    pending: Boolean(actions.pendingFavorite),
    onRemove: () => actions.toggleFavorite("artist", artist),
    menu: <LibraryItemMenu label={name} items={items} onMenuOpen={actions.loadStaticPlaylists} />,
  };
}

function albumRow(actions: LibraryActions, album: LibraryAlbum): RowProps {
  const artist = actions.getArtistForAlbum(album);
  const name = album.title || "Album";
  const load = () => actions.loadAlbumCollection(album);
  const items = actions.albumMenuItems(album, artist, {
    queueItems: actions.collectionQueueItems(load, false, {
      seed: { albumIds: [String(album.id)] },
      label: name,
    }),
    addToPlaylistItem: actions.albumAddToPlaylistItem(album, load),
    monitoringItem: actions.albumMonitoringMenuItem(album),
  });
  return {
    name,
    detail: ["Album", album.albumArtist || artist?.name].filter(Boolean).join(" · "),
    link: { to: actions.libraryAlbumPath(album) },
    artwork: album.coverUrl,
    onPlay: () => actions.playCollection(load),
    pending: Boolean(actions.pendingFavorite),
    onRemove: () => actions.toggleFavorite("album", album),
    menu: <LibraryItemMenu label={name} items={items} onMenuOpen={actions.loadStaticPlaylists} />,
  };
}

function trackRow(actions: LibraryActions, track: LibraryTrack, tracks: LibraryTrack[]): RowProps {
  const row = actions.buildLibraryTrackRow(track, 0, tracks);
  return {
    name: row.title,
    detail: <>Track · {row.subtitle}</>,
    link: { to: row.album?.to || row.artist?.to || "/library/tracks" },
    artwork: row.cover?.src,
    onPlay: row.onPlay ?? undefined,
    playing: row.playing,
    pending: Boolean(actions.pendingFavorite),
    onRemove: () => actions.toggleFavorite("song", track),
    menu: row.menu && <LibraryItemMenu label={row.title} {...row.menu} />,
  };
}

function catalogRow(
  item: CatalogFavorite,
  preview: ReturnType<typeof useDiscoverPreview>,
  change: ReturnType<typeof useCatalogFavoriteChange>,
): RowProps {
  const current = preview.id === previewId(item);
  return {
    name: item.name,
    detail:
      item.kind === "album"
        ? "Album · " + item.artistName
        : { artist: "Artist", playlist: "Playlist" }[item.kind],
    link: favoriteLink(item),
    artwork: catalogArtwork(item),
    round: item.kind === "artist",
    preview: true,
    playing: current && !preview.loading,
    loading: current && preview.loading,
    onPlay: preview.available ? () => preview.toggle(item) : undefined,
    pending: change.isPending,
    onRemove: () => change.mutate({ item, starred: false }),
    menu: <CatalogMenu item={item} />,
  };
}

function useFavoriteRows(
  data: Result | undefined,
  actions: LibraryActions,
  tracks: LibraryTrack[],
) {
  const preview = useDiscoverPreview();
  const change = useCatalogFavoriteChange();
  const byId = new Map(tracks.map((track) => [track.id, track]));
  const rows: { key: string; props: RowProps }[] = [];
  for (const entry of data?.entries ?? []) {
    if (entry.kind === "catalog") {
      rows.push({
        key: catalogIdentity(entry.item),
        props: catalogRow(entry.item, preview, change),
      });
      continue;
    }
    const key = entry.kind + ":" + entry.id;
    if (entry.kind === "artists") {
      const artist = actions.artistsById.get(String(entry.id));
      if (artist) rows.push({ key, props: artistRow(actions, artist) });
    } else if (entry.kind === "albums") {
      const album = actions.albumsById.get(String(entry.id));
      if (album) rows.push({ key, props: albumRow(actions, album) });
    } else {
      const track = byId.get(entry.id);
      if (track) rows.push({ key, props: trackRow(actions, track, tracks) });
    }
  }
  return rows;
}

function useFavoritesView() {
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const type = favoriteFilter(params);
  const grid = params.get("view") === "grid";
  const direction: keyof typeof sortLabels = params.get("dir") === "desc" ? "desc" : "asc";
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
    queryFn: ({ signal }) => loadFavorites(type, page, direction, signal),
  });
  const query = useQuery(options);
  const view = useLibraryViewData(query.data, false);
  const actions = useLibraryActions({ libraryQueryKey: options.queryKey, ...view });
  const rows = useFavoriteRows(query.data, actions, view.library.tracks);

  function search(nextPage: number, order: keyof typeof sortLabels = direction, showGrid = grid) {
    const next = new URLSearchParams(params);
    if (nextPage === 1) next.delete("page");
    else next.set("page", String(nextPage));
    if (order === "desc") next.set("dir", order);
    else next.delete("dir");
    if (showGrid) next.set("view", "grid");
    else next.delete("view");
    return next;
  }
  return { query, actions, rows, type, page, direction, grid, search, setParams };
}

function FavoritesContent({ query, rows, type, grid }: ReturnType<typeof useFavoritesView>) {
  if (query.isPending) return grid ? <SkeletonLibraryGrid /> : <SkeletonTrackList count={8} />;
  if (query.isError)
    return (
      <EmptyState
        title="Couldn’t load favorites"
        message={
          <button type="button" className="btn btn-secondary" onClick={() => query.refetch()}>
            Try again
          </button>
        }
      />
    );
  if (!rows.length)
    return (
      <EmptyState
        title={type === "all" ? "No favorites" : "No favorite " + type}
        message="Favorite music to find it here."
      />
    );
  const items = rows.map(({ key, props }) => <Row key={key} {...props} />);
  return grid ? <div className="native-library-grid favorites-grid">{items}</div> : items;
}

const sortLabels = { asc: "Newest first", desc: "Oldest first" };

function FavoritesHeader({
  query: { data },
  actions,
  direction,
  grid,
  page,
  setParams,
  search,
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
      onSelect: () => setParams(search(1, value), { replace: true }),
    })),
    [
      { id: "grid", label: "Grid", icon: Grid3X3 },
      { id: "list", label: "List", icon: List },
    ].map((item) => ({
      ...item,
      radio: true,
      selected: layout === item.id,
      onSelect: () => setParams(search(page, direction, item.id === "grid"), { replace: true }),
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
        <button type="button" className="btn btn-primary" onClick={play}>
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
  const tint = useCollectionTint(rows[0]?.props.artwork);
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
