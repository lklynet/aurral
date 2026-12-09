import { readdirSync, type Dirent } from "fs";
import path from "path";
import { db } from "../config/db-sqlite.ts";
import type { LibraryAlbumsRow, LibraryArtistsRow, LibraryMediaFilesRow } from "../db/rows.ts";
import {
  getStoredDownloadFolderPath,
  resolveDefaultDownloadRoot,
  resolveEnvDownloadFolder,
} from "./downloadFolderConfig.ts";
import {
  buildTrackFileName,
  MAX_PATH_COMPONENT_BYTES,
  MAX_SANITIZED_PART_BYTES,
  sanitizePathPart,
  TRUNCATED_HASH_MARKER,
  truncatePathBytes,
} from "./downloadUtils.ts";
import { readLibraryMetadata } from "./libraryMetadata.ts";

export const PLAYLIST_FILES_DIR = "_playlists";
export const AURRAL_FLOWS_DIR = "_flows";
export const LEGACY_PLAYLIST_DIR = "aurral-weekly-flow";

function defaultPlaylistRoot() {
  return resolveDefaultDownloadRoot();
}

export function resolveDownloadRoot(explicitRoot?: string | null) {
  const override = String(explicitRoot ?? "").trim();
  if (override) {
    return path.isAbsolute(override) ? override : path.resolve(process.cwd(), override);
  }

  const stored = getStoredDownloadFolderPath();
  if (stored) {
    return path.isAbsolute(stored) ? stored : path.resolve(process.cwd(), stored);
  }

  const envDownloadFolder = resolveEnvDownloadFolder();
  if (envDownloadFolder) {
    return envDownloadFolder;
  }

  return defaultPlaylistRoot();
}

const folderKey = (name: string) =>
  name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc`]/g, "'")
    .replace(/[\u2010-\u2015]/g, "-");

const FOLDER_SUFFIX_PATTERN = / \(([^()]+)\)$/;

function splitFolderSuffix(name: string) {
  const match = FOLDER_SUFFIX_PATTERN.exec(name);
  if (!match || match[1] === undefined) return null;
  return { base: name.slice(0, match.index), suffix: match[1] };
}

function truncatedParts(name: string) {
  const match = TRUNCATED_HASH_MARKER.exec(name);
  if (!match) return null;
  return {
    prefix: folderKey(name.slice(0, match.index)),
    hash: match[0],
  };
}

function normalizeTruncatedCandidate(entryName: string, targetName: string, bytes: number) {
  if (TRUNCATED_HASH_MARKER.test(entryName)) return entryName;
  if (bytes > MAX_SANITIZED_PART_BYTES) return sanitizePathPart(entryName, "");
  const targetBytes = Buffer.byteLength(targetName, "utf8");
  return bytes > targetBytes ? truncatePathBytes(entryName, targetBytes) : entryName;
}

function matchesTruncatedBase(entryName: string, targetName: string) {
  const target = truncatedParts(targetName);
  if (!target) return false;
  const bytes = Buffer.byteLength(entryName, "utf8");
  if (bytes > MAX_PATH_COMPONENT_BYTES) return false;
  const candidateName = normalizeTruncatedCandidate(entryName, targetName, bytes);
  const candidate = truncatedParts(candidateName);
  if (!candidate || candidate.hash !== target.hash) return false;
  return (
    candidate.prefix === target.prefix ||
    candidate.prefix.startsWith(target.prefix) ||
    target.prefix.startsWith(candidate.prefix)
  );
}

function matchesTruncatedSuffix(entrySuffix: string, targetSuffix: string) {
  if (folderKey(entrySuffix) === folderKey(targetSuffix)) return true;
  if (!TRUNCATED_HASH_MARKER.test(targetSuffix)) return false;
  return matchesTruncatedBase(entrySuffix, targetSuffix);
}

function matchesTruncatedFolder(entryName: string, targetName: string) {
  if (matchesTruncatedBase(entryName, targetName)) return true;
  const targetSplit = splitFolderSuffix(targetName);
  const entrySplit = splitFolderSuffix(entryName);
  if (!targetSplit || !entrySplit) return false;
  if (!matchesTruncatedSuffix(entrySplit.suffix, targetSplit.suffix)) return false;
  return (
    folderKey(entrySplit.base) === folderKey(targetSplit.base) ||
    matchesTruncatedBase(entrySplit.base, targetSplit.base)
  );
}

function hasTruncatedHash(name: string) {
  if (TRUNCATED_HASH_MARKER.test(name)) return true;
  const split = splitFolderSuffix(name);
  return (
    split !== null &&
    (TRUNCATED_HASH_MARKER.test(split.base) || TRUNCATED_HASH_MARKER.test(split.suffix))
  );
}

function existingEntryName(directory: string, name: string, isKind: (entry: Dirent) => boolean) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return null;
  }
  if (entries.some((entry) => entry.name === name && isKind(entry))) return name;
  const key = folderKey(name);
  const matched =
    entries
      .filter((entry) => isKind(entry) && folderKey(entry.name) === key)
      .map((entry) => entry.name)
      .sort()[0] || null;
  if (matched || !hasTruncatedHash(name)) return matched;
  return (
    entries
      .filter(
        (entry) => entry.isDirectory() && isKind(entry) && matchesTruncatedFolder(entry.name, name),
      )
      .map((entry) => entry.name)
      .sort()[0] || null
  );
}

// Names that differ only in case or quote and dash style are one folder, so a
// change in how a name is written never starts a second folder beside it.
const existingFolderName = (directory: string, name: string) =>
  existingEntryName(directory, name, (entry) => entry.isDirectory()) || name;

// The file already at this name, however its case or quotes are written.
export function findLibraryFileVariant(filePath: string) {
  const name = existingEntryName(
    path.dirname(filePath),
    path.basename(filePath),
    (entry) => !entry.isDirectory(),
  );
  return name ? path.join(path.dirname(filePath), name) : null;
}

export const libraryPathKey = (filePath: string) => folderKey(path.resolve(filePath));

type FolderAlbum = Pick<LibraryAlbumsRow, "id" | "artist_id" | "title" | "release_group_mbid">;

const groupAlbumStmt = db.prepare<[string, string, string], FolderAlbum>(
  `SELECT id, artist_id, title, release_group_mbid FROM library_albums
   WHERE release_group_mbid = ? OR mbid = ?
   ORDER BY release_group_mbid = ? DESC, id
   LIMIT 1`,
);
const artistAlbumsStmt = db.prepare<
  [number],
  Pick<LibraryAlbumsRow, "id" | "title" | "release_group_mbid">
>("SELECT id, title, release_group_mbid FROM library_albums WHERE artist_id = ?");
const albumDetailsStmt = db.prepare<
  [number],
  Pick<LibraryAlbumsRow, "release_date" | "metadata_json">
>("SELECT release_date, metadata_json FROM library_albums WHERE id = ?");
const artistByMbidStmt = db.prepare<[string], Pick<LibraryArtistsRow, "id">>(
  "SELECT id FROM library_artists WHERE mbid = ? ORDER BY id LIMIT 1",
);
const albumFilesStmt = db.prepare<[number], Pick<LibraryMediaFilesRow, "path">>(
  "SELECT path FROM library_media_files WHERE album_id = ? AND source = 'aurral' AND available = 1",
);

const MAX_ALBUM_FOLDER_BYTES = 240;
const MAX_ALBUM_SUFFIX_BYTES = 60;

const albumDirName = (title: unknown) => sanitizePathPart(title, "Unknown Album");

function trimPreservingHash(value: string, maxBytes: number) {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const hashMatch = TRUNCATED_HASH_MARKER.exec(value);
  if (!hashMatch) return truncatePathBytes(value, maxBytes);
  const hash = hashMatch[0];
  const prefixBudget = maxBytes - Buffer.byteLength(hash, "utf8");
  if (prefixBudget < 1) return truncatePathBytes(value, maxBytes);
  let prefix = "";
  let bytes = 0;
  for (const char of value.slice(0, hashMatch.index)) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (bytes + charBytes > prefixBudget) break;
    prefix += char;
    bytes += charBytes;
  }
  const trimmed = prefix.replace(/[\s.]+$/g, "");
  return trimmed ? `${trimmed}${hash}` : hash.slice(1);
}

function suffixedAlbumDirName(title: string, suffix: string) {
  const boundedSuffix = truncatePathBytes(suffix, MAX_ALBUM_SUFFIX_BYTES);
  if (!boundedSuffix) return title;
  const tail = ` (${boundedSuffix})`;
  const head =
    trimPreservingHash(
      title,
      Math.max(1, MAX_ALBUM_FOLDER_BYTES - Buffer.byteLength(tail, "utf8")),
    ) || "Unknown Album";
  return `${head}${tail}`;
}

function homeFolder(albumId: number) {
  const counts = new Map<string, number>();
  for (const file of albumFilesStmt.all(albumId)) {
    const name = path.basename(path.dirname(file.path));
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return (
    [...counts].toSorted(([a, left], [b, right]) => right - left || a.localeCompare(b))[0]?.[0] ??
    null
  );
}

function albumFolderFacts(albumId: number) {
  const details = albumDetailsStmt.get(albumId);
  const metadata = readLibraryMetadata(details?.metadata_json);
  return {
    aurral: metadata?.librarySource === "aurral",
    year: /^\d{4}/.exec(details?.release_date ?? "")?.[0] ?? null,
    disambiguation: sanitizePathPart(metadata?.disambiguation, "") || null,
  };
}

// An album's names are its title, alone or with a year or its disambiguation.
function isAlbumName(name: string, title: string, disambiguation: string | null) {
  const key = folderKey(title);
  const nameKey = folderKey(name);
  const split = splitFolderSuffix(name);
  return (
    nameKey === key ||
    matchesTruncatedBase(name, title) ||
    (nameKey.startsWith(key) && /^ \(\d{4}\)$/.test(nameKey.slice(key.length))) ||
    (split !== null && /^\d{4}$/.test(split.suffix) && matchesTruncatedBase(split.base, title)) ||
    (disambiguation !== null &&
      (nameKey === folderKey(`${title} (${disambiguation})`) ||
        nameKey === folderKey(suffixedAlbumDirName(title, disambiguation)) ||
        matchesTruncatedFolder(name, suffixedAlbumDirName(title, disambiguation))))
  );
}

// Albums of one artist that share a title each get a folder. An album keeps
// a folder named for it that holds its files, the oldest album first when two
// share one. Any other takes the title, then the title with its year, or with
// its disambiguation when another of them came out that year. Returns null
// when the album keeps today's name. An album the Library has no row for yet
// counts as its newest.
const PENDING_ALBUM = Number.MAX_SAFE_INTEGER;

type SameTitleAlbumEntry = {
  id: number;
  home: string | null;
  aurral: boolean;
  year: string | null;
  disambiguation: string | null;
};

function makeFolderClaimKey(title: string, key: string) {
  return (name: string) => {
    if (matchesTruncatedBase(name, title)) return key;
    const split = splitFolderSuffix(name);
    if (split && (folderKey(split.base) === key || matchesTruncatedBase(split.base, title))) {
      return `${key} (${folderKey(truncatePathBytes(split.suffix, MAX_ALBUM_SUFFIX_BYTES))})`;
    }
    return folderKey(name);
  };
}

function pickFreeAlbumFolderName(
  entry: SameTitleAlbumEntry,
  albums: SameTitleAlbumEntry[],
  title: string,
  held: Set<string>,
  folderClaimKey: (name: string) => string,
) {
  const sharedYear =
    entry.year && albums.some((other) => other !== entry && other.year === entry.year);
  const suffixes = sharedYear
    ? [entry.disambiguation, entry.year]
    : [entry.year, entry.disambiguation];
  const free = [
    title,
    ...suffixes.flatMap((suffix) => (suffix ? [suffixedAlbumDirName(title, suffix)] : [])),
  ].find((name) => !held.has(folderClaimKey(name)));
  if (free) {
    held.add(folderClaimKey(free));
    return free;
  }
  if (entry.home !== null && isAlbumName(entry.home, title, entry.disambiguation)) {
    return entry.home;
  }
  return title;
}

function assignSameTitleFolders(
  albums: SameTitleAlbumEntry[],
  rows: Pick<LibraryAlbumsRow, "title">[],
  title: string,
  key: string,
) {
  const folderClaimKey = makeFolderClaimKey(title, key);
  const held = new Set(
    rows
      .map((row) => folderClaimKey(albumDirName(row.title)))
      .filter((rowKey) => rowKey.startsWith(`${key} (`)),
  );
  const folders = new Map<number, string>();
  for (const entry of albums) {
    if (!entry.home || !isAlbumName(entry.home, title, entry.disambiguation)) continue;
    const claim = folderClaimKey(entry.home);
    if (held.has(claim)) continue;
    held.add(claim);
    folders.set(entry.id, entry.home);
  }
  for (const entry of albums) {
    if (folders.has(entry.id)) continue;
    folders.set(entry.id, pickFreeAlbumFolderName(entry, albums, title, held, folderClaimKey));
  }
  return folders;
}

function sameTitleFolder(album: FolderAlbum, pendingYear: string | null = null) {
  const group = album.release_group_mbid;
  if (!group) return null;
  const title = albumDirName(album.title);
  const key = folderKey(title);
  const rows = artistAlbumsStmt.all(album.artist_id);
  const named = rows.filter((row) => {
    if (row.id !== album.id && (!row.release_group_mbid || row.release_group_mbid === group)) {
      return false;
    }
    const rowDir = albumDirName(row.title);
    return folderKey(rowDir) === key || matchesTruncatedFolder(rowDir, title);
  });
  const albums: SameTitleAlbumEntry[] = named
    .map((row) => ({ id: row.id, home: homeFolder(row.id), ...albumFolderFacts(row.id) }))
    .concat(
      album.id === PENDING_ALBUM
        ? [{ id: album.id, home: null, aurral: true, year: pendingYear, disambiguation: null }]
        : [],
    )
    .filter((entry) => entry.home || entry.aurral || entry.id === album.id)
    .toSorted((left, right) => left.id - right.id);
  if (albums.length < 2) {
    const own = albums.find((entry) => entry.id === album.id);
    const home = own?.home;
    if (!own || !home || folderKey(home) === key) return null;
    return isAlbumName(home, title, own.disambiguation) ? home : null;
  }
  return assignSameTitleFolders(albums, rows, title, key).get(album.id) ?? null;
}

type DownloadAlbum = {
  albumMbid?: string | null;
  artistMbid?: string | null;
  albumName?: string | null;
  releaseYear?: string | number | null;
};

// The album is a Library album, or a download's album.
export type LibraryFolderAlbum = FolderAlbum | DownloadAlbum | null | undefined;

const lowerId = (value: unknown) =>
  String(value ?? "")
    .trim()
    .toLowerCase();

export function libraryAlbumFolder(album: LibraryFolderAlbum) {
  if (!album) return null;
  if ("artist_id" in album) return sameTitleFolder(album);
  const mbid = lowerId(album.albumMbid);
  if (!mbid) return null;
  const row = groupAlbumStmt.get(mbid, mbid, mbid);
  if (row) return sameTitleFolder(row);
  const artistMbid = lowerId(album.artistMbid);
  const artist = artistMbid ? artistByMbidStmt.get(artistMbid) : null;
  if (!artist || !album.albumName) return null;
  return sameTitleFolder(
    { id: PENDING_ALBUM, artist_id: artist.id, title: album.albumName, release_group_mbid: mbid },
    /^\d{4}/.exec(String(album.releaseYear ?? ""))?.[0] ?? null,
  );
}

export function buildTrackDestination(
  playlistId: string | null | undefined,
  artistDir: string | null | undefined,
  albumDir: string | null | undefined,
  {
    ephemeral = false,
    root,
    album,
  }: { ephemeral?: boolean; root?: string | null; album?: LibraryFolderAlbum } = {},
) {
  const artist = String(artistDir || "Unknown Artist");
  const named = String(albumDir || "Unknown Album");
  if (ephemeral) return path.posix.join(AURRAL_FLOWS_DIR, String(playlistId || ""), artist, named);
  const base = root || resolveDownloadRoot();
  const artistName = existingFolderName(base, artist);
  return path.posix.join(
    artistName,
    existingFolderName(path.join(base, artistName), libraryAlbumFolder(album) ?? named),
  );
}

// The Library's naming: Artist/Album/07 - Title.ext, or 2-07 - Title.ext past
// the first disc, under the Library folder.
export function buildLibraryTrackPath(
  root: string,
  track: {
    artistName?: string | null;
    albumFolder?: string | null;
    albumName?: string | null;
    trackName?: string | null;
    trackNumber?: number | null;
    discNumber?: number | null;
  },
  ext: string,
) {
  const albumDir = track.albumFolder
    ? sanitizePathPart(track.albumFolder, "Unknown Album", MAX_PATH_COMPONENT_BYTES)
    : albumDirName(track.albumName);
  return path.resolve(
    root,
    buildTrackDestination(null, sanitizePathPart(track.artistName, "Unknown Artist"), albumDir, {
      root,
    }),
    buildTrackFileName(track, String(ext || "").toLowerCase()),
  );
}

export function isPathInsideRoot(candidatePath: string, rootPath: string) {
  const relative = path.relative(rootPath, candidatePath);
  const leaves = relative === ".." || relative.startsWith(`..${path.sep}`);
  return relative !== "" && !leaves && !path.isAbsolute(relative);
}
