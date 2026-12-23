import { albumPath } from "../../../lib/albumPath.ts";
import { UUID_REGEX } from "../../../lib/uuid.ts";
import { browsePlaylistPath } from "../navigation/playlistPaths.ts";
import type { ReleaseGroupTrack } from "./api/endpoints/artists.ts";
import type { ShareManifest } from "../../../lib/shareManifest.ts";
import { getClipboard } from "./browserCapabilities.ts";

const PENDING_SHARE_KEY = "aurral:pending-share-import";

export function rememberShareImport() {
  try {
    sessionStorage.removeItem(PENDING_SHARE_KEY);
    const params = new URLSearchParams(window.location.search);
    const url = params.get("url");
    if (window.location.pathname.endsWith("/share/import") && url) {
      const next = new URLSearchParams({ url });
      const action = params.get("action");
      if (action === "open" || action === "details" || action === "files" || action === "import")
        next.set("action", action);
      sessionStorage.setItem(PENDING_SHARE_KEY, `/share/import?${next}`);
    }
  } catch {}
}

export function consumeShareImport() {
  try {
    const url = sessionStorage.getItem(PENDING_SHARE_KEY);
    sessionStorage.removeItem(PENDING_SHARE_KEY);
    if (!url) return null;
    return url.startsWith("/share/import?") ? url : `/share/import?url=${encodeURIComponent(url)}`;
  } catch {
    return null;
  }
}

export type ShareKind = ShareManifest["kind"];
export type ShareItem = { kind: ShareKind } & Record<string, unknown>;

function isMbid(id: unknown): id is string {
  return typeof id === "string" && UUID_REGEX.test(id);
}

export function catalogPath(item: ShareItem) {
  const { kind, albumMbid, artistMbid, trackMbid, provider, playlistId } = item;
  if (kind === "playlist") {
    if (typeof playlistId !== "string" || (provider !== "discovery" && provider !== "community"))
      return null;
    return browsePlaylistPath(provider, playlistId);
  }
  if (kind === "artist" && isMbid(artistMbid)) return "/artist/" + artistMbid;
  if (isMbid(albumMbid)) {
    return albumPath(albumMbid, {
      track: kind === "track" && typeof trackMbid === "string" ? trackMbid : null,
    });
  }
  if (kind === "track" && item.title)
    return (
      "/search?" +
      new URLSearchParams({ q: [item.artistName, item.title].filter(Boolean).join(" ") })
    );
  return null;
}

export function albumShareItem(
  album: Pick<ShareManifest, "title" | "artistName" | "artistMbid" | "albumMbid">,
  tracks: ReleaseGroupTrack[],
) {
  return {
    ...album,
    kind: "album" as const,
    tracks: tracks.map((track) => ({
      title: track.title || track.trackName,
      artistName: album.artistName,
      albumTitle: album.title,
      artistMbid: album.artistMbid,
      albumMbid: album.albumMbid,
      trackMbid: track.mbid,
      releaseMbid: track.releaseMbid,
      durationMs: track.length,
      trackNumber: track.trackNumber,
      discNumber: track.discNumber,
    })),
  };
}

const copyWithSelection = (text: string) => {
  if (typeof document === "undefined" || typeof document.execCommand !== "function") return false;
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.position = "fixed";
  field.style.opacity = "0";
  document.body.appendChild(field);
  field.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
  }
};

export async function shareLink(url: string, title: string) {
  const nav = typeof navigator === "undefined" ? null : navigator;
  if (typeof nav?.share === "function") {
    try {
      await nav.share({ title, url });
      return "shared";
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return "cancelled";
    }
  }
  if (await copyText(url)) return "copied";
  throw new Error("Could not copy the share link");
}

export async function copyText(text: string) {
  const clipboard = getClipboard();
  if (clipboard && typeof clipboard.writeText === "function") {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {}
  }
  return copyWithSelection(text);
}
