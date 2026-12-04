import { spawn } from "child_process";
import { randomUUID } from "crypto";
import fs from "fs";
import fsPromises from "fs/promises";
import os from "os";
import path from "path";
import { dbOps } from "../db/helpers/index.ts";
import { asAppError } from "../../lib/errors.ts";
import type { StoredIntegrations } from "../db/helpers/settings.ts";
import { SourceBusyError } from "./download/downloadSource.ts";
import { resolveYtdlpStagingRoot } from "./downloadFolderConfig.ts";
import { updatedYtdlp } from "./ytdlpUpdate.ts";

const DEFAULT_BINARY = "yt-dlp";
const SEARCH_LIMIT = 5;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const YOUTUBE_BREAK_MS = 15 * 60 * 1000;
const YOUTUBE_LIMIT_MESSAGE = "YouTube is limiting downloads right now";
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

export const ytdlpSettings = Object.freeze({
  key: "ytdlp",
  label: "yt-dlp",
  subtitle: "YouTube / web",
  enabledDefault: true,
  healthKey: "ytdlpConfigured",
  testRequiresEnabled: false,
  fields: Object.freeze([
    Object.freeze({ key: "enabled", label: "Enable yt-dlp", type: "toggle" }),
    Object.freeze({
      key: "priority",
      label: "Source priority",
      type: "number",
      min: 1,
      max: 1000,
      advanced: true,
    }),
    Object.freeze({
      key: "stagingPath",
      label: "Staging path",
      type: "path",
      section: "Downloads",
      hint: "Temporary downloads stay here until imported.",
    }),
    Object.freeze({
      key: "cookiesPath",
      label: "Cookies file",
      type: "text",
      section: "Downloads",
      placeholder: "/config/cookies.txt",
      hint: "A cookies.txt for YouTube when it asks to confirm you are not a bot.",
    }),
  ]),
  defaults: Object.freeze({ enabled: true, priority: 50, stagingPath: "", cookiesPath: "" }),
  validation: Object.freeze({ required: [], url: [] }),
  testConnection: true,
});

function getSettings(config: YtdlpSettings | null = null): YtdlpSettings {
  return config || dbOps.getSettings()?.integrations?.ytdlp || {};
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

let limitedUntil = 0;

export function assertYoutubeReady() {
  if (Date.now() < limitedUntil) throw new SourceBusyError(YOUTUBE_LIMIT_MESSAGE, limitedUntil);
}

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
    const message = asAppError(error)?.message || "";
    if (/rate-limited by YouTube|HTTP Error 429/u.test(message)) {
      limitedUntil = Date.now() + YOUTUBE_BREAK_MS;
      throw new SourceBusyError(YOUTUBE_LIMIT_MESSAGE, limitedUntil);
    }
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
      terminationError =
        signal!.reason instanceof Error ? signal!.reason : new Error("yt-dlp stopped");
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

async function testConnectionFor(
  config: YtdlpSettings | null = null,
  { force: _force = false }: { force?: boolean } = {},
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
    const [entry] = readJsonLines(stdout);
    const info = entry?._version;
    const version =
      info && typeof info === "object" && "version" in info ? String(info.version) : "ok";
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

async function searchFor(
  config: YtdlpSettings | null = null,
  query: string,
  { limit = SEARCH_LIMIT, timeoutMs = 60000 }: { limit?: number; timeoutMs?: number } = {},
) {
  const trimmed = String(query || "").trim();
  if (!trimmed) return [];
  const capped = Math.min(Math.max(Number(limit) || SEARCH_LIMIT, 1), 10);
  const { stdout } = await runYtdlp(
    [
      "--flat-playlist",
      "--dump-json",
      "--no-download",
      "--no-warnings",
      `ytsearch${capped}:${trimmed}`,
    ],
    { config, timeoutMs },
  );
  return readJsonLines(stdout).flatMap(readVideo);
}

function readVideo(entry: YtdlpJsonEntry) {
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
}

async function lookupFor(config: YtdlpSettings | null, videoUrl: string) {
  const { stdout } = await runYtdlp(
    ["--dump-json", "--no-download", "--no-playlist", "--no-warnings", "--", videoUrl],
    { config, timeoutMs: 60000 },
  );
  return readJsonLines(stdout).flatMap(readVideo);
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
  const outTemplate = path.join(directory, "%(id)s.%(ext)s");
  // A YouTube Music song carries its own track and artist tags, and a dash in
  // "Hey Jude - Remastered 2015" is not an "Artist - Title" separator. The AAC
  // stream is copied as it is, where Opus would be re-encoded. Aurral's tags
  // later replace only what it has a value for, so YouTube's description,
  // link, "Music" genre, and upload date are dropped here.
  const args = [
    "--no-playlist",
    "--no-warnings",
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

  lookup(videoUrl: string) {
    return lookupFor(this._config, videoUrl);
  }

  stagingRoot() {
    return path.join(resolveYtdlpStagingRoot(getSettings(this._config).stagingPath), "ytdlp");
  }

  downloadAudio(videoUrl: string, options: Parameters<typeof downloadAudioFor>[2]) {
    return downloadAudioFor(this._config, videoUrl, options);
  }
}

export const ytdlpClient = new YtdlpClient();
