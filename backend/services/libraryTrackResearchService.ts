import { existsSync } from "node:fs";
import path from "node:path";
import { getLibraryForAlbumIds, getLibraryForTrackIds } from "./libraryQueryService.ts";
import { isAurralOwnedPath } from "./qualityProfile.ts";
import { downloadTracker, linksLibraryFileIntoFlow } from "./downloadJobs/downloadTracker.ts";

function positiveInteger(value: unknown) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseResearchIds(trackId: unknown, albumId: unknown) {
  const safeTrackId = positiveInteger(trackId);
  const hasAlbumId = albumId != null && String(albumId).trim() !== "";
  const safeAlbumId = hasAlbumId ? positiveInteger(albumId) : null;
  if (!safeTrackId || (hasAlbumId && !safeAlbumId)) return null;
  return { trackId: safeTrackId, albumId: safeAlbumId };
}

function findExistingSourceJob(resolvedPaths: string[]) {
  return resolvedPaths
    .flatMap((filePath) => downloadTracker.getDoneByFinalPath(filePath))
    .filter(
      (job) =>
        !job.upgradeForJobId && isAurralOwnedPath(job.finalPath) && !linksLibraryFileIntoFlow(job),
    )
    .sort(
      (left, right) =>
        Number(right.completedAt || right.createdAt || 0) -
        Number(left.completedAt || left.createdAt || 0),
    )[0];
}

function collectAlbumTrackTitlesFromLibrary(library: FocusedLibrary, albumId: number) {
  const targetId = String(albumId);
  const positioned: Array<{ title: string; discNumber: number; trackNumber: number }> = [];
  for (const entry of library.tracks) {
    if (!entry.title) continue;
    const position = entry.albums.find((place) => String(place.albumId) === targetId);
    if (!position) continue;
    positioned.push({
      title: entry.title,
      discNumber: Number(position.discNumber || 1),
      trackNumber: Number(position.trackNumber || 0),
    });
  }
  positioned.sort(
    (left, right) => left.discNumber - right.discNumber || left.trackNumber - right.trackNumber,
  );
  return positioned.map((entry) => entry.title);
}

export function collectAlbumTrackTitles(albumId: number, library?: FocusedLibrary) {
  return collectAlbumTrackTitlesFromLibrary(
    library ?? getLibraryForAlbumIds({ ids: [albumId] }),
    albumId,
  );
}

type FocusedLibrary = ReturnType<typeof getLibraryForTrackIds>;
type FocusedTrack = FocusedLibrary["tracks"][number];
type FocusedAlbum = FocusedLibrary["albums"][number];
type FocusedArtist = FocusedLibrary["artists"][number];

function resolveArtistLabels(
  artist: FocusedArtist | undefined,
  album: FocusedAlbum | undefined,
  track: FocusedTrack | undefined,
) {
  return {
    artistName: artist?.name || album?.albumArtist || track?.artistName || "Unknown Artist",
    artistMbid: artist?.mbid || null,
    artistAliases: Array.isArray(artist?.metadata?.aliases) ? artist.metadata.aliases : [],
  };
}

function resolveAlbumLabels(album: FocusedAlbum | undefined) {
  if (!album) {
    return { albumName: null, albumMbid: null, releaseYear: null };
  }
  return {
    albumName: album.title || null,
    albumMbid: album.releaseGroupMbid || album.mbid || null,
    releaseYear: String(album.releaseDate || "").match(/^\d{4}/)?.[0] || null,
  };
}

function resolveEntityLabels(
  artist: FocusedArtist | undefined,
  album: FocusedAlbum | undefined,
  track: FocusedTrack | undefined,
) {
  return {
    ...resolveArtistLabels(artist, album, track),
    ...resolveAlbumLabels(album),
    trackName: track?.title,
    trackMbid: track?.mbid || null,
  };
}

function resolveTrackMetadata(
  library: FocusedLibrary,
  track: FocusedTrack | undefined,
  sourceFile: FocusedTrack["files"][number],
  albumTrackTitles: string[],
) {
  const album = library.albums.find((entry) => String(entry.id) === String(sourceFile.albumId));
  const artist = library.artists.find((entry) => String(entry.id) === String(album?.artistId));
  const albumTrack = track?.albums.find(
    (entry) => String(entry.albumId) === String(sourceFile.albumId),
  );
  const metadataDurationMs = track?.metadata?.durationMs;
  const fallbackDuration = typeof metadataDurationMs === "number" ? metadataDurationMs : null;

  return {
    ...resolveEntityLabels(artist, album, track),
    durationMs: sourceFile.durationMs ?? fallbackDuration,
    trackNumber: albumTrack?.trackNumber || 0,
    discNumber: albumTrack?.discNumber || null,
    albumTrackCount: albumTrackTitles.length || null,
    albumTrackTitles,
  };
}

export function resolveAurralOwnedTrackJobFromLibrary(
  library: FocusedLibrary,
  track: FocusedTrack | undefined,
  {
    albumId = null,
    albumTrackTitles,
  }: { albumId?: number | null; albumTrackTitles?: string[] } = {},
) {
  const ownedFiles = (track?.files || [])
    .filter(
      (file) =>
        file.source === "aurral" &&
        file.available &&
        file.path &&
        (albumId === null || Number(file.albumId) === albumId),
    )
    .map((file) => ({ ...file, resolvedPath: path.resolve(file.path) }))
    .filter((file) => isAurralOwnedPath(file.resolvedPath));
  if (ownedFiles.length === 0) return null;

  const sourceJob = findExistingSourceJob(ownedFiles.map((file) => file.resolvedPath));
  if (sourceJob) return sourceJob;

  const sourceFile = [...ownedFiles]
    .sort(
      (left, right) =>
        Number(right.mtimeMs || right.createdAt || 0) - Number(left.mtimeMs || left.createdAt || 0),
    )
    .find((file) => existsSync(file.resolvedPath));
  if (!sourceFile) return null;

  const titles =
    albumTrackTitles ??
    (sourceFile.albumId ? collectAlbumTrackTitles(Number(sourceFile.albumId)) : []);
  return downloadTracker.ensureLibraryTrackJob(
    resolveTrackMetadata(library, track, sourceFile, titles),
    sourceFile.resolvedPath,
    { requireAvailableMedia: true },
  );
}

export function resolveAurralOwnedTrackJob({
  trackId,
  albumId,
}: { trackId?: unknown; albumId?: unknown } = {}) {
  const ids = parseResearchIds(trackId, albumId);
  if (!ids) return null;

  const library = getLibraryForTrackIds({
    source: "aurral",
    availableOnly: true,
    ids: [ids.trackId],
    albumId: ids.albumId,
  });
  const track = library.tracks.find((entry) => Number(entry.id) === ids.trackId);
  return resolveAurralOwnedTrackJobFromLibrary(library, track, { albumId: ids.albumId });
}
