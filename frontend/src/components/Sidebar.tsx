import { useLocation } from "react-router";
import RouteLink from "./RouteLink";
import {
  lazy,
  Suspense,
  useState,
  useEffect,
  useCallback,
  useMemo,
  type SyntheticEvent,
} from "react";
import {
  Activity,
  AudioWaveform,
  Heart,
  Library,
  Menu,
  Sparkles,
  Ticket,
  type IconComponent,
} from "./icons";
import { useAuth } from "../contexts/AuthContext";
import { useDownloadWorkerActivity } from "../hooks/useDownloadWorkerActivity";
import { DEFAULT_SHOWS_FILTER } from "../navigation/showsNavConfig";
import { DEFAULT_ACTIVITY_VIEW, buildActivityPath } from "../navigation/activityNavConfig";
import { useSiteLogo } from "../hooks/useSiteLogo";
import TooltipButton from "./TooltipButton";
import SidebarPlaylists from "./SidebarPlaylists";

const SidebarPlayer = lazy(() => import("./SidebarPlayer"));
const SidebarStageBackdrop = lazy(() => import("./SidebarStageBackdrop"));
import { useSectionNav } from "../navigation/useSectionNav.ts";
import {
  getSidebarStageBackdropEnabled,
  resolveSidebarStageBackdropVariant,
  SIDEBAR_STAGE_BACKDROP_EVENT,
} from "../utils/sidebarStageBackdrop.ts";

type SidebarProps = {
  mode: "hidden" | "icons" | "full";
  width?: number;
  onToggle: () => void;
  onRestorePlayer: (() => void) | null;
};

type SidebarNavItem = {
  path: string;
  label: string;
  icon: IconComponent;
  section?: string;
  permission?: string;
};

function resolveSidebarLinkAriaLabel(isIcons: boolean, label: string, showActivityDot: boolean) {
  if (!isIcons) return undefined;
  return showActivityDot ? `${label} (active)` : label;
}

function SidebarBrand({
  stageBackdropVariant,
  isIcons,
  onToggle,
  logo,
}: {
  stageBackdropVariant: ReturnType<typeof resolveSidebarStageBackdropVariant> | null;
  isIcons: boolean;
  onToggle: () => void;
  logo: ReturnType<typeof useSiteLogo>;
}) {
  return (
    <div
      className={`sidebar-brand${stageBackdropVariant ? ` sidebar-brand--${stageBackdropVariant}` : ""}${isIcons ? " sidebar-brand--icons" : ""}`}
    >
      {stageBackdropVariant ? (
        <Suspense fallback={null}>
          <SidebarStageBackdrop variant={stageBackdropVariant} />
        </Suspense>
      ) : null}
      <TooltipButton
        label={isIcons ? "Expand sidebar" : "Collapse to icons"}
        type="button"
        onClick={onToggle}
        className="app-nav-toggle"
      >
        <Menu aria-hidden="true" />
      </TooltipButton>
      <RouteLink to="/" className="sidebar-logo-link">
        <img src={logo.src} alt="Aurral logo" className={`sidebar-logo${logo.className}`} />
        <span className="sidebar-title">Aurral</span>
      </RouteLink>
    </div>
  );
}

function SidebarNavList({
  navItems,
  isIcons,
  hasReviewAlert,
  isNavItemActive,
  onPositionTooltip,
}: {
  navItems: SidebarNavItem[];
  isIcons: boolean;
  hasReviewAlert: boolean;
  isNavItemActive: (item: SidebarNavItem) => boolean;
  onPositionTooltip: (event: SyntheticEvent<HTMLElement>) => void;
}) {
  return (
    <nav className="sidebar-nav">
      {navItems.map((item) => {
        const Icon = item.icon;
        const active = isNavItemActive(item);
        const showActivityDot = item.section === "activity" && hasReviewAlert;

        return (
          <div key={item.path} className={`sidebar-nav-group${active ? " is-active-row" : ""}`}>
            <RouteLink
              to={item.path}
              onMouseEnter={(event) => {
                if (isIcons) onPositionTooltip(event);
              }}
              onFocus={(event) => {
                if (isIcons) onPositionTooltip(event);
              }}
              className={`sidebar-link ${
                isIcons ? "sidebar-link--icons" : "sidebar-link--full"
              }${active ? " is-active" : ""}`}
              aria-label={resolveSidebarLinkAriaLabel(isIcons, item.label, showActivityDot)}
              aria-current={active ? "page" : undefined}
            >
              <span className="sidebar-link__icon-wrap">
                <Icon
                  className="sidebar-link__icon"
                  aria-hidden="true"
                  fill={item.icon === Heart ? "currentColor" : undefined}
                />
                {showActivityDot ? (
                  <span
                    className="sidebar-link__activity sidebar-link__activity--review"
                    aria-hidden="true"
                  />
                ) : null}
              </span>
              {!isIcons && (
                <span className="sidebar-link__label">
                  {item.label}
                  {showActivityDot ? <span className="sr-only"> (active)</span> : null}
                </span>
              )}
              {isIcons && <span className="sidebar-tooltip">{item.label}</span>}
            </RouteLink>
          </div>
        );
      })}
    </nav>
  );
}

function useSidebarDesktop() {
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(min-width: 768px)").matches : true,
  );
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const mediaQuery = window.matchMedia("(min-width: 768px)");
    const onChange = (event: MediaQueryListEvent) => setIsDesktop(event.matches);
    mediaQuery.addEventListener("change", onChange);
    return () => mediaQuery.removeEventListener("change", onChange);
  }, []);
  return isDesktop;
}

function useSidebarStageBackdrop(userId: number | null | undefined) {
  const [showStageBackdrop, setShowStageBackdrop] = useState(() =>
    getSidebarStageBackdropEnabled(userId),
  );
  const [prevUserId, setPrevUserId] = useState(userId);
  if (prevUserId !== userId) {
    setPrevUserId(userId);
    setShowStageBackdrop(getSidebarStageBackdropEnabled(userId));
  }
  useEffect(() => {
    const onPreferenceChange = (event: Event) => {
      const detail: unknown = event instanceof CustomEvent ? event.detail : null;
      const eventUserId =
        typeof detail === "object" && detail !== null && "userId" in detail
          ? detail.userId
          : undefined;
      if (eventUserId === userId) {
        setShowStageBackdrop(getSidebarStageBackdropEnabled(userId));
      }
    };
    window.addEventListener(SIDEBAR_STAGE_BACKDROP_EVENT, onPreferenceChange);
    return () => window.removeEventListener(SIDEBAR_STAGE_BACKDROP_EVENT, onPreferenceChange);
  }, [userId]);
  return showStageBackdrop ? resolveSidebarStageBackdropVariant() : null;
}

function SidebarPlayerRestore({
  iconsOnly,
  onRestorePlayer,
  onTooltip,
}: {
  iconsOnly: boolean;
  onRestorePlayer: (() => void) | null;
  onTooltip?: (event: SyntheticEvent<HTMLElement>) => void;
}) {
  if (!onRestorePlayer) return null;
  return (
    <div className="sidebar-player-group">
      <Suspense fallback={null}>
        <SidebarPlayer iconsOnly={iconsOnly} onRestore={onRestorePlayer} onTooltip={onTooltip} />
      </Suspense>
    </div>
  );
}

function buildSidebarNavItems(
  ticketmasterConfigured: boolean,
  user: ReturnType<typeof useAuth>["user"],
) {
  const items: SidebarNavItem[] = [
    { path: "/", label: "Discover", icon: Sparkles, section: "discover" },
    { path: "/favorites", label: "Favorites", icon: Heart, section: "favorites" },
    { path: "/library", label: "Library", icon: Library, section: "library" },
    { path: "/flows", label: "Flows", icon: AudioWaveform, permission: "accessPlaylists" },
    ...(ticketmasterConfigured
      ? [
          {
            path: `/shows/${DEFAULT_SHOWS_FILTER}`,
            label: "Shows",
            icon: Ticket,
            section: "shows",
          },
        ]
      : []),
    {
      path: buildActivityPath(DEFAULT_ACTIVITY_VIEW),
      label: "Activity",
      icon: Activity,
      section: "activity",
    },
  ];
  return items.filter(
    (item) =>
      !item.permission || user?.role === "admin" || Boolean(user?.permissions[item.permission]),
  );
}

function isSidebarItemActive(
  item: SidebarNavItem,
  sectionId: string | undefined,
  pathname: string,
) {
  if (item.section) return item.section === sectionId;
  return pathname === item.path || pathname.startsWith(`${item.path}/`);
}

const hasSidebarFlowAccess = (user: ReturnType<typeof useAuth>["user"]) =>
  user?.role === "admin" || Boolean(user?.permissions.accessPlaylists);

const isTicketmasterEnabled = (bootstrap: ReturnType<typeof useAuth>["bootstrap"]) =>
  bootstrap?.ticketmasterConfigured ?? true;

function Sidebar({ mode, width = 208, onToggle, onRestorePlayer }: SidebarProps) {
  const location = useLocation();
  const { user, bootstrap } = useAuth();
  const logo = useSiteLogo();
  const stageBackdropVariant = useSidebarStageBackdrop(user?.id);
  const sectionId = useSectionNav()?.id;
  const hasFlowAccess = hasSidebarFlowAccess(user);
  const { hasReview: hasReviewAlert, status: playlistStatus } = useDownloadWorkerActivity({
    enabled: hasFlowAccess,
  });
  const isDesktop = useSidebarDesktop();
  const ticketmasterConfigured = isTicketmasterEnabled(bootstrap);
  const isIcons = mode === "icons" && isDesktop;
  const positionSidebarTooltip = useCallback((event: SyntheticEvent<HTMLElement>) => {
    const link = event.currentTarget;
    const rect = link.getBoundingClientRect();
    link.style.setProperty("--sidebar-tooltip-top", `${rect.top + rect.height / 2}px`);
    link.style.setProperty("--sidebar-tooltip-left", `${rect.right + 8}px`);
  }, []);

  const isNavItemActive = (item: SidebarNavItem) =>
    isSidebarItemActive(item, sectionId, location.pathname);

  const navItems = useMemo(
    () => buildSidebarNavItems(ticketmasterConfigured, user),
    [ticketmasterConfigured, user],
  );

  const translateClass = mode === "hidden" ? "-translate-x-full" : "translate-x-0";
  const tooltipHandler = isIcons ? positionSidebarTooltip : undefined;
  const modeSuffix = isIcons ? "icons" : "full";

  const iconClass = (base: string) => (isIcons ? `${base} ${base}--icons` : base);

  return (
    <>
      <SidebarBrand
        stageBackdropVariant={stageBackdropVariant}
        isIcons={isIcons}
        onToggle={onToggle}
        logo={logo}
      />
      <aside
        className={`sidebar-shell sidebar-shell--${modeSuffix} sidebar-shell--new ${translateClass}`}
        aria-label="Primary navigation"
        style={{
          width: `${width}px`,
        }}
      >
        <div className={iconClass("sidebar-body")}>
          <div className={iconClass("sidebar-nav-wrap")}>
            <SidebarNavList
              navItems={navItems}
              isIcons={isIcons}
              hasReviewAlert={hasReviewAlert}
              isNavItemActive={isNavItemActive}
              onPositionTooltip={positionSidebarTooltip}
            />
          </div>

          {hasFlowAccess && (
            <SidebarPlaylists
              status={playlistStatus}
              iconsOnly={isIcons}
              onTooltip={tooltipHandler}
            />
          )}

          <SidebarPlayerRestore
            iconsOnly={isIcons}
            onRestorePlayer={onRestorePlayer}
            onTooltip={tooltipHandler}
          />
        </div>
      </aside>
    </>
  );
}

export default Sidebar;
