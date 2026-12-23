import { GUEST } from "../utils/server.ts";
import { FAVORITE_FILTERS, favoriteFilter } from "../../../lib/favoriteFilter.ts";
import { useMemo } from "react";
import { useLocation } from "react-router";
import { LIBRARY_VIEWS } from "./libraryNavConfig";
import { DEFAULT_SHOWS_FILTER, SHOWS_FILTERS } from "./showsNavConfig";
import { resolveSection } from "./sectionParent.ts";

function firstSegment(pathname: string, prefix: string) {
  return pathname.slice(prefix.length).replace(/^\//, "").split("/")[0];
}

function buildDiscoverNav(root: boolean, here: string) {
  const personal =
    here === "/" ||
    here === "/discover/bridge" ||
    here === "/discover/playlists/for-you" ||
    here === "/discover/playlists/made-for-you";
  const items = [
    { id: "home", label: "For you", path: "/", active: personal },
    {
      id: "explore",
      label: "Explore",
      path: "/discover/explore",
      active:
        !personal &&
        (here.startsWith("/discover/explore") || here.startsWith("/discover/playlists")),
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
  return {
    id: "discover" as const,
    root,
    title: "Discover",
    label: "Discover views",
    items,
  };
}

function buildLibraryNav(root: boolean, segment: string | undefined) {
  const items = [
    { id: "home", label: "Overview", path: "/library", active: segment === "" },
    ...LIBRARY_VIEWS.map((view) => ({
      id: view.id,
      label: view.label,
      path: view.path,
      active: segment === view.id,
    })),
  ];
  return { id: "library" as const, root, title: "Library", label: "Library views", items };
}

export function useSectionNav() {
  const { key, pathname, search } = useLocation();

  return useMemo(() => {
    const section = resolveSection(key, pathname);
    if (!section) return null;
    const { id, inherited } = section;
    const root = !inherited;
    const here = inherited ? "" : pathname;
    if (id === "discover") return buildDiscoverNav(root, here);
    if (id === "favorites") {
      const params = new URLSearchParams(search);
      const selected = favoriteFilter(params);
      const items = FAVORITE_FILTERS.filter((f) => !GUEST || f !== "tracks").map((filter) => {
        const next = new URLSearchParams();
        if (filter !== "all") next.set("type", filter);
        if (params.get("view") === "grid") next.set("view", "grid");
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
      return buildLibraryNav(root, segment);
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
  }, [key, pathname, search]);
}
