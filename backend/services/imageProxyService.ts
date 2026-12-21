import crypto from "crypto";
import dns from "node:dns";
import nodeHttp from "node:http";
import nodeHttps from "node:https";
import type { LookupFunction } from "node:net";
import fs from "fs";
import path from "path";
import PQueue from "p-queue";
import * as v from "valibot";
import getSharp from "./sharpConfig.ts";
import { requestMediaWorker, shouldOffloadMedia } from "./mediaWorkerClient.ts";
import BoundedMap from "./boundedMap.ts";
import { resolveAurralDataDir } from "../config/data-dir.ts";
import { dbHelpers } from "../config/db-sqlite.ts";
import { lenient } from "../db/helpers/storedSchemas.ts";
import { asAppError } from "../../lib/errors.ts";
import { headersForHost } from "../../lib/deezer.ts";
import { isOwnKey } from "../../lib/ownKey.ts";
import { isPrivateAddress, isPrivateHostname } from "../../lib/publicUrl.ts";

type CachedImageEntry = {
  cacheKey: string;
  meta: StoredCachedImageMeta;
  imagePath: string;
  localUrl: string;
  isFresh: boolean;
};

const IMAGE_PROXY_ROUTE = "/api/image-proxy";
const DATA_DIR = resolveAurralDataDir();
const IMAGE_PROXY_DIR = path.join(DATA_DIR, "image-proxy");
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 25000;
const MAX_REDIRECTS = 5;
export const MAX_SOURCE_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_SOURCE_IMAGE_PIXELS = 40_000_000;
const IMAGE_PROFILES = {
  library: { maxPx: 512, maxBytes: 150 * 1024, quality: 70 },
};
// ponytail: FIFO by mtime, touch on serve for LRU; raise/env only if disk pressure complains
const IMAGE_PROXY_MAX_BYTES = (() => {
  const parsed = Number(process.env.AURRAL_IMAGE_PROXY_MAX_BYTES);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 256 * 1024 * 1024;
})();
export const IMAGE_WORK_CONCURRENCY = 6;
const IMAGE_RESIZE_CONCURRENCY = 6;
const CACHE_SCAN_CONCURRENCY = 16;
const inflightRequests = new Map<string, Promise<CachedImageEntry>>();
const imageWorkQueue = new PQueue({ concurrency: IMAGE_WORK_CONCURRENCY });
const resizeQueue = new PQueue({ concurrency: IMAGE_RESIZE_CONCURRENCY });
const cacheEntriesByKey: Map<string, CachedImageEntry> = new BoundedMap(256);

type DiskCacheEntry = {
  extension: string;
  imageBytes: number;
  metaBytes: number;
  mtimeMs: number;
};

const CACHE_REV_FILE = path.join(IMAGE_PROXY_DIR, ".cache-rev");
const CACHE_LOCK_FILE = path.join(IMAGE_PROXY_DIR, ".cache.lock");
const CACHE_LOCK_RENEW_MS = 2_000;
const CACHE_LOCK_STALE_MS = 8_000;
const CACHE_LOCK_TIMEOUT_MS = 10_000;

const diskCacheIndex = new Map<string, DiskCacheEntry>();
let totalImageBytes = 0;
let totalCacheBytes = 0;
let extraImageBytes = 0;
let localCacheRev: string | null = null;
let cacheIndexInitialized = false;
let indexBuildPromise: Promise<void> | null = null;
let localLockTail: Promise<void> = Promise.resolve();

const runImageWork = (workKey: string, work: () => Promise<CachedImageEntry>) => {
  const existing = inflightRequests.get(workKey);
  if (existing) return existing;
  const request = imageWorkQueue.add(work).finally(() => inflightRequests.delete(workKey));
  inflightRequests.set(workKey, request);
  return request;
};

const MIME_EXTENSION_MAP = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/apng": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "image/svg+xml": "svg",
};

const cachedImageMetaSchema = v.looseObject({
  sourceUrl: lenient(v.nullable(v.string())),
  contentType: lenient(v.string()),
  extension: lenient(v.picklist([...new Set([...Object.values(MIME_EXTENSION_MAP), "img"])])),
  fetchedAt: lenient(v.number()),
  size: lenient(v.number()),
  profile: lenient(v.string()),
});

type StoredCachedImageMeta = v.InferOutput<typeof cachedImageMetaSchema>;

const readCacheMetadata = (text: string, metaPath: string) =>
  dbHelpers.readJSON(cachedImageMetaSchema, text, metaPath);
const IMAGE_FORMATS_BY_CONTENT_TYPE = {
  "image/jpeg": new Set(["jpeg"]),
  "image/png": new Set(["png"]),
  "image/apng": new Set(["png"]),
  "image/webp": new Set(["webp"]),
  "image/gif": new Set(["gif"]),
  "image/avif": new Set(["heif"]),
  "image/svg+xml": new Set(["svg"]),
};
const OPTIMIZABLE_CONTENT_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/avif",
  "image/svg+xml",
]);

const safeLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, []);
    const publicAddresses = addresses.filter(({ address }) => !isPrivateAddress(address));
    const [first] = publicAddresses;
    if (!first) {
      const lookupError: NodeJS.ErrnoException = new Error("Refusing to connect to a private host");
      lookupError.code = "EHOSTUNREACH";
      return callback(lookupError, []);
    }
    if (options.all) return callback(null, publicAddresses);
    return callback(null, first.address, first.family);
  });
};

const imageProxyHttpAgent = new nodeHttp.Agent({
  keepAlive: true,
  maxSockets: 8,
  keepAliveMsecs: 30_000,
});
const imageProxyHttpsAgent = new nodeHttps.Agent({
  keepAlive: true,
  maxSockets: 8,
  keepAliveMsecs: 30_000,
});
const usesNativeFetch = () =>
  Function.prototype.toString.call(globalThis.fetch).includes("internal/deps/undici");

const ensureCacheDir = () => fs.promises.mkdir(IMAGE_PROXY_DIR, { recursive: true });

const recordDiskCacheEntry = (cacheKey: string, entry: DiskCacheEntry) => {
  const existing = diskCacheIndex.get(cacheKey);
  if (existing) {
    totalImageBytes -= existing.imageBytes;
    totalCacheBytes -= existing.imageBytes + existing.metaBytes;
    diskCacheIndex.delete(cacheKey);
  }
  diskCacheIndex.set(cacheKey, entry);
  totalImageBytes += entry.imageBytes;
  totalCacheBytes += entry.imageBytes + entry.metaBytes;
};

const deleteDiskCacheEntry = (cacheKey: string) => {
  const existing = diskCacheIndex.get(cacheKey);
  if (!existing) return;
  totalImageBytes -= existing.imageBytes;
  totalCacheBytes -= existing.imageBytes + existing.metaBytes;
  diskCacheIndex.delete(cacheKey);
};

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
) {
  let cursor = 0;
  const count = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        if (index < items.length) {
          const current = items[index];
          if (current !== undefined) await worker(current);
        }
      }
    }),
  );
}

const statFileSize = async (filePath: string) => {
  const stat = await fs.promises.stat(filePath).catch(() => null);
  return stat ? Number(stat.size || 0) : 0;
};

const pickCacheExtension = async (cacheKey: string, metaPath: string, exts: readonly string[]) => {
  const fallback = exts[0];
  if (!fallback || exts.length <= 1) return fallback ?? null;
  const text = await fs.promises.readFile(metaPath, "utf8").catch(() => null);
  const meta = text === null ? null : readCacheMetadata(text, metaPath);
  return meta?.extension && exts.includes(meta.extension) ? meta.extension : fallback;
};

const statCacheImageExtensions = async (
  cacheKey: string,
  exts: readonly string[],
  chosenExt: string | null,
) => {
  let chosenStat: fs.Stats | null = null;
  for (const ext of exts) {
    const stat = await fs.promises
      .stat(path.join(IMAGE_PROXY_DIR, `${cacheKey}.${ext}`))
      .catch(() => null);
    if (!stat) continue;
    if (ext === chosenExt) chosenStat = stat;
    else extraImageBytes += Number(stat.size || 0);
  }
  return chosenStat;
};

const indexCacheBucket = async (
  cacheKey: string,
  bucket: { hasMeta: boolean; imageExts: string[] },
  discovered: Array<{ cacheKey: string; entry: DiskCacheEntry }>,
) => {
  if (bucket.imageExts.length === 0) return;
  const metaPath = path.join(IMAGE_PROXY_DIR, `${cacheKey}.json`);
  const metaStat = bucket.hasMeta ? await fs.promises.stat(metaPath).catch(() => null) : null;
  if (!metaStat) {
    await statCacheImageExtensions(cacheKey, bucket.imageExts, null);
    return;
  }
  const chosenExt = await pickCacheExtension(cacheKey, metaPath, bucket.imageExts);
  const chosenStat = chosenExt
    ? await statCacheImageExtensions(cacheKey, bucket.imageExts, chosenExt)
    : null;
  if (!chosenExt || !chosenStat) return;
  discovered.push({
    cacheKey,
    entry: {
      extension: chosenExt,
      imageBytes: Number(chosenStat.size || 0),
      metaBytes: Number(metaStat.size || 0),
      mtimeMs: Math.max(Number(chosenStat.mtimeMs) || 0, Number(metaStat.mtimeMs) || 0),
    },
  });
};

const scanAndIndexCacheDir = async () => {
  diskCacheIndex.clear();
  totalImageBytes = 0;
  totalCacheBytes = 0;
  extraImageBytes = 0;

  const grouped = new Map<string, { hasMeta: boolean; imageExts: string[] }>();
  const strayFiles: string[] = [];
  const dir = await fs.promises.opendir(IMAGE_PROXY_DIR);
  for await (const file of dir) {
    if (!file.isFile() || file.name.startsWith(".")) continue;
    const match = /^([a-f0-9]{64})\.([a-z0-9]+)$/i.exec(file.name);
    const keyPart = match?.[1];
    const extPart = match?.[2];
    if (!keyPart || !extPart) {
      if (!file.name.endsWith(".json")) strayFiles.push(file.name);
      continue;
    }
    const cacheKey = keyPart.toLowerCase();
    const ext = extPart.toLowerCase();
    let bucket = grouped.get(cacheKey);
    if (!bucket) {
      bucket = { hasMeta: false, imageExts: [] };
      grouped.set(cacheKey, bucket);
    }
    if (ext === "json") bucket.hasMeta = true;
    else bucket.imageExts.push(ext);
  }

  const discovered: Array<{ cacheKey: string; entry: DiskCacheEntry }> = [];
  await runWithConcurrency(strayFiles, CACHE_SCAN_CONCURRENCY, async (name) => {
    extraImageBytes += await statFileSize(path.join(IMAGE_PROXY_DIR, name));
  });
  await runWithConcurrency([...grouped.entries()], CACHE_SCAN_CONCURRENCY, ([cacheKey, bucket]) =>
    indexCacheBucket(cacheKey, bucket, discovered),
  );

  discovered.sort(
    (a, b) => a.entry.mtimeMs - b.entry.mtimeMs || a.cacheKey.localeCompare(b.cacheKey),
  );
  for (const { cacheKey, entry } of discovered) {
    recordDiskCacheEntry(cacheKey, entry);
  }
};

const readCacheRev = () => fs.promises.readFile(CACHE_REV_FILE, "utf8").catch(() => "");

const writeCacheRev = async (rev: string) => {
  const tempPath = path.join(IMAGE_PROXY_DIR, `.cache-rev.${process.pid}.${crypto.randomUUID()}`);
  await fs.promises.writeFile(tempPath, rev);
  await fs.promises.rename(tempPath, CACHE_REV_FILE);
  localCacheRev = rev;
};

const clearStaleLockFile = async () => {
  const stat = await fs.promises.stat(CACHE_LOCK_FILE).catch(() => null);
  if (stat && Date.now() - stat.mtimeMs > CACHE_LOCK_STALE_MS) {
    await fs.promises.unlink(CACHE_LOCK_FILE).catch(() => {});
  }
};

const acquireCrossProcessCacheLock = async () => {
  const deadline = Date.now() + CACHE_LOCK_TIMEOUT_MS;
  const lockOwner = `${process.pid}:${crypto.randomUUID()}`;
  for (;;) {
    try {
      const handle = await fs.promises.open(CACHE_LOCK_FILE, "wx");
      try {
        await handle.writeFile(lockOwner);
      } finally {
        await handle.close();
      }
      return lockOwner;
    } catch (error) {
      const code = asAppError(error)?.code;
      if (code === "ENOENT") {
        await ensureCacheDir();
        continue;
      }
      if (code !== "EEXIST") throw error;
      if (Date.now() >= deadline) {
        throw new Error("Timed out waiting for image proxy cache lock");
      }
      await clearStaleLockFile();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
};

const releaseCrossProcessCacheLock = async (lockOwner: string) => {
  const current = await fs.promises.readFile(CACHE_LOCK_FILE, "utf8").catch(() => null);
  if (current === lockOwner) {
    await fs.promises.unlink(CACHE_LOCK_FILE).catch(() => {});
  }
};

const withCacheIndexLock = async <T>(work: () => Promise<T>): Promise<T> => {
  const previous = localLockTail;
  let release!: () => void;
  localLockTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  let lockOwner: string | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  try {
    await ensureCacheDir();
    lockOwner = await acquireCrossProcessCacheLock();
    heartbeat = setInterval(() => {
      const now = new Date();
      fs.promises.utimes(CACHE_LOCK_FILE, now, now).catch(() => {});
    }, CACHE_LOCK_RENEW_MS);
    heartbeat.unref();
    return await work();
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    if (lockOwner) await releaseCrossProcessCacheLock(lockOwner);
    release();
  }
};

const syncDiskCacheIndex = async () => {
  const diskRev = await readCacheRev();
  if (localCacheRev !== null && diskRev === localCacheRev) return;
  await scanAndIndexCacheDir();
  localCacheRev = diskRev;
};

const initializeCacheIndex = () => {
  if (cacheIndexInitialized) return;
  cacheIndexInitialized = true;
  indexBuildPromise = (async () => {
    try {
      await withCacheIndexLock(async () => {
        await syncDiskCacheIndex();
        const pruned = await pruneImageProxyCacheToLimit();
        if (pruned) await writeCacheRev(crypto.randomUUID());
      });
    } catch {}
  })();
};

export const clearImageProxyCache = async () => {
  if (indexBuildPromise) await indexBuildPromise;
  await Promise.allSettled([...inflightRequests.values()]);
  await withCacheIndexLock(async () => {
    const names: string[] = [];
    const dir = await fs.promises.opendir(IMAGE_PROXY_DIR);
    for await (const file of dir) {
      if (file.name !== ".cache.lock") names.push(file.name);
    }
    await runWithConcurrency(names, CACHE_SCAN_CONCURRENCY, async (name) => {
      await fs.promises
        .rm(path.join(IMAGE_PROXY_DIR, name), { recursive: true, force: true })
        .catch(() => {});
    });
    cacheEntriesByKey.clear();
    diskCacheIndex.clear();
    totalImageBytes = 0;
    totalCacheBytes = 0;
    extraImageBytes = 0;
    await writeCacheRev(crypto.randomUUID());
  });

  inflightRequests.clear();
  cacheIndexInitialized = false;
  indexBuildPromise = null;
};

export const getImageProxyCacheSizeBytes = async () => {
  await awaitCacheIndexReady();
  return withCacheIndexLock(async () => {
    await syncDiskCacheIndex();
    return totalImageBytes + extraImageBytes;
  });
};

const removeCacheEntryFromDisk = async (cacheKey: string, extension: string) => {
  const normalizedKey = String(cacheKey || "").toLowerCase();
  if (!normalizedKey) return;
  const { metaPath, baseImagePath } = getCachePaths(normalizedKey);
  const imagePath = extension ? `${baseImagePath}.${extension}` : null;
  await Promise.allSettled([
    imagePath ? fs.promises.unlink(imagePath) : Promise.resolve(),
    fs.promises.unlink(metaPath),
  ]);
  cacheEntriesByKey.delete(normalizedKey);
};

const pruneImageProxyCacheToLimit = async () => {
  if (totalCacheBytes <= IMAGE_PROXY_MAX_BYTES) return false;
  const victims: Array<{ cacheKey: string; extension: string }> = [];
  for (const [cacheKey, entry] of diskCacheIndex) {
    if (totalCacheBytes <= IMAGE_PROXY_MAX_BYTES) break;
    deleteDiskCacheEntry(cacheKey);
    victims.push({ cacheKey, extension: entry.extension });
  }
  if (victims.length === 0) return false;
  await Promise.allSettled(
    victims.map(({ cacheKey, extension }) => removeCacheEntryFromDisk(cacheKey, extension)),
  );
  return true;
};

const touchCacheEntry = (cacheKey: string, imagePath: string) => {
  if (!imagePath) return;
  const nowMs = Date.now();
  const existing = diskCacheIndex.get(cacheKey);
  if (existing) {
    diskCacheIndex.delete(cacheKey);
    diskCacheIndex.set(cacheKey, { ...existing, mtimeMs: nowMs });
  }
  const now = new Date(nowMs);
  fs.promises.utimes(imagePath, now, now).catch(() => {});
};

const hashValue = (value: string) =>
  crypto.createHash("sha256").update(String(value)).digest("hex");

const normalizeImageProfile: (profile?: unknown) => "library" = () => "library";

const buildImageCacheKey = (sourceUrl: string, profile = "library") =>
  hashValue(`${normalizeImageProfile(profile)}:${sourceUrl}`);

const WIKIMEDIA_FILEPATH_PATTERN =
  /^https?:\/\/commons\.wikimedia\.org\/wiki\/Special:FilePath\/([^?#]+)/i;

const rewriteWikimediaFilePath = (url: string) => {
  const match = url.match(WIKIMEDIA_FILEPATH_PATTERN);
  if (!match?.[1]) return url;
  try {
    const decoded = decodeURIComponent(match[1]).trim().replace(/ /g, "_");
    if (!decoded) return url;
    const canon = decoded.charAt(0).toUpperCase() + decoded.slice(1);
    const digest = crypto.createHash("md5").update(canon, "utf8").digest("hex");
    return `https://upload.wikimedia.org/wikipedia/commons/${digest[0]}/${digest.slice(0, 2)}/${encodeURIComponent(canon)}`;
  } catch {
    return url;
  }
};

const normalizeKnownImageUrl = (value: string | null | undefined) =>
  rewriteWikimediaFilePath(
    String(value || "")
      .trim()
      .replace(
        /^https?:\/\/imagecache\.lidarr\.audio\/v1\/caa\//i,
        "https://coverartarchive.org/release/",
      )
      .replace(
        /^(https?:\/\/coverartarchive\.org\/release-group\/[0-9a-f-]+)\/front-250(?=[/?#]|$)/i,
        "$1/front",
      )
      .replace(
        /^(https?:\/\/(?:[\w-]+\.)?ca\.archive\.org\/.*?)-thumb250(\.[a-z0-9]+)(?=[?#]|$)/i,
        "$1$2",
      )
      .replace(
        /^(https?:\/\/archive\.org\/download\/[^?#]+?)_thumb250(\.[a-z0-9]+)(?=[?#]|$)/i,
        "$1$2",
      ),
  );

const getCachePaths = (cacheKey: string) => ({
  metaPath: path.join(IMAGE_PROXY_DIR, `${cacheKey}.json`),
  baseImagePath: path.join(IMAGE_PROXY_DIR, `${cacheKey}`),
});

const buildLocalImageUrl = (cacheKey: string, extension: string) =>
  `${IMAGE_PROXY_ROUTE}/${cacheKey}.${extension}`;

const awaitCacheIndexReady = async () => {
  initializeCacheIndex();
  if (indexBuildPromise) {
    await indexBuildPromise;
  }
};

const readCacheEntryFromDisk = (cacheKey: string): CachedImageEntry | null => {
  if (!cacheKey) return null;
  const existing = cacheEntriesByKey.get(cacheKey);
  if (existing?.imagePath && fs.existsSync(existing.imagePath)) {
    return existing;
  }
  const metaPath = path.join(IMAGE_PROXY_DIR, `${cacheKey}.json`);
  const meta = _readCacheMetadata(metaPath);
  if (!meta?.extension) return null;
  const imagePath = path.join(IMAGE_PROXY_DIR, `${cacheKey}.${meta.extension}`);
  if (!fs.existsSync(imagePath)) return null;
  const profile = normalizeImageProfile(meta.profile);
  const entry = {
    cacheKey,
    meta: { ...meta, profile },
    imagePath,
    localUrl: buildLocalImageUrl(cacheKey, meta.extension),
    isFresh:
      Number(meta.fetchedAt || 0) > 0 && Date.now() - Number(meta.fetchedAt || 0) < CACHE_TTL_MS,
  };
  cacheEntriesByKey.set(cacheKey, entry);
  return entry;
};

const getCacheKeyFromLocalUrl = (value: string | null | undefined) => {
  const normalized = String(value || "").trim();
  const proxyMatch = normalized.match(/\/api\/image-proxy\/([a-f0-9]{64})(?:\.[a-z0-9]+)?$/i);
  if (proxyMatch?.[1]) return proxyMatch[1].toLowerCase();
  const bareMatch = normalized.match(/^([a-f0-9]{64})\.[a-z0-9]+$/i);
  return bareMatch?.[1]?.toLowerCase() || null;
};

export const isImageProxyLocalUrl = (value: string | null | undefined) =>
  getCacheKeyFromLocalUrl(value) != null;

const _readCacheMetadata = (metaPath: string) => {
  try {
    return readCacheMetadata(fs.readFileSync(metaPath, "utf8"), metaPath);
  } catch {
    return null;
  }
};

const getCachedEntryFromKey = (cacheKey: string) => {
  if (!cacheKey) return null;
  initializeCacheIndex();
  const entry = cacheEntriesByKey.get(cacheKey) || readCacheEntryFromDisk(cacheKey);
  if (!entry) return null;
  return {
    ...entry,
    isFresh:
      Number(entry.meta.fetchedAt || 0) > 0 &&
      Date.now() - Number(entry.meta.fetchedAt || 0) < CACHE_TTL_MS,
  };
};

const getCachedEntry = (sourceUrl: string, imageProfile = "library") => {
  const normalizedSourceUrl = normalizeKnownImageUrl(sourceUrl);
  if (!normalizedSourceUrl) return null;
  const profile = normalizeImageProfile(imageProfile);
  initializeCacheIndex();
  const cacheKey = buildImageCacheKey(normalizedSourceUrl, profile);
  return getCachedEntryFromKey(cacheKey);
};

const writeCacheEntry = async (
  cacheKey: string,
  buffer: Buffer,
  contentType: string,
  sourceUrl: string | null,
  imageProfile = "library",
) => {
  await awaitCacheIndexReady();
  await ensureCacheDir();
  const profile = normalizeImageProfile(imageProfile);
  const normalizedSourceUrl = normalizeKnownImageUrl(sourceUrl) || sourceUrl;
  const extension = isOwnKey(MIME_EXTENSION_MAP, contentType)
    ? MIME_EXTENSION_MAP[contentType]
    : "img";
  const { metaPath, baseImagePath } = getCachePaths(cacheKey);
  const imagePath = `${baseImagePath}.${extension}`;
  const fetchedAt = Date.now();
  const meta = {
    sourceUrl: normalizedSourceUrl,
    contentType,
    extension,
    fetchedAt,
    size: buffer.length,
    profile,
  };
  const metaJson = JSON.stringify(meta);

  const entry = {
    cacheKey,
    meta,
    imagePath,
    localUrl: buildLocalImageUrl(cacheKey, extension),
    isFresh: true,
  };
  await withCacheIndexLock(async () => {
    await syncDiskCacheIndex();
    const previous = diskCacheIndex.get(cacheKey);
    if (previous && previous.extension !== extension) {
      await fs.promises.unlink(`${baseImagePath}.${previous.extension}`).catch(() => {});
    }
    await Promise.all([
      fs.promises.writeFile(imagePath, buffer),
      fs.promises.writeFile(metaPath, metaJson),
    ]);
    cacheEntriesByKey.set(cacheKey, entry);
    recordDiskCacheEntry(cacheKey, {
      extension,
      imageBytes: buffer.length,
      metaBytes: Buffer.byteLength(metaJson),
      mtimeMs: fetchedAt,
    });
    await pruneImageProxyCacheToLimit();
    await writeCacheRev(crypto.randomUUID());
  });
  return entry;
};

type CachedImageEntryWithContentType = CachedImageEntry & {
  meta: StoredCachedImageMeta & { contentType: string };
};

const shouldNormalizeCachedEntry = (
  entry: CachedImageEntry | null,
): entry is CachedImageEntryWithContentType => {
  if (!entry?.imagePath || !entry.meta.contentType) return false;
  if (!OPTIMIZABLE_CONTENT_TYPES.has(entry.meta.contentType)) return false;
  const profile = IMAGE_PROFILES[normalizeImageProfile(entry.meta.profile)];
  return entry.meta.contentType !== "image/webp" || Number(entry.meta.size || 0) > profile.maxBytes;
};

export const inspectImageBuffer = async (buffer: Uint8Array, contentType: string) => {
  if (!isOwnKey(IMAGE_FORMATS_BY_CONTENT_TYPE, contentType)) {
    throw new Error("Unsupported image content type");
  }
  const expectedFormats = IMAGE_FORMATS_BY_CONTENT_TYPE[contentType];

  let metadata: { width?: number; height?: number; format?: string };
  try {
    if (shouldOffloadMedia()) {
      const encoded = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength).toString(
        "base64",
      );
      metadata = await requestMediaWorker("inspectImage", [encoded, MAX_SOURCE_IMAGE_PIXELS]);
    } else {
      const sharp = await getSharp();
      metadata = await sharp(buffer, {
        animated: false,
        limitInputPixels: MAX_SOURCE_IMAGE_PIXELS,
      }).metadata();
    }
  } catch {
    throw new Error("Invalid or oversized image data");
  }
  if (
    !metadata.width ||
    !metadata.height ||
    !metadata.format ||
    !expectedFormats.has(metadata.format)
  ) {
    throw new Error("Image data does not match its content type");
  }
  return metadata;
};

export const optimizeImageBuffer = async <B extends Uint8Array>(
  buffer: B,
  contentType: string,
  imageProfile = "library",
) => {
  if (!OPTIMIZABLE_CONTENT_TYPES.has(contentType)) {
    return { buffer, contentType };
  }
  const profile = IMAGE_PROFILES[normalizeImageProfile(imageProfile)];

  let optimizedBuffer: Buffer;
  if (shouldOffloadMedia()) {
    const encoded = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength).toString(
      "base64",
    );
    const result = await requestMediaWorker("optimizeImage", [
      encoded,
      profile.maxPx,
      profile.quality,
      MAX_SOURCE_IMAGE_PIXELS,
    ]);
    optimizedBuffer = Buffer.from(result, "base64");
  } else {
    const sharp = await getSharp();
    optimizedBuffer = await sharp(buffer, {
      animated: false,
      limitInputPixels: MAX_SOURCE_IMAGE_PIXELS,
    })
      .rotate()
      .resize({
        width: profile.maxPx,
        height: profile.maxPx,
        fit: "inside",
        withoutEnlargement: true,
      })
      .webp({ quality: profile.quality })
      .toBuffer();
  }

  return { buffer: optimizedBuffer, contentType: "image/webp" };
};

const inspectAndOptimizeInWorker = async <B extends Uint8Array>(
  buffer: B,
  contentType: string,
  expectedFormats: Set<string>,
  optimize: boolean,
  profile: (typeof IMAGE_PROFILES)[keyof typeof IMAGE_PROFILES],
) => {
  const encoded = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength).toString(
    "base64",
  );
  let result: Awaited<ReturnType<typeof requestMediaWorker<"inspectAndOptimizeImage">>>;
  try {
    result = await requestMediaWorker("inspectAndOptimizeImage", [
      encoded,
      [...expectedFormats],
      optimize,
      profile.maxPx,
      profile.quality,
      MAX_SOURCE_IMAGE_PIXELS,
    ]);
  } catch {
    throw new Error("Invalid or oversized image data");
  }
  if (result.mismatch) throw new Error("Image data does not match its content type");
  if (!optimize || !result.optimizedBase64) return { buffer, contentType };
  return { buffer: Buffer.from(result.optimizedBase64, "base64"), contentType: "image/webp" };
};

const inspectAndOptimizeLocally = async <B extends Uint8Array>(
  buffer: B,
  contentType: string,
  expectedFormats: Set<string>,
  optimize: boolean,
  profile: (typeof IMAGE_PROFILES)[keyof typeof IMAGE_PROFILES],
) => {
  const sharp = await getSharp();
  const image = sharp(buffer, { animated: false, limitInputPixels: MAX_SOURCE_IMAGE_PIXELS });
  let metadata: { width?: number; height?: number; format?: string };
  try {
    metadata = await image.metadata();
  } catch {
    throw new Error("Invalid or oversized image data");
  }
  if (
    !metadata.width ||
    !metadata.height ||
    !metadata.format ||
    !expectedFormats.has(metadata.format)
  ) {
    throw new Error("Image data does not match its content type");
  }
  if (!optimize) return { buffer, contentType };
  const optimizedBuffer = await image
    .rotate()
    .resize({
      width: profile.maxPx,
      height: profile.maxPx,
      fit: "inside",
      withoutEnlargement: true,
    })
    .webp({ quality: profile.quality })
    .toBuffer();
  return { buffer: optimizedBuffer, contentType: "image/webp" };
};

export const inspectAndOptimizeImageBuffer = async <B extends Uint8Array>(
  buffer: B,
  contentType: string,
  imageProfile = "library",
) => {
  if (!isOwnKey(IMAGE_FORMATS_BY_CONTENT_TYPE, contentType)) {
    throw new Error("Unsupported image content type");
  }
  const expectedFormats = IMAGE_FORMATS_BY_CONTENT_TYPE[contentType];
  const optimize = OPTIMIZABLE_CONTENT_TYPES.has(contentType);
  const profile = IMAGE_PROFILES[normalizeImageProfile(imageProfile)];
  return shouldOffloadMedia()
    ? inspectAndOptimizeInWorker(buffer, contentType, expectedFormats, optimize, profile)
    : inspectAndOptimizeLocally(buffer, contentType, expectedFormats, optimize, profile);
};

export const resizeImageFile = (filePath: string, width: number) =>
  resizeQueue.add(async () => {
    if (shouldOffloadMedia()) {
      const result = await requestMediaWorker("resizeImageFile", [
        filePath,
        width,
        MAX_SOURCE_IMAGE_PIXELS,
      ]);
      return result ? Buffer.from(result, "base64") : null;
    }
    const sharp = await getSharp();
    const image = sharp(filePath, { animated: false, limitInputPixels: MAX_SOURCE_IMAGE_PIXELS });
    const { width: sourceWidth = 0, height: sourceHeight = 0 } = await image.metadata();
    if (Math.max(sourceWidth, sourceHeight) <= width) return null;
    return image
      .rotate()
      .resize({ width, height: width, fit: "inside" })
      .webp({ quality: 80 })
      .toBuffer();
  });

const normalizeCachedEntryIfNeeded = async (entry: CachedImageEntry) => {
  if (!shouldNormalizeCachedEntry(entry)) {
    return entry;
  }

  return runImageWork(`normalize:${entry.cacheKey}`, () => normalizeCachedEntry(entry));
};

const normalizeCachedEntry = async (entry: CachedImageEntryWithContentType) => {
  let buffer = null;
  try {
    buffer = await fs.promises.readFile(entry.imagePath);
  } catch {
    return entry;
  }

  const optimized = await optimizeImageBuffer(buffer, entry.meta.contentType, entry.meta.profile);
  if (
    optimized.contentType === entry.meta.contentType &&
    optimized.buffer.length === buffer.length
  ) {
    return entry;
  }

  return writeCacheEntry(
    entry.cacheKey,
    optimized.buffer,
    optimized.contentType,
    normalizeKnownImageUrl(entry.meta.sourceUrl) || entry.meta.sourceUrl || null,
    entry.meta.profile,
  );
};

const parseSafeRemoteUrl = (value: string, baseUrl?: string | URL) => {
  const parsed = new URL(value, baseUrl);
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("Unsupported image protocol");
  }
  if (parsed.username || parsed.password || isPrivateHostname(parsed.hostname)) {
    throw new Error("Refusing to cache private host");
  }
  return parsed;
};

type RemoteImageResponse = {
  status: number;
  ok: boolean;
  headers: Headers;
  body: AsyncIterable<Uint8Array> | null;
  cancel: () => Promise<void> | void;
};

const fetchImageHopViaNode = (
  url: URL,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<RemoteImageResponse> =>
  new Promise((resolve, reject) => {
    const isHttps = url.protocol === "https:";
    const transport = isHttps ? nodeHttps : nodeHttp;
    const req = transport.request(
      url,
      {
        method: "GET",
        headers,
        signal,
        agent: isHttps ? imageProxyHttpsAgent : imageProxyHttpAgent,
        lookup: safeLookup,
      },
      (res) => {
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          if (Array.isArray(value)) {
            for (const entry of value) responseHeaders.append(key, entry);
          } else {
            responseHeaders.set(key, value);
          }
        }
        const status = res.statusCode ?? 0;
        resolve({
          status,
          ok: status >= 200 && status < 300,
          headers: responseHeaders,
          body: res,
          cancel: () => {
            res.resume();
            res.destroy();
          },
        });
      },
    );
    req.on("error", (error) => reject(new TypeError("fetch failed", { cause: error })));
    req.end();
  });

const readBoundedResponse = async (response: RemoteImageResponse) => {
  const contentLength = response.headers.get("content-length");
  if (contentLength && Number(contentLength) > MAX_SOURCE_IMAGE_BYTES) {
    await response.cancel();
    throw new Error("Upstream image exceeds the size limit");
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of response.body ?? []) {
    if (!(chunk instanceof Uint8Array)) throw new Error("Upstream image sent unreadable data");
    const buffer = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    totalBytes += buffer.length;
    if (totalBytes > MAX_SOURCE_IMAGE_BYTES) {
      await response.cancel();
      throw new Error("Upstream image exceeds the size limit");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, totalBytes);
};

const coverArtArchiveOriginalUrl = (value: string) => {
  const match =
    /^(https?:\/\/coverartarchive\.org\/release\/[0-9a-f-]+\/\d+)-(?:250|500|1200)(\.[a-z0-9]+)(?=[?#]|$)/i.exec(
      value,
    );
  return match ? `${match[1]}${match[2]}` : null;
};

const fetchRemoteImageOnce = async (sourceUrl: string) => {
  let currentUrl = parseSafeRemoteUrl(sourceUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const headers = {
      Accept: "image/avif,image/webp,image/apng,image/svg+xml,image/png,image/jpeg,image/gif",
      "Accept-Encoding": "identity",
      "User-Agent": "Aurral Local Image Cache",
    };
    for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount += 1) {
      const requestHeaders = headersForHost(currentUrl.hostname, headers);
      let response: RemoteImageResponse;
      if (usesNativeFetch()) {
        response = await fetchImageHopViaNode(currentUrl, requestHeaders, controller.signal);
      } else {
        const fetched = await globalThis.fetch(currentUrl, {
          redirect: "manual",
          signal: controller.signal,
          headers: requestHeaders,
        });
        response = {
          status: fetched.status,
          ok: fetched.ok,
          headers: fetched.headers,
          body: fetched.body,
          cancel: () => fetched.body?.cancel(),
        };
      }

      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        await response.cancel();
        if (!location || redirectCount === MAX_REDIRECTS) {
          throw new Error("Too many upstream image redirects");
        }
        currentUrl = parseSafeRemoteUrl(location, currentUrl);
        continue;
      }
      if (!response.ok) {
        await response.cancel();
        throw Object.assign(
          new Error(`Upstream image request failed with status ${response.status}`),
          { status: response.status },
        );
      }

      const [mediaType = ""] = String(response.headers.get("content-type") || "").split(";");
      const contentType = mediaType.trim().toLowerCase();
      if (!isOwnKey(IMAGE_FORMATS_BY_CONTENT_TYPE, contentType)) {
        await response.cancel();
        throw new Error("Upstream response is not a supported image");
      }

      const buffer = await readBoundedResponse(response);
      return { buffer, contentType };
    }
  } finally {
    clearTimeout(timer);
  }

  throw new Error("Too many upstream image redirects");
};

const fetchRemoteImageRaw = async (sourceUrl: string) => {
  try {
    return await fetchRemoteImageOnce(sourceUrl);
  } catch (error) {
    const status =
      error && typeof error === "object" && "status" in error
        ? Number((error as { status?: unknown }).status)
        : 0;
    const fallbackUrl = status === 404 ? coverArtArchiveOriginalUrl(sourceUrl) : null;
    if (!fallbackUrl) throw error;
    return fetchRemoteImageOnce(fallbackUrl);
  }
};

export const fetchRemoteImage = async (sourceUrl: string) => {
  const { buffer, contentType } = await fetchRemoteImageRaw(sourceUrl);
  const metadata = await inspectImageBuffer(buffer, contentType);
  return { buffer, contentType, metadata };
};

export const fetchOptimizedImage = (sourceUrl: string) =>
  imageWorkQueue.add(async () => {
    const image = await fetchRemoteImageRaw(normalizeKnownImageUrl(sourceUrl));
    return inspectAndOptimizeImageBuffer(image.buffer, image.contentType);
  });

const fetchAndCacheImage = (sourceUrl: string, imageProfile = "library") =>
  runImageWork(`fetch:${buildImageCacheKey(normalizeKnownImageUrl(sourceUrl), imageProfile)}`, () =>
    fetchAndWriteImage(sourceUrl, imageProfile),
  );

const fetchAndWriteImage = async (sourceUrl: string, imageProfile = "library") => {
  const normalizedSourceUrl = normalizeKnownImageUrl(sourceUrl);
  if (!normalizedSourceUrl) {
    throw new Error("Missing source image URL");
  }
  const profile = normalizeImageProfile(imageProfile);

  const sourceImage = await fetchRemoteImageRaw(normalizedSourceUrl);
  const optimized = await inspectAndOptimizeImageBuffer(
    sourceImage.buffer,
    sourceImage.contentType,
    profile,
  );

  return writeCacheEntry(
    buildImageCacheKey(normalizedSourceUrl, profile),
    optimized.buffer,
    optimized.contentType,
    normalizedSourceUrl,
    profile,
  );
};

export const findCachedImageUrl = (sourceUrl: string) => {
  const entry = getCachedEntry(sourceUrl);
  return entry?.imagePath && fs.existsSync(entry.imagePath) ? entry.localUrl : null;
};

const hasExistingCachedFile = (
  entry: CachedImageEntry | null | undefined,
): entry is CachedImageEntry => Boolean(entry?.imagePath && fs.existsSync(entry.imagePath));

const readMetaSourceUrl = (cacheKey: string) => {
  const meta = _readCacheMetadata(path.join(IMAGE_PROXY_DIR, `${cacheKey}.json`));
  const sourceUrl = normalizeKnownImageUrl(meta?.sourceUrl) || meta?.sourceUrl || null;
  return { meta, sourceUrl };
};

const isClientOnlyImageUrl = (value: string) =>
  value.startsWith("/") || value.startsWith("data:") || value.startsWith("blob:");

async function warmLocalCachedImage(
  cacheKey: string,
  profile: ReturnType<typeof normalizeImageProfile>,
) {
  await awaitCacheIndexReady();
  const cachedLocal = getCachedEntryFromKey(cacheKey);
  if (hasExistingCachedFile(cachedLocal)) {
    return normalizeCachedEntryIfNeeded(cachedLocal);
  }
  const { sourceUrl } = readMetaSourceUrl(cacheKey);
  if (sourceUrl) return fetchAndCacheImage(sourceUrl, profile);
  throw new Error("Missing local cached image");
}

export const warmImageProxy = async (sourceUrl: string, imageProfile = "library") => {
  const profile = normalizeImageProfile(imageProfile);
  const cacheKeyFromLocalUrl = getCacheKeyFromLocalUrl(sourceUrl);
  if (cacheKeyFromLocalUrl) return warmLocalCachedImage(cacheKeyFromLocalUrl, profile);

  const normalizedSourceUrl = normalizeKnownImageUrl(sourceUrl);
  if (!normalizedSourceUrl) throw new Error("Missing source image URL");

  const cached = getCachedEntry(normalizedSourceUrl, profile);
  if (cached?.isFresh) return normalizeCachedEntryIfNeeded(cached);
  return fetchAndCacheImage(normalizedSourceUrl, profile);
};

async function tryWarmImageProxyUrl(url: string, imageProfile: string) {
  try {
    const entry = await warmImageProxy(url, imageProfile);
    return entry.localUrl || null;
  } catch {
    return null;
  }
}

export const warmPublicImageUrl = async (
  sourceUrl: string | null | undefined,
  imageProfile = "library",
) => {
  const normalized = String(sourceUrl || "").trim();
  if (!normalized || normalized === "NOT_FOUND") return null;
  if (isImageProxyLocalUrl(normalized)) return tryWarmImageProxyUrl(normalized, imageProfile);
  const src = normalized.match(/\/api\/image-proxy\?src=([^&]+)/i)?.[1];
  const remote = src ? decodeURIComponent(src) : normalized;
  if (!remote || isClientOnlyImageUrl(remote)) return remote || null;
  return tryWarmImageProxyUrl(remote, imageProfile);
};

export const buildImageProxyUrl = (sourceUrl: string | null | undefined) => {
  return buildStableImageProxyUrl(sourceUrl);
};

function decodeProxySrcUrl(normalized: string) {
  const src = normalized.match(/\/api\/image-proxy\?src=([^&]+)/i)?.[1];
  if (!src) return normalized;
  try {
    return decodeURIComponent(src);
  } catch {
    return null;
  }
}

export const buildStableImageProxyUrl = (sourceUrl: string | null | undefined): string | null => {
  const normalized = normalizeKnownImageUrl(sourceUrl);
  if (!normalized) return null;

  const localKey = getCacheKeyFromLocalUrl(normalized);
  if (localKey) {
    const { sourceUrl: sourceFromMeta } = readMetaSourceUrl(localKey);
    return sourceFromMeta ? buildStableImageProxyUrl(sourceFromMeta) : null;
  }

  const remote = decodeProxySrcUrl(normalized);
  if (!remote || isClientOnlyImageUrl(remote)) return normalized;

  try {
    const parsed = new URL(remote);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return normalized;
  } catch {
    return normalized;
  }
  return remote;
};

export const findCachedImage = async (rawKey: string) => {
  const hash = rawKey.trim().match(/^([a-f0-9]{64})(?:\.([a-z0-9]+))?$/i)?.[1];
  if (!hash) return null;

  const cacheKey = hash.toLowerCase();
  await awaitCacheIndexReady();
  let cached = getCachedEntryFromKey(cacheKey);
  if (!hasExistingCachedFile(cached)) {
    const { meta, sourceUrl } = readMetaSourceUrl(cacheKey);
    if (sourceUrl) {
      cached = await fetchAndCacheImage(sourceUrl, meta?.profile).catch(() => null);
    }
  }
  if (!hasExistingCachedFile(cached)) return null;
  try {
    cached = await normalizeCachedEntryIfNeeded(cached);
  } catch {
    return null;
  }
  touchCacheEntry(cached.cacheKey, cached.imagePath);
  return cached;
};
