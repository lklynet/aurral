import fsp from "fs/promises";
import path from "path";
import { asAppError } from "../../../lib/errors.ts";
import { db } from "../../config/db-sqlite.ts";
import type { LibraryArtistsRow } from "../../db/rows.ts";
import { cancelDownloadWorkForJobs } from "../downloadJobs/downloadCancellationService.ts";
import { downloadTracker } from "../downloadJobs/downloadTracker.ts";
import { resolveDownloadRoot } from "../downloadPaths.ts";
import { removeEmptiedFolder, removeSidecars } from "../libraryFiles/fileTransfer.ts";
import { libraryFolderOwner, readOnlyFolderPaths } from "../libraryFolders.ts";
import {
  clearLibraryManagement,
  getLibraryManagementEntry,
  setLibraryManagement,
} from "../libraryManagementStore.ts";
import {
  buildFallbackIdentityKey,
  buildIdentityKey,
  getLibraryMediaFile,
  markLibraryMediaFilesUnavailable,
  removeLibraryAlbumTracksWithoutAvailableMedia,
  removeLibraryArtistIfEmpty,
  removeLibraryTrackIfNoAvailableMedia,
  reparentLibraryAlbum,
  upsertLibraryArtist,
} from "../libraryMediaStore.ts";
import { getLibraryArtistProjection, getLibraryTrack } from "../libraryQueryService.ts";
import { albumTagCredits } from "../libraryTrackLookup.ts";
import { logger } from "../logger.ts";
import { emitPluginEvent } from "../plugins/pluginEvents.ts";
import { addMonitoringExclusion, clearArtistMonitoringExclusions } from "../monitoringStore.ts";
import {
  removeDeletedFilesFromPlaylists,
  removePlaylistTracksWithoutDownloads,
} from "../playlists/trackRemoval.ts";
import { getArtistByMbid as getMetadataArtistByMbid } from "../providers/metadataProvider.ts";
import {
  libraryArtistFallback,
  libraryForArtist,
  resolveManagedAlbum,
  type LibraryArtistProjection,
} from "./read.ts";
import {
  albumJobKeys,
  isLibraryFailure,
  metadataLookups,
  trackAlbumOwnerNames,
  type LibraryAlbumRecord,
  type LibraryCollection,
  type LibraryDeletion,
  type LibraryFailure,
  type LibraryTrackRecord,
} from "./shared.ts";

const normalizeKey = (value: unknown) =>
  String(value || "")
    .trim()
    .toLocaleLowerCase();

const isLibraryFile = (filePath: string) =>
  ["aurral", "readonly"].some((source) => getLibraryMediaFile({ source, path: filePath }));

type TrackMatchKey = {
  mbid: string;
  artistNames: Set<string>;
  title: string;
};

type DownloadJobSummary = ReturnType<typeof downloadTracker.getPlaylistSummaries>[number];

function jobMatchesRemovedTrack(job: DownloadJobSummary, trackKeys: TrackMatchKey[]) {
  const jobTrackMbid = normalizeKey(job.trackMbid);
  const jobArtist = normalizeKey(job.artistName);
  const jobTitle = normalizeKey(job.trackName);
  return trackKeys.some((track) =>
    track.mbid && jobTrackMbid
      ? jobTrackMbid === track.mbid
      : track.artistNames.has(jobArtist) && jobTitle === track.title,
  );
}

function shouldRemoveDownloadJob(
  job: DownloadJobSummary,
  trackKeys: TrackMatchKey[],
  albumKeys: Set<string>,
  removedFiles: Set<string>,
) {
  const filePath = job.status === "done" ? path.resolve(job.finalPath) : null;
  if (filePath && removedFiles.has(filePath)) return true;
  if (filePath && isLibraryFile(filePath)) return false;

  const jobAlbumKey = normalizeKey(job.albumMbid);
  const hasAlbumScope = albumKeys.size > 0;
  if (hasAlbumScope && albumKeys.has(jobAlbumKey)) return true;
  if (hasAlbumScope && jobAlbumKey && !albumKeys.has(jobAlbumKey)) return false;
  return jobMatchesRemovedTrack(job, trackKeys);
}

// A done job describes one file, so a name or ID match never takes a job whose
// file the Library still has somewhere else.
async function removeLibraryDownloadJobs(
  library: LibraryCollection,
  tracks: LibraryTrackRecord[],
  filePaths: string[],
  { albumMbids = [] }: { albumMbids?: (string | null)[] } = {},
) {
  const trackKeys = tracks.map((track) => ({
    mbid: normalizeKey(track.mbid),
    artistNames: new Set(
      [track.artistName, ...trackAlbumOwnerNames(library, track)].map(normalizeKey).filter(Boolean),
    ),
    title: normalizeKey(track.title),
  }));
  const albumKeys = new Set(albumMbids.map(normalizeKey).filter(Boolean));
  const removedFiles = new Set(filePaths.map((filePath) => path.resolve(filePath)));
  const removedJobIds = downloadTracker
    .getPlaylistSummaries("library")
    .filter((job) => shouldRemoveDownloadJob(job, trackKeys, albumKeys, removedFiles))
    .map((job) => job.id);
  return dropDownloadJobs(removedJobIds);
}

async function dropDownloadJobs(jobIds: string[]) {
  const jobsToRemove = downloadTracker.getWithUpgrades(jobIds);
  if (jobsToRemove.length === 0) return [];
  await cancelDownloadWorkForJobs(jobsToRemove);
  const committedPaths = new Set<string>();
  for (const job of jobsToRemove) {
    const completedJob = downloadTracker.getJob(job.id);
    if (completedJob?.finalPath) {
      committedPaths.add(completedJob.finalPath);
    }
    downloadTracker.removeJob(job.id);
  }
  try {
    await removePlaylistTracksWithoutDownloads();
  } catch (error) {
    const failure = asAppError(error);
    logger.warn("library", "Could not remove deleted tracks from playlists", {
      message: failure?.message || String(error),
    });
  }
  return [...committedPaths];
}

async function cleanupRemovedFolders(
  reconciledPaths: string[],
  folders: { downloadRoot: string; readOnlyRoots: string[] },
) {
  const emptiedFolders = new Set<string>();
  for (const filePath of reconciledPaths) {
    if (libraryFolderOwner(filePath, folders) !== "aurral") continue;
    const stillExists = await fsp.access(filePath).then(
      () => true,
      () => false,
    );
    if (stillExists) continue;
    await removeSidecars(filePath).catch(() => {});
    emptiedFolders.add(path.dirname(filePath));
  }
  for (const folder of emptiedFolders) {
    await removeEmptiedFolder(folder, folders.downloadRoot).catch(() => {});
  }
}

async function deleteAurralLibraryFiles(paths: string[]) {
  const folders = { downloadRoot: resolveDownloadRoot(), readOnlyRoots: readOnlyFolderPaths() };
  const deletablePaths = new Set(
    paths
      .filter((filePath) => libraryFolderOwner(filePath, folders) === "aurral")
      .map((filePath) => path.resolve(filePath)),
  );
  const deletionResults = await Promise.allSettled(
    paths.map(async (filePath) => {
      if (deletablePaths.has(path.resolve(filePath))) {
        try {
          await fsp.unlink(filePath);
        } catch (error) {
          if (asAppError(error)?.code !== "ENOENT") throw error;
        }
      }
      return filePath;
    }),
  );
  const reconciledPaths = deletionResults
    .filter((result) => result.status === "fulfilled")
    .map((result) => result.value);
  if (reconciledPaths.length > 0) {
    markLibraryMediaFilesUnavailable("aurral", reconciledPaths);
    await removeDeletedFilesFromPlaylists(reconciledPaths);
  }
  const removedPaths = new Set(
    reconciledPaths
      .map((filePath) => path.resolve(filePath))
      .filter((filePath) => deletablePaths.has(filePath)),
  );
  await dropDownloadJobs(
    downloadTracker.getDoneByFinalPaths([...removedPaths]).map((job) => job.id),
  );
  await cleanupRemovedFolders(reconciledPaths, folders);
  const rejected = deletionResults.find((result) => result.status === "rejected");
  return rejected ? (asAppError(rejected.reason) ?? new Error(String(rejected.reason))) : null;
}

async function removeAlbumContents(
  album: LibraryAlbumRecord,
  library: LibraryCollection,
  deleteFiles: boolean,
): Promise<{ ok: true } | LibraryFailure> {
  const tracks = library.tracks.filter((track) => album.trackIds.includes(track.id));
  const filePaths = tracks.flatMap((track) =>
    track.files.filter((file) => file.source === "aurral" && file.path).map((file) => file.path),
  );
  let committedPaths: string[];
  try {
    committedPaths = await removeLibraryDownloadJobs(library, tracks, filePaths, {
      albumMbids: albumJobKeys(album),
    });
  } catch (error) {
    const failure = asAppError(error);
    logger.error("library", `Failed to cancel album downloads: ${failure?.message}`);
    return {
      error: "Downloads could not be cancelled, so nothing more was removed. Try again.",
      statusCode: 409,
      code: "download_cancellation_failed",
    };
  }
  const paths = [...new Set([...filePaths, ...committedPaths])];
  if (deleteFiles) {
    const error = await deleteAurralLibraryFiles(paths);
    if (error) {
      logger.error("library", `Failed to delete Aurral album file: ${error.message}`);
      return { error: error.message, statusCode: 500, code: "failed" };
    }
  } else {
    markLibraryMediaFilesUnavailable("aurral", paths);
    await removeDeletedFilesFromPlaylists(paths);
  }
  removeLibraryAlbumTracksWithoutAvailableMedia(album.id);
  clearLibraryManagement("album", album.id);
  logger.info("library", `Removed Aurral album "${album.title}"`);
  return { ok: true };
}

function emitAlbumRemovedEvent(
  album: {
    id: string | number;
    title: string;
    albumArtist?: string | null;
    mbid?: string | null;
    releaseGroupMbid?: string | null;
  },
  artist: { name?: string | null } | null | undefined,
) {
  emitPluginEvent("album.removed", {
    album: {
      id: Number(album.id),
      title: album.title,
      artist: album.albumArtist ?? artist?.name ?? null,
      mbid: album.mbid ?? null,
      releaseGroupMbid: album.releaseGroupMbid ?? null,
    },
  });
}

export async function deleteAlbum(albumId: unknown, deleteFiles = false) {
  const resolved = resolveManagedAlbum(albumId);
  if (isLibraryFailure(resolved)) return resolved;
  const { album, artist, library, mappedAlbum } = resolved;
  const sources = new Set(
    library.tracks
      .filter((track) => album.trackIds.includes(track.id))
      .flatMap((track) => track.files.filter((file) => file.available).map((file) => file.source)),
  );
  if (sources.has("readonly") && !sources.has("aurral")) {
    return {
      error: "This album's files are in a read-only folder. Remove them from the folder yourself.",
      statusCode: 409,
      code: "read_only",
    };
  }
  const artistState = getLibraryManagementEntry("artist", Number(album.artistId));
  const result = await removeAlbumContents(album, library, deleteFiles);
  if (isLibraryFailure(result)) return result;
  emitAlbumRemovedEvent(album, artist);
  const excluded = addMonitoringExclusion({
    kind: "album",
    mbid: album.releaseGroupMbid || album.mbid,
    artistMbid: artist?.mbid,
    artistName: artist?.name,
    title: album.title,
  });
  if (!artistState) removeLibraryArtistIfEmpty(album.artistId);
  return {
    success: true as const,
    libraryId: mappedAlbum.id,
    excluded,
  };
}

const artistIdByMbidStmt = db.prepare<[string], Pick<LibraryArtistsRow, "id">>(
  "SELECT id FROM library_artists WHERE mbid = ?",
);

async function resolveReparentArtistId(
  album: LibraryAlbumRecord,
  artist: LibraryArtistProjection,
  otherCreditedMbids: readonly [string, ...string[]],
) {
  for (const mbid of otherCreditedMbids) {
    const existing = artistIdByMbidStmt.get(mbid);
    if (existing) return existing.id;
  }
  const tagCredits = albumTagCredits(album);
  const orderedMbids = tagCredits.mbids.filter((mbid) => mbid !== artist.mbid);
  const nextMbid = orderedMbids[0] ?? otherCreditedMbids[0];
  const tagIndex = tagCredits.mbids.indexOf(nextMbid);
  let nextName = tagIndex >= 0 ? (tagCredits.names[tagIndex] ?? null) : null;
  if (!nextName) {
    const lookedUp = await metadataLookups
      .add(() => getMetadataArtistByMbid(nextMbid))
      .catch(() => null);
    nextName = lookedUp?.name.trim() || null;
  }
  if (nextName) {
    return upsertLibraryArtist({
      identityKey: buildIdentityKey("mbid", nextMbid),
      mbid: nextMbid,
      name: nextName,
    }).id;
  }
  const fallbackName = album.albumArtist || artist.name;
  return upsertLibraryArtist({
    identityKey: buildFallbackIdentityKey("artist", fallbackName),
    mbid: null,
    name: fallbackName,
  }).id;
}

export async function deleteArtist(
  reference: string,
  deleteFiles = false,
): Promise<LibraryDeletion> {
  const artist = /^\d+$/.test(reference)
    ? getLibraryArtistProjection({ reference: Number(reference) }).find(
        (entry) => Number(entry.id) === Number(reference),
      )
    : libraryArtistFallback(reference);
  if (!artist) {
    return { success: false, error: "Artist not found in your library", statusCode: 404 };
  }
  setLibraryManagement({
    entityKind: "artist",
    entityId: Number(artist.id),
    monitorMode: "none",
    monitorRules: null,
  });
  const library = libraryForArtist(artist.id);
  for (const album of library.albums) {
    const [firstOtherMbid, ...restOtherMbids] = (album.creditedArtistMbids ?? []).filter(
      (mbid): mbid is string => Boolean(mbid) && mbid !== artist.mbid,
    );
    if (firstOtherMbid) {
      const targetArtistId = await resolveReparentArtistId(album, artist, [
        firstOtherMbid,
        ...restOtherMbids,
      ]);
      reparentLibraryAlbum(album.id, targetArtistId);
      continue;
    }
    const result = await removeAlbumContents(album, library, deleteFiles);
    if (isLibraryFailure(result)) {
      return {
        success: false,
        code: result.code,
        statusCode: result.statusCode,
        error: result.error,
      };
    }
  }
  clearLibraryManagement("artist", Number(artist.id));
  clearArtistMonitoringExclusions(artist.mbid);
  const remains = !removeLibraryArtistIfEmpty(artist.id);
  logger.info("library", `Removed Aurral artist "${artist.name}"`);
  return { success: true, remains };
}

async function deleteTrackFilesAndExclude(
  id: string,
  library: LibraryCollection,
  track: LibraryTrackRecord,
  filePaths: string[],
): Promise<LibraryDeletion> {
  let committedPaths: string[];
  try {
    committedPaths = await removeLibraryDownloadJobs(library, [track], filePaths);
  } catch (error) {
    const message = asAppError(error)?.message || "Failed to cancel track downloads";
    logger.error("library", `Failed to cancel track downloads: ${message}`);
    return { success: false, code: "download_cancellation_failed", error: message };
  }

  const paths = [...new Set([...filePaths, ...committedPaths])];
  const deleteError = await deleteAurralLibraryFiles(paths);
  if (deleteError) {
    logger.error("library", `Failed to delete Aurral track file: ${deleteError.message}`);
    return { success: false, code: "failed", error: deleteError.message };
  }

  removeLibraryTrackIfNoAvailableMedia(id);
  const artist = library.artists.find((entry) =>
    library.albums.some(
      (album) => album.artistId === entry.id && album.trackIds.includes(track.id),
    ),
  );
  addMonitoringExclusion({
    kind: "track",
    mbid: track.mbid,
    artistMbid: artist?.mbid,
    artistName: artist?.name || track.artistName,
    title: track.title,
  });
  return { success: true };
}

export async function deleteTrack(id: string): Promise<LibraryDeletion> {
  try {
    const library = getLibraryTrack({ trackId: id, availableOnly: false });
    const track = library.tracks.find((entry) => String(entry.id) === String(id));
    if (!track) return { success: false, code: "not_found", error: "Track not found" };

    const hasReadOnlyCopy = track.files.some(
      (file) => file.source === "readonly" && file.available,
    );
    const filePaths = track.files
      .filter(
        (file) => file.source === "aurral" && file.path && (file.available || !hasReadOnlyCopy),
      )
      .map((file) => file.path);
    if (filePaths.length === 0) {
      if (hasReadOnlyCopy) {
        return {
          success: false,
          code: "read_only",
          error: "The track's file is in a read-only folder",
        };
      }
      return { success: false, code: "not_found", error: "Track has no file to delete" };
    }
    return await deleteTrackFilesAndExclude(id, library, track, filePaths);
  } catch (error) {
    const message = asAppError(error)?.message || "Failed to delete track file";
    logger.error("library", `Failed to delete track file: ${message}`);
    return { success: false, code: "failed", error: message };
  }
}
