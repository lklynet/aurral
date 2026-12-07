import { createPortal } from "react-dom";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ForwardedRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ComponentType,
  type ReactNode,
} from "react";
import { Check, ChevronRight, MoreVertical } from "./icons";
import type { To } from "react-router";
import TooltipButton from "./TooltipButton";
import { vibrateDevice } from "../utils/browserCapabilities.ts";
import { DotLoader } from "./DotLoader";
import RouteLink from "./RouteLink";

type MenuIcon = ComponentType<{ className?: string }>;

const MENU_ITEM_SELECTOR = "button:not(:disabled), a[role=menuitem]";
const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP_PX = 10;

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
  submenuItems?: LibraryMenuItem[];
  to?: To;
  state?: unknown;
};

type MenuAnchor =
  | { kind: "trigger"; top: number; left: number; right: number; bottom: number }
  | { kind: "context"; x: number; y: number };

let activeMenuCloser: (() => void) | null = null;

const menuItemRole = (item: LibraryMenuItem) => {
  if (item.radio) return "menuitemradio";
  return typeof item.selected === "boolean" || typeof item.checked === "boolean"
    ? "menuitemcheckbox"
    : "menuitem";
};

export function useSubmenuPanelPosition(open: boolean, contentKey: unknown = null) {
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

  const [prevLayout, setPrevLayout] = useState({ open, contentKey });
  if (prevLayout.open !== open || prevLayout.contentKey !== contentKey) {
    setPrevLayout({ open, contentKey });
    if (open) setPanelTop(0);
  }

  useLayoutEffect(() => {
    if (!open) return;
    keepPanelInViewport();
  }, [contentKey, keepPanelInViewport, open]);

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

export function LibraryItemSubmenu({
  label,
  icon: Icon,
  items = [],
  isOpen = false,
  onToggle,
  onClose,
}: {
  label: string;
  icon?: MenuIcon;
  items?: LibraryMenuItem[];
  isOpen?: boolean;
  onToggle?: () => void;
  onClose?: () => void;
}) {
  const [internalOpen, setInternalOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState("");
  const open = typeof onToggle === "function" ? isOpen : internalOpen;
  const { panelRef, panelTop, keepPanelInViewport } = useSubmenuPanelPosition(open);

  const handleAction = async (event: ReactMouseEvent<HTMLElement>, item: LibraryMenuItem) => {
    event.stopPropagation();
    if (item.disabled || pendingAction) return;
    setPendingAction(item.id);
    try {
      await item.onSelect?.();
      onClose?.();
    } catch {
    } finally {
      setPendingAction("");
    }
  };

  return (
    <div
      className={`artist-menu-submenu${open ? " is-open" : ""}`}
      onPointerEnter={keepPanelInViewport}
      onFocusCapture={keepPanelInViewport}
    >
      <button
        type="button"
        className="artist-menu-item artist-menu-submenu__trigger"
        role="menuitem"
        aria-expanded={open}
        onClick={(event) => {
          event.stopPropagation();
          if (onToggle) onToggle();
          else setInternalOpen((value) => !value);
        }}
      >
        <span className="artist-menu-item__main">
          {Icon ? <Icon className="artist-icon-sm" /> : null}
          {label}
        </span>
        <ChevronRight
          className={`artist-icon-sm${open ? " artist-chevron--open" : ""}`}
          aria-hidden="true"
        />
      </button>
      <div className="artist-menu-submenu__panel" ref={panelRef} style={{ top: panelTop }}>
        {items.map((item) => {
          const ItemIcon = item.icon;
          const isPending = pendingAction === item.id;
          const role = menuItemRole(item);
          return (
            <button
              type="button"
              role={role}
              className={`artist-menu-item${item.danger ? " artist-menu-item--danger" : ""}${item.selected ? " is-selected" : ""}`}
              key={item.id}
              onClick={(event) => handleAction(event, item)}
              disabled={item.disabled || !!pendingAction}
              aria-checked={
                role === "menuitem" ? undefined : Boolean(item.checked ?? item.selected)
              }
            >
              <span className="artist-menu-item__main">
                <MenuItemLeadingIcon isPending={isPending} Icon={ItemIcon} />
                {item.label}
              </span>
              {item.radio && item.selected ? (
                <Check className="artist-icon-sm" aria-hidden="true" />
              ) : null}
            </button>
          );
        })}
      </div>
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
  additionalItemsAfter?: string;
  renderAdditionalItems?: (props: { closeMenu: (restoreFocus?: boolean) => void }) => ReactNode;
  onMenuOpen?: () => void;
  triggerIcon?: ReactNode;
  triggerText?: string;
  triggerLabel?: string;
  triggerClassName?: string;
  menuLabel?: string;
  disabled?: boolean;
  contextMenu?: boolean;
  align?: "start" | "end";
  tooltipPlacement?: "top";
};

function computeAnchorLeft(anchor: MenuAnchor, align: "start" | "end", width: number) {
  if (anchor.kind === "context") return anchor.x;
  return align === "start" ? anchor.left : anchor.right - width;
}

function LibraryMenuActionButton({
  item,
  pendingAction,
  onAction,
}: {
  item: LibraryMenuItem;
  pendingAction: string;
  onAction: (event: ReactMouseEvent<HTMLElement>, item: LibraryMenuItem) => void;
}) {
  const Icon = item.icon;
  const isPending = pendingAction === item.id;
  const role = menuItemRole(item);
  return (
    <button
      type="button"
      role={role}
      className={`artist-menu-item${item.danger ? " artist-menu-item--danger" : ""}${item.accent === "success" ? " artist-menu-item--success" : ""}${item.selected ? " is-selected" : ""}`}
      onClick={(event) => onAction(event, item)}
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
      {item.radio && item.selected ? <Check className="artist-icon-sm" aria-hidden="true" /> : null}
    </button>
  );
}

function AdditionalMenuItems({
  render,
  closeMenu,
}: {
  render: ((context: { closeMenu: () => void }) => ReactNode) | undefined;
  closeMenu: () => void;
}) {
  return render ? render({ closeMenu }) : null;
}

function LibraryMenuItemRow({
  item,
  pendingAction,
  additionalItemsAfter,
  renderAdditionalItems,
  closeMenu,
  onAction,
}: {
  item: LibraryMenuItem;
  pendingAction: string;
  additionalItemsAfter: string;
  renderAdditionalItems?: LibraryItemMenuProps["renderAdditionalItems"];
  closeMenu: (restoreFocus?: boolean) => void;
  onAction: (event: ReactMouseEvent<HTMLElement>, item: LibraryMenuItem) => void;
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
  const trailing = item.id === additionalItemsAfter ? renderAdditionalItems?.({ closeMenu }) : null;

  if (Array.isArray(item.submenuItems)) {
    return (
      <div>
        {separator}
        {heading}
        <LibraryItemSubmenu
          label={item.label}
          icon={Icon}
          items={item.submenuItems}
          onClose={closeMenu}
        />
        {trailing}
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
          onClick={(event) => {
            event.stopPropagation();
            closeMenu();
          }}
        >
          <span className="artist-menu-item__main">
            {Icon ? <Icon className="artist-icon-sm" /> : null}
            {item.label}
          </span>
        </RouteLink>
        {trailing}
      </div>
    );
  }
  return (
    <div>
      {separator}
      {heading}
      <LibraryMenuActionButton item={item} pendingAction={pendingAction} onAction={onAction} />
      {trailing}
    </div>
  );
}

const LIBRARY_MENU_DEFAULTS = {
  items: [] as LibraryMenuItem[],
  additionalItemsAfter: "",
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
    additionalItemsAfter,
    renderAdditionalItems,
    onMenuOpen,
    triggerIcon = <MoreVertical aria-hidden="true" />,
    triggerText,
    triggerLabel = `${label} options`,
    triggerClassName,
    menuLabel = `${label} actions`,
    disabled,
    contextMenu,
    align,
    tooltipPlacement,
  } = { ...LIBRARY_MENU_DEFAULTS, ...rawProps };
  const [open, setOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState("");
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const [submenuSide, setSubmenuSide] = useState<"left" | "right">("right");
  const menuRootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const registeredCloserRef = useRef<(() => void) | null>(null);

  const closeMenu = useCallback((restoreFocus = true) => {
    const registeredCloser = registeredCloserRef.current;
    const ownsActiveMenu = registeredCloser !== null && activeMenuCloser === registeredCloser;
    setOpen(false);
    setAnchor(null);
    setPosition(null);
    setSubmenuSide("right");
    setPendingAction("");
    if (ownsActiveMenu) {
      activeMenuCloser = null;
      registeredCloserRef.current = null;
    }
    if (restoreFocus && ownsActiveMenu) {
      window.requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
    }
  }, []);

  const openMenu = useCallback(
    (nextAnchor: MenuAnchor) => {
      activeMenuCloser?.();
      const closer = () => closeMenu(false);
      registeredCloserRef.current = closer;
      activeMenuCloser = closer;
      setAnchor(nextAnchor);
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
      if (press) pressOpened = true;
      cancelPress();
      openAt(event.clientX, event.clientY);
    };
    const handlePointerDown = (event: PointerEvent) => {
      pressOpened = false;
      cancelPress();
      if (event.pointerType === "mouse" || !event.isPrimary) return;
      const started = { id: event.pointerId, x: event.clientX, y: event.clientY };
      press = started;
      window.addEventListener("scroll", cancelPress, true);
      pressTimer = window.setTimeout(() => {
        cancelPress();
        pressOpened = true;
        vibrateDevice(10);
        openAt(started.x, started.y);
      }, LONG_PRESS_MS);
    };
    const handlePointerMove = (event: PointerEvent) => {
      if (!press || event.pointerId !== press.id) return;
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > LONG_PRESS_SLOP_PX) {
        cancelPress();
      }
    };
    const handleClick = (event: MouseEvent) => {
      if (!pressOpened) return;
      pressOpened = false;
      event.preventDefault();
      event.stopPropagation();
    };
    target.addEventListener("contextmenu", handleContextMenu);
    target.addEventListener("pointerdown", handlePointerDown);
    target.addEventListener("pointermove", handlePointerMove);
    target.addEventListener("pointerup", cancelPress);
    target.addEventListener("pointercancel", cancelPress);
    target.addEventListener("click", handleClick, true);
    return () => {
      cancelPress();
      target.removeEventListener("contextmenu", handleContextMenu);
      target.removeEventListener("pointerdown", handlePointerDown);
      target.removeEventListener("pointermove", handlePointerMove);
      target.removeEventListener("pointerup", cancelPress);
      target.removeEventListener("pointercancel", cancelPress);
      target.removeEventListener("click", handleClick, true);
    };
  }, [contextMenu, openAt]);

  useEffect(() => {
    if (!open) return undefined;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (menuRootRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      closeMenu(false);
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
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
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleEscape, true);
    window.addEventListener("resize", closeOnViewportChange);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleEscape, true);
      window.removeEventListener("resize", closeOnViewportChange);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [anchor, closeMenu, open]);

  useEffect(() => {
    return () => {
      if (activeMenuCloser === registeredCloserRef.current) {
        activeMenuCloser = null;
        registeredCloserRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const panel = menuRef.current;
    if (!panel) return;
    const firstItem = [...panel.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR)].find(
      (button) => !button.closest(".artist-menu-submenu"),
    );
    (firstItem || panel).focus({ preventScroll: true });
  }, [open]);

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
        triggerRef.current?.focus({ preventScroll: true });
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

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const keys = ["ArrowDown", "ArrowUp", "Home", "End"];
    if (!keys.includes(event.key)) return;
    const buttons = [
      ...(menuRef.current?.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR) || []),
    ].filter((button) => button.checkVisibility());
    if (!buttons.length) return;
    event.preventDefault();
    event.stopPropagation();
    const active = document.activeElement;
    const current = active instanceof HTMLElement ? buttons.indexOf(active) : -1;
    const next = {
      ArrowDown: (current + 1) % buttons.length,
      ArrowUp: (current - 1 + buttons.length) % buttons.length,
      Home: 0,
      End: buttons.length - 1,
    }[event.key];
    if (next !== undefined) buttons[next]?.focus({ preventScroll: true });
  };

  return (
    <div className="native-library-item-menu" ref={menuRootRef}>
      <TooltipButton
        ref={triggerRef}
        className={`${triggerClassName}${open ? " is-open" : ""}`}
        label={triggerLabel}
        tooltipPlacement={tooltipPlacement}
        aria-label={triggerLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={(event) => {
          event.stopPropagation();
          if (open) closeMenu();
          else openFromTrigger();
        }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" || open) return;
          event.preventDefault();
          event.stopPropagation();
          openFromTrigger();
        }}
      >
        {triggerIcon}
        {triggerText ? (
          <span className="native-library-item-menu__trigger-text">{triggerText}</span>
        ) : null}
      </TooltipButton>
      {open && position
        ? createPortal(
            <div
              ref={menuRef}
              className={`native-library-item-menu__panel${submenuSide === "left" ? " is-submenu-left" : ""}`}
              role="menu"
              aria-label={menuLabel}
              tabIndex={-1}
              style={{ left: position.left, top: position.top }}
              onClick={(event) => event.stopPropagation()}
              onKeyDown={handleMenuKeyDown}
            >
              {items.map((item) => (
                <LibraryMenuItemRow
                  key={item.id}
                  item={item}
                  pendingAction={pendingAction}
                  additionalItemsAfter={additionalItemsAfter}
                  renderAdditionalItems={renderAdditionalItems}
                  closeMenu={closeMenu}
                  onAction={handleAction}
                />
              ))}
              {!items.some((item) => item.id === additionalItemsAfter) ? (
                <AdditionalMenuItems render={renderAdditionalItems} closeMenu={closeMenu} />
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
});
