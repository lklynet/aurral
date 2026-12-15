import { usePlaylistArtwork } from "../../hooks/usePlaylistArtwork.ts";
import { lazy, Suspense, useEffect, useState, type ComponentProps } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import {
  ArrowDownAZ,
  ArrowUpZA,
  ListMusic,
  MoreVertical,
  Plus,
  SlidersHorizontal,
  Upload,
} from "../../components/icons";
import { Select } from "../../components/Select";
import TooltipButton from "../../components/TooltipButton";
import { SkeletonLibraryGrid, SkeletonStatus } from "../../components/Skeletons";
import { LibraryItemMenu } from "../../components/LibraryItemMenu";
import { useAuth } from "../../contexts/AuthContext";
import { useToast } from "../../contexts/ToastContext";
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
} from "../../utils/playlistOrder.ts";

type ImportRequest = Pick<ComponentProps<typeof PlaylistImportModal>, "initialShareUrl">;

const SmartPlaylistEditor = lazy(() => import("./smart/SmartPlaylistEditor"));
const CreatePlaylistModal = lazy(() => import("../../components/CreatePlaylistModal"));
const PlaylistImportModal = lazy(() =>
  import("./import/PlaylistImportModal.tsx").then((m) => ({ default: m.PlaylistImportModal })),
);

export default function PlaylistsPage() {
  useDocumentTitle("Playlists");
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { user, hasFeature } = useAuth();
  const [smart, setSmart] = useState(false);
  const canCreateSmart = hasFeature("smartPlaylists");
  const { showSuccess, showError } = useToast();
  const pluginActions = usePluginActions()("playlists", {});
  const { status, loading, error, fetchStatus, getPlaylistStats, staticPlaylists } =
    usePlaylistStatus();
  const hiddenTracks = useHiddenPlaylistTracks();
  const playbackFor = useCatalogPlayback();
  const { artworkUrlFor } = usePlaylistArtwork();
  const [importRequest, setImportRequest] = useState<ImportRequest | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const { sort, direction } = readPlaylistSort(searchParams);
  const sortedPlaylists = sortPlaylists(staticPlaylists, sort, direction);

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
  if (openImport && handledRouteState !== location.state) {
    setHandledRouteState(location.state);
    setImportRequest(typeof shareUrl === "string" ? { initialShareUrl: shareUrl } : {});
  }

  useEffect(() => {
    if (!openImport) return;
    navigate(location.pathname, { replace: true, state: {} });
  }, [location.pathname, openImport, navigate]);

  const openCreate = () => setCreateOpen(true);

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
    if (staticPlaylists.length === 0) {
      return (
        <div className="native-library-state">
          <strong>No playlists yet</strong>
          <span>Create or import a playlist.</span>
          <div className="playlists-page__empty-actions">
            <button type="button" className="btn btn-primary" onClick={openCreate}>
              <ListMusic aria-hidden="true" />
              New playlist
            </button>
            {canCreateSmart && (
              <button type="button" className="btn btn-secondary" onClick={() => setSmart(true)}>
                <SlidersHorizontal />
                New smart playlist
              </button>
            )}
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setImportRequest({})}
            >
              <Upload aria-hidden="true" />
              Import playlist
            </button>
          </div>
        </div>
      );
    }
    return (
      <div className="native-library-grid" role="list" aria-label="Playlists">
        {sortedPlaylists.map((playlist) => (
          <div key={playlist.id} role="listitem">
            <LibraryPlaylistCard
              playlist={playlist}
              stats={getPlaylistStats(playlist.id)}
              playbackFor={playbackFor}
              artworkUrl={artworkUrlFor(playlist.id)}
              detail={describePlaylist(playlist)}
            />
          </div>
        ))}
      </div>
    );
  };

  return (
    <div className="library-page native-library-page playlist-page">
      <header className="native-library-header">
        <div className="native-library-title-row">
          <div className="native-library-title">
            <h1 className="page-title">Playlists</h1>
          </div>
          <div className="native-library-header-actions">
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
                { id: "new", label: "New playlist", icon: ListMusic, onSelect: openCreate },
                ...(canCreateSmart
                  ? [
                      {
                        id: "smart",
                        label: "New smart playlist",
                        icon: SlidersHorizontal,
                        onSelect: () => setSmart(true),
                      },
                    ]
                  : []),
                {
                  id: "import",
                  label: "Import playlist",
                  icon: Upload,
                  onSelect: () => setImportRequest({}),
                },
                ...pluginActions,
              ]}
            />
          </div>
        </div>
        {staticPlaylists.length > 1 ? (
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
          </div>
        ) : null}
      </header>
      <div className="native-library-content">{renderContent()}</div>
      {smart && (
        <Suspense fallback={null}>
          <SmartPlaylistEditor
            onClose={() => setSmart(false)}
            onSaved={(id) => navigate(playlistPath(id), { state: { created: true } })}
          />
        </Suspense>
      )}
      {createOpen ? (
        <Suspense fallback={null}>
          <CreatePlaylistModal
            onClose={() => setCreateOpen(false)}
            onCreated={(id) => navigate(playlistPath(id), { state: { created: true } })}
          />
        </Suspense>
      ) : null}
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
