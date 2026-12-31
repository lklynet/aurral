import path from "node:path";
import { db } from "../config/db-sqlite.ts";
import { verifyAndRepairLibraryRollups } from "../config/library-rollups.ts";
import { asAppError } from "../../lib/errors.ts";
import { isServiceUnavailable } from "../../lib/http.ts";
import type { LibraryArtistsRow, DownloadJobsRow } from "../db/rows.ts";
import { isFlowsPath, resolveDownloadRoot } from "./downloadPaths.ts";
import {
  ChangedFiles,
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
  getLibraryAlbumIsrcs,
  getLibraryAlbumsToList,
  getUnresolvedLibraryArtists,
  getUntaggedLibraryAlbums,
  isLibraryAlbumReleaseGroup,
  noteLibraryAlbumLookup,
  noteLibraryArtistLookup,
  assignLibraryAlbumReleaseGroup,
  removeLibraryMediaFiles,
  removeMissingLibraryMediaFiles,
  reconcileLibraryAlbums,
  storeLibraryAlbumTrackList,
  upsertLibraryArtist,
  type UntaggedLibraryAlbum,
} from "./libraryMediaStore.ts";
import {
  getAlbumByMbid,
  getCachedAlbumByMbid,
  lookupIds,
  resolveAlbumByArtistAndTitle,
} from "./providers/metadataProvider.ts";
import { selectAlbumRelease } from "./providers/metadataRanking.ts";
import type { NormalizedAlbum } from "./providers/metadataMappers.ts";
import { mapWithConcurrency } from "./discovery/helpers.ts";
import { COMBINED_ARTIST_CREDIT_PATTERN, isVariousArtistsCredit } from "../../lib/artistCredit.ts";
import { flowPlaylistConfig } from "./playlists/flowPlaylistConfig.ts";
import { removePlaylistTracksWithoutDownloads } from "./playlists/trackRemoval.ts";
import { isLibrarySearchIndexDirty, rebuildLibrarySearchIndex } from "./librarySearchIndex.ts";
import { rebuildLibraryGenreStats } from "./libraryQueryService.ts";
import { recordCatalogGenres } from "./libraryCatalogGenres.ts";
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

const MAX_SCOPED_JOB_PATHS = 50;
const JOB_METADATA_COLUMNS = `final_path, owner_id, owner_type, artist_name, album_name, track_name,
  artist_mbid, album_mbid, release_mbid, track_mbid, release_year, track_number, disc_number`;

type JobMetadataRow = Pick<
  DownloadJobsRow,
  | "final_path"
  | "owner_id"
  | "owner_type"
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
>;

const allDoneJobMetadataStmt = db.prepare<[], JobMetadataRow>(
  `SELECT ${JOB_METADATA_COLUMNS}
   FROM download_jobs
   WHERE status = 'done' AND final_path IS NOT NULL
   ORDER BY completed_at DESC, created_at DESC`,
);

const exactDoneJobMetadataStmt = db.prepare<[string], JobMetadataRow>(
  `SELECT ${JOB_METADATA_COLUMNS}
   FROM download_jobs INDEXED BY idx_download_jobs_final_path
   WHERE status = 'done' AND final_path IS NOT NULL
     AND final_path IN (SELECT value FROM json_each(?))
   ORDER BY completed_at DESC, created_at DESC`,
);

const folderDoneJobMetadataStmt = db.prepare<[string, string], JobMetadataRow>(
  `SELECT ${JOB_METADATA_COLUMNS}
   FROM download_jobs INDEXED BY idx_download_jobs_final_path
   WHERE status = 'done' AND final_path IS NOT NULL
     AND final_path > ? AND final_path < ?
   ORDER BY completed_at DESC, created_at DESC`,
);

const hasFlowMediaStmt = db.prepare<[], { found: number }>(
  "SELECT 1 AS found FROM library_media_files WHERE source = 'flow' LIMIT 1",
);

function loadDoneJobMetadataRows(changedPaths: string[] | null) {
  if (!Array.isArray(changedPaths)) return allDoneJobMetadataStmt.all();
  const normalized = [...new Set(changedPaths.map((entry) => path.resolve(entry)))];
  if (normalized.length === 0) return [];
  if (normalized.length > MAX_SCOPED_JOB_PATHS) return allDoneJobMetadataStmt.all();
  const rows = [...exactDoneJobMetadataStmt.all(JSON.stringify(normalized))];
  for (const target of normalized) {
    const prefix = target.endsWith(path.sep) ? target : `${target}${path.sep}`;
    const upper = `${prefix.slice(0, -1)}${String.fromCharCode(path.sep.charCodeAt(0) + 1)}`;
    rows.push(...folderDoneJobMetadataStmt.all(prefix, upper));
  }
  return rows;
}

function getJobMetadataByPath(musicRoot: string, changedPaths: string[] | null = null) {
  const rows = loadDoneJobMetadataRows(changedPaths);
  const flowIds = new Set(flowPlaylistConfig.getFlows().map((flow: { id: string }) => flow.id));
  const byPath = new Map<string, JobMetadata>();
  for (const row of rows) {
    const filePath = String(row.final_path || "").trim();
    if (!filePath || byPath.has(path.resolve(filePath))) continue;
    const flowOwned = flowIds.has(String(row.owner_id)) || flowIds.has(String(row.owner_type));
    if (flowOwned && !isFlowsPath(filePath, musicRoot)) continue;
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

function getLibraryFlowPaths(musicRoot: string) {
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
  const paths = new Set(rows.map((row) => path.resolve(String(row.final_path))));
  return [...paths].filter((filePath) => isFlowsPath(filePath, musicRoot));
}

async function syncLibraryFlowFiles(
  musicRoot: string,
  jobMetadataByPath: Map<string, JobMetadata>,
  force: boolean,
  readSince: number | null,
  changedPaths: string[] | null,
  changedFiles: ChangedFiles,
  searchState: { synced: boolean },
  progress: LibraryScanProgressTracker,
): Promise<FolderScan> {
  const targeted = Array.isArray(changedPaths);
  const matchesScope = targeted ? createPathScopeMatcher(changedPaths) : () => true;
  const flowPaths = getLibraryFlowPaths(musicRoot).filter(matchesScope);
  if (targeted && flowPaths.length === 0 && !hasFlowMediaStmt.get()) {
    return skippedScan();
  }
  const scan = await scanMusicRoot({
    rootPath: musicRoot,
    source: "flow",
    filePaths: flowPaths,
    force: force || targeted,
    readSince: force ? readSince : null,
    metadataEnricher: (_metadata, filePath) => jobMetadataByPath.get(path.resolve(filePath)),
    syncSearch: targeted ? true : "auto",
    changedFiles,
    searchState,
    progress: progress.part("flow"),
  });
  const included = new Set(flowPaths);
  const removedPaths = [...getLibraryMediaPaths("flow")].filter(
    (filePath) => matchesScope(filePath) && !included.has(filePath),
  );
  const available = getAvailableLibraryMediaPaths("flow");
  changedFiles.removed(removedPaths.filter((filePath) => available.has(filePath)));
  const removed = removeLibraryMediaFiles("flow", removedPaths);
  return { ...scan, removed, changed: scan.changed || removed > 0 };
}

function collectArtistMbidsFromJobs(
  jobMetadataByPath: Map<string, JobMetadata>,
  paths: string[] | null,
) {
  const candidates = new Set<string>();
  for (const [filePath, metadata] of jobMetadataByPath) {
    if (Array.isArray(paths) && !paths.some((rootPath) => isPathWithin(rootPath, filePath)))
      continue;
    const artistMbid = String(metadata.artistMbid || "").trim();
    if (artistMbid) candidates.add(artistMbid);
  }
  return candidates;
}

async function canonicalizeArtistNames(
  jobMetadataByPath: Map<string, JobMetadata>,
  paths: string[] | null = null,
) {
  let changed = false;
  for (const artistMbid of collectArtistMbidsFromJobs(jobMetadataByPath, paths)) {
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

async function resolveUnmatchedLibraryArtists(retry: boolean) {
  let changed = false;
  for (const artist of getUnresolvedLibraryArtists({ retry })) {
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
    if (!mbid) noteLibraryArtistLookup(artist.id, artist.basis);
    else if (assignLibraryArtistMbid(artist.id, mbid)) changed = true;
  }
  return changed;
}

function holdsMostSongs(album: UntaggedLibraryAlbum, group: NormalizedAlbum) {
  const held = album.files.filter((file) =>
    isLibraryAlbumReleaseGroup({ artistMbid: album.artistMbid, files: [file] }, group),
  );
  return held.length * 2 >= album.files.length;
}

// The catalogue names one album per recording, its best-known one. A song from
// a compilation names another album, so one song never decides.
async function releaseGroupOfMostIsrcs(album: UntaggedLibraryAlbum) {
  const isrcs = getLibraryAlbumIsrcs(album.id);
  if (isrcs.length < 2 || isrcs.length * 2 <= album.files.length) return null;
  const found = await lookupIds(isrcs.map((isrc) => `isrc:${isrc}`));
  const songs = Map.groupBy(found.values(), ({ albumMbid }) => albumMbid);
  for (const [albumMbid, { length }] of songs) {
    if (albumMbid && length >= 2 && length * 2 > album.files.length) return albumMbid;
  }
  return null;
}

// An untagged album of a linked artist takes the release group of its title
// that holds at least half of its songs, or the one most of its songs' ISRCs
// name, so it lists its tracks like a tagged album.
async function matchUntaggedLibraryAlbums(retry: boolean) {
  let changed = false;
  for (const album of getUntaggedLibraryAlbums({ retry })) {
    let releaseGroup;
    try {
      releaseGroup =
        (await resolveAlbumByArtistAndTitle({
          artistName: album.artistName,
          artistMbid: album.artistMbid,
          albumTitle: album.title,
          releaseYear: album.releaseDate,
          holds: async (id) =>
            holdsMostSongs(album, await getAlbumByMbid(id, { withFallbackReleases: true })),
        })) ?? (await releaseGroupOfMostIsrcs(album));
    } catch (error) {
      logProviderUnavailable(
        "Stopped matching untagged albums; metadata provider unavailable",
        error,
      );
      break;
    }
    if (!releaseGroup) noteLibraryAlbumLookup(album.id, album.basis);
    else if (assignLibraryAlbumReleaseGroup(album.id, releaseGroup) != null) changed = true;
  }
  return changed;
}

// Each album with a MusicBrainz release group lists the tracks of the release
// its files come from, again whenever its files change, and from cached
// metadata when only the listing rules changed. A release group
// MusicBrainz does not have, or one that is not the album's, as files tagged
// by a wrong guess carry, lists only the album's files.
async function loadAlbumTrackListMetadata(album: LibraryAlbumToList) {
  const metadata = album.filesChanged
    ? await getAlbumByMbid(album.releaseGroupMbid, { withFallbackReleases: true })
    : await getCachedAlbumByMbid(album.releaseGroupMbid);
  if (
    !album.filesChanged &&
    (!metadata || !metadata.releases.some((release) => release.tracks.length > 0))
  ) {
    return { skip: true as const, metadata: null };
  }
  return { skip: false as const, metadata };
}

function storeAlbumTrackListFromMetadata(
  album: LibraryAlbumToList,
  metadata: NormalizedAlbum | null,
) {
  const validMetadata = metadata && isLibraryAlbumReleaseGroup(album, metadata) ? metadata : null;
  if (validMetadata) {
    recordCatalogGenres("album", album.releaseGroupMbid, validMetadata.genres);
  }
  const chosen = validMetadata
    ? chooseLibraryAlbumRelease(album, validMetadata.releases, selectAlbumRelease(validMetadata))
    : null;
  const release = chosen && { ...chosen, title: chosen.title || validMetadata?.title };
  const artists = new Map<string | null | undefined, string>(
    (metadata?.artists || []).map((artist) => [artist.id, artist.name]),
  );
  const compilation = isVariousArtistsCredit(artists.get(metadata?.artistId), metadata?.artistId);
  return storeLibraryAlbumTrackList(album.id, {
    release,
    basis: album.basis,
    artistNameFor: (track) => (compilation ? artists.get(track.artistId) : null) || null,
  });
}

async function completeLibraryTrackLists() {
  let changed = false;
  let unavailable: unknown = null;
  await mapWithConcurrency(getLibraryAlbumsToList(), 4, async (album: LibraryAlbumToList) => {
    if (unavailable) return;
    let metadata: NormalizedAlbum | null = null;
    try {
      const loaded = await loadAlbumTrackListMetadata(album);
      if (loaded.skip) return;
      metadata = loaded.metadata;
    } catch (error) {
      if (asAppError(error)?.response?.status !== 404) {
        unavailable ??= error;
        return;
      }
    }
    if (storeAlbumTrackListFromMetadata(album, metadata)) changed = true;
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
    readSince,
    isExcluded,
    changedFiles,
    searchState,
    progress,
  }: {
    within: string | null;
    changedPaths: string[] | null;
    force: boolean;
    readSince: number | null;
    isExcluded: ReturnType<typeof createLibraryScanExclusion>;
    changedFiles: ChangedFiles;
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
          readSince,
          source: "readonly",
          syncSearch: Array.isArray(changedPaths) ? true : "auto",
          isExcluded,
          changedFiles,
          searchState,
          progressFor: (rootPath) => progress.part(`readonly:${rootPath}`),
        })
      : skippedScan();
  if (Array.isArray(changedPaths) || within) return scan;
  const leftPaths = [...getLibraryMediaPaths("readonly")].filter(
    (filePath) => !roots.some((root) => isPathWithin(root, filePath)) || isExcluded(filePath),
  );
  const removed = removeMissingLibraryMediaFiles("readonly", leftPaths);
  changedFiles.removed(removed);
  if (removed.length > 0) reconcileLibraryAlbums();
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
    const total =
      counted >= 0 ? (counts[counted] ?? 0) : indexedFileCount(folder.source, folder.rootPath);
    progress.part(folder.key).total(total);
  }
}

export const LIBRARY_INDEX_FINISHING_STEPS = 5;

const skippedScan = () => ({
  skipped: true,
  filesSeen: 0,
  filesIndexed: 0,
  filesFailed: 0,
  changed: false,
});

async function prepareScanProgress(
  progress: LibraryScanProgressTracker,
  musicRoot: string,
  readOnlyRoots: string[],
  readOnlyWithin: string | null,
  libraryExclusion: ReturnType<typeof createLibraryScanExclusion>,
  readOnlyExclusion: ReturnType<typeof createLibraryScanExclusion>,
) {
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
  progress.part("flow").total(getLibraryFlowPaths(musicRoot).length);
}

async function scanLocalLibraryFolder(
  musicRoot: string,
  localPaths: string[],
  targeted: boolean,
  force: boolean,
  readSince: number | null,
  jobMetadataByPath: Map<string, JobMetadata>,
  libraryExclusion: ReturnType<typeof createLibraryScanExclusion>,
  changedFiles: ChangedFiles,
  searchState: { synced: boolean },
  progress: LibraryScanProgressTracker,
) {
  if (targeted && localPaths.length === 0) return skippedScan();
  return scanMusicRoot({
    rootPath: musicRoot,
    source: "aurral",
    changedPaths: targeted ? localPaths : null,
    force,
    readSince,
    metadataEnricher: (_metadata, filePath) => jobMetadataByPath.get(path.resolve(filePath)),
    syncSearch: targeted ? true : "auto",
    isExcluded: libraryExclusion,
    changedFiles,
    searchState,
    progress: progress.part("aurral"),
  });
}

async function scanReadOnlyWithRecovery(
  readOnlyRoots: string[],
  options: Parameters<typeof scanReadOnlyFolders>[1],
) {
  try {
    return { scan: await scanReadOnlyFolders(readOnlyRoots, options), failed: false };
  } catch (error) {
    const message = asAppError(error)?.message || String(error);
    logger.error("library", "Read-only folder scan failed", { message });
    return { scan: { ...skippedScan(), skipped: false, error: message }, failed: true };
  }
}

async function runPostScanReconciliation(
  targeted: boolean,
  force: boolean,
  progress: LibraryScanProgressTracker,
) {
  const artistsResolved = await resolveUnmatchedLibraryArtists(force);
  progress.step();
  const albumsMatched = await matchUntaggedLibraryAlbums(force);
  progress.step();
  const tracksListed = await completeLibraryTrackLists();
  if (tracksListed) reconcileLibraryAlbums();
  progress.step();
  if (!targeted) {
    await removePlaylistTracksWithoutDownloads().catch((error) => {
      logger.warn("library", "Could not remove missing tracks from playlists", {
        message: asAppError(error)?.message || String(error),
      });
    });
  }
  progress.step();
  return artistsResolved || albumsMatched || tracksListed;
}

type ConfiguredLibraryScanOptions = LibraryScanRequest & {
  musicRoot?: string;
  changedFiles?: ChangedFiles;
  progress?: LibraryScanProgressTracker;
  // See scanMusicRoot.
  readSince?: number | null;
  // An earlier attempt stopped partway, so its changes may be missing from
  // the search index and genre stats.
  resumed?: boolean;
  onFilesIndexed?: () => void;
};

type ResolvedScanContext = {
  musicRoot: string;
  changedPaths: string[] | null;
  targeted: boolean;
  localPaths: string[];
  force: boolean;
  readSince: number | null;
  resumed: boolean;
  changedFiles: ChangedFiles;
  progress: LibraryScanProgressTracker;
  jobMetadataByPath: Map<string, JobMetadata>;
  readOnlyRoots: string[];
  readOnlyWithin: string | null;
  libraryExclusion: ReturnType<typeof createLibraryScanExclusion>;
  readOnlyExclusion: ReturnType<typeof createLibraryScanExclusion>;
  searchState: { synced: boolean };
};

function buildScanContext(options: ConfiguredLibraryScanOptions): ResolvedScanContext {
  const musicRoot = options.musicRoot ?? resolveDownloadRoot();
  const includeReadOnly = options.includeReadOnly ?? true;
  const changedPaths = options.changedPaths ?? null;
  const targeted = Array.isArray(changedPaths);
  const readOnlyRoots = readOnlyFolderPaths();
  const folders = { downloadRoot: musicRoot, readOnlyRoots };
  const resumed = options.resumed ?? false;
  return {
    musicRoot,
    changedPaths,
    targeted,
    localPaths: pathsWithin(musicRoot, changedPaths),
    force: options.force ?? false,
    readSince: options.readSince ?? null,
    resumed,
    changedFiles: options.changedFiles ?? new ChangedFiles(),
    progress: options.progress ?? untrackedLibraryScan,
    jobMetadataByPath: getJobMetadataByPath(musicRoot, changedPaths),
    readOnlyRoots,
    readOnlyWithin: targeted || includeReadOnly ? null : musicRoot,
    libraryExclusion: createLibraryScanExclusion("aurral", folders),
    readOnlyExclusion: createLibraryScanExclusion("readonly", folders),
    searchState: { synced: !resumed },
  };
}

async function scanLocalAndFlow(ctx: ResolvedScanContext) {
  const local = await scanLocalLibraryFolder(
    ctx.musicRoot,
    ctx.localPaths,
    ctx.targeted,
    ctx.force,
    ctx.readSince,
    ctx.jobMetadataByPath,
    ctx.libraryExclusion,
    ctx.changedFiles,
    ctx.searchState,
    ctx.progress,
  );
  if (ctx.targeted && ctx.localPaths.length === 0) {
    return { local, flow: skippedScan() };
  }
  const flow = await syncLibraryFlowFiles(
    ctx.musicRoot,
    ctx.jobMetadataByPath,
    ctx.force,
    ctx.readSince,
    ctx.targeted ? ctx.localPaths : null,
    ctx.changedFiles,
    ctx.searchState,
    ctx.progress,
  );
  return { local, flow };
}

type ScanDerivedState = {
  scanFailed: boolean;
  metadataChanged: boolean;
  local: FolderScan | undefined;
  readOnly: FolderScan;
  flow: FolderScan;
};

function hasScanChanges(ctx: ResolvedScanContext, state: ScanDerivedState) {
  return Boolean(
    state.scanFailed ||
    ctx.resumed ||
    state.metadataChanged ||
    state.local?.changed ||
    state.readOnly.changed ||
    state.flow.changed,
  );
}

function finalizeLibraryDerivedIndexes(ctx: ResolvedScanContext, state: ScanDerivedState) {
  const anyChanged = hasScanChanges(ctx, state);
  const searchIndexDirty = isLibrarySearchIndexDirty();
  if (anyChanged || searchIndexDirty) {
    if (state.scanFailed || !ctx.searchState.synced || searchIndexDirty) {
      rebuildLibrarySearchIndex();
    }
    if (anyChanged && !ctx.targeted) rebuildLibraryGenreStats();
  }
  if (!ctx.targeted) verifyAndRepairLibraryRollups(db, { full: true });
}

async function reconcileScannedLibrary(ctx: ResolvedScanContext) {
  let metadataChanged = false;
  const localPaths = ctx.targeted ? ctx.localPaths : null;
  if (
    (!ctx.targeted || ctx.localPaths.length > 0) &&
    (await canonicalizeArtistNames(ctx.jobMetadataByPath, localPaths))
  ) {
    metadataChanged = true;
  }
  if (await runPostScanReconciliation(ctx.targeted, ctx.force, ctx.progress)) {
    metadataChanged = true;
  }
  return metadataChanged;
}

export async function scanConfiguredLibrary(options: ConfiguredLibraryScanOptions = {}) {
  const ctx = buildScanContext(options);
  const state = {
    local: undefined as FolderScan | undefined,
    flow: skippedScan() as FolderScan,
    readOnly: skippedScan() as FolderScan,
    scanFailed: false,
    metadataChanged: false,
  };
  try {
    if (!ctx.targeted && ctx.progress !== untrackedLibraryScan) {
      await prepareScanProgress(
        ctx.progress,
        ctx.musicRoot,
        ctx.readOnlyRoots,
        ctx.readOnlyWithin,
        ctx.libraryExclusion,
        ctx.readOnlyExclusion,
      );
    }
    const localResult = await scanLocalAndFlow(ctx);
    state.local = localResult.local;
    state.flow = localResult.flow;

    const readOnlyResult = await scanReadOnlyWithRecovery(ctx.readOnlyRoots, {
      within: ctx.readOnlyWithin,
      changedPaths: ctx.targeted ? ctx.changedPaths : null,
      force: ctx.force,
      readSince: ctx.readSince,
      isExcluded: ctx.readOnlyExclusion,
      changedFiles: ctx.changedFiles,
      searchState: ctx.searchState,
      progress: ctx.progress,
    });
    state.readOnly = readOnlyResult.scan;
    if (readOnlyResult.failed) state.scanFailed = true;
    if (ctx.targeted && !state.scanFailed && ctx.changedFiles.size > 0) {
      options.onFilesIndexed?.();
    }
    state.metadataChanged = await reconcileScannedLibrary(ctx);
  } catch (error) {
    state.scanFailed = true;
    throw error;
  } finally {
    finalizeLibraryDerivedIndexes(ctx, state);
  }
  ctx.progress.step();
  return {
    local: state.local,
    readOnly: state.readOnly,
    flow: state.flow,
    metadataResolved: state.metadataChanged,
  };
}
