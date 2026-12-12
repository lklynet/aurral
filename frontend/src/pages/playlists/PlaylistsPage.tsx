import { usePlaylistArtwork } from "../../hooks/usePlaylistArtwork.ts";
import { lazy, Suspense, useEffect, useState, type ComponentProps } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import RouteLink from "../../components/RouteLink";
import {
  ArrowDownAZ,
  ArrowUpZA,
  ListMusic,
  MoreVertical,
  Plus,
  Upload,
} from "../../components/icons";
import { Select } from "../../components/Select";
import TooltipButton from "../../components/TooltipButton";
import { SkeletonLibraryGrid, SkeletonStatus } from "../../components/Skeletons";
import Tooltip from "../../components/Tooltip";
import { LibraryItemMenu } from "../../components/LibraryItemMenu";
import { CreatePlaylistModal } from "../../components/PlaylistModals";
import { useAuth } from "../../contexts/AuthContext";
import { useToast } from "../../contexts/ToastContext";
import { useDocumentTitle } from "../../hooks/useDocumentTitle";
import { usePluginActions } from "../../hooks/usePluginActions.ts";
import { parseResponse } from "hono/client";
import { staticPlaylistsClient } from "../../utils/api/clients/staticPlaylists.ts";
import { PlaylistArtworkThumb } from "../../components/PlaylistArtworkThumb.tsx";
import { getStaticPlaylistTrackCount, type StaticPlaylist } from "../../utils/playlistStats";
import {
  formatTrackTotal,
  getImportedProviderLabel,
  getImportedProviderLogo,
} from "./playlistPageUtils";
import { usePlaylistStatus } from "./usePlaylistStatus";
import { useHiddenPlaylistTracks } from "../../contexts/PlaylistBulkActions.ts";
import { playlistPath } from "../../navigation/playlistPaths";
import { getApiErrorMessage } from "../../utils/api/errors.ts";
import { routeStateOf } from "../../navigation/routeState.ts";
import { normalizeNameKey, reserveUniqueName } from "../../utils/staticPlaylists.ts";
import {
  PLAYLIST_SORT_OPTIONS,
  readPlaylistSort,
  sortPlaylists,
  type PlaylistSort,
} from "../../utils/playlistOrder.ts";

type ImportRequest = Pick<ComponentProps<typeof PlaylistImportModal>, "initialShareUrl">;

const PlaylistImportModal = lazy(() =>
  import("./import/PlaylistImportModal.tsx").then((m) => ({ default: m.PlaylistImportModal })),
);

function SyncedBadge({ importSource }: { importSource: StaticPlaylist["importSource"] }) {
  if (importSource?.syncEnabled !== true) return null;
  const logo = getImportedProviderLogo(importSource.provider);
  if (!logo) return null;
  const label = `Synced from ${getImportedProviderLabel(importSource.provider)}`;
  return (
    <Tooltip content={label}>
      <span className="playlists-page__synced" role="img" aria-label={label} tabIndex={0}>
        <img className="playlists-page__synced-logo" src={logo} alt="" aria-hidden="true" />
      </span>
    </Tooltip>
  );
}

export default function PlaylistsPage() {
  useDocumentTitle("Playlists");
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { user } = useAuth();
  const { showSuccess, showError } = useToast();
  const pluginActions = usePluginActions()("playlists", {});
  const { status, loading, error, fetchStatus, getPlaylistStats, staticPlaylists } =
    usePlaylistStatus();
  const hiddenTracks = useHiddenPlaylistTracks();
  const { artworkUrlFor } = usePlaylistArtwork();
  const [importRequest, setImportRequest] = useState<ImportRequest | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");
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

  const openCreate = () => {
    setCreateError("");
    setCreateOpen(true);
  };

  const handleCreate = async (name: string) => {
    setCreating(true);
    setCreateError("");
    try {
      const response = await parseResponse(
        staticPlaylistsClient["static-playlists"].$post({ json: { name } }),
      );
      showSuccess(`Created ${name}`);
      setCreateOpen(false);
      await fetchStatus();
      if (response.playlistId) {
        navigate(playlistPath(response.playlistId), { state: { created: true } });
      }
    } catch (err) {
      const message = getApiErrorMessage(err, "Failed to create playlist");
      setCreateError(message);
      showError(message);
    } finally {
      setCreating(false);
    }
  };

  const describePlaylist = (playlist: StaticPlaylist) => {
    const hiddenCount = hiddenTracks.get(playlist.id)?.size || 0;
    const parts = [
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
            <button type="button" className="native-library-state__action" onClick={openCreate}>
              <ListMusic aria-hidden="true" />
              New playlist
            </button>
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
          <article
            className="native-library-card"
            role="listitem"
            data-artwork-scope
            key={playlist.id}
          >
            <div className="native-library-card__cover-wrap">
              <RouteLink
                to={playlistPath(playlist.id)}
                className="native-library-card__cover playlists-page__cover"
                data-artwork
                aria-label={`Open ${playlist.name}`}
              >
                <PlaylistArtworkThumb
                  sizes="(max-width: 767px) 50vw, 12rem"
                  artworkUrl={artworkUrlFor(playlist.id)}
                  name={playlist.name}
                />
              </RouteLink>
              <SyncedBadge importSource={playlist.importSource} />
            </div>
            <div className="native-library-card__body">
              <RouteLink
                to={playlistPath(playlist.id)}
                className="native-library-card__title playlists-page__title"
              >
                {playlist.name}
              </RouteLink>
              <span className="native-library-card__meta">{describePlaylist(playlist)}</span>
            </div>
          </article>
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
      <CreatePlaylistModal
        open={createOpen}
        defaultName={reserveUniqueName(
          new Set(
            staticPlaylists.map((playlist) => normalizeNameKey(playlist.name)).filter(Boolean),
          ),
          "Playlist",
        )}
        saving={creating}
        error={createError}
        onClose={() => {
          if (creating) return;
          setCreateError("");
          setCreateOpen(false);
        }}
        onSubmit={handleCreate}
      />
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
