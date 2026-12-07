import { playlistJobEntries } from "../playlists/playlistJobs.ts";
import {
  getLibraryForAlbumReferences,
  getLibraryForArtistReferences,
  getLibraryForArtists,
  getLibraryTrack,
  getLibraryForTrackMatches,
} from "../libraryQueryService.ts";
import { selectCanonicalFile } from "../canonicalFileSelector.ts";
import { flowPlaylistConfig, type StaticPlaylist } from "../playlists/flowPlaylistConfig.ts";
import { findSharedTrack } from "../../../lib/shareManifest.ts";

const BROWSER_FORMATS = new Set(["mp3", "flac", "ogg", "oga", "opus", "wav", "aac", "webm"]);

interface PlayableFile {
  format?: string | null;
  quality?: { format?: string | null } | null;
}

interface ShareTarget {
  kind: string;
  targetRef: string;
  albumRef: string | null;
}

export function playsInBrowsers(file: PlayableFile | null | undefined) {
  const format = String(file?.format || "").toLowerCase();
  if (BROWSER_FORMATS.has(format)) return true;
  return (
    (format === "m4a" || format === "mp4") && !/alac/i.test(String(file?.quality?.format || ""))
  );
}

const isPositiveId = (value: string | null) =>
  /^\d+$/.test(String(value ?? "")) && Number(value) > 0;

function loadLibrary({ kind, targetRef, albumRef }: ShareTarget) {
  if (kind === "track") {
    return getLibraryTrack({
      trackId: targetRef,
      availableOnly: true,
      albumId: isPositiveId(albumRef) ? Number(albumRef) : null,
    });
  }
  if (kind === "album") {
    return getLibraryForAlbumReferences({ references: [targetRef], availableOnly: true });
  }
  if (kind === "artist") {
    return isPositiveId(targetRef)
      ? getLibraryForArtistReferences({ references: [targetRef], availableOnly: true })
      : getLibraryForArtists({ mbids: [targetRef], availableOnly: true });
  }
  return { artists: [], albums: [], tracks: [] };
}

const compareText = (left: string | null | undefined, right: string | null | undefined) =>
  String(left || "").localeCompare(String(right || ""), undefined, { sensitivity: "base" });

function playlistFilePaths(playlist: StaticPlaylist) {
  const paths: (string | null)[] = playlist.tracks.map(() => null);
  for (const { job, trackIndex } of playlistJobEntries(playlist)) {
    if (trackIndex >= 0 && job.status === "done") paths[trackIndex] = job.finalPath;
  }
  return paths;
}

export function resolvePlaylistShareTracks(playlist: StaticPlaylist) {
  const paths = playlistFilePaths(playlist);
  const tracks = shareTracks(
    getLibraryForTrackMatches({
      availableOnly: true,
      mbids: playlist.tracks.map((track) => track.trackMbid),
      titles: playlist.tracks.map((track) => track.trackName),
      paths,
    }),
    new Set(paths.filter((path) => path !== null)),
  );
  return playlist.tracks.map(
    (entry, index) =>
      tracks.find((track) => paths[index] !== null && track.file.path === paths[index]) ??
      findSharedTrack(tracks, {
        title: entry.trackName,
        artistName: entry.artistName,
        trackMbid: entry.trackMbid || null,
        albumMbid: entry.albumMbid || null,
        releaseMbid: entry.releaseMbid || null,
        albumTitle: entry.albumName || null,
      }),
  );
}

type ShareLibrary = ReturnType<typeof loadLibrary>;
type ShareLibraryAlbum = ShareLibrary["albums"][number];
type ShareLibraryArtist = ShareLibrary["artists"][number];
type ShareLibraryTrack = ShareLibrary["tracks"][number];

function selectShareableTrackFile(
  album: ShareLibraryAlbum,
  track: ShareLibraryTrack,
  preferredPaths: Set<string>,
) {
  const files = track.files.filter(
    (file) => file.available && file.source !== "flow" && file.source !== "friend",
  );
  return (
    files.find((entry) => entry.albumId === album.id && preferredPaths.has(entry.path)) ??
    selectCanonicalFile(files, album.id, album.managed)
  );
}

const optionalMbid = (value: string | null | undefined) => value || null;
const positiveNumber = (value: unknown, fallback: number) => Number(value) || fallback;

function buildShareTrackEntry(
  album: ShareLibraryAlbum,
  artist: ShareLibraryArtist | undefined,
  track: ShareLibraryTrack | undefined,
  preferredPaths: Set<string>,
) {
  if (!track) return null;
  const file = selectShareableTrackFile(album, track, preferredPaths);
  if (!file) return null;
  const position = track.albums.find((entry) => entry.albumId === album.id);
  const artistName = artist?.name || "";
  return {
    albumId: album.id,
    trackId: track.id,
    title: track.title,
    artistName: track.artistName || artistName,
    albumTitle: album.title,
    artistMbid: optionalMbid(artist?.mbid),
    albumMbid: optionalMbid(album.releaseGroupMbid),
    releaseMbid: album.mbid,
    trackMbid: optionalMbid(track.mbid),
    albumArtistName: artistName || album.albumArtist || "",
    discNumber: positiveNumber(position?.discNumber, 1),
    trackNumber: positiveNumber(position?.trackNumber, 0),
    durationMs: Number(file.durationMs) || null,
    file,
  };
}

function shareTracks(library: ShareLibrary, preferredPaths = new Set<string>()) {
  const artists = new Map(library.artists.map((artist) => [artist.id, artist]));
  const tracksById = new Map(library.tracks.map((track) => [track.id, track]));
  const albums = [...library.albums].sort(
    (left, right) =>
      compareText(left.releaseDate, right.releaseDate) || compareText(left.title, right.title),
  );
  return albums.flatMap((album) => {
    const artist = artists.get(album.artistId);
    return album.trackIds
      .map((trackId) =>
        buildShareTrackEntry(album, artist, tracksById.get(trackId), preferredPaths),
      )
      .filter((track) => track !== null)
      .sort(
        (left, right) => left.discNumber - right.discNumber || left.trackNumber - right.trackNumber,
      );
  });
}

export function resolveShareTarget(target: ShareTarget) {
  if (target.kind === "playlist") {
    const playlist = flowPlaylistConfig.getStaticPlaylist(target.targetRef);
    if (!playlist) return null;
    return {
      title: playlist.name,
      artistName: "",
      albumTitle: null,
      tracks: resolvePlaylistShareTracks(playlist).filter((track) => track !== undefined),
    };
  }
  const tracks = shareTracks(loadLibrary(target));
  const shared = target.kind === "track" ? tracks.slice(0, 1) : tracks;
  const first = shared[0];
  if (!first) return null;
  if (target.kind === "track") {
    return {
      title: first.title,
      artistName: first.artistName,
      albumTitle: first.albumTitle,
      tracks: shared,
    };
  }
  if (target.kind === "album") {
    return {
      title: first.albumTitle,
      artistName: first.albumArtistName,
      albumTitle: null,
      tracks: shared,
    };
  }
  return {
    title: first.albumArtistName,
    artistName: first.albumArtistName,
    albumTitle: null,
    tracks: shared,
  };
}
