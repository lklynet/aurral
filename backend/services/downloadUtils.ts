import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import path from "path";
import Database from "better-sqlite3";
import * as v from "valibot";
import fs from "fs/promises";
import { createReadStream, createWriteStream } from "fs";
import { pipeline } from "stream/promises";
import type { ICommonTagsResult, IAudioMetadata } from "music-metadata";
import { asAppError } from "../../lib/errors.ts";
import { logger, safeLogDiagnostic } from "./logger.ts";
import {
  AURRAL_IDENTITY_TAG,
  readAudioTags,
  releaseEditionTags,
  writeAudioTags,
  type AudioTagField,
} from "./audioTags.ts";
import {
  getAlbumByMbid,
  getArtistByMbid,
  getCachedArtistByMbid,
  isMetadataNotFoundError,
} from "./providers/metadataProvider.ts";
import type { NormalizedAlbum } from "./providers/metadataMappers.ts";
import { isNzbSource } from "./usenetClientCommon.ts";
import { formatArtistCredit, isVariousArtistsCredit } from "../../lib/artistCredit.ts";
import { isPlaceholderArtist, normalizeCatalogGenres, normalizeRawGenres } from "./genrePolicy.ts";
import { getStoredCatalogGenres, recordCatalogGenres } from "./libraryCatalogGenres.ts";
import { db } from "../config/db-sqlite.ts";
import type { LibraryAlbumsRow } from "../db/rows.ts";

const AURRAL_IDENTITY_PREFIX = `${AURRAL_IDENTITY_TAG}=`;

export type DownloadTrackFields = {
  artistName?: string | null;
  albumArtist?: string | null;
  trackName?: string | null;
  albumName?: string | null;
  artistMbid?: string | null;
  albumMbid?: string | null;
  releaseMbid?: string | null;
  trackMbid?: string | null;
  recordingMbidAliases?: string[] | null;
  releaseYear?: string | number | null;
  durationMs?: number | null;
  trackNumber?: number | null;
  discNumber?: number | null;
  albumTrackCount?: number | null;
  albumTrackTitles?: string[] | null;
  artistAliases?: string[] | null;
  manualReplacementSearch?: boolean;
  sourceVideoId?: string | null;
};

const aurralIdentitySchema = v.object({
  artistMbid: v.optional(v.string()),
  albumMbid: v.optional(v.string()),
  trackMbid: v.optional(v.string()),
});

export type AurralIdentity = v.InferOutput<typeof aurralIdentitySchema>;

const parseIdentity = (text: string) => {
  try {
    const parsed = v.safeParse(aurralIdentitySchema, JSON.parse(text));
    return parsed.success ? parsed.output : null;
  } catch {
    return null;
  }
};

type IdentitySource = {
  native?: IAudioMetadata["native"];
  common?: Partial<ICommonTagsResult>;
};

type BlockedJobFields = {
  remoteFilename?: string | null;
  stagingPath?: string | null;
  downloadSource?: string | null;
  releaseTitle?: string | null;
};

export const MAX_PATH_COMPONENT_BYTES = 255;
export const MAX_SANITIZED_PART_BYTES = 200;
export const MAX_TRACK_FILENAME_BYTES = 230;
export const TRUNCATED_HASH_MARKER = /~[0-9a-f]{6}$/;
const TRUNCATED_HASH_SUFFIX_BYTES = 7;

const pathHashKey = (value: string) =>
  value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc`]/g, "'")
    .replace(/[\u2010-\u2015]/g, "-");

// Linux ext4 enforces 255 UTF-8 bytes per path component. Truncating by code
// points keeps UTF-8 valid, leaves room for suffixes and sidecars, and appends
// a short hash so distinct long titles do not collapse onto one another or onto
// a shorter title.
export function truncatePathBytes(value: string, maxBytes: number) {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const suffix =
    maxBytes >= TRUNCATED_HASH_SUFFIX_BYTES + 2
      ? `~${createHash("sha256").update(pathHashKey(value)).digest("hex").slice(0, 6)}`
      : "";
  const headBudget = maxBytes - Buffer.byteLength(suffix, "utf8");
  let result = "";
  let bytes = 0;
  for (const char of value) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (bytes + charBytes > headBudget) break;
    result += char;
    bytes += charBytes;
  }
  const head = result.replace(/[\s.]+$/g, "");
  return head ? `${head}${suffix}` : suffix.slice(1);
}

const UNSAFE_PATH_CHARS = new Set(["<", ">", ":", '"', "/", "\\", "|", "?", "*"]);

function replaceUnsafePathChars(value: string) {
  let out = "";
  for (const char of value) {
    const code = char.charCodeAt(0);
    out += code <= 0x1f || code === 0x7f || UNSAFE_PATH_CHARS.has(char) ? "_" : char;
  }
  return out;
}

// A leading dot hides a file or folder from most scanners, and SMB and NTFS
// reject a name ending in a dot, so names never start or end with one.
export function sanitizePathPart(
  value: unknown,
  fallback = "Unknown",
  maxBytes = MAX_SANITIZED_PART_BYTES,
) {
  const text = replaceUnsafePathChars(String(value || "")).replace(/^[\s.]+|[\s.]+$/g, "");
  const bounded = truncatePathBytes(text, maxBytes);
  return bounded || truncatePathBytes(fallback, maxBytes);
}

// "07 - Title.flac" when the album position is known, or "2-07 - Title.flac"
// past the first disc, so a folder lists in album order and two tracks with
// one title keep distinct names.
export function buildTrackFileName(job: DownloadTrackFields, ext: string) {
  const track = normalizePositiveInteger(job.trackNumber);
  const disc = normalizePositiveInteger(job.discNumber);
  const position = track
    ? `${disc !== null && disc > 1 ? `${disc}-` : ""}${String(track).padStart(2, "0")} - `
    : "";
  const titleBudget = Math.max(
    1,
    MAX_TRACK_FILENAME_BYTES - Buffer.byteLength(position, "utf8") - Buffer.byteLength(ext, "utf8"),
  );
  const title = sanitizePathPart(job.trackName, "Unknown Track", titleBudget);
  return `${position}${title}${ext}`;
}

export function normalizePositiveInteger(value: unknown) {
  let numeric: number;
  if (typeof value === "number") {
    numeric = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    numeric = Number(trimmed);
  } else {
    return null;
  }
  if (!Number.isFinite(numeric)) return null;
  const normalized = Math.floor(numeric);
  return normalized > 0 ? normalized : null;
}

export function normalizeStringList(value: unknown) {
  return Array.isArray(value)
    ? value.map((entry) => String(entry || "").trim()).filter(Boolean)
    : [];
}

export function parseStringListJson(value: string | null | undefined) {
  if (!value) return [];
  try {
    return normalizeStringList(JSON.parse(value));
  } catch {
    return [];
  }
}

const libraryReleaseStmt = db.prepare<[string], Pick<LibraryAlbumsRow, "release_group_mbid">>(
  `SELECT release_group_mbid FROM library_albums WHERE mbid = ?
   ORDER BY release_group_mbid IS NULL LIMIT 1`,
);

export function withJobRelease(fields: DownloadTrackFields): DownloadTrackFields {
  const albumMbid = fields.albumMbid?.trim();
  const album = albumMbid ? libraryReleaseStmt.get(albumMbid) : undefined;
  if (!album) return fields;
  return {
    ...fields,
    albumMbid: album.release_group_mbid,
    releaseMbid: fields.releaseMbid || albumMbid,
  };
}

function buildAurralIdentity(metadata: DownloadTrackFields = {}) {
  const identity: AurralIdentity = {};
  for (const key of ["artistMbid", "albumMbid", "trackMbid"] as const) {
    const value = String(metadata[key] || "").trim();
    if (value) identity[key] = value;
  }
  return Object.keys(identity).length > 0 ? identity : null;
}

const commentText = (entry: unknown) =>
  String(
    entry && typeof entry === "object" ? ("text" in entry && entry.text) || "" : entry || "",
  ).trim();

function parseAurralIdentityComment(value: unknown) {
  for (const entry of Array.isArray(value) ? value : [value]) {
    const text = commentText(entry);
    if (!text.startsWith(AURRAL_IDENTITY_PREFIX)) continue;
    const identity = parseIdentity(text.slice(AURRAL_IDENTITY_PREFIX.length));
    if (identity) return identity;
  }
  return null;
}

const nativeTags = (metadata: IdentitySource) =>
  Object.values(metadata.native || {}).flatMap((tags) => (Array.isArray(tags) ? tags : []));

// Older versions kept the marker in the comment, then the grouping tag.
function readLegacyAurralIdentity(metadata: IdentitySource) {
  const nativeComments: unknown[] = nativeTags(metadata)
    .filter((tag) => ["txxx:comment", "comm"].includes(String(tag.id || "").toLowerCase()))
    .map((tag) => tag.value);
  const found = [
    parseAurralIdentityComment(nativeComments),
    parseAurralIdentityComment(metadata.common?.comments),
    parseAurralIdentityComment(metadata.common?.grouping),
  ].filter((identity) => identity !== null);
  return found.length ? found.reduce((merged, identity) => ({ ...merged, ...identity })) : null;
}

const OWN_IDENTITY_TAG = new RegExp(`(^|:)${AURRAL_IDENTITY_TAG}$`, "i");

export function readAurralIdentity(metadata: IdentitySource): AurralIdentity | null {
  const tag = nativeTags(metadata).find((entry) => OWN_IDENTITY_TAG.test(String(entry.id || "")));
  const own = parseIdentity(String(tag?.value ?? ""));
  const legacy = readLegacyAurralIdentity(metadata);
  return own || legacy ? { ...(legacy || {}), ...(own || {}) } : null;
}

const pickNonEmptyList = (
  primary: string[] | null | undefined,
  fallback: string[] | null | undefined,
) => normalizeStringList(primary?.length ? primary : fallback);

const pickTextField = (primary: string | null | undefined, fallback: string | null | undefined) =>
  primary || fallback;

export function buildResolvedJobTrack(
  job: DownloadTrackFields,
  payloadTrack: DownloadTrackFields = {},
) {
  const track: DownloadTrackFields = typeof payloadTrack === "object" ? payloadTrack : {};
  return {
    artistName: pickTextField(job.artistName, track.artistName),
    trackName: pickTextField(job.trackName, track.trackName),
    albumName: pickTextField(job.albumName, track.albumName),
    artistMbid: pickTextField(job.artistMbid, track.artistMbid),
    albumMbid: pickTextField(job.albumMbid, track.albumMbid),
    releaseMbid: pickTextField(job.releaseMbid, track.releaseMbid) || null,
    trackMbid: pickTextField(job.trackMbid, track.trackMbid),
    recordingMbidAliases: pickNonEmptyList(job.recordingMbidAliases, track.recordingMbidAliases),
    releaseYear: job.releaseYear || track.releaseYear,
    durationMs: job.durationMs ?? track.durationMs ?? null,
    trackNumber: normalizePositiveInteger(job.trackNumber ?? track.trackNumber),
    discNumber: normalizePositiveInteger(job.discNumber ?? track.discNumber),
    albumTrackCount: normalizePositiveInteger(job.albumTrackCount ?? track.albumTrackCount),
    albumTrackTitles: pickNonEmptyList(job.albumTrackTitles, track.albumTrackTitles),
    artistAliases:
      Array.isArray(job.artistAliases) && job.artistAliases.length
        ? job.artistAliases
        : normalizeStringList(track.artistAliases),
    manualReplacementSearch: job.manualReplacementSearch === true,
    ...sourceVideoFields(job, track),
  };
}

const sourceVideoFields = (job: DownloadTrackFields, track: DownloadTrackFields) => {
  const sourceVideoId = pickTextField(job.sourceVideoId, track.sourceVideoId);
  return sourceVideoId ? { sourceVideoId } : {};
};

// A Usenet job's remote name is the whole release, so the held file is the
// only name that identifies the track waiting for review.
export function resolveBlockedJobSourceFilename(job: BlockedJobFields) {
  const remote = String(job.remoteFilename || "").trim() || null;
  const staging = String(job.stagingPath || "").trim();
  const staged = staging ? path.basename(staging) || null : null;
  return isNzbSource(job.downloadSource) ? staged || remote : remote || staged;
}

export function resolveBlockedJobReleaseTitle(job: BlockedJobFields) {
  if (!isNzbSource(job.downloadSource)) return null;
  return String(job.releaseTitle || "").trim() || null;
}

export function joinUnderRoot(root: string, relativePath: unknown, fileName: string | null = null) {
  const parts = String(relativePath || "")
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean);
  if (fileName) {
    parts.push(fileName);
  }
  const resolvedRoot = path.resolve(root);
  const resolvedPath = path.resolve(resolvedRoot, ...parts);
  const relative = path.relative(resolvedRoot, resolvedPath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Destination must remain inside the configured root");
  }
  return resolvedPath;
}

function suffixedFileName(base: string, suffix: string, ext: string) {
  const tail = `${suffix}${ext}`;
  const budget = Math.max(1, MAX_PATH_COMPONENT_BYTES - Buffer.byteLength(tail, "utf8"));
  const head = truncatePathBytes(base, budget) || "file";
  return `${head}${tail}`;
}

// Some systems, like Android, answer EACCES where links aren't allowed but moves
// are. In a folder Aurral may not write to, the move that follows fails too.
export const LINK_UNSUPPORTED = new Set<string | undefined>([
  "EACCES",
  "EPERM",
  "ENOTSUP",
  "EOPNOTSUPP",
  "ENOSYS",
  "EMLINK",
]);

let publishLockDb: InstanceType<typeof Database> | null = null;
let publishQueue: Promise<void> = Promise.resolve();
export async function closeFilePublication() {
  await publishQueue;
  publishLockDb?.close();
  publishLockDb = null;
}

const PUBLISH_LOCK_TIMEOUT_MS = 30_000;

function getPublishLockDb() {
  if (publishLockDb) return publishLockDb;
  const dbName = db.name;
  if (!dbName || dbName === ":memory:") return null;
  publishLockDb = new Database(`${dbName}.publish-lock`);
  publishLockDb.pragma("busy_timeout = 0");
  return publishLockDb;
}

const isSqliteLockError = (error: unknown) => {
  const code = asAppError(error)?.code;
  return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED";
};

async function acquirePublishLock(lockDb: InstanceType<typeof Database>) {
  const deadline = Date.now() + PUBLISH_LOCK_TIMEOUT_MS;
  let delayMs = 10;
  for (;;) {
    try {
      lockDb.exec("BEGIN IMMEDIATE");
      return;
    } catch (error) {
      if (!isSqliteLockError(error) || Date.now() >= deadline) throw error;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    delayMs = Math.min(delayMs * 2, 50);
  }
}

// Serializes file publication across async callers and Aurral worker processes
// via a dedicated SQLite BEGIN IMMEDIATE lock (nonblocking with async retries)
// so the link-unsupported rename fallback can never overwrite a concurrent file,
// the event loop stays responsive, and the OS releases the lock if a process dies.
export async function withExclusivePublish<T>(fn: () => Promise<T>): Promise<T> {
  const previous = publishQueue;
  let releaseQueue!: () => void;
  publishQueue = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });
  await previous;
  let lockDb: InstanceType<typeof Database> | null = null;
  let locked = false;
  try {
    lockDb = getPublishLockDb();
    if (lockDb) {
      await acquirePublishLock(lockDb);
      locked = true;
    }
    const result = await fn();
    if (locked && lockDb) {
      lockDb.exec("COMMIT");
      locked = false;
    }
    return result;
  } catch (error) {
    if (locked && lockDb) {
      try {
        lockDb.exec("ROLLBACK");
      } catch {}
    }
    throw error;
  } finally {
    releaseQueue();
  }
}

function* candidateTargetPaths(targetPath: string) {
  const dir = path.dirname(targetPath);
  const ext = path.extname(targetPath);
  const base = path.basename(targetPath, ext);
  yield Buffer.byteLength(path.basename(targetPath), "utf8") <= MAX_PATH_COMPONENT_BYTES
    ? targetPath
    : path.join(dir, suffixedFileName(base, "", ext));
  for (let index = 2; index < 1000; index += 1) {
    yield path.join(dir, suffixedFileName(base, ` (${index})`, ext));
  }
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const suffix =
      attempt === 0 ? ` (${Date.now()})` : ` (${Date.now()}-${randomUUID().slice(0, 8)})`;
    yield path.join(dir, suffixedFileName(base, suffix, ext));
  }
}

type ImportingJob = { createdAt?: number | null; upgradeForJobId?: string | null };

async function contentHash(file: string) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

async function folderId(file: string) {
  const { dev, ino } = await fs.stat(path.dirname(file));
  return `${dev}:${ino}`;
}

// Two paths can lead to one file, such as through a linked folder or a second
// mount, and some drives ignore case.
async function isSamePath(left: string, right: string) {
  const isSameName = path.basename(left).toLowerCase() === path.basename(right).toLowerCase();
  return isSameName && (await folderId(left)) === (await folderId(right));
}

// The file an import of this job placed before it stopped. Removing the download
// must never remove the only copy, so a link to it doesn't count. A file from
// before the job belongs to something else. An upgrade keeps no file it finds,
// since one that is not needed after all is deleted.
async function findPlacedFile(sourcePath: string, targetPath: string, job: ImportingJob) {
  const queuedAt = (!job.upgradeForJobId && job.createdAt) || Infinity;
  for (const candidate of candidateTargetPaths(targetPath)) {
    const found = await fs.lstat(candidate).catch(() => null);
    if (!found) break;
    if (
      found.isFile() &&
      found.ctimeMs >= queuedAt &&
      !(await isSamePath(sourcePath, candidate)) &&
      (await contentHash(sourcePath)) === (await contentHash(candidate))
    ) {
      return candidate;
    }
  }
}

// A shared mount can briefly hide an entry written moments ago. Recheck a few
// times before treating a missing path as a real failure.
const SHARE_WAITS_MS = [25, 100, 250, 500, 1000];

function errorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = asAppError(current)?.code;
    if (typeof code === "string") return code;
    current = current.cause;
  }
  return undefined;
}

async function retryMissing<T>(operation: () => Promise<T>): Promise<T> {
  for (const waitMs of SHARE_WAITS_MS) {
    try {
      return await operation();
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
      await delay(waitMs);
    }
  }
  return operation();
}

async function statNewCopy(file: string, expectedSize: number) {
  for (const waitMs of SHARE_WAITS_MS) {
    try {
      const current = await fs.stat(file);
      if (current.size >= expectedSize) return current;
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
    await delay(waitMs);
  }
  return fs.stat(file);
}

async function publishReadyFile(
  readyPath: string,
  targetPath: string,
  { waitForReady = false }: { waitForReady?: boolean } = {},
) {
  for (const candidate of candidateTargetPaths(targetPath)) {
    const placed = await withExclusivePublish(async () => {
      try {
        const link = () => fs.link(readyPath, candidate);
        await (waitForReady ? retryMissing(link) : link());
      } catch (error) {
        const code = asAppError(error)?.code;
        if (code === "EEXIST") return null;
        if (code === "EXDEV") throw error;
        if (!LINK_UNSUPPORTED.has(String(code))) throw error;
        if (await fs.lstat(candidate).catch(() => null)) return null;
        await fs.rename(readyPath, candidate);
        return candidate;
      }
      return candidate;
    });
    if (placed) return placed;
  }
  throw new Error(`Could not reserve a unique filename for ${targetPath}`);
}

const buildImportTempPath = (targetPath: string) =>
  path.join(path.dirname(targetPath), `.aurral-import-${process.pid}-${randomUUID()}.tmp`);

// Node's copyFile also copies the mode, so it fails on a share that refuses
// chmod, like some NFS mounts, although the data was written.
async function copyDownloadedFile(from: string, to: string) {
  await fs.copyFile(from, to).catch(async (error: unknown) => {
    if (asAppError(error)?.code !== "EPERM") throw error;
    await pipeline(createReadStream(from), createWriteStream(to));
  });
}

async function copyAndPublish(sourcePath: string, targetPath: string) {
  const tempTarget = buildImportTempPath(targetPath);
  try {
    await copyDownloadedFile(sourcePath, tempTarget);
    const sourceStat = await fs.stat(sourcePath);
    const tempStat = await statNewCopy(tempTarget, sourceStat.size);
    if (sourceStat.size !== tempStat.size) {
      throw new Error("Imported file copy did not match source size");
    }
    return await publishReadyFile(tempTarget, targetPath, { waitForReady: true });
  } finally {
    await fs.rm(tempTarget, { force: true }).catch(() => {});
  }
}

async function placeDownload(sourcePath: string, targetPath: string, preserveSource: boolean) {
  if (preserveSource) {
    return await copyAndPublish(sourcePath, targetPath);
  }
  try {
    return await publishReadyFile(sourcePath, targetPath);
  } catch (error) {
    const failure = asAppError(error);
    if (failure?.code !== "EXDEV") throw error;
    return await copyAndPublish(sourcePath, targetPath);
  }
}

export async function commitDownloadedFile(
  sourcePath: string,
  targetPath: string,
  { preserveSource = false, job = {} }: { preserveSource?: boolean; job?: ImportingJob } = {},
) {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  if (path.resolve(sourcePath) === path.resolve(targetPath)) {
    return targetPath;
  }
  await fs.stat(sourcePath);
  const placed =
    (await findPlacedFile(sourcePath, targetPath, job)) ??
    (await placeDownload(sourcePath, targetPath, preserveSource));
  if (!preserveSource) {
    // The song is already in place. Failing here would retry the import and
    // add the same file again beside it, so a source Aurral may not delete,
    // as in a download client's folder owned by another user, stays behind.
    await fs.rm(sourcePath, { force: true }).catch((error: unknown) => {
      logger.warn(
        "downloads",
        "Imported a download but could not remove the original from the download folder. Check that Aurral may delete files there.",
        { sourcePath, reason: safeLogDiagnostic(error) },
      );
    });
  }
  return placed;
}

function formatTagWriteReason(error: unknown) {
  const reason = safeLogDiagnostic(error);
  const cause = error instanceof Error ? error.cause : null;
  if (cause == null) return reason;
  const causeText = safeLogDiagnostic(cause);
  const code =
    typeof cause === "object" && "code" in cause && typeof cause.code === "string"
      ? cause.code
      : null;
  const detail = code && !causeText.includes(code) ? `${code}: ${causeText}` : causeText;
  return detail && !reason.includes(detail) ? `${reason}: ${detail}` : reason;
}

// Tags a file that is already at its final location. Tagging writes a copy of
// the file, so doing it after the import keeps that I/O on the library disk rather
// than in the download client's folder, which may be a slow network mount. By
// then the download is in place and its source is gone, so a failure is logged
// instead of failing the job, which could not be retried anyway.
export async function writeImportedFileMetadata(
  filePath: string,
  metadata: DownloadTrackFields = {},
  {
    source = "download",
    jobId = null,
    keepSourceAlbum = false,
  }: { source?: string; jobId?: string | number | null; keepSourceAlbum?: boolean } = {},
) {
  try {
    await retryMissing(() => writeAudioMetadata(filePath, metadata, { keepSourceAlbum }));
  } catch (error) {
    logger.warn(source, "Failed to write audio metadata after import", {
      jobId,
      filePath,
      reason: formatTagWriteReason(error),
    });
  }
}

type AlbumLookupResult =
  | { status: "ok"; album: NormalizedAlbum }
  | { status: "not_found"; album: null }
  | { status: "unavailable"; album: null }
  | { status: "none"; album: null };

async function lookupAlbumInfo(
  albumMbid: string | null | undefined,
  { withFallbackReleases = false } = {},
): Promise<AlbumLookupResult> {
  if (!albumMbid) return { status: "none", album: null };
  try {
    const album = await getAlbumByMbid(albumMbid, { withFallbackReleases });
    return { status: "ok", album };
  } catch (error) {
    if (isMetadataNotFoundError(error)) return { status: "not_found", album: null };
    return { status: "unavailable", album: null };
  }
}

async function resolveArtistCatalogGenres(
  artistMbid: string | null | undefined,
): Promise<{ status: "ok" | "empty" | "unavailable"; genres: string[] }> {
  if (!artistMbid || isPlaceholderArtist(null, artistMbid)) {
    return { status: "empty", genres: [] };
  }
  const stored = getStoredCatalogGenres("artist", artistMbid);
  if (stored) {
    return { status: stored.genres.length ? "ok" : "empty", genres: stored.genres };
  }
  const cached = await getCachedArtistByMbid(artistMbid).catch(() => null);
  if (cached) {
    const genres = normalizeCatalogGenres(cached.genres);
    recordCatalogGenres("artist", artistMbid, cached.genres);
    return { status: genres.length ? "ok" : "empty", genres };
  }
  try {
    const fetched = await getArtistByMbid(artistMbid, { allowMusicBrainzFallback: false });
    const genres = normalizeCatalogGenres(fetched.genres);
    recordCatalogGenres("artist", artistMbid, fetched.genres);
    return { status: genres.length ? "ok" : "empty", genres };
  } catch (error) {
    if (isMetadataNotFoundError(error)) return { status: "empty", genres: [] };
    return { status: "unavailable", genres: [] };
  }
}

async function resolveFallbackFileGenres(
  filePath: string,
): Promise<{ genres?: string[]; clearGenres: boolean }> {
  const existing = await readAudioTags(filePath).catch(() => null);
  const existingGenres = existing?.genres ?? [];
  if (!existingGenres.length) return { genres: undefined, clearGenres: false };
  const cleaned = normalizeRawGenres(existingGenres);
  return cleaned.length
    ? { genres: cleaned, clearGenres: false }
    : { genres: undefined, clearGenres: true };
}

async function resolveDownloadGenres(
  filePath: string,
  albumLookup: AlbumLookupResult,
  mainAlbumArtist: ReturnType<typeof resolveMainAlbumArtist>,
  isCompilation: boolean,
  performerMbid: string | null | undefined,
): Promise<{ genres?: string[]; clearGenres: boolean }> {
  if (albumLookup.status === "ok") {
    recordCatalogGenres("album", albumLookup.album.id, albumLookup.album.genres);
    const albumGenres = normalizeCatalogGenres(albumLookup.album.genres);
    if (albumGenres.length) return { genres: albumGenres, clearGenres: false };
  } else if (albumLookup.status === "unavailable") {
    return { genres: undefined, clearGenres: false };
  }
  const fallbackArtistMbid = isCompilation
    ? performerMbid
    : mainAlbumArtist.albumArtistMbid || albumLookup.album?.artistId;
  const artistLookup = await resolveArtistCatalogGenres(fallbackArtistMbid);
  if (artistLookup.status === "ok") {
    return { genres: artistLookup.genres, clearGenres: false };
  }
  if (
    artistLookup.status === "unavailable" ||
    (albumLookup.status === "none" && !fallbackArtistMbid)
  ) {
    return { genres: undefined, clearGenres: false };
  }
  return resolveFallbackFileGenres(filePath);
}

function findAlbumRelease(album: NormalizedAlbum | null, releaseMbid: string | null | undefined) {
  if (!album || !releaseMbid) return null;
  return album.releases.find((entry) => entry.id === releaseMbid) ?? null;
}

function findReleaseTrack(
  release: NormalizedAlbum["releases"][number] | null,
  { trackMbid, recordingMbidAliases }: DownloadTrackFields,
) {
  if (!release || !trackMbid) return null;
  const wanted = new Set([trackMbid, ...(recordingMbidAliases ?? [])]);
  return (
    release.tracks.find(
      (entry) =>
        wanted.has(entry.recordingId) || entry.oldRecordingIds.some((alias) => wanted.has(alias)),
    ) ?? null
  );
}

function creditFromReleaseTrack(
  album: NormalizedAlbum | null,
  track: NormalizedAlbum["releases"][number]["tracks"][number] | null,
) {
  if (!album || !track) return null;
  if (track.credits?.length) return track.credits;
  const artist = album.artists.find((entry) => entry.id === track.artistId);
  return artist ? [{ name: artist.name, mbid: artist.id, joinPhrase: "" }] : null;
}

function resolveWrittenArtistFields(
  credit: ReturnType<typeof creditFromReleaseTrack>,
  performer: string | null | undefined,
  metadata: ReturnType<typeof withJobRelease>,
) {
  if (credit) {
    return {
      artist: formatArtistCredit(credit),
      artists: credit.map((entry) => entry.name),
      artistMbid: credit.flatMap((entry) => (entry.mbid ? [entry.mbid] : [])),
    };
  }
  return {
    artist: performer || metadata.artistName,
    artists: undefined,
    artistMbid: performer ? undefined : metadata.artistMbid,
  };
}

function resolveMainAlbumArtist(
  album: NormalizedAlbum | null,
  metadata: ReturnType<typeof withJobRelease>,
) {
  const albumArtists = Array.isArray(album?.artists) ? album.artists : [];
  const mainArtist =
    albumArtists.find((entry) => entry.id === album?.artistId) || albumArtists[0] || null;
  return {
    albumArtist: mainArtist?.name || metadata.albumArtist || metadata.artistName,
    albumArtistMbid: mainArtist?.id || metadata.artistMbid,
  };
}

function hasAlbumContext(metadata: ReturnType<typeof withJobRelease>) {
  return Boolean(metadata.albumName || metadata.albumMbid || metadata.releaseMbid);
}

function resolveDownloadClearFields(
  edition: ReturnType<typeof releaseEditionTags> | null,
  metadata: ReturnType<typeof withJobRelease>,
  mainAlbumArtist: ReturnType<typeof resolveMainAlbumArtist>,
  isCompilation: boolean,
) {
  const clear: AudioTagField[] = edition ? [...edition.clear] : [];
  const hasAlbumArtist = Boolean(mainAlbumArtist.albumArtist || mainAlbumArtist.albumArtistMbid);
  if (hasAlbumArtist && !isCompilation) clear.push("compilation");
  if (!edition && hasAlbumContext(metadata)) clear.push("discSubtitle");
  return clear;
}

function resolveDownloadEditionFields(
  release: NormalizedAlbum["releases"][number] | null,
  track: NormalizedAlbum["releases"][number]["tracks"][number] | null,
  metadata: ReturnType<typeof withJobRelease>,
  mainAlbumArtist: ReturnType<typeof resolveMainAlbumArtist>,
) {
  const isCompilation = isVariousArtistsCredit(
    mainAlbumArtist.albumArtist,
    mainAlbumArtist.albumArtistMbid,
  );
  const disc = track?.mediumNumber || metadata.discNumber || 1;
  const edition = release ? releaseEditionTags(release, disc, track) : null;
  const clear = resolveDownloadClearFields(edition, metadata, mainAlbumArtist, isCompilation);
  return {
    values: { ...edition?.values, compilation: isCompilation ? true : undefined },
    clear,
  };
}

// A track filled from another album keeps the tags its source wrote for that
// album. The requested recording identity is still written on top.
async function writeDeliveredAlbumMetadata(
  filePath: string,
  metadata: DownloadTrackFields,
  cover: { data: Uint8Array; format: string } | null,
) {
  const performer = isVariousArtistsCredit(metadata.artistName, metadata.artistMbid)
    ? metadata.artistAliases?.[0]
    : null;
  const writtenArtist = resolveWrittenArtistFields(null, performer, metadata);
  return writeAudioTags(
    filePath,
    {
      title: metadata.trackName,
      ...writtenArtist,
      recordingMbid: metadata.trackMbid,
    },
    { identity: buildAurralIdentity(metadata), cover },
  );
}

// A compilation's tracks keep their own performer as the artist. The download
// job knows which track it fetched, so its identity replaces the uploader's.
export async function writeAudioMetadata(
  filePath: string,
  fields: DownloadTrackFields = {},
  {
    cover = null,
    keepSourceAlbum = false,
  }: {
    cover?: { data: Uint8Array; format: string } | null;
    keepSourceAlbum?: boolean;
  } = {},
) {
  const metadata = withJobRelease(fields);
  if (keepSourceAlbum) return writeDeliveredAlbumMetadata(filePath, metadata, cover);
  const albumLookup = await lookupAlbumInfo(metadata.albumMbid, {
    withFallbackReleases: Boolean(metadata.releaseMbid && metadata.trackMbid),
  });
  const album = albumLookup.album;
  const release = findAlbumRelease(album, metadata.releaseMbid);
  const track = findReleaseTrack(release, metadata);
  const credit = creditFromReleaseTrack(album, track);
  const performer = isVariousArtistsCredit(metadata.artistName, metadata.artistMbid)
    ? metadata.artistAliases?.[0]
    : null;
  const mainAlbumArtist = resolveMainAlbumArtist(album, metadata);
  const isCompilation = isVariousArtistsCredit(
    mainAlbumArtist.albumArtist,
    mainAlbumArtist.albumArtistMbid,
  );
  const writtenArtist = resolveWrittenArtistFields(credit, performer, metadata);
  const performerMbid = Array.isArray(writtenArtist.artistMbid)
    ? writtenArtist.artistMbid[0]
    : writtenArtist.artistMbid;
  const genreDecision = await resolveDownloadGenres(
    filePath,
    albumLookup,
    mainAlbumArtist,
    isCompilation,
    performerMbid,
  );
  const editionFields = resolveDownloadEditionFields(release, track, metadata, mainAlbumArtist);
  const clear = genreDecision.clearGenres
    ? [...new Set<AudioTagField>([...editionFields.clear, "genres"])]
    : editionFields.clear;
  return writeAudioTags(
    filePath,
    {
      title: metadata.trackName,
      ...writtenArtist,
      ...mainAlbumArtist,
      album: metadata.albumName,
      releaseGroupMbid: metadata.albumMbid,
      releaseMbid: metadata.releaseMbid,
      recordingMbid: metadata.trackMbid,
      year: metadata.releaseYear,
      trackNumber: metadata.trackNumber,
      discNumber: metadata.discNumber,
      genres: genreDecision.genres,
      ...editionFields.values,
    },
    { identity: buildAurralIdentity(metadata), clear, cover, unresolvedEdition: !release },
  );
}
