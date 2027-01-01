import { TrackDownloadDetail, TrackDownloadStatus } from "./TrackDownloadStatus";
import type { DownloadStatus } from "../utils/activeDownloads";
import { usePreviewHover } from "../hooks/usePreviewHover";
import { useTouchControls } from "../hooks/useMediaQuery";
import { useTrackFavorites } from "../hooks/useTrackFavorites";
import ArtworkImage from "./ArtworkImage";
import {
  lazy,
  memo,
  Suspense,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type HTMLAttributes,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { defaultRangeExtractor, measureElement, useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  Clock,
  Flame,
  GripVertical,
  MoreHorizontal,
  X,
} from "./icons";
import type { FavoriteControl } from "./FavoriteButton";
import type { SortableTrackRowComponent, TrackRowDrag } from "./SortableTrackList.tsx";
import { DotLoader } from "./DotLoader";
import {
  playbackAction,
  trackPlayback,
  type PlaybackControl,
  type TrackPlayback,
} from "./playbackAction";
import { useLocation, type To } from "react-router";
import { MusicItemMenu, type MusicMenu, type MusicMenuActions } from "./MusicItemMenu";
import Tooltip from "./Tooltip";
import TooltipButton from "./TooltipButton";
import RouteLink from "./RouteLink";
import { MainScrollContext } from "../contexts/mainScrollContext.ts";
import { formatDate } from "../utils/dateTime.ts";
import { groupMenuItems, LibraryItemMenu } from "./LibraryItemMenu";
import {
  NO_TRACKS_SELECTED,
  selectTracks,
  startTouchSelection,
  type TrackSelectionState,
} from "../utils/trackSelection.ts";
import type { CatalogSong } from "../utils/catalogSong.ts";
import { playlistDragProps } from "../utils/playlistDrag.ts";

const SortableTrackList = lazy(() => import("./SortableTrackList.tsx"));

const SORTABLE_HEADINGS = {
  number: "index",
  title: "song",
  artist: "artist",
  album: "album",
  year: "year",
  addedAt: "added",
} as const;

const ROW_SIZE_ESTIMATE = 56;
const SECTION_SIZE_ESTIMATE = 46;
const learnedRowSizes = new Map<string, number>();

export function recordLearnedRowSize(sizes: Map<string, number>, variant: string, size: number) {
  if (!Number.isFinite(size) || size <= 0) return;
  const existing = sizes.get(variant);
  if (existing === undefined || size < existing) {
    sizes.set(variant, size);
  }
}

export function virtualSliceStyle(offset: number): CSSProperties {
  return {
    position: "absolute",
    insetInline: 0,
    top: 0,
    transform: `translateY(${offset}px)`,
  };
}

function TrackRowElement({
  index,
  rowKey,
  dragRef,
  measure,
  rowRefs,
  ...props
}: HTMLAttributes<HTMLDivElement> & {
  index: number | null;
  rowKey: string;
  dragRef?: ((node: HTMLElement | null) => void) | undefined;
  measure?: ((node: Element | null) => void) | undefined;
  rowRefs: RefObject<Map<string, HTMLDivElement>>;
}) {
  const ref = useCallback(
    (node: HTMLDivElement | null) => {
      if (index === null) return;
      dragRef?.(node);
      measure?.(node);
      if (node) rowRefs.current.set(rowKey, node);
      else rowRefs.current.delete(rowKey);
    },
    [dragRef, index, measure, rowKey, rowRefs],
  );
  return <div ref={ref} data-index={index ?? undefined} {...props} />;
}

type SortableHeading = keyof typeof SORTABLE_HEADINGS;
type SortKey = (typeof SORTABLE_HEADINGS)[SortableHeading];

type TrackSort = {
  key: string;
  direction: "asc" | "desc";
  onSort: (key: SortKey) => void;
};

type BulkMenu = MusicMenu & { label: string };

const ROW_CONTROLS = "a, button, input, label, select, textarea";

function fromRowControl(event: { target: EventTarget; currentTarget: Element }) {
  const { target, currentTarget } = event;
  return (
    !(target instanceof Element) ||
    !currentTarget.contains(target) ||
    target.closest(ROW_CONTROLS) !== null
  );
}

function Cell({ children }: { children: ReactNode }) {
  return (
    <div role="gridcell" className="native-library-track__cell">
      {children}
    </div>
  );
}

type TrackLinkField = {
  label?: string | null;
  to?: To | null;
  state?: unknown;
  onOpen?: (() => void) | null;
};

type TrackCoverField = TrackLinkField & { src?: string | null; playLabel?: string };

export type TrackListRow = TrackPlayback & {
  key: string | number;
  section?: ReactNode;
  title: string;
  nativeTitle?: string | null;
  number: ReactNode;
  year?: string | null;
  time?: ReactNode;
  timeMissing?: boolean;
  badge?: ReactNode;
  subtitle?: ReactNode;
  downloadStatus?: DownloadStatus;
  detail?: ReactNode;
  reason?: ReactNode;
  addedBy?: string | null;
  addedAt?: number | null;
  trailing?: ReactNode;
  active?: boolean;
  missing?: boolean;
  popular?: boolean;
  status?: { label: string; kind: "active" | "queued" | "missing" } | null;
  titleLink?: { to: To; state?: unknown } | null;
  libraryTrackId?: number | string | null;
  favoriteId?: string | null;
  favoriteSong?: CatalogSong | null;
  cover?: TrackCoverField | null;
  artist?: TrackLinkField | null;
  album?: TrackLinkField | null;
  menu?: MusicMenu;
  renderMenu?: (actions: MusicMenuActions) => ReactNode;
  favorite?: FavoriteControl | null;
};

export { FavoriteButton } from "./FavoriteButton";

function resolvePlayingIndicatorState(row: Pick<TrackListRow, "loading" | "playing">) {
  if (row.loading) return "loading";
  return row.playing ? "playing" : "paused";
}

function PlayingIndicator({ row }: { row: Pick<TrackListRow, "loading" | "playing"> }) {
  const state = resolvePlayingIndicatorState(row);
  return (
    <span className={`track-playing-indicator is-${state}`} aria-hidden="true">
      <span />
      <span />
      <span />
    </span>
  );
}

function TrackCoverMedia({
  src,
  label,
  failed,
  onError,
}: {
  src?: string | null;
  label: string;
  failed: boolean;
  onError: () => void;
}) {
  if (src && !failed) {
    return (
      <ArtworkImage
        src={src}
        sizes="2.5rem"
        alt=""
        loading="lazy"
        decoding="async"
        onError={onError}
      />
    );
  }
  return (
    <span className="native-library-cover-fallback is-compact" aria-hidden="true">
      {label.trim().charAt(0).toUpperCase() || "—"}
    </span>
  );
}

function useFailedCover(src: string | null | undefined) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (failedSrc !== null && failedSrc !== src) {
    setFailedSrc(null);
  }
  const failed = Boolean(src) && failedSrc === src;
  return { failed, markFailed: () => setFailedSrc(src ?? null) };
}

function coverActionLabel(cover?: TrackCoverField | null) {
  return cover?.playLabel ?? `Open ${cover?.label || "album"}`;
}

function TrackCover({
  cover,
  indicator = null,
}: {
  cover?: TrackCoverField | null;
  indicator?: ReactNode;
}) {
  const { failed, markFailed } = useFailedCover(cover?.src);
  const label = cover?.label || "";
  const openLabel = coverActionLabel(cover);
  const content = (
    <TrackCoverMedia src={cover?.src} label={label} failed={failed} onError={markFailed} />
  );
  const overlay = indicator ? (
    <span className="native-library-track__cover-indicator">{indicator}</span>
  ) : null;
  if (cover?.to) {
    return (
      <RouteLink
        to={cover.to}
        state={cover.state}
        className="native-library-track__cover"
        aria-label={openLabel}
      >
        {content}
        {overlay}
      </RouteLink>
    );
  }
  if (cover?.onOpen) {
    return (
      <button
        type="button"
        className="native-library-track__cover"
        onClick={cover.onOpen}
        aria-label={openLabel}
      >
        {content}
        {overlay}
      </button>
    );
  }
  return (
    <span className="native-library-track__cover">
      {content}
      {overlay}
    </span>
  );
}

function TrackLink({ link, className }: { link?: TrackLinkField | null; className: string }) {
  if (!link?.label) return <span className={`native-library-track__link ${className}`} />;
  if (link.to) {
    return (
      <RouteLink
        to={link.to}
        state={link.state}
        className={`native-library-track__link ${className}`}
      >
        {link.label}
      </RouteLink>
    );
  }
  if (!link.onOpen) {
    return <span className={`native-library-track__link ${className}`}>{link.label}</span>;
  }
  return (
    <button
      type="button"
      className={`native-library-track__link ${className}`}
      onClick={link.onOpen}
    >
      {link.label}
    </button>
  );
}

function resolveAriaSort(active: boolean, direction: "asc" | "desc") {
  if (!active) return "none" as const;
  return direction === "asc" ? ("ascending" as const) : ("descending" as const);
}

function HeadingCell({
  id,
  label,
  sort,
  className = "",
}: {
  id: SortableHeading;
  label: string;
  sort: TrackSort | null;
  className?: string;
}) {
  const sortKey = SORTABLE_HEADINGS[id];
  if (!sort) {
    return (
      <span role="columnheader" className={className}>
        {label}
      </span>
    );
  }
  const active = sort.key === sortKey;
  const Icon = sort.direction === "asc" ? ArrowUp : ArrowDown;
  return (
    <span
      role="columnheader"
      className={className}
      aria-sort={resolveAriaSort(active, sort.direction)}
    >
      <button
        type="button"
        className="native-library-track__sort"
        onClick={() => sort.onSort(sortKey)}
      >
        {label}
        {active ? <Icon aria-hidden="true" /> : null}
      </button>
    </span>
  );
}

function buildTrackRowClassName(
  row: TrackListRow,
  index: number | null,
  drag: TrackRowDrag | null,
  isFlashed: boolean,
) {
  let dragClass = "";
  if (index === null) dragClass = " is-dragging";
  else if (drag?.dragging) dragClass = " is-drag-source";
  return [
    "native-library-track",
    dragClass.trim(),
    row.active ? "is-active" : "",
    isFlashed ? "is-search-focused" : "",
    trackAvailabilityClass(row),
  ]
    .filter(Boolean)
    .join(" ");
}

export function trackAvailabilityClass(row: TrackListRow) {
  if (row.previewOnly) return row.onPlay ? "is-preview" : "is-missing";
  return row.missing ? "is-missing" : "";
}

export function trackStatus(row: TrackListRow): TrackListRow["status"] {
  if (row.status) return row.status;
  return row.previewOnly && !row.onPlay ? { label: "No preview", kind: "missing" } : null;
}

function TrackStatusIcon({ kind }: { kind: "active" | "queued" | "missing" }) {
  if (kind === "active") return <DotLoader size="xs" label={null} />;
  if (kind === "queued") return <Clock aria-hidden="true" />;
  return <AlertTriangle aria-hidden="true" />;
}

function TrackRowLeading({
  Icon,
  row,
  playLabel,
}: {
  row: TrackListRow;
  playLabel: string;
  Icon: ReturnType<typeof playbackAction>["Icon"];
}) {
  const status = trackStatus(row);
  if (status) {
    return (
      <Tooltip content={status.label}>
        <span className="native-library-track__status" role="img" aria-label={status.label}>
          <TrackStatusIcon kind={status.kind} />
        </span>
      </Tooltip>
    );
  }
  if (row.onPlay) {
    return (
      <TooltipButton
        className="native-library-track__play"
        onClick={row.onPlay}
        label={playLabel}
        aria-label={playLabel}
      >
        <Icon aria-hidden="true" />
      </TooltipButton>
    );
  }
  return <span aria-hidden="true" />;
}

function TrackName({
  row,
  playback,
  playLabel,
}: {
  row: TrackListRow;
  playback: PlaybackControl | null;
  playLabel: string;
}) {
  if (!row.titleLink) return row.title;
  if (playback) {
    return (
      <button
        type="button"
        className="native-library-track__play-title"
        onClick={playback.toggle}
        aria-label={playLabel}
      >
        {row.title}
      </button>
    );
  }
  return (
    <RouteLink to={row.titleLink.to} state={row.titleLink.state}>
      {row.title}
    </RouteLink>
  );
}

function TrackSubtitle({ row }: { row: TrackListRow }) {
  const status = trackStatus(row);
  const nativeTitle = row.nativeTitle === row.title ? null : row.nativeTitle;
  const subtitle =
    nativeTitle && row.subtitle ? (
      <>
        {nativeTitle}
        <span className="native-library-track__subtitle"> · {row.subtitle}</span>
      </>
    ) : (
      nativeTitle || row.subtitle
    );
  if (!subtitle && !status && !row.downloadStatus) return null;
  return (
    <small className={nativeTitle ? "native-library-track__native" : undefined}>
      {status ? (
        <span className="native-library-track__mobile-status">
          {status.label}
          {subtitle || row.downloadStatus ? " · " : null}
        </span>
      ) : null}
      <TrackDownloadDetail status={row.downloadStatus}>{subtitle}</TrackDownloadDetail>
    </small>
  );
}

function TrackRowTitle({
  row,
  picking,
  playLabel,
  touchPlayback,
}: {
  row: TrackListRow;
  picking: boolean;
  playLabel: string;
  touchPlayback: PlaybackControl | null;
}) {
  const inner = (
    <>
      <span>
        {row.badge}
        <TrackName row={row} playback={touchPlayback} playLabel={playLabel} />
      </span>
      <TrackSubtitle row={row} />
      {row.detail ? <small className="native-library-track__detail">{row.detail}</small> : null}
    </>
  );
  if (row.onPlay && !row.titleLink && !picking) {
    return (
      <Tooltip content={row.title} placement="top" delay={500}>
        <button
          type="button"
          className="native-library-track__title"
          onClick={row.onPlay}
          aria-label={row.previewOnly ? playLabel : undefined}
        >
          {inner}
        </button>
      </Tooltip>
    );
  }
  return (
    <Tooltip content={row.title} placement="top" delay={500}>
      <span className="native-library-track__title">{inner}</span>
    </Tooltip>
  );
}

function TrackRowPopular({ popular }: { popular?: boolean }) {
  if (!popular) return <span className="native-library-track__popular" />;
  return (
    <Tooltip content="Popular on this album">
      <span className="native-library-track__popular" role="img" aria-label="Popular on this album">
        <Flame aria-hidden="true" />
      </span>
    </Tooltip>
  );
}

function TrackRowMenuCell({
  row,
  playback,
  bulkMenu,
  onLongPress,
}: {
  row: TrackListRow;
  playback: PlaybackControl | null;
  bulkMenu: BulkMenu | null;
  onLongPress?: () => void;
}) {
  if (bulkMenu) return <LibraryItemMenu {...bulkMenu} onLongPress={onLongPress} />;
  const actions = { favorite: row.favorite, playback, onLongPress };
  if (row.renderMenu) return row.renderMenu(actions);
  if (!row.menu && !row.favorite && !playback) return <span />;
  return <MusicItemMenu label={row.title || "Track"} {...row.menu} {...actions} />;
}

function TrackListHeader({
  rowIndex,
  isCollection,
  sort,
  showReason,
  showAddedBy,
  showYear,
  showAddedAt,
  showPopular,
}: {
  rowIndex: number | undefined;
  isCollection: boolean;
  sort: TrackSort | null;
  showReason: boolean;
  showAddedBy: boolean;
  showYear: boolean;
  showAddedAt: boolean;
  showPopular: boolean;
}) {
  return (
    <div
      className="native-library-track native-library-track--heading"
      role="row"
      aria-rowindex={rowIndex}
    >
      <span role="columnheader" />
      <HeadingCell id="number" label="#" sort={sort} className="native-library-track__number" />
      {isCollection ? <span role="columnheader" /> : null}
      <HeadingCell id="title" label="Title" sort={sort} />
      {isCollection ? (
        <HeadingCell
          id="artist"
          label="Artist"
          sort={sort}
          className="native-library-track__artist"
        />
      ) : null}
      {isCollection ? (
        <HeadingCell id="album" label="Album" sort={sort} className="native-library-track__album" />
      ) : null}
      {showReason ? (
        <span role="columnheader" className="native-library-track__reason">
          Why
        </span>
      ) : null}
      {showAddedBy ? (
        <span role="columnheader" className="native-library-track__added-by">
          Added by
        </span>
      ) : null}
      {showYear ? (
        <HeadingCell id="year" label="Year" sort={sort} className="native-library-track__year" />
      ) : null}
      {showAddedAt ? (
        <HeadingCell
          id="addedAt"
          label="Date added"
          sort={sort}
          className="native-library-track__added-at"
        />
      ) : null}
      {showPopular ? <span role="columnheader" /> : null}
      <span role="columnheader" className="native-library-track__time">
        Time
      </span>
      <span role="columnheader" />
      <span role="columnheader" />
    </div>
  );
}

function buildTrackListClassName({
  variant,
  showYear,
  showReason,
  showAddedBy,
  showAddedAt,
  wideTime,
  showPopular,
}: {
  variant: "collection" | "release" | "compact";
  showYear: boolean;
  showReason: boolean;
  showAddedBy: boolean;
  showAddedAt: boolean;
  wideTime: boolean;
  showPopular: boolean;
}) {
  return [
    "native-library-track-list",
    `native-library-track-list--${variant}`,
    showYear ? "native-library-track-list--year" : "",
    showReason ? "native-library-track-list--reason" : "",
    showAddedBy ? "native-library-track-list--added-by" : "",
    showAddedAt ? "native-library-track-list--added-at" : "",
    wideTime ? "native-library-track-list--wide-time" : "",
    showPopular ? "native-library-track-list--popular" : "",
  ]
    .filter(Boolean)
    .join(" ");
}

export type SelectionMenu = (
  keys: TrackListRow["key"][],
  retain: (keys: Set<string> | null) => void,
) => MusicMenu | null;

type TrackListProps = {
  label: string;
  rows: TrackListRow[];
  onReorder?: ((keys: TrackListRow["key"][]) => void) | null;
  showYear?: boolean;
  showReason?: boolean;
  showAddedBy?: boolean;
  showAddedAt?: boolean;
  wideTime?: boolean;
  variant?: "collection" | "release" | "compact";
  sort?: TrackSort | null;
  toolbar?: ReactNode;
  selectionMenu: SelectionMenu;
  highlightKey?: string | number | null;
};

function rowCover(row: TrackListRow, playLabel: string) {
  if (!row.onPlay || row.cover?.to || row.cover?.onOpen) return row.cover;
  return { ...row.cover, onOpen: row.onPlay, playLabel };
}

const TrackAddedAt = memo(function TrackAddedAt({
  addedAt,
}: {
  addedAt: number | null | undefined;
}) {
  if (addedAt == null) return <span className="native-library-track__added-at">—</span>;
  const date = new Date(addedAt);
  return (
    <time className="native-library-track__added-at" dateTime={date.toISOString()}>
      {formatDate(date, { year: "numeric", month: "short", day: "numeric" })}
    </time>
  );
});

function TrackArtist({ row }: { row: TrackListRow }) {
  return row.downloadStatus ? (
    <span className="native-library-track__artist track-download-artist">
      <TrackLink link={row.artist} className="track-download-artist__name" />
      <TrackDownloadStatus status={row.downloadStatus} separator={!!row.artist?.label} />
    </span>
  ) : (
    <TrackLink link={row.artist} className="native-library-track__artist" />
  );
}

function TrackRowDetailCells({
  row,
  showReason,
  showAddedBy,
  showYear,
  showAddedAt,
}: {
  row: TrackListRow;
  showReason: boolean;
  showAddedBy: boolean;
  showYear: boolean;
  showAddedAt: boolean;
}) {
  return (
    <>
      {showReason ? (
        <Cell>
          <span className="native-library-track__reason">{row.reason}</span>
        </Cell>
      ) : null}
      {showAddedBy ? (
        <Cell>
          <span className="native-library-track__added-by">{row.addedBy}</span>
        </Cell>
      ) : null}
      {showYear ? (
        <Cell>
          <span className="native-library-track__year">{row.year}</span>
        </Cell>
      ) : null}
      {showAddedAt ? (
        <Cell>
          <TrackAddedAt addedAt={row.addedAt} />
        </Cell>
      ) : null}
    </>
  );
}

function TrackRowCells({
  row,
  touchPlayback,
  trailing,
  onLongPress,
  picking,
  bulkMenu,
  hasCover,
  isCollection,
  showReason,
  showAddedBy,
  showYear,
  showAddedAt,
  showPopular,
}: {
  row: TrackListRow;
  touchPlayback: PlaybackControl | null;
  trailing: ReactNode;
  onLongPress?: () => void;
  picking: boolean;
  bulkMenu: BulkMenu | null;
  hasCover: boolean;
  isCollection: boolean;
  showReason: boolean;
  showAddedBy: boolean;
  showYear: boolean;
  showAddedAt: boolean;
  showPopular: boolean;
}) {
  const { Icon, label } = playbackAction(row);
  const playLabel = `${label} ${row.title}`;
  return (
    <>
      <Cell>
        <TrackRowLeading Icon={Icon} row={row} playLabel={playLabel} />
      </Cell>
      <Cell>
        <span className="native-library-track__number" aria-hidden="true">
          {row.active ? <PlayingIndicator row={row} /> : row.number}
        </span>
      </Cell>
      {hasCover ? (
        <Cell>
          <TrackCover
            cover={rowCover(row, playLabel)}
            indicator={row.active ? <PlayingIndicator row={row} /> : null}
          />
        </Cell>
      ) : null}
      <Cell>
        <TrackRowTitle
          row={row}
          picking={picking}
          playLabel={playLabel}
          touchPlayback={touchPlayback}
        />
        {row.previewOnly && row.onPlay ? <span className="sr-only">Preview</span> : null}
      </Cell>
      {isCollection ? (
        <>
          <Cell>
            <TrackArtist row={row} />
          </Cell>
          <Cell>
            <TrackLink link={row.album} className="native-library-track__album" />
          </Cell>
        </>
      ) : null}
      <TrackRowDetailCells
        row={row}
        showReason={showReason}
        showAddedBy={showAddedBy}
        showYear={showYear}
        showAddedAt={showAddedAt}
      />
      {showPopular ? (
        <Cell>
          <TrackRowPopular popular={row.popular} />
        </Cell>
      ) : null}
      <Cell>
        <span className={"native-library-track__time" + (row.timeMissing ? " is-missing" : "")}>
          {row.time}
        </span>
      </Cell>
      <Cell>{trailing ?? <span />}</Cell>
      <Cell>
        <TrackRowMenuCell
          row={row}
          onLongPress={onLongPress}
          playback={touchPlayback}
          bulkMenu={bulkMenu}
        />
      </Cell>
    </>
  );
}

function rowRole(index: number | null, rowIndexOf: (index: number) => number | undefined) {
  if (index === null) return { "aria-hidden": "true" as const };
  return { role: "row", "aria-rowindex": rowIndexOf(index) };
}

const SELECTION_SHORTCUTS = ["queue-next", "queue-add", "add-to-playlist", "favorite"];

function SelectionToolbar({
  count,
  menu,
  clear,
  selectAll,
}: {
  selectAll: (() => void) | null;
  count: number;
  menu: MusicMenu | null;
  clear: () => void;
}) {
  const items = menu?.items ?? [];
  const options = groupMenuItems(
    [
      selectAll && {
        id: "select-all",
        label: "Select all tracks",
        icon: Check,
        onSelect: selectAll,
      },
    ],
    items,
  );
  return (
    <>
      <strong role="status">{count} selected</strong>
      {SELECTION_SHORTCUTS.map((id) => {
        const item = items.find((entry) => entry.id === id);
        if (!item?.icon) return null;
        const { icon: Icon, label, disabled, submenuContent, onSelect } = item;
        const className = `native-library-icon-button track-selection__${id}`;
        if (submenuContent) {
          return (
            <LibraryItemMenu
              key={id}
              label={label}
              triggerLabel={label}
              triggerClassName={className}
              triggerIcon={<Icon />}
              triggerText={label}
              content={submenuContent}
              onMenuOpen={menu?.onMenuOpen}
            />
          );
        }
        return (
          <TooltipButton
            key={id}
            className={className}
            label={label}
            disabled={disabled}
            onClick={onSelect}
          >
            <Icon />
            {id !== "favorite" && <span>{label}</span>}
          </TooltipButton>
        );
      })}
      {options.length > 0 && (
        <LibraryItemMenu
          label={`${count} selected`}
          items={options}
          onMenuOpen={menu?.onMenuOpen}
          triggerClassName="native-library-icon-button"
          triggerIcon={<MoreHorizontal aria-hidden="true" />}
        />
      )}
      <TooltipButton className="native-library-icon-button" label="Clear selection" onClick={clear}>
        <X aria-hidden="true" />
      </TooltipButton>
    </>
  );
}

function selectionContextMenu(menu: MusicMenu | null, count: number): BulkMenu | null {
  if (!menu?.items?.length || count < 2) return null;
  const [first, ...rest] = menu.items;
  if (!first) return null;
  return {
    ...menu,
    label: `${count} selected tracks`,
    items: [{ ...first, sectionTitle: `${count} selected` }, ...rest],
  };
}

function useTrackPicking({
  rows,
  touch,
  toolbar,
  selectionMenu,
  rowRefs,
}: {
  rows: TrackListRow[];
  touch: boolean;
  toolbar: ReactNode;
  selectionMenu: SelectionMenu;
  rowRefs: RefObject<Map<string, HTMLDivElement>>;
}) {
  const [picked, setPicked] = useState<TrackSelectionState>(NO_TRACKS_SELECTED);
  const gridRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const pickedKeys = picked.keys.size
    ? rows.filter((row) => picked.keys.has(String(row.key))).map((row) => row.key)
    : [];
  const count = pickedKeys.length;
  if (count !== picked.keys.size) {
    setPicked({ ...picked, keys: new Set(pickedKeys.map(String)) });
  }
  const hasPicks = count > 0;
  const touchSelection = hasPicks && picked.touch;
  const picking = !touch || hasPicks;
  const clear = () => setPicked(NO_TRACKS_SELECTED);

  useEffect(() => {
    if (!hasPicks) return undefined;
    const clearOutside = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target || gridRef.current?.contains(target) || toolbarRef.current?.contains(target))
        return;
      if (target.closest("[role='menu'], [role='dialog'], [role='alertdialog'], .popup-backdrop"))
        return;
      setPicked(NO_TRACKS_SELECTED);
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) setPicked(NO_TRACKS_SELECTED);
    };
    document.addEventListener("pointerdown", clearOutside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", clearOutside);
      document.removeEventListener("keydown", escape);
    };
  }, [hasPicks]);

  const rowOrder = () => rows.map((row) => String(row.key));
  const retain = (keys: Set<string> | null) => {
    setPicked((current) => {
      if (current !== picked) return current;
      return keys?.size ? { ...current, keys, anchor: null } : NO_TRACKS_SELECTED;
    });
  };
  const showToolbar = Boolean(toolbar) && count >= (touchSelection ? 1 : 2);
  const menu = count > 1 || showToolbar ? selectionMenu(pickedKeys, retain) : null;
  const selectAll = (anchor: string | null) =>
    setPicked({ ...picked, keys: new Set(rowOrder()), anchor });
  const bulkMenu = selectionContextMenu(menu, count);
  const heading = showToolbar ? (
    <div className="collection-tracks__toolbar track-selection" ref={toolbarRef}>
      <SelectionToolbar
        count={count}
        menu={menu}
        clear={clear}
        selectAll={count < rows.length ? () => selectAll(picked.anchor) : null}
      />
    </div>
  ) : (
    toolbar
  );

  const step = (row: TrackListRow, by: number, range: boolean) => {
    const order = rowOrder();
    const next = order[order.indexOf(String(row.key)) + by];
    if (next === undefined) return false;
    setPicked((current) => selectTracks(current, order, next, { range }));
    rowRefs.current.get(next)?.focus();
    return true;
  };

  const keyActions: Record<string, (event: KeyboardEvent, row: TrackListRow) => boolean> = {
    Enter: (_event, row) => {
      row.onPlay?.();
      return true;
    },
    a: (event, row) => {
      if (!event.ctrlKey && !event.metaKey) return false;
      selectAll(picked.anchor ?? String(row.key));
      return true;
    },
    ArrowDown: (event, row) => step(row, 1, event.shiftKey),
    ArrowUp: (event, row) => step(row, -1, event.shiftKey),
  };

  const pickRow = (row: TrackListRow, index: number | null) => {
    const key = String(row.key);
    const selected = picked.keys.has(key);
    const onLongPress =
      toolbar && index !== null && !touchSelection
        ? () => setPicked((current) => startTouchSelection(current, key))
        : undefined;
    if (!picking || index === null)
      return { picking: false, bulkMenu: null, props: {}, onLongPress };
    return {
      picking: true,
      onLongPress,
      bulkMenu: selected ? bulkMenu : null,
      props: {
        "aria-selected": selected,
        tabIndex: -1,
        onClick: (event: MouseEvent<HTMLDivElement>) => {
          if (fromRowControl(event)) return;
          const toggle = event.ctrlKey || event.metaKey;
          const tap =
            touchSelection &&
            (!(event.nativeEvent instanceof PointerEvent) ||
              event.nativeEvent.pointerType !== "mouse");
          setPicked((current) =>
            selectTracks(current, rowOrder(), key, { toggle, range: event.shiftKey, touch: tap }),
          );
        },
        onDoubleClick: (event: MouseEvent<HTMLDivElement>) => {
          if (!touch && !touchSelection && !fromRowControl(event)) row.onPlay?.();
        },
        onContextMenu: (event: MouseEvent<HTMLDivElement>) => {
          const target = event.target instanceof Node ? event.target : null;
          if (selected || !event.currentTarget.contains(target)) return;
          setPicked((current) => selectTracks(current, rowOrder(), key));
        },
        onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
          const action = keyActions[event.key.length === 1 ? event.key.toLowerCase() : event.key];
          if (event.target === event.currentTarget && action?.(event, row)) event.preventDefault();
        },
      },
    };
  };

  return { gridRef, pickRow, heading, picking, touchSelection };
}

const TRACK_LIST_DEFAULTS = {
  variant: "collection" as "collection" | "release" | "compact",
  sort: null as TrackSort | null,
  highlightKey: null as string | number | null,
  showYear: false,
  showReason: false,
  showAddedBy: false,
  showAddedAt: false,
  wideTime: false,
  onReorder: null as ((keys: TrackListRow["key"][]) => void) | null,
};

function useTrackListVirtualizer({
  items,
  variant,
  pickedIndex,
  listNode,
}: {
  items: Array<{ key: string; section: boolean }>;
  variant: "collection" | "release" | "compact";
  pickedIndex: number;
  listNode: HTMLDivElement | null;
}) {
  const scroller = use(MainScrollContext);
  const windowed = variant !== "compact" && scroller !== null;
  const [scrollMargin, setScrollMargin] = useState(0);
  const [rowEstimate, setRowEstimate] = useState(
    () => learnedRowSizes.get(variant) ?? ROW_SIZE_ESTIMATE,
  );
  const [estimateVariant, setEstimateVariant] = useState(variant);
  if (estimateVariant !== variant) {
    setEstimateVariant(variant);
    setRowEstimate(learnedRowSizes.get(variant) ?? ROW_SIZE_ESTIMATE);
  }
  const getItemKey = useCallback((index: number) => items[index]?.key ?? index, [items]);
  const virtualizer = useVirtualizer({
    count: items.length,
    enabled: windowed,
    getScrollElement: () => scroller?.current ?? null,
    initialOffset: () => scroller?.current?.scrollTop ?? 0,
    getItemKey,
    estimateSize: (index) => (items[index]?.section ? SECTION_SIZE_ESTIMATE : rowEstimate),
    measureElement: (element, entry, instance) => {
      const size = measureElement(element, entry, instance);
      if (element.classList.contains("native-library-track")) {
        recordLearnedRowSize(learnedRowSizes, variant, size);
      }
      return size;
    },
    overscan: 12,
    scrollMargin,
    rangeExtractor: (range) => {
      const indexes = defaultRangeExtractor(range);
      return pickedIndex < 0 || indexes.includes(pickedIndex)
        ? indexes
        : [...indexes, pickedIndex].sort((left, right) => left - right);
    },
  });

  useLayoutEffect(() => {
    const main = scroller?.current;
    if (!windowed || !listNode || !main) return undefined;
    const update = () => {
      const next = Math.round(
        listNode.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop,
      );
      setScrollMargin((current) => (current === next ? current : next));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(main.firstElementChild ?? listNode);
    return () => observer.disconnect();
  }, [listNode, scroller, windowed]);

  return { windowed, scrollMargin, virtualizer };
}

export function TrackList(rawProps: TrackListProps) {
  const {
    label,
    rows,
    variant,
    sort,
    toolbar,
    selectionMenu,
    highlightKey,
    showYear,
    showReason,
    showAddedBy,
    showAddedAt,
    wideTime,
    onReorder,
  } = { ...TRACK_LIST_DEFAULTS, ...rawProps };
  const touch = useTouchControls();
  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  const { gridRef, pickRow, heading, picking, touchSelection } = useTrackPicking({
    rows,
    toolbar,
    touch,
    selectionMenu,
    rowRefs,
  });
  const [listNode, setListNode] = useState<HTMLDivElement | null>(null);
  const isCollection = variant === "collection";
  const hasCover = variant !== "release";
  const showPopular = rows.some((row) => row.popular);
  const items = useMemo(
    () =>
      rows.flatMap((row, rowIndex) => {
        const entry = { key: String(row.key), row, rowIndex, section: false };
        return row.section
          ? [{ ...entry, key: `section-${row.key}`, section: true }, entry]
          : [entry];
      }),
    [rows],
  );
  const ids = useMemo(() => rows.map((row) => row.key), [rows]);
  const [pickedKey, setPickedKey] = useState<string | null>(null);
  const pickedIndex =
    pickedKey === null || !onReorder ? -1 : items.findIndex((item) => item.key === pickedKey);

  const { windowed, scrollMargin, virtualizer } = useTrackListVirtualizer({
    items,
    variant,
    pickedIndex,
    listNode,
  });

  const [flashKey, setFlashKey] = useState<string | null>(null);
  const { key: navigationKey } = useLocation();
  const scrolledFor = useRef<string | null>(null);
  const target = highlightKey ? String(highlightKey) : null;
  const targetIndex = target === null ? -1 : items.findIndex((item) => item.key === target);

  useEffect(() => {
    if (target === null || targetIndex < 0 || scrolledFor.current === navigationKey) {
      return undefined;
    }
    // Layout resets the page scroll after child effects run, so scroll on the next frame.
    const frame = window.requestAnimationFrame(() => {
      scrolledFor.current = navigationKey;
      if (windowed) virtualizer.scrollToIndex(targetIndex, { align: "center" });
      else rowRefs.current.get(target)?.scrollIntoView({ block: "center" });
      setFlashKey(target);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [navigationKey, target, targetIndex, windowed, virtualizer]);

  useEffect(() => {
    if (!flashKey) return undefined;
    const timeout = window.setTimeout(() => setFlashKey(null), 2400);
    return () => window.clearTimeout(timeout);
  }, [flashKey]);

  const virtualItems = windowed ? virtualizer.getVirtualItems() : [];
  const favoriteFor = useTrackFavorites(
    rows,
    windowed
      ? virtualItems.map(({ index }) => items[index]?.rowIndex).filter((index) => index != null)
      : undefined,
  );
  const headerRows = Number(variant !== "compact");
  const rowIndexOf = (index: number) => (windowed ? index + headerRows + 1 : undefined);
  const previewHover = usePreviewHover();
  const measureRow = windowed ? virtualizer.measureElement : undefined;
  const renderRow = (row: TrackListRow, index: number | null, drag: TrackRowDrag | null) => {
    const key = String(row.key);
    const pick = pickRow(row, index);
    return (
      <TrackRowElement
        key={row.key}
        index={index}
        rowKey={key}
        dragRef={drag?.ref}
        measure={measureRow}
        rowRefs={rowRefs}
        style={drag?.style}
        className={buildTrackRowClassName(row, index, drag, flashKey === key)}
        data-library-menu-target
        {...previewHover(row.resolvePreview, { active: row.active, disabled: !row.onPlay })}
        {...rowRole(index, rowIndexOf)}
        aria-current={row.active ? "true" : undefined}
        {...pick.props}
        {...playlistDragProps(!touch && !onReorder, pick.bulkMenu, row.menu)}
      >
        <TrackRowCells
          row={
            (row.libraryTrackId != null || row.favoriteId || row.favoriteSong) && !row.favorite
              ? { ...row, favorite: favoriteFor(row) }
              : row
          }
          touchPlayback={touch ? trackPlayback(row) : null}
          trailing={drag?.handle ?? row.trailing}
          onLongPress={pick.onLongPress}
          picking={pick.picking}
          bulkMenu={pick.bulkMenu}
          hasCover={hasCover}
          isCollection={isCollection}
          showReason={showReason}
          showAddedBy={showAddedBy}
          showYear={showYear}
          showAddedAt={showAddedAt}
          showPopular={showPopular}
        />
      </TrackRowElement>
    );
  };

  const renderItem = (index: number, SortableRow: SortableTrackRowComponent | null) => {
    const item = items[index];
    if (!item) return null;
    if (item.section) {
      return (
        <div
          key={item.key}
          data-index={index}
          ref={measureRow}
          className="native-library-track-section"
          role="row"
          aria-rowindex={rowIndexOf(index)}
        >
          <div role="gridcell">{item.row.section}</div>
        </div>
      );
    }
    if (!SortableRow) return renderRow(item.row, index, null);
    return (
      <SortableRow key={item.key} id={item.row.key} title={item.row.title}>
        {(drag) =>
          renderRow(
            item.row,
            index,
            pinned?.index === index
              ? {
                  ...drag,
                  style: {
                    ...drag.style,
                    position: "absolute",
                    insetInline: 0,
                    top: pinned.start - scrollMargin,
                  },
                }
              : drag,
          )
        }
      </SortableRow>
    );
  };

  const pinned = virtualItems.find(
    (item) =>
      item.index === pickedIndex &&
      !virtualItems.some((other) => Math.abs(other.index - pickedIndex) === 1),
  );
  const shown = virtualItems.filter((item) => item !== pinned);
  const first = shown[0];
  const renderList = (SortableRow: SortableTrackRowComponent | null) => (
    <div
      ref={setListNode}
      role="rowgroup"
      style={
        windowed
          ? {
              position: "relative",
              height: virtualizer.getTotalSize(),
              overflowAnchor: "none",
            }
          : undefined
      }
    >
      {windowed ? (
        <>
          {pinned ? renderItem(pinned.index, SortableRow) : null}
          <div role="none" style={virtualSliceStyle(first ? first.start - scrollMargin : 0)}>
            {shown.map((item) => renderItem(item.index, SortableRow))}
          </div>
        </>
      ) : (
        items.map((_, index) => renderItem(index, SortableRow))
      )}
    </div>
  );

  const overlayRow = (id: TrackListRow["key"]) => {
    const row = rows.find((entry) => entry.key === id);
    if (!row) return null;
    return renderRow(row, null, {
      ref: () => undefined,
      style: {},
      dragging: true,
      handle: (
        <span className="native-library-track__grip" aria-hidden="true">
          <GripVertical aria-hidden="true" />
        </span>
      ),
    });
  };

  return (
    <>
      {heading}
      <div
        ref={gridRef}
        className={buildTrackListClassName({
          variant,
          showYear,
          showReason,
          showAddedBy,
          showAddedAt,
          wideTime,
          showPopular,
        })}
        role="grid"
        aria-label={label}
        data-windowed={windowed ? "" : undefined}
        data-touch-selection={touchSelection || undefined}
        aria-multiselectable={picking}
        aria-rowcount={rowIndexOf(items.length - 1)}
      >
        {variant === "compact" ? null : (
          <TrackListHeader
            rowIndex={rowIndexOf(-1)}
            isCollection={isCollection}
            sort={sort}
            showReason={showReason}
            showAddedBy={showAddedBy}
            showYear={showYear}
            showAddedAt={showAddedAt}
            showPopular={showPopular}
          />
        )}
        {onReorder ? (
          <Suspense fallback={renderList(null)}>
            <SortableTrackList
              ids={ids}
              titleOf={(id) => rows.find((row) => row.key === id)?.title || "Track"}
              onReorder={onReorder}
              overlay={overlayRow}
              onPickUp={(id) => setPickedKey(String(id))}
            >
              {(SortableRow) => renderList(SortableRow)}
            </SortableTrackList>
          </Suspense>
        ) : (
          renderList(null)
        )}
      </div>
    </>
  );
}
