import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import * as v from "valibot";
import { asAppError } from "../../lib/errors.ts";
import { pauseYoutube, youtubeLimited } from "./apiClients/youtubeLimit.ts";
import { registerShutdownHandler } from "./jobs/worker.ts";
import { logger } from "./logger.ts";

const PLUGIN = fileURLToPath(new URL("../assets/yt-dlp", import.meta.url));
const MAX_PROCESSES = 3;
const START_TIMEOUT_MS = 20_000;
const EXTRACT_TIMEOUT_MS = 15_000;
// Signed-in YouTube sessions can take several seconds to solve the JS challenge.
const SIGNED_IN_EXTRACT_TIMEOUT_MS = 25_000;
const EXTRA_IDLE_MS = 5 * 60 * 1000;
const BUSY_WAIT_MS = 300;
const EXIT_GRACE_MS = 2000;
const UNSUPPORTED_MS = 10 * 60 * 1000;
const DEFAULT_LINK_MS = 10 * 60 * 1000;
const LINK_MARGIN_MS = 10 * 60 * 1000;
const MAX_LINKS = 256;
const MAX_AUDIO_BYTES = 100 * 1024 * 1024;

export const ytdlpInfoSchema = v.looseObject({
  id: v.optional(v.nullable(v.string())),
  ext: v.optional(v.nullable(v.string())),
  title: v.optional(v.nullable(v.string())),
  track: v.optional(v.nullable(v.string())),
  artist: v.optional(v.nullable(v.string())),
  artists: v.optional(v.nullable(v.array(v.string()))),
  album: v.optional(v.nullable(v.string())),
  uploader: v.optional(v.nullable(v.string())),
  channel: v.optional(v.nullable(v.string())),
  duration: v.optional(v.nullable(v.number())),
});

export const directAudioSchema = v.object({
  url: v.pipe(v.string(), v.url()),
  filesize: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(MAX_AUDIO_BYTES)),
  httpHeaders: v.pipe(
    v.nullish(v.record(v.string(), v.string())),
    v.transform((headers) => headers ?? {}),
  ),
  info: ytdlpInfoSchema,
});

export type YtdlpInfo = v.InferOutput<typeof ytdlpInfoSchema>;
export type DirectAudio = v.InferOutput<typeof directAudioSchema>;

const replySchema = v.variant("ok", [
  v.looseObject({ ok: v.literal(true), protocol: v.nullish(v.string()) }),
  v.object({ ok: v.literal(false), error: v.string() }),
]);

export type YtdlpSetup = { binary: string; cookiesPath: string };

export const isRateLimitMessage = (message: string) =>
  /rate-limited by YouTube|HTTP Error 429/u.test(message);
export const isSessionErrorMessage = (message: string) =>
  /not a bot|HTTP Error 403/iu.test(message);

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

export function killProcessGroup(child: {
  pid?: number;
  kill: (signal?: NodeJS.Signals) => boolean;
}) {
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

const modifiedAt = (file: string) => {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
};

// A new yt-dlp or a new cookies file needs a new process.
const setupKey = ({ binary, cookiesPath }: YtdlpSetup) => {
  const resolved = resolveExecutablePath(binary) ?? binary;
  return JSON.stringify([
    resolved,
    modifiedAt(resolved),
    cookiesPath,
    cookiesPath && modifiedAt(cookiesPath),
  ]);
};

function processArgs(cookies: string | null) {
  return [
    "--ignore-config",
    "--no-plugin-dirs",
    "--plugin-dirs",
    PLUGIN,
    "--quiet",
    "--no-warnings",
    "--abort-on-error",
    "--no-playlist",
    "--no-update",
    "--socket-timeout",
    "10",
    "--format",
    "140/ba[ext=m4a]/ba",
    "--no-js-runtimes",
    ...(cookies
      ? ["--js-runtimes", `node:${process.execPath}`, "--cookies", cookies, "aurral:cookies"]
      : [
          "--extractor-args",
          "youtube:player_skip=webpage,configs,initial_data;skip=hls,translated_subs",
          "aurral:anonymous",
        ]),
  ];
}

class YtdlpProcess {
  readonly key: string;
  readonly ready: Promise<void>;
  busy = true;
  dead = false;
  stopping = false;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  private child: ChildProcessWithoutNullStreams | null = null;
  private stderrTail = "";
  private pending: { resolve: (line: string) => void; reject: (error: Error) => void } | null =
    null;

  constructor(setup: YtdlpSetup, key: string) {
    this.key = key;
    this.ready = this.start(setup);
  }

  private async start({ binary, cookiesPath }: YtdlpSetup) {
    const cookies = cookiesPath
      ? path.join(os.tmpdir(), `aurral-ytdlp-cookies-${randomUUID()}.txt`)
      : null;
    try {
      if (cookies) {
        const contents = await fsPromises.readFile(cookiesPath);
        await fsPromises.writeFile(cookies, contents, { mode: 0o600, flag: "wx" });
      }
      if (this.dead) throw new Error("yt-dlp stopped");
      const child = spawn(resolveExecutablePath(binary) ?? binary, processArgs(cookies), {
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
      this.child = child;
      child.stderr.on("data", (chunk: Buffer) => {
        this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-1000);
      });
      createInterface({ input: child.stdout }).on("line", (line) => {
        const waiting = this.pending;
        this.pending = null;
        waiting?.resolve(line);
      });
      child.stdin.on("error", (error) => this.fail(error));
      child.on("error", (error) => this.fail(error));
      child.on("close", (code) =>
        this.fail(new Error(this.stderrTail.trim() || `yt-dlp exited with code ${code}`)),
      );
      const hello: unknown = JSON.parse(await this.nextLine(START_TIMEOUT_MS));
      if (!v.is(v.object({ ready: v.literal(true) }), hello)) {
        throw new Error("yt-dlp did not load Aurral's plugin");
      }
    } catch (error) {
      if (!this.stopping) this.kill();
      throw error;
    } finally {
      if (cookies) await fsPromises.rm(cookies, { force: true }).catch(() => undefined);
    }
  }

  private fail(error: Error) {
    this.dead = true;
    processes.delete(this);
    clearTimeout(this.idleTimer);
    const waiting = this.pending;
    this.pending = null;
    waiting?.reject(error);
  }

  private nextLine(timeoutMs: number) {
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.kill();
        reject(new Error(`yt-dlp timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      const settle =
        <Value>(done: (value: Value) => void) =>
        (value: Value) => {
          clearTimeout(timer);
          done(value);
        };
      this.pending = { resolve: settle(resolve), reject: settle(reject) };
    });
  }

  async request(payload: { url: string; refresh: boolean }, timeoutMs: number) {
    await this.ready;
    const child = this.child;
    if (this.dead || !child || youtubeLimited()) throw new Error("yt-dlp stopped");
    const reply = this.nextLine(timeoutMs);
    child.stdin.write(`${JSON.stringify(payload)}\n`);
    return JSON.parse(await reply) as unknown;
  }

  kill() {
    this.fail(new Error("yt-dlp stopped"));
    if (this.child) killProcessGroup(this.child);
  }

  // Desktop's Linux build unpacks itself into a temporary folder and removes it only when it
  // exits by itself, which it does once stdin closes.
  stop() {
    this.stopping = true;
    this.fail(new Error("yt-dlp stopped"));
    const child = this.child;
    if (!child) return;
    child.stdin.end();
    const timer = setTimeout(() => killProcessGroup(child), EXIT_GRACE_MS);
    timer.unref();
    child.once("close", () => clearTimeout(timer));
  }
}

const processes = new Set<YtdlpProcess>();
const unsupported = new Map<string, number>();
const waiters: (() => void)[] = [];
// Songs still waiting give up once yt-dlp stops or gets a new setup.
let generation = 0;
let currentKey = "";

// Tests and Eden bring a stand-in yt-dlp that has no Python to load the plugin.
const isAllowed = (allowInTest: boolean) =>
  allowInTest || (process.env.NODE_ENV !== "test" && !process.env.EDEN_WORLD);

function isSupported(key: string) {
  const until = unsupported.get(key);
  if (until && until <= Date.now()) unsupported.delete(key);
  return !unsupported.has(key);
}

export function canKeepYtdlpRunning(setup: YtdlpSetup, { allowInTest = false } = {}) {
  return isAllowed(allowInTest) && isSupported(setupKey(setup));
}

function release(entry: YtdlpProcess) {
  entry.busy = false;
  if (entry.dead) processes.delete(entry);
  else if (entry.key !== currentKey) entry.stop();
  waiters.shift()?.();
  if (!entry.dead && processes.size > 1) {
    entry.idleTimer = setTimeout(() => {
      if (!entry.busy && processes.size > 1) entry.stop();
    }, EXTRA_IDLE_MS);
    entry.idleTimer.unref();
  }
}

function launch(setup: YtdlpSetup, key: string) {
  if (key !== currentKey) generation++;
  currentKey = key;
  for (const entry of processes) if (entry.key !== key && !entry.busy) entry.stop();
  const entry = new YtdlpProcess(setup, key);
  processes.add(entry);
  entry.ready.catch((error) => {
    if (entry.stopping) return;
    unsupported.set(key, Date.now() + UNSUPPORTED_MS);
    logger.info("ytdlp", "Could not keep yt-dlp running, so each song starts its own", {
      error: asAppError(error)?.message || String(error),
    });
  });
  return entry;
}

function waitForRelease(timeoutMs: number) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      const index = waiters.indexOf(done);
      if (index >= 0) waiters.splice(index, 1);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    waiters.push(done);
  });
}

// The running process is usually free again before a second one could start.
async function borrow(setup: YtdlpSetup, key: string) {
  const startedAt = generation;
  for (let waited = false; ; waited = true) {
    if (generation !== startedAt || youtubeLimited()) throw new Error("yt-dlp stopped");
    const live = [...processes].filter((entry) => entry.key === key && !entry.dead);
    const free = live.find((entry) => !entry.busy);
    if (free) {
      clearTimeout(free.idleTimer);
      free.busy = true;
      return free;
    }
    if (!live.length || (waited && live.length < MAX_PROCESSES)) return launch(setup, key);
    await waitForRelease(live.length < MAX_PROCESSES ? BUSY_WAIT_MS : EXTRACT_TIMEOUT_MS);
  }
}

// Loads yt-dlp without contacting YouTube.
export function keepYtdlpRunning(setup: YtdlpSetup, { allowInTest = false } = {}) {
  const key = setupKey(setup);
  if (!isAllowed(allowInTest) || !isSupported(key)) return;
  if ([...processes].some((entry) => entry.key === key && !entry.dead)) return;
  const entry = launch(setup, key);
  void entry.ready.then(
    () => release(entry),
    () => release(entry),
  );
}

export const clearAudioLinks = () => links.clear();

export function stopYtdlpProcesses() {
  generation++;
  links.clear();
  unsupported.clear();
  for (const entry of processes) entry.stop();
  for (const waiter of waiters.splice(0)) waiter();
}

registerShutdownHandler(stopYtdlpProcesses);

const links = new Map<string, { expiresAt: number; audio: Promise<DirectAudio | null> }>();

// googlevideo.com links carry their own expiry, about six hours out.
export function linkExpiresAt(url: string, now = Date.now()) {
  const expires = Number(URL.parse(url)?.searchParams.get("expire")) * 1000;
  return expires > now ? Math.max(now, expires - LINK_MARGIN_MS) : now + DEFAULT_LINK_MS;
}

async function extract(
  setup: YtdlpSetup,
  key: string,
  payload: { url: string; refresh: boolean },
): Promise<DirectAudio | null> {
  const entry = await borrow(setup, key);
  try {
    const reply = v.parse(
      replySchema,
      await entry.request(
        payload,
        setup.cookiesPath ? SIGNED_IN_EXTRACT_TIMEOUT_MS : EXTRACT_TIMEOUT_MS,
      ),
    );
    if (!reply.ok) throw new Error(reply.error);
    if (reply.protocol !== "https" && reply.protocol !== "http") return null;
    const audio = v.safeParse(directAudioSchema, reply);
    return audio.success ? audio.output : null;
  } catch (error) {
    // The next song waits for this process, so it has to learn about the limit first.
    if (isRateLimitMessage(asAppError(error)?.message || "")) pauseYoutube();
    throw error;
  } finally {
    release(entry);
  }
}

function findLink(id: string) {
  const now = Date.now();
  for (const [key, link] of links) if (link.expiresAt <= now) links.delete(key);
  return links.get(id);
}

function reportFailure(url: string, error: unknown) {
  const reason = asAppError(error)?.message || String(error);
  if (isRateLimitMessage(reason)) throw error;
  logger.debug("ytdlp", "Could not get a song's audio link", { url, reason });
  return null;
}

async function loadLink(id: string, url: string, load: () => Promise<DirectAudio | null>) {
  const link = {
    expiresAt: Date.now() + DEFAULT_LINK_MS,
    audio: load().catch((error) => reportFailure(url, error)),
  };
  links.set(id, link);
  if (links.size > MAX_LINKS) links.delete(links.keys().next().value ?? id);
  let audio: DirectAudio | null = null;
  try {
    audio = await link.audio;
    if (audio) link.expiresAt = linkExpiresAt(audio.url);
    return audio;
  } finally {
    if (!audio && links.get(id) === link) links.delete(id);
  }
}

export async function extractAudio(
  setup: YtdlpSetup,
  url: string,
  { refresh = false, allowInTest = false } = {},
): Promise<DirectAudio | null> {
  if (youtubeLimited() || !canKeepYtdlpRunning(setup, { allowInTest })) return null;
  const key = setupKey(setup);
  const id = JSON.stringify([key, URL.parse(url)?.searchParams.get("v") ?? url]);
  const cached = refresh ? null : findLink(id);
  return cached ? cached.audio : loadLink(id, url, () => extract(setup, key, { url, refresh }));
}
