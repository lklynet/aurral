import type { BrowseProvider } from "./browsePlaylists.ts";

export function catalogIdentity(
  item:
    | { kind: "artist" | "album" | "song"; id: string }
    | { kind: "playlist"; provider: BrowseProvider; id: string },
) {
  switch (item.kind) {
    case "artist":
      return "mbid:" + item.id.toLowerCase();
    case "album":
      return "release-group:" + item.id.toLowerCase();
    case "song":
      return "recording:" + item.id.toLowerCase();
    case "playlist":
      return item.provider + ":" + item.id;
  }
}
