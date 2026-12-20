import { GUEST } from "../utils/server.ts";
import ArtworkImage from "./ArtworkImage";
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useState,
  type CSSProperties,
} from "react";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { SortableList } from "./SortableList";
import { GripVertical, ListMusic, Music, Plus, X } from "./icons";
import { MusicItemMenu, type MusicMenu } from "./MusicItemMenu";
import { groupMenuItems } from "./LibraryItemMenu";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { useSwipeToRemove } from "../hooks/useSwipeToRemove.ts";
import { queueEntryToSong, useSongMenu } from "./TrackActions";
import type { FavoriteControl } from "./FavoriteButton";
import { useTrackFavorites } from "../hooks/useTrackFavorites";
import {
  useAudioQueue,
  useAudioQueueActions,
  type AudioQueueValue,
} from "../contexts/audioQueueContext";
import { useToast } from "../contexts/ToastContext";
import TooltipButton from "./TooltipButton";
import PlayerLyrics from "./PlayerLyrics";
import PlayerNowPlaying from "./PlayerNowPlaying";
import PlayerFriends, { FriendsDialog } from "./PlayerFriends";
import { useFriends } from "../hooks/useFriends";
import PlayerOriginLink from "./PlayerOriginLink";
import PillToggle from "./PillToggle";
import { isAutoplayEntry, playbackSubtitle } from "../utils/audioQueue";
import { useAuth } from "../contexts/AuthContext";
import { useLounge } from "../contexts/LoungeContext";
import type { LoungeAddedBy } from "../../../lib/lounge.ts";

import { normalizePlaylistTrackEntry } from "../utils/staticPlaylists.ts";

const CreatePlaylistModal = lazy(() => import("./CreatePlaylistModal"));
const LoungeQueuePanelHeader = lazy(() =>
  import("./LoungeControls").then((module) => ({ default: module.LoungeQueuePanelHeader })),
);
const LoungeListenerQueueList = lazy(() =>
  import("./LoungeControls").then((module) => ({ default: module.LoungeListenerQueueList })),
);
import { PANEL_VIEWS, type PlayerPanelView, type PlayerRailState } from "./PlayerRailShell";
import { tabId, Tabs } from "./Tabs";

export { type PlayerRailState };

type QueueEntry = AudioQueueValue["upcoming"][number];

function QueueArt({ src }: { src?: string | null }) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  return (
    <span className="player-queue__art" aria-hidden="true">
      {src && src !== failedSrc ? (
        <ArtworkImage
          src={src}
          sizes="3rem"
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setFailedSrc(src)}
        />
      ) : (
        <Music />
      )}
    </span>
  );
}

const QUEUE_VIRTUALIZE_THRESHOLD = 30;
const QUEUE_ROW_HEIGHT_ESTIMATE = 48;

function formatQueueDuration(durationMs: number | null | undefined) {
  const seconds = Math.max(0, Math.floor(Number(durationMs || 0) / 1000));
  if (!seconds) return "";
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function findScrollContainer(node: HTMLElement | null): HTMLElement | null {
  let current = node?.parentElement ?? null;
  while (current) {
    const overflowY = window.getComputedStyle(current).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") return current;
    current = current.parentElement;
  }
  return null;
}

interface QueueRowProps {
  track: QueueTrack;
  queueIndex: number;
  itemIndex?: number;
  measureRef?: (node: HTMLElement | null) => void;
  pinnedTop?: number;
  addedBy?: LoungeAddedBy | null;
  menu: MusicMenu;
  favorite?: FavoriteControl | null;
  onPlay: (index: number) => void;
  onRemove: (entryId: string) => void;
}

function QueueRowArtist({
  artist,
  addedBy,
}: {
  artist?: string | null;
  addedBy?: LoungeAddedBy | null;
}) {
  if (addedBy && !addedBy.isHost) {
    return (
      <span className="lounge-row-attribution">
        <span
          className={`lounge-dot lounge-dot--${Math.max(1, Math.min(6, addedBy.colorSlot))}`}
          aria-hidden="true"
        />
        <span>
          {artist ? `${artist} · ` : ""}
          {addedBy.name}
        </span>
      </span>
    );
  }
  return artist ? <span className="player-queue__artist">{artist}</span> : null;
}

const QueueRow = memo(function QueueRow({
  track,
  queueIndex,
  itemIndex,
  measureRef,
  pinnedTop,
  addedBy,
  menu,
  favorite,
  onPlay,
  onRemove,
}: QueueRowProps) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: track.entryId });
  const title = track.title || "Track";
  const setRefs = useCallback(
    (node: HTMLLIElement | null) => {
      setNodeRef(node);
      measureRef?.(node);
    },
    [measureRef, setNodeRef],
  );
  const style: CSSProperties =
    pinnedTop !== undefined
      ? {
          position: "absolute",
          insetInline: 0,
          top: pinnedTop,
          transform: CSS.Transform.toString(transform),
          transition,
        }
      : { transform: CSS.Transform.toString(transform), transition };

  return (
    <li
      ref={setRefs}
      data-index={itemIndex}
      data-library-menu-target
      data-entry={track.entryId}
      className={`player-queue__item${isDragging ? " is-dragging" : ""}`}
      style={style}
    >
      <button
        type="button"
        ref={setActivatorNodeRef}
        data-drag-handle
        className="player-queue__handle"
        aria-label={`Reorder ${title}`}
        {...attributes}
        {...listeners}
      >
        <GripVertical aria-hidden="true" />
      </button>
      <button type="button" className="player-queue__track" onClick={() => onPlay(queueIndex)}>
        <QueueArt src={track.artwork} />
        <span className="player-queue__copy">
          <span className="player-queue__name">{title}</span>
          <QueueRowArtist artist={playbackSubtitle(track, track.artist)} addedBy={addedBy} />
        </span>
      </button>
      <span className="player-queue__duration">{formatQueueDuration(track.durationMs)}</span>
      <MusicItemMenu
        label={title}
        {...menu}
        favorite={favorite}
        triggerClassName="player-queue__remove"
      />
      <TooltipButton
        title="Remove from queue"
        aria-label={`Remove ${title} from queue`}
        className="player-queue__remove"
        onClick={() => onRemove(track.entryId)}
      >
        <X aria-hidden="true" />
      </TooltipButton>
    </li>
  );
});

interface QueueListProps {
  entries: QueueEntry[];
  className?: string;
  onReorder: (entryIds: string[]) => void;
}

const QueueList = memo(function QueueList({ entries, className = "", onReorder }: QueueListProps) {
  const { skipTo, removeFromQueue } = useAudioQueueActions();
  const { addedByEntryId } = useLounge();
  const songMenu = useSongMenu();
  const [listNode, setListNode] = useState<HTMLOListElement | null>(null);
  const [scrollElement, setScrollElement] = useState<HTMLElement | null>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  const [pickedId, setPickedId] = useState<string | null>(null);

  const ids = useMemo(() => entries.map(({ track }) => track.entryId), [entries]);
  const titleById = useMemo(
    () => new Map(entries.map(({ track }) => [track.entryId, track.title || "Track"])),
    [entries],
  );
  const titleOf = useCallback(
    (id: string | number) => titleById.get(String(id)) ?? "Track",
    [titleById],
  );
  const pickedIndex =
    pickedId === null ? -1 : entries.findIndex(({ track }) => track.entryId === pickedId);

  useLayoutEffect(() => {
    setScrollElement(findScrollContainer(listNode));
  }, [listNode]);

  const windowed = entries.length > QUEUE_VIRTUALIZE_THRESHOLD && scrollElement !== null;

  useLayoutEffect(() => {
    if (!windowed || !listNode) return undefined;
    const update = () =>
      setScrollMargin(
        listNode.getBoundingClientRect().top -
          scrollElement.getBoundingClientRect().top +
          scrollElement.scrollTop,
      );
    update();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(update);
    observer.observe(listNode);
    observer.observe(scrollElement);
    const upcomingContainer = listNode.closest(".player-queue__upcoming");
    if (
      upcomingContainer &&
      upcomingContainer !== listNode &&
      upcomingContainer !== scrollElement
    ) {
      observer.observe(upcomingContainer);
    }
    return () => observer.disconnect();
  }, [entries.length, listNode, scrollElement, windowed]);

  const getItemKey = useCallback(
    (index: number) => entries[index]?.track.entryId ?? index,
    [entries],
  );
  const virtualizer = useVirtualizer({
    count: entries.length,
    enabled: windowed,
    getScrollElement: () => scrollElement,
    initialOffset: () => scrollElement?.scrollTop ?? 0,
    getItemKey,
    estimateSize: () => QUEUE_ROW_HEIGHT_ESTIMATE,
    overscan: 8,
    scrollMargin,
    rangeExtractor: (range) => {
      const indexes = defaultRangeExtractor(range);
      return pickedIndex < 0 || indexes.includes(pickedIndex)
        ? indexes
        : [...indexes, pickedIndex].sort((left, right) => left - right);
    },
  });

  const virtualItems = windowed ? virtualizer.getVirtualItems() : [];
  const visibleIndexes = windowed ? virtualItems.map((item) => item.index) : undefined;
  const tracks = useMemo(() => entries.map(({ track }) => track), [entries]);
  const favoriteFor = useTrackFavorites(tracks, visibleIndexes);
  const phone = useMediaQuery("(max-width: 767px)");
  useSwipeToRemove(listNode, { enabled: phone, onRemove: removeFromQueue });
  const menuFor = (track: QueueTrack) => {
    const { menu } = songMenu(queueEntryToSong(track), track);
    if (!phone) return menu;
    const remove = {
      id: "remove",
      label: "Remove from queue",
      icon: X,
      onSelect: () => removeFromQueue(track.entryId),
    };
    return { ...menu, items: groupMenuItems([remove], menu.items) };
  };
  const pinned = virtualItems.find(
    (item) =>
      item.index === pickedIndex &&
      !virtualItems.some((other) => Math.abs(other.index - pickedIndex) === 1),
  );
  const shown = virtualItems.filter((item) => item !== pinned);
  const first = shown[0];
  const last = shown.at(-1);
  const measureRef = windowed ? virtualizer.measureElement : undefined;

  return (
    <SortableList
      ids={ids}
      titleOf={titleOf}
      onReorder={onReorder}
      onPickUp={(id) => setPickedId(String(id))}
      onDrop={() => setPickedId(null)}
    >
      <ol
        ref={setListNode}
        className={`player-queue__list ${className}`.trim()}
        style={
          windowed
            ? {
                position: "relative",
                paddingTop: first ? first.start - scrollMargin : 0,
                paddingBottom: Math.max(
                  0,
                  virtualizer.getTotalSize() - (last ? last.end - scrollMargin : 0),
                ),
              }
            : undefined
        }
      >
        {windowed
          ? virtualItems.map((item) => {
              const entry = entries[item.index];
              if (!entry) return null;
              return (
                <QueueRow
                  key={entry.track.entryId}
                  track={entry.track}
                  queueIndex={entry.index}
                  itemIndex={item.index}
                  measureRef={measureRef}
                  pinnedTop={pinned?.index === item.index ? pinned.start - scrollMargin : undefined}
                  addedBy={addedByEntryId.get(entry.track.entryId)}
                  menu={menuFor(entry.track)}
                  favorite={
                    entry.track.isPreview && !entry.track.favoriteId
                      ? null
                      : favoriteFor(entry.track)
                  }
                  onPlay={skipTo}
                  onRemove={removeFromQueue}
                />
              );
            })
          : entries.map((entry) => (
              <QueueRow
                key={entry.track.entryId}
                track={entry.track}
                queueIndex={entry.index}
                addedBy={addedByEntryId.get(entry.track.entryId)}
                menu={menuFor(entry.track)}
                favorite={
                  entry.track.isPreview && !entry.track.favoriteId ? null : favoriteFor(entry.track)
                }
                onPlay={skipTo}
                onRemove={removeFromQueue}
              />
            ))}
      </ol>
    </SortableList>
  );
});

const entryIdsOf = (entries: QueueEntry[]) => entries.map(({ track }) => track.entryId);

type QueueTrack = QueueEntry["track"];

function queuePlaylistTracks(tracks: QueueTrack[]) {
  return tracks
    .map((track) =>
      normalizePlaylistTrackEntry({
        artistName: track.artist ?? "",
        trackName: track.title ?? "",
        artworkUrl: track.artwork,
        albumName: track.album,
        artistMbid: track.artistMbid,
        albumMbid: track.albumMbid,
        trackMbid: track.trackMbid,
        durationMs: track.durationMs,
        libraryTrackId: track.libraryTrackId,
        libraryAlbumId: track.libraryAlbumId,
      }),
    )
    .filter((track) => track !== null);
}

function SaveQueueButton({ tracks }: { tracks: QueueTrack[] }) {
  const [selection, setSelection] = useState<ReturnType<typeof queuePlaylistTracks> | null>(null);
  return (
    <>
      <TooltipButton
        label="Save as playlist"
        className="btn btn-ghost btn-icon btn-xs"
        onClick={() => setSelection(queuePlaylistTracks(tracks))}
      >
        <ListMusic aria-hidden="true" />
      </TooltipButton>
      {selection ? (
        <Suspense fallback={null}>
          <CreatePlaylistModal tracks={selection} onClose={() => setSelection(null)} />
        </Suspense>
      ) : null}
    </>
  );
}

function savableTracks({ currentTrack }: ReturnType<typeof useAudioQueue>, queued: QueueEntry[]) {
  return [
    ...(currentTrack && !isAutoplayEntry(currentTrack) ? [currentTrack] : []),
    ...queued.map(({ track }) => track),
  ];
}

function PlayingFromSource({
  label,
  onNavigate,
}: {
  label?: string | null;
  onNavigate?: () => void;
}) {
  if (!label) return null;
  return (
    <p className="player-queue__source">
      Playing from{" "}
      <PlayerOriginLink className="global-player__link" onClick={onNavigate}>
        {label}
      </PlayerOriginLink>
    </p>
  );
}

function AutoplayQueue({ entries, onReorder }: QueueListProps) {
  const { autoplayEnabled, setAutoplayEnabled } = useAudioQueue();
  const autoplayHeadingId = useId();
  const autoplayToggleId = useId();
  return (
    <section className="player-queue__section" aria-labelledby={autoplayHeadingId}>
      <div className="player-queue__section-header player-queue__autoplay-row">
        <h3 id={autoplayHeadingId} className="player-queue__heading">
          <label className="player-queue__autoplay-label" htmlFor={autoplayToggleId}>
            Autoplay
          </label>
        </h3>
        <PillToggle
          id={autoplayToggleId}
          className="player-queue__autoplay-toggle"
          checked={autoplayEnabled}
          onChange={(event) => setAutoplayEnabled(event.target.checked)}
          aria-label="Autoplay similar music when the queue ends"
        />
      </div>
      {entries.length > 0 ? (
        <QueueList
          entries={entries}
          className="player-queue__list--autoplay"
          onReorder={onReorder}
        />
      ) : null}
    </section>
  );
}

export function UpNextQueue({
  className = "",
  showOrigin = false,
  onOriginNavigate,
}: {
  className?: string;
  showOrigin?: boolean;
  onOriginNavigate?: () => void;
}) {
  const audio = useAudioQueue();
  const { activeSource, upcoming, reorderUpcoming, clearUpcoming } = audio;
  const { lounge, role } = useLounge();
  const { hasPermission } = useAuth();
  const { addToast } = useToast();
  const headingId = useId();
  const queued = useMemo(() => upcoming.filter(({ track }) => !isAutoplayEntry(track)), [upcoming]);
  const autoplayed = useMemo(
    () => upcoming.filter(({ track }) => isAutoplayEntry(track)),
    [upcoming],
  );
  const reorderQueued = useCallback(
    (order: string[]) => reorderUpcoming([...order, ...entryIdsOf(autoplayed)]),
    [autoplayed, reorderUpcoming],
  );
  const reorderAutoplayed = useCallback(
    (order: string[]) => reorderUpcoming([...entryIdsOf(queued), ...order]),
    [queued, reorderUpcoming],
  );
  const savable = savableTracks(audio, queued);

  const handleClear = () => {
    const undo = clearUpcoming();
    addToast(
      { message: "Up next cleared", action: { label: "Undo", onClick: undo }, duration: 8000 },
      "success",
    );
  };

  if (role === "listener") {
    return (
      <div className={`player-queue__upcoming ${className}`.trim()}>
        <Suspense fallback={null}>
          <LoungeQueuePanelHeader />
          <LoungeListenerQueueList />
        </Suspense>
      </div>
    );
  }

  return (
    <div className={`player-queue__upcoming ${className}`.trim()}>
      {lounge ? (
        <Suspense fallback={null}>
          <LoungeQueuePanelHeader />
        </Suspense>
      ) : null}
      {showOrigin ? (
        <PlayingFromSource label={activeSource?.label} onNavigate={onOriginNavigate} />
      ) : null}
      <section className="player-queue__section" aria-labelledby={headingId}>
        <div className="player-queue__section-header">
          <h3 id={headingId} className="player-queue__heading">
            Up next
          </h3>
          <div className="player-queue__section-actions">
            {savable.length > 0 && hasPermission("accessPlaylists") ? (
              <SaveQueueButton tracks={savable} />
            ) : null}
            {queued.length > 0 ? (
              <button
                type="button"
                className="btn btn-ghost btn-xs player-queue__clear"
                onClick={handleClear}
              >
                Clear
              </button>
            ) : null}
          </div>
        </div>
        {queued.length === 0 ? (
          <p className="player-queue__empty">Use Play next or Add to queue in a track menu.</p>
        ) : (
          <QueueList entries={queued} onReorder={reorderQueued} />
        )}
      </section>
      {!GUEST && <AutoplayQueue entries={autoplayed} onReorder={reorderAutoplayed} />}
    </div>
  );
}

export const PlayerQueuePanel = memo(function PlayerQueuePanel({
  rail,
}: {
  rail: PlayerRailState;
}) {
  const { currentTrack, activeSource } = useAudioQueue();
  const panelId = useId();
  const playingFrom = activeSource?.label;
  const [managingFriends, setManagingFriends] = useState(false);
  const friends = useFriends(rail.view === "friends");
  const { view } = rail;

  return (
    <aside
      className="player-queue"
      aria-label="Player panel"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
        if (document.querySelector(".player-queue__item.is-dragging")) return;
        event.preventDefault();
        rail.setOpen(false);
      }}
    >
      <div className="player-queue__header">
        <Tabs
          variant="heading"
          label="Player panel"
          tabs={PANEL_VIEWS}
          value={view}
          onChange={rail.setView}
          panelId={panelId}
        />
        {view === "friends" && friends.data?.state === "linked" ? (
          <TooltipButton
            label="Add friends"
            className="btn btn-ghost btn-icon btn-xs player-queue__header-action"
            onClick={() => setManagingFriends(true)}
          >
            <Plus className="artist-icon-sm" aria-hidden="true" />
          </TooltipButton>
        ) : null}
        <TooltipButton
          label="Close panel"
          className="btn btn-ghost btn-icon btn-xs"
          onClick={() => rail.setOpen(false)}
        >
          <X className="artist-icon-sm" />
        </TooltipButton>
      </div>
      <div
        id={panelId}
        role="tabpanel"
        aria-labelledby={tabId(panelId, view)}
        className="player-queue__view"
      >
        <PlayerRailTabPanel
          view={view}
          currentTrack={currentTrack}
          playingFrom={playingFrom}
          onSelectView={rail.setView}
          onManageFriends={() => setManagingFriends(true)}
        />
      </div>
      <FriendsDialog open={managingFriends} onClose={() => setManagingFriends(false)} />
    </aside>
  );
});

function PlayerRailTabPanel({
  view,
  currentTrack,
  playingFrom,
  onSelectView,
  onManageFriends,
}: {
  view: PlayerPanelView;
  currentTrack: ReturnType<typeof useAudioQueue>["currentTrack"];
  playingFrom?: string | null;
  onSelectView: (view: PlayerPanelView) => void;
  onManageFriends: () => void;
}) {
  if (view === "now") {
    return currentTrack ? (
      <PlayerNowPlaying
        key={currentTrack.entryId}
        track={currentTrack}
        onSelectView={onSelectView}
      />
    ) : (
      <div className="player-queue__body">
        <p className="player-queue__empty">Nothing playing</p>
      </div>
    );
  }
  if (view === "friends") {
    return (
      <PlayerFriends
        variant="panel"
        onManage={onManageFriends}
        onJoinedLounge={() => onSelectView("queue")}
      />
    );
  }
  if (view === "lyrics") {
    return currentTrack ? (
      <PlayerLyrics key={currentTrack.entryId} track={currentTrack} variant="panel" />
    ) : (
      <div className="player-queue__body">
        <p className="player-queue__empty">Nothing playing</p>
      </div>
    );
  }
  return (
    <div className="player-queue__body">
      {currentTrack ? (
        <section className="player-queue__section" aria-label="Now playing">
          <h3 className="player-queue__heading">Now playing</h3>
          <div className="player-queue__now">
            <QueueArt src={currentTrack.artwork} />
            <span className="player-queue__copy">
              <span className="player-queue__name">
                <PlayerOriginLink className="global-player__link">
                  {currentTrack.title}
                </PlayerOriginLink>
              </span>
              <QueueRowArtist artist={playbackSubtitle(currentTrack, currentTrack.artist)} />
            </span>
          </div>
          <PlayingFromSource label={playingFrom} />
        </section>
      ) : null}
      <UpNextQueue />
    </div>
  );
}
