import { useLayoutEffect, useRef } from "react";
import { useCatalogFavorite } from "../hooks/useCatalogFavorites";
import { useCatalogPlayback } from "../hooks/useCatalogPlayback";
import type { Flow, PlaylistStatus, StaticPlaylist } from "../utils/playlistStats";
import type { LibraryItemMenuHandle, LibraryMenuItem } from "./LibraryItemMenu";
import { MusicItemMenu } from "./MusicItemMenu";
import {
  flowMenu,
  libraryPlaylistMenu,
  playlistMenuItems,
  useLibraryPlaylistItems,
  useFlowItems,
} from "./PlaylistCard";

export type SidebarMenuTarget = {
  id: string;
  x: number;
  y: number;
  trigger: HTMLAnchorElement;
  move?: LibraryMenuItem;
};

type Menu = Parameters<typeof playlistMenuItems>[0] & {
  name: string;
  favorite?: ReturnType<typeof useCatalogFavorite> | null;
};

function ContextMenu({ target, menu }: { target: SidebarMenuTarget; menu: Menu }) {
  const ref = useRef<LibraryItemMenuHandle>(null);
  useLayoutEffect(() => ref.current?.openAt(target.x, target.y), [target]);
  return (
    <MusicItemMenu
      ref={ref}
      label={menu.name}
      items={playlistMenuItems({
        ...menu,
        items: target.move ? [target.move, ...(menu.items ?? [])] : menu.items,
      })}
      playback={menu.playback}
      favorite={menu.favorite}
      contextMenu={false}
      externalTrigger={target.trigger}
    />
  );
}

function PlaylistMenu({
  target,
  playlist,
  status,
}: {
  target: SidebarMenuTarget;
  playlist: StaticPlaylist;
  status: PlaylistStatus;
}) {
  const playbackFor = useCatalogPlayback();
  const items = useLibraryPlaylistItems(playlist);
  const stats = status.staticPlaylistStats[playlist.id];
  const { favoriteItem, ...menu } = libraryPlaylistMenu({ playlist, stats, playbackFor });
  const favorite = useCatalogFavorite(favoriteItem);
  return (
    <ContextMenu target={target} menu={{ ...menu, items, favorite: favoriteItem && favorite }} />
  );
}

function FlowMenu({
  target,
  flow,
  status,
}: {
  target: SidebarMenuTarget;
  flow: Flow;
  status: PlaylistStatus;
}) {
  const playbackFor = useCatalogPlayback();
  const items = useFlowItems(flow.id);
  const menu = flowMenu({ flow, stats: status.flowStats[flow.id], playbackFor });
  return <ContextMenu target={target} menu={{ ...menu, flow: true, items }} />;
}

export default function SidebarPlaylistMenu({
  target,
  status,
}: {
  target: SidebarMenuTarget;
  status: PlaylistStatus;
}) {
  const playlist = status.staticPlaylists.find(({ id }) => id === target.id);
  if (playlist) return <PlaylistMenu target={target} playlist={playlist} status={status} />;
  const flow = status.flows.find(({ id }) => id === target.id);
  return flow ? <FlowMenu target={target} flow={flow} status={status} /> : null;
}
