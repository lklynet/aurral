import { isPlaylistsPath } from "./playlistPaths.ts";

export type SectionId = "favorites" | "discover" | "library" | "shows";

function isDiscoverPath(pathname: string) {
  return (
    pathname === "/" ||
    pathname === "/discover/bridge" ||
    pathname.startsWith("/discover/explore") ||
    /^\/discover\/playlists(\/[^/]+)?$/.test(pathname) ||
    pathname === "/discover/releases" ||
    pathname.startsWith("/discover/trending")
  );
}

function sectionOf(pathname: string): SectionId | "none" | "parent" {
  if (isDiscoverPath(pathname)) return "discover";
  if (pathname === "/favorites") return "favorites";
  if (isPlaylistsPath(pathname)) return "none";
  if (/^\/library(\/[^/]+)?$/.test(pathname)) return "library";
  if (pathname.startsWith("/shows")) return "shows";
  if (pathname.startsWith("/flows") || pathname.startsWith("/activity")) return "none";
  return "parent";
}

export function createSectionParents() {
  const parents = new Map<string, SectionId>();
  let last: SectionId = "discover";

  return (entryKey: string, pathname: string) => {
    const section = sectionOf(pathname);
    if (section === "none") {
      last = "discover";
      return null;
    }
    if (section !== "parent") {
      last = section;
      return { id: section, inherited: false };
    }
    const id = parents.get(entryKey) ?? last;
    parents.set(entryKey, id);
    last = id;
    return { id, inherited: true };
  };
}

export const resolveSection = createSectionParents();
