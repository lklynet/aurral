import path from "node:path";
import type { RequestUser } from "../../middleware/requestUser.ts";
import {
  getLibraryAlbumIdsByReference,
  getLibraryForAlbumIds,
  getLibraryForArtistReferences,
  getLibraryForTrackIds,
  type LibraryAlbum,
  type LibraryTrack,
} from "../libraryQueryService.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import { collectPlaylistFileTracks } from "../playlists/playlistFileTracks.ts";
import { readWrittenPlaylistFiles } from "../playlists/playlistFiles.ts";
import { playlistManager } from "../playlists/playlistManager.ts";
import type { PluginActionTarget, PluginSectionPlacement } from "./pluginManifest.ts";

export class PluginTargetMissing extends Error {}

export type PluginActionTargetInput = {
  playlistId?: string;
  albumId?: string | number;
  releaseGroupMbid?: string;
  albumTitle?: string;
  artistName?: string;
  artistId?: string | number;
  trackIds?: (string | number)[];
  page?: string;
  placement?: PluginSectionPlacement;
  itemId?: string;
  sectionId?: string;
  payload?: Record<string, string | number | boolean>;
};

type Library = ReturnType<typeof getLibraryForTrackIds>;

const year = (date: string | null) => {
  const parsed = Number(String(date ?? "").slice(0, 4));
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
};

function placementFields(placement: LibraryTrack["albums"][number] | undefined) {
  return {
    trackNumber: placement ? placement.trackNumber : null,
    discNumber: placement ? placement.discNumber : null,
  };
}

function trackContext(track: LibraryTrack, library: Library) {
  const file = track.files.find((entry) => entry.available) ?? track.files[0];
  const placement =
    track.albums.find((entry) => entry.albumId === file?.albumId) ?? track.albums[0];
  const albumId = file?.albumId ?? placement?.albumId;
  const album = albumId != null ? library.albums.find((entry) => entry.id === albumId) : undefined;
  return {
    id: track.id,
    path: file ? file.path : null,
    title: track.title,
    artist: track.artistName ?? null,
    album: album ? album.title : null,
    durationMs: file ? file.durationMs : null,
    mbid: track.mbid,
    ...placementFields(placement),
  };
}

function albumContext(album: LibraryAlbum, library: Library) {
  const artist = library.artists.find((entry) => entry.id === album.artistId);
  const tracks = library.tracks
    .filter((track) => album.trackIds.includes(track.id))
    .map((track) => trackContext(track, library))
    .sort(
      (a, b) =>
        (a.discNumber ?? 0) - (b.discNumber ?? 0) || (a.trackNumber ?? 0) - (b.trackNumber ?? 0),
    );
  return {
    id: album.id,
    title: album.title,
    artist: album.albumArtist ?? artist?.name ?? null,
    mbid: album.mbid,
    releaseGroupMbid: album.releaseGroupMbid,
    year: year(album.releaseDate),
    tracks,
  };
}

async function playlistContext(user: RequestUser, playlistId: string) {
  const flow = flowPlaylistConfig.getFlowForUser(user, playlistId);
  const playlist = flow ?? flowPlaylistConfig.getStaticPlaylistForUser(user, playlistId);
  if (!playlist) throw new PluginTargetMissing("Playlist not found");
  return playlistSnapshot(playlist.id, playlist.name, flow ? "flow" : "playlist");
}

export async function playlistSnapshot(id: string, name: string, kind: "flow" | "playlist") {
  const file = readWrittenPlaylistFiles()[id];
  return {
    id,
    name,
    kind,
    file: file ? path.join(playlistManager.libraryRoot, file) : null,
    tracks: await collectPlaylistFileTracks(id),
  };
}

export function albumTarget(albumId: unknown) {
  const library = getLibraryForAlbumIds({ ids: [albumId] });
  const album = library.albums[0];
  if (!album) throw new PluginTargetMissing("Album not found");
  return albumContext(album, library);
}

export function tryTarget<Result>(fn: () => Result): Result | null {
  try {
    return fn();
  } catch (error) {
    if (error instanceof PluginTargetMissing) return null;
    throw error;
  }
}

// The Library's album when it has one, else what the page knows about an album outside it.
export function albumOrCatalogTarget({
  albumId,
  releaseGroupMbid,
  albumTitle,
  artistName,
}: Pick<PluginActionTargetInput, "albumId" | "releaseGroupMbid" | "albumTitle" | "artistName">) {
  for (const id of [albumId, ...getLibraryAlbumIdsByReference([releaseGroupMbid]).values()]) {
    const owned = id ? tryTarget(() => albumTarget(id)) : null;
    if (owned) return owned;
  }
  if (!releaseGroupMbid && !albumTitle) return null;
  return {
    id: null,
    title: albumTitle?.trim() || "",
    artist: artistName?.trim() || null,
    mbid: null,
    releaseGroupMbid: releaseGroupMbid ?? null,
    year: null,
    tracks: [],
  };
}

export function artistTarget(artistId: unknown) {
  const library = getLibraryForArtistReferences({ references: [artistId] });
  const artist = library.artists[0];
  if (!artist) throw new PluginTargetMissing("Artist not found");
  return {
    id: artist.id,
    name: artist.name,
    mbid: artist.mbid,
    albums: library.albums
      .filter((album) => album.artistId === artist.id)
      .map((album) => ({
        id: album.id,
        title: album.title,
        mbid: album.mbid,
        year: year(album.releaseDate),
      })),
  };
}

export function tracksTarget(trackIds: unknown[]) {
  const library = getLibraryForTrackIds({ ids: trackIds });
  if (!library.tracks.length) throw new PluginTargetMissing("Track not found");
  return library.tracks.map((track) => trackContext(track, library));
}

export async function actionTarget(
  user: RequestUser,
  target: Exclude<PluginActionTarget, "page">,
  input: PluginActionTargetInput,
) {
  if (target === "playlists") return {};
  if (target === "playlist") {
    if (!input.playlistId) throw new PluginTargetMissing("Choose a playlist");
    return { playlist: await playlistContext(user, input.playlistId) };
  }
  if (target === "album") {
    const album = albumOrCatalogTarget(input);
    if (!album) throw new PluginTargetMissing("Album not found");
    return { album };
  }
  if (target === "artist") return { artist: artistTarget(input.artistId) };
  return { tracks: tracksTarget(input.trackIds ?? []) };
}
