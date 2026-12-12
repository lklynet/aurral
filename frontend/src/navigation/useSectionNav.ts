import { FAVORITE_FILTERS, favoriteFilter } from "../../../lib/favoriteFilter.ts";
import { useMemo } from "react";
import { useLocation } from "react-router";
import { useAuth } from "../contexts/AuthContext";
import { ACTIVITY_VIEWS, buildActivityPath, WANTED_VIEWS } from "./activityNavConfig";
import { LIBRARY_VIEWS } from "./libraryNavConfig";
import { DEFAULT_SHOWS_FILTER, SHOWS_FILTERS } from "./showsNavConfig";
import { resolveSection } from "./sectionParent.ts";

function firstSegment(pathname: string, prefix: string) {
  return pathname.slice(prefix.length).replace(/^\//, "").split("/")[0];
}

function buildDiscoverNav(root: boolean, here: string, newsConfigured: boolean) {
  const items = [
    { id: "home", label: "Discover", path: "/", active: here === "/" },
    {
      id: "playlists",
      label: "Playlists",
      path: "/discover/playlists",
      active: here.startsWith("/discover/playlists"),
    },
    {
      id: "releases",
      label: "New releases",
      path: "/discover/releases",
      active: here === "/discover/releases",
    },
    {
      id: "trending",
      label: "Trending",
      path: "/discover/trending",
      active: here.startsWith("/discover/trending"),
    },
  ];
  if (newsConfigured) {
    items.push({
      id: "news",
      label: "News",
      path: "/discover/news",
      active: here === "/discover/news",
    });
  }
  return {
    id: "discover" as const,
    root,
    title: "Discover",
    label: "Discover views",
    items: here === "/" ? items.slice(1) : items,
  };
}

function buildLibraryNav(
  root: boolean,
  segment: string | undefined,
  allowed: (permission: string | undefined) => boolean,
) {
  const items = [
    { id: "home", label: "Overview", path: "/library", active: segment === "" },
    ...LIBRARY_VIEWS.filter((view) => allowed(view.permission)).map((view) => ({
      id: view.id,
      label: view.label,
      path: view.path,
      active: segment === view.id,
    })),
  ];
  return { id: "library" as const, root, title: "Library", label: "Library views", items };
}

function buildActivityNav(
  root: boolean,
  segment: string | undefined,
  search: string,
  allowed: (permission: string | undefined) => boolean,
) {
  const wantedTab = new URLSearchParams(search).get("tab") === "cutoff" ? "cutoff" : "missing";
  const items = ACTIVITY_VIEWS.filter((view) => view.id !== "missing").map((view) => ({
    id: view.id,
    label: view.label,
    path: buildActivityPath(view.id),
    active: segment === view.id,
  }));
  if (allowed("accessPlaylists")) {
    items.push(
      ...WANTED_VIEWS.map((view) => ({
        id: `wanted-${view.id}`,
        label: view.label,
        path: view.path,
        active: segment === "missing" && wantedTab === view.id,
      })),
    );
  }
  return { id: "activity" as const, root, title: "Activity", label: "Activity views", items };
}

export function useSectionNav() {
  const { key, pathname, search } = useLocation();
  const { user, bootstrap } = useAuth();

  return useMemo(() => {
    const section = resolveSection(key, pathname);
    if (!section) return null;
    const { id, inherited } = section;
    const root = !inherited;
    const here = inherited ? "" : pathname;
    const allowed = (permission: string | undefined) =>
      !permission || user?.role === "admin" || !!user?.permissions[permission];

    if (id === "discover") return buildDiscoverNav(root, here, Boolean(bootstrap?.newsConfigured));
    if (id === "favorites") {
      const params = new URLSearchParams(search);
      const selected = favoriteFilter(params);
      const items = FAVORITE_FILTERS.map((filter) => {
        const next = new URLSearchParams();
        if (filter !== "all") next.set("type", filter);
        if (params.get("dir") === "desc") next.set("dir", "desc");
        return {
          id: filter,
          label: filter.charAt(0).toUpperCase() + filter.slice(1),
          path: "/favorites" + (next.size ? "?" + next : ""),
          active: root && selected === filter,
        };
      });
      return { id, root, title: "Favorites", label: "Favorites views", items };
    }
    if (id === "library") {
      const segment = inherited ? undefined : firstSegment(pathname, "/library");
      return buildLibraryNav(root, segment, allowed);
    }
    if (id === "activity") {
      const segment = inherited ? undefined : firstSegment(pathname, "/activity");
      return buildActivityNav(root, segment, search, allowed);
    }

    const segment = inherited
      ? undefined
      : firstSegment(pathname, "/shows") || DEFAULT_SHOWS_FILTER;
    const items = SHOWS_FILTERS.map((filter) => ({
      id: filter.id,
      label: filter.label,
      path: `/shows/${filter.id}`,
      active: segment === filter.id,
    }));
    return { id, root, title: "Shows", label: "Show filters", items };
  }, [bootstrap?.newsConfigured, key, pathname, search, user]);
}
