import { FolderActions } from "../../components/FolderActions";
import { moveMenu, usePlaylistOrder } from "../../hooks/usePlaylistOrder";
import { playlistGroups, type SidebarFolder } from "../../utils/sidebarFolders";
import "./PlaylistFolders.css";
import { GUEST } from "../../utils/server.ts";
import { usePlaylistArtwork } from "../../hooks/usePlaylistArtwork.ts";
import { lazy, Suspense, useEffect, useState, type ComponentProps } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import {
  ArrowDownAZ,
  ArrowUpZA,
  Folder,
  ChevronDown,
  ChevronRight,
  MoreVertical,
  Plus,
  Upload,
} from "../../components/icons";
import { Select } from "../../components/Select";
import TooltipButton from "../../components/TooltipButton";
import { SkeletonLibraryGrid, SkeletonStatus } from "../../components/Skeletons";
import { LibraryItemMenu } from "../../components/LibraryItemMenu";
import { useAuth } from "../../contexts/AuthContext";
import { useToast } from "../../contexts/ToastContext";
import { usePlaylistCreation } from "../../hooks/usePlaylistCreation";
import { useDocumentTitle } from "../../hooks/useDocumentTitle";
import { usePluginActions } from "../../hooks/usePluginActions.ts";
import { LibraryPlaylistCard } from "../../components/PlaylistCard";
import { useCatalogPlayback } from "../../hooks/useCatalogPlayback";
import { getStaticPlaylistTrackCount, type StaticPlaylist } from "../../utils/playlistStats";
import { formatTrackTotal } from "./playlistPageUtils";
import { usePlaylistStatus } from "./usePlaylistStatus";
import { useHiddenPlaylistTracks } from "../../contexts/PlaylistBulkActions.ts";
import { playlistPath } from "../../navigation/playlistPaths";
import { routeStateOf } from "../../navigation/routeState.ts";
import {
  PLAYLIST_SORT_OPTIONS,
  readPlaylistSort,
  sortPlaylists,
  type PlaylistSort,
  type SortDirection,
} from "../../utils/playlistOrder.ts";

const FolderEditor = lazy(() => import("../../components/SidebarFolderEditor"));

type ImportRequest = Pick<ComponentProps<typeof PlaylistImportModal>, "initialShareUrl">;

const PlaylistImportModal = lazy(() =>
  import("./import/PlaylistImportModal.tsx").then((m) => ({ default: m.PlaylistImportModal })),
);

export default function PlaylistsPage() {
  useDocumentTitle("Playlists");
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { user } = useAuth();
  const creation = usePlaylistCreation((id) =>
    navigate(playlistPath(id), { state: { created: true } }),
  );
  const { showSuccess, showError } = useToast();
  const pluginActions = usePluginActions()("playlists", {});
  const { status, loading, error, fetchStatus, getPlaylistStats, staticPlaylists } =
    usePlaylistStatus();
  const hiddenTracks = useHiddenPlaylistTracks();
  const playbackFor = useCatalogPlayback();
  const { artworkUrlFor } = usePlaylistArtwork();
  const [importRequest, setImportRequest] = useState<ImportRequest | null>(null);
  const { sort, direction } = readPlaylistSort(searchParams);
  const sortedPlaylists = sortPlaylists(staticPlaylists, sort, direction);

  const { order, folders, canGroup, saveOrder } = usePlaylistOrder();
  const [draft, setDraft] = useState<SidebarFolder | null>(null);
  const [showLoose, setShowLoose] = useState<boolean>();
  const [flat, setFlat] = useState(false);
  const createFolder = (ids: string[]) => setDraft({ name: "", ids, collapsed: false });
  const saveFolders = (next: SidebarFolder[]) => saveOrder(order, next);
  const hasFolders = folders.length > 0;
  const grouped = hasFolders && !flat;

  const updateSort = (next: { sort?: PlaylistSort; dir?: "asc" | "desc" }) =>
    setSearchParams(
      (params) => {
        if (next.sort) {
          params.set("sort", next.sort);
          params.delete("dir");
        }
        if (next.dir) params.set("dir", next.dir);
        return params;
      },
      { replace: true },
    );

  const [handledRouteState, setHandledRouteState] = useState<unknown>(null);
  const { openImport, shareUrl } = routeStateOf(location.state);
  if (!GUEST && openImport && handledRouteState !== location.state) {
    setHandledRouteState(location.state);
    setImportRequest(typeof shareUrl === "string" ? { initialShareUrl: shareUrl } : {});
  }

  useEffect(() => {
    if (!openImport) return;
    navigate(location.pathname, { replace: true, state: {} });
  }, [location.pathname, openImport, navigate]);

  const describePlaylist = (playlist: StaticPlaylist) => {
    const hiddenCount = hiddenTracks.get(playlist.id)?.size || 0;
    const parts = [
      ...(playlist.importSource?.provider === "smart" ? ["Smart playlist"] : []),
      formatTrackTotal(
        Math.max(
          0,
          getStaticPlaylistTrackCount(playlist, getPlaylistStats(playlist.id)) - hiddenCount,
        ),
      ),
    ];
    if (
      playlist.ownerUsername &&
      (user?.role === "admin" || playlist.ownerUsername !== user?.username)
    ) {
      parts.unshift(playlist.ownerUsername);
    }
    return parts.join(" · ");
  };

  const renderCreateMenu = () => (
    <LibraryItemMenu
      label="Playlist"
      triggerLabel="Create playlist"
      contextMenu={false}
      triggerIcon={
        <>
          <Plus aria-hidden="true" />
          <MoreVertical aria-hidden="true" />
        </>
      }
      menuLabel="Create playlist"
      items={[
        ...creation.items,
        ...(!GUEST
          ? [
              {
                id: "import",
                label: "Import playlist",
                icon: Upload,
                onSelect: () => setImportRequest({}),
              },
            ]
          : []),
        ...(canGroup && status
          ? [
              {
                id: "folder",
                label: "New folder",
                icon: Folder,
                closeBeforeSelect: true,
                onSelect: () => createFolder([]),
              },
            ]
          : []),
        ...pluginActions,
      ]}
    />
  );

  const renderPlaylists = () => {
    const grid = (items: StaticPlaylist[], label: string) => (
      <div className="native-library-grid" role="list" aria-label={label}>
        {items.map((playlist) => (
          <div key={playlist.id} role="listitem">
            <LibraryPlaylistCard
              playlist={playlist}
              move={
                canGroup ? moveMenu(playlist.id, folders, saveFolders, createFolder) : undefined
              }
              stats={getPlaylistStats(playlist.id)}
              playbackFor={playbackFor}
              artworkUrl={artworkUrlFor(playlist.id)}
              detail={describePlaylist(playlist)}
            />
          </div>
        ))}
      </div>
    );

    if (!grouped) return grid(sortedPlaylists, "Playlists");
    const { groups, loose } = playlistGroups(sortedPlaylists, folders);
    const expanded = showLoose ?? loose.length <= 4;
    const LooseChevron = expanded ? ChevronDown : ChevronRight;
    return (
      <div className="playlist-folders">
        {loose.length > 0 && (
          <section>
            <h2>
              <button
                type="button"
                className="playlist-folders__heading"
                aria-expanded={expanded}
                onClick={() => setShowLoose(!expanded)}
              >
                <LooseChevron aria-hidden="true" />
                <span>Unfiled</span>
                <small>{loose.length}</small>
              </button>
            </h2>
            {expanded && grid(loose, "Unfiled")}
          </section>
        )}
        {groups.map(({ folder, items }) => {
          const Chevron = folder.collapsed ? ChevronRight : ChevronDown;
          return (
            <section key={folder.name}>
              <div className="playlist-folders__row" data-library-menu-target>
                <h2>
                  <button
                    type="button"
                    className="playlist-folders__heading"
                    aria-expanded={!folder.collapsed}
                    onClick={() =>
                      saveFolders(
                        folders.map((f) =>
                          f === folder ? { ...folder, collapsed: !folder.collapsed } : f,
                        ),
                      )
                    }
                  >
                    <Chevron aria-hidden="true" />
                    <Folder aria-hidden="true" />
                    <span>{folder.name}</span>
                    <small>{items.length}</small>
                  </button>
                </h2>
                <FolderActions
                  folder={folder}
                  onEdit={() => setDraft(folder)}
                  onDelete={() => saveFolders(folders.filter((f) => f !== folder))}
                />
              </div>
              {!folder.collapsed &&
                (items.length ? (
                  grid(items, folder.name)
                ) : (
                  <button type="button" className="btn btn-ghost" onClick={() => setDraft(folder)}>
                    Add playlists
                  </button>
                ))}
            </section>
          );
        })}
      </div>
    );
  };

  const renderContent = () => {
    if (loading && !status) {
      return (
        <SkeletonStatus label="Loading playlists">
          <SkeletonLibraryGrid kind="playlist" count={8} />
        </SkeletonStatus>
      );
    }
    if (error && !status) {
      return (
        <div className="native-library-state" role="alert">
          <strong>Could not load playlists.</strong>
          <button type="button" className="native-library-state__action" onClick={fetchStatus}>
            Retry
          </button>
        </div>
      );
    }
    if (staticPlaylists.length === 0 && !grouped) {
      return (
        <div className="native-library-state">
          <strong>No playlists yet</strong>
          <span>
            {GUEST ? "Playlists are saved in this browser." : "Create or import a playlist."}
          </span>
          <div className="playlists-page__empty-actions">
            {creation.items.map(({ id, label, icon: Icon, onSelect }) => (
              <button
                key={id}
                type="button"
                className={id === "new" ? "btn btn-primary" : "btn btn-secondary"}
                onClick={onSelect}
              >
                <Icon aria-hidden="true" />
                {label}
              </button>
            ))}
            {!GUEST && (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setImportRequest({})}
              >
                <Upload aria-hidden="true" />
                Import playlist
              </button>
            )}
          </div>
        </div>
      );
    }
    return renderPlaylists();
  };

  return (
    <div className="library-page native-library-page playlist-page">
      <header className="native-library-header">
        <div className="native-library-title-row">
          <div className="native-library-title">
            <h1 className="page-title">Playlists</h1>
          </div>
          <div className="native-library-header-actions">{renderCreateMenu()}</div>
        </div>
        {staticPlaylists.length > 1 || hasFolders ? (
          <PlaylistToolbar
            sort={sort}
            direction={direction}
            updateSort={updateSort}
            hasFolders={hasFolders}
            grouped={grouped}
            toggle={() => setFlat(!flat)}
          />
        ) : null}
      </header>
      <div className="native-library-content">{renderContent()}</div>
      {creation.dialog}
      {draft && status && (
        <Suspense fallback={null}>
          <FolderEditor
            draft={draft}
            folders={folders}
            status={status}
            onSave={saveFolders}
            onClose={() => setDraft(null)}
          />
        </Suspense>
      )}
      {importRequest ? (
        <Suspense fallback={null}>
          <PlaylistImportModal
            {...importRequest}
            onClose={() => setImportRequest(null)}
            onImported={fetchStatus}
            showError={showError}
            showSuccess={showSuccess}
            existingPlaylistNames={staticPlaylists.map((playlist) => playlist.name)}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

function PlaylistToolbar({
  sort,
  direction,
  updateSort,
  hasFolders,
  grouped,
  toggle,
}: {
  sort: PlaylistSort;
  direction: SortDirection;
  updateSort: (next: { sort?: PlaylistSort; dir?: SortDirection }) => void;
  hasFolders: boolean;
  grouped: boolean;
  toggle: () => void;
}) {
  return (
    <div className="native-library-toolbar">
      <div className="native-library-sort">
        <Select
          className=""
          value={sort}
          onChange={(value) => updateSort({ sort: value })}
          aria-label="Sort playlists"
          options={PLAYLIST_SORT_OPTIONS}
        />
      </div>
      <span className="native-library-toolbar-divider" aria-hidden="true" />
      <TooltipButton
        className="native-library-icon-button"
        onClick={() => updateSort({ dir: direction === "asc" ? "desc" : "asc" })}
        label={direction === "asc" ? "Descending" : "Ascending"}
        aria-label={direction === "asc" ? "Sort descending" : "Sort ascending"}
      >
        {direction === "asc" ? (
          <ArrowDownAZ aria-hidden="true" />
        ) : (
          <ArrowUpZA aria-hidden="true" />
        )}
      </TooltipButton>
      {hasFolders && (
        <button
          type="button"
          className="btn btn-ghost playlist-folders__switch"
          aria-pressed={grouped}
          onClick={toggle}
        >
          <Folder aria-hidden="true" />
          Folders
        </button>
      )}
    </div>
  );
}
