import { lazy, Suspense, useState, type SyntheticEvent } from "react";
import { useLocation } from "react-router";
import { usePlaylistFolders } from "../hooks/usePlaylistFolders.tsx";
import RouteLink from "./RouteLink";
import { LibraryItemMenu } from "./LibraryItemMenu";
import { ChevronRight, ListMusic, Plus, RotateCcw } from "./icons";
import TooltipButton from "./TooltipButton";
import type { PlaylistStatus } from "../utils/playlistStats.ts";
import type { SidebarMenuTarget } from "./SidebarPlaylistMenu";
import { usePlaylistCreation } from "../hooks/usePlaylistCreation";
import { chromeModules } from "../navigation/chromeModules.ts";
import { eagerLazy } from "../navigation/eagerLazy.tsx";

const SidebarSortablePlaylists = eagerLazy(chromeModules.sidebarSortablePlaylists);
const SidebarPlaylistMenu = lazy(() => import("./SidebarPlaylistMenu"));

type SidebarPlaylistsProps = {
  status: PlaylistStatus | undefined;
  iconsOnly: boolean;
  onTooltip?: (event: SyntheticEvent<HTMLElement>) => void;
};

function SidebarPlaylists({ status, iconsOnly, onTooltip }: SidebarPlaylistsProps) {
  const active = useLocation().pathname === "/library/playlists";
  const { order, folders, isLoading, saveOrder, moveItem, editFolder, createItems, editor } =
    usePlaylistFolders(status);
  const creation = usePlaylistCreation();
  const createMenu = [...creation.items, ...createItems];
  const [menu, setMenu] = useState<SidebarMenuTarget | null>(null);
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
          {createMenu.length > 1 ? (
            <LibraryItemMenu
              label="Playlist"
              triggerLabel="New playlist"
              triggerClassName="btn btn-ghost btn-icon sidebar-playlists__create"
              triggerIcon={<Plus aria-hidden="true" />}
              contextMenu={false}
              menuLabel="Create playlist"
              items={createMenu}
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
      {editor}
      <div className="sidebar-playlists__list">
        {status && !isLoading ? (
          <Suspense fallback={null}>
            <SidebarSortablePlaylists
              status={status}
              order={order}
              folders={folders}
              iconsOnly={iconsOnly}
              onTooltip={onTooltip}
              onReorder={saveOrder}
              onEdit={editFolder}
              onMenu={(target) => setMenu({ ...target, move: moveItem(target.id) })}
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
