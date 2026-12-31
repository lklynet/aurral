import { GUEST } from "../utils/server.ts";
import {
  lazy,
  Suspense,
  useState,
  useEffect,
  useRef,
  useCallback,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { activitySearch, activityViews, activityPath } from "../navigation/activityNavConfig";
import { playlistStatusQueryOptions } from "../utils/playlistOrderQuery";
import { hasReviewActivity } from "../utils/playlistStats";
import { isPlaylistsPath } from "../navigation/playlistPaths";
import RouteLink, { isPlainClick } from "./RouteLink";
import { Navigate, useLocation, useNavigate, useNavigationType } from "react-router";
import { useCollapsingTitle } from "../hooks/useCollapsingTitle.ts";
import { useDockFold } from "../hooks/useDockFold.ts";
import { useTabLens } from "../hooks/useTabLens.ts";
import { PageSnapshotKeeper } from "./PageSnapshotKeeper.tsx";
import { useEdgeSwipeBack } from "../hooks/useEdgeSwipeBack.ts";
import { useSheetDrag } from "../hooks/useSheetDrag.ts";
import { MORE_TAB, parentOf, tabRootOf, tabStacks } from "../navigation/tabStacks.ts";
import {
  Sparkles,
  Download,
  Heart,
  Library,
  ListMusic,
  Activity,
  MoreHorizontal,
  Ticket,
  Workflow,
  Settings,
  User,
  LogOut,
  ChevronLeft,
  LayoutBottom,
  LayoutRight,
  Puzzle,
  Search,
} from "./icons";
import { usePluginPlacements } from "../hooks/usePluginActions.ts";
import Sidebar from "./Sidebar";
import { MobileSupporter } from "./SidebarSupporter";
import DesktopHistoryButtons from "./DesktopHistoryButtons";
import { desktop } from "../utils/desktop.ts";
import { PlayerRail, usePlayerRail } from "./PlayerRailShell";
import TooltipButton from "./TooltipButton";
import UserProfileMenu from "./UserProfileMenu";
import { useAfterPaint } from "../hooks/useAfterPaint.ts";
import { useMyProfileLink } from "../hooks/useMyProfileLink.ts";
import { useAuth } from "../contexts/AuthContext";
import { useAudioActive } from "../contexts/audioQueueContext";
import { useLounge } from "../contexts/LoungeContext";
import { SettingsLink, readSettingsPath, withoutSettingsParam } from "../navigation/settingsRoute";
import { useModalDialog } from "../hooks/useModalDialog.ts";
import { useMediaQuery } from "../hooks/useMediaQuery.ts";
import { useSectionNav } from "../navigation/useSectionNav.ts";
import { isLibrarySectionPath, useDiscoverRecent } from "../contexts/DiscoverRecentProvider";
import { isRecord } from "../../../lib/isRecord.ts";
import { serverMenuItems } from "./serverMenuItems";
import { HOSTED } from "../utils/server.ts";
import { MainScrollContext } from "../contexts/mainScrollContext.ts";
import { chromeModules } from "../navigation/chromeModules.ts";
import { eagerLazy } from "../navigation/eagerLazy.tsx";
import "./NativeShell.css";
import "./NativePages.css";

const SIDEBAR_THRESHOLD = 100;
const SIDEBAR_MIN = 56;
const SIDEBAR_MAX = 400;
const SIDEBAR_DEFAULT = 208;
const MOBILE_SHEET_EXIT_MS = 180;
const RESTORE_STEADY_FRAMES = 10;
const PLAYER_MINIMIZED_KEY = "playerMinimized";

const SettingsModal = lazy(() => import("../pages/Settings/SettingsModal"));
const TrayPlayer = lazy(() => import("./TrayPlayer"));
const GlobalPlayerBar = eagerLazy(chromeModules.globalPlayerBar);
const GlobalSearch = lazy(() => import("./GlobalSearch"));

const GlobalSearchPlaceholder = () => (
  <div className="global-search" aria-hidden="true">
    <div className="global-search__box global-search__box--unified">
      <div className="global-search__input-wrap global-search__input-wrap--unified">
        <Search className="global-search__icon" />
        <input
          type="text"
          readOnly
          tabIndex={-1}
          value=""
          aria-label="Search music, artists, or tags"
          className="global-search__input"
        />
        <div className="global-search__placeholder">
          <span className="global-search__scope-label--short">Search</span>
          <span className="global-search__scope-label--full">Type</span>
          <span className="global-search__key">/</span>
          <span className="global-search__scope-label--full">to search</span>
        </div>
      </div>
    </div>
  </div>
);

type ScrollbarDrag = { pointerId: number; grabOffset: number };
type SidebarResizeSession = { pointerId: number; left: number; grabOffset: number };

type LayoutProps = {
  children: ReactNode;
  headerActions: ReactNode;
};

function resolveBracketStep(key: string) {
  if (key === "[") return -1;
  if (key === "]") return 1;
  return 0;
}

function isEditableKeyboardTarget(target: EventTarget | null) {
  return (
    target instanceof Element &&
    Boolean(
      target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])"),
    )
  );
}

const ActivityPanel = lazy(() => import("../pages/activity/ActivityPanel"));

function useActivityNeedsReview() {
  const { hasPermission } = useAuth();
  const afterPaint = useAfterPaint();
  const canReview = hasPermission("accessPlaylists") || hasPermission("accessFlows");
  const { data } = useQuery({
    ...playlistStatusQueryOptions(),
    enabled: afterPaint && canReview,
    select: hasReviewActivity,
  });
  return Boolean(data);
}

function ActivityToggle() {
  const location = useLocation();
  const { pathname, search, hash } = location;
  const raw: unknown = location.state;
  const state = raw && typeof raw === "object" ? raw : {};
  const navigate = useNavigate();
  const selected = new URLSearchParams(search).get("activity");
  const view = selected === "overview";
  const legacy =
    selected === "recent" ? "history" : activityViews.find((value) => value === selected);
  const toggle = () => {
    if (view && "activityOpen" in state && state.activityOpen) return navigate(-1);
    return navigate(
      { pathname, search: activitySearch(search, view ? null : "overview"), hash },
      { replace: view, state: view ? state : { ...state, activityOpen: true } },
    );
  };
  const { dialogRef, handleBackdropClick } = useModalDialog({
    open: view,
    onClose: toggle,
    include: ".global-player",
  });
  const needsReview = useActivityNeedsReview();
  if (legacy) return <Navigate replace to={activityPath(legacy)} state={state} />;
  return (
    <div
      className="app-activity"
      ref={dialogRef}
      role={view ? "dialog" : undefined}
      aria-label={view ? "Activity" : undefined}
    >
      <TooltipButton
        label="Activity"
        tooltipPlacement="top"
        onClick={toggle}
        className="app-header-link app-activity-link"
        aria-haspopup="dialog"
        aria-label={needsReview ? "Activity (needs review)" : "Activity"}
        aria-expanded={view}
      >
        <Activity aria-hidden="true" />
        {needsReview && <span className="app-activity-link__alert" aria-hidden="true" />}
      </TooltipButton>
      {desktop && (
        <Suspense fallback={null}>
          <TrayPlayer bridge={desktop} needsReview={needsReview} />
        </Suspense>
      )}
      {view && (
        <>
          <div className="app-activity__backdrop" onClick={handleBackdropClick} />
          <Suspense fallback={null}>
            <ActivityPanel close={toggle} />
          </Suspense>
        </>
      )}
    </div>
  );
}

function LayoutTopbar({
  isMobileRoot,
  sectionNav,
  sidebarMode,
  afterPaint,
  titleRef,
  children,
  onMobileBack,
}: {
  isMobileRoot: boolean;
  titleRef: RefObject<HTMLSpanElement | null>;
  sectionNav: ReturnType<typeof useSectionNav>;
  sidebarMode: "icons" | "full";
  afterPaint: boolean;
  children: ReactNode;
  onMobileBack: () => void;
}) {
  return (
    <header className="app-topbar" data-root={boolDataAttr(isMobileRoot)}>
      {!isMobileRoot ? (
        <button
          type="button"
          className="app-mobile-back"
          onClick={onMobileBack}
          aria-label="Go back"
        >
          <ChevronLeft aria-hidden="true" />
        </button>
      ) : null}

      <span ref={titleRef} className="app-topbar__title app-mobile-only" aria-hidden="true" />

      {desktop ? <DesktopHistoryButtons platform={desktop.platform} /> : null}

      {sectionNav ? (
        <nav className="app-topbar-tabs" aria-label={sectionNav.label}>
          {sidebarMode === "icons" && sectionNav.id !== "discover" ? (
            <span className="app-topbar-tabs__title">{sectionNav.title}</span>
          ) : null}
          {sectionNav.items.map((item) => (
            <RouteLink
              key={item.id}
              to={item.path}
              replace={sectionNav.root}
              className={`app-topbar-tabs__tab${item.active ? " is-active" : ""}`}
              aria-current={item.active ? "page" : undefined}
            >
              {item.label}
            </RouteLink>
          ))}
        </nav>
      ) : null}

      {afterPaint ? (
        <Suspense fallback={<GlobalSearchPlaceholder />}>
          <GlobalSearch />
        </Suspense>
      ) : (
        <GlobalSearchPlaceholder />
      )}

      <div className="app-header-actions">
        {!GUEST && <ActivityToggle />}
        {children}
      </div>
    </header>
  );
}

type MobileNavItem = {
  path: string;
  label: string;
  icon: typeof Sparkles;
};

function useMobileNavigation(sectionRoot: ReturnType<typeof useSectionNav>) {
  const { hasPermission, hasFeature } = useAuth();
  const { pathname } = useLocation();
  const placements = usePluginPlacements();
  const pinnedHomes = hasFeature("pluginSections")
    ? placements.homes.filter((home) => home.pinned && !home.hidden)
    : [];
  const canUsePlaylists = hasPermission("accessPlaylists");
  const mobilePrimaryItems: MobileNavItem[] = [
    { path: "/", label: "Discover", icon: Sparkles },
    { path: "/favorites", label: "Favorites", icon: Heart },
    ...(!GUEST ? [{ path: "/library", label: "Library", icon: Library }] : []),
    ...(canUsePlaylists
      ? [{ path: "/library/playlists", label: "Playlists", icon: ListMusic }]
      : []),
  ];
  const titleCounts = new Map<string, number>();
  for (const home of pinnedHomes) {
    titleCounts.set(home.title, (titleCounts.get(home.title) ?? 0) + 1);
  }
  const mobileOverflowItems: MobileNavItem[] = [
    ...(hasPermission("accessFlows") ? [{ path: "/flows", label: "Flows", icon: Workflow }] : []),
    { path: "/shows/all", label: "Shows", icon: Ticket },
    ...pinnedHomes.map((home) => ({
      path: `/plugins/${encodeURIComponent(home.pluginId)}/${home.page}`,
      label:
        (titleCounts.get(home.title) ?? 0) > 1 ? `${home.title} (${home.pluginName})` : home.title,
      icon: Puzzle,
    })),
  ];
  const mobileRootTitle = tabRootOf(pathname)
    ? (sectionRoot?.title ??
      [...mobilePrimaryItems, ...mobileOverflowItems].find((item) => item.path === pathname)?.label)
    : undefined;

  return {
    mobilePrimaryItems,
    mobileOverflowItems,
    mobileRootTitle,
    isMobileRoot: mobileRootTitle !== undefined,
  };
}

function LayoutMobileMenu({
  presence,
  dialog,
  initialFocusRef,
  overflowItems,
  profileLink,
  showLogout,
  isActive,
  onClose,
  onLogout,
}: {
  presence: string;
  dialog: ReturnType<typeof useModalDialog>;
  initialFocusRef: RefObject<HTMLAnchorElement | null>;
  overflowItems: MobileNavItem[];
  profileLink: ReturnType<typeof useMyProfileLink>;
  showLogout: boolean;
  isActive: (path: string) => boolean;
  onClose: () => void;
  onLogout: () => void;
}) {
  useSheetDrag(dialog.dialogRef, { enabled: presence === "open", onClose });
  if (presence === "closed") return null;
  return (
    <div
      className={`app-mobile-backdrop app-mobile-only is-${presence}`}
      onClick={dialog.handleBackdropClick}
    >
      <div
        id="mobile-navigation-menu"
        ref={dialog.dialogRef}
        className="app-mobile-menu"
        role="dialog"
        aria-modal="true"
        aria-label="More navigation options"
        tabIndex={-1}
      >
        <span className="app-mobile-menu__handle" aria-hidden="true" />
        <nav className="app-mobile-menu__nav">
          {!GUEST &&
            HOSTED &&
            serverMenuItems("app-mobile-menu__item", "app-mobile-menu__item-icon")}
          {overflowItems.map((item, index) => {
            const Icon = item.icon;
            const active = isActive(item.path);
            return (
              <RouteLink
                key={item.path}
                ref={index === 0 ? initialFocusRef : undefined}
                to={item.path}
                className={`app-mobile-menu__item${active ? " is-active" : ""}`}
                aria-current={active ? "page" : undefined}
              >
                <Icon aria-hidden="true" />
                <span>{item.label}</span>
              </RouteLink>
            );
          })}
          {GUEST ? (
            <GuestActions mobile />
          ) : (
            <>
              <MobileSupporter onClose={onClose} />
              {profileLink ? (
                <RouteLink
                  ref={overflowItems.length === 0 ? initialFocusRef : undefined}
                  to={profileLink.path}
                  className={`app-mobile-menu__item${isActive(profileLink.path) ? " is-active" : ""}`}
                  aria-current={isActive(profileLink.path) ? "page" : undefined}
                  onClick={onClose}
                >
                  <User aria-hidden="true" />
                  <span>{profileLink.label}</span>
                </RouteLink>
              ) : null}
              <SettingsLink to="" className="app-mobile-menu__item" onClick={onClose}>
                <Settings aria-hidden="true" />
                <span>Settings</span>
              </SettingsLink>
              {showLogout && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onLogout();
                  }}
                  className="app-mobile-menu__item"
                >
                  <LogOut aria-hidden="true" />
                  <span>Log out</span>
                </button>
              )}
            </>
          )}
        </nav>
      </div>
    </div>
  );
}

function LayoutMobileNav({
  primaryItems,
  isMobileMenuOpen,
  currentTab,
  folded,
  onUnfold,
  onSelectTab,
  onToggleMore,
}: {
  primaryItems: MobileNavItem[];
  isMobileMenuOpen: boolean;
  currentTab: string;
  folded: boolean;
  onUnfold: () => void;
  onSelectTab: (path: string) => boolean;
  onToggleMore: () => void;
}) {
  const moreActive = isMobileMenuOpen || currentTab === MORE_TAB;
  const position = primaryItems.findIndex((item) => item.path === currentTab);
  const activeIndex = moreActive || position < 0 ? primaryItems.length : position;
  const gridRef = useRef<HTMLDivElement>(null);
  useTabLens(gridRef, { selected: activeIndex, enabled: !folded });
  return (
    <nav className="app-mobile-nav app-mobile-only" aria-label="Mobile navigation">
      <div
        ref={gridRef}
        className="app-mobile-nav__grid"
        style={{ "--tab-count": primaryItems.length + 1, "--tab-index": activeIndex }}
      >
        <span className="app-mobile-nav__indicator" aria-hidden="true" />
        {primaryItems.map((item) => {
          const Icon = item.icon;
          const active = !moreActive && item.path === currentTab;
          return (
            <RouteLink
              key={item.path}
              to={item.path}
              className={`app-mobile-nav__item${active ? " is-active" : ""}`}
              aria-current={active ? "page" : undefined}
              aria-label={folded ? `Show tabs, ${item.label}` : undefined}
              onClick={(event) => {
                if (!isPlainClick(event)) return;
                if (folded) onUnfold();
                if (folded || onSelectTab(item.path)) event.preventDefault();
              }}
            >
              <Icon aria-hidden="true" fill={item.icon === Heart ? "currentColor" : "none"} />
              <span>{item.label}</span>
            </RouteLink>
          );
        })}
        <button
          type="button"
          onClick={folded ? onUnfold : onToggleMore}
          className={`app-mobile-nav__item${moreActive ? " is-active" : ""}`}
          aria-label={folded ? "Show tabs, More" : "More navigation options"}
          aria-expanded={isMobileMenuOpen}
          aria-controls="mobile-navigation-menu"
        >
          <MoreHorizontal aria-hidden="true" />
          <span>More</span>
        </button>
      </div>
    </nav>
  );
}

function useSectionBracketShortcuts(
  sectionRoot: ReturnType<typeof useSectionNav>,
  navigate: ReturnType<typeof useNavigate>,
) {
  useEffect(() => {
    if (!sectionRoot) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      const step = resolveBracketStep(event.key);
      if (!step || event.defaultPrevented || event.isComposing) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableKeyboardTarget(event.target)) return;
      if (document.querySelector("[aria-modal='true']")) return;
      const { items } = sectionRoot;
      const next = items[items.findIndex((item) => item.active) + step];
      if (!next) return;
      event.preventDefault();
      navigate(next.path, { replace: true });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [navigate, sectionRoot]);
}

function LayoutSectionBar({
  sectionRoot,
  sectionBarRef,
}: {
  sectionRoot: ReturnType<typeof useSectionNav>;
  sectionBarRef: RefObject<HTMLElement | null>;
}) {
  if (!sectionRoot) return null;
  return (
    <nav
      ref={sectionBarRef}
      className="app-section-bar"
      data-section={sectionRoot.id}
      aria-label={sectionRoot.label}
    >
      {sectionRoot.items.map((item) => (
        <RouteLink
          key={item.id}
          to={item.path}
          replace
          className={`app-section-bar__chip${item.active ? " is-active" : ""}`}
          aria-current={item.active ? "page" : undefined}
        >
          {item.label}
        </RouteLink>
      ))}
    </nav>
  );
}

function LayoutSectionHeader({
  hidden,
  title,
  ...props
}: Parameters<typeof LayoutSectionBar>[0] & { hidden: boolean; title: string | undefined }) {
  if (hidden || !title) return null;
  return (
    <div className="app-section-header">
      <div className="app-section-header__title" aria-hidden="true">
        {title}
      </div>
      <LayoutSectionBar {...props} />
    </div>
  );
}

function readHistoryIndex() {
  const state: unknown = window.history.state;
  return isRecord(state) ? Number(state.idx) || 0 : 0;
}

function useTabNavigation(scrollRef: RefObject<HTMLElement | null>) {
  const location = useLocation();
  const navigate = useNavigate();
  const navigationType = useNavigationType();
  const index = readHistoryIndex();
  const currentTab = tabStacks.visit(
    { to: location.pathname + location.search, key: location.key, index },
    location.pathname,
    navigationType,
  );

  const goBack = useCallback(() => {
    const parent = tabStacks.back();
    if (!parent) navigate(parentOf(location.pathname), { replace: true });
    else if (parent.index === index - 1) navigate(-1);
    else navigate(parent.to, { replace: true });
  }, [index, location.pathname, navigate]);

  /** Returns false when the link should open the tab's first page as usual. */
  const selectTab = (tab: string) => {
    const target = tab === currentTab ? tabStacks.popToRoot() : tabStacks.select(tab);
    if (target) {
      navigate(target.to);
      return true;
    }
    if (tab !== currentTab || !scrollRef.current?.scrollTop) return false;
    scrollRef.current.scrollTo({ top: 0, behavior: "smooth" });
    return true;
  };

  return { currentTab, goBack, selectTab };
}

function LayoutMainScrollbar({
  scrollbarTrackRef,
  scrollbar,
  onPointerDown,
  onPointerMove,
  onPointerEnd,
}: {
  scrollbarTrackRef: RefObject<HTMLDivElement | null>;
  scrollbar: { visible: boolean; active: boolean; top: number; height: number };
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerEnd: (event: ReactPointerEvent<HTMLDivElement>) => void;
}) {
  return (
    <div
      ref={scrollbarTrackRef}
      className={`app-main-scrollbar${scrollbar.visible ? " is-visible" : ""}${
        scrollbar.active ? " is-active" : ""
      }`}
      aria-hidden="true"
    >
      <div
        className="app-main-scrollbar__thumb"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onLostPointerCapture={onPointerEnd}
        style={{
          height: `${scrollbar.height}px`,
          transform: `translateY(${scrollbar.top}px)`,
        }}
      />
    </div>
  );
}

function useMobileMenuPresence(isMobileMenuOpen: boolean) {
  const [presence, setPresence] = useState("closed");
  const [prevOpen, setPrevOpen] = useState(isMobileMenuOpen);
  if (prevOpen !== isMobileMenuOpen) {
    setPrevOpen(isMobileMenuOpen);
    if (isMobileMenuOpen) setPresence("opening");
    else if (presence !== "closed") setPresence("closing");
  }
  useEffect(() => {
    if (presence === "opening") {
      const frameId = window.requestAnimationFrame(() => setPresence("open"));
      return () => window.cancelAnimationFrame(frameId);
    }
    if (presence === "closing") {
      const timeoutId = window.setTimeout(() => setPresence("closed"), MOBILE_SHEET_EXIT_MS);
      return () => window.clearTimeout(timeoutId);
    }
    return undefined;
  }, [presence]);
  return presence;
}

function LayoutSidebarResizeHandle({
  sidebarWidth,
  isResizing,
  onPointerDown,
  onPointerMove,
  onPointerEnd,
  onDoubleClick,
  onKeyDown,
}: {
  sidebarWidth: number;
  isResizing: boolean;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerEnd: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onDoubleClick: (event: ReactMouseEvent<HTMLDivElement>) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}) {
  return (
    <div
      className={`sidebar-resize-handle${isResizing ? " is-active" : ""}`}
      role="separator"
      aria-label="Resize sidebar"
      aria-orientation="vertical"
      aria-valuemin={SIDEBAR_MIN}
      aria-valuemax={SIDEBAR_MAX}
      aria-valuenow={Math.round(sidebarWidth)}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onLostPointerCapture={onPointerEnd}
      onDoubleClick={onDoubleClick}
      onKeyDown={onKeyDown}
    />
  );
}

function useSidebarState() {
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    try {
      const w = parseInt(String(localStorage.getItem("sidebarWidth")), 10);
      return w >= SIDEBAR_MIN && w <= SIDEBAR_MAX ? w : SIDEBAR_DEFAULT;
    } catch {
      return SIDEBAR_DEFAULT;
    }
  });
  const sidebarWidthRef = useRef(sidebarWidth);
  useEffect(() => {
    sidebarWidthRef.current = sidebarWidth;
  }, [sidebarWidth]);
  const [lastFullWidth, setLastFullWidth] = useState(() => {
    try {
      const w = parseInt(String(localStorage.getItem("sidebarFullWidth")), 10);
      return w >= SIDEBAR_THRESHOLD && w <= SIDEBAR_MAX ? w : SIDEBAR_DEFAULT;
    } catch {
      return SIDEBAR_DEFAULT;
    }
  });
  const [isResizing, setIsResizing] = useState(false);
  const sidebarResizeSessionRef = useRef<SidebarResizeSession | null>(null);

  const persistSidebarWidth = useCallback((width: number) => {
    const nextWidth = Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, Math.round(width)));
    sidebarWidthRef.current = nextWidth;
    setSidebarWidth(nextWidth);
    if (nextWidth >= SIDEBAR_THRESHOLD) {
      setLastFullWidth(nextWidth);
      try {
        localStorage.setItem("sidebarFullWidth", String(nextWidth));
      } catch {}
    }
    try {
      localStorage.setItem("sidebarWidth", String(nextWidth));
    } catch {}
    return nextWidth;
  }, []);

  const handleResizeStart = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    const sidebar = document.querySelector(".sidebar-shell");
    const rect = sidebar?.getBoundingClientRect();
    sidebarResizeSessionRef.current = {
      pointerId: event.pointerId,
      left: rect?.left ?? 4,
      grabOffset: event.clientX - (rect?.right ?? event.clientX),
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    setIsResizing(true);
  }, []);

  const handleResizeMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const session = sidebarResizeSessionRef.current;
    if (!session || session.pointerId !== event.pointerId) return;
    const nextWidth = Math.max(
      SIDEBAR_MIN,
      Math.min(SIDEBAR_MAX, event.clientX - session.left - session.grabOffset),
    );
    sidebarWidthRef.current = nextWidth;
    setSidebarWidth(nextWidth);
  }, []);

  const handleResizeEnd = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const session = sidebarResizeSessionRef.current;
      if (!session || session.pointerId !== event.pointerId) return;
      sidebarResizeSessionRef.current = null;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      setIsResizing(false);
      persistSidebarWidth(sidebarWidthRef.current);
    },
    [persistSidebarWidth],
  );

  const handleResizeKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const step = event.shiftKey ? 24 : 8;
      let nextWidth = sidebarWidth;
      if (event.key === "ArrowLeft") nextWidth -= step;
      else if (event.key === "ArrowRight") nextWidth += step;
      else if (event.key === "Home") nextWidth = SIDEBAR_MIN;
      else if (event.key === "End") nextWidth = SIDEBAR_MAX;
      else return;
      event.preventDefault();
      persistSidebarWidth(nextWidth);
    },
    [persistSidebarWidth, sidebarWidth],
  );

  const handleResizeReset = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      event.preventDefault();
      persistSidebarWidth(SIDEBAR_DEFAULT);
    },
    [persistSidebarWidth],
  );

  const toggleSidebarPin = useCallback(() => {
    if (sidebarWidth < SIDEBAR_THRESHOLD) {
      const restoreTo = lastFullWidth;
      setSidebarWidth(restoreTo);
      try {
        localStorage.setItem("sidebarWidth", String(restoreTo));
      } catch {}
    } else {
      setLastFullWidth(sidebarWidth);
      try {
        localStorage.setItem("sidebarFullWidth", String(sidebarWidth));
      } catch {}
      setSidebarWidth(SIDEBAR_MIN);
      try {
        localStorage.setItem("sidebarWidth", String(SIDEBAR_MIN));
      } catch {}
    }
  }, [sidebarWidth, lastFullWidth]);

  const sidebarMode: "icons" | "full" = sidebarWidth < SIDEBAR_THRESHOLD ? "icons" : "full";
  return {
    sidebarWidth,
    sidebarMode,
    isResizing,
    handleResizeStart,
    handleResizeMove,
    handleResizeEnd,
    handleResizeKeyDown,
    handleResizeReset,
    toggleSidebarPin,
  };
}

function useMainScrollbar(
  mainScrollRef: RefObject<HTMLElement | null>,
  contentDep: ReactNode,
  enabled: boolean,
) {
  const [scrollbar, setScrollbar] = useState({
    visible: false,
    active: false,
    top: 0,
    height: 0,
  });
  const scrollbarTrackRef = useRef<HTMLDivElement>(null);
  const scrollbarDragRef = useRef<ScrollbarDrag | null>(null);
  const scrollbarFadeTimeoutRef = useRef<number | null>(null);

  const updateMainScrollbar = useCallback(() => {
    const node = mainScrollRef.current;
    if (!node) return;
    const { scrollTop, scrollHeight, clientHeight } = node;
    const scrollable = scrollHeight > clientHeight + 1;
    if (!scrollable) {
      setScrollbar((current) =>
        current.visible ? { visible: false, active: false, top: 0, height: 0 } : current,
      );
      return;
    }
    const minThumbHeight = 48;
    const thumbHeight = Math.max(minThumbHeight, (clientHeight / scrollHeight) * clientHeight);
    const maxTop = Math.max(clientHeight - thumbHeight, 0);
    const top =
      scrollHeight === clientHeight ? 0 : (scrollTop / (scrollHeight - clientHeight)) * maxTop;
    setScrollbar((current) => ({
      visible: true,
      active: current.active,
      top,
      height: thumbHeight,
    }));
  }, [mainScrollRef]);

  const showScrollbarTemporarily = useCallback(() => {
    setScrollbar((current) => (current.visible ? { ...current, active: true } : current));
    if (scrollbarFadeTimeoutRef.current) {
      clearTimeout(scrollbarFadeTimeoutRef.current);
    }
    scrollbarFadeTimeoutRef.current = window.setTimeout(() => {
      setScrollbar((current) => ({ ...current, active: false }));
    }, 900);
  }, []);

  const updateScrollFromPointer = useCallback(
    (clientY: number) => {
      const node = mainScrollRef.current;
      const track = scrollbarTrackRef.current;
      const session = scrollbarDragRef.current;
      if (!node || !track || !session) return;
      const rect = track.getBoundingClientRect();
      const maxThumbTop = Math.max(rect.height - scrollbar.height, 0);
      const thumbTop = Math.min(Math.max(clientY - rect.top - session.grabOffset, 0), maxThumbTop);
      const scrollRange = Math.max(node.scrollHeight - node.clientHeight, 0);
      node.scrollTop = maxThumbTop > 0 ? (thumbTop / maxThumbTop) * scrollRange : 0;
    },
    [mainScrollRef, scrollbar.height],
  );

  const handleScrollbarPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    if (scrollbarFadeTimeoutRef.current) clearTimeout(scrollbarFadeTimeoutRef.current);
    const thumbRect = event.currentTarget.getBoundingClientRect();
    scrollbarDragRef.current = {
      pointerId: event.pointerId,
      grabOffset: event.clientY - thumbRect.top,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    setScrollbar((current) => ({ ...current, active: true }));
  }, []);

  const handleScrollbarPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (scrollbarDragRef.current?.pointerId !== event.pointerId) return;
      updateScrollFromPointer(event.clientY);
    },
    [updateScrollFromPointer],
  );

  const handleScrollbarPointerEnd = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (scrollbarDragRef.current?.pointerId !== event.pointerId) return;
      scrollbarDragRef.current = null;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      showScrollbarTemporarily();
    },
    [showScrollbarTemporarily],
  );

  useEffect(() => {
    if (!enabled) return undefined;
    const update = () => updateMainScrollbar();
    update();
    window.addEventListener("resize", update);
    const node = mainScrollRef.current;
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    if (node && observer) {
      observer.observe(node);
      if (node.firstElementChild) {
        observer.observe(node.firstElementChild);
      }
    }
    return () => {
      window.removeEventListener("resize", update);
      observer?.disconnect();
    };
  }, [contentDep, enabled, mainScrollRef, updateMainScrollbar]);

  useEffect(
    () => () => {
      if (scrollbarFadeTimeoutRef.current) {
        clearTimeout(scrollbarFadeTimeoutRef.current);
      }
    },
    [],
  );

  return {
    scrollbar,
    scrollbarTrackRef,
    updateMainScrollbar,
    showScrollbarTemporarily,
    handleScrollbarPointerDown,
    handleScrollbarPointerMove,
    handleScrollbarPointerEnd,
  };
}

function usePlayerLayout(desktop: boolean) {
  const toggleRef = useRef<HTMLButtonElement>(null);
  const { lounge } = useLounge();
  const active = useAudioActive() || Boolean(lounge);
  const [minimized, setMinimized] = useState(() => {
    try {
      return localStorage.getItem(PLAYER_MINIMIZED_KEY) === "true";
    } catch {
      return false;
    }
  });
  const toggle = () => {
    setMinimized(!minimized);
    try {
      localStorage.setItem(PLAYER_MINIMIZED_KEY, String(!minimized));
    } catch {}
  };
  const mode = minimized ? "floating" : "docked";
  const restore = () => {
    toggle();
    toggleRef.current?.focus({ preventScroll: true });
  };
  return { active, mode: desktop ? mode : "mobile", toggleRef, toggle, restore } as const;
}

function readSavedTop(
  positions: ReadonlyMap<string, number>,
  { action, key, resumedFrom }: { action: string; key: string; resumedFrom: string | undefined },
) {
  const savedKey = action === "POP" ? key : resumedFrom;
  return (savedKey && positions.get(savedKey)) || 0;
}

function useMainScrollRestoration({
  mainScrollRef,
  location,
  navigationType,
  pageSearch,
  resumedFrom,
  onRestored,
}: {
  mainScrollRef: RefObject<HTMLElement | null>;
  location: { key: string; pathname: string };
  navigationType: ReturnType<typeof useNavigationType>;
  pageSearch: string;
  resumedFrom: string | undefined;
  onRestored: () => void;
}) {
  const scrollPositionsRef = useRef(new Map<string, number>());
  const scrolledPageRef = useRef<{ pathname: string; search: string } | null>(null);

  useEffect(() => {
    const node = mainScrollRef.current;
    const previous = scrolledPageRef.current;
    scrolledPageRef.current = { pathname: location.pathname, search: pageSearch };
    const samePath = previous?.pathname === location.pathname;
    const samePage = samePath && previous.search === pageSearch;
    if ((navigationType === "REPLACE" && samePath) || samePage) {
      if (node) scrollPositionsRef.current.set(location.key, node.scrollTop);
      return undefined;
    }
    const savedTop = readSavedTop(scrollPositionsRef.current, {
      action: navigationType,
      key: location.key,
      resumedFrom,
    });
    if (resumedFrom) scrollPositionsRef.current.set(location.key, savedTop);
    if (!previous && savedTop === 0) return undefined;
    window.scrollTo({ top: 0, left: 0, behavior: "auto" });
    if (!node) return undefined;
    let frameId: number | undefined;
    let steadyFrames = 0;
    const startedAt = performance.now();
    const restore = () => {
      const held = Math.abs(node.scrollTop - savedTop) < 1;
      steadyFrames = held ? steadyFrames + 1 : 0;
      if (!held) node.scrollTo({ top: savedTop, left: 0, behavior: "auto" });
      // A page can be tall enough for a moment, then shrink while its list loads.
      // The top is always in reach, and holding it would undo a list that jumps to a song.
      const settled = !savedTop || steadyFrames >= RESTORE_STEADY_FRAMES;
      if (!settled && performance.now() - startedAt < 4000) {
        frameId = window.requestAnimationFrame(restore);
        return;
      }
      onRestored();
    };
    const stop = () => {
      if (frameId) window.cancelAnimationFrame(frameId);
    };
    restore();
    node.addEventListener("pointerdown", stop);
    node.addEventListener("wheel", stop, { passive: true });
    return () => {
      stop();
      node.removeEventListener("pointerdown", stop);
      node.removeEventListener("wheel", stop);
    };
  }, [
    location.key,
    location.pathname,
    mainScrollRef,
    navigationType,
    onRestored,
    pageSearch,
    resumedFrom,
  ]);

  return scrollPositionsRef;
}

function PlayerLayoutControls({
  rail,
  player,
}: {
  rail: ReturnType<typeof usePlayerRail>;
  player: ReturnType<typeof usePlayerLayout>;
}) {
  const docked = player.mode === "docked";
  const playerAction = docked ? "Minimize player" : "Expand player";
  return (
    <>
      <TooltipButton
        ref={player.toggleRef}
        className="app-header-link app-layout-toggle"
        label={player.active ? playerAction : "Start playback to resize the player"}
        aria-label="Bottom player"
        aria-pressed={player.active && docked}
        disabled={!player.active}
        onClick={player.toggle}
      >
        <LayoutBottom />
      </TooltipButton>
      <TooltipButton
        ref={rail.toggleRef}
        className="app-header-link app-layout-toggle"
        label={rail.open ? "Hide side panel" : "Show side panel"}
        aria-label="Side panel"
        aria-controls={rail.id}
        aria-expanded={rail.open}
        onClick={() => rail.setOpen(!rail.open)}
      >
        <LayoutRight />
      </TooltipButton>
    </>
  );
}

function GuestActions({ mobile = false }: { mobile?: boolean }) {
  return (
    <>
      <a className={mobile ? "app-mobile-menu__item" : "btn btn-ghost"} href="/connect">
        {mobile && <User aria-hidden="true" />}
        <span>Sign in</span>
      </a>
      <a
        className={mobile ? "app-mobile-menu__item" : "btn btn-primary"}
        href="https://aurral.org/download"
      >
        {mobile && <Download aria-hidden="true" />}
        <span>Get Aurral</span>
      </a>
    </>
  );
}

function AccountMenu() {
  return GUEST ? <GuestActions /> : <UserProfileMenu />;
}

function LayoutSettingsOverlay({ settingsOpen }: { settingsOpen: boolean }) {
  if (GUEST || !settingsOpen) return null;
  return (
    <Suspense fallback={null}>
      <SettingsModal />
    </Suspense>
  );
}

function boolDataAttr(value: boolean) {
  return value ? true : undefined;
}

function buildLayoutClassNames(
  sidebarMode: "icons" | "full",
  isPlayerActive: boolean,
  isArtistDetailsRoute: boolean,
) {
  return {
    contentClass: `app-content app-content--sidebar-${sidebarMode}${isPlayerActive ? " app-content--player-active" : ""}`,
    mainClass: `app-main${isArtistDetailsRoute ? " app-main--artist-details" : ""}`,
  };
}

function LayoutDesktopSidebar({ sidebar }: { sidebar: ReturnType<typeof useSidebarState> }) {
  return (
    <>
      <Sidebar
        mode={sidebar.sidebarMode}
        width={sidebar.sidebarWidth}
        onToggle={sidebar.toggleSidebarPin}
      />

      <LayoutSidebarResizeHandle
        sidebarWidth={sidebar.sidebarWidth}
        isResizing={sidebar.isResizing}
        onPointerDown={sidebar.handleResizeStart}
        onPointerMove={sidebar.handleResizeMove}
        onPointerEnd={sidebar.handleResizeEnd}
        onDoubleClick={sidebar.handleResizeReset}
        onKeyDown={sidebar.handleResizeKeyDown}
      />
    </>
  );
}

function LayoutBody({
  hasRail,
  mainWrapRef,
  mainScrollRef,
  isMainScrolled,
  mainClass,
  rail,
  mainScrollbar,
  sectionHeader,
  onScroll,
  children,
}: {
  hasRail: boolean;
  mainWrapRef: RefObject<HTMLDivElement | null>;
  mainScrollRef: RefObject<HTMLElement | null>;
  isMainScrolled: boolean;
  mainClass: string;
  rail: ReturnType<typeof usePlayerRail>;
  mainScrollbar: ReturnType<typeof useMainScrollbar>;
  sectionHeader: ReactNode;
  onScroll: (page: HTMLElement) => void;
  children: ReactNode;
}) {
  return (
    <div className="app-body">
      <div ref={mainWrapRef} className="app-main-wrap" data-scrolled={boolDataAttr(isMainScrolled)}>
        <main
          className={mainClass}
          ref={mainScrollRef}
          onScroll={(event) => onScroll(event.currentTarget)}
        >
          {sectionHeader}
          <div className="app-main__content">
            <MainScrollContext value={mainScrollRef}>{children}</MainScrollContext>
          </div>
        </main>
        {hasRail ? (
          <LayoutMainScrollbar
            scrollbarTrackRef={mainScrollbar.scrollbarTrackRef}
            scrollbar={mainScrollbar.scrollbar}
            onPointerDown={mainScrollbar.handleScrollbarPointerDown}
            onPointerMove={mainScrollbar.handleScrollbarPointerMove}
            onPointerEnd={mainScrollbar.handleScrollbarPointerEnd}
          />
        ) : null}
      </div>
      {hasRail ? <PlayerRail rail={rail} /> : null}
    </div>
  );
}

function Layout({ children, headerActions }: LayoutProps) {
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const mainScrollRef = useRef<HTMLElement>(null);
  const mainWrapRef = useRef<HTMLDivElement>(null);
  const [isMainScrolled, setIsMainScrolled] = useState(false);
  const mobileMenuInitialFocusRef = useRef<HTMLAnchorElement>(null);
  const mobileMenuPresence = useMobileMenuPresence(isMobileMenuOpen);
  const sidebar = useSidebarState();
  const hasRail = useMediaQuery("(min-width: 768px)");
  const player = usePlayerLayout(hasRail);
  const afterPaint = useAfterPaint();
  const mainScrollbar = useMainScrollbar(mainScrollRef, children, hasRail && afterPaint);
  const rail = usePlayerRail();
  const location = useLocation();
  const navigate = useNavigate();
  const navigationType = useNavigationType();
  const sectionNav = useSectionNav();
  const sectionRoot = sectionNav?.root ? sectionNav : null;
  const { isDiscoverSectionActive } = useDiscoverRecent();
  const sectionBarRef = useRef<HTMLElement>(null);
  const { authRequired, canLogOut, logout } = useAuth();
  const profileLink = useMyProfileLink(mobileMenuPresence !== "closed");
  const isArtistDetailsRoute =
    /^\/library\/artist\/[^/]+$/.test(location.pathname) ||
    /^\/artist\/[^/]+(\/(albums|appears-on))?$/.test(location.pathname);
  const settingsOpen = readSettingsPath(location.search) !== null;
  const pageSearch = activitySearch(withoutSettingsParam(location.search), null);
  const closeMobileMenu = useCallback(() => setIsMobileMenuOpen(false), []);
  const mobileMenuDialog = useModalDialog({
    open: mobileMenuPresence !== "closed",
    onClose: closeMobileMenu,
    initialFocusRef: mobileMenuInitialFocusRef,
  });

  const { currentTab, goBack, selectTab } = useTabNavigation(mainScrollRef);
  const { titleRef, updateTitle } = useCollapsingTitle(mainScrollRef, location.key);
  const { dockFolded, updateDock, unfoldDock } = useDockFold(location.key);

  const scrollPositionsRef = useMainScrollRestoration({
    mainScrollRef,
    location,
    navigationType,
    pageSearch,
    resumedFrom: tabStacks.resumedFrom(location.key),
    onRestored: mainScrollbar.updateMainScrollbar,
  });

  const isActive = useCallback(
    (path: string) => {
      if (isPlaylistsPath(location.pathname)) return path === "/library/playlists";
      if (sectionNav?.id === "favorites") return path === "/favorites";
      if (path === "/") {
        return isDiscoverSectionActive;
      }
      if (path.startsWith("/shows")) {
        return location.pathname.startsWith("/shows");
      }
      if (path.startsWith("/flows")) {
        return location.pathname.startsWith("/flows");
      }
      if (path === "/library") {
        return isLibrarySectionPath(location.pathname, isDiscoverSectionActive);
      }
      return location.pathname === path;
    },
    [isDiscoverSectionActive, location.pathname, sectionNav],
  );

  const { mobilePrimaryItems, mobileOverflowItems, mobileRootTitle, isMobileRoot } =
    useMobileNavigation(sectionRoot);

  useEdgeSwipeBack(mainWrapRef, {
    enabled: !isMobileRoot,
    onBack: goBack,
    pageKey: location.key,
    previousKey: tabStacks.previousKey,
  });

  const [prevPathname, setPrevPathname] = useState(location.pathname);
  if (prevPathname !== location.pathname) {
    setPrevPathname(location.pathname);
    setIsMobileMenuOpen(false);
  }

  useSectionBracketShortcuts(sectionRoot, navigate);

  useEffect(() => {
    if (!afterPaint) return;
    const activeChip = sectionBarRef.current?.querySelector('[aria-current="page"]');
    activeChip?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [afterPaint, location.pathname, location.search, sectionRoot?.id]);

  const { contentClass, mainClass } = buildLayoutClassNames(
    sidebar.sidebarMode,
    player.active,
    isArtistDetailsRoute,
  );

  return (
    <div
      className="app-shell"
      data-sidebar-mode={sidebar.sidebarMode}
      data-resizing={boolDataAttr(sidebar.isResizing)}
      data-player={player.active ? player.mode : undefined}
      data-dock-folded={boolDataAttr(dockFolded)}
      style={{ "--sidebar-width": `${sidebar.sidebarWidth}px` }}
    >
      <PageSnapshotKeeper pageKey={location.key} pageRef={mainWrapRef} enabled={!hasRail} />
      {hasRail ? <LayoutDesktopSidebar sidebar={sidebar} /> : null}

      <div className={contentClass}>
        <LayoutTopbar
          isMobileRoot={isMobileRoot}
          sectionNav={sectionNav}
          sidebarMode={sidebar.sidebarMode}
          afterPaint={afterPaint}
          titleRef={titleRef}
          onMobileBack={goBack}
        >
          {hasRail && <PlayerLayoutControls rail={rail} player={player} />}
          <AccountMenu />
          {headerActions}
        </LayoutTopbar>

        <LayoutBody
          hasRail={hasRail}
          mainWrapRef={mainWrapRef}
          mainScrollRef={mainScrollRef}
          isMainScrolled={isMainScrolled}
          mainClass={mainClass}
          rail={rail}
          mainScrollbar={mainScrollbar}
          sectionHeader={
            <LayoutSectionHeader
              hidden={hasRail}
              title={mobileRootTitle}
              sectionRoot={sectionRoot}
              sectionBarRef={sectionBarRef}
            />
          }
          onScroll={(page) => {
            const { scrollTop } = page;
            updateTitle();
            if (!hasRail) updateDock(page);
            scrollPositionsRef.current.set(location.key, scrollTop);
            setIsMainScrolled(scrollTop > 0);
            if (hasRail) {
              mainScrollbar.updateMainScrollbar();
              mainScrollbar.showScrollbarTemporarily();
            }
          }}
        >
          {children}
        </LayoutBody>

        {player.active && (
          <Suspense fallback={null}>
            <GlobalPlayerBar rail={rail} mode={player.mode} onRestore={player.restore} />
          </Suspense>
        )}

        <LayoutMobileMenu
          presence={mobileMenuPresence}
          dialog={mobileMenuDialog}
          initialFocusRef={mobileMenuInitialFocusRef}
          overflowItems={mobileOverflowItems}
          profileLink={profileLink}
          showLogout={authRequired && canLogOut}
          isActive={isActive}
          onClose={closeMobileMenu}
          onLogout={logout}
        />

        <LayoutMobileNav
          primaryItems={mobilePrimaryItems}
          isMobileMenuOpen={isMobileMenuOpen}
          currentTab={currentTab}
          folded={dockFolded}
          onUnfold={unfoldDock}
          onSelectTab={selectTab}
          onToggleMore={() => setIsMobileMenuOpen((open) => !open)}
        />
      </div>
      <LayoutSettingsOverlay settingsOpen={settingsOpen} />
    </div>
  );
}

export default Layout;
