import type { SortDirection } from "./playlistOrder.ts";
import { serverScoped } from "./server.ts";

const STATUS_SORT_ORDER: Partial<Record<string, number>> = {
  pending: 0,
  downloading: 1,
  done: 2,
  failed: 3,
  draft: 4,
};

interface SortableTrack {
  id: string;
  trackName?: string | null;
  artistName?: string | null;
  albumName?: string | null;
  releaseYear?: string | null;
  addedAt?: number | null;
  status?: string | null;
}

const compareText = (left: string | null | undefined, right: string | null | undefined) =>
  String(left || "").localeCompare(String(right || ""), undefined, {
    sensitivity: "base",
  });

const statusRank = (status: string | null | undefined) =>
  STATUS_SORT_ORDER[String(status || "").toLowerCase()] ?? 99;

const COMPARATORS: Partial<Record<string, (left: SortableTrack, right: SortableTrack) => number>> =
  {
    song: (left, right) => compareText(left.trackName, right.trackName),
    artist: (left, right) => compareText(left.artistName, right.artistName),
    album: (left, right) =>
      compareText(left.albumName || "Unknown Album", right.albumName || "Unknown Album"),
    year: (left, right) => compareText(left.releaseYear, right.releaseYear),
    added: (left, right) => (left.addedAt ?? 0) - (right.addedAt ?? 0),
    status: (left, right) => statusRank(left.status) - statusRank(right.status),
  };

type TrackSort = { key: string; direction: SortDirection };
const playlistOrder: TrackSort = { key: "index", direction: "asc" };

export const playlistTrackSortKey = (userId: number | undefined, playlistId: string) =>
  serverScoped(`playlist-track-sort:${userId ?? "anonymous"}:${playlistId}`);

export function readPlaylistTrackSort(storageKey?: string): TrackSort {
  if (!storageKey) return playlistOrder;
  try {
    const [key, direction, extra] = sessionStorage.getItem(storageKey)?.split(":") ?? [];
    if (!key || (key !== "index" && !Object.hasOwn(COMPARATORS, key))) return playlistOrder;
    if (extra === undefined && (direction === "asc" || direction === "desc")) {
      return { key, direction };
    }
  } catch {}
  return playlistOrder;
}

export function rememberPlaylistTrackSort(storageKey: string | undefined, sort: TrackSort) {
  if (!storageKey) return;
  try {
    if (sort.key === "index" && sort.direction === "asc") sessionStorage.removeItem(storageKey);
    else sessionStorage.setItem(storageKey, `${sort.key}:${sort.direction}`);
  } catch {}
}

export function sortPlaylistTracks<T extends SortableTrack>(
  tracks: T[],
  sortKey: string,
  sortDirection: string,
): T[] {
  const originalIndexById = new Map<string, number>(
    tracks.map((track, index): [string, number] => [track.id, index]),
  );
  const direction = sortDirection === "desc" ? -1 : 1;

  const originalIndexDiff = (left: T, right: T) =>
    (originalIndexById.get(left.id) ?? 0) - (originalIndexById.get(right.id) ?? 0);

  const compare = COMPARATORS[sortKey];
  return [...tracks].sort((left, right) => {
    const diff = compare?.(left, right) || originalIndexDiff(left, right);
    return diff * direction;
  });
}

export const matchesPlaylistTrackQuery = (track: SortableTrack, normalizedQuery: string) =>
  [track.trackName, track.artistName, track.albumName].some((value) =>
    String(value || "")
      .toLocaleLowerCase()
      .includes(normalizedQuery),
  );
