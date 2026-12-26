import { useRef, useState, type DragEvent, type MouseEvent, type SyntheticEvent } from "react";
import { useLocation } from "react-router";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useCatalogPlayback } from "../hooks/useCatalogPlayback";
import { useTouchControls } from "../hooks/useMediaQuery";
import { applyCustomOrder } from "../utils/playlistOrder";
import type { PlaylistStatus, StaticPlaylist } from "../utils/playlistStats";
import { isOwnOrShared } from "../../../lib/playlistOwnership.ts";
import { useAuth } from "../contexts/AuthContext";
import { CatalogPlaybackButton } from "./CatalogPlaybackButton";
import { flowMenu, libraryPlaylistMenu } from "./PlaylistCard";
import type { PlaybackControl } from "./playbackAction";
import RouteLink from "./RouteLink";
import { SortableList } from "./SortableList";
import { usePlaylistArtwork } from "../hooks/usePlaylistArtwork.ts";
import { PlaylistArtworkThumb } from "./PlaylistArtworkThumb.tsx";
import type { SidebarMenuTarget } from "./SidebarPlaylistMenu";
import { playlistDropFor } from "../utils/playlistDrag.ts";
import { useTrackSaveActions } from "../hooks/useTrackSaveActions";
import type { AddTracks } from "./LibraryItemMenu";

type SidebarPlaylistEntry = {
  id: string;
  name: string;
  kind: string;
  link: { to: string };
  playback: PlaybackControl | null;
  takesTracks: boolean;
};

type OnMenu = (target: SidebarMenuTarget) => void;

function SidebarPlaylistRow({
  entry,
  artworkUrl,
  iconsOnly,
  onTooltip,
  onMenu,
  addTracks,
}: {
  addTracks: AddTracks | null;
  entry: SidebarPlaylistEntry;
  artworkUrl: string;
  iconsOnly: boolean;
  onTooltip?: (event: SyntheticEvent<HTMLElement>) => void;
  onMenu: OnMenu;
}) {
  const { pathname } = useLocation();
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: entry.id,
  });
  const link = useRef<HTMLAnchorElement>(null);
  const active = pathname === entry.link.to;

  const [dropTarget, setDropTarget] = useState(false);

  function dropFor(event: DragEvent) {
    const add = entry.takesTracks
      ? playlistDropFor(event.dataTransfer.types, entry.id, addTracks)
      : null;
    if (add) event.preventDefault();
    return add;
  }

  function openMenuFromMouse(event: MouseEvent) {
    const { nativeEvent } = event;
    if (nativeEvent instanceof PointerEvent && ["touch", "pen"].includes(nativeEvent.pointerType)) {
      return;
    }
    if (!link.current) return;
    event.preventDefault();
    onMenu({ id: entry.id, x: event.clientX, y: event.clientY, trigger: link.current });
  }

  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={`sidebar-link sidebar-link--${iconsOnly ? "icons" : "full"} sidebar-playlist${active ? " is-active" : ""}${isDragging ? " is-dragging" : ""}${dropTarget ? " is-drop-target" : ""}`}
      onDragOver={(event) => setDropTarget(Boolean(dropFor(event)))}
      onDragLeave={(event) => {
        const next = event.relatedTarget;
        if (!(next instanceof Node && event.currentTarget.contains(next))) setDropTarget(false);
      }}
      onDrop={(event) => {
        setDropTarget(false);
        void dropFor(event)?.();
      }}
      onMouseEnter={onTooltip}
      onFocus={onTooltip}
      onContextMenu={openMenuFromMouse}
      {...listeners}
    >
      <RouteLink
        ref={(node) => {
          link.current = node;
          setActivatorNodeRef(node);
        }}
        to={entry.link.to}
        className="card-link sidebar-playlist__link"
        aria-current={active ? "page" : undefined}
        aria-label={iconsOnly ? entry.name : undefined}
        aria-roledescription={attributes["aria-roledescription"]}
        aria-describedby={attributes["aria-describedby"]}
        draggable={false}
        onDragStart={(event) => event.preventDefault()}
      >
        <PlaylistArtworkThumb
          sizes="2rem"
          artworkUrl={artworkUrl}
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
      <CatalogPlaybackButton
        name={entry.name}
        playback={entry.playback}
        className="sidebar-playlist__play"
      />
    </div>
  );
}

export default function SidebarSortablePlaylists({
  status,
  order,
  iconsOnly,
  onTooltip,
  onReorder,
  onMenu,
}: {
  status: PlaylistStatus;
  order: string[];
  iconsOnly: boolean;
  onTooltip?: (event: SyntheticEvent<HTMLElement>) => void;
  onReorder: (ids: string[]) => void;
  onMenu: OnMenu;
}) {
  const touch = useTouchControls();
  const { onBulkAddToPlaylist } = useTrackSaveActions();
  const { artworkUrlFor } = usePlaylistArtwork();
  const playback = useCatalogPlayback();
  const playbackFor = iconsOnly || touch ? () => null : playback;
  const { user } = useAuth();
  const isListed = ({ ownerUserId, members }: Pick<StaticPlaylist, "ownerUserId" | "members">) =>
    isOwnOrShared(
      user?.id,
      ownerUserId,
      members?.map(({ id }) => id),
    );
  const entries = applyCustomOrder(
    [
      ...status.staticPlaylists.filter(isListed).map((playlist) => ({
        id: playlist.id,
        kind: playlist.importSource?.provider === "smart" ? "Smart playlist" : "Playlist",
        takesTracks:
          playlist.importSource?.provider !== "smart" &&
          playlist.importSource?.syncEnabled !== true,
        ...libraryPlaylistMenu({
          playlist,
          stats: status.staticPlaylistStats[playlist.id],
          playbackFor,
        }),
      })),
      ...status.flows.filter(isListed).map((flow) => ({
        id: flow.id,
        kind: "Flow",
        takesTracks: false,
        ...flowMenu({ flow, stats: status.flowStats[flow.id], playbackFor }),
      })),
    ],
    order,
  );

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
          artworkUrl={artworkUrlFor(entry.id)}
          iconsOnly={iconsOnly}
          onTooltip={onTooltip}
          onMenu={onMenu}
          addTracks={onBulkAddToPlaylist ?? null}
        />
      ))}
    </SortableList>
  );
}
