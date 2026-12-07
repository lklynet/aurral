import fs from "fs/promises";
import path from "path";
import type { ICommonTagsResult, IFormat, IOptions } from "music-metadata";
import { parseFile } from "./musicMetadata.ts";
import { db } from "../config/db-sqlite.ts";
import { flowPlaylistConfig } from "./playlists/flowPlaylistConfig.ts";
import { readRawLibraryMetadata } from "./libraryMetadata.ts";
import { asAppError } from "../../lib/errors.ts";
import type { LibraryAlbumsRow, LibraryTracksRow } from "../db/rows.ts";
import { isUnknownTitle } from "./trackMatching/titleText.ts";
import {
  buildFallbackIdentityKey,
  buildIdentityKey,
  findLibraryAlbumByArtistTitle,
  findLibraryAlbumByReleaseMbid,
  findLibraryAlbumTrack,
  findLegacyKeyedLibraryFiles,
  findHandMatchedLibraryAlbum,
  followLibraryFileIdentity,
  getLibraryMediaFile,
  getLibraryMediaFileStates,
  getAvailableLibraryMediaPaths,
  hasLibraryArtistByKey,
  linkLibraryAlbumTrack,
  libraryMediaFilesReadSince,
  markLibraryMediaFilesRead,
  markLibraryMediaFilesUnavailable,
  mergeReleaseKeyedLibraryAlbums,
  reconcileLibraryAlbums,
  releaseLibraryFileRows,
  removeMissingLibraryMediaFiles,
  resetLibraryScanArtistCache,
  setLibraryAlbumCredits,
  splitLegacyKeyedLibraryRows,
  upsertLibraryAlbum,
  upsertLibraryArtist,
  upsertLibraryMediaFile,
  upsertLibraryTrack,
  withLibraryScan,
  type LibraryMediaFileState,
} from "./libraryMediaStore.ts";
import { mapWithConcurrency } from "./discovery/helpers.ts";
import { getLibraryManagementEntry, setLibraryManagement } from "./libraryManagementStore.ts";
import {
  readAurralIdentity,
  type AurralIdentity,
  type DownloadTrackFields,
  withJobRelease,
} from "./downloadUtils.ts";
import { logger, safeLogDiagnostic } from "./logger.ts";
import { isPathWithin } from "./libraryFolders.ts";
import type { LibraryScanPart } from "./libraryScanProgress.ts";
import { yearFirstReleaseDate } from "../../lib/releaseDate.ts";
import {
  artistMbidsFromTag,
  artistNames,
  COMBINED_ARTIST_CREDIT_PATTERN,
  splitCreditNameForMbidCount,
  tagValues,
  trackArtistCreditFromTags,
  VARIOUS_ARTISTS_MBID,
  isVariousArtistsCredit,
} from "../../lib/artistCredit.ts";

type ScannedMetadata = {
  common?: Partial<ICommonTagsResult>;
  format?: Partial<IFormat>;
};

type MetadataEnrichment = DownloadTrackFields | null | undefined;

type MetadataEnricher = (
  metadata: ScannedMetadata,
  filePath: string,
) => MetadataEnrichment | Promise<MetadataEnrichment>;

type ScanOptions = {
  rootPath: string;
  source?: string;
  filePaths?: string[] | null;
  changedPaths?: string[] | null;
  force?: boolean;
  // A forced scan resuming a full rescan that began after this scan run: it
  // skips an unchanged file a scan since then read.
  readSince?: number | null;
  metadataReader?: (filePath: string, options: IOptions) => Promise<ScannedMetadata>;
  metadataEnricher?: MetadataEnricher | null;
  syncSearch?: boolean | "auto";
  isExcluded?: (filePath: string) => boolean;
  changedFiles?: ChangedFiles;
  existingStates?: Map<string, LibraryMediaFileState> | null;
  searchState?: { synced: boolean };
  progress?: LibraryScanPart;
};

const WALK_CONCURRENCY = 16;
const STAT_CONCURRENCY = 16;
const PARSE_CONCURRENCY = 6;
const WRITE_BATCH_SIZE = 25;
const INCREMENTAL_SEARCH_LIMIT = 250;
// Unchanged files a full rescan read are recorded 500 at a time, a quarter of
// the cost of recording each write of 25, or every 5 seconds on a slow drive.
// A rescan cut short reads at most that many of them again.
const READ_MARK_BATCH_SIZE = 500;
const READ_MARK_INTERVAL_MS = 5000;

const AUDIO_EXTENSIONS = new Set([
  ".aac",
  ".aiff",
  ".ape",
  ".flac",
  ".m4a",
  ".mp3",
  ".oga",
  ".ogg",
  ".opus",
  ".wav",
  ".wma",
  ".wv",
]);

const EXCLUDED_DIRECTORIES = new Set([
  ".git",
  "_fallback",
  "_flows",
  "_playlists",
  "_staging",
  "aurral-weekly-flow",
]);

export function isLibraryScanExcludedDirectory(name: unknown) {
  const value = String(name || "");
  return EXCLUDED_DIRECTORIES.has(value) || value.startsWith(".");
}

const text = (value: unknown) => String(value || "").trim();

const first = (value: unknown): unknown => (Array.isArray(value) ? value[0] : value);

const numberPart = (value: number | null | undefined, fallback = 0) => {
  const number = Number(value ?? undefined);
  return Number.isFinite(number) ? Math.max(0, Math.trunc(number)) : fallback;
};

const MBID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

// MusicBrainz IDs are lower case. A tag in capitals names the same ID, and
// one in another shape holds another service's ID.
const normalizeMbid = (value: unknown) => {
  const id = text(first(value)).toLowerCase();
  return MBID_PATTERN.test(id) ? id : null;
};

// music-metadata keeps a WMA file's cover despite skipCovers. Stored as JSON,
// a cover is megabytes on every artist, album, and track the file indexes.
const normalizeMetadata = (
  metadata: ScannedMetadata | null | undefined,
): Partial<ICommonTagsResult> => {
  const { picture: _cover, ...common } = metadata?.common || {};
  return common;
};

const readEmbeddedAurralIdentity = (metadata: ScannedMetadata): AurralIdentity =>
  readAurralIdentity(metadata) || {};

const applyMetadataEnrichment = (
  metadata: ScannedMetadata,
  enrichment: MetadataEnrichment = null,
) => {
  const common: Partial<ICommonTagsResult> & Record<string, unknown> = {
    ...normalizeMetadata(metadata),
  };
  const embedded = readEmbeddedAurralIdentity(metadata);
  if ((!enrichment || typeof enrichment !== "object") && Object.keys(embedded).length === 0) {
    return metadata;
  }
  const trusted = withJobRelease({ ...embedded, ...(enrichment || {}) });
  const taggedGroup = normalizeMbid(common.mbReleaseGroupId);
  const otherGroup = taggedGroup !== null && taggedGroup !== normalizeMbid(trusted.albumMbid);
  const existingAlbumArtist = tagValues(common.albumArtist)[0] || "";
  const combinedUnmatchedAlbumArtist =
    Boolean(existingAlbumArtist) &&
    existingAlbumArtist.toLowerCase() !== text(trusted.artistName).toLowerCase() &&
    COMBINED_ARTIST_CREDIT_PATTERN.test(existingAlbumArtist);
  const fallbackFields = {
    albumArtist: trusted.artistName,
    artist: trusted.artistName,
    album: trusted.albumName,
    title: trusted.trackName,
    date: trusted.releaseYear,
    trackNumber: trusted.trackNumber,
    discNumber: trusted.discNumber,
    mbArtistId: isVariousArtistsCredit(null, trusted.artistMbid) ? null : trusted.artistMbid,
    mbAlbumArtistId:
      isVariousArtistsCredit(existingAlbumArtist) || combinedUnmatchedAlbumArtist
        ? null
        : trusted.artistMbid,
    mbReleaseId: otherGroup ? null : trusted.releaseMbid,
    mbReleaseGroupId: trusted.albumMbid,
    mbRecordingId: trusted.trackMbid,
  };
  for (const [key, value] of Object.entries(fallbackFields)) {
    if (value == null || String(value).trim() === "") continue;
    if (common[key] == null || String(common[key]).trim() === "") common[key] = value;
  }
  return { ...(metadata || {}), common };
};

function readPathFallback(filePath: string, rootPath: string) {
  const relative = path.relative(rootPath, filePath);
  const segments = relative.split(path.sep).filter(Boolean);
  const fileName = path.basename(filePath, path.extname(filePath));
  const position = /^(?:([1-9])-(?=\d{2,3}(?:[. _]|$)))?(\d+)(?:[. _-]+|$)/.exec(fileName);
  return {
    artistName: text(segments.at(-3)) || "Unknown Artist",
    albumName: text(segments.at(-2)) || "Unknown Album",
    title: text(position ? fileName.slice(position[0].length) : fileName) || fileName,
    trackNumber: Number.parseInt(position?.[2] || "0", 10) || 0,
    discNumber: Number.parseInt(position?.[1] || "1", 10) || 1,
  };
}

const UNKNOWN_ARTIST_TAG = /^unknown(?:\s+artist)?$/i;
const UNKNOWN_ALBUM_TAG = /^unknown(?:\s+album)?$/i;
const URL_TAG = /^(?:https?:\/\/|www\.)/i;
const YEAR_TAG = /^(?:19|20)\d{2}$/;

function buildMetadataRecord(metadata: ScannedMetadata, filePath: string, rootPath: string) {
  const common = normalizeMetadata(metadata);
  const fallback = readPathFallback(filePath, rootPath);
  const releaseDate = yearFirstReleaseDate(
    text(
      common.originalDate ||
        common.originalYear ||
        common.releaseDate ||
        common.date ||
        common.year,
    ),
  );
  const releaseYear = /^\d{4}/.exec(releaseDate ?? "")?.[0] || "";
  const rawAlbumArtist =
    tagValues(common.albumArtist)[0] || tagValues(common.albumArtists)[0] || "";
  const rawTrackArtist = tagValues(common.artist)[0] || tagValues(common.artists)[0] || "";
  const usableTrackArtist =
    rawTrackArtist && !UNKNOWN_ARTIST_TAG.test(rawTrackArtist) ? rawTrackArtist : "";
  const fallbackArtist = fallback.artistName !== "Unknown Artist" ? fallback.artistName : "";
  const alternateArtist = usableTrackArtist || fallbackArtist;
  const albumArtistInvalid =
    UNKNOWN_ARTIST_TAG.test(rawAlbumArtist) ||
    (!common.mbAlbumArtistId &&
      (URL_TAG.test(rawAlbumArtist) ||
        (Boolean(alternateArtist) &&
          YEAR_TAG.test(rawAlbumArtist) &&
          rawAlbumArtist === releaseYear &&
          !alternateArtist.includes(rawAlbumArtist))));
  const taggedAlbumArtist = rawAlbumArtist && !albumArtistInvalid ? rawAlbumArtist : "";
  const rawAlbum = text(common.album);
  const taggedAlbum = rawAlbum && !UNKNOWN_ALBUM_TAG.test(rawAlbum) ? rawAlbum : "";
  const albumName = taggedAlbum || fallback.albumName;
  const albumFromFolder = !taggedAlbum && fallback.albumName !== "Unknown Album";
  const title = text(common.title) || fallback.title;
  const trackNumber = numberPart(common.trackNumber, fallback.trackNumber);
  const discNumber = numberPart(common.discNumber, fallback.discNumber) || 1;
  const artistMbids = common.mbAlbumArtistId
    ? [
        ...new Set(
          [common.mbAlbumArtistId]
            .flat()
            .map(normalizeMbid)
            .filter((mbid) => mbid !== null),
        ),
      ]
    : isVariousArtistsCredit(taggedAlbumArtist)
      ? [VARIOUS_ARTISTS_MBID]
      : [normalizeMbid(common.mbArtistId)].filter((mbid) => mbid !== null);
  const artistMbid = artistMbids[0] ?? null;
  const multiAlbumArtistNames =
    artistMbids.length > 1
      ? (() => {
          const tagged = artistNames(common.albumArtists).filter(
            (name) => !isVariousArtistsCredit(name),
          );
          if (tagged.length === artistMbids.length) return tagged;
          return splitCreditNameForMbidCount(taggedAlbumArtist, artistMbids.length);
        })()
      : [];
  const artistName =
    artistMbid === VARIOUS_ARTISTS_MBID
      ? "Various Artists"
      : multiAlbumArtistNames[0] || taggedAlbumArtist || usableTrackArtist || fallback.artistName;
  const leadArtistNameResolved = artistMbids.length <= 1 || Boolean(multiAlbumArtistNames[0]);
  const albumMbid = normalizeMbid(common.mbReleaseId);
  const releaseGroupMbid = normalizeMbid(common.mbReleaseGroupId);
  const trackMbid = normalizeMbid(common.mbRecordingId);
  const releaseTrackMbid = normalizeMbid(common.mbReleaseTrackId);
  const artistKey =
    (artistMbid && buildIdentityKey("mbid", artistMbid)) ||
    buildFallbackIdentityKey("artist", artistName);
  const albumKey =
    (releaseGroupMbid && buildIdentityKey("release-group", releaseGroupMbid)) ||
    (albumMbid && buildIdentityKey("album", albumMbid)) ||
    buildFallbackIdentityKey("album", artistKey, albumName);
  const trackKey =
    (trackMbid && buildIdentityKey("recording", trackMbid)) ||
    buildFallbackIdentityKey("track", albumKey, discNumber, trackNumber, title);

  return {
    artistKey,
    artistMbid,
    artistMbids,
    artistName,
    leadArtistNameResolved,
    albumKey,
    albumMbid,
    releaseGroupMbid,
    albumName,
    albumFromFolder,
    trackKey,
    trackMbid,
    releaseTrackMbid,
    trackArtistName: trackArtistCreditFromTags(common.artist, common.artists),
    trackArtistMbids: artistMbidsFromTag(common.mbArtistId),
    title,
    trackNumber,
    discNumber,
    albumArtist: taggedAlbumArtist || artistName,
    releaseDate,
    artistMetadata: { tags: common },
    albumMetadata: { tags: common },
    trackMetadata: { tags: common },
    durationMs: Number.isFinite(Number(metadata?.format?.duration))
      ? Math.round(Number(metadata.format!.duration) * 1000)
      : null,
    quality: {
      format: text(metadata?.format?.codec) || null,
      bitrate: Number.isFinite(Number(metadata?.format?.bitrate))
        ? Math.round(Number(metadata.format!.bitrate))
        : null,
      sampleRate: Number.isFinite(Number(metadata?.format?.sampleRate))
        ? Number(metadata.format!.sampleRate)
        : null,
      bitsPerSample: Number.isFinite(Number(metadata?.format?.bitsPerSample))
        ? Number(metadata.format!.bitsPerSample)
        : null,
    },
  };
}

async function* walkAudioFileWaves(
  rootPath: string,
  isExcluded: (filePath: string) => boolean = () => false,
): AsyncGenerator<string[]> {
  const pendingDirs: string[] = [rootPath];
  let waveLimit = 1;
  let isRoot = true;

  while (pendingDirs.length > 0) {
    const batchDirs: string[] = [];
    while (batchDirs.length < waveLimit && pendingDirs.length > 0) {
      const dir = pendingDirs.pop()!;
      if (!isRoot && isExcluded(dir)) continue;
      batchDirs.push(dir);
    }
    isRoot = false;
    if (batchDirs.length === 0) continue;

    const dirEntries = await Promise.all(
      batchDirs.map(async (dir) => ({
        dir,
        entries: await fs.readdir(dir, { withFileTypes: true }),
      })),
    );
    const waveFiles: string[] = [];
    for (const { dir, entries } of dirEntries) {
      const subdirs: string[] = [];
      for (const entry of entries) {
        if (entry.isDirectory() && !isLibraryScanExcludedDirectory(entry.name)) {
          subdirs.push(path.join(dir, entry.name));
        } else if (entry.isFile() && AUDIO_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
          waveFiles.push(path.join(dir, entry.name));
        }
      }
      for (let index = subdirs.length - 1; index >= 0; index -= 1) {
        pendingDirs.push(subdirs[index]!);
      }
    }
    if (waveFiles.length > 0) {
      yield waveFiles;
      waveLimit = Math.min(WALK_CONCURRENCY, waveLimit * 4);
    }
  }
}

// Counts what a scan of each root will walk, one top-level folder at a time so
// the count itself can report progress.
export async function countAudioFiles(
  roots: { rootPath: string; isExcluded?: (filePath: string) => boolean }[],
  onProgress: (done: number, total: number) => void = () => {},
) {
  const counts = roots.map(() => 0);
  const folders: { root: number; folder: string; isExcluded?: (filePath: string) => boolean }[] =
    [];
  for (const [root, { rootPath, isExcluded = () => false }] of roots.entries()) {
    const resolvedRoot = path.resolve(rootPath);
    const entries = await fs.readdir(resolvedRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const folder = path.join(resolvedRoot, entry.name);
        if (!isLibraryScanExcludedDirectory(entry.name) && !isExcluded(folder))
          folders.push({ root, folder, isExcluded });
      } else if (entry.isFile() && AUDIO_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        counts[root]! += 1;
      }
    }
  }
  onProgress(0, folders.length);
  for (const [index, { root, folder, isExcluded }] of folders.entries()) {
    try {
      for await (const wave of walkAudioFileWaves(folder, isExcluded)) counts[root]! += wave.length;
    } catch {}
    onProgress(index + 1, folders.length);
  }
  return counts;
}

async function collectAudioFiles(
  rootPath: string,
  isExcluded: (filePath: string) => boolean = () => false,
): Promise<string[]> {
  const files: string[] = [];
  for await (const wave of walkAudioFileWaves(rootPath, isExcluded)) {
    for (const filePath of wave) files.push(filePath);
  }
  return files;
}

const normalizePathKey = (value: unknown) => {
  const resolved = path.resolve(String(value || ""));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

export function createPathScopeMatcher(scopes: unknown[] | null = []) {
  const scopeKeys = new Set(
    (Array.isArray(scopes) ? scopes : [])
      .map((value) => String(value || "").trim())
      .filter(Boolean)
      .map(normalizePathKey),
  );

  return (candidatePath: unknown) => {
    if (!String(candidatePath || "").trim() || scopeKeys.size === 0) return false;
    let currentPath = path.resolve(String(candidatePath));
    while (true) {
      if (scopeKeys.has(normalizePathKey(currentPath))) return true;
      const parentPath = path.dirname(currentPath);
      if (parentPath === currentPath) return false;
      currentPath = parentPath;
    }
  };
}

async function addAudioFilesFromDirectory(
  rootPath: string,
  isExcluded: (filePath: string) => boolean,
  filePaths: Set<string>,
) {
  for await (const wave of walkAudioFileWaves(rootPath, isExcluded)) {
    for (const filePath of wave) filePaths.add(filePath);
  }
}

async function resolveChangedFiles(
  rootPath: string,
  changedPaths: string[] | null,
  isExcluded: (filePath: string) => boolean,
) {
  const filePaths = new Set<string>();
  const namedFilePaths = new Set<string>();
  const reconcilePaths = new Set<string>();

  for (const value of Array.isArray(changedPaths) ? changedPaths : []) {
    const rawPath = String(value || "").trim();
    if (!rawPath) continue;
    const changedPath = path.resolve(rawPath);
    if (!isPathWithin(rootPath, changedPath) || isExcluded(changedPath)) continue;
    const relativeParts = path.relative(rootPath, changedPath).split(path.sep);
    if (relativeParts.slice(0, -1).some(isLibraryScanExcludedDirectory)) continue;

    let stat = null;
    let missing = false;
    try {
      stat = await fs.lstat(changedPath);
      if (stat.isSymbolicLink()) continue;
    } catch (error) {
      missing = asAppError(error)?.code === "ENOENT";
      if (!missing && !AUDIO_EXTENSIONS.has(path.extname(changedPath).toLowerCase())) {
        continue;
      }
    }

    if (stat?.isDirectory()) {
      if (isLibraryScanExcludedDirectory(relativeParts.at(-1))) continue;
      reconcilePaths.add(changedPath);
      try {
        await addAudioFilesFromDirectory(changedPath, isExcluded, filePaths);
      } catch (error) {
        const stillExists =
          asAppError(error)?.code === "ENOENT" &&
          (await fs.stat(changedPath).then(
            () => true,
            () => false,
          ));
        if (asAppError(error)?.code !== "ENOENT" || stillExists) {
          reconcilePaths.delete(changedPath);
        }
      }
      continue;
    }

    if (
      stat?.isFile() ||
      missing ||
      AUDIO_EXTENSIONS.has(path.extname(changedPath).toLowerCase())
    ) {
      filePaths.add(changedPath);
      namedFilePaths.add(changedPath);
      reconcilePaths.add(changedPath);
      continue;
    }

    reconcilePaths.add(changedPath);
  }

  return {
    filePaths: [...filePaths],
    namedFilePaths,
    reconcilePaths: [...reconcilePaths],
  };
}

function normalizeScanPaths(rootPath: string, filePaths: string[] | null) {
  return [
    ...new Set(
      (Array.isArray(filePaths) ? filePaths : [])
        .map((filePath) => path.resolve(String(filePath || "")))
        .filter((filePath) => isPathWithin(rootPath, filePath)),
    ),
  ];
}

const trackPerformerStmt = db.prepare<
  [string | null, string, string, string | null],
  { artist_tag: string }
>(
  `SELECT artist_tag FROM (
     SELECT media.path, media.artist_tag FROM library_tracks AS track
     JOIN library_media_files AS media ON media.track_id = track.id
     WHERE track.identity_key = ? AND media.available = 1 AND media.artist_tag IS NOT NULL AND media.path <> ?
     UNION ALL SELECT ?, ?
   ) WHERE artist_tag IS NOT NULL
   ORDER BY path
   LIMIT 1`,
);

const editionTitleStmt = db.prepare<[string | null], Pick<LibraryAlbumsRow, "title">>(
  `SELECT title FROM library_albums
   WHERE identity_key = ? AND identity_key LIKE 'release-group:%' AND json_valid(metadata_json)
     AND COALESCE(json_extract(metadata_json, '$.trackList.release'),
       json_extract(metadata_json, '$.requestedRelease')) IS NOT NULL`,
);

const editionTrackTitleStmt = db.prepare<[number, string | null], Pick<LibraryTracksRow, "title">>(
  `SELECT track.title
   FROM library_albums AS album
   JOIN library_album_tracks AS link ON link.album_id = album.id
   JOIN library_tracks AS track ON track.id = link.track_id
   WHERE album.id = ?
     AND track.identity_key = ?
     AND json_valid(album.metadata_json)
     AND json_extract(album.metadata_json, '$.requestedRelease') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM json_each(album.metadata_json, '$.trackList.recordings') WHERE value = track.mbid
     )
   LIMIT 1`,
);

const existingEditionTrackStmt = db.prepare<
  [number, number, string],
  Pick<LibraryTracksRow, "identity_key" | "mbid" | "title" | "metadata_json">
>(
  `SELECT track.identity_key, track.mbid, track.title, track.metadata_json
   FROM library_albums AS album
   JOIN library_album_tracks AS link ON link.album_id = album.id
   JOIN library_tracks AS track ON track.id = link.track_id
   WHERE album.id = ?
     AND track.id = ?
     AND album.identity_key = ?
     AND json_valid(album.metadata_json)
     AND json_extract(album.metadata_json, '$.requestedRelease') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM json_each(album.metadata_json, '$.trackList.recordings') WHERE value = track.mbid
     )
   LIMIT 1`,
);

const trackCreditedStmt = db.prepare(
  "SELECT 1 FROM library_tracks WHERE identity_key = ? AND artist_name IS NOT NULL",
);

// A root with nothing in it is a drive that is not connected, so its files
// are only marked missing and come back with it. Anywhere else, a file the
// scan cannot find is gone.
async function looksUnmounted(rootPath: string) {
  const entries = await fs.readdir(rootPath).catch(() => []);
  return !entries.some((name) => !isLibraryScanExcludedDirectory(name));
}

async function forgetMissingFiles(source: string, rootPath: string, paths: string[]) {
  return (await looksUnmounted(rootPath))
    ? markLibraryMediaFilesUnavailable(source, paths)
    : removeMissingLibraryMediaFiles(source, paths);
}

function claimUnownedAlbum(
  album: Pick<LibraryAlbumsRow, "id" | "identity_key" | "artist_id" | "title">,
) {
  if (getLibraryManagementEntry("album", album.id)) return;
  setLibraryManagement({ entityKind: "album", entityId: album.id });
  upsertLibraryAlbum({
    identityKey: album.identity_key,
    artistId: album.artist_id,
    title: album.title,
    metadata: { monitored: false },
    syncSearch: false,
  });
}

const legacyArtistIdStmt = db.prepare<[number], Pick<LibraryAlbumsRow, "artist_id">>(
  "SELECT artist_id FROM library_albums WHERE id = ?",
);

// restructured is set when anything but a new file changed, so the paths alone don't tell clients what to refresh.
export class ChangedFiles extends Set<string> {
  restructured = false;

  removed(filePaths: string[]) {
    for (const filePath of filePaths) this.add(filePath);
    if (filePaths.length > 0) this.restructured = true;
  }
}

export async function scanMusicRoot({
  rootPath,
  source = "aurral",
  filePaths = null,
  changedPaths = null,
  force = false,
  readSince = null,
  metadataReader = parseFile,
  metadataEnricher = null,
  syncSearch = true,
  isExcluded = () => false,
  changedFiles = new ChangedFiles(),
  existingStates = null,
  searchState,
  progress,
}: Partial<ScanOptions> = {}) {
  const resolvedRoot = path.resolve(String(rootPath || ""));
  if (source !== "readonly") await fs.mkdir(resolvedRoot, { recursive: true });
  if (mergeReleaseKeyedLibraryAlbums() > 0) changedFiles.restructured = true;
  const changed = Array.isArray(changedPaths)
    ? await resolveChangedFiles(resolvedRoot, changedPaths, isExcluded)
    : null;
  const requestedFiles = changed
    ? normalizeScanPaths(resolvedRoot, changed.filePaths).filter((filePath) =>
        AUDIO_EXTENSIONS.has(path.extname(filePath).toLowerCase()),
      )
    : Array.isArray(filePaths)
      ? normalizeScanPaths(resolvedRoot, filePaths).filter(
          (filePath) =>
            AUDIO_EXTENSIONS.has(path.extname(filePath).toLowerCase()) && !isExcluded(filePath),
        )
      : null;
  const reconcilePaths = changed?.reconcilePaths || null;
  if (requestedFiles) progress?.total(requestedFiles.length);
  const result = { filesSeen: 0, filesIndexed: 0, filesFailed: 0 };
  const mediaStates = existingStates ?? (requestedFiles ? null : getLibraryMediaFileStates(source));
  const unseenPaths = requestedFiles ? null : new Set(mediaStates!.keys());
  const legacyKeyed = findLegacyKeyedLibraryFiles(source);
  const legacyMoves: Parameters<typeof splitLegacyKeyedLibraryRows>[0] = [];
  const seenPaths = new Set<string>();
  const failedPaths = new Set<string>();
  const missingFilePaths = new Set<string>();
  let firstFailure: { filePath: string; reason: ReturnType<typeof safeLogDiagnostic> } | null =
    null;
  let pendingParsedCount = 0;
  let effectiveSyncSearch =
    syncSearch === "auto" ? legacyKeyed.paths.size === 0 : syncSearch === true;
  if (!effectiveSyncSearch && searchState) searchState.synced = false;
  const recordFileFailure = (filePath: string, error: unknown) => {
    result.filesFailed += 1;
    if (asAppError(error)?.code === "ENOENT") missingFilePaths.add(filePath);
    else {
      failedPaths.add(filePath);
      firstFailure ||= { filePath, reason: safeLogDiagnostic(error) };
    }
  };
  const scanResult = await withLibraryScan(source, resolvedRoot, (scanId) => {
    const unchangedReads: number[] = [];
    const readIds = readSince == null ? null : libraryMediaFilesReadSince(readSince);
    let readsMarkedAt = Date.now();
    const run = async () => {
      const indexParsedFile = (
        filePath: string,
        stat: { size: number; mtimeMs: number },
        record: ReturnType<typeof buildMetadataRecord>,
        downloadedByAurral: boolean,
      ) => {
        const existing = getLibraryMediaFile({ source, path: filePath });
        const legacyArtistId =
          existing?.album_id && legacyKeyed.paths.has(filePath)
            ? legacyArtistIdStmt.get(existing.album_id)?.artist_id
            : null;
        const useLeadArtist =
          record.leadArtistNameResolved || hasLibraryArtistByKey(record.artistKey);
        const artist = upsertLibraryArtist({
          identityKey: useLeadArtist
            ? record.artistKey
            : buildFallbackIdentityKey("artist", record.albumArtist),
          mbid: useLeadArtist ? record.artistMbid : null,
          name: useLeadArtist ? record.artistName : record.albumArtist,
          metadata: record.artistMetadata,
          syncSearch: effectiveSyncSearch,
        });
        const untagged = !record.releaseGroupMbid && !record.albumMbid;
        const matchedAlbum =
          untagged && existing?.album_id ? findHandMatchedLibraryAlbum(existing.album_id) : null;
        const titledAlbum =
          untagged && !matchedAlbum
            ? findLibraryAlbumByArtistTitle(artist.id, record.albumName, record.title)
            : null;
        const namedAlbum =
          matchedAlbum ||
          (titledAlbum && legacyKeyed.albumIds.has(titledAlbum.id) ? null : titledAlbum);
        const releaseAlbum = findLibraryAlbumByReleaseMbid(record.releaseGroupMbid) || namedAlbum;
        const albumKey = releaseAlbum?.identity_key || record.albumKey;
        const unchangedFile = Boolean(
          existing &&
          Number(existing.size) === stat.size &&
          Number(existing.mtime_ms) === stat.mtimeMs,
        );
        const listedTrack =
          record.trackMbid || legacyKeyed.paths.has(filePath)
            ? null
            : (unchangedFile && existing?.album_id && existing.track_id && albumKey
                ? existingEditionTrackStmt.get(existing.album_id, existing.track_id, albumKey)
                : null) || findLibraryAlbumTrack(albumKey, record);
        const trackKey = listedTrack?.identity_key || record.trackKey;
        const before =
          existing && !legacyKeyed.paths.has(filePath)
            ? followLibraryFileIdentity(existing, {
                artistId: artist.id,
                albumKey,
                albumTitle: namedAlbum?.title || record.albumName,
                trackKey,
                title: record.title,
              })
            : null;
        const album = upsertLibraryAlbum({
          identityKey: albumKey,
          mbid: releaseAlbum?.mbid || record.albumMbid,
          releaseGroupMbid: releaseAlbum?.release_group_mbid || record.releaseGroupMbid,
          artistId: matchedAlbum?.artist_id ?? artist.id,
          title: namedAlbum?.title || editionTitleStmt.get(albumKey)?.title || record.albumName,
          albumArtist: record.albumArtist,
          releaseDate: record.releaseDate,
          metadata: record.albumMetadata,
          syncSearch: effectiveSyncSearch,
        });
        if (record.artistMbids.length) setLibraryAlbumCredits(album.id, record.artistMbids);
        if (source === "aurral" || source === "readonly") claimUnownedAlbum(album);
        const adoptedTrackTitle =
          trackKey === record.trackKey
            ? editionTrackTitleStmt.get(album.id, trackKey)?.title
            : null;
        const track = upsertLibraryTrack({
          identityKey: trackKey,
          mbid: listedTrack?.mbid || record.trackMbid,
          title:
            trackKey !== record.trackKey
              ? listedTrack!.title
              : adoptedTrackTitle && !isUnknownTitle(adoptedTrackTitle)
                ? adoptedTrackTitle
                : record.title,
          artistName:
            trackPerformerStmt.get(trackKey, filePath, filePath, record.trackArtistName || null)
              ?.artist_tag ?? (trackCreditedStmt.get(trackKey) ? null : record.artistName),
          artistMbids: record.trackArtistMbids.length ? record.trackArtistMbids : null,
          metadata: {
            ...readRawLibraryMetadata(listedTrack?.metadata_json),
            ...record.trackMetadata,
          },
          monitored: source === "readonly" ? false : source !== "aurral" || downloadedByAurral,
          syncSearch: effectiveSyncSearch,
        });
        linkLibraryAlbumTrack({
          albumId: album.id,
          trackId: track.id,
          discNumber: record.discNumber,
          trackNumber: record.trackNumber,
          keepPosition: true,
          syncSearch: effectiveSyncSearch,
        });
        const media = upsertLibraryMediaFile({
          trackId: track.id,
          albumId: album.id,
          source,
          path: filePath,
          format: path.extname(filePath).slice(1).toLowerCase(),
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          durationMs: record.durationMs,
          quality: record.quality,
          artistTag: record.trackArtistName,
          releaseTagged: !untagged,
          scanId,
        });
        if (before) releaseLibraryFileRows(before, { albumId: album.id, trackId: track.id });
        if (legacyKeyed.paths.has(filePath) && existing) {
          legacyMoves.push({
            fromTrackId: existing.track_id,
            toTrackId: track.id,
            fromAlbumId: existing.album_id,
            toAlbumId: album.id,
            fromArtistId: legacyArtistId,
            toArtistId: artist.id,
          });
        }
        unseenPaths?.delete(filePath);
        seenPaths.add(filePath);
        changedFiles.add(filePath);
        if (existing) changedFiles.restructured = true;
        result.filesIndexed += 1;
        if (readIds && media && media.last_seen_scan_id !== scanId) unchangedReads.push(media.id);
      };

      const indexSingleFile = db.transaction(
        (
          filePath: string,
          stat: { size: number; mtimeMs: number },
          record: ReturnType<typeof buildMetadataRecord>,
          downloadedByAurral: boolean,
        ) => {
          indexParsedFile(filePath, stat, record, downloadedByAurral);
        },
      );

      const processWave = async (waveFiles: string[]) => {
        result.filesSeen += waveFiles.length;
        const statEntries = await mapWithConcurrency(
          waveFiles,
          STAT_CONCURRENCY,
          async (filePath) => {
            try {
              const stat = await fs.stat(filePath);
              const state = mediaStates
                ? mediaStates.get(filePath)
                : getLibraryMediaFile({ source, path: filePath });
              if (
                (force !== true ||
                  (readSince != null &&
                    state != null &&
                    (Number(state.last_seen_scan_id) > readSince || readIds!.has(state.id)))) &&
                !changed?.namedFilePaths.has(filePath) &&
                !legacyKeyed.paths.has(filePath) &&
                state?.available === 1 &&
                Number(state.size) === stat.size &&
                Number(state.mtime_ms) === stat.mtimeMs
              ) {
                unseenPaths?.delete(filePath);
                seenPaths.add(filePath);
                if (force === true) {
                  changedFiles.add(filePath);
                  changedFiles.restructured = true;
                }
                result.filesIndexed += 1;
                return null;
              }
              return { filePath, stat };
            } catch (error) {
              recordFileFailure(filePath, error);
              return null;
            }
          },
        );
        const pendingFiles = statEntries.filter((entry) => entry !== null);
        progress?.done(waveFiles.length - pendingFiles.length);
        if (pendingFiles.length === 0) return;
        pendingParsedCount += pendingFiles.length;
        if (
          syncSearch === "auto" &&
          effectiveSyncSearch &&
          pendingParsedCount > INCREMENTAL_SEARCH_LIMIT
        ) {
          effectiveSyncSearch = false;
          if (searchState) searchState.synced = false;
        }
        for (let offset = 0; offset < pendingFiles.length; offset += WRITE_BATCH_SIZE) {
          const chunk = pendingFiles.slice(offset, offset + WRITE_BATCH_SIZE);
          const parsedChunk = await mapWithConcurrency(
            chunk,
            PARSE_CONCURRENCY,
            async ({ filePath, stat }) => {
              try {
                let metadata = await metadataReader(filePath, { skipCovers: true });
                if (!(Number(metadata.format?.duration) > 0))
                  metadata = await metadataReader(filePath, {
                    skipCovers: true,
                    duration: true,
                  }).catch(() => metadata);
                const enrichment =
                  typeof metadataEnricher === "function"
                    ? await metadataEnricher(metadata, filePath)
                    : null;
                const enrichedMetadata = applyMetadataEnrichment(metadata, enrichment);
                const downloadedByAurral =
                  Boolean(enrichment) ||
                  Object.keys(readEmbeddedAurralIdentity(metadata)).length > 0;
                const record = buildMetadataRecord(enrichedMetadata, filePath, resolvedRoot);
                return { filePath, stat, record, downloadedByAurral, error: null };
              } catch (error) {
                return { filePath, stat, record: null, downloadedByAurral: false, error };
              }
            },
          );
          db.transaction(() => {
            for (const item of parsedChunk) {
              if (item.error !== null || !item.record) {
                recordFileFailure(item.filePath, item.error);
                continue;
              }
              try {
                indexSingleFile(item.filePath, item.stat, item.record, item.downloadedByAurral);
              } catch (error) {
                resetLibraryScanArtistCache();
                recordFileFailure(item.filePath, error);
              }
            }
          })();
          progress?.done(chunk.length);
          if (
            unchangedReads.length >= READ_MARK_BATCH_SIZE ||
            (unchangedReads.length > 0 && Date.now() - readsMarkedAt >= READ_MARK_INTERVAL_MS)
          ) {
            markLibraryMediaFilesRead(unchangedReads.splice(0), scanId);
            readsMarkedAt = Date.now();
          }
        }
      };

      if (requestedFiles) {
        await processWave(requestedFiles);
      } else {
        for await (const wave of walkAudioFileWaves(resolvedRoot, isExcluded)) {
          await processWave(wave);
        }
        progress?.total(result.filesSeen);
      }
      if (firstFailure) {
        logger.warn("library", "Library scan could not index files", {
          source,
          failed: failedPaths.size,
          example: firstFailure.filePath,
          reason: firstFailure.reason,
        });
      }
      if (unseenPaths) {
        // A file an older scan took from Aurral's own folders, such as _flows,
        // was never this source's, so it goes instead of waiting to come back.
        const inScope = (filePath: string) =>
          isPathWithin(resolvedRoot, filePath) && !isExcluded(filePath);
        const unseen = [...unseenPaths].filter((filePath) => !failedPaths.has(filePath));
        const gone = [
          ...(await forgetMissingFiles(source, resolvedRoot, unseen.filter(inScope))),
          ...markLibraryMediaFilesUnavailable(
            source,
            unseen.filter((filePath) => !inScope(filePath)),
          ),
        ];
        changedFiles.removed(gone);
      }
      if (requestedFiles) {
        const scopes = reconcilePaths || requestedFiles;
        const matchesReconcileScope = createPathScopeMatcher(scopes);
        const missingIndexedPaths = [...getAvailableLibraryMediaPaths(source, scopes)].filter(
          (filePath) =>
            matchesReconcileScope(filePath) &&
            !seenPaths.has(filePath) &&
            !failedPaths.has(filePath),
        );
        const unavailablePaths = [...missingFilePaths, ...missingIndexedPaths];
        if (unavailablePaths.length > 0) {
          changedFiles.removed(await forgetMissingFiles(source, resolvedRoot, unavailablePaths));
        }
      }
      return result;
    };
    // Files already filed under rows of their own keep what the shared rows
    // had, even when the walk stops partway.
    return run().finally(() => {
      markLibraryMediaFilesRead(unchangedReads, scanId);
      if (legacyMoves.length > 0) {
        if (searchState) searchState.synced = false;
        splitLegacyKeyedLibraryRows(legacyMoves);
      }
      if (reconcileLibraryAlbums() > 0) changedFiles.restructured = true;
    });
  });
  if (scanResult.filesIndexed > 0) {
    flowPlaylistConfig.reconcileUnlinkedLibraryTracks();
  }
  return scanResult;
}

export async function scanMusicRoots({
  rootPaths = [],
  changedPaths = null,
  changedFiles = new ChangedFiles(),
  progressFor = () => undefined,
  ...options
}: Omit<ScanOptions, "rootPath" | "progress"> & {
  rootPaths?: (string | null | undefined)[];
  progressFor?: (rootPath: string) => LibraryScanPart | undefined;
} = {}) {
  const roots = [
    ...new Set(
      (Array.isArray(rootPaths) ? rootPaths : [])
        .map((rootPath) => String(rootPath ?? "").trim())
        .filter(Boolean)
        .map((rootPath) => path.resolve(rootPath)),
    ),
  ];
  if (Array.isArray(changedPaths)) {
    const result = { filesSeen: 0, filesIndexed: 0, filesFailed: 0, changed: false };
    for (const rootPath of roots) {
      const paths = changedPaths.filter((changedPath) => isPathWithin(rootPath, changedPath));
      if (paths.length === 0) continue;
      try {
        const scan = await scanMusicRoot({
          ...options,
          changedFiles,
          rootPath,
          changedPaths: paths,
          progress: progressFor(rootPath),
        });
        result.filesSeen += scan.filesSeen;
        result.filesIndexed += scan.filesIndexed;
        result.filesFailed += scan.filesFailed;
        result.changed ||= scan.changed;
      } catch {
        result.filesFailed += 1;
        if (options.searchState) options.searchState.synced = false;
      }
    }
    return result;
  }
  const source = options.source || "aurral";
  const mediaStates = getLibraryMediaFileStates(source);
  const unseenPaths = new Set(mediaStates.keys());
  const result = { filesSeen: 0, filesIndexed: 0, filesFailed: 0, rootsMissed: 0, changed: false };
  const scannedRoots = [];
  let rootsUnmounted = 0;

  for (const rootPath of roots) {
    let rootStat;
    try {
      rootStat = await fs.stat(rootPath);
    } catch (error) {
      progressFor(rootPath)?.total(0);
      if (asAppError(error)?.code === "ENOENT") continue;
      result.filesFailed += 1;
      continue;
    }
    if (!rootStat.isDirectory()) {
      progressFor(rootPath)?.total(0);
      result.filesFailed += 1;
      continue;
    }

    try {
      const filePaths = await collectAudioFiles(rootPath, options.isExcluded);
      if (
        [...unseenPaths].some((filePath) => isPathWithin(rootPath, filePath)) &&
        (await looksUnmounted(rootPath))
      )
        rootsUnmounted += 1;
      const scan = await scanMusicRoot({
        ...options,
        changedFiles,
        rootPath,
        filePaths,
        existingStates: mediaStates,
        progress: progressFor(rootPath),
      });
      result.filesSeen += scan.filesSeen;
      result.filesIndexed += scan.filesIndexed;
      result.filesFailed += scan.filesFailed;
      result.changed ||= scan.changed;
      for (const filePath of filePaths) unseenPaths.delete(filePath);
      scannedRoots.push(rootPath);
    } catch {
      progressFor(rootPath)?.total(0);
      result.filesFailed += 1;
      if (options.searchState) options.searchState.synced = false;
    }
  }

  const forgotten = [];
  for (const rootPath of scannedRoots) {
    const missingPaths = [...unseenPaths].filter((filePath) => {
      const relative = path.relative(rootPath, filePath);
      return relative && !relative.startsWith("..") && !path.isAbsolute(relative);
    });
    if (missingPaths.length > 0)
      forgotten.push(...(await forgetMissingFiles(source, rootPath, missingPaths)));
  }
  changedFiles.removed(forgotten);
  if (forgotten.length > 0) {
    result.changed = true;
    reconcileLibraryAlbums();
  }

  result.rootsMissed = roots.length - scannedRoots.length + rootsUnmounted;
  return result;
}

export { applyMetadataEnrichment, buildMetadataRecord, readPathFallback, AUDIO_EXTENSIONS };
