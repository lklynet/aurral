import { lazy, Suspense, useState, type SyntheticEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { useLocation } from "react-router";
import RouteLink from "./RouteLink";
import { LibraryItemMenu } from "./LibraryItemMenu";
import { ChevronRight, ListMusic, Plus, RotateCcw } from "./icons";
import TooltipButton from "./TooltipButton";
import { flowPath, playlistPath } from "../navigation/playlistPaths.ts";
import type { PlaylistStatus } from "../utils/playlistStats.ts";
import { applyCustomOrder } from "../utils/playlistOrder.ts";
import { playlistOrderQueryOptions } from "../utils/playlistOrderQuery.ts";
import { usersClient } from "../utils/api/clients/users.ts";
import type { SidebarMenuTarget } from "./SidebarPlaylistMenu";
import { usePlaylistCreation } from "../hooks/usePlaylistCreation";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";

const SidebarSortablePlaylists = lazy(() => import("./SidebarSortablePlaylists"));
const SidebarPlaylistMenu = lazy(() => import("./SidebarPlaylistMenu"));

type SidebarPlaylistsProps = {
  status: PlaylistStatus | undefined;
  iconsOnly: boolean;
  onTooltip?: (event: SyntheticEvent<HTMLElement>) => void;
};

function usePlaylistOrder() {
  const { user } = useAuth();
  const { showError } = useToast();
  const queryClient = useQueryClient();
  const options = playlistOrderQueryOptions(user?.id);
  const { data, isLoading } = useQuery(options);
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

function SidebarPlaylists({ status, iconsOnly, onTooltip }: SidebarPlaylistsProps) {
  const active = useLocation().pathname === "/library/playlists";
  const { order, isLoading, saveOrder } = usePlaylistOrder();
  const creation = usePlaylistCreation();
  const [menu, setMenu] = useState<SidebarMenuTarget | null>(null);
  const entries =
    status && !isLoading
      ? applyCustomOrder(
          [
            ...status.staticPlaylists.map(({ id, name, importSource }) => ({
              id,
              name,
              kind: importSource?.provider === "smart" ? "Smart playlist" : "Playlist",
              path: playlistPath(id),
            })),
            ...status.flows.map(({ id, name }) => ({ id, name, kind: "Flow", path: flowPath(id) })),
          ],
          order,
        )
      : [];

  return (
    <nav className="sidebar-playlists" aria-label="Your playlists">
      {iconsOnly ? (
        <RouteLink
          to="/library/playlists"
          className={`sidebar-link sidebar-link--icons${active ? " is-active" : ""}`}
          aria-current={active ? "page" : undefined}
          aria-label="Playlists"
          onMouseEnter={onTooltip}
          onFocus={onTooltip}
        >
          <ListMusic className="sidebar-link__icon" aria-hidden="true" />
          <span className="sidebar-tooltip">Playlists</span>
        </RouteLink>
      ) : (
        <div className="sidebar-playlists__head-row" data-library-menu-target>
          <RouteLink
            to="/library/playlists"
            className="sidebar-playlists__head"
            aria-current={active ? "page" : undefined}
          >
            Playlists <ChevronRight aria-hidden="true" />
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
          {creation.items.length > 1 ? (
            <LibraryItemMenu
              label="Playlist"
              triggerLabel="New playlist"
              triggerClassName="btn btn-ghost btn-icon sidebar-playlists__create"
              triggerIcon={<Plus aria-hidden="true" />}
              contextMenu={false}
              menuLabel="Create playlist"
              items={creation.items}
            />
          ) : (
            <TooltipButton
              label="New playlist"
              className="btn btn-ghost btn-icon sidebar-playlists__create"
              onClick={creation.openCreate}
            >
              <Plus aria-hidden="true" />
            </TooltipButton>
          )}
        </div>
      )}
      {creation.dialog}
      <div className="sidebar-playlists__list">
        {entries.length > 0 ? (
          <Suspense fallback={null}>
            <SidebarSortablePlaylists
              entries={entries}
              iconsOnly={iconsOnly}
              onTooltip={onTooltip}
              onReorder={saveOrder}
              onMenu={setMenu}
            />
          </Suspense>
        ) : null}
      </div>
      {menu && status ? (
        <Suspense fallback={null}>
          <SidebarPlaylistMenu target={menu} status={status} />
        </Suspense>
      ) : null}
    </nav>
  );
}

export default SidebarPlaylists;
