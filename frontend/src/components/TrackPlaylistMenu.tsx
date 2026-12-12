import type { MouseEvent as ReactMouseEvent, ReactNode, RefObject } from "react";
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useQuery } from "@tanstack/react-query";
import { trackAddLabel } from "../utils/trackDownloadLabel";
import { ChevronRight, Download, Plus, Trash2 } from "./icons";
import type { IconComponent } from "./icons";
import AddActionButton from "./AddActionButton";
import { useActiveDownloads } from "../hooks/useActiveDownloads";
import { DotLoader } from "./DotLoader";
import SearchLibraryCheck from "./SearchLibraryCheck";
import TooltipButton from "./TooltipButton";
import { useSubmenuPanelPosition } from "./LibraryItemMenu";
import Tooltip from "./Tooltip";
import type { StaticPlaylist } from "../utils/playlistStats.ts";
import { playlistsContainingQueryOptions } from "../utils/playlistQueryOptions.ts";
import { useHiddenPlaylistTracks } from "../contexts/PlaylistBulkActions.ts";

export type SharedPlaylist = StaticPlaylist;

export type PlaylistTrackIdentity = {
  artistName?: string | null;
  artist?: string | null;
  artist_name?: string | null;
  trackName?: string | null;
  title?: string | null;
  name?: string | null;
  track?: string | null;
  albumName?: string | null;
  album?: string | null;
  artistMbid?: string | null;
  artistId?: string | number | null;
  albumMbid?: string | null;
  releaseGroupMbid?: string | null;
  albumId?: string | number | null;
  trackMbid?: string | null;
  recordingMbid?: string | null;
  recordingId?: string | null;
  mbid?: string | null;
  releaseYear?: string | number | null;
  year?: string | number | null;
};

export type PlaylistSelection =
  | { mode: "new"; name: string }
  | { mode: "existing"; playlistId: string };

export type PlaylistRemoval = { playlistId: string; jobId: string };

export type QueueMenuItem = {
  id: string;
  label: string;
  icon: IconComponent;
  disabled: boolean;
  onSelect: () => void;
};

export type TrackPlaylistMenuHandle = {
  open: (anchorEl: HTMLElement | null) => Promise<void>;
  close: () => void;
};

type TrackPlaylistPickerProps = {
  track?: PlaylistTrackIdentity | null;
  playlists?: SharedPlaylist[];
  loading?: boolean;
  saving?: boolean;
  error?: string;
  defaultNewPlaylistName?: string;
  excludedPlaylistIds?: string[];
  onSelect?: (target: PlaylistSelection) => void | Promise<void>;
  onRemove?: (removal: PlaylistRemoval) => void | Promise<void>;
};

function firstNonEmpty(...values: (string | number | null | undefined)[]) {
  for (const value of values) {
    if (value != null && String(value).trim()) return String(value).trim();
  }
  return "";
}

function normalizeTrackForSharedIdentity(track: PlaylistTrackIdentity | null | undefined) {
  if (!track || typeof track !== "object" || Array.isArray(track)) {
    return null;
  }
  const artistName = firstNonEmpty(track.artistName, track.artist, track.artist_name);
  const trackName = firstNonEmpty(track.trackName, track.title, track.name, track.track);
  if (!artistName || !trackName) return null;
  return {
    artistName,
    trackName,
    albumName: firstNonEmpty(track.albumName, track.album),
    artistMbid: firstNonEmpty(track.artistMbid, track.artistId),
    albumMbid: firstNonEmpty(track.albumMbid, track.releaseGroupMbid, track.albumId),
    trackMbid: firstNonEmpty(track.trackMbid, track.recordingMbid, track.recordingId, track.mbid),
    releaseYear: firstNonEmpty(track.releaseYear, track.year),
  };
}

function useAvailablePlaylists(playlists: SharedPlaylist[], excludedPlaylistIds: string[]) {
  return useMemo(() => {
    const excluded = new Set(
      (Array.isArray(excludedPlaylistIds) ? excludedPlaylistIds : [])
        .map((entry) => String(entry || "").trim())
        .filter(Boolean),
    );
    return (Array.isArray(playlists) ? playlists : []).filter(
      (playlist) =>
        playlist.importSource?.syncEnabled !== true &&
        !excluded.has(String(playlist.id || "").trim()),
    );
  }, [excludedPlaylistIds, playlists]);
}

function PlaylistPickerRow({
  playlist,
  jobId,
  alreadyAdded,
  saving,
  onSelect,
  onRemove,
}: {
  playlist: SharedPlaylist;
  jobId: string | null | undefined;
  alreadyAdded: boolean;
  saving: boolean;
  onSelect?: (target: PlaylistSelection) => void | Promise<void>;
  onRemove?: (removal: PlaylistRemoval) => void | Promise<void>;
}) {
  const canRemove = Boolean(alreadyAdded && jobId && onRemove);
  let tooltip: string | undefined;
  let ariaLabel = `Add to ${playlist.name}`;
  if (alreadyAdded) {
    tooltip = canRemove ? `Remove from ${playlist.name}` : `Already in ${playlist.name}`;
    ariaLabel = canRemove ? `Remove from ${playlist.name}` : `${playlist.name}, already added`;
  }
  return (
    <Tooltip content={tooltip}>
      <button
        type="button"
        className="artist-menu-item"
        onClick={() => {
          if (canRemove && jobId) {
            void onRemove?.({ playlistId: playlist.id, jobId });
            return;
          }
          void onSelect?.({ mode: "existing", playlistId: playlist.id });
        }}
        disabled={saving || (alreadyAdded && !canRemove)}
        aria-label={ariaLabel}
      >
        <span className="artist-track-title">{playlist.name}</span>
        {alreadyAdded ? (
          <SearchLibraryCheck size="sm" className="artist-playlist-menu__check" />
        ) : null}
      </button>
    </Tooltip>
  );
}

export function TrackPlaylistPickerContent({
  track = null,
  playlists = [],
  loading = false,
  saving = false,
  error = "",
  defaultNewPlaylistName = "Playlist",
  excludedPlaylistIds = [],
  onSelect,
  onRemove,
}: TrackPlaylistPickerProps) {
  const availablePlaylists = useAvailablePlaylists(playlists, excludedPlaylistIds);
  const { data: containing } = useQuery(
    playlistsContainingQueryOptions(normalizeTrackForSharedIdentity(track)),
  );
  const hidden = useHiddenPlaylistTracks();

  if (loading) {
    return (
      <div className="artist-menu-item">
        <DotLoader size="sm" label={null} />
        Loading playlists
      </div>
    );
  }

  return (
    <>
      <button
        type="button"
        className="artist-menu-item playlist-menu-new"
        onClick={() =>
          onSelect?.({
            mode: "new",
            name: defaultNewPlaylistName,
          })
        }
        disabled={saving}
      >
        <Plus className="artist-icon-sm" />
        <span className="artist-track-title">New playlist</span>
      </button>
      {availablePlaylists.length > 0 ? (
        <div className="artist-playlist-menu__scroll">
          {availablePlaylists.map((playlist) => {
            const jobId = containing?.get(playlist.id);
            const alreadyAdded = Boolean(jobId) && !hidden.get(playlist.id)?.has(jobId ?? "");
            return (
              <PlaylistPickerRow
                key={playlist.id}
                playlist={playlist}
                jobId={jobId}
                alreadyAdded={alreadyAdded}
                saving={saving}
                onSelect={onSelect}
                onRemove={onRemove}
              />
            );
          })}
        </div>
      ) : null}
      {error ? <div className="artist-error-text">{error}</div> : null}
    </>
  );
}

type TrackPlaylistSubmenuProps = TrackPlaylistPickerProps & {
  label: ReactNode;
  icon?: IconComponent;
  onClose?: () => void;
  toggleOnClick?: boolean;
  isOpen?: boolean;
  onToggle?: () => void;
};

const SUBMENU_DEFAULTS = {
  icon: Plus,
  track: null as PlaylistTrackIdentity | null,
  playlists: [] as SharedPlaylist[],
  loading: false,
  saving: false,
  error: "",
  defaultNewPlaylistName: "Playlist",
  excludedPlaylistIds: [] as string[],
  toggleOnClick: false,
  isOpen: false,
};

export function TrackPlaylistSubmenu(rawProps: TrackPlaylistSubmenuProps) {
  const {
    label,
    icon: Icon,
    track,
    playlists,
    loading,
    saving,
    error,
    defaultNewPlaylistName,
    excludedPlaylistIds,
    onSelect,
    onClose,
    toggleOnClick,
    isOpen,
    onToggle,
  } = { ...SUBMENU_DEFAULTS, ...rawProps };
  const [internalOpen, setInternalOpen] = useState(false);
  const submenuOpen = typeof onToggle === "function" ? isOpen : internalOpen;
  const { panelRef, panelTop, keepPanelInViewport } = useSubmenuPanelPosition(
    submenuOpen,
    `${loading}:${playlists.length}`,
  );

  const handleSelect = async (target: PlaylistSelection) => {
    await onSelect?.(target);
    onClose?.();
  };

  const handleTriggerClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (onToggle) onToggle();
    else setInternalOpen((value) => !value);
  };

  const openVisible = toggleOnClick && submenuOpen;

  return (
    <div
      className={`artist-menu-submenu${openVisible ? " is-open" : ""}`}
      onPointerEnter={keepPanelInViewport}
      onFocusCapture={keepPanelInViewport}
    >
      <button
        type="button"
        className="artist-menu-item artist-menu-submenu__trigger"
        role="menuitem"
        tabIndex={toggleOnClick ? undefined : 0}
        aria-expanded={toggleOnClick ? submenuOpen : undefined}
        onClick={toggleOnClick ? handleTriggerClick : undefined}
      >
        <span className="artist-menu-item__main">
          <Icon className="artist-icon-sm" />
          {label}
        </span>
        <ChevronRight
          className={`artist-icon-sm${openVisible ? " artist-chevron--open" : ""}`}
          aria-hidden="true"
        />
      </button>
      <div className="artist-menu-submenu__panel" ref={panelRef} style={{ top: panelTop }}>
        <TrackPlaylistPickerContent
          track={track}
          playlists={playlists}
          loading={loading}
          saving={saving}
          error={error}
          defaultNewPlaylistName={defaultNewPlaylistName}
          excludedPlaylistIds={excludedPlaylistIds}
          onSelect={handleSelect}
        />
      </div>
    </div>
  );
}

type TrackPlaylistRemoveSubmenuProps = {
  track?: PlaylistTrackIdentity | null;
  playlists?: SharedPlaylist[];
  saving?: boolean;
  error?: string;
  onSelect?: (removal: PlaylistRemoval) => void | Promise<void>;
  onClose?: () => void;
  toggleOnClick?: boolean;
  isOpen?: boolean;
  onToggle?: () => void;
};

const REMOVE_SUBMENU_DEFAULTS = {
  track: null as PlaylistTrackIdentity | null,
  playlists: [] as SharedPlaylist[],
  saving: false,
  error: "",
  toggleOnClick: false,
  isOpen: false,
};

export function TrackPlaylistRemoveSubmenu(rawProps: TrackPlaylistRemoveSubmenuProps) {
  const { track, playlists, saving, error, onSelect, onClose, toggleOnClick, isOpen, onToggle } = {
    ...REMOVE_SUBMENU_DEFAULTS,
    ...rawProps,
  };
  const [internalOpen, setInternalOpen] = useState(false);
  const submenuOpen = typeof onToggle === "function" ? isOpen : internalOpen;
  const { data: containing } = useQuery(
    playlistsContainingQueryOptions(normalizeTrackForSharedIdentity(track)),
  );
  const hidden = useHiddenPlaylistTracks();
  const removablePlaylists = playlists.flatMap((playlist) => {
    if (playlist.importSource?.syncEnabled === true) return [];
    const jobId = containing?.get(playlist.id);
    return jobId && !hidden.get(playlist.id)?.has(jobId) ? [{ playlist, jobId }] : [];
  });

  if (!removablePlaylists.length) return null;

  const handleSelect = async (playlistId: string, jobId: string) => {
    await onSelect?.({ playlistId, jobId });
    onClose?.();
  };

  const openVisible = toggleOnClick && submenuOpen;

  return (
    <div className={`artist-menu-submenu${openVisible ? " is-open" : ""}`}>
      <button
        type="button"
        className="artist-menu-item artist-menu-submenu__trigger"
        role="menuitem"
        aria-expanded={toggleOnClick ? submenuOpen : undefined}
        onClick={(event) => {
          event.stopPropagation();
          if (toggleOnClick) {
            if (onToggle) onToggle();
            else setInternalOpen((value) => !value);
          }
        }}
      >
        <span className="artist-menu-item__main">
          <Trash2 className="artist-icon-sm" />
          Remove from playlist
        </span>
        <ChevronRight
          className={`artist-icon-sm${openVisible ? " artist-chevron--open" : ""}`}
          aria-hidden="true"
        />
      </button>
      <div className="artist-menu-submenu__panel">
        {removablePlaylists.map(({ playlist, jobId }) => (
          <button
            type="button"
            className="artist-menu-item artist-menu-item--danger"
            key={playlist.id}
            onClick={() => handleSelect(playlist.id, jobId)}
            disabled={saving}
          >
            {playlist.name}
          </button>
        ))}
        {error ? <div className="artist-error-text">{error}</div> : null}
      </div>
    </div>
  );
}

type TrackPlaylistMenuProps = TrackPlaylistPickerProps & {
  disabled?: boolean;
  triggerLabel?: string;
  triggerVariant?: "expand" | "kebab" | "compact" | "hidden";
  icon?: IconComponent;
  onAddToLibrary?: ((track: PlaylistTrackIdentity | null) => unknown) | null;
  librarySaving?: boolean;
  queueItems?: QueueMenuItem[];
  onLoadPlaylists?: () => Promise<unknown>;
  onOpenChange?: (open: boolean) => void;
  menuVariant?: "preview-tracks" | "search-suggestion";
};

function resolveKebabTriggerLabel(
  hasQueueItems: boolean,
  hasLibraryAction: boolean,
  triggerLabel: string,
) {
  if (hasQueueItems) {
    return hasLibraryAction ? "Add to queue, library, or playlist" : "Add to queue or playlist";
  }
  return hasLibraryAction ? "Add to Library or playlist" : triggerLabel;
}

function TrackPlaylistMenuTrigger({
  buttonRef,
  triggerVariant,
  triggerLabel,
  TriggerIcon,
  hasQueueItems,
  hasLibraryAction,
  saving,
  librarySaving,
  downloading,
  disabled,
  open,
  onOpen,
}: {
  buttonRef: RefObject<HTMLButtonElement | null>;
  triggerVariant: "expand" | "kebab" | "compact" | "hidden";
  triggerLabel: string;
  TriggerIcon: IconComponent;
  hasQueueItems: boolean;
  hasLibraryAction: boolean;
  saving: boolean;
  librarySaving: boolean;
  downloading: boolean;
  disabled: boolean;
  open: boolean;
  onOpen: (event: ReactMouseEvent<HTMLElement>) => void;
}) {
  if (triggerVariant === "hidden") return null;
  if (triggerVariant === "kebab") {
    return (
      <AddActionButton
        ref={buttonRef}
        label={resolveKebabTriggerLabel(hasQueueItems, hasLibraryAction, triggerLabel)}
        icon={Plus}
        isLoading={saving || librarySaving}
        busy={downloading}
        loadingLabel={downloading ? "Downloading" : null}
        disabled={disabled}
        onClick={onOpen}
        aria-haspopup="menu"
        aria-expanded={open}
      />
    );
  }
  if (triggerVariant === "compact") {
    return (
      <TooltipButton
        ref={buttonRef}
        type="button"
        className={`btn btn-secondary btn-icon btn-xs${open ? " btn-neutral-active" : ""}`}
        onClick={onOpen}
        label={triggerLabel}
        aria-label={triggerLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={saving || disabled}
      >
        {saving ? <DotLoader size="xs" label={null} /> : <TriggerIcon className="artist-icon-xs" />}
      </TooltipButton>
    );
  }
  return (
    <AddActionButton
      ref={buttonRef}
      label={triggerLabel}
      icon={TriggerIcon}
      isLoading={saving}
      disabled={disabled}
      onClick={onOpen}
      aria-haspopup="menu"
      aria-expanded={open}
    />
  );
}

function TrackPlaylistKebabPanel({
  track,
  playlists,
  loading,
  saving,
  librarySaving,
  downloading,
  disabled,
  error,
  defaultNewPlaylistName,
  excludedPlaylistIds,
  queueItems,
  openSubmenu,
  onToggleSubmenu,
  onAddToLibrary,
  onSelect,
  onClose,
}: {
  track: PlaylistTrackIdentity | null;
  playlists: SharedPlaylist[];
  loading: boolean;
  saving: boolean;
  librarySaving: boolean;
  downloading: boolean;
  disabled: boolean;
  error: string;
  defaultNewPlaylistName: string;
  excludedPlaylistIds: string[];
  queueItems: QueueMenuItem[];
  openSubmenu: boolean;
  onToggleSubmenu: () => void;
  onAddToLibrary?: ((track: PlaylistTrackIdentity | null) => unknown) | null;
  onSelect?: (target: PlaylistSelection) => void | Promise<void>;
  onClose: () => void;
}) {
  return (
    <>
      {queueItems.map((item) => {
        const ItemIcon = item.icon;
        return (
          <button
            key={item.id}
            type="button"
            className="artist-menu-item"
            disabled={item.disabled}
            onClick={() => {
              item.onSelect();
              onClose();
            }}
          >
            <span className="artist-menu-item__main">
              <ItemIcon className="artist-icon-sm" />
              {item.label}
            </span>
          </button>
        );
      })}
      {queueItems.length > 0 && (onAddToLibrary || onSelect) ? (
        <div className="native-library-item-menu__separator" />
      ) : null}
      {onAddToLibrary ? (
        <button
          type="button"
          className="artist-menu-item"
          onClick={async () => {
            await onAddToLibrary(track);
            onClose();
          }}
          disabled={saving || librarySaving || downloading || disabled}
        >
          <span className="artist-menu-item__main">
            {downloading ? (
              <DotLoader size="xs" label={null} />
            ) : (
              <Download className="artist-icon-sm" />
            )}
            {trackAddLabel(downloading, librarySaving)}
          </span>
        </button>
      ) : null}
      {onSelect ? (
        <TrackPlaylistSubmenu
          label="Add to playlist"
          icon={Plus}
          track={track}
          playlists={playlists}
          loading={loading}
          saving={saving}
          error={error}
          defaultNewPlaylistName={defaultNewPlaylistName}
          excludedPlaylistIds={excludedPlaylistIds}
          onSelect={onSelect}
          onClose={onClose}
          toggleOnClick
          isOpen={openSubmenu}
          onToggle={onToggleSubmenu}
        />
      ) : null}
    </>
  );
}

const MENU_DEFAULTS = {
  track: null as PlaylistTrackIdentity | null,
  playlists: [] as SharedPlaylist[],
  loading: false,
  saving: false,
  disabled: false,
  error: "",
  defaultNewPlaylistName: "Playlist",
  excludedPlaylistIds: [] as string[],
  triggerLabel: "Add to playlist",
  triggerVariant: "expand" as "expand" | "kebab" | "compact" | "hidden",
  icon: Plus,
  librarySaving: false,
  queueItems: [] as QueueMenuItem[],
};

function buildPlaylistMenuClassName(menuVariant?: "preview-tracks" | "search-suggestion") {
  return [
    "artist-playlist-menu",
    menuVariant === "preview-tracks" ? "artist-playlist-menu--preview-tracks" : "",
    menuVariant === "search-suggestion" ? "artist-playlist-menu--search-suggestion" : "",
  ]
    .filter(Boolean)
    .join(" ");
}

export const TrackPlaylistMenu = forwardRef<TrackPlaylistMenuHandle, TrackPlaylistMenuProps>(
  function TrackPlaylistMenu(rawProps, ref) {
    const {
      track,
      playlists,
      loading,
      saving,
      disabled,
      error,
      defaultNewPlaylistName,
      excludedPlaylistIds,
      triggerLabel,
      triggerVariant,
      icon: TriggerIcon,
      onAddToLibrary,
      librarySaving,
      queueItems,
      onLoadPlaylists,
      onSelect,
      onOpenChange,
      menuVariant,
    } = { ...MENU_DEFAULTS, ...rawProps };

    const [open, setOpen] = useState(false);
    const [openSubmenu, setOpenSubmenu] = useState(false);
    const [menuPosition, setMenuPosition] = useState({ top: 0, left: 0 });
    const menuRef = useRef<HTMLDivElement>(null);
    const panelRef = useRef<HTMLDivElement>(null);
    const buttonRef = useRef<HTMLButtonElement>(null);
    const { isTrackDownloading } = useActiveDownloads();
    const downloading = Boolean(onAddToLibrary) && isTrackDownloading(track);

    useEffect(() => {
      if (!open) return undefined;
      const handlePointerDown = (event: PointerEvent) => {
        const target = event.target instanceof Node ? event.target : null;
        if (menuRef.current?.contains(target) || panelRef.current?.contains(target)) {
          return;
        }
        setOpen(false);
        setOpenSubmenu(false);
        onOpenChange?.(false);
      };
      const handleViewportChange = (event: Event) => {
        if (
          event.type === "scroll" &&
          event.target instanceof Node &&
          panelRef.current?.contains(event.target)
        )
          return;
        setOpen(false);
        setOpenSubmenu(false);
        onOpenChange?.(false);
      };
      document.addEventListener("pointerdown", handlePointerDown);
      window.addEventListener("resize", handleViewportChange);
      window.addEventListener("scroll", handleViewportChange, true);
      return () => {
        document.removeEventListener("pointerdown", handlePointerDown);
        window.removeEventListener("resize", handleViewportChange);
        window.removeEventListener("scroll", handleViewportChange, true);
      };
    }, [onOpenChange, open]);

    const positionMenuFromAnchor = (anchorEl: HTMLElement | null) => {
      const rect = anchorEl?.getBoundingClientRect();
      if (!rect) return;
      const menuWidth = 256;
      setMenuPosition({
        top: rect.bottom + 8,
        left: Math.max(12, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 12)),
      });
    };

    const openMenu = async (anchorEl: HTMLElement | null) => {
      positionMenuFromAnchor(anchorEl || buttonRef.current);
      setOpen(true);
      onOpenChange?.(true);
      await onLoadPlaylists?.();
    };

    const closeMenu = () => {
      setOpen(false);
      setOpenSubmenu(false);
      onOpenChange?.(false);
    };

    useImperativeHandle(ref, () => ({
      open: openMenu,
      close: closeMenu,
    }));

    const handleOpen = async (event: React.MouseEvent<HTMLElement>) => {
      event.stopPropagation();
      if (open) {
        closeMenu();
        return;
      }
      await openMenu(buttonRef.current);
    };

    const handleSelect = async (target: PlaylistSelection) => {
      await onSelect?.(target);
      closeMenu();
    };

    const isKebab = triggerVariant === "kebab";

    return (
      <div className="artist-relative" ref={menuRef}>
        <TrackPlaylistMenuTrigger
          buttonRef={buttonRef}
          triggerVariant={triggerVariant}
          triggerLabel={triggerLabel}
          TriggerIcon={TriggerIcon}
          hasQueueItems={queueItems.length > 0}
          hasLibraryAction={Boolean(onAddToLibrary)}
          saving={saving}
          librarySaving={librarySaving}
          downloading={downloading}
          disabled={disabled}
          open={open}
          onOpen={handleOpen}
        />

        {open
          ? createPortal(
              <div
                ref={panelRef}
                className={buildPlaylistMenuClassName(menuVariant)}
                style={{ top: menuPosition.top, left: menuPosition.left }}
                onClick={(event) => event.stopPropagation()}
              >
                {isKebab ? (
                  <TrackPlaylistKebabPanel
                    track={track}
                    playlists={playlists}
                    loading={loading}
                    saving={saving}
                    librarySaving={librarySaving}
                    downloading={downloading}
                    disabled={disabled}
                    error={error}
                    defaultNewPlaylistName={defaultNewPlaylistName}
                    excludedPlaylistIds={excludedPlaylistIds}
                    queueItems={queueItems}
                    openSubmenu={openSubmenu}
                    onToggleSubmenu={() => setOpenSubmenu((current) => !current)}
                    onAddToLibrary={onAddToLibrary}
                    onSelect={onSelect}
                    onClose={closeMenu}
                  />
                ) : (
                  <TrackPlaylistPickerContent
                    track={track}
                    playlists={playlists}
                    loading={loading}
                    saving={saving}
                    error={error}
                    defaultNewPlaylistName={defaultNewPlaylistName}
                    excludedPlaylistIds={excludedPlaylistIds}
                    onSelect={handleSelect}
                  />
                )}
              </div>,
              document.body,
            )
          : null}
      </div>
    );
  },
);
