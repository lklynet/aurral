import { getPlaylistResultDetail, getReleaseTypeLabel } from "./searchNavigation";
import type {
  LabelSearchResult,
  searchLibrary,
  UnifiedSearchItem,
} from "../../../backend/services/unifiedSearchService.ts";

type LibrarySearchResults = ReturnType<typeof searchLibrary>;
type LibrarySearchItem =
  | LibrarySearchResults["artists"][number]
  | LibrarySearchResults["albums"][number]
  | LibrarySearchResults["tracks"][number]
  | LibrarySearchResults["playlists"][number];

type WithMutableAlbumStatus<Item> = Item extends { type: "album" }
  ? Omit<Item, "status"> & { status?: string }
  : Item;

export type SearchSuggestion = WithMutableAlbumStatus<
  UnifiedSearchItem | LibrarySearchItem | LabelSearchResult
>;
export type SearchSuggestionTrack = Extract<SearchSuggestion, { type: "track" }>;

export const AUTOCOMPLETE_DEBOUNCE_MS = 250;
export const LIBRARY_AUTOCOMPLETE_DEBOUNCE_MS = 80;
export const SUGGEST_LIMIT = 5;
export const TAG_SUGGESTIONS_LIMIT = 8;
export const ALBUM_PENDING_STATUSES = new Set<string | undefined>([
  "searching",
  "downloading",
  "processing",
]);

export function isEditableTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tagName = target.tagName.toLowerCase();
  return ["input", "textarea", "select"].includes(tagName);
}

export function getSuggestionTitle(item: SearchSuggestion | null | undefined) {
  if (!item) return "";
  if (item.type === "artist" || item.type === "playlist" || item.type === "label") {
    return item.name || "";
  }
  return item.title || "";
}

export function getSuggestionMeta(item: SearchSuggestion | null | undefined) {
  if (!item) return null;
  if (item.type === "artist") return "Artist";
  if (item.type === "label") {
    const detail = [item.country, item.disambiguation].filter(Boolean).join(" · ");
    return detail ? `Label · ${detail}` : "Label";
  }
  if (item.type === "album") {
    const label = getReleaseTypeLabel(item);
    return item.artistName ? `${label} · ${item.artistName}` : label;
  }
  if (item.type === "track") {
    return item.artistName ? `Song · ${item.artistName}` : "Song";
  }
  if (item.sourceFlowId) return "Flow";
  const detail = getPlaylistResultDetail(item);
  return detail ? `Playlist · ${detail}` : "Playlist";
}

export function getTrackSavingKey(track: SearchSuggestionTrack | null | undefined) {
  return String(
    track?.id || track?.trackMbid || `${track?.artistName || ""}:${track?.title || ""}`,
  );
}

import { isAlbumCompleteInLibrary } from "./albumAddAction";

export function isSuggestionInLibrary(item: SearchSuggestion | null | undefined) {
  if (!item) return false;
  if (item.type === "album") {
    return isAlbumCompleteInLibrary({ status: item.status });
  }
  if (item.type === "playlist" || item.type === "label") return false;
  return item.inLibrary;
}

const normalizeOptionalDuration = (value: unknown) =>
  value != null && Number.isFinite(Number(value)) ? Number(value) : null;

export function buildTrackPlaylistPayload(track: SearchSuggestionTrack | null | undefined) {
  if (!track || !track.artistName || !track.title) return null;
  return {
    artistName: track.artistName,
    trackName: track.title,
    albumName: track.albumTitle || "",
    artistMbid: track.artistMbid || "",
    albumMbid: track.albumMbid || "",
    trackMbid: track.trackMbid || "",
    releaseYear: track.releaseYear || null,
    durationMs: normalizeOptionalDuration(track.durationMs),
    reason: null,
    artistAliases: [],
  };
}
