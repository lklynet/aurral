import { lazy, Suspense, useState, type SyntheticEvent } from "react";
import { useLocation } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import RouteLink from "./RouteLink";
import { LibraryItemMenu } from "./LibraryItemMenu";
import { Heart, RotateCcw } from "./icons";
import { flowPath, playlistPath } from "../navigation/playlistPaths.ts";
import type { PlaylistStatus } from "../utils/playlistStats.ts";
import { applyCustomOrder } from "../utils/playlistOrder.ts";
import { playlistOrderQueryOptions } from "../utils/playlistOrderQuery.ts";
import { usersClient } from "../utils/api/clients/users.ts";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";

const SidebarSortablePlaylists = lazy(() => import("./SidebarSortablePlaylists"));

type SidebarPlaylistsProps = {
  status: PlaylistStatus | undefined;
  hasPlaylistAccess: boolean;
  iconsOnly: boolean;
  onTooltip?: (event: SyntheticEvent<HTMLElement>) => void;
};

const FAVORITES_PATH = "/library/favorites";

function usePlaylistOrder(enabled: boolean) {
  const { user } = useAuth();
  const { showError } = useToast();
  const queryClient = useQueryClient();
  const options = playlistOrderQueryOptions(user?.id);
  const { data, isLoading } = useQuery({ ...options, enabled });
  const [dropped, setDropped] = useState<string[]>();
  const { mutate } = useMutation({
    scope: { id: "playlist-order" },
    mutationFn: (ids: string[]) =>
      parseResponse(usersClient.me["playlist-order"].$put({ json: { ids } })),
    onSuccess: (saved) => queryClient.setQueryData(options.queryKey, saved),
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: options.queryKey });
      showError("Couldn't save playlist order");
    },
    onSettled: (_saved, _error, ids) =>
      setDropped((current) => (current === ids ? undefined : current)),
  });
  const saveOrder = (ids: string[]) => {
    setDropped(ids);
    mutate(ids);
  };
  return { order: dropped ?? data?.ids ?? [], isLoading, saveOrder };
}

function SidebarFavoritesRow({
  iconsOnly,
  onTooltip,
}: {
  iconsOnly: boolean;
  onTooltip?: SidebarPlaylistsProps["onTooltip"];
}) {
  const { pathname } = useLocation();
  const active = pathname === FAVORITES_PATH;
  return (
    <RouteLink
      to={FAVORITES_PATH}
      className={`sidebar-link sidebar-link--${iconsOnly ? "icons" : "full"} sidebar-playlist${active ? " is-active" : ""}`}
      aria-current={active ? "page" : undefined}
      aria-label={iconsOnly ? "Favorites" : undefined}
      onMouseEnter={onTooltip}
      onFocus={onTooltip}
    >
      <span className="sidebar-playlist__art sidebar-playlist__art--favorites" aria-hidden="true">
        <Heart fill="currentColor" />
      </span>
      {iconsOnly ? (
        <span className="sidebar-tooltip">Favorites</span>
      ) : (
        <span className="sidebar-player__copy">
          <span className="sidebar-player__title">Favorites</span>
          <span className="sidebar-player__subtitle">Library</span>
        </span>
      )}
    </RouteLink>
  );
}

function SidebarPlaylists({
  status,
  hasPlaylistAccess,
  iconsOnly,
  onTooltip,
}: SidebarPlaylistsProps) {
  const { order, isLoading, saveOrder } = usePlaylistOrder(hasPlaylistAccess);
  const entries =
    hasPlaylistAccess && status && !isLoading
      ? applyCustomOrder(
          [
            ...status.staticPlaylists.map(({ id, name }) => ({
              id,
              name,
              kind: "Playlist",
              path: playlistPath(id),
            })),
            ...status.flows.map(({ id, name }) => ({ id, name, kind: "Flow", path: flowPath(id) })),
          ],
          order,
        )
      : [];

  return (
    <nav className="sidebar-playlists" aria-label="Your playlists">
      {iconsOnly || !hasPlaylistAccess ? null : (
        <div className="sidebar-playlists__head-row" data-library-menu-target>
          <RouteLink to="/library/playlists" className="sidebar-playlists__head">
            Playlists
          </RouteLink>
          {order.length > 0 ? (
            <LibraryItemMenu
              label="Playlists"
              triggerLabel="Playlist order"
              triggerClassName="native-library-item-menu__trigger sidebar-playlists__menu"
              items={[
                {
                  id: "reset",
                  label: "Reset order",
                  icon: RotateCcw,
                  onSelect: () => saveOrder([]),
                },
              ]}
            />
          ) : null}
        </div>
      )}
      <div className="sidebar-playlists__list">
        <SidebarFavoritesRow iconsOnly={iconsOnly} onTooltip={onTooltip} />
        {entries.length > 0 ? (
          <Suspense fallback={null}>
            <SidebarSortablePlaylists
              entries={entries}
              iconsOnly={iconsOnly}
              onTooltip={onTooltip}
              onReorder={saveOrder}
            />
          </Suspense>
        ) : null}
      </div>
    </nav>
  );
}

export default SidebarPlaylists;
