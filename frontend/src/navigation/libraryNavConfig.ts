export const DEFAULT_LIBRARY_VIEW = "home";

export const LIBRARY_VIEWS = [
  { id: "albums", label: "Albums", path: "/library/albums" },
  { id: "tracks", label: "Tracks", path: "/library/tracks" },
  { id: "album-artists", label: "Album artists", path: "/library/album-artists" },
  { id: "artists", label: "Artists", path: "/library/artists" },
  { id: "genres", label: "Genres", path: "/library/genres" },
] as const;

export type LibraryViewId = (typeof LIBRARY_VIEWS)[number]["id"] | typeof DEFAULT_LIBRARY_VIEW;
