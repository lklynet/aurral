import {
  findSharedTrack,
  parseShareManifest,
  parseShareTrack,
} from "../../../lib/shareManifest.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import { resolvePlaylistShareTracks, resolveShareTarget } from "./library.ts";
import {
  getLibraryForAlbumReferences,
  getLibraryForArtistReferences,
} from "../libraryQueryService.ts";

type ShareTarget = Parameters<typeof resolveShareTarget>[0];
type PlaylistShareFile = ReturnType<typeof resolvePlaylistShareTracks>[number];
type PlaylistTrackEntry = NonNullable<
  ReturnType<typeof flowPlaylistConfig.getStaticPlaylist>
>["tracks"][number];

const pickString = (primary: string | null | undefined, fallback: string | null | undefined) =>
  primary || fallback || null;

function resolvePlaylistTrackMbids(track: PlaylistTrackEntry, file: PlaylistShareFile) {
  const albumMatchesFile =
    !track.albumMbid || !file?.albumMbid || track.albumMbid === file.albumMbid;
  return {
    artistMbid: pickString(track.artistMbid, file?.artistMbid),
    albumMbid: pickString(track.albumMbid, file?.albumMbid),
    trackMbid: pickString(track.trackMbid, file?.trackMbid),
    releaseMbid: pickString(track.releaseMbid, albumMatchesFile ? file?.releaseMbid : null),
  };
}

function buildPlaylistManifestTrack(
  track: PlaylistTrackEntry,
  file: PlaylistShareFile,
  includeFiles: boolean,
) {
  const fileInfo =
    includeFiles && file
      ? {
          path: `tracks/${file.albumId}/${file.trackId}`,
          size: file.file.size,
          format: file.file.format,
        }
      : {};
  return {
    title: track.trackName,
    artistName: track.artistName,
    albumTitle: track.albumName,
    ...resolvePlaylistTrackMbids(track, file),
    durationMs: track.durationMs ?? file?.durationMs ?? null,
    trackNumber: track.trackNumber,
    discNumber: track.discNumber,
    ...fileInfo,
  };
}

function resolvePlaylistShareManifest(targetRef: string, includeFiles: boolean) {
  const playlist = flowPlaylistConfig.getStaticPlaylist(targetRef);
  if (!playlist) return null;
  const needsLibrary =
    includeFiles ||
    playlist.tracks.some((track) => !track.artistMbid || !track.albumMbid || !track.trackMbid);
  const files = needsLibrary ? resolvePlaylistShareTracks(playlist) : [];
  const tracks = playlist.tracks.map((track, index) =>
    buildPlaylistManifestTrack(track, files[index], includeFiles),
  );
  return parseShareManifest({ kind: "playlist", title: playlist.name, tracks });
}

function loadShareLibrary(target: ShareTarget) {
  if (target.kind === "album") {
    return getLibraryForAlbumReferences({ references: [target.targetRef] });
  }
  if (target.kind === "artist") {
    return getLibraryForArtistReferences({ references: [target.targetRef] });
  }
  return null;
}

function extractShareLibraryTracks(library: ReturnType<typeof loadShareLibrary>) {
  if (!library) return [];
  return library.albums.flatMap((album) => {
    const artist = library.artists.find((entry) => entry.id === album.artistId);
    return album.trackIds
      .map((id) => {
        const track = library.tracks.find((entry) => entry.id === id);
        if (!track) return null;
        const position = track.albums.find((entry) => entry.albumId === album.id);
        return parseShareTrack({
          title: track.title,
          artistName: track.artistName || artist?.name,
          albumTitle: album.title,
          albumArtistName: artist?.name,
          artistMbid: artist?.mbid,
          albumMbid: album.releaseGroupMbid,
          releaseMbid: album.mbid,
          trackMbid: track.mbid,
          trackNumber: position?.trackNumber,
          discNumber: position?.discNumber,
        });
      })
      .filter((track) => track !== null);
  });
}

function selectManifestAlbumMbid(
  target: ShareTarget,
  library: ReturnType<typeof loadShareLibrary>,
  files: ReturnType<typeof extractShareLibraryTracks>,
  suppliedAlbumMbid: string | null,
) {
  if (target.kind === "album" && library?.albums.length) {
    return library.albums[0]?.releaseGroupMbid;
  }
  if (target.kind === "track" && files.length) {
    return files[0]?.albumMbid;
  }
  return suppliedAlbumMbid;
}

export function resolveShareManifest(
  target: ShareTarget,
  input: unknown,
  { includeFiles = true }: { includeFiles?: boolean } = {},
) {
  if (target.kind === "playlist") {
    return resolvePlaylistShareManifest(target.targetRef, includeFiles);
  }
  const supplied = parseShareManifest(input);
  if (!supplied) return null;
  const resolved = resolveShareTarget(target);
  const files = (resolved?.tracks || [])
    .map((track) =>
      parseShareTrack({
        ...track,
        path: `tracks/${track.albumId}/${track.trackId}`,
        format: track.file.format,
        size: track.file.size,
      }),
    )
    .filter((track) => track !== null);
  const library = loadShareLibrary(target);
  const libraryTracks = extractShareLibraryTracks(library);
  let metadata = files;
  if (supplied.tracks.length) metadata = supplied.tracks;
  else if (libraryTracks.length) metadata = libraryTracks;
  const tracks = metadata.map((track) => {
    const file = findSharedTrack(files, track);
    return {
      ...track,
      path: file?.path || null,
      size: file?.size || null,
      format: file?.format || null,
    };
  });
  const albumMbid = selectManifestAlbumMbid(target, library, files, supplied.albumMbid);
  return parseShareManifest({ ...supplied, ...resolved, albumMbid, tracks });
}
