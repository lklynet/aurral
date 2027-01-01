import { queryClient, queryKeys } from "../queryClient.ts";
import type {
  LibraryAlbum as BackendLibraryAlbum,
  LibraryArtist as BackendLibraryArtist,
  LibraryGenre,
  LibraryTrack as BackendLibraryTrack,
  LibraryTrackFile as BackendLibraryTrackFile,
} from "../../../backend/services/libraryQueryService.ts";

interface LibraryArtworkFields {
  userFavorite?: boolean;
  coverUrl?: string | null;
  defaultCoverUrl?: string | null;
  customArtworkUrl?: string | null;
  artworkUrl?: string | null;
}

export type LibraryArtist = BackendLibraryArtist & LibraryArtworkFields;
export type LibraryAlbum = BackendLibraryAlbum & LibraryArtworkFields;
type PlaylistSongFileFields =
  | "id"
  | "albumId"
  | "source"
  | "size"
  | "mtimeMs"
  | "quality"
  | "createdAt";
type LibraryTrackFile = Omit<BackendLibraryTrackFile, "path" | PlaylistSongFileFields> &
  Partial<Pick<BackendLibraryTrackFile, PlaylistSongFileFields>> & { previewUrl?: string };
type PlaylistSongFields =
  | "id"
  | "mbid"
  | "createdAt"
  | "metadata"
  | "monitored"
  | "sources"
  | "available";
export type LibraryTrack = Omit<BackendLibraryTrack, "files" | PlaylistSongFields> &
  Partial<Omit<Pick<BackendLibraryTrack, PlaylistSongFields>, "id">> &
  LibraryArtworkFields & { id: number | string; files: LibraryTrackFile[] };

export interface LibraryData {
  artists: LibraryArtist[];
  albums: LibraryAlbum[];
  tracks: LibraryTrack[];
  genres: LibraryGenre[];
}

const text = (value: unknown) => String(value || "").trim();

export const favoriteId = (
  kind: string,
  entity: { id?: unknown; identityKey?: unknown } | null | undefined,
) => {
  const id = text(entity?.id);
  if (kind === "song" && /^(flow|shared)-song:/.test(id)) return id;
  // Keep `:` readable, as the backend's `idFor` does, so ids from the
  // favorites endpoint match.
  return kind + ":" + encodeURIComponent(text(entity?.identityKey)).replaceAll("%3A", ":");
};

export function canRemoveLibraryTrack(track: LibraryTrack) {
  const hasReadOnlyCopy = track.files.some((file) => file.available && file.source === "readonly");
  return track.files.some(
    (file) => file.source === "aurral" && (file.available || !hasReadOnlyCopy),
  );
}

export const firstAvailableFile = (
  track: LibraryTrack | null | undefined,
  albumId: string | number | null = null,
) => {
  const files = (track?.files || []).filter((file) => file.available);
  const pick = (list: LibraryTrackFile[]) =>
    list.find((file) => file.source !== "friend") || list[0] || null;
  return (
    pick(files.filter((file) => file.albumId === albumId)) ||
    pick(files.filter((file) => file.albumId == null)) ||
    (albumId == null ? pick(files) : null) ||
    null
  );
};

export const EMPTY_LIBRARY: LibraryData = { artists: [], albums: [], tracks: [], genres: [] };

const appendMissing = <Entity extends { id: string | number }>(
  target: Entity[],
  seen: Set<string>,
  incoming: Entity[] | undefined,
) => {
  if (!Array.isArray(incoming)) return;
  for (const entity of incoming) {
    const id = String(entity.id);
    if (seen.has(id)) continue;
    seen.add(id);
    target.push(entity);
  }
};

export const normalizeLibraryPages = (pages: Partial<LibraryData>[]) => {
  const result: LibraryData = { artists: [], albums: [], tracks: [], genres: [] };
  const seenArtists = new Set<string>();
  const seenAlbums = new Set<string>();
  const seenTracks = new Set<string>();
  for (const page of pages) {
    appendMissing(result.artists, seenArtists, page.artists);
    appendMissing(result.albums, seenAlbums, page.albums);
    appendMissing(result.tracks, seenTracks, page.tracks);
    if (Array.isArray(page.genres) && page.genres.length > result.genres.length) {
      result.genres = page.genres;
    }
  }
  return result;
};

export const mergeAlbumTrackPageIntoLibrary = (
  current: LibraryData,
  page: Partial<LibraryData> | null | undefined,
  albumId: string | number,
  tracks: LibraryTrack[],
) => {
  const merge = <Entity extends { id: string | number }>(
    existing: Entity[],
    incoming: Entity[] | undefined,
  ) => {
    const seen = new Set(existing.map((entity) => String(entity.id)));
    const added = (incoming || []).filter((entity) => {
      const id = String(entity.id);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    return added.length ? [...existing, ...added] : existing;
  };
  const artists = merge(current.artists, page?.artists);
  const mergedAlbums = merge(current.albums, page?.albums);
  const availableTrackCount = tracks.filter((track) => firstAvailableFile(track)).length;
  let albumsChanged = mergedAlbums !== current.albums;
  const albums = mergedAlbums.map((entity) => {
    if (String(entity.id) !== String(albumId)) return entity;
    if (entity.trackCount === tracks.length && entity.availableTrackCount === availableTrackCount) {
      return entity;
    }
    albumsChanged = true;
    return {
      ...entity,
      trackCount: tracks.length,
      availableTrackCount,
    };
  });
  const nextTracks = merge(current.tracks, tracks);
  if (artists === current.artists && !albumsChanged && nextTracks === current.tracks) {
    return current;
  }
  return {
    ...current,
    artists,
    albums,
    tracks: nextTracks,
  };
};

export function canRemoveLibraryAlbum(album: LibraryAlbum) {
  return album.managed && (!album.sources.includes("readonly") || album.sources.includes("aurral"));
}

export const getCachedAlbumTracks = (
  album: LibraryAlbum | null | undefined,
  tracksById: Map<string, LibraryTrack>,
) => {
  const queryKey = queryKeys.libraryAlbumTracks(String(album?.id), album?.releaseGroupMbid);
  const cached = queryClient.getQueryState(queryKey)?.isInvalidated
    ? null
    : queryClient.getQueryData<{ tracks: LibraryTrack[] }>(queryKey)?.tracks;
  return (
    cached ||
    album?.trackIds
      .map((id) => tracksById.get(String(id)))
      .filter((track): track is LibraryTrack => Boolean(track)) ||
    []
  );
};

export const yearOf = (value: string | null | undefined) =>
  /^(\d{4})/.exec(String(value || "").trim())?.[1] || "";

const datedRelease = (album: LibraryAlbum) =>
  yearOf(album.releaseDate) ? String(album.releaseDate).trim() : "";

export const newestReleaseFirst = (left: LibraryAlbum, right: LibraryAlbum) =>
  datedRelease(right).localeCompare(datedRelease(left));

const RELEASE_TYPES: Partial<Record<string, string>> = {
  single: "Single",
  ep: "EP",
  broadcast: "Broadcast",
};

export const nativeTitleOf = (
  entity: { metadata?: { nativeTitle?: unknown } | null } | null | undefined,
) => {
  const title = entity?.metadata?.nativeTitle;
  return typeof title === "string" ? title : undefined;
};

const readTagReleaseType = (tags: unknown) => {
  if (!tags || typeof tags !== "object") return null;
  if ("releaseType" in tags) return tags.releaseType;
  if ("releasetype" in tags) return tags.releasetype;
  return null;
};

export const releaseTypeOf = (album: LibraryAlbum | null | undefined) => {
  const metadata = album?.metadata || {};
  const tagType = readTagReleaseType(metadata.tags);
  const type = metadata.albumType || metadata.releaseType || [tagType].flat()[0];
  const key = String(type || "")
    .trim()
    .toLowerCase();
  return (Object.hasOwn(RELEASE_TYPES, key) && RELEASE_TYPES[key]) || null;
};

export const albumCardMeta = (
  album: LibraryAlbum | null | undefined,
  { available, total }: { available: number; total?: number | null },
  { type = true }: { type?: boolean } = {},
) => {
  const partial = Boolean(total && available < total);
  const unit = total === 1 ? "track" : "tracks";
  return {
    details: [type && releaseTypeOf(album), yearOf(album?.releaseDate)].filter(Boolean).join(" · "),
    count: partial ? `${available}/${total} ${unit}` : `${total || 0} ${unit}`,
    partial,
  };
};
