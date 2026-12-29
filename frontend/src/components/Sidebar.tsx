import { GUEST } from "../utils/server.ts";
import { useLocation } from "react-router";
import RouteLink from "./RouteLink";
import { lazy, Suspense, useCallback, useMemo, type SyntheticEvent } from "react";
import {
  AudioWaveform,
  ChevronRight,
  Heart,
  Library,
  ListMusic,
  Menu,
  Puzzle,
  Sparkles,
  Ticket,
  type IconComponent,
} from "./icons";
import { useAuth } from "../contexts/AuthContext";
import { usePluginPlacements } from "../hooks/usePluginActions.ts";
import { usePlaylistStatusQuery } from "../hooks/usePlaylistStatusQuery";
import { DEFAULT_SHOWS_FILTER } from "../navigation/showsNavConfig";
import { useConnectTrial } from "../hooks/useConnectTrial.ts";
import { useSupporter } from "../hooks/useSupporter";
import { useThemeDocument } from "../hooks/useThemeDocument";
import { SidebarLogo } from "./SidebarLogo";
import TooltipButton from "./TooltipButton";
import { ConnectTrialNotice } from "./ConnectTrialNotice";
import { SupporterPrompt } from "./SidebarSupporter";
import { useAfterPaint } from "../hooks/useAfterPaint.ts";
import { useMediaQuery } from "../hooks/useMediaQuery.ts";
import { useSectionNav } from "../navigation/useSectionNav.ts";

const SidebarPlaylists = lazy(() => import("./SidebarPlaylists"));

type SidebarProps = {
  mode: "hidden" | "icons" | "full";
  width?: number;
  onToggle: () => void;
};

type SidebarNavItem = {
  path: string;
  label: string;
  icon: IconComponent;
  section?: string;
  permission?: "accessFlows";
};

function SidebarBrand({
  isIcons,
  onToggle,
  supporter,
}: {
  isIcons: boolean;
  onToggle: () => void;
  supporter: boolean;
}) {
  const { goldRecord } = useThemeDocument();
  return (
    <div className="sidebar-brand">
      <TooltipButton
        label={isIcons ? "Expand sidebar" : "Collapse to icons"}
        type="button"
        onClick={onToggle}
        className="app-nav-toggle"
      >
        <Menu aria-hidden="true" />
      </TooltipButton>
      <RouteLink to="/" className="sidebar-logo-link">
        <SidebarLogo gold={supporter && goldRecord} />
        <span className="sidebar-title">Aurral</span>
      </RouteLink>
    </div>
  );
}

function SidebarNavList({
  navItems,
  isIcons,
  isNavItemActive,
  onPositionTooltip,
}: {
  navItems: SidebarNavItem[];
  isIcons: boolean;
  isNavItemActive: (item: SidebarNavItem) => boolean;
  onPositionTooltip: (event: SyntheticEvent<HTMLElement>) => void;
}) {
  return (
    <nav className="sidebar-nav">
      {navItems.map((item) => {
        const Icon = item.icon;
        const active = isNavItemActive(item);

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
              aria-label={isIcons ? item.label : undefined}
              aria-current={active ? "page" : undefined}
            >
              <Icon
                className="sidebar-link__icon"
                aria-hidden="true"
                fill={item.icon === Heart ? "currentColor" : "none"}
              />
              {!isIcons && <span className="sidebar-link__label">{item.label}</span>}
              {isIcons && <span className="sidebar-tooltip">{item.label}</span>}
            </RouteLink>
          </div>
        );
      })}
    </nav>
  );
}

function buildSidebarNavItems(
  hasPermission: ReturnType<typeof useAuth>["hasPermission"],
  pinnedHomes: ReturnType<typeof usePluginPlacements>["homes"],
) {
  const items: SidebarNavItem[] = [
    { path: "/", label: "Discover", icon: Sparkles, section: "discover" },
    { path: "/favorites", label: "Favorites", icon: Heart, section: "favorites" },
    { path: "/library", label: "Library", icon: Library, section: "library" },
    { path: "/flows", label: "Flows", icon: AudioWaveform, permission: "accessFlows" },
    { path: `/shows/${DEFAULT_SHOWS_FILTER}`, label: "Shows", icon: Ticket, section: "shows" },
  ];
  const filtered = items.filter(
    (item) =>
      (!GUEST || item.section !== "library") &&
      (!item.permission || hasPermission(item.permission)),
  );
  const titleCounts = new Map<string, number>();
  for (const home of pinnedHomes) {
    titleCounts.set(home.title, (titleCounts.get(home.title) ?? 0) + 1);
  }
  const pluginItems: SidebarNavItem[] = pinnedHomes.map((home) => ({
    path: `/plugins/${encodeURIComponent(home.pluginId)}/${home.page}`,
    label:
      (titleCounts.get(home.title) ?? 0) > 1 ? `${home.title} (${home.pluginName})` : home.title,
    icon: Puzzle,
  }));
  return [...filtered, ...pluginItems];
}

function isSidebarItemActive(
  item: SidebarNavItem,
  sectionId: string | undefined,
  pathname: string,
) {
  if (item.section) return item.section === sectionId;
  return pathname === item.path || pathname.startsWith(`${item.path}/`);
}

function useSidebarSupporter(isDesktop: boolean) {
  const afterPaint = useAfterPaint();
  const enabled = !GUEST && isDesktop && afterPaint;
  const { data } = useSupporter(enabled);
  const trial = useConnectTrial(enabled);
  return {
    supporter: data?.supporter === true,
    showPrompt: isDesktop && data?.showPrompt,
    trial: isDesktop ? trial : null,
  };
}

function SidebarPlaylistsSection({
  afterPaint,
  pathname,
  iconsOnly,
  tooltipHandler,
  playlistStatus,
}: {
  afterPaint: boolean;
  pathname: string;
  iconsOnly: boolean;
  tooltipHandler: ((event: SyntheticEvent<HTMLElement>) => void) | undefined;
  playlistStatus: ReturnType<typeof usePlaylistStatusQuery>["data"];
}) {
  const placeholder = (
    <SidebarPlaylistsPlaceholder
      active={pathname === "/library/playlists"}
      iconsOnly={iconsOnly}
      onTooltip={tooltipHandler}
    />
  );
  if (!afterPaint) return placeholder;
  return (
    <Suspense fallback={placeholder}>
      <SidebarPlaylists status={playlistStatus} iconsOnly={iconsOnly} onTooltip={tooltipHandler} />
    </Suspense>
  );
}

function Sidebar({ mode, width = 208, onToggle }: SidebarProps) {
  const location = useLocation();
  const { hasPermission, hasFeature } = useAuth();
  const placements = usePluginPlacements();
  const pinnedHomes = useMemo(
    () =>
      hasFeature("pluginSections")
        ? placements.homes.filter((home) => home.pinned && !home.hidden)
        : [],
    [hasFeature, placements.homes],
  );
  const sectionId = useSectionNav()?.id;
  const afterPaint = useAfterPaint();
  const hasPlaylistAccess = hasPermission("accessPlaylists");
  const { data: playlistStatus } = usePlaylistStatusQuery({
    enabled: hasPlaylistAccess && afterPaint,
  });
  const isDesktop = useMediaQuery("(min-width: 768px)");
  const { supporter, showPrompt, trial } = useSidebarSupporter(isDesktop);
  const isIcons = mode === "icons" && isDesktop;
  const compact = isIcons || width < 172;
  const positionSidebarTooltip = useCallback((event: SyntheticEvent<HTMLElement>) => {
    const link = event.currentTarget;
    const rect = link.getBoundingClientRect();
    link.style.setProperty("--sidebar-tooltip-top", `${rect.top + rect.height / 2}px`);
    link.style.setProperty("--sidebar-tooltip-left", `${rect.right + 8}px`);
  }, []);

  const isNavItemActive = (item: SidebarNavItem) =>
    isSidebarItemActive(item, sectionId, location.pathname);

  const navItems = useMemo(
    () => buildSidebarNavItems(hasPermission, pinnedHomes),
    [hasPermission, pinnedHomes],
  );

  const translateClass = mode === "hidden" ? "-translate-x-full" : "translate-x-0";
  const tooltipHandler = isIcons ? positionSidebarTooltip : undefined;
  const modeSuffix = isIcons ? "icons" : "full";

  const iconClass = (base: string) => (isIcons ? `${base} ${base}--icons` : base);

  return (
    <>
      <SidebarBrand isIcons={isIcons} onToggle={onToggle} supporter={supporter} />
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
              isNavItemActive={isNavItemActive}
              onPositionTooltip={positionSidebarTooltip}
            />
          </div>

          {trial ? (
            <ConnectTrialNotice trial={trial} compact={compact} />
          ) : (
            showPrompt && <SupporterPrompt compact={compact} />
          )}
          {hasPlaylistAccess ? (
            <SidebarPlaylistsSection
              afterPaint={afterPaint}
              pathname={location.pathname}
              iconsOnly={isIcons}
              tooltipHandler={tooltipHandler}
              playlistStatus={playlistStatus}
            />
          ) : null}
        </div>
      </aside>
    </>
  );
}

function SidebarPlaylistsPlaceholder({
  active,
  iconsOnly,
  onTooltip,
}: {
  active: boolean;
  iconsOnly: boolean;
  onTooltip?: (event: SyntheticEvent<HTMLElement>) => void;
}) {
  return (
    <nav className="sidebar-playlists" aria-label="Your playlists">
      {iconsOnly ? (
        <RouteLink
          to="/library/playlists"
          className={`sidebar-link sidebar-link--icons${active ? " is-active" : ""}`}
          aria-current={active ? "page" : undefined}
          aria-label="Playlists"
          onMouseEnter={onTooltip}
          onFocus={onTooltip}
        >
          <ListMusic className="sidebar-link__icon" aria-hidden="true" />
          <span className="sidebar-tooltip">Playlists</span>
        </RouteLink>
      ) : (
        <div className="sidebar-playlists__head-row">
          <RouteLink
            to="/library/playlists"
            className="sidebar-playlists__head"
            aria-current={active ? "page" : undefined}
          >
            Playlists <ChevronRight aria-hidden="true" />
          </RouteLink>
        </div>
      )}
    </nav>
  );
}

export default Sidebar;
