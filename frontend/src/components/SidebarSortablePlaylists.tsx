import type { SyntheticEvent } from "react";
import { useLocation } from "react-router";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import RouteLink from "./RouteLink";
import { SortableList } from "./SortableList";
import { usePlaylistArtwork } from "../hooks/usePlaylistArtwork.ts";
import { PlaylistArtworkThumb } from "./PlaylistArtworkThumb.tsx";

export type SidebarPlaylistEntry = { id: string; name: string; kind: string; path: string };

function SidebarPlaylistRow({
  entry,
  iconsOnly,
  onTooltip,
}: {
  entry: SidebarPlaylistEntry;
  iconsOnly: boolean;
  onTooltip?: (event: SyntheticEvent<HTMLElement>) => void;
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
        <span className="sidebar-player__copy">
          <span className="sidebar-player__title">{entry.name}</span>
          <span className="sidebar-player__subtitle">{entry.kind}</span>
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
}: {
  entries: SidebarPlaylistEntry[];
  iconsOnly: boolean;
  onTooltip?: (event: SyntheticEvent<HTMLElement>) => void;
  onReorder: (ids: string[]) => void;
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
        />
      ))}
    </SortableList>
  );
}
