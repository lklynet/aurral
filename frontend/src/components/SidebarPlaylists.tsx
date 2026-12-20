import { lazy, Suspense, useState, type SyntheticEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { useLocation } from "react-router";
import RouteLink from "./RouteLink";
import { LibraryItemMenu, type LibraryMenuItem } from "./LibraryItemMenu";
import { ChevronRight, Folder, ListMusic, Plus, RotateCcw } from "./icons";
import TooltipButton from "./TooltipButton";
import type { PlaylistStatus } from "../utils/playlistStats.ts";
import { playlistOrderQueryOptions } from "../utils/playlistOrderQuery.ts";
import { usersClient } from "../utils/api/clients/users.ts";
import type { SidebarMenuTarget } from "./SidebarPlaylistMenu";
import { usePlaylistCreation } from "../hooks/usePlaylistCreation";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { moveToFolder, type SidebarOrder, type SidebarFolder } from "../utils/sidebarFolders";

const SidebarFolderEditor = lazy(() => import("./SidebarFolderEditor"));
const SidebarSortablePlaylists = lazy(() => import("./SidebarSortablePlaylists"));
const SidebarPlaylistMenu = lazy(() => import("./SidebarPlaylistMenu"));

type SidebarPlaylistsProps = {
  status: PlaylistStatus | undefined;
  iconsOnly: boolean;
  onTooltip?: (event: SyntheticEvent<HTMLElement>) => void;
};

function usePlaylistOrder() {
  const { user, hasFeature } = useAuth();
  const { showError } = useToast();
  const queryClient = useQueryClient();
  const options = playlistOrderQueryOptions(user?.id);
  const { data, isLoading } = useQuery(options);
  const [dropped, setDropped] = useState<SidebarOrder>();
  const { mutate } = useMutation({
    scope: { id: "playlist-order" },
    mutationFn: (json: SidebarOrder) =>
      parseResponse(usersClient.me["playlist-order"].$put({ json })),
    onSuccess: (saved) => queryClient.setQueryData(options.queryKey, saved),
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: options.queryKey });
      showError("Couldn't save playlist order");
    },
    onSettled: (_saved, _error, order) =>
      setDropped((current) => (current === order ? undefined : current)),
  });
  const order = dropped ?? data;
  const canGroup = !!data && hasFeature("playlistFolders");
  const folders = canGroup ? (order?.folders ?? []) : [];
  const ids = order?.ids ?? [];
  const saveOrder = (nextIds: string[], nextFolders = folders) => {
    const next = { ids: nextIds, ...(canGroup && { folders: nextFolders }) };
    setDropped(next);
    mutate(next);
  };
  return { order: ids, folders, canGroup, isLoading, saveOrder };
}

function moveMenu(
  id: string,
  folders: SidebarFolder[],
  save: (folders: SidebarFolder[]) => void,
  create: (ids: string[]) => void,
): LibraryMenuItem {
  return {
    id: "move",
    label: "Move to folder",
    icon: Folder,
    submenuItems: [
      {
        id: "new-folder",
        label: "New folder…",
        icon: Plus,
        closeBeforeSelect: true,
        onSelect: () => create([id]),
      },
      ...folders.map((folder) => ({
        id: "folder-" + folder.name,
        label: folder.name,
        selected: folder.ids.includes(id),
        radio: true,
        onSelect: () => save(moveToFolder(folders, [id], folder.name)),
      })),
      ...(folders.some((folder) => folder.ids.includes(id))
        ? [
            {
              id: "remove",
              label: "Remove from folder",
              separatorBefore: true,
              onSelect: () => save(moveToFolder(folders, [id])),
            },
          ]
        : []),
    ],
  };
}

function useSidebarActions(status: PlaylistStatus | undefined) {
  const { order, folders, canGroup, isLoading, saveOrder } = usePlaylistOrder();
  const creation = usePlaylistCreation();
  const [menu, setMenu] = useState<SidebarMenuTarget | null>(null);

  const [draft, setDraft] = useState<SidebarFolder | null>(null);
  const createFolder = (ids: string[]) => setDraft({ name: "", collapsed: false, ids });
  const saveFolders = (next: SidebarFolder[]) => saveOrder(order, next);
  const createItems: LibraryMenuItem[] = [...creation.items];
  if (canGroup && status)
    createItems.push({
      id: "folder",
      label: "New folder",
      icon: Folder,
      closeBeforeSelect: true,
      onSelect: () => createFolder([]),
    });
  function openMenu(target: SidebarMenuTarget) {
    setMenu({
      ...target,
      move: canGroup ? moveMenu(target.id, folders, saveFolders, createFolder) : undefined,
    });
  }
  return {
    creation,
    createItems,
    menu,
    draft,
    setDraft,
    saveFolders,
    order,
    folders,
    isLoading,
    saveOrder,
    openMenu,
  };
}

function SidebarPlaylists({ status, iconsOnly, onTooltip }: SidebarPlaylistsProps) {
  const active = useLocation().pathname === "/library/playlists";
  const {
    creation,
    createItems,
    menu,
    draft,
    setDraft,
    saveFolders,
    order,
    folders,
    isLoading,
    saveOrder,
    openMenu,
  } = useSidebarActions(status);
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
          {createItems.length > 1 ? (
            <LibraryItemMenu
              label="Playlist"
              triggerLabel="New playlist"
              triggerClassName="btn btn-ghost btn-icon sidebar-playlists__create"
              triggerIcon={<Plus aria-hidden="true" />}
              contextMenu={false}
              menuLabel="Create playlist"
              items={createItems}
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
      {status ? (
        <>
          {draft ? (
            <Suspense fallback={null}>
              <SidebarFolderEditor
                draft={draft}
                folders={folders}
                status={status}
                onSave={saveFolders}
                onClose={() => setDraft(null)}
              />
            </Suspense>
          ) : null}
          <div className="sidebar-playlists__list">
            {isLoading ? null : (
              <Suspense fallback={null}>
                <SidebarSortablePlaylists
                  status={status}
                  order={order}
                  iconsOnly={iconsOnly}
                  onTooltip={onTooltip}
                  onReorder={saveOrder}
                  onMenu={openMenu}
                  folders={folders}
                  onEdit={setDraft}
                />
              </Suspense>
            )}
          </div>
          {menu ? (
            <Suspense fallback={null}>
              <SidebarPlaylistMenu target={menu} status={status} />
            </Suspense>
          ) : null}
        </>
      ) : null}
    </nav>
  );
}

export default SidebarPlaylists;
