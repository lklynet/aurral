import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as v from "valibot";
import { resolveAurralDataDir } from "../config/data-dir.ts";
import { asAppError } from "../../lib/errors.ts";
import { pauseYoutube, youtubeLimited } from "./apiClients/youtubeLimit.ts";
import { registerShutdownHandler } from "./jobs/worker.ts";
import { logger } from "./logger.ts";

const YOUTUBE_WATCH_URL =
  /^https:\/\/(?:(?:www|music|m)\.)?(?:youtube\.com\/watch\?|youtu\.be\/)/iu;
const TITLE_ARTIST_SPLIT = /^(?<artist>.+?)\s+[-–—]\s+(?<title>.+)$/u;
const SESSION_TTL_MS = 30 * 60 * 1000;
const SESSION_MIN_REMAINING_MS = 60 * 1000;
const SESSION_REFRESH_THRESHOLD_MS = 10 * 60 * 1000;
const SESSION_FETCH_TIMEOUT_MS = 10_000;
const WORKER_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const WORKER_KEEPALIVE_ACTIVITY_MS = 10 * 60 * 1000;
const WORKER_READY_TIMEOUT_MS = 15_000;
const MAX_IDLE_WORKERS = 3;
const FFMPEG_TIMEOUT_MS = 120_000;
const EXTRACTED_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_EXTRACTED_CACHE = 32;
const RANGE_FOUR_CHUNKS_BYTES = 1_000_000;
const RANGE_TWO_CHUNKS_BYTES = 256_000;
const RANGE_CHUNK_TIMEOUT_MS = 10_000;
const BORROW_WAIT_MS = 300;
const MAX_EXTERNAL_AUDIO_BYTES = 100 * 1024 * 1024;
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const sessionCachePath = () => path.join(resolveAurralDataDir(), "ytdlp-session.json");

const primedSessionSchema = v.object({
  visitorData: v.pipe(v.string(), v.minLength(1)),
  cookiesTxt: v.pipe(v.string(), v.minLength(1)),
  expiresAt: v.number(),
});

export type PrimedYoutubeSession = v.InferOutput<typeof primedSessionSchema>;

const ytdlpInfoSchema = v.looseObject({
  id: v.optional(v.nullable(v.string())),
  ext: v.optional(v.nullable(v.string())),
  title: v.optional(v.nullable(v.string())),
  track: v.optional(v.nullable(v.string())),
  artist: v.optional(v.nullable(v.string())),
  artists: v.optional(v.nullable(v.array(v.string()))),
  album: v.optional(v.nullable(v.string())),
  uploader: v.optional(v.nullable(v.string())),
  channel: v.optional(v.nullable(v.string())),
});

export type YtdlpExtractedInfo = v.InferOutput<typeof ytdlpInfoSchema>;

const workerSearchEntrySchema = v.looseObject({
  id: v.optional(v.nullable(v.string())),
  url: v.optional(v.nullable(v.string())),
  title: v.optional(v.nullable(v.string())),
  channel: v.optional(v.nullable(v.string())),
  uploader: v.optional(v.nullable(v.string())),
  duration: v.optional(v.nullable(v.number())),
  webpage_url: v.optional(v.nullable(v.string())),
  live_status: v.optional(v.nullable(v.string())),
});

export type YtdlpFastSearchEntry = v.InferOutput<typeof workerSearchEntrySchema>;

const workerSearchReplySchema = v.variant("ok", [
  v.object({
    ok: v.literal(true),
    entries: v.array(workerSearchEntrySchema),
  }),
  v.object({
    ok: v.literal(false),
    error: v.string(),
  }),
]);

const workerWarmReplySchema = v.variant("ok", [
  v.object({ ok: v.literal(true) }),
  v.object({ ok: v.literal(false), error: v.string() }),
]);

const workerHeadersSchema = v.optional(v.nullable(v.record(v.string(), v.string())));

const workerExtractReplySchema = v.variant("ok", [
  v.object({
    ok: v.literal(true),
    url: v.optional(v.nullable(v.string())),
    protocol: v.optional(v.nullable(v.string())),
    filesize: v.optional(v.nullable(v.number())),
    httpHeaders: workerHeadersSchema,
    info: ytdlpInfoSchema,
  }),
  v.object({
    ok: v.literal(false),
    error: v.string(),
  }),
]);

const workerReplySchema = v.variant("ok", [
  v.object({
    ok: v.literal(true),
    mode: v.optional(v.literal("file")),
    rawPath: v.pipe(v.string(), v.minLength(1)),
    info: ytdlpInfoSchema,
  }),
  v.object({
    ok: v.literal(true),
    mode: v.literal("external"),
    url: v.pipe(v.string(), v.minLength(1)),
    protocol: v.optional(v.nullable(v.string())),
    filesize: v.number(),
    httpHeaders: workerHeadersSchema,
    info: ytdlpInfoSchema,
  }),
  v.object({
    ok: v.literal(false),
    error: v.string(),
  }),
]);

const PYTHON_WORKER_SCRIPT = [
  "import json, os, sys",
  "protocol_out = sys.stdout",
  "sys.stdout = sys.stderr",
  "sys.path.insert(0, sys.argv[1])",
  "import yt_dlp",
  "ydl = None",
  "loaded_version = None",
  "def ensure_ydl(cookies_file, session_version, visitor_data):",
  "    global ydl, loaded_version",
  "    if ydl is None:",
  "        ydl = yt_dlp.YoutubeDL({",
  "            'quiet': True,",
  "            'no_warnings': True,",
  "            'noprogress': True,",
  "            'noplaylist': True,",
  "            'socket_timeout': 20,",
  "            'format': '140/ba[ext=m4a]/ba',",
  "            'fixup': 'never',",
  "            'js_runtimes': {},",
  "            'extractor_args': {'youtube': {",
  "                'player_skip': ['webpage', 'configs', 'initial_data'],",
  "                'skip': ['hls', 'translated_subs'],",
  "                'visitor_data': [visitor_data],",
  "            }},",
  "        })",
  "    else:",
  "        ydl.params.setdefault('extractor_args', {}).setdefault('youtube', {})['visitor_data'] = [visitor_data]",
  "    if cookies_file and session_version != loaded_version:",
  "        ydl.cookiejar.clear()",
  "        ydl.cookiejar.load(cookies_file, ignore_discard=True, ignore_expires=True)",
  "        loaded_version = session_version",
  "    return ydl",
  "def pick_info(info):",
  "    return {",
  "        'id': info.get('id'),",
  "        'ext': info.get('ext'),",
  "        'title': info.get('title'),",
  "        'track': info.get('track'),",
  "        'artist': info.get('artist'),",
  "        'artists': info.get('artists') if isinstance(info.get('artists'), list) else None,",
  "        'album': info.get('album'),",
  "        'uploader': info.get('uploader'),",
  "        'channel': info.get('channel'),",
  "    }",
  "def pick_headers(info):",
  "    raw = info.get('http_headers')",
  "    if not isinstance(raw, dict):",
  "        return None",
  "    return {str(k): str(v) for k, v in raw.items() if v is not None}",
  "def pick_filesize(info):",
  "    val = info.get('filesize')",
  "    return int(val) if isinstance(val, (int, float)) and val > 0 else None",
  "def handle_warm(req):",
  "    inst = ensure_ydl(req.get('cookiesFile'), req.get('sessionVersion'), req['visitorData'])",
  "    try:",
  "        inst.get_info_extractor('Youtube')",
  "    except Exception:",
  "        pass",
  "    if req.get('warmTls'):",
  "        try:",
  "            inst.urlopen(yt_dlp.networking.Request('https://www.youtube.com/generate_204', extensions={'timeout': 3})).close()",
  "        except Exception:",
  "            pass",
  "    return {'ok': True}",
  "def handle_extract(req):",
  "    inst = ensure_ydl(req.get('cookiesFile'), req.get('sessionVersion'), req['visitorData'])",
  "    info = inst.extract_info(req['url'], download=False)",
  "    if not isinstance(info, dict):",
  "        raise RuntimeError('yt-dlp returned no media info')",
  "    return {",
  "        'ok': True,",
  "        'url': info.get('url') if isinstance(info.get('url'), str) else None,",
  "        'protocol': info.get('protocol') if isinstance(info.get('protocol'), str) else None,",
  "        'filesize': pick_filesize(info),",
  "        'httpHeaders': pick_headers(info),",
  "        'info': pick_info(info),",
  "    }",
  "def handle_search(req):",
  "    inst = yt_dlp.YoutubeDL({'quiet': True, 'no_warnings': True, 'extract_flat': True, 'skip_download': True, 'socket_timeout': 20, 'js_runtimes': {}})",
  "    if ydl is not None:",
  "        inst.cookiejar = ydl.cookiejar",
  "    info = inst.extract_info(f\"ytsearch{int(req['limit'])}:{req['query']}\", download=False)",
  "    entries = []",
  "    for e in (info.get('entries') or []) if isinstance(info, dict) else []:",
  "        if isinstance(e, dict):",
  "            entries.append({k: e.get(k) for k in ('id', 'url', 'title', 'channel', 'uploader', 'duration', 'webpage_url', 'live_status')})",
  "    return {'ok': True, 'entries': entries}",
  "def handle(req):",
  "    action = req.get('action')",
  "    if action == 'warm':",
  "        return handle_warm(req)",
  "    if action == 'extract':",
  "        return handle_extract(req)",
  "    if action == 'search':",
  "        return handle_search(req)",
  "    inst = ensure_ydl(req.get('cookiesFile'), req.get('sessionVersion'), req['visitorData'])",
  "    outtmpl = os.path.join(req['dir'], '%(id)s.raw.%(ext)s')",
  "    if isinstance(inst.params.get('outtmpl'), dict):",
  "        inst.params['outtmpl']['default'] = outtmpl",
  "    else:",
  "        inst.params['outtmpl'] = {'default': outtmpl}",
  "    info = inst.extract_info(req['url'], download=False)",
  "    if not isinstance(info, dict):",
  "        raise RuntimeError('yt-dlp returned no media info')",
  "    filesize = pick_filesize(info)",
  "    direct_url = info.get('url') if isinstance(info.get('url'), str) else None",
  "    protocol = info.get('protocol') if isinstance(info.get('protocol'), str) else None",
  "    if req.get('preferExternal') and direct_url and filesize and protocol in ('https', 'http'):",
  "        return {",
  "            'ok': True,",
  "            'mode': 'external',",
  "            'url': direct_url,",
  "            'protocol': protocol,",
  "            'filesize': filesize,",
  "            'httpHeaders': pick_headers(info),",
  "            'info': pick_info(info),",
  "        }",
  "    inst.process_ie_result(info, download=True)",
  "    raw_path = inst.prepare_filename(info)",
  "    if not os.path.isfile(raw_path):",
  "        vid = str(info.get('id') or '')",
  "        ext = str(info.get('ext') or '')",
  "        candidate = os.path.join(req['dir'], f'{vid}.raw.{ext}')",
  "        if os.path.isfile(candidate):",
  "            raw_path = candidate",
  "    return {",
  "        'ok': True,",
  "        'mode': 'file',",
  "        'rawPath': raw_path,",
  "        'info': pick_info(info),",
  "    }",
  "protocol_out.write(json.dumps({'ready': True}) + '\\n')",
  "protocol_out.flush()",
  "for line in sys.stdin:",
  "    line = line.strip()",
  "    if not line:",
  "        continue",
  "    try:",
  "        out = handle(json.loads(line))",
  "    except Exception as exc:",
  "        out = {'ok': False, 'error': str(exc)}",
  "    protocol_out.write(json.dumps(out) + '\\n')",
  "    protocol_out.flush()",
].join("\n");

export function isYoutubeWatchUrl(url: string) {
  return YOUTUBE_WATCH_URL.test(url.trim());
}

export function resolveExecutablePath(binary: string): string | null {
  const names = process.platform === "win32" ? [binary, `${binary}.exe`] : [binary];
  const candidates = path.isAbsolute(binary)
    ? [binary]
    : String(process.env.PATH || "")
        .split(path.delimiter)
        .filter(Boolean)
        .flatMap((dir) => names.map((name) => path.join(dir, name)));
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return null;
}

const zipappCache = new Map<string, { mtimeMs: number; isZipapp: boolean }>();

function hasPythonZipappHeader(slice: Buffer) {
  const newline = slice.indexOf(0x0a);
  if (newline <= 2 || slice[0] !== 0x23 || slice[1] !== 0x21) return false;
  const shebang = slice.subarray(0, newline).toString("latin1");
  const after = slice.subarray(newline + 1);
  return (
    /python/i.test(shebang) &&
    after.length >= 4 &&
    after[0] === 0x50 &&
    after[1] === 0x4b &&
    after[2] === 0x03 &&
    after[3] === 0x04
  );
}

function readZipappHeader(filePath: string) {
  const fd = fs.openSync(filePath, "r");
  try {
    const head = Buffer.alloc(256);
    const read = fs.readSync(fd, head, 0, head.length, 0);
    return hasPythonZipappHeader(head.subarray(0, read));
  } finally {
    fs.closeSync(fd);
  }
}

export function isPythonZipapp(binary: string): { zipapp: boolean; resolved: string | null } {
  const resolved = resolveExecutablePath(binary);
  if (!resolved || !resolveExecutablePath("python3")) return { zipapp: false, resolved };
  try {
    const { mtimeMs } = fs.statSync(resolved);
    const cached = zipappCache.get(resolved);
    if (cached && cached.mtimeMs === mtimeMs) return { zipapp: cached.isZipapp, resolved };
    const isZipapp = readZipappHeader(resolved);
    zipappCache.set(resolved, { mtimeMs, isZipapp });
    return { zipapp: isZipapp, resolved };
  } catch {
    return { zipapp: false, resolved };
  }
}

type CookieFields = { domain: string; cookiePath: string; secure: string; expires: string };

function applyCookieAttribute(fields: CookieFields, attr: string) {
  const [keyRaw = "", ...rest] = attr.split("=");
  const key = keyRaw.trim().toLowerCase();
  const val = rest.join("=").trim();
  if (key === "domain" && val) fields.domain = val.startsWith(".") ? val : `.${val}`;
  else if (key === "path" && val) fields.cookiePath = val;
  else if (key === "secure") fields.secure = "TRUE";
  else if (key === "expires" && val) {
    const parsed = Math.floor(Date.parse(val) / 1000);
    if (Number.isFinite(parsed) && parsed > 0) fields.expires = String(parsed);
  }
}

function formatNetscapeCookieLine(raw: string): string | null {
  const parts = raw.split(";").map((part) => part.trim());
  const pair = parts[0] ?? "";
  const eq = pair.indexOf("=");
  if (eq <= 0) return null;
  const fields: CookieFields = {
    domain: ".youtube.com",
    cookiePath: "/",
    secure: "FALSE",
    expires: "0",
  };
  for (const attr of parts.slice(1)) applyCookieAttribute(fields, attr);
  return [
    fields.domain,
    "TRUE",
    fields.cookiePath,
    fields.secure,
    fields.expires,
    pair.slice(0, eq),
    pair.slice(eq + 1),
  ].join("\t");
}

export function parseSetCookiesToNetscape(setCookies: string[]) {
  const lines = setCookies
    .map(formatNetscapeCookieLine)
    .filter((line): line is string => line !== null);
  return lines.length > 0 ? `# Netscape HTTP Cookie File\n${lines.join("\n")}\n` : "";
}

let cachedSession: PrimedYoutubeSession | null = null;
let primingPromise: Promise<PrimedYoutubeSession | null> | null = null;

function isFreshSession(session: PrimedYoutubeSession | null): session is PrimedYoutubeSession {
  return Boolean(session && session.expiresAt - Date.now() > SESSION_MIN_REMAINING_MS);
}

async function readDiskSession(): Promise<PrimedYoutubeSession | null> {
  try {
    const raw = await fsPromises.readFile(sessionCachePath(), "utf8");
    const parsed = v.safeParse(primedSessionSchema, JSON.parse(raw));
    return parsed.success && isFreshSession(parsed.output) ? parsed.output : null;
  } catch {
    return null;
  }
}

async function writeDiskSession(session: PrimedYoutubeSession) {
  const target = sessionCachePath();
  const temp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}`;
  try {
    await fsPromises.writeFile(temp, JSON.stringify(session), { mode: 0o600 });
    await fsPromises.rename(temp, target);
  } catch {
    await fsPromises.rm(temp, { force: true }).catch(() => undefined);
  }
}

async function fetchFreshYoutubeSession(): Promise<PrimedYoutubeSession | null> {
  try {
    const response = await fetch("https://www.youtube.com/", {
      headers: { "user-agent": USER_AGENT, "accept-language": "en-US,en;q=0.9" },
      signal: AbortSignal.timeout(SESSION_FETCH_TIMEOUT_MS),
    });
    if (response.status === 429) pauseYoutube();
    if (!response.ok) return null;
    const html = await response.text();
    const visitorData = /"visitorData"\s*:\s*"([^"]+)"/.exec(html)?.[1] ?? "";
    const cookiesTxt = parseSetCookiesToNetscape(response.headers.getSetCookie());
    if (!visitorData || !cookiesTxt) return null;
    const session: PrimedYoutubeSession = {
      visitorData,
      cookiesTxt,
      expiresAt: Date.now() + SESSION_TTL_MS,
    };
    cachedSession = session;
    await writeDiskSession(session);
    return session;
  } catch {
    return null;
  }
}

function triggerBackgroundSessionRefresh(session: PrimedYoutubeSession) {
  if (session.expiresAt - Date.now() >= SESSION_REFRESH_THRESHOLD_MS || primingPromise) return;
  primingPromise = fetchFreshYoutubeSession().finally(() => {
    primingPromise = null;
  });
}

export async function getPrimedYoutubeSession({ refresh = false } = {}) {
  if (!refresh && isFreshSession(cachedSession)) {
    triggerBackgroundSessionRefresh(cachedSession);
    return cachedSession;
  }
  if (!refresh) {
    const fromDisk = await readDiskSession();
    if (fromDisk) {
      cachedSession = fromDisk;
      triggerBackgroundSessionRefresh(fromDisk);
      return fromDisk;
    }
  }
  primingPromise ??= fetchFreshYoutubeSession().finally(() => {
    primingPromise = null;
  });
  return primingPromise;
}

export async function invalidatePrimedYoutubeSession() {
  cachedSession = null;
  clearPrefetchedYtdlpExtractions();
  await fsPromises.rm(sessionCachePath(), { force: true }).catch(() => undefined);
}

const cleanText = (value: string | null | undefined) => String(value ?? "").trim();

function readExplicitArtist(info: YtdlpExtractedInfo) {
  const artist = cleanText(info.artist);
  if (artist) return artist;
  return (info.artists ?? []).map(cleanText).filter(Boolean).join(", ");
}

function splitVideoTitleTags(rawTitle: string, track: string, explicitArtist: string) {
  if (track || explicitArtist) return null;
  const groups = TITLE_ARTIST_SPLIT.exec(rawTitle)?.groups;
  return groups ? { title: cleanText(groups.title), artist: cleanText(groups.artist) } : null;
}

export function extractYoutubeSourceTags(info: YtdlpExtractedInfo, isSong: boolean) {
  const rawTitle = cleanText(info.title);
  const track = cleanText(info.track);
  const explicitArtist = readExplicitArtist(info);
  const fallbackArtist = cleanText(info.uploader) || cleanText(info.channel);
  const album = cleanText(info.album);
  const split = isSong ? null : splitVideoTitleTags(rawTitle, track, explicitArtist);
  return {
    title: track || split?.title || rawTitle,
    artist: explicitArtist || split?.artist || fallbackArtist,
    album,
  };
}

function killProcessGroup(child: { pid?: number; kill: (signal?: NodeJS.Signals) => boolean }) {
  if (process.platform !== "win32" && child.pid) {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {}
  }
  try {
    child.kill("SIGKILL");
  } catch {}
}

export async function remuxDownloadedAudio({
  rawPath,
  outPath,
  ext,
  tags,
  signal,
  timeoutMs = FFMPEG_TIMEOUT_MS,
}: {
  rawPath: string;
  outPath: string;
  ext: string;
  tags: { title: string; artist: string; album: string };
  signal?: AbortSignal;
  timeoutMs?: number;
}) {
  const copyAudio = ext.toLowerCase() === "m4a";
  const metadataArgs: string[] = [];
  if (tags.title) metadataArgs.push("-metadata", `title=${tags.title}`);
  if (tags.artist) metadataArgs.push("-metadata", `artist=${tags.artist}`);
  if (tags.album) metadataArgs.push("-metadata", `album=${tags.album}`);
  const args = [
    "-nostdin",
    "-v",
    "error",
    "-y",
    "-i",
    rawPath,
    "-map",
    "0:a:0",
    "-vn",
    "-dn",
    ...(copyAudio ? ["-c:a", "copy"] : ["-c:a", "aac", "-b:a", "192k"]),
    "-f",
    "mp4",
    "-movflags",
    "+faststart",
    "-map_metadata",
    "-1",
    ...metadataArgs,
    outPath,
  ];
  try {
    await new Promise<void>((resolve, reject) => {
      const isolated = process.platform !== "win32";
      const child = spawn("ffmpeg", args, {
        stdio: ["ignore", "ignore", "pipe"],
        detached: isolated,
        windowsHide: true,
      });
      let stderr = "";
      let settled = false;
      let terminationError: Error | null = null;
      const timer = setTimeout(() => {
        terminationError = Object.assign(new Error(`ffmpeg timed out after ${timeoutMs}ms`), {
          code: "DOWNLOAD_TIMEOUT",
        });
        killProcessGroup(child);
      }, timeoutMs);
      const abort = () => {
        if (terminationError) return;
        const reason: unknown = signal?.reason;
        terminationError = reason instanceof Error ? reason : new Error("yt-dlp stopped");
        clearTimeout(timer);
        killProcessGroup(child);
      };
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve();
      };
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < 2000) stderr += chunk.toString();
      });
      child.on("error", (error) => finish(error));
      child.on("close", (code) => {
        if (terminationError && code !== 0) {
          killProcessGroup(child);
          finish(terminationError);
          return;
        }
        if (code !== 0) {
          finish(new Error(stderr.trim() || `ffmpeg exited with code ${code}`));
          return;
        }
        finish();
      });
    });
  } finally {
    await fsPromises.rm(rawPath, { force: true }).catch(() => undefined);
  }
}

type PendingLine = {
  resolve: (line: string) => void;
  reject: (error: Error) => void;
};

class PythonYtdlpWorker {
  readonly binaryPath: string;
  readonly child: ChildProcessWithoutNullStreams;
  readonly ready: Promise<void>;
  dead = false;
  loadedSessionVersion: number | null = null;
  idleTimer: ReturnType<typeof setTimeout> | null = null;
  private buffer = "";
  private stderrTail = "";
  private pending: PendingLine | null = null;

  constructor(binaryPath: string) {
    this.binaryPath = binaryPath;
    const isolated = process.platform !== "win32";
    this.child = spawn("python3", ["-u", "-c", PYTHON_WORKER_SCRIPT, binaryPath], {
      stdio: ["pipe", "pipe", "pipe"],
      detached: isolated,
      windowsHide: true,
    });
    this.child.stdout.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      const newline = this.buffer.indexOf("\n");
      if (newline === -1) return;
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      const waiting = this.pending;
      this.pending = null;
      waiting?.resolve(line);
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-1000);
    });
    const failAll = (error: Error) => {
      this.dead = true;
      this.clearIdleTimer();
      const waiting = this.pending;
      this.pending = null;
      waiting?.reject(error);
    };
    this.child.stdin.on("error", failAll);
    this.child.on("error", failAll);
    this.child.on("close", (code) => {
      failAll(new Error(this.stderrTail.trim() || `yt-dlp Python worker exited with code ${code}`));
    });
    this.ready = this.waitForLine(WORKER_READY_TIMEOUT_MS).then((line) => {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || !("ready" in parsed)) {
        throw new Error("yt-dlp Python worker failed to start");
      }
    });
  }

  clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  kill() {
    if (this.dead) return;
    this.dead = true;
    this.clearIdleTimer();
    killProcessGroup(this.child);
  }

  private waitForLine(timeoutMs: number, signal?: AbortSignal) {
    return new Promise<string>((resolve, reject) => {
      if (this.dead) {
        reject(new Error("yt-dlp Python worker stopped"));
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        const error = Object.assign(new Error(`yt-dlp timed out after ${timeoutMs}ms`), {
          code: "DOWNLOAD_TIMEOUT",
        });
        this.kill();
        settle(() => reject(error));
      }, timeoutMs);
      const abort = () => {
        const reason: unknown = signal?.reason;
        const error = reason instanceof Error ? reason : new Error("yt-dlp stopped");
        this.kill();
        settle(() => reject(error));
      };
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        fn();
      };
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) {
        abort();
        return;
      }
      this.pending = {
        resolve: (line) => settle(() => resolve(line)),
        reject: (error) => settle(() => reject(error)),
      };
      const newline = this.buffer.indexOf("\n");
      if (newline !== -1) {
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        const waiting = this.pending;
        this.pending = null;
        waiting.resolve(line);
      }
    });
  }

  async request<Schema extends v.GenericSchema>(
    payload: Record<string, unknown>,
    schema: Schema,
    { timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<v.InferOutput<Schema>> {
    await this.ready;
    if (signal?.aborted) {
      const reason: unknown = signal.reason;
      throw reason instanceof Error ? reason : new Error("yt-dlp stopped");
    }
    const linePromise = this.waitForLine(timeoutMs, signal);
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    const line = await linePromise;
    return v.parse(schema, JSON.parse(line));
  }
}

const idleWorkers: PythonYtdlpWorker[] = [];
const liveWorkers = new Set<PythonYtdlpWorker>();
const poolWaiters: { binaryPath: string; resolve: (worker: PythonYtdlpWorker) => void }[] = [];
let warmingWorker: {
  binaryPath: string;
  claimed: boolean;
  promise: Promise<PythonYtdlpWorker | null>;
} | null = null;

function retireWorker(worker: PythonYtdlpWorker) {
  const index = idleWorkers.indexOf(worker);
  if (index >= 0) idleWorkers.splice(index, 1);
  liveWorkers.delete(worker);
  worker.kill();
}

function handWorkerToWaiter(worker: PythonYtdlpWorker) {
  const index = poolWaiters.findIndex((waiter) => waiter.binaryPath === worker.binaryPath);
  if (index < 0) return false;
  const [waiter] = poolWaiters.splice(index, 1);
  if (!waiter) return false;
  worker.clearIdleTimer();
  waiter.resolve(worker);
  return true;
}

function returnWorkerToPool(worker: PythonYtdlpWorker) {
  if (worker.dead) {
    retireWorker(worker);
    return;
  }
  if (handWorkerToWaiter(worker)) return;
  if (idleWorkers.length >= MAX_IDLE_WORKERS) {
    retireWorker(worker);
    return;
  }
  worker.clearIdleTimer();
  worker.idleTimer = setTimeout(() => retireWorker(worker), WORKER_IDLE_TIMEOUT_MS);
  worker.idleTimer.unref();
  idleWorkers.push(worker);
}

function createManagedWorker(binaryPath: string) {
  const worker = new PythonYtdlpWorker(binaryPath);
  liveWorkers.add(worker);
  worker.child.once("close", () => {
    const index = idleWorkers.indexOf(worker);
    if (index >= 0) idleWorkers.splice(index, 1);
    liveWorkers.delete(worker);
  });
  return worker;
}

function waitForReturnedWorker(binaryPath: string, signal?: AbortSignal) {
  return new Promise<PythonYtdlpWorker | null>((resolve) => {
    if (signal?.aborted) {
      resolve(null);
      return;
    }
    const waiter = {
      binaryPath,
      resolve: (worker: PythonYtdlpWorker) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        resolve(worker);
      },
    };
    const cancel = () => {
      const idx = poolWaiters.indexOf(waiter);
      if (idx >= 0) poolWaiters.splice(idx, 1);
      clearTimeout(timer);
      resolve(null);
    };
    const timer = setTimeout(cancel, BORROW_WAIT_MS);
    timer.unref();
    signal?.addEventListener("abort", cancel, { once: true });
    poolWaiters.push(waiter);
  });
}

function takeIdleWorker(binaryPath: string) {
  while (idleWorkers.length > 0) {
    const worker = idleWorkers.pop();
    if (!worker) break;
    worker.clearIdleTimer();
    if (!worker.dead && worker.binaryPath === binaryPath) return worker;
    retireWorker(worker);
  }
  return null;
}

async function takeWarmingWorker(binaryPath: string) {
  if (!warmingWorker || warmingWorker.binaryPath !== binaryPath || warmingWorker.claimed) {
    return null;
  }
  const entry = warmingWorker;
  entry.claimed = true;
  warmingWorker = null;
  const ready = await entry.promise;
  if (ready && !ready.dead) {
    ready.clearIdleTimer();
    return ready;
  }
  return null;
}

async function borrowWorker(
  binaryPath: string,
  { signal }: { signal?: AbortSignal } = {},
): Promise<PythonYtdlpWorker> {
  const idle = takeIdleWorker(binaryPath);
  if (idle) return idle;
  const warmed = await takeWarmingWorker(binaryPath);
  if (warmed) return warmed;
  if ([...liveWorkers].some((worker) => !worker.dead && worker.binaryPath === binaryPath)) {
    const returned = await waitForReturnedWorker(binaryPath, signal);
    if (returned && !returned.dead) return returned;
  }
  const worker = createManagedWorker(binaryPath);
  try {
    await worker.ready;
    return worker;
  } catch (error) {
    retireWorker(worker);
    throw error;
  }
}

let lastYtdlpActivityAt = 0;

export function noteYtdlpActivity() {
  lastYtdlpActivityAt = Date.now();
}

export function hasLiveYtdlpWorker() {
  return liveWorkers.size > 0;
}

export function isYtdlpWarmActive() {
  return liveWorkers.size > 0 && Date.now() - lastYtdlpActivityAt < WORKER_KEEPALIVE_ACTIVITY_MS;
}

export function shutdownYtdlpWorkers() {
  warmingWorker = null;
  lastYtdlpActivityAt = 0;
  poolWaiters.length = 0;
  inFlightDownloads.clear();
  clearPrefetchedYtdlpExtractions();
  for (const worker of [...liveWorkers]) retireWorker(worker);
  idleWorkers.length = 0;
}

registerShutdownHandler(() => {
  shutdownYtdlpWorkers();
});

async function warmPythonWorkerInstance(worker: PythonYtdlpWorker) {
  const session = await getPrimedYoutubeSession();
  if (!session || worker.dead) return;
  await withTempCookiesFile(session.cookiesTxt, async (cookiesFile) => {
    const reply = await worker.request(
      {
        action: "warm",
        cookiesFile,
        sessionVersion: session.expiresAt,
        visitorData: session.visitorData,
        warmTls: process.env.NODE_ENV !== "test" && !process.env.EDEN_WORLD,
      },
      workerWarmReplySchema,
      { timeoutMs: WORKER_READY_TIMEOUT_MS },
    );
    if (reply.ok && !worker.dead) worker.loadedSessionVersion = session.expiresAt;
  }).catch(() => undefined);
}

export function warmUpYtdlpFast(binary: string, { allowInTest = false } = {}) {
  if (!allowInTest && (process.env.NODE_ENV === "test" || process.env.EDEN_WORLD)) return;
  noteYtdlpActivity();
  void getPrimedYoutubeSession();
  const { zipapp, resolved } = isPythonZipapp(binary);
  if (!zipapp || !resolved) return;
  if (idleWorkers.some((worker) => !worker.dead && worker.binaryPath === resolved)) return;
  if (warmingWorker?.binaryPath === resolved) return;
  const worker = createManagedWorker(resolved);
  const entry = {
    binaryPath: resolved,
    claimed: false,
    promise: worker.ready
      .then(async () => {
        if (!entry.claimed && !worker.dead) await warmPythonWorkerInstance(worker);
        if (warmingWorker === entry) warmingWorker = null;
        if (worker.dead) return null;
        if (!entry.claimed) returnWorkerToPool(worker);
        return worker;
      })
      .catch(() => {
        if (warmingWorker === entry) warmingWorker = null;
        retireWorker(worker);
        return null;
      }),
  };
  warmingWorker = entry;
}

async function withTempCookiesFile<T>(cookiesTxt: string, fn: (filePath: string) => Promise<T>) {
  const filePath = path.join(os.tmpdir(), `aurral-ytdlp-session-${randomUUID()}.txt`);
  try {
    await fsPromises.writeFile(filePath, cookiesTxt, { mode: 0o600, flag: "wx" });
    return await fn(filePath);
  } finally {
    await fsPromises.rm(filePath, { force: true }).catch(() => undefined);
  }
}

async function runFastCliDownload({
  binary,
  url,
  directory,
  session,
  signal,
  timeoutMs,
}: {
  binary: string;
  url: string;
  directory: string;
  session: PrimedYoutubeSession;
  signal?: AbortSignal;
  timeoutMs: number;
}): Promise<{ rawPath: string; info: YtdlpExtractedInfo }> {
  return withTempCookiesFile(session.cookiesTxt, (cookiesFile) => {
    const outTemplate = path.join(directory, "%(id)s.raw.%(ext)s");
    const args = [
      "--no-js-runtimes",
      "--no-playlist",
      "--no-warnings",
      "--no-update",
      "--cookies",
      cookiesFile,
      "--extractor-args",
      `youtube:player_skip=webpage,configs,initial_data;skip=hls,translated_subs;visitor_data=${session.visitorData}`,
      "-f",
      "140/ba[ext=m4a]/ba",
      "--fixup",
      "never",
      "--print-json",
      "-o",
      outTemplate,
      "--",
      url,
    ];
    return new Promise((resolve, reject) => {
      const isolated = process.platform !== "win32";
      const child = spawn(binary, args, {
        cwd: directory,
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: isolated,
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      let terminationError: Error | null = null;
      const timer = setTimeout(() => {
        terminationError = Object.assign(new Error(`yt-dlp timed out after ${timeoutMs}ms`), {
          code: "DOWNLOAD_TIMEOUT",
        });
        killProcessGroup(child);
      }, timeoutMs);
      const abort = () => {
        if (terminationError) return;
        const reason: unknown = signal?.reason;
        terminationError = reason instanceof Error ? reason : new Error("yt-dlp stopped");
        clearTimeout(timer);
        killProcessGroup(child);
      };
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      const finish = (result: { rawPath: string; info: YtdlpExtractedInfo } | Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (result instanceof Error) reject(result);
        else resolve(result);
      };
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < 4000) stderr += chunk.toString("utf8");
      });
      child.on("error", (error) => finish(error));
      child.on("close", (code) => {
        if (terminationError && code !== 0) {
          killProcessGroup(child);
          finish(terminationError);
          return;
        }
        if (code !== 0) {
          finish(new Error(stderr.trim().slice(-500) || `yt-dlp exited with code ${code}`));
          return;
        }
        const jsonLine = stdout
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .at(-1);
        if (!jsonLine) {
          finish(new Error("yt-dlp fast CLI returned no metadata"));
          return;
        }
        try {
          const info = v.parse(ytdlpInfoSchema, JSON.parse(jsonLine));
          const id = String(info.id || "").trim();
          const ext = String(info.ext || "m4a").trim();
          const rawPath = path.join(directory, `${id}.raw.${ext}`);
          finish({ rawPath, info });
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
  });
}

export type ExtractedDirectAudio = {
  url: string;
  filesize: number;
  httpHeaders: Record<string, string>;
  info: YtdlpExtractedInfo;
};

type CachedExtraction = {
  expiresAt: number;
  promise: Promise<ExtractedDirectAudio | null>;
};

const extractedAudioCache = new Map<string, CachedExtraction>();

export function clearPrefetchedYtdlpExtractions() {
  extractedAudioCache.clear();
}

function extractYoutubeVideoId(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname.endsWith("youtu.be")) {
      const slug = parsed.pathname.replace(/^\/+/, "").split("/")[0] ?? "";
      return slug || null;
    }
    return parsed.searchParams.get("v")?.trim() || null;
  } catch {
    return null;
  }
}

function isDownloadableHttpUrl(rawUrl: string) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function isUsableDirectAudio(
  url: string | null | undefined,
  protocol: string | null | undefined,
  filesize: number | null | undefined,
): url is string {
  return Boolean(
    url &&
    (protocol === "https" || protocol === "http") &&
    typeof filesize === "number" &&
    Number.isInteger(filesize) &&
    filesize > 0 &&
    filesize <= MAX_EXTERNAL_AUDIO_BYTES &&
    isDownloadableHttpUrl(url),
  );
}

function rangeChunkCount(filesize: number) {
  if (filesize >= RANGE_FOUR_CHUNKS_BYTES) return 4;
  if (filesize >= RANGE_TWO_CHUNKS_BYTES) return 2;
  return 1;
}

function buildRangeSignal(timeoutMs: number, signal?: AbortSignal) {
  const timeoutSignal = AbortSignal.timeout(Math.min(timeoutMs, RANGE_CHUNK_TIMEOUT_MS));
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

export async function fetchAudioRange(
  direct: ExtractedDirectAudio,
  start: number,
  chunk: Buffer,
  signal: AbortSignal,
  fetchRange: (url: string, init: RequestInit) => Promise<Response> = fetch,
) {
  const end = start + chunk.length - 1;
  const response = await fetchRange(direct.url, {
    headers: { ...direct.httpHeaders, Range: `bytes=${start}-${end}` },
    signal,
  });
  const matches =
    response.status === 206
      ? response.headers.get("content-range") === `bytes ${start}-${end}/${direct.filesize}`
      : response.status === 200 && chunk.length === direct.filesize;
  if (!matches || !response.body) {
    await response.body?.cancel();
    throw new Error(`HTTP Error ${response.status}: unexpected audio range response`);
  }
  let offset = 0;
  for await (const bytes of response.body) {
    if (offset + bytes.length > chunk.length) throw new Error("Oversized audio range response");
    chunk.set(bytes, offset);
    offset += bytes.length;
  }
  if (offset !== chunk.length) {
    throw new Error(`Short audio range response (${offset} of ${chunk.length} bytes)`);
  }
}

async function downloadRangesToFile(
  direct: ExtractedDirectAudio,
  directory: string,
  { signal, timeoutMs }: { signal?: AbortSignal; timeoutMs: number },
): Promise<{ rawPath: string; info: YtdlpExtractedInfo }> {
  const count = rangeChunkCount(direct.filesize);
  const partSize = Math.ceil(direct.filesize / count);
  const audio = Buffer.allocUnsafe(direct.filesize);
  const stop = new AbortController();
  const active = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  try {
    await Promise.all(
      Array.from({ length: count }, async (_, index) => {
        const start = index * partSize;
        const chunk = audio.subarray(start, start + partSize);
        const load = () =>
          fetchAudioRange(direct, start, chunk, buildRangeSignal(timeoutMs, active));
        try {
          await load();
        } catch (error) {
          const message = asAppError(error)?.message || String(error);
          if (active.aborted || isRateLimitMessage(message) || isSessionErrorMessage(message))
            throw error;
          await load();
        }
      }),
    );
  } finally {
    stop.abort();
  }
  const rawId = cleanText(direct.info.id).replace(/[^a-zA-Z0-9_-]/g, "") || "track";
  const ext = cleanText(direct.info.ext).replace(/[^a-zA-Z0-9]/g, "") || "m4a";
  const rawPath = path.join(directory, `${rawId}.raw.${ext}`);
  await fsPromises.writeFile(rawPath, audio, { signal });
  return { rawPath, info: direct.info };
}

type PythonDownloadOutcome =
  | { mode: "file"; rawPath: string; info: YtdlpExtractedInfo }
  | { mode: "external"; direct: ExtractedDirectAudio };

async function sendWorkerWithSession<Schema extends v.GenericSchema>(
  worker: PythonYtdlpWorker,
  session: PrimedYoutubeSession,
  payload: Record<string, unknown>,
  schema: Schema,
  options: { timeoutMs: number; signal?: AbortSignal },
) {
  const send = async (cookiesFile?: string) => {
    const reply = await worker.request(
      {
        ...payload,
        visitorData: session.visitorData,
        sessionVersion: session.expiresAt,
        ...(cookiesFile && { cookiesFile }),
      },
      schema,
      options,
    );
    if (!worker.dead && cookiesFile) worker.loadedSessionVersion = session.expiresAt;
    return reply;
  };
  if (worker.loadedSessionVersion === session.expiresAt) return await send();
  return await withTempCookiesFile(session.cookiesTxt, (cookiesFile) => send(cookiesFile));
}

async function runPythonWorkerExtract(
  binaryPath: string,
  url: string,
  session: PrimedYoutubeSession,
  timeoutMs: number,
): Promise<ExtractedDirectAudio | null> {
  const worker = await borrowWorker(binaryPath).catch(() => null);
  if (!worker) return null;
  let keep = false;
  try {
    const reply = await sendWorkerWithSession(
      worker,
      session,
      { action: "extract", url },
      workerExtractReplySchema,
      { timeoutMs },
    );
    keep = !worker.dead;
    if (!reply.ok) {
      if (isRateLimitMessage(reply.error)) pauseYoutube();
      if (isSessionErrorMessage(reply.error)) await invalidatePrimedYoutubeSession();
      return null;
    }
    if (!isUsableDirectAudio(reply.url, reply.protocol, reply.filesize)) return null;
    return {
      url: reply.url,
      filesize: reply.filesize ?? 0,
      httpHeaders: reply.httpHeaders ?? {},
      info: reply.info,
    };
  } catch {
    return null;
  } finally {
    if (keep) returnWorkerToPool(worker);
    else retireWorker(worker);
  }
}

function pruneExtractedCache() {
  const now = Date.now();
  for (const [key, entry] of extractedAudioCache) {
    if (entry.expiresAt <= now) extractedAudioCache.delete(key);
  }
  while (extractedAudioCache.size > MAX_EXTRACTED_CACHE) {
    const oldest = extractedAudioCache.keys().next().value;
    if (!oldest) break;
    extractedAudioCache.delete(oldest);
  }
}

export function forgetYtdlpExtraction(videoId: string) {
  extractedAudioCache.delete(videoId);
}

export function prefetchYtdlpExtract(
  binary: string,
  url: string,
  { allowInTest = false, timeoutMs = 15_000 } = {},
) {
  if (youtubeLimited() || !canUseFastDownload(url, allowInTest)) return null;
  const videoId = extractYoutubeVideoId(url);
  if (!videoId || inFlightDownloads.has(videoId)) return null;
  const { zipapp, resolved } = isPythonZipapp(binary);
  if (!zipapp || !resolved) return null;
  noteYtdlpActivity();
  pruneExtractedCache();
  const existing = extractedAudioCache.get(videoId);
  if (existing && existing.expiresAt > Date.now()) return existing.promise;
  const promise = getPrimedYoutubeSession()
    .then((session) => (session ? runPythonWorkerExtract(resolved, url, session, timeoutMs) : null))
    .then((result) => {
      if (!result && extractedAudioCache.get(videoId)?.promise === promise) {
        extractedAudioCache.delete(videoId);
      }
      return result;
    })
    .catch(() => {
      if (extractedAudioCache.get(videoId)?.promise === promise) {
        extractedAudioCache.delete(videoId);
      }
      return null;
    });
  extractedAudioCache.set(videoId, { expiresAt: Date.now() + EXTRACTED_CACHE_TTL_MS, promise });
  return promise;
}

async function consumePrefetchedExtraction(url: string): Promise<ExtractedDirectAudio | null> {
  const videoId = extractYoutubeVideoId(url);
  if (!videoId) return null;
  const entry = extractedAudioCache.get(videoId);
  if (!entry) return null;
  extractedAudioCache.delete(videoId);
  if (entry.expiresAt <= Date.now()) return null;
  return entry.promise;
}

async function runPythonWorkerDownload({
  binaryPath,
  url,
  directory,
  session,
  signal,
  timeoutMs,
  preferExternal,
}: {
  binaryPath: string;
  url: string;
  directory: string;
  session: PrimedYoutubeSession;
  signal?: AbortSignal;
  timeoutMs: number;
  preferExternal: boolean;
}): Promise<PythonDownloadOutcome> {
  const worker = await borrowWorker(binaryPath, { signal });
  let keep = false;
  try {
    const reply = await sendWorkerWithSession(
      worker,
      session,
      { url, dir: directory, preferExternal },
      workerReplySchema,
      { timeoutMs, signal },
    );
    keep = !worker.dead;
    if (!reply.ok) throw new Error(reply.error);
    if (
      reply.mode === "external" &&
      isUsableDirectAudio(reply.url, reply.protocol, reply.filesize)
    ) {
      return {
        mode: "external",
        direct: {
          url: reply.url,
          filesize: reply.filesize,
          httpHeaders: reply.httpHeaders ?? {},
          info: reply.info,
        },
      };
    }
    if (reply.mode === "external") throw new Error("yt-dlp returned an unusable external URL");
    return { mode: "file", rawPath: reply.rawPath, info: reply.info };
  } finally {
    if (keep) returnWorkerToPool(worker);
    else retireWorker(worker);
  }
}

async function tryRangeDownloadOrFallback(
  direct: ExtractedDirectAudio,
  params: {
    binaryPath: string;
    url: string;
    directory: string;
    session: PrimedYoutubeSession;
    signal?: AbortSignal;
    timeoutMs: number;
  },
) {
  try {
    return await downloadRangesToFile(direct, params.directory, {
      signal: params.signal,
      timeoutMs: params.timeoutMs,
    });
  } catch (error) {
    if (isFatalFastError(error, params.signal)) throw error;
    const message = asAppError(error)?.message || String(error);
    if (isSessionErrorMessage(message)) throw error;
    logger.debug("ytdlp", "Parallel range download fell back to yt-dlp worker", {
      url: params.url,
      reason: message,
    });
    const outcome = await runPythonWorkerDownload({ ...params, preferExternal: false });
    if (outcome.mode !== "file") throw new Error("yt-dlp worker did not save audio file");
    return { rawPath: outcome.rawPath, info: outcome.info };
  }
}

const inFlightDownloads = new Set<string>();

async function fetchViaPythonWorker(params: {
  binaryPath: string;
  url: string;
  directory: string;
  session: PrimedYoutubeSession;
  signal?: AbortSignal;
  timeoutMs: number;
}) {
  const videoId = extractYoutubeVideoId(params.url);
  if (videoId) inFlightDownloads.add(videoId);
  try {
    const prefetched = await consumePrefetchedExtraction(params.url);
    if (prefetched) {
      try {
        return await downloadRangesToFile(prefetched, params.directory, {
          signal: params.signal,
          timeoutMs: params.timeoutMs,
        });
      } catch (error) {
        if (isFatalFastError(error, params.signal)) throw error;
      }
    }
    const outcome = await runPythonWorkerDownload({ ...params, preferExternal: true });
    if (outcome.mode === "file") return { rawPath: outcome.rawPath, info: outcome.info };
    return tryRangeDownloadOrFallback(outcome.direct, params);
  } finally {
    if (videoId) inFlightDownloads.delete(videoId);
  }
}

const isRateLimitMessage = (message: string) =>
  /rate-limited by YouTube|HTTP Error 429/u.test(message);

const isSessionErrorMessage = (message: string) => /not a bot|HTTP Error 403/iu.test(message);

function canUseFastDownload(url: string, allowInTest: boolean) {
  if (!isYoutubeWatchUrl(url)) return false;
  return allowInTest || (process.env.NODE_ENV !== "test" && !process.env.EDEN_WORLD);
}

async function fetchRawFastAudio({
  binary,
  url,
  directory,
  session,
  signal,
  timeoutMs,
}: {
  binary: string;
  url: string;
  directory: string;
  session: PrimedYoutubeSession;
  signal?: AbortSignal;
  timeoutMs: number;
}) {
  noteYtdlpActivity();
  const { zipapp, resolved } = isPythonZipapp(binary);
  if (zipapp && resolved) {
    return fetchViaPythonWorker({
      binaryPath: resolved,
      url,
      directory,
      session,
      signal,
      timeoutMs,
    });
  }
  return runFastCliDownload({ binary, url, directory, session, signal, timeoutMs });
}

function buildOutputAudioPath(directory: string, rawPath: string, info: YtdlpExtractedInfo) {
  const ext = cleanText(info.ext) || path.extname(rawPath).slice(1) || "m4a";
  const rawId = cleanText(info.id) || path.basename(rawPath).split(".")[0] || "track";
  const id = rawId.replace(/[^a-zA-Z0-9_-]/g, "") || "track";
  return { ext, outPath: path.join(directory, `${id}.m4a`) };
}

async function clearDirectoryFiles(directory: string) {
  const leftovers = await fsPromises.readdir(directory).catch(() => []);
  for (const entry of leftovers) {
    await fsPromises.rm(path.join(directory, entry), { force: true }).catch(() => undefined);
  }
}

function isFatalFastError(error: unknown, signal?: AbortSignal) {
  const appError = asAppError(error);
  const message = appError?.message || String(error);
  return Boolean(
    signal?.aborted || appError?.code === "DOWNLOAD_TIMEOUT" || isRateLimitMessage(message),
  );
}

async function handleFastDownloadFallback(url: string, directory: string, error: unknown) {
  const message = asAppError(error)?.message || String(error);
  if (isSessionErrorMessage(message)) await invalidatePrimedYoutubeSession();
  logger.debug("ytdlp", "Fast yt-dlp path fell back to standard CLI", { url, reason: message });
  await clearDirectoryFiles(directory);
  return null;
}

async function runPythonWorkerSearch(
  binaryPath: string,
  query: string,
  limit: number,
  timeoutMs: number,
) {
  const worker = await borrowWorker(binaryPath).catch(() => null);
  if (!worker) return null;
  let keep = false;
  try {
    const reply = await worker.request(
      { action: "search", query, limit },
      workerSearchReplySchema,
      { timeoutMs },
    );
    keep = !worker.dead;
    if (!reply.ok) {
      if (isRateLimitMessage(reply.error)) throw new Error(reply.error);
      return null;
    }
    return reply.entries;
  } finally {
    if (keep) returnWorkerToPool(worker);
    else retireWorker(worker);
  }
}

export async function searchVideosFast({
  binary,
  query,
  limit,
  timeoutMs,
  allowInTest = false,
}: {
  binary: string;
  query: string;
  limit: number;
  timeoutMs: number;
  allowInTest?: boolean;
}): Promise<YtdlpFastSearchEntry[] | null> {
  if (!allowInTest && (process.env.NODE_ENV === "test" || process.env.EDEN_WORLD)) return null;
  const { zipapp, resolved } = isPythonZipapp(binary);
  if (!zipapp || !resolved) return null;
  try {
    return await runPythonWorkerSearch(resolved, query, limit, timeoutMs);
  } catch (error) {
    const message = asAppError(error)?.message || String(error);
    if (isRateLimitMessage(message)) throw error;
    return null;
  }
}

export async function downloadAudioFast({
  binary,
  url,
  directory,
  isSong,
  signal,
  timeoutMs,
  allowInTest = false,
}: {
  binary: string;
  url: string;
  directory: string;
  isSong: boolean;
  signal?: AbortSignal;
  timeoutMs: number;
  allowInTest?: boolean;
}): Promise<string | null> {
  if (!canUseFastDownload(url, allowInTest)) return null;
  const session = await getPrimedYoutubeSession();
  if (!session) return null;

  try {
    const { rawPath, info } = await fetchRawFastAudio({
      binary,
      url,
      directory,
      session,
      signal,
      timeoutMs,
    });
    const { ext, outPath } = buildOutputAudioPath(directory, rawPath, info);
    await remuxDownloadedAudio({
      rawPath,
      outPath,
      ext,
      tags: extractYoutubeSourceTags(info, isSong),
      signal,
    });
    const stat = await fsPromises.stat(outPath).catch(() => null);
    return stat?.isFile() && stat.size > 0 ? outPath : null;
  } catch (error) {
    if (isFatalFastError(error, signal)) throw error;
    return handleFastDownloadFallback(url, directory, error);
  }
}
