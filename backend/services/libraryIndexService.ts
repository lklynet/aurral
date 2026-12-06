import path from "node:path";
import { db } from "../config/db-sqlite.ts";
import { asAppError } from "../../lib/errors.ts";
import { isServiceUnavailable } from "../../lib/http.ts";
import type { LibraryArtistsRow, DownloadJobsRow } from "../db/rows.ts";
import { resolveDownloadRoot } from "./downloadPaths.ts";
import {
  countAudioFiles,
  createPathScopeMatcher,
  scanMusicRoot,
  scanMusicRoots,
} from "./libraryFileScanner.ts";
import {
  assignLibraryArtistMbid,
  getAvailableLibraryMediaPaths,
  getLibraryMediaPaths,
  chooseLibraryAlbumRelease,
  getLibraryAlbumIdsForMediaScopes,
  getLibraryAlbumsToList,
  getUnresolvedLibraryArtists,
  getUntaggedLibraryAlbums,
  isLibraryAlbumReleaseGroup,
  noteLibraryAlbumLookup,
  assignLibraryAlbumReleaseGroup,
  removeLibraryMediaFiles,
  removeMissingLibraryMediaFiles,
  reconcileLibraryAlbums,
  reconcileLibraryAlbumTrackCopies,
  storeLibraryAlbumTrackList,
  upsertLibraryArtist,
  type UntaggedLibraryAlbum,
} from "./libraryMediaStore.ts";
import {
  getAlbumByMbid,
  getCachedAlbumByMbid,
  resolveAlbumByArtistAndTitle,
} from "./providers/metadataProvider.ts";
import { selectAlbumRelease } from "./providers/metadataRanking.ts";
import type { NormalizedAlbum } from "./providers/metadataMappers.ts";
import { mapWithConcurrency } from "./discovery/helpers.ts";
import { COMBINED_ARTIST_CREDIT_PATTERN, isVariousArtistsCredit } from "../../lib/artistCredit.ts";
import { flowPlaylistConfig } from "./playlists/flowPlaylistConfig.ts";
import { removePlaylistTracksWithoutDownloads } from "./playlists/trackRemoval.ts";
import { rebuildLibrarySearchIndex } from "./librarySearchIndex.ts";
import { rebuildLibraryGenreStats } from "./libraryQueryService.ts";
import type { LibraryScanRequest } from "./libraryScanRequest.ts";
import { musicbrainzGetArtistNameByMbid } from "./apiClients/index.ts";
import { matchLibraryArtist } from "./artistMatch.ts";
import { logger } from "./logger.ts";
import { untrackedLibraryScan, type LibraryScanProgressTracker } from "./libraryScanProgress.ts";
import { createLibraryScanExclusion, readOnlyFolderPaths, isPathWithin } from "./libraryFolders.ts";

interface JobMetadata {
  artistName: string;
  albumName: string | null;
  trackName: string;
  artistMbid: string | null;
  albumMbid: string | null;
  releaseMbid: string | null;
  trackMbid: string | null;
  releaseYear: string | null;
  trackNumber: number | null;
  discNumber: number | null;
}

type LibraryAlbumToList = ReturnType<typeof getLibraryAlbumsToList>[number];

type FolderScan = {
  skipped?: boolean;
  error?: string;
  filesSeen?: number;
  filesIndexed?: number;
  filesFailed?: number;
  rootsMissed?: number;
  changed?: boolean;
  removed?: number;
};

function getJobMetadataByPath() {
  const rows = db
    .prepare<
      [],
      Pick<
        DownloadJobsRow,
        | "final_path"
        | "artist_name"
        | "album_name"
        | "track_name"
        | "artist_mbid"
        | "album_mbid"
        | "release_mbid"
        | "track_mbid"
        | "release_year"
        | "track_number"
        | "disc_number"
      >
    >(
      `SELECT final_path, artist_name, album_name, track_name,
        artist_mbid, album_mbid, release_mbid, track_mbid, release_year, track_number, disc_number
       FROM download_jobs
       WHERE status = 'done' AND final_path IS NOT NULL
       ORDER BY completed_at DESC, created_at DESC`,
    )
    .all();
  const byPath = new Map<string, JobMetadata>();
  for (const row of rows) {
    const filePath = String(row.final_path || "").trim();
    if (!filePath || byPath.has(path.resolve(filePath))) continue;
    byPath.set(path.resolve(filePath), {
      artistName: row.artist_name,
      albumName: row.album_name,
      trackName: row.track_name,
      artistMbid: row.artist_mbid,
      albumMbid: row.album_mbid,
      releaseMbid: row.release_mbid,
      trackMbid: row.track_mbid,
      releaseYear: row.release_year,
      trackNumber: row.track_number,
      discNumber: row.disc_number,
    });
  }
  return byPath;
}

function getLibraryFlowPaths() {
  const flowIds = flowPlaylistConfig
    .getFlows()
    .filter((flow: { showInLibrary?: boolean }) => flow.showInLibrary === true)
    .map((flow: { id: string }) => flow.id);
  if (flowIds.length === 0) return [];
  const placeholders = flowIds.map(() => "?").join(",");
  const rows = db
    .prepare<string[], Pick<DownloadJobsRow, "final_path">>(
      `SELECT DISTINCT final_path
       FROM download_jobs
       WHERE status = 'done' AND final_path IS NOT NULL
         AND (owner_id IN (${placeholders}) OR owner_type IN (${placeholders}))`,
    )
    .all(...flowIds, ...flowIds);
  return [...new Set(rows.map((row) => path.resolve(String(row.final_path))))];
}

async function syncLibraryFlowFiles(
  musicRoot: string,
  jobMetadataByPath: Map<string, JobMetadata>,
  force: boolean,
  changedPaths: string[] | null,
  changedFiles: Set<string>,
  mergedAlbumIds: Set<number>,
  reconciledAlbumIds: Set<number>,
  searchState: { synced: boolean },
  progress: LibraryScanProgressTracker,
): Promise<FolderScan> {
  const targeted = Array.isArray(changedPaths);
  const matchesScope = targeted ? createPathScopeMatcher(changedPaths) : () => true;
  const flowPaths = pathsWithin(musicRoot, getLibraryFlowPaths()).filter(matchesScope);
  const scan = await scanMusicRoot({
    rootPath: musicRoot,
    source: "flow",
    filePaths: flowPaths,
    force: force || targeted,
    metadataEnricher: (_metadata, filePath) => jobMetadataByPath.get(path.resolve(filePath)),
    syncSearch: targeted ? true : "auto",
    changedFiles,
    mergedAlbumIds,
    reconciledAlbumIds,
    searchState,
    progress: progress.part("flow"),
  });
  const included = new Set(flowPaths);
  const removedPaths = [...getLibraryMediaPaths("flow")].filter(
    (filePath) => matchesScope(filePath) && !included.has(filePath),
  );
  const available = getAvailableLibraryMediaPaths("flow");
  for (const filePath of removedPaths) if (available.has(filePath)) changedFiles.add(filePath);
  const removed = removeLibraryMediaFiles("flow", removedPaths);
  return { ...scan, removed, changed: scan.changed || removed > 0 };
}

async function canonicalizeArtistNames(
  jobMetadataByPath: Map<string, JobMetadata>,
  paths: string[] | null = null,
) {
  const candidates = new Set<string>();
  for (const [filePath, metadata] of jobMetadataByPath) {
    if (Array.isArray(paths) && !paths.some((rootPath) => isPathWithin(rootPath, filePath)))
      continue;
    const artistMbid = String(metadata?.artistMbid || "").trim();
    if (!artistMbid || candidates.has(artistMbid)) continue;
    candidates.add(artistMbid);
  }

  let changed = false;
  for (const artistMbid of candidates) {
    const existing = db
      .prepare<[string], Pick<LibraryArtistsRow, "id" | "identity_key" | "name">>(
        "SELECT id, identity_key, name FROM library_artists WHERE mbid = ?",
      )
      .get(artistMbid);
    if (!existing || !COMBINED_ARTIST_CREDIT_PATTERN.test(existing.name)) continue;
    const artistName = await musicbrainzGetArtistNameByMbid(artistMbid).catch(() => null);
    if (!artistName || artistName === existing.name) continue;
    upsertLibraryArtist({
      identityKey: existing.identity_key,
      mbid: artistMbid,
      name: artistName,
      overwriteName: true,
    });
    changed = true;
  }
  return changed;
}

function logProviderUnavailable(message: string, error: unknown) {
  logger[isServiceUnavailable(error) ? "info" : "warn"]("library", message, {
    message: asAppError(error)?.message || String(error),
  });
}

async function resolveUnmatchedLibraryArtists() {
  let changed = false;
  for (const artist of getUnresolvedLibraryArtists()) {
    let mbid;
    try {
      mbid = await matchLibraryArtist(artist.name, artist.albums);
    } catch (error) {
      logProviderUnavailable(
        "Stopped matching unmatched artists; metadata provider unavailable",
        error,
      );
      break;
    }
    if (mbid && assignLibraryArtistMbid(artist.id, mbid)) changed = true;
  }
  return changed;
}

function holdsMostSongs(album: UntaggedLibraryAlbum, group: NormalizedAlbum) {
  const held = album.files.filter((file) =>
    isLibraryAlbumReleaseGroup({ artistMbid: album.artistMbid, files: [file] }, group),
  );
  return held.length * 2 >= album.files.length;
}

// An untagged album of a linked artist takes the release group of its title
// that holds at least half of its songs, so it lists its tracks like a tagged
// album.
async function matchUntaggedLibraryAlbums(retry: boolean) {
  const matchedAlbumIds: number[] = [];
  for (const album of getUntaggedLibraryAlbums({ retry })) {
    let releaseGroup;
    try {
      releaseGroup = await resolveAlbumByArtistAndTitle({
        artistName: album.artistName,
        artistMbid: album.artistMbid,
        albumTitle: album.title,
        releaseYear: album.releaseDate,
        holds: async (id) =>
          holdsMostSongs(album, await getAlbumByMbid(id, { withFallbackReleases: true })),
      });
    } catch (error) {
      logProviderUnavailable(
        "Stopped matching untagged albums; metadata provider unavailable",
        error,
      );
      break;
    }
    if (!releaseGroup) {
      noteLibraryAlbumLookup(album.id, album.basis);
    } else {
      const matchedAlbumId = assignLibraryAlbumReleaseGroup(album.id, releaseGroup);
      if (matchedAlbumId != null) matchedAlbumIds.push(matchedAlbumId);
    }
  }
  return matchedAlbumIds;
}

// Each album with a MusicBrainz release group lists the tracks of the release
// its files come from, again whenever its files change, and from cached
// metadata when only the listing rules changed. A release group
// MusicBrainz does not have, or one that is not the album's, as files tagged
// by a wrong guess carry, lists only the album's files.
async function completeLibraryTrackLists(albumIds: Iterable<number> | null = null) {
  let changed = false;
  let unavailable: unknown = null;
  const albums = getLibraryAlbumsToList(albumIds);
  await mapWithConcurrency(albums, 4, async (album: LibraryAlbumToList) => {
    if (unavailable) return;
    let metadata = null;
    try {
      metadata = album.filesChanged
        ? await getAlbumByMbid(album.releaseGroupMbid, { withFallbackReleases: true })
        : await getCachedAlbumByMbid(album.releaseGroupMbid);
      if (
        !album.filesChanged &&
        (!metadata || !metadata.releases.some((release) => release.tracks.length > 0))
      ) {
        return;
      }
    } catch (error) {
      const failure = asAppError(error);
      if (failure?.response?.status !== 404) {
        unavailable ??= error;
        return;
      }
    }
    const chosen =
      metadata && isLibraryAlbumReleaseGroup(album, metadata)
        ? chooseLibraryAlbumRelease(album, metadata.releases, selectAlbumRelease(metadata))
        : null;
    const release = chosen && { ...chosen, title: chosen.title || metadata?.title };
    const artists = new Map<string | null | undefined, string>(
      (metadata?.artists || []).map((artist) => [artist.id, artist.name]),
    );
    const compilation = isVariousArtistsCredit(artists.get(metadata?.artistId), metadata?.artistId);
    if (
      storeLibraryAlbumTrackList(album.id, {
        release,
        basis: album.basis,
        artistNameFor: (track) => (compilation ? artists.get(track.artistId) : null) || null,
      })
    )
      changed = true;
  });
  if (unavailable) {
    logProviderUnavailable(
      "Stopped listing album tracks; metadata provider unavailable",
      unavailable,
    );
  }
  return changed;
}

function pathsWithin(rootPath: string, paths: string[] | null | undefined) {
  return (Array.isArray(paths) ? paths : []).filter((candidatePath) =>
    isPathWithin(rootPath, candidatePath),
  );
}

// A scan kept to the Library folder still covers the read-only folders inside
// it. A folder that left the list takes its music out of the Library on the
// next scan of every folder. Its files stay on disk.
async function scanReadOnlyFolders(
  roots: string[],
  {
    within,
    changedPaths,
    force,
    isExcluded,
    changedFiles,
    mergedAlbumIds,
    reconciledAlbumIds,
    searchState,
    progress,
  }: {
    within: string | null;
    changedPaths: string[] | null;
    force: boolean;
    isExcluded: ReturnType<typeof createLibraryScanExclusion>;
    changedFiles: Set<string>;
    mergedAlbumIds: Set<number>;
    reconciledAlbumIds: Set<number>;
    searchState: { synced: boolean };
    progress: LibraryScanProgressTracker;
  },
): Promise<FolderScan> {
  const scanned = readOnlyRootsScanned(roots, within);
  const scan =
    scanned.length > 0
      ? await scanMusicRoots({
          rootPaths: scanned,
          changedPaths,
          force,
          source: "readonly",
          syncSearch: Array.isArray(changedPaths) ? true : "auto",
          isExcluded,
          changedFiles,
          mergedAlbumIds,
          reconciledAlbumIds,
          searchState,
          progressFor: (rootPath) => progress.part(`readonly:${rootPath}`),
        })
      : skippedScan();
  if (Array.isArray(changedPaths) || within) return scan;
  const leftPaths = [...getLibraryMediaPaths("readonly")].filter(
    (filePath) => !roots.some((root) => isPathWithin(root, filePath)) || isExcluded(filePath),
  );
  const removed = removeMissingLibraryMediaFiles("readonly", leftPaths);
  for (const filePath of removed) changedFiles.add(filePath);
  if (removed.length > 0) reconcileLibraryAlbums(reconciledAlbumIds);
  return { ...scan, changed: scan.changed || removed.length > 0 };
}

const readOnlyRootsScanned = (roots: string[], within: string | null) =>
  within ? roots.filter((root) => isPathWithin(within, root)) : roots;

const completedScanStmt = db.prepare<[string, string], { done: 1 }>(
  `SELECT 1 AS done FROM library_scan_runs
   WHERE status = 'complete' AND source = ? AND root_path = ? LIMIT 1`,
);
const indexedFileCountStmt = db.prepare<[string, string, string], { count: number }>(
  `SELECT COUNT(*) AS count FROM library_media_files
   WHERE source = ? AND available = 1 AND path > ? AND path < ?`,
);

const indexedFileCount = (source: string, rootPath: string) =>
  indexedFileCountStmt.get(
    source,
    rootPath + path.sep,
    rootPath + String.fromCharCode(path.sep.charCodeAt(0) + 1),
  )?.count ?? 0;

// A folder scanned before expects the files the index holds for it. A folder
// never scanned to the end is counted first, so the first scan has a total too.
async function expectScanTotals(
  progress: LibraryScanProgressTracker,
  folders: {
    key: string;
    source: string;
    rootPath: string;
    isExcluded: (filePath: string) => boolean;
  }[],
) {
  const unscanned = folders.filter(
    (folder) => !completedScanStmt.get(folder.source, folder.rootPath),
  );
  const counts = unscanned.length > 0 ? await countAudioFiles(unscanned, progress.counted) : [];
  for (const folder of folders) {
    const counted = unscanned.indexOf(folder);
    progress
      .part(folder.key)
      .total(counted >= 0 ? counts[counted]! : indexedFileCount(folder.source, folder.rootPath));
  }
}

export const LIBRARY_INDEX_FINISHING_STEPS = 5;

const SCAN_MEDIA_SOURCES = ["aurral", "readonly", "flow"] as const;

const skippedScan = () => ({
  skipped: true,
  filesSeen: 0,
  filesIndexed: 0,
  filesFailed: 0,
  changed: false,
});

export async function scanConfiguredLibrary({
  musicRoot = resolveDownloadRoot(),
  includeReadOnly = true,
  changedPaths = null,
  force = false,
  changedFiles = new Set(),
  progress = untrackedLibraryScan,
}: LibraryScanRequest & {
  musicRoot?: string;
  changedFiles?: Set<string>;
  progress?: LibraryScanProgressTracker;
} = {}) {
  const jobMetadataByPath = getJobMetadataByPath();
  const targeted = Array.isArray(changedPaths);
  const albumIdsToList = targeted
    ? getLibraryAlbumIdsForMediaScopes(changedPaths, SCAN_MEDIA_SOURCES)
    : null;
  const mergedAlbumIds = new Set<number>();
  const reconciledAlbumIds = new Set<number>();
  const localPaths = pathsWithin(musicRoot, changedPaths);
  let local: FolderScan | undefined;
  let flow: FolderScan = skippedScan();
  let readOnly: FolderScan = skippedScan();
  let scanFailed = false;
  let artistsResolved = false;
  let albumsMatched = false;
  let tracksListed = false;
  const searchState = { synced: true };
  const readOnlyRoots = readOnlyFolderPaths();
  const folders = { downloadRoot: musicRoot, readOnlyRoots };
  const libraryExclusion = createLibraryScanExclusion("aurral", folders);
  const readOnlyExclusion = createLibraryScanExclusion("readonly", folders);
  const readOnlyWithin = targeted || includeReadOnly ? null : musicRoot;
  try {
    if (!targeted && progress !== untrackedLibraryScan) {
      await expectScanTotals(progress, [
        {
          key: "aurral",
          source: "aurral",
          rootPath: path.resolve(musicRoot),
          isExcluded: libraryExclusion,
        },
        ...[
          ...new Set(
            readOnlyRootsScanned(readOnlyRoots, readOnlyWithin).map((root) => path.resolve(root)),
          ),
        ].map((rootPath) => ({
          key: `readonly:${rootPath}`,
          source: "readonly",
          rootPath,
          isExcluded: readOnlyExclusion,
        })),
      ]);
      progress.part("flow").total(pathsWithin(musicRoot, getLibraryFlowPaths()).length);
    }
    local =
      targeted && localPaths.length === 0
        ? skippedScan()
        : await scanMusicRoot({
            rootPath: musicRoot,
            source: "aurral",
            changedPaths: targeted ? localPaths : null,
            force,
            metadataEnricher: (_metadata, filePath) =>
              jobMetadataByPath.get(path.resolve(filePath)),
            syncSearch: targeted ? true : "auto",
            isExcluded: libraryExclusion,
            changedFiles,
            mergedAlbumIds,
            reconciledAlbumIds,
            searchState,
            progress: progress.part("aurral"),
          });
    if (!targeted || localPaths.length > 0) {
      flow = await syncLibraryFlowFiles(
        musicRoot,
        jobMetadataByPath,
        force,
        targeted ? localPaths : null,
        changedFiles,
        mergedAlbumIds,
        reconciledAlbumIds,
        searchState,
        progress,
      );
    }
    if (!targeted || localPaths.length > 0) {
      artistsResolved =
        (await canonicalizeArtistNames(jobMetadataByPath, targeted ? localPaths : null)) ||
        artistsResolved;
    }
    try {
      readOnly = await scanReadOnlyFolders(readOnlyRoots, {
        within: readOnlyWithin,
        changedPaths: targeted ? changedPaths : null,
        force,
        isExcluded: readOnlyExclusion,
        changedFiles,
        mergedAlbumIds,
        reconciledAlbumIds,
        searchState,
        progress,
      });
    } catch (error) {
      scanFailed = true;
      const failure = asAppError(error);
      logger.error("library", "Read-only folder scan failed", {
        message: failure?.message || String(error),
      });
      readOnly = { ...skippedScan(), skipped: false, error: failure?.message || String(error) };
    }
    artistsResolved = (await resolveUnmatchedLibraryArtists()) || artistsResolved;
    progress.step();
    const matchedAlbumIds = await matchUntaggedLibraryAlbums(force);
    albumsMatched = matchedAlbumIds.length > 0;
    progress.step();
    if (albumIdsToList !== null) {
      for (const albumId of matchedAlbumIds) albumIdsToList.add(albumId);
      for (const albumId of mergedAlbumIds) albumIdsToList.add(albumId);
      for (const albumId of reconciledAlbumIds) albumIdsToList.add(albumId);
      // Scan-time album merges can move files that were already current, so the
      // request paths need reading again after scanning as well as the changed files.
      for (const albumId of getLibraryAlbumIdsForMediaScopes(
        [...(changedPaths || []), ...changedFiles],
        SCAN_MEDIA_SOURCES,
      )) {
        albumIdsToList.add(albumId);
      }
    }
    tracksListed = await completeLibraryTrackLists(albumIdsToList);
    if (tracksListed) {
      const followUpAlbumIds = new Set<number>();
      reconcileLibraryAlbums(followUpAlbumIds);
      if (albumIdsToList !== null && followUpAlbumIds.size > 0) {
        tracksListed = (await completeLibraryTrackLists(followUpAlbumIds)) || tracksListed;
        reconcileLibraryAlbumTrackCopies(followUpAlbumIds);
      }
    }
    progress.step();
    if (!targeted) {
      await removePlaylistTracksWithoutDownloads().catch((error) => {
        logger.warn("library", "Could not remove missing tracks from playlists", {
          message: asAppError(error)?.message || String(error),
        });
      });
    }
    progress.step();
  } catch (error) {
    scanFailed = true;
    throw error;
  } finally {
    if (
      scanFailed ||
      artistsResolved ||
      albumsMatched ||
      tracksListed ||
      local?.changed ||
      readOnly?.changed ||
      flow?.changed
    ) {
      if (scanFailed || !searchState.synced) rebuildLibrarySearchIndex();
      if (!targeted) rebuildLibraryGenreStats();
    }
  }
  progress.step();
  return { local, readOnly, flow };
}
