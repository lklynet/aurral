import type { MouseEvent, SyntheticEvent } from "react";
import { useLocation } from "react-router";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import RouteLink from "./RouteLink";
import { SortableList } from "./SortableList";
import { usePlaylistArtwork } from "../hooks/usePlaylistArtwork.ts";
import { PlaylistArtworkThumb } from "./PlaylistArtworkThumb.tsx";
import type { SidebarMenuTarget } from "./SidebarPlaylistMenu";

export type SidebarPlaylistEntry = { id: string; name: string; kind: string; path: string };

type OnMenu = (target: SidebarMenuTarget) => void;

function openMenuFromMouse(event: MouseEvent<HTMLAnchorElement>, id: string, onMenu: OnMenu) {
  const { nativeEvent } = event;
  if (nativeEvent instanceof PointerEvent && ["touch", "pen"].includes(nativeEvent.pointerType)) {
    return;
  }
  event.preventDefault();
  onMenu({ id, x: event.clientX, y: event.clientY, trigger: event.currentTarget });
}

function SidebarPlaylistRow({
  entry,
  iconsOnly,
  onTooltip,
  onMenu,
}: {
  entry: SidebarPlaylistEntry;
  iconsOnly: boolean;
  onTooltip?: (event: SyntheticEvent<HTMLElement>) => void;
  onMenu: OnMenu;
}) {
  const { pathname } = useLocation();
  const { artworkUrlFor } = usePlaylistArtwork();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: entry.id,
  });
  const active = pathname === entry.path;
  return (
    <RouteLink
      ref={setNodeRef}
      to={entry.path}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={`sidebar-link sidebar-link--${iconsOnly ? "icons" : "full"} sidebar-playlist${active ? " is-active" : ""}${isDragging ? " is-dragging" : ""}`}
      aria-current={active ? "page" : undefined}
      aria-label={iconsOnly ? entry.name : undefined}
      aria-roledescription={attributes["aria-roledescription"]}
      aria-describedby={attributes["aria-describedby"]}
      draggable={false}
      onDragStart={(event) => event.preventDefault()}
      onMouseEnter={onTooltip}
      onFocus={onTooltip}
      onContextMenu={(event) => openMenuFromMouse(event, entry.id, onMenu)}
      {...listeners}
    >
      <PlaylistArtworkThumb
        sizes="2rem"
        artworkUrl={artworkUrlFor(entry.id)}
        name={entry.name}
        className="sidebar-playlist__art"
      />
      {iconsOnly ? (
        <span className="sidebar-tooltip">{entry.name}</span>
      ) : (
        <span className="sidebar-playlist__copy">
          <span className="sidebar-link__label">{entry.name}</span>
          <small>{entry.kind}</small>
        </span>
      )}
    </RouteLink>
  );
}

export default function SidebarSortablePlaylists({
  entries,
  iconsOnly,
  onTooltip,
  onReorder,
  onMenu,
}: {
  entries: SidebarPlaylistEntry[];
  iconsOnly: boolean;
  onTooltip?: (event: SyntheticEvent<HTMLElement>) => void;
  onReorder: (ids: string[]) => void;
  onMenu: OnMenu;
}) {
  return (
    <SortableList
      ids={entries.map(({ id }) => id)}
      titleOf={(id) => entries.find((entry) => entry.id === id)?.name ?? "Playlist"}
      onReorder={onReorder}
    >
      {entries.map((entry) => (
        <SidebarPlaylistRow
          key={entry.id}
          entry={entry}
          iconsOnly={iconsOnly}
          onTooltip={onTooltip}
          onMenu={onMenu}
        />
      ))}
    </SortableList>
  );
}
