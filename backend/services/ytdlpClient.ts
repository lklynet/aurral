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
  searchVideosFast,
  warmUpYtdlpFast,
} from "./ytdlpFast.ts";
import { updatedYtdlp } from "./ytdlpUpdate.ts";

const DEFAULT_BINARY = "yt-dlp";
const SEARCH_LIMIT = 5;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const AUDIO_FORMAT = "m4a";
const TEST_VIDEO_URL = "https://www.youtube.com/watch?v=jNQXAC9IVRw";
const DROPPED_TAGS = ["description", "synopsis", "comment", "purl", "genre", "date"];

type YtdlpSettings = NonNullable<StoredIntegrations["ytdlp"]>;
type ProcessError = Error & { code?: string };
type YtdlpJsonEntry = {
  id?: unknown;
  url?: unknown;
  title?: unknown;
  channel?: unknown;
  uploader?: unknown;
  duration?: unknown;
  webpage_url?: unknown;
  live_status?: unknown;
  _version?: unknown;
};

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

function mapSearchEntries(entries: YtdlpJsonEntry[]) {
  return entries.flatMap((entry) => {
    const id = String(entry.id || entry.url || "").trim();
    if (!id) return [];
    return [
      {
        id,
        title: String(entry.title || "").trim(),
        url:
          String(entry.webpage_url || entry.url || "").trim() ||
          `https://www.youtube.com/watch?v=${id}`,
        channel: String(entry.channel || entry.uploader || "").trim(),
        durationSec: readDurationSec(entry.duration),
        liveStatus: String(entry.live_status || "")
          .trim()
          .toLowerCase(),
      },
    ];
  });
}

async function searchFastVideos(query: string, limit: number, timeoutMs: number) {
  if (process.env.NODE_ENV !== "test" && !process.env.EDEN_WORLD) {
    try {
      const webEntries = await youtubeWebVideoSearch.search(query, { limit, timeoutMs });
      if (webEntries.length > 0) return webEntries;
    } catch (error) {
      handleYoutubeRateLimit(error);
    }
  }
  try {
    const fastEntries = await searchVideosFast({
      binary: getBinaryPath(),
      query,
      limit,
      timeoutMs,
    });
    return fastEntries ? mapSearchEntries(fastEntries) : null;
  } catch (error) {
    handleYoutubeRateLimit(error);
    throw error;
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

async function downloadAudioFor(
  config: YtdlpSettings | null,
  videoUrl: string,
  { directory, signal }: { directory: string; signal?: AbortSignal },
) {
  const url = videoUrl.trim();
  if (!url) throw new Error("Missing yt-dlp download URL");
  assertYoutubeReady();
  const cookiesPath = String(getSettings(config).cookiesPath || "").trim();
  if (!cookiesPath) {
    try {
      const fastPath = await downloadAudioFast({
        binary: getBinaryPath(),
        url,
        directory,
        isSong: isSongUrl(url),
        signal,
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
      });
      if (fastPath) return fastPath;
    } catch (error) {
      handleYoutubeRateLimit(error);
      throw error;
    }
  }
  const outTemplate = path.join(directory, "%(id)s.%(ext)s");
  // A YouTube Music song carries its own track and artist tags, and a dash in
  // "Hey Jude - Remastered 2015" is not an "Artist - Title" separator. The AAC
  // stream is copied as it is, where Opus would be re-encoded. Aurral's tags
  // later replace only what it has a value for, so YouTube's description,
  // link, "Music" genre, and upload date are dropped here.
  const args = [
    "--no-playlist",
    "--no-warnings",
    "--no-update",
    "-f",
    `ba[ext=${AUDIO_FORMAT}]/ba`,
    "-x",
    "--embed-metadata",
    ...(isSongUrl(url)
      ? []
      : ["--parse-metadata", "title:^(?P<artist>.+?)\\s+[-–—]\\s+(?P<title>.+)$"]),
    ...DROPPED_TAGS.flatMap((tag) => ["--parse-metadata", `:(?P<meta_${tag}>)`]),
    "--audio-format",
    AUDIO_FORMAT,
    "--audio-quality",
    "0",
    "-o",
    outTemplate,
    "--",
    url,
  ];
  const options = { config, timeoutMs: DOWNLOAD_TIMEOUT_MS, cwd: directory, signal };
  try {
    await runYtdlp(args, options);
  } catch (error) {
    // YouTube often refuses one signed media URL with 403; a new run
    // extracts fresh URLs and usually succeeds.
    if (!/HTTP Error 403/u.test(asAppError(error)?.message || "")) throw error;
    await runYtdlp(args, options);
  }
  const filePath = await findDownloadedAudio(directory);
  if (!filePath) throw new Error("yt-dlp finished without an audio file");
  return filePath;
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
      { config: this._config, timeoutMs: 5000 },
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
