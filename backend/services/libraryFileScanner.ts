import { existsSync } from "fs";
import fs from "fs/promises";
import path from "path";
import { readIsrc } from "./trackMatching/nativeMatcher.ts";
import type { ICommonTagsResult, IFormat, IOptions } from "music-metadata";
import { parseFile } from "./musicMetadata.ts";
import { db } from "../config/db-sqlite.ts";
import { isSameArtist } from "../../lib/artistMatch.ts";
import { FLOW_DOWNLOAD_DIRS } from "./downloadPaths.ts";
import { flowPlaylistConfig } from "./playlists/flowPlaylistConfig.ts";
import { readRawLibraryMetadata } from "./libraryMetadata.ts";
import { asAppError } from "../../lib/errors.ts";
import type { LibraryAlbumsRow, LibraryArtistsRow, LibraryTracksRow } from "../db/rows.ts";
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
  withTrackSearchBatch,
  type LibraryMediaFileState,
} from "./libraryMediaStore.ts";
import { mapWithConcurrency } from "./discovery/helpers.ts";
import { markLibrarySearchIndexDirty } from "./librarySearchIndex.ts";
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
  ".aif",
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
  ...FLOW_DOWNLOAD_DIRS,
  "_playlists",
  "_staging",
]);

// Deleting over SMB or in a NAS file manager moves files here: Synology, QNAP, and Windows.
const RECYCLE_BINS = new Set(["#recycle", "@recycle", "$recycle.bin"]);
export const isRecycleBin = (name: string) => RECYCLE_BINS.has(name.toLowerCase());

export function isLibraryScanExcludedDirectory(name: unknown) {
  const value = String(name || "");
  return EXCLUDED_DIRECTORIES.has(value) || value.startsWith(".") || isRecycleBin(value);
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

// A file's album artist tag that names someone other than the song's singer.
function namesAnotherArtist(
  albumArtist: string,
  trusted: { artistName?: string | null; artistAliases?: readonly string[] | null },
) {
  if (!albumArtist || !text(trusted.artistName)) return false;
  return !isSameArtist(
    { name: albumArtist },
    { name: text(trusted.artistName), artistAliases: trusted.artistAliases ?? null },
  );
}

function buildEnrichmentFallbackFields(
  common: Partial<ICommonTagsResult> & Record<string, unknown>,
  trusted: ReturnType<typeof withJobRelease>,
) {
  const taggedGroup = normalizeMbid(common.mbReleaseGroupId);
  const otherGroup = taggedGroup !== null && taggedGroup !== normalizeMbid(trusted.albumMbid);
  const existingAlbumArtist = tagValues(common.albumArtist)[0] || "";
  const combinedUnmatchedAlbumArtist =
    Boolean(existingAlbumArtist) &&
    existingAlbumArtist.toLowerCase() !== text(trusted.artistName).toLowerCase() &&
    COMBINED_ARTIST_CREDIT_PATTERN.test(existingAlbumArtist);
  return {
    albumArtist: trusted.artistName,
    artist: trusted.artistName,
    album: trusted.albumName,
    title: trusted.trackName,
    date: trusted.releaseYear,
    trackNumber: trusted.trackNumber,
    discNumber: trusted.discNumber,
    mbArtistId: isVariousArtistsCredit(null, trusted.artistMbid) ? null : trusted.artistMbid,
    // deemix's album tags name the album's artist ("Disney" on Zootopia 2), not the song's
    // singer, so the singer's ID would put Shakira's photo on an artist named Disney.
    mbAlbumArtistId:
      isVariousArtistsCredit(existingAlbumArtist) ||
      combinedUnmatchedAlbumArtist ||
      namesAnotherArtist(existingAlbumArtist, trusted)
        ? null
        : trusted.artistMbid,
    mbReleaseId: otherGroup ? null : trusted.releaseMbid,
    mbReleaseGroupId: trusted.albumMbid,
    mbRecordingId: trusted.trackMbid,
  };
}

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
  for (const [key, value] of Object.entries(buildEnrichmentFallbackFields(common, trusted))) {
    if (value == null || String(value).trim() === "") continue;
    if (common[key] == null || String(common[key]).trim() === "") common[key] = value;
  }
  return { ...metadata, common };
};

function readFilePosition(fileName: string, taggedTitle?: string) {
  // A numeric title like 210407.2 has no prefix. Keep inferring positions
  // when a tag includes both the prefix and song name, e.g. 03-Time.
  if (fileName === taggedTitle && /^\d+(?:\.\d+)*$/.test(fileName)) return null;
  return /^(?:([1-9])-(?=\d{2,3}(?:[. _]|$)))?(\d+)(?:[. _-]+|$)/.exec(fileName);
}

function readPathFallback(filePath: string, rootPath: string, taggedTitle?: string) {
  const relative = path.relative(rootPath, filePath);
  const segments = relative.split(path.sep).filter(Boolean);
  const fileName = path.basename(filePath, path.extname(filePath));
  const position = readFilePosition(fileName, taggedTitle);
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

function finiteNumeric(value: unknown, { scale = 1, round = false } = {}) {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  const scaled = num * scale;
  return round ? Math.round(scaled) : scaled;
}

function resolveTaggedAlbumArtist(
  common: Partial<ICommonTagsResult>,
  alternateArtist: string,
  releaseYear: string,
) {
  const rawAlbumArtist =
    tagValues(common.albumArtist)[0] || tagValues(common.albumArtists)[0] || "";
  if (!rawAlbumArtist || UNKNOWN_ARTIST_TAG.test(rawAlbumArtist)) return "";
  if (common.mbAlbumArtistId) return rawAlbumArtist;
  const isUrl = URL_TAG.test(rawAlbumArtist);
  const isBareYear =
    Boolean(alternateArtist) &&
    YEAR_TAG.test(rawAlbumArtist) &&
    rawAlbumArtist === releaseYear &&
    !alternateArtist.includes(rawAlbumArtist);
  return isUrl || isBareYear ? "" : rawAlbumArtist;
}

function resolveArtistMbidsFromTags(
  common: Partial<ICommonTagsResult>,
  taggedAlbumArtist: string,
  trackArtist: string,
) {
  if (common.mbAlbumArtistId) {
    return [
      ...new Set(
        [common.mbAlbumArtistId]
          .flat()
          .map(normalizeMbid)
          .filter((mbid): mbid is string => mbid !== null),
      ),
    ];
  }
  if (isVariousArtistsCredit(taggedAlbumArtist)) return [VARIOUS_ARTISTS_MBID];
  if (common.compilation) {
    const album = text(common.album);
    if (!taggedAlbumArtist && album && !UNKNOWN_ALBUM_TAG.test(album))
      return [VARIOUS_ARTISTS_MBID];
  }
  if (
    taggedAlbumArtist &&
    (trackArtist || common.compilation) &&
    taggedAlbumArtist.toLowerCase() !== trackArtist.toLowerCase()
  )
    return [];
  const single = normalizeMbid(common.mbArtistId);
  return single ? [single] : [];
}

function resolveMultiAlbumArtistNames(
  common: Partial<ICommonTagsResult>,
  taggedAlbumArtist: string,
  mbidCount: number,
) {
  if (mbidCount <= 1) return [];
  const tagged = artistNames(common.albumArtists).filter((name) => !isVariousArtistsCredit(name));
  if (tagged.length === mbidCount) return tagged;
  return splitCreditNameForMbidCount(taggedAlbumArtist, mbidCount);
}

function extractReleaseDateTag(common: Partial<ICommonTagsResult>) {
  return yearFirstReleaseDate(
    text(
      common.originalDate ||
        common.originalYear ||
        common.releaseDate ||
        common.date ||
        common.year,
    ),
  );
}

function resolveUsableTrackArtist(common: Partial<ICommonTagsResult>) {
  const rawTrackArtist = tagValues(common.artist)[0] || tagValues(common.artists)[0] || "";
  return rawTrackArtist && !UNKNOWN_ARTIST_TAG.test(rawTrackArtist) ? rawTrackArtist : "";
}

function resolveRecordArtistInfo(
  common: Partial<ICommonTagsResult>,
  fallbackArtistName: string,
  releaseYear: string,
) {
  const usableTrackArtist = resolveUsableTrackArtist(common);
  const fallbackArtist = fallbackArtistName !== "Unknown Artist" ? fallbackArtistName : "";
  const taggedAlbumArtist = resolveTaggedAlbumArtist(
    common,
    usableTrackArtist || fallbackArtist,
    releaseYear,
  );
  const artistMbids = resolveArtistMbidsFromTags(common, taggedAlbumArtist, usableTrackArtist);
  const artistMbid = artistMbids[0] ?? null;
  const multiAlbumArtistNames = resolveMultiAlbumArtistNames(
    common,
    taggedAlbumArtist,
    artistMbids.length,
  );
  const fallbackName = taggedAlbumArtist || usableTrackArtist || fallbackArtistName;
  const artistName =
    artistMbid === VARIOUS_ARTISTS_MBID
      ? "Various Artists"
      : multiAlbumArtistNames[0] || fallbackName;
  const leadArtistNameResolved = artistMbids.length <= 1 || Boolean(multiAlbumArtistNames[0]);
  return { artistMbids, artistMbid, artistName, taggedAlbumArtist, leadArtistNameResolved };
}

function buildRecordIdentityKeys(params: {
  artistMbid: string | null;
  artistName: string;
  releaseGroupMbid: string | null;
  albumMbid: string | null;
  albumName: string;
  trackMbid: string | null;
  discNumber: number;
  trackNumber: number;
  title: string;
}) {
  const artistKey =
    (params.artistMbid && buildIdentityKey("mbid", params.artistMbid)) ||
    buildFallbackIdentityKey("artist", params.artistName);
  const albumKey =
    (params.releaseGroupMbid && buildIdentityKey("release-group", params.releaseGroupMbid)) ||
    (params.albumMbid && buildIdentityKey("album", params.albumMbid)) ||
    buildFallbackIdentityKey("album", artistKey, params.albumName);
  const trackKey =
    (params.trackMbid && buildIdentityKey("recording", params.trackMbid)) ||
    buildFallbackIdentityKey(
      "track",
      albumKey,
      params.discNumber,
      params.trackNumber,
      params.title,
    );
  return { artistKey, albumKey, trackKey };
}

function buildRecordQuality(format: ScannedMetadata["format"]) {
  return {
    durationMs: finiteNumeric(format?.duration, { scale: 1000, round: true }),
    quality: {
      format: text(format?.codec) || null,
      bitrate: finiteNumeric(format?.bitrate, { round: true }),
      sampleRate: finiteNumeric(format?.sampleRate),
      bitsPerSample: finiteNumeric(format?.bitsPerSample),
    },
  };
}

function buildMetadataRecord(metadata: ScannedMetadata, filePath: string, rootPath: string) {
  const common = normalizeMetadata(metadata);
  const fallback = readPathFallback(filePath, rootPath, text(common.title));
  const releaseDate = extractReleaseDateTag(common);
  const releaseYear = /^\d{4}/.exec(releaseDate ?? "")?.[0] || "";
  const artist = resolveRecordArtistInfo(common, fallback.artistName, releaseYear);
  const rawAlbum = text(common.album);
  const taggedAlbum = rawAlbum && !UNKNOWN_ALBUM_TAG.test(rawAlbum) ? rawAlbum : "";
  const albumName = taggedAlbum || fallback.albumName;
  const title = text(common.title) || fallback.title;
  const trackNumber = numberPart(common.trackNumber, fallback.trackNumber);
  const discNumber = numberPart(common.discNumber, fallback.discNumber) || 1;
  const albumMbid = normalizeMbid(common.mbReleaseId);
  const releaseGroupMbid = normalizeMbid(common.mbReleaseGroupId);
  const trackMbid = normalizeMbid(common.mbRecordingId);
  const keys = buildRecordIdentityKeys({
    artistMbid: artist.artistMbid,
    artistName: artist.artistName,
    releaseGroupMbid,
    albumMbid,
    albumName,
    trackMbid,
    discNumber,
    trackNumber,
    title,
  });

  const { genres: _ignoredGenres, ...nonGenreTags } = common;
  return {
    ...keys,
    artistMbid: artist.artistMbid,
    artistMbids: artist.artistMbids,
    artistName: artist.artistName,
    leadArtistNameResolved: artist.leadArtistNameResolved,
    albumMbid,
    releaseGroupMbid,
    albumName,
    albumFromFolder: !taggedAlbum && fallback.albumName !== "Unknown Album",
    trackMbid,
    releaseTrackMbid: normalizeMbid(common.mbReleaseTrackId),
    isrc: readIsrc(common.isrcs),
    trackArtistName: trackArtistCreditFromTags(common.artist, common.artists),
    trackArtistMbids: artistMbidsFromTag(common.mbArtistId),
    title,
    trackNumber,
    discNumber,
    albumArtist: artist.taggedAlbumArtist || artist.artistName,
    releaseDate,
    artistMetadata: { tags: nonGenreTags },
    albumMetadata: { tags: nonGenreTags },
    trackMetadata: { tags: common },
    ...buildRecordQuality(metadata.format),
  };
}

function takeDirectoryWave(
  pendingDirs: string[],
  waveLimit: number,
  isRoot: boolean,
  isExcluded: (filePath: string) => boolean,
) {
  const batchDirs: string[] = [];
  while (batchDirs.length < waveLimit) {
    const dir = pendingDirs.pop();
    if (dir === undefined) break;
    if (!isRoot && isExcluded(dir)) continue;
    batchDirs.push(dir);
  }
  return batchDirs;
}

function classifyDirectoryEntries(
  dir: string,
  entries: { name: string; isDirectory(): boolean; isFile(): boolean }[],
  waveFiles: string[],
  pendingDirs: string[],
) {
  const subdirs: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory() && !isLibraryScanExcludedDirectory(entry.name)) {
      subdirs.push(path.join(dir, entry.name));
    } else if (entry.isFile() && AUDIO_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      waveFiles.push(path.join(dir, entry.name));
    }
  }
  for (const subdir of subdirs.reverse()) pendingDirs.push(subdir);
}

async function* walkAudioFileWaves(
  rootPath: string,
  isExcluded: (filePath: string) => boolean = () => false,
): AsyncGenerator<string[]> {
  const pendingDirs: string[] = [rootPath];
  let waveLimit = 1;
  let isRoot = true;

  while (pendingDirs.length > 0) {
    const batchDirs = takeDirectoryWave(pendingDirs, waveLimit, isRoot, isExcluded);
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
      classifyDirectoryEntries(dir, entries, waveFiles, pendingDirs);
    }
    if (waveFiles.length > 0) {
      yield waveFiles;
      waveLimit = Math.min(WALK_CONCURRENCY, waveLimit * 4);
    }
  }
}

async function collectTopLevelAudioFolders(
  roots: { rootPath: string; isExcluded?: (filePath: string) => boolean }[],
  counts: number[],
) {
  const folders: { root: number; folder: string; isExcluded?: (filePath: string) => boolean }[] =
    [];
  for (const [root, { rootPath, isExcluded = () => false }] of roots.entries()) {
    const resolvedRoot = path.resolve(rootPath);
    const entries = await fs.readdir(resolvedRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const folder = path.join(resolvedRoot, entry.name);
        if (!isLibraryScanExcludedDirectory(entry.name) && !isExcluded(folder)) {
          folders.push({ root, folder, isExcluded });
        }
      } else if (entry.isFile() && AUDIO_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        counts[root] = (counts[root] ?? 0) + 1;
      }
    }
  }
  return folders;
}

// Counts what a scan of each root will walk, one top-level folder at a time so
// the count itself can report progress.
export async function countAudioFiles(
  roots: { rootPath: string; isExcluded?: (filePath: string) => boolean }[],
  onProgress: (done: number, total: number) => void = () => {},
) {
  const counts = roots.map(() => 0);
  const folders = await collectTopLevelAudioFolders(roots, counts);
  onProgress(0, folders.length);
  for (const [index, { root, folder, isExcluded }] of folders.entries()) {
    try {
      for await (const wave of walkAudioFileWaves(folder, isExcluded)) {
        counts[root] = (counts[root] ?? 0) + wave.length;
      }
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
    let previousPath = "";
    while (currentPath !== previousPath) {
      if (scopeKeys.has(normalizePathKey(currentPath))) return true;
      previousPath = currentPath;
      currentPath = path.dirname(currentPath);
    }
    return false;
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

async function inspectChangedPath(changedPath: string) {
  try {
    const stat = await fs.lstat(changedPath);
    return stat.isSymbolicLink() ? null : { stat, missing: false };
  } catch (error) {
    const missing = asAppError(error)?.code === "ENOENT";
    if (!missing && !AUDIO_EXTENSIONS.has(path.extname(changedPath).toLowerCase())) return null;
    return { stat: null, missing };
  }
}

async function resolveChangedDirectory(
  changedPath: string,
  isExcluded: (filePath: string) => boolean,
  filePaths: Set<string>,
  reconcilePaths: Set<string>,
) {
  reconcilePaths.add(changedPath);
  try {
    await addAudioFilesFromDirectory(changedPath, isExcluded, filePaths);
  } catch (error) {
    const isEnoent = asAppError(error)?.code === "ENOENT";
    const stillExists =
      isEnoent &&
      (await fs.stat(changedPath).then(
        () => true,
        () => false,
      ));
    if (!isEnoent || stillExists) reconcilePaths.delete(changedPath);
  }
}

function resolveScopedChangedPath(
  rootPath: string,
  rawValue: string,
  isExcluded: (filePath: string) => boolean,
) {
  const rawPath = String(rawValue || "").trim();
  if (!rawPath) return null;
  const changedPath = path.resolve(rawPath);
  if (!isPathWithin(rootPath, changedPath) || isExcluded(changedPath)) return null;
  const relativeParts = path.relative(rootPath, changedPath).split(path.sep);
  if (relativeParts.slice(0, -1).some(isLibraryScanExcludedDirectory)) return null;
  return { changedPath, leafName: relativeParts.at(-1) };
}

async function collectSingleChangedPath(
  rootPath: string,
  rawValue: string,
  isExcluded: (filePath: string) => boolean,
  filePaths: Set<string>,
  namedFilePaths: Set<string>,
  reconcilePaths: Set<string>,
) {
  const scoped = resolveScopedChangedPath(rootPath, rawValue, isExcluded);
  if (!scoped) return;
  const inspected = await inspectChangedPath(scoped.changedPath);
  if (!inspected) return;

  if (inspected.stat?.isDirectory()) {
    if (!isLibraryScanExcludedDirectory(scoped.leafName)) {
      await resolveChangedDirectory(scoped.changedPath, isExcluded, filePaths, reconcilePaths);
    }
    return;
  }

  if (
    inspected.stat?.isFile() ||
    inspected.missing ||
    AUDIO_EXTENSIONS.has(path.extname(scoped.changedPath).toLowerCase())
  ) {
    filePaths.add(scoped.changedPath);
    namedFilePaths.add(scoped.changedPath);
  }
  reconcilePaths.add(scoped.changedPath);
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
    await collectSingleChangedPath(
      rootPath,
      value,
      isExcluded,
      filePaths,
      namedFilePaths,
      reconcilePaths,
    );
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

const trackPerformerByIdStmt = db.prepare<
  [number, string, string, string | null],
  { artist_tag: string }
>(
  `SELECT artist_tag FROM (
     SELECT path, artist_tag FROM library_media_files
     WHERE track_id = ? AND available = 1 AND artist_tag IS NOT NULL AND path <> ?
     UNION ALL SELECT ?, ?
   ) WHERE artist_tag IS NOT NULL
   ORDER BY path
   LIMIT 1`,
);

const selectTrackIdentityForScanStmt = db.prepare<
  [string],
  Pick<LibraryTracksRow, "id" | "artist_name">
>("SELECT id, artist_name FROM library_tracks WHERE identity_key = ?");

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

function claimUnownedAlbum(album: Pick<LibraryAlbumsRow, "id">) {
  if (getLibraryManagementEntry("album", album.id)) return;
  setLibraryManagement({ entityKind: "album", entityId: album.id });
}

const legacyArtistIdStmt = db.prepare<[number], Pick<LibraryAlbumsRow, "artist_id">>(
  "SELECT artist_id FROM library_albums WHERE id = ?",
);

function resolveRequestedScanFiles(
  resolvedRoot: string,
  changed: Awaited<ReturnType<typeof resolveChangedFiles>> | null,
  filePaths: string[] | null,
  isExcluded: (filePath: string) => boolean,
) {
  if (changed) {
    return normalizeScanPaths(resolvedRoot, changed.filePaths).filter((filePath) =>
      AUDIO_EXTENSIONS.has(path.extname(filePath).toLowerCase()),
    );
  }
  if (!Array.isArray(filePaths)) return null;
  return normalizeScanPaths(resolvedRoot, filePaths).filter(
    (filePath) =>
      AUDIO_EXTENSIONS.has(path.extname(filePath).toLowerCase()) && !isExcluded(filePath),
  );
}

function resolveNamedUntaggedAlbum(
  record: ReturnType<typeof buildMetadataRecord>,
  existing: ReturnType<typeof getLibraryMediaFile>,
  artistId: number,
  legacyAlbumIds: Set<number>,
) {
  const matchedAlbum = existing?.album_id ? findHandMatchedLibraryAlbum(existing.album_id) : null;
  if (matchedAlbum) return { matchedAlbum, namedAlbum: matchedAlbum };
  const titledAlbum = findLibraryAlbumByArtistTitle(artistId, record.albumName, record.title);
  const namedAlbum = titledAlbum && legacyAlbumIds.has(titledAlbum.id) ? null : titledAlbum;
  return { matchedAlbum: null, namedAlbum };
}

function resolveAlbumTargetForScan(
  record: ReturnType<typeof buildMetadataRecord>,
  existing: ReturnType<typeof getLibraryMediaFile>,
  artistId: number,
  legacyAlbumIds: Set<number>,
) {
  const untagged = !record.releaseGroupMbid && !record.albumMbid;
  const { matchedAlbum, namedAlbum } = untagged
    ? resolveNamedUntaggedAlbum(record, existing, artistId, legacyAlbumIds)
    : { matchedAlbum: null, namedAlbum: null };
  const releaseAlbum = findLibraryAlbumByReleaseMbid(record.releaseGroupMbid) || namedAlbum;
  const albumKey = releaseAlbum?.identity_key || record.albumKey;
  return { untagged, matchedAlbum, namedAlbum, releaseAlbum, albumKey };
}

function findListedTrackForScan(
  record: ReturnType<typeof buildMetadataRecord>,
  existing: ReturnType<typeof getLibraryMediaFile>,
  stat: { size: number; mtimeMs: number },
  albumKey: string | null,
  isLegacyPath: boolean,
) {
  if (record.trackMbid || isLegacyPath) return null;
  const unchangedFile = Boolean(
    existing && Number(existing.size) === stat.size && Number(existing.mtime_ms) === stat.mtimeMs,
  );
  const existingEditionTrack =
    unchangedFile && existing?.album_id && existing.track_id && albumKey
      ? existingEditionTrackStmt.get(existing.album_id, existing.track_id, albumKey)
      : null;
  return existingEditionTrack || findLibraryAlbumTrack(albumKey, record);
}

function resolveIndexedTrackTitle(
  album: Pick<LibraryAlbumsRow, "id" | "metadata_json">,
  trackKey: string | null,
  record: ReturnType<typeof buildMetadataRecord>,
  listedTrack: ReturnType<typeof findListedTrackForScan>,
) {
  if (listedTrack && trackKey !== record.trackKey) return listedTrack.title;
  const adoptedTrackTitle =
    trackKey === record.trackKey &&
    album.metadata_json &&
    album.metadata_json.includes('"requestedRelease"')
      ? editionTrackTitleStmt.get(album.id, trackKey)?.title
      : null;
  if (adoptedTrackTitle && !isUnknownTitle(adoptedTrackTitle)) return adoptedTrackTitle;
  return record.title;
}

type MediaFileSkipState = {
  id: number;
  available: number;
  size: number | null;
  mtime_ms: number | null;
  last_seen_scan_id: number | null;
};

function canSkipUnchangedMediaFile(
  filePath: string,
  stat: { size: number; mtimeMs: number },
  state: MediaFileSkipState | null | undefined,
  options: {
    force: boolean;
    readSince: number | null;
    readIds: Set<number> | null;
    namedFilePaths: Set<string> | undefined;
    legacyPaths: Set<string>;
  },
) {
  if (
    options.namedFilePaths?.has(filePath) ||
    options.legacyPaths.has(filePath) ||
    state?.available !== 1 ||
    Number(state.size) !== stat.size ||
    Number(state.mtime_ms) !== stat.mtimeMs
  ) {
    return false;
  }
  if (!options.force) return true;
  if (options.readSince == null) return false;
  return (
    Number(state.last_seen_scan_id) > options.readSince || Boolean(options.readIds?.has(state.id))
  );
}

const misnamedPerformerStmt = db.prepare<
  [number, string, string],
  Pick<LibraryArtistsRow, "identity_key">
>(
  `SELECT artist.identity_key
   FROM library_media_files AS media
   JOIN library_albums AS album ON album.id = media.album_id
   JOIN library_artists AS artist ON artist.id = album.artist_id
   JOIN library_tracks AS track ON track.id = media.track_id
   WHERE media.id = ? AND artist.mbid = ? AND artist.name = ?
     AND track.artist_mbid = artist.mbid
     AND (NOT json_valid(artist.metadata_json) OR json_extract(artist.metadata_json, '$.mbidSource') IS NOT 'manual')`,
);

// Older scans paired the album artist's name with the performer's ID. Repair
// that exact pairing before name lookup can attach the album to it again.
function repairMisnamedPerformer(
  record: ReturnType<typeof buildMetadataRecord>,
  existing: ReturnType<typeof getLibraryMediaFile>,
  syncSearch: boolean,
) {
  const [mbid] = record.trackArtistMbids;
  const name = record.trackArtistName;
  if (
    !existing?.album_id ||
    record.artistMbid ||
    !mbid ||
    record.trackArtistMbids.length !== 1 ||
    !name ||
    name !== existing.artist_tag ||
    UNKNOWN_ARTIST_TAG.test(name) ||
    COMBINED_ARTIST_CREDIT_PATTERN.test(name)
  )
    return;
  const performer = misnamedPerformerStmt.get(existing.id, mbid, record.albumArtist);
  if (performer) {
    upsertLibraryArtist({
      identityKey: performer.identity_key,
      mbid,
      name,
      overwriteName: true,
      syncSearch,
    });
  }
}

function upsertIndexedArtistAndAlbum(
  record: ReturnType<typeof buildMetadataRecord>,
  existing: ReturnType<typeof getLibraryMediaFile>,
  effectiveSyncSearch: boolean,
  legacyAlbumIds: Set<number>,
) {
  repairMisnamedPerformer(record, existing, effectiveSyncSearch);
  const useLeadArtist = record.leadArtistNameResolved || hasLibraryArtistByKey(record.artistKey);
  const artist = upsertLibraryArtist({
    identityKey: useLeadArtist
      ? record.artistKey
      : buildFallbackIdentityKey("artist", record.albumArtist),
    mbid: useLeadArtist ? record.artistMbid : null,
    name: useLeadArtist ? record.artistName : record.albumArtist,
    metadata: record.artistMetadata,
    syncSearch: effectiveSyncSearch,
  });
  const target = resolveAlbumTargetForScan(record, existing, artist.id, legacyAlbumIds);
  return { artist, target };
}

function resolveAlbumRowTitle(
  target: ReturnType<typeof resolveAlbumTargetForScan>,
  fallbackTitle: string,
) {
  if (target.namedAlbum?.title) return target.namedAlbum.title;
  if (target.albumKey?.startsWith("release-group:")) {
    return editionTitleStmt.get(target.albumKey)?.title || fallbackTitle;
  }
  return fallbackTitle;
}

function upsertIndexedAlbumRow(params: {
  source: string;
  record: ReturnType<typeof buildMetadataRecord>;
  effectiveSyncSearch: boolean;
  artistId: number;
  target: ReturnType<typeof resolveAlbumTargetForScan>;
}) {
  const { record, target, effectiveSyncSearch, source } = params;
  const album = upsertLibraryAlbum({
    identityKey: target.albumKey,
    mbid: target.releaseAlbum?.mbid || record.albumMbid,
    releaseGroupMbid: target.releaseAlbum?.release_group_mbid || record.releaseGroupMbid,
    artistId: target.matchedAlbum?.artist_id ?? params.artistId,
    title: resolveAlbumRowTitle(target, record.albumName),
    albumArtist: record.albumArtist,
    releaseDate: record.releaseDate,
    metadata: record.albumMetadata,
    syncSearch: effectiveSyncSearch,
  });
  if (record.artistMbids.length) setLibraryAlbumCredits(album.id, record.artistMbids);
  if (source === "aurral" || source === "readonly") claimUnownedAlbum(album);
  return album;
}

function resolveIndexedTrackArtistName(
  trackKey: string | null,
  filePath: string,
  record: ReturnType<typeof buildMetadataRecord>,
) {
  const existingTrack = trackKey ? selectTrackIdentityForScanStmt.get(trackKey) : undefined;
  const performerTag = existingTrack
    ? trackPerformerByIdStmt.get(
        existingTrack.id,
        filePath,
        filePath,
        record.trackArtistName || null,
      )?.artist_tag
    : record.trackArtistName || undefined;
  return performerTag ?? (existingTrack?.artist_name != null ? null : record.artistName);
}

function upsertIndexedTrackRow(params: {
  source: string;
  filePath: string;
  album: Pick<LibraryAlbumsRow, "id" | "metadata_json">;
  record: ReturnType<typeof buildMetadataRecord>;
  listedTrack: ReturnType<typeof findListedTrackForScan>;
  trackKey: string | null;
  downloadedByAurral: boolean;
  effectiveSyncSearch: boolean;
}) {
  const { source, filePath, album, record, listedTrack, trackKey, effectiveSyncSearch } = params;
  const artistName = resolveIndexedTrackArtistName(trackKey, filePath, record);
  const monitored =
    source === "readonly" ? false : source !== "aurral" || params.downloadedByAurral;
  return upsertLibraryTrack({
    identityKey: trackKey,
    mbid: listedTrack?.mbid || record.trackMbid,
    title: resolveIndexedTrackTitle(album, trackKey, record, listedTrack),
    artistName,
    artistMbids: record.trackArtistMbids.length ? record.trackArtistMbids : null,
    metadata: {
      ...readRawLibraryMetadata(listedTrack?.metadata_json),
      ...record.trackMetadata,
    },
    monitored,
    syncSearch: effectiveSyncSearch,
  });
}

// Filing an album lists its other songs, unwatched, before their files arrive. A
// song Aurral then downloads lands on that listed row and keeps its old flag. A
// song that already had a file keeps the choice the person made for it.
const downloadedTrackFileStmt = db.prepare<[number], { 1: number }>(
  "SELECT 1 FROM library_media_files WHERE track_id = ? AND source = 'aurral' LIMIT 1",
);
const watchTrackStmt = db.prepare<[number]>(
  "UPDATE library_tracks SET monitored = 1 WHERE id = ? AND monitored = 0",
);
const watchAlbumTrackStmt = db.prepare<[number, number]>(
  "UPDATE library_album_tracks SET monitored = 1 WHERE album_id = ? AND track_id = ? AND monitored = 0",
);

function watchDownloadedSong(albumId: number, trackId: number) {
  watchTrackStmt.run(trackId);
  watchAlbumTrackStmt.run(albumId, trackId);
}

function persistIndexedAlbumAndTrack(params: {
  source: string;
  filePath: string;
  stat: { size: number; mtimeMs: number };
  record: ReturnType<typeof buildMetadataRecord>;
  downloadedByAurral: boolean;
  effectiveSyncSearch: boolean;
  scanId: number;
  artist: ReturnType<typeof upsertLibraryArtist>;
  target: ReturnType<typeof resolveAlbumTargetForScan>;
  listedTrack: ReturnType<typeof findListedTrackForScan>;
  trackKey: string | null;
}) {
  const album = upsertIndexedAlbumRow({
    source: params.source,
    record: params.record,
    effectiveSyncSearch: params.effectiveSyncSearch,
    artistId: params.artist.id,
    target: params.target,
  });
  const track = upsertIndexedTrackRow({
    source: params.source,
    filePath: params.filePath,
    album,
    record: params.record,
    listedTrack: params.listedTrack,
    trackKey: params.trackKey,
    downloadedByAurral: params.downloadedByAurral,
    effectiveSyncSearch: false,
  });
  const monitored =
    params.source === "readonly" ? false : params.source !== "aurral" || params.downloadedByAurral;
  linkLibraryAlbumTrack({
    albumId: album.id,
    trackId: track.id,
    discNumber: params.record.discNumber,
    trackNumber: params.record.trackNumber,
    monitored,
    position:
      !album.mbid &&
      !album.release_group_mbid &&
      !album.metadata_json?.includes('"requestedRelease"')
        ? { fromFile: params.filePath }
        : "keep",
    syncSearch: params.effectiveSyncSearch,
  });
  if (params.source === "aurral" && monitored && !downloadedTrackFileStmt.get(track.id)) {
    watchDownloadedSong(album.id, track.id);
  }
  const media = upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: params.source,
    path: params.filePath,
    format: path.extname(params.filePath).slice(1).toLowerCase(),
    size: params.stat.size,
    mtimeMs: params.stat.mtimeMs,
    durationMs: params.record.durationMs,
    quality: params.record.quality,
    artistTag: params.record.trackArtistName,
    releaseTagged: !params.target.untagged,
    scanId: params.scanId,
  });
  return { album, track, media };
}

function resolveInitialSyncSearch(
  syncSearch: ScanOptions["syncSearch"] | undefined,
  legacyCount: number,
  searchState: ScanOptions["searchState"],
) {
  const mode = syncSearch ?? true;
  const effective = mode === "auto" ? legacyCount === 0 : mode === true;
  if (!effective && searchState) searchState.synced = false;
  return { syncSearch: mode, effectiveSyncSearch: effective };
}

// restructured is set when anything but a new file changed, so the paths alone don't tell clients what to refresh.
export class ChangedFiles extends Set<string> {
  restructured = false;

  removed(filePaths: string[]) {
    for (const filePath of filePaths) this.add(filePath);
    if (filePaths.length > 0) this.restructured = true;
  }
}

function resolveScanRootSetup(options: Partial<ScanOptions>) {
  const source = options.source ?? "aurral";
  const resolvedRoot = path.resolve(String(options.rootPath || ""));
  const legacyKeyed = findLegacyKeyedLibraryFiles(source);
  const { syncSearch, effectiveSyncSearch } = resolveInitialSyncSearch(
    options.syncSearch,
    legacyKeyed.paths.size,
    options.searchState,
  );
  return {
    source,
    resolvedRoot,
    isExcluded: options.isExcluded ?? (() => false),
    legacyKeyed,
    syncSearch,
    effectiveSyncSearch,
    force: options.force ?? false,
    readSince: options.readSince ?? null,
    metadataReader: options.metadataReader ?? parseFile,
    metadataEnricher: options.metadataEnricher ?? null,
    changedFiles: options.changedFiles ?? new ChangedFiles(),
  };
}

async function reconcileScanMissingFiles(options: {
  source: string;
  resolvedRoot: string;
  isExcluded: (filePath: string) => boolean;
  unseenPaths: Set<string> | null;
  requestedFiles: string[] | null;
  reconcilePaths: string[] | null;
  seenPaths: Set<string>;
  failedPaths: Set<string>;
  missingFilePaths: Set<string>;
  changedFiles: ChangedFiles;
}) {
  if (options.unseenPaths) {
    // A file an older scan took from Aurral's own folders, such as _flows,
    // was never this source's, so it goes instead of waiting to come back.
    const inScope = (filePath: string) =>
      isPathWithin(options.resolvedRoot, filePath) && !options.isExcluded(filePath);
    const unseen = [...options.unseenPaths].filter(
      (filePath) => !options.failedPaths.has(filePath),
    );
    options.changedFiles.removed([
      ...(await forgetMissingFiles(options.source, options.resolvedRoot, unseen.filter(inScope))),
      ...markLibraryMediaFilesUnavailable(
        options.source,
        unseen.filter((filePath) => !inScope(filePath)),
      ),
    ]);
  }
  if (!options.requestedFiles) return;
  const scopes = options.reconcilePaths || options.requestedFiles;
  const matchesReconcileScope = createPathScopeMatcher(scopes);
  const missingIndexedPaths = [...getAvailableLibraryMediaPaths(options.source, scopes)].filter(
    (filePath) =>
      matchesReconcileScope(filePath) &&
      !options.seenPaths.has(filePath) &&
      !options.failedPaths.has(filePath),
  );
  const unavailablePaths = [...options.missingFilePaths, ...missingIndexedPaths];
  if (unavailablePaths.length === 0) return;
  options.changedFiles.removed(
    await forgetMissingFiles(options.source, options.resolvedRoot, unavailablePaths),
  );
}

function resolveExistingMediaStates(
  options: Partial<ScanOptions>,
  source: string,
  requestedFiles: string[] | null,
) {
  const mediaStates =
    options.existingStates ?? (requestedFiles ? null : getLibraryMediaFileStates(source));
  const unseenPaths = requestedFiles || !mediaStates ? null : new Set(mediaStates.keys());
  return { mediaStates, unseenPaths };
}

function followExistingFileBeforeUpsert(
  existing: ReturnType<typeof getLibraryMediaFile>,
  isLegacyPath: boolean,
  params: {
    artistId: number;
    albumKey: string | null;
    albumTitle: string;
    trackKey: string | null;
    title: string;
  },
) {
  if (!existing || isLegacyPath) return null;
  return followLibraryFileIdentity(existing, params);
}

function finishRefiledLibraryFile(
  source: string,
  before: ReturnType<typeof followLibraryFileIdentity> | null,
  next: { albumId: number; trackId: number },
) {
  if (!before) return;
  if (source !== "flow" && source !== "friend") {
    flowPlaylistConfig.moveRefiledLibraryFileReferences({
      fromTrackId: before.currentTrackId,
      fromAlbumId: before.currentAlbumId,
      toTrackId: next.trackId,
      toAlbumId: next.albumId,
    });
  }
  releaseLibraryFileRows(before, next);
}

function recordLegacyMove(
  legacyMoves: Parameters<typeof splitLegacyKeyedLibraryRows>[0],
  existing: ReturnType<typeof getLibraryMediaFile>,
  isLegacyPath: boolean,
  legacyArtistId: number | null,
  next: { trackId: number; albumId: number; artistId: number },
) {
  if (!isLegacyPath || !existing) return;
  legacyMoves.push({
    fromTrackId: existing.track_id,
    toTrackId: next.trackId,
    fromAlbumId: existing.album_id,
    toAlbumId: next.albumId,
    fromArtistId: legacyArtistId,
    toArtistId: next.artistId,
  });
}

function readLegacyArtistId(
  existing: ReturnType<typeof getLibraryMediaFile>,
  isLegacyPath: boolean,
) {
  if (!isLegacyPath || !existing?.album_id) return null;
  return legacyArtistIdStmt.get(existing.album_id)?.artist_id ?? null;
}

export async function scanMusicRoot(options: Partial<ScanOptions> = {}) {
  const setup = resolveScanRootSetup(options);
  const { source, resolvedRoot, isExcluded, legacyKeyed, changedFiles } = setup;
  if (source !== "readonly") await fs.mkdir(resolvedRoot, { recursive: true });
  if (mergeReleaseKeyedLibraryAlbums() > 0) changedFiles.restructured = true;
  const changed = Array.isArray(options.changedPaths)
    ? await resolveChangedFiles(resolvedRoot, options.changedPaths, isExcluded)
    : null;
  const requestedFiles = resolveRequestedScanFiles(
    resolvedRoot,
    changed,
    options.filePaths ?? null,
    isExcluded,
  );
  const reconcilePaths = changed?.reconcilePaths || null;
  if (requestedFiles) options.progress?.total(requestedFiles.length);
  const result = { filesSeen: 0, filesIndexed: 0, filesFailed: 0 };
  const { mediaStates, unseenPaths } = resolveExistingMediaStates(options, source, requestedFiles);
  const legacyMoves: Parameters<typeof splitLegacyKeyedLibraryRows>[0] = [];
  const seenPaths = new Set<string>();
  const failedPaths = new Set<string>();
  const missingFilePaths = new Set<string>();
  let firstFailure: { filePath: string; reason: ReturnType<typeof safeLogDiagnostic> } | null =
    null;
  let pendingParsedCount = 0;
  let effectiveSyncSearch = setup.effectiveSyncSearch;
  const markDeferredSearchSync = () => {
    effectiveSyncSearch = false;
    if (options.searchState) options.searchState.synced = false;
  };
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
    const readIds = setup.readSince == null ? null : libraryMediaFilesReadSince(setup.readSince);
    let readsMarkedAt = Date.now();
    const run = async () => {
      const indexParsedFile = (
        filePath: string,
        stat: { size: number; mtimeMs: number },
        record: ReturnType<typeof buildMetadataRecord>,
        downloadedByAurral: boolean,
      ) => {
        const existing = getLibraryMediaFile({ source, path: filePath });
        const isLegacyPath = legacyKeyed.paths.has(filePath);
        const legacyArtistId = readLegacyArtistId(existing, isLegacyPath);
        const { artist, target } = upsertIndexedArtistAndAlbum(
          record,
          existing,
          effectiveSyncSearch,
          legacyKeyed.albumIds,
        );
        const listedTrack = findListedTrackForScan(
          record,
          existing,
          stat,
          target.albumKey,
          isLegacyPath,
        );
        const trackKey = listedTrack?.identity_key || record.trackKey;
        const before = followExistingFileBeforeUpsert(existing, isLegacyPath, {
          artistId: artist.id,
          albumKey: target.albumKey,
          albumTitle: target.namedAlbum?.title || record.albumName,
          trackKey,
          title: record.title,
        });
        const { album, track, media } = persistIndexedAlbumAndTrack({
          source,
          filePath,
          stat,
          record,
          downloadedByAurral,
          effectiveSyncSearch,
          scanId,
          artist,
          target,
          listedTrack,
          trackKey,
        });
        finishRefiledLibraryFile(source, before, { albumId: album.id, trackId: track.id });
        recordLegacyMove(legacyMoves, existing, isLegacyPath, legacyArtistId, {
          trackId: track.id,
          albumId: album.id,
          artistId: artist.id,
        });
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
                canSkipUnchangedMediaFile(filePath, stat, state, {
                  force: setup.force === true,
                  readSince: setup.readSince,
                  readIds,
                  namedFilePaths: changed?.namedFilePaths,
                  legacyPaths: legacyKeyed.paths,
                })
              ) {
                unseenPaths?.delete(filePath);
                seenPaths.add(filePath);
                if (setup.force === true) {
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
        options.progress?.done(waveFiles.length - pendingFiles.length);
        if (pendingFiles.length === 0) return;
        pendingParsedCount += pendingFiles.length;
        if (
          setup.syncSearch === "auto" &&
          effectiveSyncSearch &&
          pendingParsedCount > INCREMENTAL_SEARCH_LIMIT
        ) {
          markDeferredSearchSync();
        }
        for (let offset = 0; offset < pendingFiles.length; offset += WRITE_BATCH_SIZE) {
          const chunk = pendingFiles.slice(offset, offset + WRITE_BATCH_SIZE);
          const parsedChunk = await mapWithConcurrency(
            chunk,
            PARSE_CONCURRENCY,
            async ({ filePath, stat }) => {
              try {
                let metadata = await setup.metadataReader(filePath, { skipCovers: true });
                if (!(Number(metadata.format?.duration) > 0))
                  metadata = await setup
                    .metadataReader(filePath, {
                      skipCovers: true,
                      duration: true,
                    })
                    .catch(() => metadata);
                const enrichment =
                  typeof setup.metadataEnricher === "function"
                    ? await setup.metadataEnricher(metadata, filePath)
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
          db.transaction(() =>
            withTrackSearchBatch(() => {
              if (!effectiveSyncSearch) markLibrarySearchIndexDirty();
              for (const item of parsedChunk) {
                if (item.error !== null || !item.record) {
                  recordFileFailure(item.filePath, item.error);
                  continue;
                }
                if (!existsSync(item.filePath)) continue;
                try {
                  indexSingleFile(item.filePath, item.stat, item.record, item.downloadedByAurral);
                } catch (error) {
                  resetLibraryScanArtistCache();
                  recordFileFailure(item.filePath, error);
                }
              }
            }),
          ).immediate();
          options.progress?.done(chunk.length);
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
        options.progress?.total(result.filesSeen);
      }
      if (firstFailure) {
        logger.warn("library", "Library scan could not index files", {
          source,
          failed: failedPaths.size,
          example: firstFailure.filePath,
          reason: firstFailure.reason,
        });
      }
      await reconcileScanMissingFiles({
        source,
        resolvedRoot,
        isExcluded,
        unseenPaths,
        requestedFiles,
        reconcilePaths,
        seenPaths,
        failedPaths,
        missingFilePaths,
        changedFiles,
      });
      return result;
    };
    // Files already filed under rows of their own keep what the shared rows
    // had, even when the walk stops partway.
    return run().finally(() => {
      markLibraryMediaFilesRead(unchangedReads, scanId);
      if (legacyMoves.length > 0) {
        if (options.searchState) options.searchState.synced = false;
        markLibrarySearchIndexDirty();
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

type MultiRootOptions = Omit<ScanOptions, "rootPath" | "progress"> & {
  changedFiles: ChangedFiles;
  progressFor: (rootPath: string) => LibraryScanPart | undefined;
};

async function scanTargetedRoots(
  roots: string[],
  changedPaths: string[],
  options: MultiRootOptions,
) {
  const result = { filesSeen: 0, filesIndexed: 0, filesFailed: 0, changed: false };
  for (const rootPath of roots) {
    const paths = changedPaths.filter((changedPath) => isPathWithin(rootPath, changedPath));
    if (paths.length === 0) continue;
    try {
      const scan = await scanMusicRoot({
        ...options,
        rootPath,
        changedPaths: paths,
        progress: options.progressFor(rootPath),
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

async function inspectRootDirectory(rootPath: string) {
  try {
    const rootStat = await fs.stat(rootPath);
    return rootStat.isDirectory() ? "ok" : "error";
  } catch (error) {
    return asAppError(error)?.code === "ENOENT" ? "missing" : "error";
  }
}

async function scanSingleFullRoot(
  rootPath: string,
  mediaStates: ReturnType<typeof getLibraryMediaFileStates>,
  unseenPaths: Set<string>,
  options: MultiRootOptions,
) {
  const status = await inspectRootDirectory(rootPath);
  if (status !== "ok") {
    options.progressFor(rootPath)?.total(0);
    return { scanned: false, failed: status === "error", unmounted: false, scan: null };
  }
  try {
    const filePaths = await collectAudioFiles(rootPath, options.isExcluded);
    const unmounted =
      [...unseenPaths].some((filePath) => isPathWithin(rootPath, filePath)) &&
      (await looksUnmounted(rootPath));
    const scan = await scanMusicRoot({
      ...options,
      rootPath,
      filePaths,
      existingStates: mediaStates,
      progress: options.progressFor(rootPath),
    });
    for (const filePath of filePaths) unseenPaths.delete(filePath);
    return { scanned: true, failed: false, unmounted, scan };
  } catch {
    options.progressFor(rootPath)?.total(0);
    if (options.searchState) options.searchState.synced = false;
    return { scanned: false, failed: true, unmounted: false, scan: null };
  }
}

async function forgetUnseenScannedRootFiles(
  source: string,
  scannedRoots: string[],
  unseenPaths: Set<string>,
  changedFiles: ChangedFiles,
) {
  const forgotten: string[] = [];
  for (const rootPath of scannedRoots) {
    const missingPaths = [...unseenPaths].filter((filePath) => {
      const relative = path.relative(rootPath, filePath);
      return relative && !relative.startsWith("..") && !path.isAbsolute(relative);
    });
    if (missingPaths.length > 0) {
      forgotten.push(...(await forgetMissingFiles(source, rootPath, missingPaths)));
    }
  }
  changedFiles.removed(forgotten);
  if (forgotten.length > 0) reconcileLibraryAlbums();
  return forgotten.length > 0;
}

function normalizeDistinctRootPaths(rootPaths: (string | null | undefined)[]) {
  return [
    ...new Set(
      (Array.isArray(rootPaths) ? rootPaths : [])
        .map((rootPath) => String(rootPath ?? "").trim())
        .filter(Boolean)
        .map((rootPath) => path.resolve(rootPath)),
    ),
  ];
}

async function scanAllFullMusicRoots(
  roots: string[],
  source: string,
  multiRootOptions: MultiRootOptions,
) {
  const mediaStates = getLibraryMediaFileStates(source);
  const unseenPaths = new Set(mediaStates.keys());
  const result = { filesSeen: 0, filesIndexed: 0, filesFailed: 0, rootsMissed: 0, changed: false };
  const scannedRoots: string[] = [];
  let rootsUnmounted = 0;

  for (const rootPath of roots) {
    const rootResult = await scanSingleFullRoot(
      rootPath,
      mediaStates,
      unseenPaths,
      multiRootOptions,
    );
    if (rootResult.failed) result.filesFailed += 1;
    if (rootResult.unmounted) rootsUnmounted += 1;
    if (!rootResult.scan) continue;
    result.filesSeen += rootResult.scan.filesSeen;
    result.filesIndexed += rootResult.scan.filesIndexed;
    result.filesFailed += rootResult.scan.filesFailed;
    result.changed ||= rootResult.scan.changed;
    scannedRoots.push(rootPath);
  }

  if (
    await forgetUnseenScannedRootFiles(
      source,
      scannedRoots,
      unseenPaths,
      multiRootOptions.changedFiles,
    )
  ) {
    result.changed = true;
  }

  result.rootsMissed = roots.length - scannedRoots.length + rootsUnmounted;
  return result;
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
  const roots = normalizeDistinctRootPaths(rootPaths);
  const multiRootOptions: MultiRootOptions = { ...options, changedFiles, progressFor };
  if (Array.isArray(changedPaths)) {
    return scanTargetedRoots(roots, changedPaths, multiRootOptions);
  }
  return scanAllFullMusicRoots(roots, options.source || "aurral", multiRootOptions);
}

export { applyMetadataEnrichment, buildMetadataRecord, AUDIO_EXTENSIONS };
