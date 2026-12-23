import * as v from "valibot";
import { spawn } from "child_process";
import { randomUUID } from "crypto";
import fs from "fs";
import fsPromises from "fs/promises";
import os from "os";
import path from "path";
import { dbOps } from "../db/helpers/index.ts";
import { asAppError } from "../../lib/errors.ts";
import type { StoredIntegrations } from "../db/helpers/settings.ts";
import {
  assertYoutubeReady,
  handleYoutubeRateLimit,
  youtubeLimited,
} from "./apiClients/youtubeLimit.ts";
import { resolveYtdlpStagingRoot } from "./downloadFolderConfig.ts";
import { youtubeWebVideoSearch } from "./apiClients/youtube.ts";
import {
  downloadAudioFast,
  type ExtractedDirectAudio,
  isPythonZipapp,
  prefetchYtdlpExtract,
  toYoutubeSourceMetadata,
  warmUpYtdlpFast,
  ytdlpInfoSchema,
} from "./ytdlpFast.ts";
import { updatedYtdlp } from "./ytdlpUpdate.ts";
import type { SourceAudioMetadata } from "./trackMatching/postDownloadValidator.ts";

const DEFAULT_BINARY = "yt-dlp";
const SEARCH_LIMIT = 5;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const AUDIO_FORMAT = "m4a";
const TEST_VIDEO_URL = "https://www.youtube.com/watch?v=jNQXAC9IVRw";

type YtdlpSettings = NonNullable<StoredIntegrations["ytdlp"]>;
type ProcessError = Error & { code?: string };
type YtdlpJsonEntry = {
  id?: unknown;
  url?: unknown;
  title?: unknown;
  channel?: unknown;
  uploader?: unknown;
  album?: unknown;
  duration?: unknown;
  webpage_url?: unknown;
  live_status?: unknown;
  _version?: unknown;
};

const YOUTUBE_VIDEO_ID = /^[A-Za-z0-9_-]{11}$/u;
const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
]);

export function looksLikeInputUrl(value: string) {
  const trimmed = value.trim();
  return (
    /^https?:\/\//iu.test(trimmed) ||
    /^(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\//iu.test(trimmed)
  );
}

function normalizeYoutubeUrlCandidate(raw: string) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//iu.test(trimmed)) return trimmed;
  if (/^(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\//iu.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return null;
}

function isSafeYoutubeOrigin(parsed: URL) {
  const validProtocol = parsed.protocol === "https:" || parsed.protocol === "http:";
  const hasExtras = Boolean(parsed.port || parsed.username || parsed.password);
  return validProtocol && !hasExtras && YOUTUBE_HOSTS.has(parsed.hostname.toLowerCase());
}

function extractYoutubeVideoId(parsed: URL) {
  const host = parsed.hostname.toLowerCase();
  if (host === "youtu.be") {
    const parts = parsed.pathname.split("/").filter(Boolean);
    return parts.length === 1 ? (parts[0] ?? "") : "";
  }
  if (parsed.pathname === "/watch") return parsed.searchParams.get("v") ?? "";
  if (parsed.pathname.startsWith("/shorts/")) {
    const parts = parsed.pathname.split("/").filter(Boolean);
    return parts.length === 2 ? (parts[1] ?? "") : "";
  }
  return "";
}

export function parseYoutubeVideoUrl(
  raw: string,
): { id: string; url: string; isMusic: boolean } | null {
  const candidate = normalizeYoutubeUrlCandidate(raw);
  if (!candidate) return null;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (!isSafeYoutubeOrigin(parsed)) return null;
  const id = extractYoutubeVideoId(parsed);
  if (!YOUTUBE_VIDEO_ID.test(id)) return null;
  const isMusic = parsed.hostname.toLowerCase() === "music.youtube.com";
  return {
    id,
    url: isMusic ? songUrl(id) : `https://www.youtube.com/watch?v=${id}`,
    isMusic,
  };
}

function getSettings(config: YtdlpSettings | null = null): YtdlpSettings {
  return config || dbOps.getSettings().integrations.ytdlp || {};
}

function getBinaryPath() {
  return updatedYtdlp() ?? DEFAULT_BINARY;
}

function isEnabledFor(config: YtdlpSettings | null = null) {
  return getSettings(config).enabled !== false;
}

function resolveBinaryExists(binary: string) {
  const names = process.platform === "win32" ? [binary, `${binary}.exe`] : [binary];
  const candidates = path.isAbsolute(binary)
    ? [binary]
    : String(process.env.PATH || "")
        .split(path.delimiter)
        .filter(Boolean)
        .flatMap((dir) => names.map((name) => path.join(dir, name)));
  return candidates.some((candidate) => {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

const JS_RUNTIME_ARGS = ["--no-js-runtimes", "--js-runtimes", `node:${process.execPath}`];

function isConfiguredFor(config: YtdlpSettings | null = null) {
  return isEnabledFor(config) && resolveBinaryExists(getBinaryPath());
}

type RunOptions = {
  timeoutMs?: number;
  cwd?: string;
  signal?: AbortSignal;
};

async function runYtdlp(
  args: string[],
  { config = null, ...options }: RunOptions & { config?: YtdlpSettings | null } = {},
) {
  assertYoutubeReady();
  const cookiesPath = String(getSettings(config).cookiesPath || "").trim();
  try {
    return await (cookiesPath
      ? spawnWithCookies(cookiesPath, args, options)
      : spawnYtdlp(args, options));
  } catch (error) {
    handleYoutubeRateLimit(error);
    const message = asAppError(error)?.message || "";
    if (!/not a bot/iu.test(message)) throw error;
    throw new Error(
      cookiesPath
        ? "YouTube asks yt-dlp to sign in. The cookies file has expired, so export it again."
        : "YouTube asks yt-dlp to sign in. Set a cookies file in Settings > Downloads > yt-dlp.",
    );
  }
}

// yt-dlp rewrites its cookies file on exit, which fails on a read-only mount
// and races between parallel runs, so each run gets its own copy.
async function spawnWithCookies(source: string, args: string[], options: RunOptions) {
  const cookies = await fsPromises.readFile(source).catch((error: Error) => {
    throw new Error(`Could not read the yt-dlp cookies file: ${error.message}`);
  });
  const copy = path.join(os.tmpdir(), `aurral-ytdlp-cookies-${randomUUID()}.txt`);
  try {
    await fsPromises.writeFile(copy, cookies, { mode: 0o600, flag: "wx" });
    return await spawnYtdlp(["--cookies", copy, ...args], options);
  } finally {
    await fsPromises.rm(copy, { force: true });
  }
}

function spawnYtdlp(args: string[], { timeoutMs = 120000, cwd, signal }: RunOptions = {}) {
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    const isolatedProcessGroup = process.platform !== "win32";
    const child = spawn(getBinaryPath(), [...JS_RUNTIME_ARGS, ...args], {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: isolatedProcessGroup,
    });
    const signalProcess = (signal: NodeJS.Signals) => {
      if (isolatedProcessGroup && child.pid) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {}
      }
      child.kill(signal);
    };
    let stdout = "";
    let stderr = "";
    let settled = false;
    let terminationError: ProcessError | null = null;
    const timer = setTimeout(() => {
      const error: ProcessError = new Error(`yt-dlp timed out after ${timeoutMs}ms`);
      error.code = "DOWNLOAD_TIMEOUT";
      terminationError = error;
      signalProcess("SIGKILL");
    }, timeoutMs);
    const abort = () => {
      if (terminationError) return;
      const reason: unknown = signal?.reason;
      terminationError = reason instanceof Error ? reason : new Error("yt-dlp stopped");
      clearTimeout(timer);
      signalProcess("SIGKILL");
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    function clearTimers() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
    function settleReject(error: Error) {
      if (settled) return;
      settled = true;
      clearTimers();
      reject(error);
    }
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      settleReject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimers();
      if (terminationError && code !== 0) {
        signalProcess("SIGKILL");
        reject(terminationError);
        return;
      }
      if (code !== 0) {
        const detail = String(stderr || stdout || "")
          .trim()
          .slice(-500);
        reject(new Error(detail || `yt-dlp exited with code ${code}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function readYtdlpVersion(stdout: string) {
  const [entry] = readJsonLines(stdout);
  const info = entry?._version;
  return info && typeof info === "object" && "version" in info ? String(info.version) : "ok";
}

async function testConnectionFor(
  config: YtdlpSettings | null = null,
  _options: { force?: boolean } = {},
) {
  if (!isEnabledFor(config)) {
    return { configured: false, ok: false, message: "yt-dlp is disabled" };
  }
  const binary = getBinaryPath();
  if (!resolveBinaryExists(binary)) {
    return {
      configured: false,
      ok: false,
      message: `yt-dlp binary not found (${binary}). Install yt-dlp and ffmpeg.`,
    };
  }
  try {
    const { stdout } = await runYtdlp(
      ["--skip-download", "--dump-json", "--no-warnings", "--", TEST_VIDEO_URL],
      { config, timeoutMs: 30000 },
    );
    const version = readYtdlpVersion(stdout);
    return { configured: true, ok: true, version, message: `yt-dlp ${version}` };
  } catch (error) {
    const failure = asAppError(error);
    return { configured: true, ok: false, message: failure?.message || String(error) };
  }
}

function readJsonLines(stdout: string): YtdlpJsonEntry[] {
  return String(stdout || "")
    .split("\n")
    .flatMap((line) => {
      try {
        const entry: unknown = line.trim() ? JSON.parse(line) : null;
        return entry && typeof entry === "object" ? [entry] : [];
      } catch {
        return [];
      }
    });
}

function readDurationSec(value: unknown) {
  return Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null;
}

export function songUrl(id: string) {
  return `https://music.youtube.com/watch?v=${encodeURIComponent(id)}`;
}

function isSongUrl(url: unknown) {
  return /^https:\/\/music\.youtube\.com\//u.test(String(url || ""));
}

function trimmedText(value: unknown) {
  return String(value || "").trim();
}

function mapSearchEntry(entry: YtdlpJsonEntry) {
  const id = trimmedText(entry.id || entry.url);
  if (!id) return null;
  const album = trimmedText(entry.album);
  return {
    id,
    title: trimmedText(entry.title),
    url: trimmedText(entry.webpage_url || entry.url) || `https://www.youtube.com/watch?v=${id}`,
    channel: trimmedText(entry.channel || entry.uploader),
    durationSec: readDurationSec(entry.duration),
    liveStatus: trimmedText(entry.live_status).toLowerCase(),
    ...(album && { album }),
  };
}

function mapSearchEntries(entries: YtdlpJsonEntry[]) {
  return entries.flatMap((entry) => {
    const mapped = mapSearchEntry(entry);
    return mapped ? [mapped] : [];
  });
}

async function lookupVideoFor(
  config: YtdlpSettings | null = null,
  videoUrl: string,
  { timeoutMs = 30000 }: { timeoutMs?: number } = {},
) {
  const parsed = parseYoutubeVideoUrl(videoUrl);
  if (!parsed) return null;
  assertYoutubeReady();
  const { stdout } = await runYtdlp(
    [
      "--no-playlist",
      "--dump-json",
      "--no-download",
      "--no-warnings",
      "--no-update",
      "--",
      parsed.url,
    ],
    { config, timeoutMs },
  );
  const [entry] = mapSearchEntries(readJsonLines(stdout));
  if (!entry) return null;
  return {
    ...entry,
    id: parsed.id,
    url: parsed.url,
    ...(parsed.isMusic && { song: true }),
  };
}

async function searchFastVideos(query: string, limit: number, timeoutMs: number) {
  if (process.env.NODE_ENV === "test" || process.env.EDEN_WORLD) return null;
  try {
    const webEntries = await youtubeWebVideoSearch.search(query, { limit, timeoutMs });
    return webEntries.length > 0 ? webEntries : null;
  } catch (error) {
    handleYoutubeRateLimit(error);
    return null;
  }
}

async function searchFor(
  config: YtdlpSettings | null = null,
  query: string,
  { limit = SEARCH_LIMIT, timeoutMs = 60000 }: { limit?: number; timeoutMs?: number } = {},
) {
  const trimmed = String(query || "").trim();
  if (!trimmed) return [];
  const capped = Math.min(Math.max(Number(limit) || SEARCH_LIMIT, 1), 10);
  assertYoutubeReady();
  const cookiesPath = String(getSettings(config).cookiesPath || "").trim();
  if (!cookiesPath) {
    const fast = await searchFastVideos(trimmed, capped, timeoutMs);
    if (fast) return fast;
  }
  const { stdout } = await runYtdlp(
    [
      "--flat-playlist",
      "--dump-json",
      "--no-download",
      "--no-warnings",
      "--no-update",
      `ytsearch${capped}:${trimmed}`,
    ],
    { config, timeoutMs },
  );
  return mapSearchEntries(readJsonLines(stdout));
}

async function findDownloadedAudio(dir: string) {
  const entries = await fsPromises.readdir(dir).catch(() => []);
  const audioExt = new Set([".m4a", ".mp3", ".opus", ".flac", ".ogg", ".webm", ".wav"]);
  for (const name of entries) {
    const full = path.join(dir, name);
    if (!audioExt.has(path.extname(name).toLowerCase())) continue;
    const stat = await fsPromises.stat(full).catch(() => null);
    if (stat?.isFile() && stat.size > 0) return full;
  }
  return null;
}

function readCliSourceMetadata(stdout: string, isSong: boolean): SourceAudioMetadata | undefined {
  const entry = readJsonLines(stdout).at(-1);
  if (!entry) return undefined;
  const parsed = v.safeParse(ytdlpInfoSchema, entry);
  return parsed.success ? toYoutubeSourceMetadata(parsed.output, isSong) : undefined;
}

export type DownloadedYtdlpAudio = {
  path: string;
  sourceMetadata?: SourceAudioMetadata;
};

async function downloadAudioFor(
  config: YtdlpSettings | null,
  videoUrl: string,
  { directory, signal }: { directory: string; signal?: AbortSignal },
): Promise<DownloadedYtdlpAudio> {
  const url = videoUrl.trim();
  if (!url) throw new Error("Missing yt-dlp download URL");
  assertYoutubeReady();
  const isSong = isSongUrl(url);
  const cookiesPath = String(getSettings(config).cookiesPath || "").trim();
  if (!cookiesPath) {
    try {
      const fast = await downloadAudioFast({
        binary: getBinaryPath(),
        url,
        directory,
        isSong,
        signal,
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
      });
      if (fast) return fast;
    } catch (error) {
      handleYoutubeRateLimit(error);
      throw error;
    }
  }
  const outTemplate = path.join(directory, "%(id)s.%(ext)s");
  // Format 140 (AAC m4a) is stream-copied and un-fragmented by yt-dlp's
  // FixupM4a without re-encoding or writing throwaway tags; --print-json gives
  // Aurral YouTube's extracted metadata directly for post-download validation.
  const args = [
    "--no-playlist",
    "--no-warnings",
    "--no-update",
    "-f",
    `140/ba[ext=${AUDIO_FORMAT}]/ba`,
    "-x",
    "--audio-format",
    AUDIO_FORMAT,
    "--audio-quality",
    "0",
    "--print-json",
    "-o",
    outTemplate,
    "--",
    url,
  ];
  const options = { config, timeoutMs: DOWNLOAD_TIMEOUT_MS, cwd: directory, signal };
  let stdout = "";
  try {
    ({ stdout } = await runYtdlp(args, options));
  } catch (error) {
    // YouTube often refuses one signed media URL with 403; a new run
    // extracts fresh URLs and usually succeeds.
    if (!/HTTP Error 403/u.test(asAppError(error)?.message || "")) throw error;
    ({ stdout } = await runYtdlp(args, options));
  }
  const filePath = await findDownloadedAudio(directory);
  if (!filePath) throw new Error("yt-dlp finished without an audio file");
  const sourceMetadata = readCliSourceMetadata(stdout, isSong);
  return sourceMetadata ? { path: filePath, sourceMetadata } : { path: filePath };
}

export class YtdlpClient {
  declare key: string;
  declare name: string;
  declare _config: YtdlpSettings | null;

  constructor(config: YtdlpSettings | null = null) {
    this.key = "ytdlp";
    this.name = "yt-dlp";
    this._config = config;
  }

  updateConfig(config: YtdlpSettings | null = null) {
    this._config = config;
  }

  isEnabled() {
    return isEnabledFor(this._config);
  }

  isConfigured() {
    return isConfiguredFor(this._config);
  }

  getStatus() {
    return {
      enabled: this.isEnabled(),
      configured: this.isConfigured(),
    };
  }

  testConnection(options?: Parameters<typeof testConnectionFor>[1]) {
    return testConnectionFor(this._config, options);
  }

  search(query: string, options?: Parameters<typeof searchFor>[2]) {
    return searchFor(this._config, query, options);
  }

  lookupVideo(videoUrl: string, options?: Parameters<typeof lookupVideoFor>[2]) {
    return lookupVideoFor(this._config, videoUrl, options);
  }

  stagingRoot() {
    return path.join(resolveYtdlpStagingRoot(getSettings(this._config).stagingPath), "ytdlp");
  }

  warmUp() {
    if (youtubeLimited() || !this.isConfigured()) return;
    if (String(getSettings(this._config).cookiesPath || "").trim()) return;
    warmUpYtdlpFast(getBinaryPath());
  }

  prefetchAudio(videoUrl: string) {
    if (youtubeLimited() || !this.isConfigured()) return null;
    if (String(getSettings(this._config).cookiesPath || "").trim()) return null;
    return prefetchYtdlpExtract(getBinaryPath(), videoUrl);
  }

  async previewAudio(
    videoUrl: string,
    { refresh = false } = {},
  ): Promise<ExtractedDirectAudio | null> {
    if (youtubeLimited() || !this.isConfigured()) return null;
    if (!getSettings(this._config).cookiesPath && isPythonZipapp(getBinaryPath()).zipapp) {
      return prefetchYtdlpExtract(getBinaryPath(), videoUrl, { refresh });
    }
    const { stdout } = await runYtdlp(
      [
        "--no-playlist",
        "--no-warnings",
        "--skip-download",
        "--dump-json",
        "-f",
        "140/ba[ext=m4a]/ba",
        "--",
        videoUrl,
      ],
      // Signed-in YouTube sessions can take several seconds to solve the JS challenge.
      { config: this._config, timeoutMs: 20_000 },
    );
    const info = v.parse(
      v.object({
        url: v.string(),
        id: v.string(),
        ext: v.string(),
        filesize: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100 * 1024 * 1024)),
        http_headers: v.optional(v.record(v.string(), v.string()), {}),
      }),
      JSON.parse(stdout),
    );
    return {
      url: info.url,
      httpHeaders: info.http_headers,
      filesize: info.filesize,
      info: { id: info.id, ext: info.ext },
    };
  }

  downloadAudio(videoUrl: string, options: Parameters<typeof downloadAudioFor>[2]) {
    return downloadAudioFor(this._config, videoUrl, options);
  }
}

export const ytdlpClient = new YtdlpClient();
