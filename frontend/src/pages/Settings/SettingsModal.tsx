import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type LazyExoticComponent,
} from "react";
import { ChevronRight, Search } from "../../components/icons";
import { useAuth } from "../../contexts/AuthContext";
import { useSignInMethods } from "./components/ConnectedAccountsSection";
import { useVisibleHistoryServers } from "../../hooks/useHistoryServers";
import { useStorageHealth } from "../../hooks/useStorageHealth";
import { desktop } from "../../utils/desktop.ts";
import {
  SETTINGS_GROUPS,
  normalizeSettingsPath,
  resolveSettingsPath,
  searchSettings,
  visibleSettingsSections,
  type SettingsSearchResult,
  type SettingsSectionId,
} from "./settingsSections";
import { SettingsLink, useSettingsRoute } from "../../navigation/settingsRoute";
import { SettingsScrollContext, SettingsShell } from "./SettingsLayout";
import {
  ServerSettingsGate,
  ServerSettingsProvider,
  useOptionalServerSettings,
} from "./SettingsProviders";
import { isGoogleOAuthConfigured, useConnectIndicator, usePlugins } from "./settingsIndicators";

const lazySection = <K extends string>(
  loader: () => Promise<Record<K, ComponentType>>,
  exportName: K,
): LazyExoticComponent<ComponentType> =>
  lazy(() => loader().then((module) => ({ default: module[exportName] })));

const SECTION_COMPONENTS: Record<SettingsSectionId, LazyExoticComponent<ComponentType>> = {
  profile: lazySection(() => import("./sections/ProfileSection"), "ProfileSection"),
  listening: lazySection(() => import("./sections/ListeningSection"), "ListeningSection"),
  appearance: lazySection(() => import("./sections/AppearanceSection"), "AppearanceSection"),
  "my-plugins": lazySection(() => import("./sections/MyPluginsSection"), "MyPluginsSection"),
  desktop: lazySection(() => import("./sections/DesktopSection"), "DesktopSection"),
  library: lazySection(() => import("./sections/LibrarySection"), "LibrarySection"),
  downloads: lazySection(() => import("./sections/DownloadsSection"), "DownloadsSection"),
  connect: lazySection(() => import("./sections/ConnectSection"), "ConnectSection"),
  users: lazySection(() => import("./sections/UsersSection"), "UsersSection"),
  notifications: lazySection(
    () => import("./sections/NotificationsSection"),
    "NotificationsSection",
  ),
  plugins: lazySection(() => import("./sections/PluginsSection"), "PluginsSection"),
  system: lazySection(() => import("./sections/SystemSection"), "SystemSection"),
  metadata: lazySection(() => import("./sections/MetadataSection"), "MetadataSection"),
};

const isEditable = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName));

export default function SettingsModal() {
  const { hasPermission } = useAuth();
  const route = useSettingsRoute();
  const isAdmin = hasPermission("accessSettings");
  const { section } = resolveSettingsPath(route.path, isAdmin, desktop !== null);

  if (isAdmin) {
    return (
      <ServerSettingsProvider section={section.id}>
        <SettingsModalContent isAdmin={isAdmin} section={section} />
      </ServerSettingsProvider>
    );
  }
  return <SettingsModalContent isAdmin={isAdmin} section={section} />;
}

function useSettingsSearch(
  query: string,
  isAdmin: boolean,
  connected: boolean,
  pluginsInstalled: boolean,
) {
  const { bootstrap, hasFeature } = useAuth();
  const serverSettings = useOptionalServerSettings();
  const googleOAuth = serverSettings?.settings
    ? isGoogleOAuthConfigured(serverSettings.settings.integrations.google)
    : Boolean(bootstrap?.googleLoginEnabled);
  const searching = !!query.trim();
  const { shownHistoryServers } = useVisibleHistoryServers(searching && !isAdmin);
  const { showSignInMethods } = useSignInMethods(searching);
  return searchSettings(query, {
    canManageServer: isAdmin,
    desktop: desktop !== null,
    signInMethods: showSignInMethods,
    googleOAuth,
    friendLibraries: hasFeature("friendLibraries"),
    pluginsInstalled,
    connectEnabled: connected,
    historyServers: shownHistoryServers,
  });
}

function SettingsModalContent({
  isAdmin,
  section,
}: {
  isAdmin: boolean;
  section: ReturnType<typeof resolveSettingsPath>["section"];
}) {
  const route = useSettingsRoute();
  const sections = visibleSettingsSections(isAdmin, desktop !== null);
  const groups = SETTINGS_GROUPS.filter((group) =>
    sections.some((entry) => entry.group === group.id),
  );
  const { hasFailure: hasStorageFailure } = useStorageHealth({ enabled: isAdmin });
  const { needsAttention: connectNeedsAttention, connected } = useConnectIndicator({
    enabled: isAdmin,
  });
  const plugins = usePlugins(isAdmin).data?.plugins;
  const pluginsHaveUpdates = plugins?.some((plugin) => plugin.update);
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const results = useSettingsSearch(query, isAdmin, connected, !!plugins?.length);
  const [target, setTarget] = useState<Pick<SettingsSearchResult, "path" | "group"> | null>(
    route.path && route.group ? { path: route.path, group: route.group } : null,
  );
  const scrolled = useCallback(() => setTarget(null), []);
  const scroll = useMemo(
    () => ({ group: target?.path === route.path ? target.group : null, scrolled }),
    [target, route.path, scrolled],
  );
  const choose = (result: SettingsSearchResult) => {
    setQuery("");
    setTarget(result.group ? result : null);
  };

  const { open: openSettingsRoute } = route;
  const normalizedPath = normalizeSettingsPath(route.path);
  useEffect(() => {
    if (normalizedPath && route.path && normalizedPath !== route.path) {
      openSettingsRoute(normalizedPath);
    }
  }, [normalizedPath, route.path, openSettingsRoute]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditable(event.target)) return;
      event.preventDefault();
      searchRef.current?.focus();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, []);

  const Section = SECTION_COMPONENTS[section.id];
  const sectionNode = (
    <Suspense fallback={null}>
      <Section />
    </Suspense>
  );
  const pane =
    section.group !== "account" ? (
      <ServerSettingsGate title={section.label}>{sectionNode}</ServerSettingsGate>
    ) : (
      sectionNode
    );

  return (
    <SettingsShell
      label="Settings"
      view={route.path === "" ? "nav" : "pane"}
      onClose={route.close}
      swipeBack={{
        pageKey: route.path ?? "",
        onBack: route.back,
        toNav: !route.path?.includes("/"),
      }}
      nav={
        <>
          <label className="settings-dialog__search">
            <Search aria-hidden="true" />
            <input
              ref={searchRef}
              type="search"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={query}
              placeholder="Search settings"
              aria-label="Search settings"
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && query) {
                  event.stopPropagation();
                  setQuery("");
                }
                if (event.key === "Enter" && results[0]) {
                  event.preventDefault();
                  choose(results[0]);
                  route.open(results[0].path);
                }
              }}
            />
            <kbd aria-hidden="true">/</kbd>
          </label>
          {query ? (
            <ul className="settings-dialog__results" aria-label="Search results">
              {results.length ? (
                results.map((result) => (
                  <li key={result.key}>
                    <SettingsLink
                      to={result.path}
                      className="settings-dialog__result"
                      onClick={() => choose(result)}
                    >
                      <span>{result.label}</span>
                      {result.label !== result.section.label ? (
                        <span className="settings-dialog__result-section">
                          {result.section.label}
                        </span>
                      ) : null}
                    </SettingsLink>
                  </li>
                ))
              ) : (
                <li className="settings-dialog__results-empty">No matching settings</li>
              )}
            </ul>
          ) : (
            <nav aria-label="Settings sections">
              {groups.map((group) => (
                <div key={group.id} className="settings-dialog__group">
                  {groups.length > 1 ? (
                    <span className="settings-dialog__group-label">{group.label}</span>
                  ) : null}
                  {sections
                    .filter((entry) => entry.group === group.id)
                    .map((entry) => {
                      const Icon = entry.icon;
                      const active = entry.id === section.id;
                      return (
                        <SettingsLink
                          key={entry.id}
                          to={entry.id}
                          className={`settings-dialog__link${active ? " is-active" : ""}`}
                          aria-current={active ? "page" : undefined}
                        >
                          <Icon aria-hidden="true" />
                          <span className="settings-dialog__link-label">{entry.label}</span>
                          {entry.id === "connect" && connectNeedsAttention ? (
                            <span className="settings-dialog__alert">
                              <span className="sr-only">Aurral Connect needs attention</span>
                            </span>
                          ) : null}
                          {entry.id === "plugins" && pluginsHaveUpdates ? (
                            <span className="settings-dialog__alert settings-dialog__alert--warning">
                              <span className="sr-only">Plugin updates available</span>
                            </span>
                          ) : null}
                          {entry.id === "system" && hasStorageFailure ? (
                            <span className="settings-dialog__alert">
                              <span className="sr-only">Storage issues</span>
                            </span>
                          ) : null}
                          <ChevronRight
                            className="settings-dialog__link-chevron"
                            aria-hidden="true"
                          />
                        </SettingsLink>
                      );
                    })}
                </div>
              ))}
            </nav>
          )}
        </>
      }
    >
      <SettingsScrollContext.Provider value={scroll}>{pane}</SettingsScrollContext.Provider>
    </SettingsShell>
  );
}
