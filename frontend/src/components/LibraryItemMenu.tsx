import { createPortal } from "react-dom";
import {
  forwardRef,
  useCallback,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ForwardedRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ComponentType,
  type ReactNode,
  type RefObject,
} from "react";
import { Check, ChevronLeft, ChevronRight, ExternalLink, MoreVertical } from "./icons";
import type { To } from "react-router";
import TooltipButton from "./TooltipButton";
import { dismissTooltips } from "./tooltip-interaction";
import { vibrateDevice } from "../utils/browserCapabilities.ts";
import { DotLoader } from "./DotLoader";
import RouteLink from "./RouteLink";
import { PopupBackdrop } from "./PopupBackdrop";
import { useSheetDrag } from "../hooks/useSheetDrag.ts";
import { useMediaQuery } from "../hooks/useMediaQuery.ts";
import { moveRovingFocus } from "../utils/rovingFocus.ts";
import type { PlaylistSaveTrack } from "../utils/queueSaveTrack.ts";

type MenuIcon = ComponentType<{ className?: string }>;

const MENU_ITEM_SELECTOR = "button:not(:disabled), a[role=menuitem]";
const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP_PX = 10;
const RELEASE_TAP_MS = 100;

export type AddTracks = (
  tracks: PlaylistSaveTrack[],
  target: { mode: "existing"; playlistId: string },
) => Promise<unknown>;

export type LibraryMenuItem = {
  id: string;
  label: string;
  description?: string;
  icon?: MenuIcon;
  disabled?: boolean;
  danger?: boolean;
  accent?: "success";
  selected?: boolean;
  checked?: boolean;
  radio?: boolean;
  separatorBefore?: boolean;
  sectionTitle?: string;
  closeBeforeSelect?: boolean;
  keepOpen?: boolean;
  onSelect?: (event?: ReactMouseEvent<HTMLElement>) => unknown;
  addToPlaylist?: (
    target: { mode: "existing"; playlistId: string },
    addTracks?: AddTracks | null,
  ) => unknown;
  excludedPlaylistIds?: readonly string[] | undefined;
  onPrepare?: () => void;
  onPrepareNow?: () => void;
  onCancelPrepare?: () => void;
  submenuItems?: LibraryMenuItem[];
  submenuContent?: (props: { closeMenu: (restoreFocus?: boolean) => void }) => ReactNode;
  to?: To;
  state?: unknown;
  href?: string;
  trailing?: ReactNode;
  render?: (props: { closeMenu: (restoreFocus?: boolean) => void }) => ReactNode;
};

/** The menu can open under the finger, so the tap that ends a long press must not pick from it. */
function ignoreReleaseTap() {
  const ignore = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };
  const release = () => {
    window.removeEventListener("pointerup", release, true);
    window.removeEventListener("pointercancel", release, true);
    window.setTimeout(() => window.removeEventListener("click", ignore, true), RELEASE_TAP_MS);
  };
  window.addEventListener("click", ignore, true);
  window.addEventListener("pointerup", release, true);
  window.addEventListener("pointercancel", release, true);
}

type MenuGroupInput = readonly (LibraryMenuItem | null | undefined | false)[];

export function groupMenuItems(...groups: MenuGroupInput[]): LibraryMenuItem[] {
  const nonEmpty = groups
    .map((group) => group.filter((item): item is LibraryMenuItem => Boolean(item)))
    .filter((group) => group.length > 0);
  const result: LibraryMenuItem[] = [];
  for (let groupIndex = 0; groupIndex < nonEmpty.length; groupIndex++) {
    const group = nonEmpty[groupIndex];
    if (!group) continue;
    for (let itemIndex = 0; itemIndex < group.length; itemIndex++) {
      const item = group[itemIndex];
      if (!item) continue;
      if (itemIndex === 0) {
        result.push({ ...item, separatorBefore: groupIndex > 0 });
      } else {
        result.push(item);
      }
    }
  }
  return result;
}

type MenuAnchor =
  | { kind: "trigger"; top: number; left: number; right: number; bottom: number }
  | { kind: "context"; x: number; y: number; longPress?: boolean };

let activeMenuCloser: (() => void) | null = null;

const menuItemRole = (item: LibraryMenuItem) => {
  if (item.radio) return "menuitemradio";
  return typeof item.selected === "boolean" || typeof item.checked === "boolean"
    ? "menuitemcheckbox"
    : "menuitem";
};

const hasSubmenu = (item: LibraryMenuItem) =>
  Array.isArray(item.submenuItems) || typeof item.submenuContent === "function";

function getDirectMenuItems(container: HTMLElement | null, excludeSubmenuPanels: boolean) {
  if (!container) return [];
  return [...container.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR)].filter((el) => {
    if (excludeSubmenuPanels && el.closest(".artist-menu-submenu__panel")) return false;
    return true;
  });
}

/** Focuses the first item, or the panel after a long press, where a focus ring would look like a choice. */
function useMenuFocus(
  menuRef: RefObject<HTMLDivElement | null>,
  open: boolean,
  anchor: MenuAnchor | null,
) {
  const focusPanel = anchor?.kind === "context" && anchor.longPress;
  useEffect(() => {
    if (!open) return;
    const panel = menuRef.current;
    if (!panel) return;
    const firstItem = focusPanel ? null : getDirectMenuItems(panel, true)[0];
    (firstItem || panel).focus({ preventScroll: true });
  }, [menuRef, open, focusPanel]);
}

function useSubmenuPanelPosition(open: boolean) {
  const [panelTop, setPanelTop] = useState(0);
  const panelRef = useRef<HTMLDivElement>(null);
  const correctionFrameRef = useRef<number | null>(null);

  const keepPanelInViewport = useCallback(() => {
    if (correctionFrameRef.current != null) {
      window.cancelAnimationFrame(correctionFrameRef.current);
    }
    correctionFrameRef.current = window.requestAnimationFrame(() => {
      correctionFrameRef.current = null;
      const panel = panelRef.current;
      if (!panel || window.matchMedia("(max-width: 767px)").matches) return;
      const edge = 8;
      const rect = panel.getBoundingClientRect();
      let adjustment = 0;
      if (rect.top < edge) adjustment = edge - rect.top;
      if (rect.bottom + adjustment > window.innerHeight - edge) {
        adjustment -= rect.bottom + adjustment - (window.innerHeight - edge);
      }
      if (adjustment) setPanelTop((current) => current + adjustment);
    });
  }, []);

  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (open) setPanelTop(0);
  }

  useLayoutEffect(() => {
    if (!open) return;
    keepPanelInViewport();
    const panel = panelRef.current;
    if (!panel || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(keepPanelInViewport);
    observer.observe(panel);
    return () => observer.disconnect();
  }, [keepPanelInViewport, open]);

  useEffect(
    () => () => {
      if (correctionFrameRef.current != null) {
        window.cancelAnimationFrame(correctionFrameRef.current);
      }
    },
    [],
  );

  return { panelRef, panelTop, keepPanelInViewport };
}

function MenuItemLeadingIcon({ isPending, Icon }: { isPending: boolean; Icon?: MenuIcon }) {
  if (isPending) return <DotLoader size="sm" label={null} />;
  return Icon ? <Icon className="artist-icon-sm" /> : null;
}

function LibraryMenuActionButton({
  item,
  pendingAction,
  onAction,
  onPointerEnter,
}: {
  item: LibraryMenuItem;
  pendingAction: string;
  onAction: (event: ReactMouseEvent<HTMLElement>, item: LibraryMenuItem) => void;
  onPointerEnter?: (event: React.PointerEvent<HTMLElement>) => void;
}) {
  const Icon = item.icon;
  const isPending = pendingAction === item.id;
  const role = menuItemRole(item);
  const showCheck = item.checked === true || (item.radio && item.selected);
  return (
    <button
      type="button"
      role={role}
      className={`artist-menu-item${item.danger ? " artist-menu-item--danger" : ""}${item.accent === "success" ? " artist-menu-item--success" : ""}${item.selected ? " is-selected" : ""}`}
      onClick={(event) => onAction(event, item)}
      onPointerEnter={(event) => {
        onPointerEnter?.(event);
        item.onPrepare?.();
      }}
      onPointerLeave={item.onCancelPrepare}
      onPointerDown={item.onPrepareNow}
      onFocus={item.onPrepare}
      onBlur={item.onCancelPrepare}
      disabled={item.disabled || Boolean(pendingAction)}
      aria-checked={role === "menuitem" ? undefined : Boolean(item.checked ?? item.selected)}
    >
      <span className="artist-menu-item__main">
        <MenuItemLeadingIcon isPending={isPending} Icon={Icon} />
        {item.description ? (
          <span className="artist-menu-item__copy">
            <span>{item.label}</span>
            <span className="artist-menu-item__description">{item.description}</span>
          </span>
        ) : (
          item.label
        )}
      </span>
      {item.trailing}
      {showCheck ? <Check className="artist-icon-sm" aria-hidden="true" /> : null}
    </button>
  );
}

function LibraryMenuLeafRow({
  item,
  pendingAction,
  closeMenu,
  onAction,
  onPointerEnter,
}: {
  item: LibraryMenuItem;
  pendingAction: string;
  closeMenu: (restoreFocus?: boolean) => void;
  onAction: (event: ReactMouseEvent<HTMLElement>, item: LibraryMenuItem) => void;
  onPointerEnter?: (event: React.PointerEvent<HTMLElement>) => void;
}) {
  const Icon = item.icon;
  const separator = item.separatorBefore ? (
    <div className="native-library-item-menu__separator" />
  ) : null;
  const heading = item.sectionTitle ? (
    <div className="native-library-item-menu__heading" role="presentation">
      {item.sectionTitle}
    </div>
  ) : null;

  if (item.render) {
    return (
      <div>
        {separator}
        {heading}
        {item.render({ closeMenu })}
      </div>
    );
  }

  if (item.href) {
    return (
      <div>
        {separator}
        {heading}
        <a
          href={item.href}
          target="_blank"
          rel="noopener noreferrer"
          role="menuitem"
          className="artist-menu-item"
          onPointerEnter={onPointerEnter}
          onClick={() => closeMenu()}
        >
          <span className="artist-menu-item__main">
            {Icon ? <Icon className="artist-icon-sm" /> : null}
            {item.label}
          </span>
          <ExternalLink className="artist-icon-sm" aria-hidden="true" />
        </a>
      </div>
    );
  }

  if (item.to && !item.disabled) {
    return (
      <div>
        {separator}
        {heading}
        <RouteLink
          to={item.to}
          state={item.state}
          role="menuitem"
          className="artist-menu-item"
          onPointerEnter={onPointerEnter}
          onClick={(event) => {
            event.stopPropagation();
            closeMenu();
          }}
        >
          <span className="artist-menu-item__main">
            {Icon ? <Icon className="artist-icon-sm" /> : null}
            {item.label}
          </span>
          {item.trailing}
        </RouteLink>
      </div>
    );
  }

  return (
    <div>
      {separator}
      {heading}
      <LibraryMenuActionButton
        item={item}
        pendingAction={pendingAction}
        onAction={onAction}
        onPointerEnter={onPointerEnter}
      />
    </div>
  );
}

function MenuContent({
  render,
  closeMenu,
  children,
}: {
  render?: LibraryMenuItem["submenuContent"];
  closeMenu: (restoreFocus?: boolean) => void;
  children: ReactNode;
}) {
  return render ? render({ closeMenu }) : children;
}

function LibraryItemSubmenu({
  item,
  open,
  onHover,
  onOpen,
  closeMenu,
  onAction,
  pendingAction,
}: {
  item: LibraryMenuItem;
  open: boolean;
  onHover?: (id: string) => void;
  onOpen: (id: string) => void;
  closeMenu: (restoreFocus?: boolean) => void;
  onAction: (event: ReactMouseEvent<HTMLElement>, item: LibraryMenuItem) => void;
  pendingAction: string;
}) {
  const { id, label, icon: Icon } = item;
  const { panelRef, panelTop, keepPanelInViewport } = useSubmenuPanelPosition(open);

  return (
    <div
      className={`artist-menu-submenu${open ? " is-open" : ""}`}
      data-submenu-id={id}
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse" && onHover) {
          onHover(id);
          keepPanelInViewport();
        }
      }}
      onFocusCapture={keepPanelInViewport}
    >
      <button
        type="button"
        className="artist-menu-item artist-menu-submenu__trigger"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={open}
        data-submenu-trigger={id}
        onClick={(event) => {
          event.stopPropagation();
          onOpen(id);
        }}
      >
        <span className="artist-menu-item__main">
          {Icon ? <Icon className="artist-icon-sm" /> : null}
          {label}
        </span>
        <ChevronRight className="artist-icon-sm" aria-hidden="true" />
      </button>
      {open ? (
        <div
          className="artist-menu-submenu__panel"
          role="menu"
          aria-label={label}
          ref={panelRef}
          style={{ top: panelTop }}
        >
          {item.submenuContent?.({ closeMenu }) ??
            item.submenuItems?.map((item) => (
              <LibraryMenuLeafRow
                key={item.id}
                item={item}
                pendingAction={pendingAction}
                closeMenu={closeMenu}
                onAction={onAction}
              />
            ))}
        </div>
      ) : null}
    </div>
  );
}

export type LibraryItemMenuHandle = {
  openAt: (x: number, y: number) => void;
  close: (restoreFocus?: boolean) => void;
};

type LibraryItemMenuProps = {
  label: string;
  items?: LibraryMenuItem[];
  onMenuOpen?: () => void;
  triggerIcon?: ReactNode;
  triggerText?: string;
  triggerLabel?: string;
  triggerClassName?: string;
  menuLabel?: string;
  disabled?: boolean;
  contextMenu?: boolean;
  externalTrigger?: HTMLElement;
  onLongPress?: () => void;
  content?: LibraryMenuItem["submenuContent"];
  align?: "start" | "end";
  tooltipPlacement?: "top";
};

function computeAnchorLeft(anchor: MenuAnchor, align: "start" | "end", width: number) {
  if (anchor.kind === "context") return anchor.x;
  return align === "start" ? anchor.left : anchor.right - width;
}

function LibraryMenuItemRow({
  item,
  pendingAction,
  openSubmenuId,
  onOpenSubmenu,
  onHoverSubmenu,
  onHoverLeaf,
  closeMenu,
  onAction,
}: {
  item: LibraryMenuItem;
  pendingAction: string;
  openSubmenuId: string | null;
  onOpenSubmenu: (id: string) => void;
  onHoverSubmenu?: (id: string) => void;
  onHoverLeaf: () => void;
  closeMenu: (restoreFocus?: boolean) => void;
  onAction: (event: ReactMouseEvent<HTMLElement>, item: LibraryMenuItem) => void;
}) {
  const separator = item.separatorBefore ? (
    <div className="native-library-item-menu__separator" />
  ) : null;
  const heading = item.sectionTitle ? (
    <div className="native-library-item-menu__heading" role="presentation">
      {item.sectionTitle}
    </div>
  ) : null;

  if (hasSubmenu(item)) {
    return (
      <div>
        {separator}
        {heading}
        <LibraryItemSubmenu
          item={item}
          open={openSubmenuId === item.id}
          onHover={onHoverSubmenu}
          onOpen={onOpenSubmenu}
          closeMenu={closeMenu}
          onAction={onAction}
          pendingAction={pendingAction}
        />
      </div>
    );
  }

  return (
    <LibraryMenuLeafRow
      item={item}
      pendingAction={pendingAction}
      closeMenu={closeMenu}
      onAction={onAction}
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") onHoverLeaf();
      }}
    />
  );
}

function MobileSubmenuView({
  submenu,
  pendingAction,
  onBack,
  closeMenu,
  onAction,
}: {
  submenu: LibraryMenuItem;
  pendingAction: string;
  onBack: () => void;
  closeMenu: (restoreFocus?: boolean) => void;
  onAction: (event: ReactMouseEvent<HTMLElement>, item: LibraryMenuItem) => void;
}) {
  return (
    <>
      <button
        type="button"
        className="artist-menu-item artist-menu-submenu__back"
        role="menuitem"
        aria-label={`Back from ${submenu.label}`}
        onClick={(event) => {
          event.stopPropagation();
          onBack();
        }}
      >
        <span className="artist-menu-item__main">
          <ChevronLeft className="artist-icon-sm" aria-hidden="true" />
          {submenu.label}
        </span>
      </button>
      <div className="native-library-item-menu__separator" />
      {submenu.submenuContent
        ? submenu.submenuContent({ closeMenu })
        : (submenu.submenuItems ?? []).map((subItem) => (
            <LibraryMenuLeafRow
              key={subItem.id}
              item={subItem}
              pendingAction={pendingAction}
              closeMenu={closeMenu}
              onAction={onAction}
            />
          ))}
    </>
  );
}

function handleSubmenuArrowKeys({
  event,
  active,
  submenuPanel,
  menuEl,
  setOpenSubmenuId,
  focusSubmenuFirstItem,
}: {
  event: ReactKeyboardEvent<HTMLDivElement>;
  active: HTMLElement | null;
  submenuPanel: HTMLElement | null;
  menuEl: HTMLDivElement | null;
  setOpenSubmenuId: (id: string | null) => void;
  focusSubmenuFirstItem: (id: string) => void;
}) {
  if (event.key === "ArrowRight" && !submenuPanel && active) {
    const triggerId = active.getAttribute("data-submenu-trigger");
    if (!triggerId) return false;
    event.preventDefault();
    event.stopPropagation();
    setOpenSubmenuId(triggerId);
    focusSubmenuFirstItem(triggerId);
    return true;
  }
  if (event.key === "ArrowLeft" && submenuPanel) {
    event.preventDefault();
    event.stopPropagation();
    const parentId = submenuPanel.closest("[data-submenu-id]")?.getAttribute("data-submenu-id");
    setOpenSubmenuId(null);
    if (parentId) {
      menuEl
        ?.querySelector<HTMLElement>(`[data-submenu-trigger="${parentId}"]`)
        ?.focus({ preventScroll: true });
    }
    return true;
  }
  return false;
}

function findActiveMobileSubmenu(
  isMobile: boolean,
  openSubmenuId: string | null,
  items: LibraryMenuItem[],
) {
  if (!isMobile || !openSubmenuId) return null;
  return items.find((item) => item.id === openSubmenuId && hasSubmenu(item)) ?? null;
}

function MenuTrigger({
  ref,
  className,
  label,
  icon,
  text,
  tooltipPlacement,
  open,
  disabled,
  onToggle,
}: {
  ref: RefObject<HTMLButtonElement | null>;
  className: string;
  label: string;
  icon: ReactNode;
  text?: string;
  tooltipPlacement?: "top";
  open: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  return (
    <TooltipButton
      ref={ref}
      className={className}
      label={label}
      tooltipPlacement={tooltipPlacement}
      aria-label={label}
      aria-haspopup="menu"
      aria-expanded={open}
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        onToggle();
      }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowDown" || open) return;
        event.preventDefault();
        event.stopPropagation();
        onToggle();
      }}
    >
      {icon}
      {text ? <span className="native-library-item-menu__trigger-text">{text}</span> : null}
    </TooltipButton>
  );
}

const LIBRARY_MENU_DEFAULTS = {
  items: [] as LibraryMenuItem[],
  triggerClassName: "native-library-item-menu__trigger",
  disabled: false,
  contextMenu: true,
  align: "end" as "start" | "end",
};

export const LibraryItemMenu = forwardRef(function LibraryItemMenu(
  rawProps: LibraryItemMenuProps,
  ref: ForwardedRef<LibraryItemMenuHandle>,
) {
  const {
    label,
    items,
    onMenuOpen,
    triggerIcon = <MoreVertical aria-hidden="true" />,
    triggerText,
    triggerLabel = `${label} options`,
    triggerClassName,
    menuLabel = `${label} actions`,
    disabled,
    contextMenu,
    externalTrigger,
    onLongPress,
    content,
    align,
    tooltipPlacement,
  } = { ...LIBRARY_MENU_DEFAULTS, ...rawProps };
  const [open, setOpen] = useState(false);
  const [openSubmenuId, setOpenSubmenuId] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState("");
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const [submenuSide, setSubmenuSide] = useState<"left" | "right">("right");
  const isMobile = useMediaQuery("(max-width: 767px)");
  const menuRootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const registeredCloserRef = useRef<(() => void) | null>(null);

  const activeMobileSubmenu = findActiveMobileSubmenu(isMobile, openSubmenuId, items);
  const prevMobileSubmenuIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open || !isMobile) {
      prevMobileSubmenuIdRef.current = null;
      return;
    }
    const nextId = activeMobileSubmenu?.id ?? null;
    const prevId = prevMobileSubmenuIdRef.current;
    prevMobileSubmenuIdRef.current = nextId;
    if (nextId === prevId) return;
    window.requestAnimationFrame(() => {
      if (nextId) {
        const first = getDirectMenuItems(menuRef.current, false).find(
          (item) => !item.classList.contains("artist-menu-submenu__back"),
        );
        (first || menuRef.current)?.focus({ preventScroll: true });
      } else if (prevId) {
        menuRef.current
          ?.querySelector<HTMLElement>(`[data-submenu-trigger="${prevId}"]`)
          ?.focus({ preventScroll: true });
      }
    });
  }, [activeMobileSubmenu?.id, isMobile, open]);

  const focusTrigger = useCallback(() => {
    (externalTrigger ?? triggerRef.current)?.focus({ preventScroll: true });
  }, [externalTrigger]);

  const closeMenu = useCallback(
    (restoreFocus = true) => {
      const registeredCloser = registeredCloserRef.current;
      const ownsActiveMenu = registeredCloser !== null && activeMenuCloser === registeredCloser;
      setOpen(false);
      setOpenSubmenuId(null);
      setAnchor(null);
      setPosition(null);
      setSubmenuSide("right");
      setPendingAction("");
      if (ownsActiveMenu) {
        activeMenuCloser = null;
        registeredCloserRef.current = null;
      }
      if (restoreFocus && ownsActiveMenu) {
        window.requestAnimationFrame(focusTrigger);
      }
    },
    [focusTrigger],
  );

  useSheetDrag(menuRef, { enabled: open, onClose: () => closeMenu(false) });

  const prepareMenuItems = useEffectEvent(() => {
    for (const item of items) item.onPrepare?.();
  });

  useEffect(() => {
    if (open) prepareMenuItems();
  }, [open]);

  const openMenu = useCallback(
    (nextAnchor: MenuAnchor) => {
      dismissTooltips();
      activeMenuCloser?.();
      const closer = () => closeMenu(false);
      registeredCloserRef.current = closer;
      activeMenuCloser = closer;
      setAnchor(nextAnchor);
      setOpenSubmenuId(null);
      setSubmenuSide("right");
      setPosition({
        left: nextAnchor.kind === "context" ? nextAnchor.x : nextAnchor.right,
        top: nextAnchor.kind === "context" ? nextAnchor.y : nextAnchor.bottom,
      });
      setOpen(true);
      onMenuOpen?.();
    },
    [closeMenu, onMenuOpen],
  );

  const openFromTrigger = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    openMenu({
      kind: "trigger",
      top: rect.top,
      left: rect.left,
      right: rect.right,
      bottom: rect.bottom,
    });
  }, [openMenu]);

  const openAt = useCallback(
    (x: number, y: number) => openMenu({ kind: "context", x, y }),
    [openMenu],
  );

  useImperativeHandle(ref, () => ({ openAt, close: closeMenu }), [closeMenu, openAt]);

  const openForGesture = useEffectEvent((x: number, y: number, longPress: boolean) => {
    if (longPress && onLongPress) onLongPress();
    else openMenu({ kind: "context", x, y, longPress });
  });

  useEffect(() => {
    if (!contextMenu) return undefined;
    const target = menuRootRef.current?.closest<HTMLElement>("[data-library-menu-target]");
    if (!target) return undefined;
    let pressTimer: number | null = null;
    let press: { id: number; x: number; y: number } | null = null;
    let pressOpened = false;
    const cancelPress = () => {
      if (pressTimer) window.clearTimeout(pressTimer);
      pressTimer = null;
      if (press) window.removeEventListener("scroll", cancelPress, true);
      press = null;
    };
    const handleContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      if (pressOpened) return;
      pressOpened = Boolean(press);
      if (pressOpened) {
        event.stopPropagation();
        ignoreReleaseTap();
      }
      cancelPress();
      openForGesture(event.clientX, event.clientY, pressOpened);
    };
    const handlePointerDown = (event: PointerEvent) => {
      pressOpened = false;
      cancelPress();
      if (event.pointerType === "mouse" || !event.isPrimary) return;
      if (event.target instanceof Element && event.target.closest("[data-drag-handle]")) return;
      const started = { id: event.pointerId, x: event.clientX, y: event.clientY };
      press = started;
      window.addEventListener("scroll", cancelPress, true);
      pressTimer = window.setTimeout(() => {
        cancelPress();
        pressOpened = true;
        ignoreReleaseTap();
        vibrateDevice(10);
        openForGesture(started.x, started.y, true);
      }, LONG_PRESS_MS);
    };
    const handlePointerMove = (event: PointerEvent) => {
      if (!press || event.pointerId !== press.id) return;
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > LONG_PRESS_SLOP_PX) {
        cancelPress();
      }
    };
    target.addEventListener("contextmenu", handleContextMenu);
    target.addEventListener("pointerdown", handlePointerDown);
    target.addEventListener("pointermove", handlePointerMove);
    target.addEventListener("pointerup", cancelPress);
    target.addEventListener("pointercancel", cancelPress);
    return () => {
      cancelPress();
      target.removeEventListener("contextmenu", handleContextMenu);
      target.removeEventListener("pointerdown", handlePointerDown);
      target.removeEventListener("pointermove", handlePointerMove);
      target.removeEventListener("pointerup", cancelPress);
      target.removeEventListener("pointercancel", cancelPress);
    };
  }, [contextMenu]);

  useEffect(() => {
    if (!open) return undefined;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (openSubmenuId) {
        const prevId = openSubmenuId;
        setOpenSubmenuId(null);
        window.requestAnimationFrame(() => {
          menuRef.current
            ?.querySelector<HTMLElement>(`[data-submenu-trigger="${prevId}"]`)
            ?.focus({ preventScroll: true });
        });
        return;
      }
      closeMenu();
    };
    const closeOnViewportChange = () => closeMenu(false);
    const handleScroll = (event: Event) => {
      if (menuRef.current?.contains(event.target instanceof Node ? event.target : null)) return;
      if (anchor?.kind !== "trigger") {
        closeMenu(false);
        return;
      }
      const rect = triggerRef.current?.getBoundingClientRect();
      if (rect)
        setAnchor({
          kind: "trigger",
          top: rect.top,
          left: rect.left,
          right: rect.right,
          bottom: rect.bottom,
        });
    };
    document.addEventListener("keydown", handleEscape, true);
    window.addEventListener("resize", closeOnViewportChange);
    // Defer scroll listener past the current frame so a focus-triggered scroll from right-click doesn't immediately close the menu.
    let scrollListening = false;
    const scrollFrameId = window.requestAnimationFrame(() => {
      scrollListening = true;
      window.addEventListener("scroll", handleScroll, true);
    });
    return () => {
      window.cancelAnimationFrame(scrollFrameId);
      document.removeEventListener("keydown", handleEscape, true);
      window.removeEventListener("resize", closeOnViewportChange);
      if (scrollListening) window.removeEventListener("scroll", handleScroll, true);
    };
  }, [anchor, closeMenu, open, openSubmenuId]);

  useEffect(() => {
    return () => {
      if (activeMenuCloser === registeredCloserRef.current) {
        activeMenuCloser = null;
        registeredCloserRef.current = null;
      }
    };
  }, []);

  useMenuFocus(menuRef, open, anchor);

  const updatePosition = useCallback(() => {
    const menu = menuRef.current;
    if (!menu || !anchor) return;
    const edge = 8;
    const gap = 8;
    const width = menu.offsetWidth;
    const height = menu.offsetHeight;
    let left = computeAnchorLeft(anchor, align, width);
    let top = anchor.kind === "context" ? anchor.y : anchor.bottom + gap;

    if (anchor.kind === "trigger" && top + height > window.innerHeight - edge) {
      top = anchor.top - height - gap;
    }
    left = Math.min(Math.max(edge, left), Math.max(edge, window.innerWidth - width - edge));
    top = Math.min(Math.max(edge, top), Math.max(edge, window.innerHeight - height - edge));
    const submenuWidth = 256;
    const submenuGap = 8;
    const rightSpace = window.innerWidth - left - width - edge;
    const leftSpace = left - edge;
    const nextSubmenuSide =
      rightSpace >= submenuWidth + submenuGap || rightSpace >= leftSpace ? "right" : "left";
    setSubmenuSide(nextSubmenuSide);
    setPosition((current) =>
      current?.left === left && current.top === top ? current : { left, top },
    );
  }, [align, anchor]);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!open || !menu) return;
    updatePosition();
    const observer = new ResizeObserver(updatePosition);
    observer.observe(menu);
    return () => observer.disconnect();
  }, [open, updatePosition]);

  const handleAction = async (event: ReactMouseEvent<HTMLElement>, item: LibraryMenuItem) => {
    event.stopPropagation();
    if (item.disabled || pendingAction) return;
    setPendingAction(item.id);
    try {
      if (item.closeBeforeSelect) {
        closeMenu(false);
        focusTrigger();
        await item.onSelect?.(event);
        return;
      }
      await item.onSelect?.(event);
    } catch {
    } finally {
      if (!item.closeBeforeSelect && !item.keepOpen) closeMenu();
      setPendingAction("");
    }
  };

  const focusSubmenuFirstItem = (submenuId: string) => {
    window.requestAnimationFrame(() => {
      const subPanel = menuRef.current?.querySelector<HTMLElement>(
        `[data-submenu-id="${submenuId}"] .artist-menu-submenu__panel`,
      );
      const first = getDirectMenuItems(subPanel ?? null, false)[0];
      first?.focus({ preventScroll: true });
    });
  };

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const submenuPanel = active?.closest<HTMLElement>(".artist-menu-submenu__panel") ?? null;
    if (
      handleSubmenuArrowKeys({
        event,
        active,
        submenuPanel: activeMobileSubmenu ? menuRef.current : submenuPanel,
        menuEl: menuRef.current,
        setOpenSubmenuId,
        focusSubmenuFirstItem,
      })
    ) {
      return;
    }

    const buttons = submenuPanel
      ? getDirectMenuItems(submenuPanel, false)
      : getDirectMenuItems(menuRef.current, true);
    moveRovingFocus(event, buttons, active ?? undefined, "vertical");
  };

  return (
    <div className="native-library-item-menu" ref={menuRootRef}>
      {!externalTrigger ? (
        <MenuTrigger
          ref={triggerRef}
          className={`${triggerClassName}${open ? " is-open" : ""}`}
          label={triggerLabel}
          icon={triggerIcon}
          text={triggerText}
          tooltipPlacement={tooltipPlacement}
          open={open}
          disabled={disabled}
          onToggle={() => (open ? closeMenu() : openFromTrigger())}
        />
      ) : null}
      {open && position
        ? createPortal(
            <>
              <PopupBackdrop onClose={() => closeMenu(false)} closeOnEscape={false} />
              <div
                ref={menuRef}
                className={`native-library-item-menu__panel${submenuSide === "left" ? " is-submenu-left" : ""}`}
                role="menu"
                aria-label={activeMobileSubmenu ? activeMobileSubmenu.label : menuLabel}
                tabIndex={-1}
                style={{ left: position.left, top: position.top }}
                onClick={(event) => event.stopPropagation()}
                onKeyDown={handleMenuKeyDown}
              >
                <MenuContent render={content} closeMenu={closeMenu}>
                  {activeMobileSubmenu ? (
                    <MobileSubmenuView
                      submenu={activeMobileSubmenu}
                      pendingAction={pendingAction}
                      onBack={() => setOpenSubmenuId(null)}
                      closeMenu={closeMenu}
                      onAction={handleAction}
                    />
                  ) : (
                    items.map((item) => (
                      <LibraryMenuItemRow
                        key={item.id}
                        item={item}
                        pendingAction={pendingAction}
                        openSubmenuId={openSubmenuId}
                        onHoverSubmenu={isMobile ? undefined : setOpenSubmenuId}
                        onOpenSubmenu={(id) => {
                          setOpenSubmenuId(id);
                          if (!isMobile) focusSubmenuFirstItem(id);
                        }}
                        onHoverLeaf={() => setOpenSubmenuId(null)}
                        closeMenu={closeMenu}
                        onAction={handleAction}
                      />
                    ))
                  )}
                </MenuContent>
              </div>
            </>,
            document.body,
          )
        : null}
    </div>
  );
});
