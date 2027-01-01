import { AsyncLocalStorage } from "node:async_hooks";
import * as v from "valibot";
import { db, dbHelpers } from "../../config/db-sqlite.ts";
import { ensureLibraryRollups, syncLibraryRollups } from "../../config/library-rollups.ts";
import { syncLibrarySearchTrack } from "../librarySearchIndex.ts";
import { invalidateLibraryQueryCache } from "../libraryQueryService.ts";
import { withoutRemasterLabel } from "../trackMatching/titleText.ts";
import { asAppError } from "../../../lib/errors.ts";
import { readRawLibraryMetadata } from "../libraryMetadata.ts";
import type {
  LibraryAlbumsRow,
  LibraryArtistsRow,
  LibraryMediaFilesRow,
  LibraryTracksRow,
  SubsonicPlayQueuesRow,
} from "../../db/rows.ts";

export const now = () => Date.now();

export const stringify = (value: unknown) =>
  value == null ? null : dbHelpers.stringifyJSON(value);

export const normalizeText = (value: unknown) => String(value || "").trim();

const LETTER_SPELLINGS: Record<string, string> = {
  æ: "ae",
  œ: "oe",
  ß: "ss",
  ø: "o",
  đ: "d",
  ð: "d",
  ł: "l",
  þ: "th",
};

const spellLetters = (value: unknown) =>
  normalizeText(value)
    .toLowerCase()
    .replace(/[æœßøđðłþ]/g, (letter) => LETTER_SPELLINGS[letter] ?? letter);

export const hasNonLatinLetters = (value: unknown) =>
  /(?![a-z0-9])[\p{L}\p{N}]/u.test(
    spellLetters(value)
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, ""),
  );

export const asciiKeyPart = (value: unknown) =>
  normalizeText(value)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

// A name with letters ASCII cannot spell keeps them as written, or every
// name written only in such letters, such as Japanese, would share one key.
export const normalizeKeyPart = (value: unknown) =>
  hasNonLatinLetters(value)
    ? normalizeText(value)
        .normalize("NFKC")
        .toLowerCase()
        .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
        .trim()
    : asciiKeyPart(value);

export type KeyPart = (value: unknown) => string;

export const joinFallbackKey = (keyPart: KeyPart, parts: unknown[]) => {
  const normalized = parts.map(keyPart).filter(Boolean);
  return normalized.length ? `name:${normalized.join(":")}` : null;
};

export const MBID_GLOB = [8, 4, 4, 4, 12].map((length) => "[0-9a-f]".repeat(length)).join("-");
export const MBID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function buildIdentityKey(prefix: string, value: unknown) {
  const normalized = normalizeText(value);
  if (!normalized) return null;
  return `${prefix}:${normalized}`;
}

export function buildFallbackIdentityKey(...parts: unknown[]) {
  return joinFallbackKey(normalizeKeyPart, parts);
}

// Names with letters ASCII cannot spell, such as Japanese titles, compare as
// written, since their ASCII keys would drop those letters and match each other.
export const libraryNameKey = (value: string | null | undefined) => {
  const ascii = asciiKeyPart(spellLetters(value));
  return ascii && !hasNonLatinLetters(value)
    ? ascii
    : normalizeText(value).normalize("NFKC").toLowerCase();
};

export function isSameLibraryName(
  left: string | null | undefined,
  right: string | null | undefined,
) {
  const key = libraryNameKey(left);
  return Boolean(key) && key === libraryNameKey(right);
}

// A remastered song keeps its name: "Song (Remastered 2012)" is "Song".
export const songKey = (title: string | null | undefined) =>
  libraryNameKey(withoutRemasterLabel(title));

export const isSameSong = (left: string | null | undefined, right: string | null | undefined) => {
  const key = songKey(left);
  return Boolean(key) && key === songKey(right);
};

export const isNameKey = (key: string | null | undefined) => String(key || "").startsWith("name:");

const SAFE_SUBSONIC_KEY = /^[A-Za-z0-9:._~-]+$/;

export const subsonicId = (kind: string, key: unknown) => {
  const value = String(key);
  return SAFE_SUBSONIC_KEY.test(value)
    ? `${kind}:${value}`
    : `${kind}:${encodeURIComponent(value).replaceAll("%3A", ":")}`;
};

export const getLibraryMediaFileStmt = db.prepare<[string, string], LibraryMediaFilesRow>(
  "SELECT * FROM library_media_files WHERE source = ? AND path = ?",
);

type ResolvedArtistEntry = { id: number; keys: string[] };

type LibraryScanStore = {
  changed: boolean;
  resolvedArtists?: Map<string, ResolvedArtistEntry[]>;
  resolvedArtistsById?: Map<number, ResolvedArtistEntry>;
  resolvedArtistsVersion?: number;
  resolvedArtistsDataVersion?: number;
  syncedSearchArtists?: Set<number>;
  syncedSearchAlbums?: Set<number>;
};

let libraryScanDepth = 0;
let libraryCacheInvalidationPending = false;
let resolvedArtistsVersion = 0;
const libraryScanContext = new AsyncLocalStorage<LibraryScanStore>();
const readDataVersion = () => Number(db.pragma("data_version", { simple: true }) || 0);

export const invalidateLibraryCache = () => {
  const scan = libraryScanContext.getStore();
  if (scan) {
    scan.changed = true;
    libraryCacheInvalidationPending = true;
    return;
  }
  try {
    if (!db.inTransaction) ensureLibraryRollups(db);
  } finally {
    invalidateLibraryQueryCache();
  }
};

export const bumpResolvedArtistsVersion = () => {
  resolvedArtistsVersion += 1;
};

type NamedArtist = Pick<LibraryArtistsRow, "id" | "mbid" | "name" | "metadata_json">;

const selectAllResolvedArtistsStmt = db.prepare<[string], NamedArtist>(
  "SELECT id, mbid, name, metadata_json FROM library_artists WHERE lower(mbid) GLOB ? ORDER BY id",
);

// An artist answers to the English name and the original one.
export const artistNames = (artist: Pick<NamedArtist, "name" | "metadata_json">) =>
  withNativeName(artist.name, artist.metadata_json, "nativeName");

export const albumNames = (album: Pick<LibraryAlbumsRow, "title" | "metadata_json">) =>
  withNativeName(album.title, album.metadata_json, "nativeTitle");

export const trackNames = (track: Pick<LibraryTracksRow, "title" | "metadata_json">) =>
  withNativeName(track.title, track.metadata_json, "nativeTitle");

function withNativeName(name: string, metadataJson: string | null, key: string) {
  const native = metadataJson?.includes(`"${key}"`)
    ? readRawLibraryMetadata(metadataJson)[key]
    : null;
  return typeof native === "string" ? [name, native] : [name];
}

export const artistNameKeys = (artist: Pick<NamedArtist, "name" | "metadata_json">) => [
  ...new Set(artistNames(artist).flatMap((name) => buildFallbackIdentityKey("artist", name) ?? [])),
];

function indexResolvedArtist(scan: LibraryScanStore, artist: NamedArtist) {
  const entry = { id: artist.id, keys: artistNameKeys(artist) };
  for (const key of entry.keys) {
    const bucket = scan.resolvedArtists?.get(key);
    if (bucket) bucket.push(entry);
    else scan.resolvedArtists?.set(key, [entry]);
  }
  scan.resolvedArtistsById?.set(artist.id, entry);
}

export function getScanResolvedArtists() {
  const scan = libraryScanContext.getStore();
  if (!scan) return null;
  const dataVersion = readDataVersion();
  if (
    !scan.resolvedArtists ||
    scan.resolvedArtistsVersion !== resolvedArtistsVersion ||
    scan.resolvedArtistsDataVersion !== dataVersion
  ) {
    scan.resolvedArtists = new Map();
    scan.resolvedArtistsById = new Map();
    for (const row of selectAllResolvedArtistsStmt.iterate(MBID_GLOB)) {
      indexResolvedArtist(scan, row);
    }
    scan.resolvedArtistsVersion = resolvedArtistsVersion;
    scan.resolvedArtistsDataVersion = dataVersion;
  }
  return scan.resolvedArtists;
}

function removeFromScanResolvedArtistMap(scan: LibraryScanStore, artistId: number) {
  if (!scan.resolvedArtists || !scan.resolvedArtistsById) return;
  const previous = scan.resolvedArtistsById.get(artistId);
  if (!previous) return;
  scan.resolvedArtistsById.delete(artistId);
  for (const key of previous.keys) {
    const remaining = (scan.resolvedArtists.get(key) ?? []).filter(({ id }) => id !== artistId);
    if (remaining.length > 0) scan.resolvedArtists.set(key, remaining);
    else scan.resolvedArtists.delete(key);
  }
}

export function removeScanResolvedArtist(artistId: number) {
  const previousVersion = resolvedArtistsVersion;
  resolvedArtistsVersion += 1;
  const scan = libraryScanContext.getStore();
  if (!scan?.resolvedArtists || !scan.resolvedArtistsById) return;
  if (scan.resolvedArtistsVersion !== previousVersion) return;
  removeFromScanResolvedArtistMap(scan, artistId);
  scan.resolvedArtistsVersion = resolvedArtistsVersion;
}

export function indexScanResolvedArtist(row: NamedArtist) {
  const previousVersion = resolvedArtistsVersion;
  resolvedArtistsVersion += 1;
  const scan = libraryScanContext.getStore();
  if (!scan?.resolvedArtists || !scan.resolvedArtistsById) return;
  if (scan.resolvedArtistsVersion !== previousVersion) return;
  removeFromScanResolvedArtistMap(scan, row.id);
  if (row.mbid && MBID_PATTERN.test(row.mbid)) indexResolvedArtist(scan, row);
  scan.resolvedArtistsVersion = resolvedArtistsVersion;
}

export function resetLibraryScanArtistCache() {
  resolvedArtistsVersion += 1;
  const scan = libraryScanContext.getStore();
  if (!scan) return;
  scan.resolvedArtists = undefined;
  scan.resolvedArtistsById = undefined;
  scan.resolvedArtistsVersion = undefined;
  scan.resolvedArtistsDataVersion = undefined;
  scan.syncedSearchArtists?.clear();
  scan.syncedSearchAlbums?.clear();
}

export function isScanSearchSynced(kind: "artist" | "album", id: number) {
  const scan = libraryScanContext.getStore();
  if (!scan) return false;
  return kind === "artist"
    ? Boolean(scan.syncedSearchArtists?.has(id))
    : Boolean(scan.syncedSearchAlbums?.has(id));
}

export function markScanSearchSynced(kind: "artist" | "album", id: number) {
  const scan = libraryScanContext.getStore();
  if (!scan) return;
  if (kind === "artist") {
    scan.syncedSearchArtists ??= new Set();
    scan.syncedSearchArtists.add(id);
  } else {
    scan.syncedSearchAlbums ??= new Set();
    scan.syncedSearchAlbums.add(id);
  }
}

let activeSearchTrackBatch: Set<number> | null = null;

export function queueBatchSearchTrack(trackId: number) {
  if (!activeSearchTrackBatch) return false;
  activeSearchTrackBatch.add(trackId);
  return true;
}

export function withTrackSearchBatch<T>(fn: () => T): T {
  if (!db.inTransaction) {
    throw new Error("withTrackSearchBatch must run inside a database transaction");
  }
  if (activeSearchTrackBatch) return fn();
  const pending = new Set<number>();
  activeSearchTrackBatch = pending;
  try {
    const result = fn();
    for (const id of pending) syncLibrarySearchTrack(id);
    syncLibraryRollups(db);
    return result;
  } finally {
    activeSearchTrackBatch = null;
  }
}

type LibraryScanCounts = {
  filesSeen?: number;
  filesIndexed?: number;
  filesFailed?: number;
};

export function beginLibraryScan({
  source,
  rootPath = null,
}: { source?: string; rootPath?: string | null } = {}) {
  const startedAt = now();
  const result = db
    .prepare<[string, string | null, number]>(
      `INSERT INTO library_scan_runs (source, root_path, status, started_at)
       VALUES (?, ?, 'running', ?)`,
    )
    .run(normalizeText(source), rootPath ? normalizeText(rootPath) : null, startedAt);
  return Number(result.lastInsertRowid);
}

export function finishLibraryScan(
  scanId: number,
  {
    status = "complete",
    error = null,
    filesSeen = 0,
    filesIndexed = 0,
    filesFailed = 0,
  }: { status?: string; error?: unknown } & LibraryScanCounts = {},
) {
  db.prepare<[string, number, string | null, number, number, number, number]>(
    `UPDATE library_scan_runs
     SET status = ?, completed_at = ?, error = ?, files_seen = ?, files_indexed = ?, files_failed = ?
     WHERE id = ?`,
  ).run(
    status,
    now(),
    error ? String(error) : null,
    Number(filesSeen) || 0,
    Number(filesIndexed) || 0,
    Number(filesFailed) || 0,
    scanId,
  );
}

export async function withLibraryScan<T extends LibraryScanCounts>(
  source: string,
  rootPath: string | null,
  run: (scanId: number) => Promise<T>,
) {
  const parentScan = libraryScanContext.getStore();
  const scan = { changed: false };
  return libraryScanContext.run(scan, async () => {
    libraryScanDepth += 1;
    let scanId: number | undefined;
    try {
      scanId = beginLibraryScan({ source, rootPath });
      const result = await run(scanId);
      finishLibraryScan(scanId, { ...result, status: "complete" });
      return { scanId, ...result, changed: scan.changed, status: "complete" };
    } catch (error) {
      const failure = asAppError(error);
      if (scanId) finishLibraryScan(scanId, { status: "failed", error: failure?.message });
      throw error;
    } finally {
      if (scan.changed && parentScan) parentScan.changed = true;
      libraryScanDepth -= 1;
      if (libraryScanDepth === 0 && libraryCacheInvalidationPending) {
        libraryCacheInvalidationPending = false;
        try {
          ensureLibraryRollups(db);
        } finally {
          invalidateLibraryQueryCache();
        }
      }
    }
  });
}

export const copyLibraryMarks = (entityKind: string, fromKey: string, toKey: string | null) => {
  const stars = db
    .prepare<[string | null, string, string]>(
      `INSERT OR IGNORE INTO subsonic_stars (user_id, entity_kind, entity_key, created_at)
       SELECT user_id, entity_kind, ?, created_at
       FROM subsonic_stars
       WHERE entity_kind = ? AND entity_key = ?`,
    )
    .run(toKey, entityKind, fromKey).changes;
  const ratings = db
    .prepare<[string | null, string, string]>(
      `INSERT OR IGNORE INTO subsonic_ratings (user_id, entity_kind, entity_key, rating, updated_at)
       SELECT user_id, entity_kind, ?, rating, updated_at
       FROM subsonic_ratings
       WHERE entity_kind = ? AND entity_key = ?`,
    )
    .run(toKey, entityKind, fromKey).changes;
  return stars + ratings > 0;
};

export const deleteLibraryMarks = (entityKind: string, key: string) => {
  const stars = db
    .prepare<[string, string]>(
      "DELETE FROM subsonic_stars WHERE entity_kind = ? AND entity_key = ?",
    )
    .run(entityKind, key).changes;
  const ratings = db
    .prepare<[string, string]>(
      "DELETE FROM subsonic_ratings WHERE entity_kind = ? AND entity_key = ?",
    )
    .run(entityKind, key).changes;
  return stars + ratings > 0;
};

export function moveLibraryMarks(entityKind: string, fromKey: string, toKey: string | null) {
  if (fromKey === toKey) return false;
  const copied = copyLibraryMarks(entityKind, fromKey, toKey);
  return deleteLibraryMarks(entityKind, fromKey) || copied;
}

export const moveLibraryArtistMarks = (fromKey: string, toKey: string | null) =>
  moveLibraryMarks("artist", fromKey, toKey);

export function moveQueuedLibrarySong(fromKey: string, toKey: string) {
  const from = subsonicId("song", fromKey).slice("song:".length);
  const to = subsonicId("song", toKey).slice("song:".length);
  const move = (id: string) =>
    id.replace(/^(song:|album-song:\d+:)(.+)$/, (whole, prefix: string, key: string) =>
      key === from ? `${prefix}${to}` : whole,
    );
  for (const queue of db
    .prepare<[], Pick<SubsonicPlayQueuesRow, "user_id" | "song_ids" | "current_song">>(
      "SELECT user_id, song_ids, current_song FROM subsonic_play_queues",
    )
    .all()) {
    const ids = dbHelpers.readJSON(v.array(v.string()), queue.song_ids, "play queue");
    if (!ids) continue;
    const movedIds = JSON.stringify(ids.map(move));
    const movedSong = queue.current_song && move(queue.current_song);
    if (movedIds === queue.song_ids && movedSong === queue.current_song) continue;
    db.prepare<[string, string | null, number]>(
      "UPDATE subsonic_play_queues SET song_ids = ?, current_song = ? WHERE user_id = ?",
    ).run(movedIds, movedSong, queue.user_id);
  }
}

export function resolveManualIdentityKey(
  table: "library_artists" | "library_albums",
  rowId: number,
  mbid: string | null,
  prefix: "mbid" | "release-group",
  fallbackKey: string | null,
) {
  if (mbid) return buildIdentityKey(prefix, mbid);
  const fallbackTaken = db
    .prepare<[number, string | null], { 1: number }>(
      `SELECT 1 FROM ${table} WHERE id != ? AND identity_key = ?`,
    )
    .get(rowId, fallbackKey);
  return fallbackTaken ? `${fallbackKey}:${rowId}` : fallbackKey;
}
