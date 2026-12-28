import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import * as v from "valibot";
import { asAppError } from "../../../lib/errors.ts";
import { http } from "../../../lib/http.ts";
import { parseTasteMap, type TasteMap } from "../../../lib/tasteMap.ts";
import { resolveAurralDataDir } from "../../config/data-dir.ts";
import { logger } from "../logger.ts";
import { getMetadataBaseUrl } from "../providers/metadataProvider.ts";

const REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
const RETRY_MS = 60 * 60 * 1000;
const KEEP_LOADED_MS = 2 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;

// The first line says where the map came from. The rest is the map as published.
const sourceSchema = v.pipe(
  v.string(),
  v.parseJson(),
  v.object({ url: v.string(), etag: v.nullable(v.string()) }),
);

const mapUrl = () => `${getMetadataBaseUrl()}/v1/taste-map`;
const mapFile = () => path.join(resolveAurralDataDir(), "taste-map.json");

type Loaded = { url: string; map: TasteMap | null };

let loaded: Loaded | null = null;
let loading: Promise<Loaded> | null = null;
let reading: Promise<Loaded> | null = null;
let release: ReturnType<typeof setTimeout> | undefined;
let retryAt = 0;
let retryUrl = "";

async function readStored(url: string) {
  try {
    const file = await fs.open(mapFile());
    try {
      const { mtimeMs } = await file.stat();
      const contents = await file.readFile();
      const end = contents.indexOf("\n");
      const source = v.parse(sourceSchema, contents.toString("utf8", 0, end));
      return source.url === url
        ? { etag: source.etag, checkedAt: mtimeMs, body: contents.subarray(end + 1) }
        : null;
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

async function download(url: string, etag: string | null) {
  const response = await http.get(url, {
    responseType: "buffer",
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
    okStatus: (status) => status === 200 || status === 304,
    headers: etag ? { "If-None-Match": etag } : {},
  });
  if (response.status === 304) {
    await fs.utimes(mapFile(), new Date(), new Date());
    return null;
  }
  const body = v.parse(v.instance(Buffer), response.data);
  const map = parseTasteMap(JSON.parse(body.toString("utf8")));
  const source = JSON.stringify({ url, etag: response.headers.etag ?? null });
  const part = `${mapFile()}.${process.pid}.part`;
  try {
    await fs.writeFile(part, [source, "\n", body]);
    await fs.rename(part, mapFile());
  } finally {
    await fs.rm(part, { force: true });
  }
  return map;
}

async function load(url: string): Promise<Loaded> {
  const stored = await readStored(url);
  const waiting = retryUrl === url && Date.now() < retryAt;
  if (!waiting && (!stored || Date.now() - stored.checkedAt >= REFRESH_MS)) {
    try {
      const fresh = await download(url, stored?.etag ?? null);
      if (fresh) return { url, map: fresh };
    } catch (error) {
      retryUrl = url;
      retryAt = Date.now() + RETRY_MS;
      logger.info("discovery", "Couldn't update the taste map", {
        error: asAppError(error)?.message,
      });
    }
  }
  return parseStored(url, stored);
}

async function parseStored(url: string, stored: { body: Buffer } | null): Promise<Loaded> {
  if (!stored) return { url, map: null };
  try {
    // Each step holds up the server for a moment, so let other work in between.
    const value: unknown = JSON.parse(stored.body.toString("utf8"));
    await yieldToEventLoop();
    const map = parseTasteMap(value);
    await yieldToEventLoop();
    return { url, map };
  } catch {
    await fs.rm(mapFile(), { force: true });
    return { url, map: null };
  }
}

function keepLoaded(url: string) {
  clearTimeout(release);
  // About 60 MB, and rarely needed.
  release = setTimeout(() => (loaded = null), KEEP_LOADED_MS).unref();
  return loaded?.url === url ? loaded.map : null;
}

/** The map this server already has, for requests that can't wait for a download. */
export async function getStoredTasteMap(): Promise<TasteMap | null> {
  const url = mapUrl();
  if (loaded?.url !== url || !loaded.map) {
    reading ??= readStored(url)
      .then((stored) => parseStored(url, stored))
      .finally(() => (reading = null));
    loaded = await reading;
  }
  return keepLoaded(url);
}

/** Null when the metadata server has no map or can't be reached and none is stored yet. */
export async function getTasteMap(): Promise<TasteMap | null> {
  const url = mapUrl();
  if (loaded?.url !== url || !loaded.map) {
    loading ??= load(url).finally(() => (loading = null));
    loaded = await loading;
  }
  return keepLoaded(url);
}
