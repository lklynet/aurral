import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useLocation } from "react-router";
import type { Location as RouterLocation } from "react-router";
import {
  getDiscoverArtistPath,
  pickDiscoverRecentPageState,
  shouldTrackDiscoverPath,
} from "../utils/discoverRecentNavigation";
import { isRecord } from "../../../lib/isRecord.ts";
import { unknownList } from "../../../lib/unknownList.ts";
import { serverScoped } from "../utils/server.ts";

const DISCOVER_RECENT_PAGES_KEY = serverScoped("aurral.discover.recentPages");
const DISCOVER_FLOW_ACTIVE_KEY = "aurral.discover.flowActive";
const ALBUM_FROM_DISCOVER_KEY = "aurral.discover.albumFromDiscover";
const DISCOVER_RECENT_PAGES_LIMIT = 5;

type DiscoverRouteState = {
  artistName?: string;
  inLibrary?: boolean;
  libraryArtist?: unknown;
};
type DiscoverRecentPage = {
  id: string;
  path: string;
  label: string;
  state: DiscoverRouteState;
};
type DiscoverRecentValue = {
  recentPages: DiscoverRecentPage[];
  discoverFlowActive: boolean;
  isDiscoverSectionActive: boolean;
  addRecentPage: (path: string, state?: unknown) => void;
  clearRecentPages: () => void;
  shouldRecordNavigation: (fromLocation?: RouterLocation) => boolean;
};

const DiscoverRecentContext = createContext<DiscoverRecentValue | null>(null);

function isDiscoverHomePath(pathname: string) {
  return pathname === "/";
}

function isDiscoverBrowsePath(pathname: string) {
  if (!pathname) return false;
  if (pathname === "/discover/news" || pathname.startsWith("/discover/news/")) return false;
  if (pathname.startsWith("/artist/")) return true;
  if (pathname.startsWith("/discover/")) return true;
  if (pathname === "/search") return true;
  return false;
}

function isSharedSectionPath(pathname: string) {
  return pathname.startsWith("/album/");
}

export function isLibrarySectionPath(pathname: string, isDiscoverSectionActive: boolean) {
  return (
    pathname === "/library" ||
    pathname.startsWith("/library/") ||
    (isSharedSectionPath(pathname) && !isDiscoverSectionActive)
  );
}

function isDiscoverRecentArtistPath(path: string | undefined) {
  if (!path || typeof path !== "string") return false;
  return path.split("?")[0] === getDiscoverArtistPath(path);
}

function isDiscoverExitPath(pathname: string) {
  if (!pathname) return false;
  if (pathname.startsWith("/library")) return true;
  if (pathname.startsWith("/shows")) return true;
  if (pathname.startsWith("/playlists")) return true;
  if (pathname.startsWith("/activity")) return true;
  return false;
}

function getDiscoverPathFromLocation(location: RouterLocation | null | undefined) {
  if (!location) return "";
  return `${location.pathname || ""}${location.search || ""}`;
}

function shouldRecordDiscoverNavigation(
  location: RouterLocation | null | undefined,
  recentPages: DiscoverRecentPage[],
  flowActive: boolean,
) {
  const pathname = location?.pathname || "";
  const path = getDiscoverPathFromLocation(location);
  if (isDiscoverHomePath(pathname)) return true;
  if (flowActive && isDiscoverBrowsePath(pathname)) return true;
  return recentPages.some((entry) => entry.path === path);
}

function shouldKeepDiscoverSectionActive(
  location: RouterLocation | null | undefined,
  recentPages: DiscoverRecentPage[],
  flowActive: boolean,
) {
  const pathname = location?.pathname || "";
  const path = getDiscoverPathFromLocation(location);
  if (isDiscoverHomePath(pathname)) return true;
  if (isDiscoverExitPath(pathname)) return false;
  if (recentPages.some((entry) => entry.path === path)) return true;
  return flowActive && isDiscoverBrowsePath(pathname);
}

function readSessionFlag(key: string) {
  if (typeof window === "undefined") return false;
  try {
    return sessionStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeSessionFlag(key: string, active: boolean) {
  if (typeof window === "undefined") return;
  try {
    if (active) {
      sessionStorage.setItem(key, "1");
    } else {
      sessionStorage.removeItem(key);
    }
  } catch {}
}

function normalizeDiscoverPath(path: string | undefined) {
  if (!path || typeof path !== "string") return "";
  const [pathname = "", search = ""] = path.split("?");
  const artistPath = getDiscoverArtistPath(pathname);
  if (artistPath) return artistPath;
  let normalizedPathname = pathname;
  if (normalizedPathname === "/shows") normalizedPathname = "/shows/all";
  if (normalizedPathname === "/activity") {
    normalizedPathname = "/activity/queue";
  }
  if (!search) return normalizedPathname;
  const params = new URLSearchParams(search);
  const normalizedSearch = params.toString();
  return normalizedSearch ? `${normalizedPathname}?${normalizedSearch}` : normalizedPathname;
}

function safeDecodeSegment(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function buildArtistRecentLabel(pathname: string, state: DiscoverRouteState) {
  if (/\/albums$/.test(pathname)) {
    return state.artistName ? `${state.artistName} albums` : "Albums";
  }
  if (/\/appears-on$/.test(pathname)) {
    return state.artistName ? `${state.artistName} appears on` : "Appears on";
  }
  if (state.artistName) return state.artistName;
  const segment = pathname.split("/")[2];
  return segment ? safeDecodeSegment(segment) : "Artist";
}

function buildSearchRecentLabel(params: URLSearchParams) {
  const type = params.get("type");
  if (type === "recommended") {
    const tag = params.get("tag");
    return tag ? `Because you like ${tag}` : "Recommended";
  }
  if (type === "tag") {
    const query = params.get("q") || "";
    const tag = query.startsWith("#") ? query.slice(1) : query;
    return tag ? `#${tag}` : "Tag search";
  }
  const query = params.get("q");
  return query ? safeDecodeSegment(query) : "Search";
}

const STATIC_RECENT_PREFIXES: readonly [string, string][] = [
  ["/discover/playlists", "Playlists"],
  ["/discover/recommended", "Recommended"],
  ["/discover/trending", "Trending"],
  ["/shows", "Shows"],
  ["/playlists", "Playlist"],
];

function buildDiscoverRecentLabel(path: string, state: DiscoverRouteState = {}) {
  const [pathname = "", search = ""] = path.split("?");
  if (pathname.startsWith("/artist/")) return buildArtistRecentLabel(pathname, state);
  if (pathname === "/search") return buildSearchRecentLabel(new URLSearchParams(search));
  if (pathname === "/library") return "Library";
  const prefixMatch = STATIC_RECENT_PREFIXES.find(([prefix]) => pathname.startsWith(prefix));
  if (prefixMatch) return prefixMatch[1];
  const segment = pathname.split("/").filter(Boolean).pop();
  return segment ? safeDecodeSegment(segment) : "Page";
}

function filterDiscoverRecentPages(pages: DiscoverRecentPage[]) {
  if (!Array.isArray(pages)) return [];
  return pages.filter((entry) => isDiscoverRecentArtistPath(entry.path));
}

function readDiscoverRecentPages() {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(DISCOVER_RECENT_PAGES_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return unknownList(parsed)
      .filter(isRecord)
      .flatMap((entry) =>
        typeof entry.path === "string" && isDiscoverRecentArtistPath(entry.path) && entry.label
          ? [
              {
                id: typeof entry.id === "string" && entry.id ? entry.id : entry.path,
                path: normalizeDiscoverPath(entry.path),
                label: String(entry.label),
                state: pickDiscoverRecentPageState(entry.state),
              },
            ]
          : [],
      )
      .slice(0, DISCOVER_RECENT_PAGES_LIMIT);
  } catch {
    return [];
  }
}

function writeDiscoverRecentPages(pages: DiscoverRecentPage[]) {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(
      DISCOVER_RECENT_PAGES_KEY,
      JSON.stringify(pages.slice(0, DISCOVER_RECENT_PAGES_LIMIT)),
    );
  } catch {}
}

function DiscoverFlowLocationSync({
  recentPages,
  setDiscoverFlowActive,
  addRecentPage,
}: {
  recentPages: DiscoverRecentPage[];
  setDiscoverFlowActive: (active: boolean) => void;
  addRecentPage: (path: string, state?: unknown) => void;
}) {
  const location = useLocation();

  useEffect(() => {
    const pathname = location.pathname;
    const path = getDiscoverPathFromLocation(location);
    const normalizedPath = normalizeDiscoverPath(path);

    if (isDiscoverExitPath(pathname)) {
      setDiscoverFlowActive(false);
      return;
    }

    if (isDiscoverHomePath(pathname)) {
      return;
    }

    if (recentPages.some((entry) => entry.path === normalizedPath)) {
      setDiscoverFlowActive(true);
      return;
    }

    if (isDiscoverBrowsePath(pathname) && shouldTrackDiscoverPath(path)) {
      addRecentPage(normalizedPath, location.state);
    }
  }, [addRecentPage, location, recentPages, setDiscoverFlowActive]);

  return null;
}

export function DiscoverRecentProvider({ children }: { children: ReactNode }) {
  const location = useLocation();
  const [recentPages, setRecentPages] = useState(() => readDiscoverRecentPages());
  const [discoverFlowActive, setDiscoverFlowActiveState] = useState(() =>
    readSessionFlag(DISCOVER_FLOW_ACTIVE_KEY),
  );

  const setDiscoverFlowActive = useCallback((active: boolean) => {
    writeSessionFlag(DISCOVER_FLOW_ACTIVE_KEY, active);
    setDiscoverFlowActiveState(active);
  }, []);

  const syncFromStorage = useCallback(() => {
    setRecentPages(readDiscoverRecentPages());
    setDiscoverFlowActiveState(readSessionFlag(DISCOVER_FLOW_ACTIVE_KEY));
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onStorage = (event: StorageEvent) => {
      if (
        event.key === null ||
        event.key === DISCOVER_RECENT_PAGES_KEY ||
        event.key === DISCOVER_FLOW_ACTIVE_KEY
      ) {
        syncFromStorage();
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [syncFromStorage]);

  const addRecentPage = useCallback(
    (path: string, state?: unknown) => {
      const normalizedPath = normalizeDiscoverPath(path);
      if (!normalizedPath || !shouldTrackDiscoverPath(normalizedPath)) return;

      const pageState = pickDiscoverRecentPageState(state);
      const label = buildDiscoverRecentLabel(normalizedPath, pageState);
      setRecentPages((current) => {
        if (
          current[0]?.path === normalizedPath &&
          current[0].label === label &&
          JSON.stringify(current[0].state) === JSON.stringify(pageState) &&
          current.length <= DISCOVER_RECENT_PAGES_LIMIT
        ) {
          return current;
        }
        const next = [
          {
            id: normalizedPath,
            path: normalizedPath,
            label,
            state: pageState,
          },
          ...current.filter((entry) => entry.path !== normalizedPath),
        ].slice(0, DISCOVER_RECENT_PAGES_LIMIT);
        writeDiscoverRecentPages(next);
        return next;
      });
      setDiscoverFlowActive(true);
    },
    [setDiscoverFlowActive],
  );

  const clearRecentPages = useCallback(() => {
    writeDiscoverRecentPages([]);
    setRecentPages([]);
    setDiscoverFlowActive(false);
  }, [setDiscoverFlowActive]);

  const visibleRecentPages = useMemo(() => filterDiscoverRecentPages(recentPages), [recentPages]);

  const shouldRecordNavigation = useCallback(
    (fromLocation = location) =>
      shouldRecordDiscoverNavigation(fromLocation, visibleRecentPages, discoverFlowActive),
    [discoverFlowActive, location, visibleRecentPages],
  );

  const onDiscoverSection = useMemo(
    () =>
      isDiscoverBrowsePath(location.pathname) ||
      shouldKeepDiscoverSectionActive(location, visibleRecentPages, discoverFlowActive),
    [discoverFlowActive, location, visibleRecentPages],
  );
  const onSharedSection = isSharedSectionPath(location.pathname);
  const [albumFromDiscover, setAlbumFromDiscover] = useState(() =>
    readSessionFlag(ALBUM_FROM_DISCOVER_KEY),
  );
  if (!onSharedSection && albumFromDiscover !== onDiscoverSection) {
    setAlbumFromDiscover(onDiscoverSection);
  }
  useEffect(() => {
    if (onSharedSection) return;
    writeSessionFlag(ALBUM_FROM_DISCOVER_KEY, onDiscoverSection);
  }, [onDiscoverSection, onSharedSection]);
  const isDiscoverSectionActive = onSharedSection ? albumFromDiscover : onDiscoverSection;

  const value = useMemo(
    () => ({
      recentPages: visibleRecentPages,
      discoverFlowActive,
      isDiscoverSectionActive,
      addRecentPage,
      clearRecentPages,
      shouldRecordNavigation,
    }),
    [
      addRecentPage,
      clearRecentPages,
      discoverFlowActive,
      isDiscoverSectionActive,
      visibleRecentPages,
      shouldRecordNavigation,
    ],
  );

  return (
    <DiscoverRecentContext.Provider value={value}>
      <DiscoverFlowLocationSync
        recentPages={recentPages}
        setDiscoverFlowActive={setDiscoverFlowActive}
        addRecentPage={addRecentPage}
      />
      {children}
    </DiscoverRecentContext.Provider>
  );
}

export function useDiscoverRecent() {
  const context = useContext(DiscoverRecentContext);
  if (!context) {
    throw new Error("useDiscoverRecent must be used within DiscoverRecentProvider");
  }
  return context;
}
