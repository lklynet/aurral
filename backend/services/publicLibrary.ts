import { isRecord } from "../../lib/isRecord.ts";
import { buildCustomArtworkUrl, getLibraryCustomArtworkMaps } from "./customArtworkService.ts";
import { buildLibraryArtworkUrl, getLibraryArtworkVersionsBatch } from "./libraryArtwork.ts";
import { normalizeRawGenres } from "./genrePolicy.ts";
import {
  resolveEffectiveAlbumGenresFromIndexed,
  resolveEffectiveTrackGenresFromIndexed,
} from "./libraryQuery/effectiveGenres.ts";
import type {
  getLibrary,
  getLibraryHome,
  getLibraryPage,
  LibraryArtist,
} from "./libraryQueryService.ts";

const isFilesystemPathKey = (key: string) => key.toLowerCase().endsWith("path");

type FilesystemPathless<T> = T extends readonly (infer U)[]
  ? FilesystemPathless<U>[]
  : T extends object
    ? {
        [
          K in keyof T as K extends string ? (Lowercase<K> extends `${string}path` ? never : K) : K
        ]: FilesystemPathless<T[K]>;
      }
    : T;

export function stripFilesystemPaths<T>(value: T): FilesystemPathless<T>;
export function stripFilesystemPaths(value: unknown): unknown {
  if (Array.isArray(value))
    return value.map((item: unknown): unknown => stripFilesystemPaths(item));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !isFilesystemPathKey(key))
      .map(([key, entry]) => [key, stripFilesystemPaths(entry)]),
  );
}

const publicEntity = <T extends { identityKey: string }>(
  kind: string,
  entity: T,
  favoriteKeys: Set<string> | null,
): T & { userFavorite?: boolean } =>
  favoriteKeys
    ? { ...entity, userFavorite: favoriteKeys.has(`${kind}:${entity.identityKey}`) }
    : { ...entity };

function stripNestedArray(items: unknown[]): unknown[] {
  let next: unknown[] | null = null;
  for (let i = 0; i < items.length; i += 1) {
    const cleaned = stripNestedPaths(items[i]);
    if (cleaned !== items[i]) {
      next ??= [...items];
      next[i] = cleaned;
    }
  }
  return next ?? items;
}

function stripNestedPaths(value: unknown): unknown {
  if (Array.isArray(value)) return stripNestedArray(value);
  if (!isRecord(value)) return value;
  let next: Record<string, unknown> | null = null;
  for (const key of Object.keys(value)) {
    if (isFilesystemPathKey(key)) {
      next ??= { ...value };
      delete next[key];
      continue;
    }
    const entry = value[key];
    if (entry && typeof entry === "object") {
      const cleaned = stripNestedPaths(entry);
      if (cleaned !== entry) {
        next ??= { ...value };
        next[key] = cleaned;
      }
    }
  }
  return next ?? value;
}

const withoutPathKeys = (metadata: Record<string, unknown>) => {
  const cleaned = stripNestedPaths(metadata);
  return isRecord(cleaned) ? cleaned : metadata;
};

const withoutLidarrFields = (metadata: Record<string, unknown>) => {
  const {
    foreignArtistId: _foreignArtistId,
    foreignAlbumId: _foreignAlbumId,
    foreignTrackId: _foreignTrackId,
    monitorNewItems: _monitorNewItems,
    path: _path,
    ...rest
  } = metadata;
  return withoutPathKeys(rest);
};

const publicTrackFiles = (files: LibraryCollections["tracks"][number]["files"]) =>
  files.map(({ path: _path, ...rest }) => rest);

const stripRawGenreFields = (container: unknown) => {
  if (!isRecord(container)) return undefined;
  const { genre: _genre, genres: _genres, ...rest } = container;
  return Object.keys(rest).length ? rest : undefined;
};

const readReleaseTypeTag = (tags: Record<string, unknown>) => {
  if ("releaseType" in tags) return tags.releaseType;
  if ("releasetype" in tags) return tags.releasetype;
  return undefined;
};

const readFallbackTagGenres = (tags: Record<string, unknown>, resolvedGenres: string[]) => {
  if (resolvedGenres.length) return [];
  const raw = "genres" in tags ? tags.genres : tags.genre;
  return raw !== undefined ? normalizeRawGenres(raw) : [];
};

const summaryMetadata = <M extends Record<string, unknown>>(
  metadata: M | null,
  resolvedGenres: string[] = [],
) => {
  if (!metadata && !resolvedGenres.length) return null;
  const {
    trackList: _trackList,
    tags,
    common,
    genres: _genres,
    genre: _genre,
    ...rest
  } = metadata ? withoutLidarrFields(metadata) : {};
  const cleanedCommon = stripRawGenreFields(common);
  const next: Record<string, unknown> = {
    ...rest,
    ...(cleanedCommon && { common: cleanedCommon }),
    ...(resolvedGenres.length && { genres: resolvedGenres }),
  };
  if (!isRecord(tags)) return next;
  const releaseType = readReleaseTypeTag(tags);
  const cleanedTagGenres = readFallbackTagGenres(tags, resolvedGenres);
  const nextTags = {
    ...(cleanedTagGenres.length && { genre: cleanedTagGenres }),
    ...(releaseType !== undefined && { releasetype: releaseType }),
  };
  return Object.keys(nextTags).length ? { ...next, tags: nextTags } : next;
};

const trackMetadataWithGenres = (
  metadata: Record<string, unknown> | null,
  resolvedGenres: string[],
) => {
  if (!metadata && !resolvedGenres.length) return null;
  const cleaned = metadata ? withoutLidarrFields(metadata) : {};
  const { genres: _genres, genre: _genre, tags, common, ...rest } = cleaned;
  const cleanedCommon = stripRawGenreFields(common);
  const cleanedTags = stripRawGenreFields(tags);
  const next: Record<string, unknown> = {
    ...rest,
    ...(cleanedCommon && { common: cleanedCommon }),
    ...(resolvedGenres.length && { genres: resolvedGenres }),
    ...(cleanedTags && { tags: cleanedTags }),
  };
  return next;
};

const publicAlbum = (
  album: LibraryCollections["albums"][number],
  favoriteKeys: Set<string> | null,
  customArtwork: number | undefined,
  artworkVersion: string | undefined,
  resolvedGenres: string[],
) => {
  const { indexedGenres: _indexedGenres, ...cleanAlbum } = album;
  const defaultCoverUrl = buildLibraryArtworkUrl("album", album.id, artworkVersion);
  const customArtworkUrl = customArtwork
    ? buildCustomArtworkUrl("album", album.id, customArtwork)
    : null;
  return {
    ...cleanAlbum,
    metadata: summaryMetadata(album.metadata, resolvedGenres),
    coverUrl: customArtworkUrl ?? defaultCoverUrl,
    ...(customArtworkUrl && { defaultCoverUrl, customArtworkUrl }),
    ...(favoriteKeys && { userFavorite: favoriteKeys.has(`album:${album.identityKey}`) }),
  };
};

export function buildPublicLibrary(
  library: LibraryCollections,
  favoriteKeys: Set<string> | null = null,
) {
  const { albums: albumArtwork, tracks: trackArtwork } = getLibraryCustomArtworkMaps(
    library.albums.map((album) => album.id),
    library.tracks.map((track) => track.id),
  );
  const { artists: artistVersions, albums: albumVersions } = getLibraryArtworkVersionsBatch(
    library.artists.map((artist) => artist.id),
    library.albums.map((album) => album.id),
  );
  const artistsById = new Map(library.artists.map((artist) => [artist.id, artist]));
  const albumsById = new Map(library.albums.map((album) => [album.id, album]));
  const tracksById = new Map(library.tracks.map((track) => [track.id, track]));
  return {
    artists: library.artists.map((artist) => {
      const { indexedGenres, ...cleanArtist } = artist;
      const resolvedGenres = indexedGenres?.catalog.length
        ? indexedGenres.catalog
        : (indexedGenres?.file ?? []);
      return {
        ...publicEntity("artist", cleanArtist, favoriteKeys),
        metadata: summaryMetadata(artist.metadata, resolvedGenres),
        coverUrl: buildLibraryArtworkUrl(
          "artist",
          artist.id,
          artistVersions.get(String(artist.id)),
        ),
      };
    }),
    albums: library.albums.map((album) => {
      const artist = artistsById.get(album.artistId);
      const trackGenres = album.trackIds.map((id) => tracksById.get(id)?.indexedGenres);
      const resolvedGenres = resolveEffectiveAlbumGenresFromIndexed(
        album.indexedGenres,
        artist?.indexedGenres,
        trackGenres,
      );
      return publicAlbum(
        album,
        favoriteKeys,
        albumArtwork.get(String(album.id)),
        albumVersions.get(String(album.id)),
        resolvedGenres,
      );
    }),
    tracks: library.tracks.map((track) => {
      const { indexedGenres, ...cleanTrack } = track;
      const albumId = track.albums[0]?.albumId ?? null;
      const album = albumId ? albumsById.get(albumId) : undefined;
      const artist = album ? artistsById.get(album.artistId) : undefined;
      const resolvedGenres = resolveEffectiveTrackGenresFromIndexed(
        album?.indexedGenres,
        artist?.indexedGenres,
        indexedGenres,
      );
      const item = {
        ...publicEntity("song", cleanTrack, favoriteKeys),
        files: publicTrackFiles(track.files),
        metadata: trackMetadataWithGenres(track.metadata, resolvedGenres),
      };
      const customArtwork = trackArtwork.get(String(track.id));
      return customArtwork
        ? {
            ...item,
            artworkUrl: buildCustomArtworkUrl("track", track.id, customArtwork),
            customArtworkUrl: buildCustomArtworkUrl("track", track.id, customArtwork),
          }
        : item;
    }),
  };
}

export function toPublicLibrary(
  library: LibraryCollections,
  favoriteKeys: Set<string> | null = null,
) {
  return buildPublicLibrary(library, favoriteKeys);
}

export function toPublicLibraryPage(page: LibraryPage, favoriteKeys: Set<string> | null = null) {
  const collections = toPublicLibrary(page, favoriteKeys);
  const base = {
    page: page.page,
    pageSize: page.pageSize,
    total: page.total,
    hasMore: page.hasMore,
    genres: page.genres,
  };
  switch (page.kind) {
    case "artists":
      return { ...base, kind: page.kind, ...collections, items: collections.artists };
    case "albums":
      return { ...base, kind: page.kind, ...collections, items: collections.albums };
    case "tracks":
      return { ...base, kind: page.kind, ...collections, items: collections.tracks };
    case "genres":
      return { ...base, kind: page.kind, ...collections, items: page.items };
  }
}

export function toPublicLibraryHome(home: LibraryHome, favoriteKeys: Set<string> | null = null) {
  const collections = toPublicLibrary(
    { artists: home.artists, albums: home.albums, tracks: [] },
    favoriteKeys,
  );
  return {
    rails: home.rails,
    artists: collections.artists,
    albums: collections.albums,
    genres: home.genres,
    total: home.total,
    trackTotal: home.trackTotal,
    hasItems: home.hasItems,
  };
}

type LibraryCollections = Pick<ReturnType<typeof getLibrary>, "albums" | "tracks"> & {
  artists: LibraryArtist[];
};
type LibraryPage = ReturnType<typeof getLibraryPage>;
type LibraryHome = ReturnType<typeof getLibraryHome>;
