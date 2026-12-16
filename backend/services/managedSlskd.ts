import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import * as v from "valibot";
import { asAppError } from "../../lib/errors.ts";
import { resolveAurralDataDir } from "../config/data-dir.ts";
import { db } from "../config/db-sqlite.ts";
import { dbOps } from "../db/helpers/index.ts";
import type { LibraryMediaFilesRow } from "../db/rows.ts";
import { downloadClientRegistry } from "./download/downloadClientSettings.ts";
import { mapWithConcurrency } from "./discovery/helpers.ts";
import { resolveDownloadRoot } from "./downloadPaths.ts";
import { AUDIO_EXTENSIONS, isLibraryScanExcludedDirectory } from "./libraryFileScanner.ts";
import { isPathWithin, readOnlyFolderPaths } from "./libraryFolders.ts";
import { logger } from "./logger.ts";
import { extractZipEntry, readZipEntries } from "./zip.ts";

export const MANAGED_SLSKD_VERSION = "0.26.2";

type PlatformAsset = {
  suffix: string;
  asset: string;
  sha256: string;
  executable: string;
};

const RELEASES_BASE = `https://github.com/slskd/slskd/releases/download/${MANAGED_SLSKD_VERSION}`;
const LATEST_RELEASE_API_URL = "https://api.github.com/repos/slskd/slskd/releases/latest";
const SLSKD_VERSION_PATTERN = /^\d+(?:\.\d+)+$/u;
const SHA256_DIGEST_PATTERN = /^sha256:([a-f0-9]{64})$/i;
const SLSKD_LATEST_RELEASE_SETTING = "slskd:latest-release";
const UPDATE_CHECK_TIMEOUT_MS = 15_000;

const PLATFORM_ASSETS: Record<string, PlatformAsset> = {
  "darwin-arm64": {
    suffix: "osx-arm64",
    asset: `slskd-${MANAGED_SLSKD_VERSION}-osx-arm64.zip`,
    sha256: "18d3ebf7760cd93296b61f640c87b383b41a142cd445a04a633d3b596313ef85",
    executable: "slskd",
  },
  "darwin-x64": {
    suffix: "osx-x64",
    asset: `slskd-${MANAGED_SLSKD_VERSION}-osx-x64.zip`,
    sha256: "1df5c0cbe3b44dd6fae78f2461b5dd3353930a3c5b4128a8309d63b6bd435d95",
    executable: "slskd",
  },
  "linux-x64": {
    suffix: "linux-x64",
    asset: `slskd-${MANAGED_SLSKD_VERSION}-linux-x64.zip`,
    sha256: "53102e91e0123f62d17627d5e02a24d9dcd08a165e75182c0f1d76d087510f37",
    executable: "slskd",
  },
  "linux-arm64": {
    suffix: "linux-arm64",
    asset: `slskd-${MANAGED_SLSKD_VERSION}-linux-arm64.zip`,
    sha256: "b8acb302df08f7751f2068c779380dec136882adb5af82a081cd0ead8f028a51",
    executable: "slskd",
  },
  "win32-x64": {
    suffix: "win-x64",
    asset: `slskd-${MANAGED_SLSKD_VERSION}-win-x64.zip`,
    sha256: "ffe186ecbedce15bf19b6a690c6213c669f34acc793ef53aa92390a5cd9c48f0",
    executable: "slskd.exe",
  },
  "win32-arm64": {
    suffix: "win-arm64",
    asset: `slskd-${MANAGED_SLSKD_VERSION}-win-arm64.zip`,
    sha256: "9ec6903048fa6484cbda1a428302b326be163a0d901eed17988507e53a39e9cc",
    executable: "slskd.exe",
  },
};

const slskdLatestReleaseSchema = v.object({
  version: v.string(),
  url: v.string(),
});

const githubReleaseSchema = v.looseObject({
  tag_name: v.string(),
  html_url: v.optional(v.string()),
  assets: v.optional(
    v.array(
      v.looseObject({
        name: v.string(),
        browser_download_url: v.string(),
        digest: v.optional(v.nullable(v.string())),
      }),
    ),
  ),
});

const compareSlskdVersions = (left: string, right: string) =>
  left.localeCompare(right, "en", { numeric: true });

const PREFERRED_PORT = 5030;
const UPLOAD_SLOTS = 3;
const UPLOAD_SPEED_LIMIT_KIB = 1024;
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const STARTUP_TIMEOUT_MS = 25_000;
const STARTUP_POLL_MS = 250;
const LOGIN_SETTLE_MS = 4_000;
const STOP_TIMEOUT_MS = 5_000;
const LIVE_QUERY_TIMEOUT_MS = 3_000;
const RESTART_DELAYS_MS = [5_000, 15_000, 60_000] as const;
const MAX_FAST_CRASHES = 3;
const FAST_CRASH_WINDOW_MS = 15_000;
const OUTPUT_TAIL_CHARS = 2_000;
const EMPTY_LIBRARY_RESCAN_DELAY_MS = 10_000;
const NORMAL_RESCAN_COOLDOWN_MS = 5 * 60 * 1000;
const RESCAN_RETRY_MS = 15_000;
const VOLUME_SHARE_DIR_NAME = ".aurral-slskd-shared";
const VOLUME_SHARE_FILES_SUBDIR = "files";
const MIRROR_OWNER_FILE = "owner.json";
const MIRROR_OWNER_PAYLOAD = JSON.stringify({ owner: "aurral-managed-slskd", version: 1 });
const MIRROR_LINK_CONCURRENCY = 16;

const listAvailableLibraryAudioPathsStmt = db.prepare<[], Pick<LibraryMediaFilesRow, "path">>(
  "SELECT DISTINCT path FROM library_media_files WHERE available = 1",
);

export type ManagedSlskdRuntimeState =
  | "not_installed"
  | "installing"
  | "starting"
  | "running"
  | "stopped"
  | "error";

export type ManagedSlskdStatus = {
  supported: boolean;
  mode: "managed" | "external";
  installed: boolean;
  enabled: boolean;
  status: ManagedSlskdRuntimeState;
  version: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  updateUrl: string | null;
  username: string;
  promptDismissed: boolean;
  connected: boolean;
  loggedIn: boolean;
  serverState: string | null;
  sharedFiles: number | null;
  sharedFolders: number | null;
  skippedFiles: number;
  scanningShares: boolean;
  error: string | null;
};

export class ManagedSlskdError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const applicationResponseSchema = v.looseObject({
  version: v.optional(v.looseObject({ current: v.optional(v.string()) })),
  server: v.optional(
    v.looseObject({
      state: v.optional(v.string()),
      isConnected: v.optional(v.boolean()),
      isLoggedIn: v.optional(v.boolean()),
    }),
  ),
  shares: v.optional(
    v.looseObject({
      files: v.optional(v.number()),
      directories: v.optional(v.number()),
      scanning: v.optional(v.boolean()),
      scanPending: v.optional(v.boolean()),
      ready: v.optional(v.boolean()),
      faulted: v.optional(v.boolean()),
      cancelled: v.optional(v.boolean()),
    }),
  ),
});

interface RunningProcess {
  child: ChildProcess;
  port: number;
  apiKey: string;
  username: string;
  password: string;
  sharedDirs: string[];
  mirrorDirs: string[];
  startedAt: number;
  tail: string;
  activeScanGeneration: number | null;
  activeScanFingerprint: string | null;
  idleNotReadyPolls: number;
}

let running: RunningProcess | null = null;
let runtimeState: ManagedSlskdRuntimeState = "stopped";
let runtimeError: string | null = null;
let restartTimer: ReturnType<typeof setTimeout> | null = null;
let restartAttempts = 0;
let stopping = false;
let shutdownController = new AbortController();
let transition: Promise<void> = Promise.resolve();
let rescanTimer: ReturnType<typeof setTimeout> | null = null;
let rescanGeneration = 0;
let ackedRescanGeneration = 0;
let lastRescanAt = 0;
let lastKnownSharedFiles: number | null = null;
let lastSkippedShareFiles = 0;

export function managedSlskdAsset(
  platform: string = process.platform,
  arch: string = process.arch,
): PlatformAsset | null {
  return PLATFORM_ASSETS[`${platform}-${arch}`] ?? null;
}

export function isManagedSlskdSupported() {
  if (process.env.AURRAL_DESKTOP !== "1") return false;
  if (process.env.AURRAL_MANAGED_SLSKD_BIN) return true;
  return managedSlskdAsset() !== null;
}

const slskdRootDir = () => path.join(resolveAurralDataDir(), "slskd");
const slskdBinRootDir = () => path.join(slskdRootDir(), "bin");
const slskdBinDir = (version: string = MANAGED_SLSKD_VERSION) =>
  path.join(slskdBinRootDir(), version);
const slskdAppDir = () => path.join(slskdRootDir(), "app");
const slskdDownloadsDir = () => path.join(slskdRootDir(), "downloads");
const slskdIncompleteDir = () => path.join(slskdRootDir(), "incomplete");
const slskdFingerprintPath = () => path.join(slskdRootDir(), "share-fingerprint");
const slskdVolumeMirrorRecordPath = () => path.join(slskdRootDir(), "volume-mirror-path");
export const managedSlskdShareDir = () => path.join(slskdRootDir(), "shared");

function managedSlskdExecutableName() {
  const asset = managedSlskdAsset();
  return asset?.executable ?? (process.platform === "win32" ? "slskd.exe" : "slskd");
}

function isExecutableFile(file: string) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return false;
    if (process.platform !== "win32") fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const PENDING_VERSION_MARKER = ".pending";

export function installedManagedSlskdVersion(): string | null {
  if (String(process.env.AURRAL_MANAGED_SLSKD_BIN || "").trim()) return null;
  const exe = managedSlskdExecutableName();
  try {
    const versions = fs
      .readdirSync(slskdBinRootDir())
      .filter((name) => SLSKD_VERSION_PATTERN.test(name))
      .sort((left, right) => compareSlskdVersions(right, left));
    return (
      versions.find(
        (version) =>
          !fs.existsSync(path.join(slskdBinDir(version), PENDING_VERSION_MARKER)) &&
          isExecutableFile(path.join(slskdBinDir(version), exe)),
      ) ?? null
    );
  } catch {
    return null;
  }
}

export function managedSlskdBinaryPath(version?: string) {
  const override = String(process.env.AURRAL_MANAGED_SLSKD_BIN || "").trim();
  if (override) return override;
  const targetVersion = version ?? installedManagedSlskdVersion() ?? MANAGED_SLSKD_VERSION;
  return path.join(slskdBinDir(targetVersion), managedSlskdExecutableName());
}

export function isManagedSlskdInstalled() {
  const override = String(process.env.AURRAL_MANAGED_SLSKD_BIN || "").trim();
  if (override) return isExecutableFile(override);
  return installedManagedSlskdVersion() !== null;
}

export function validateManagedCredentials(rawUsername: unknown, rawPassword: unknown) {
  const username = String(rawUsername ?? "").trim();
  const password = String(rawPassword ?? "");
  if (!username) {
    throw new ManagedSlskdError(400, "Enter a Soulseek username.");
  }
  if (username.length > 100 || /[\s\p{Cc}]/u.test(username)) {
    throw new ManagedSlskdError(
      400,
      "Soulseek usernames cannot contain spaces or control characters.",
    );
  }
  if (/^aurral/i.test(username)) {
    throw new ManagedSlskdError(
      400,
      'Choose your own Soulseek username. Usernames starting with "aurral" are not allowed.',
    );
  }
  if (!password) {
    throw new ManagedSlskdError(400, "Enter a Soulseek password.");
  }
  return { username, password };
}

function assertNotAborted(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw new ManagedSlskdError(503, "Aurral is shutting down.");
  }
}

export async function resolveManagedShareDirs(signal?: AbortSignal) {
  assertNotAborted(signal);
  const downloadRoot = path.resolve(resolveDownloadRoot());
  await fsPromises.mkdir(downloadRoot, { recursive: true });
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const candidate of [downloadRoot, ...readOnlyFolderPaths()]) {
    assertNotAborted(signal);
    const resolved = path.resolve(candidate);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    try {
      const stat = await fsPromises.stat(resolved);
      if (stat.isDirectory()) {
        seen.add(key);
        dirs.push(resolved);
      }
    } catch {
      continue;
    }
  }
  return dirs;
}

const tryBindPort = (port: number) =>
  new Promise<number | null>((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", () => resolve(null));
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      const bound = typeof address === "object" && address ? address.port : null;
      server.close(() => resolve(bound));
    });
  });

async function chooseLocalPort(preferred?: number) {
  for (const candidate of [preferred, PREFERRED_PORT, 0]) {
    if (candidate === undefined || !Number.isInteger(candidate) || candidate < 0) continue;
    const bound = await tryBindPort(candidate);
    if (bound) return bound;
  }
  throw new ManagedSlskdError(500, "Could not find a free local port for slskd.");
}

function formatSpawnError(error: NodeJS.ErrnoException, tail: string) {
  if (
    process.platform === "win32" &&
    (error.code === "EACCES" || error.code === "EPERM" || error.code === "ENOENT")
  ) {
    return "Windows blocked slskd from starting. Check Windows Security protection history to allow slskd.exe, then try again.";
  }
  const detail = tail.trim().split(/\r?\n/).filter(Boolean).at(-1);
  return detail || error.message || "slskd failed to start.";
}

function serialize<T>(work: () => Promise<T>): Promise<T> {
  const next = transition.then(work, work);
  transition = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

const waitOrAbort = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });

type SlskdDownloadTarget = {
  version: string;
  assetName: string;
  downloadUrl: string;
  sha256: string;
  executable: string;
  cleanupOld?: boolean;
  markPending?: boolean;
};

async function cleanupOldBinVersions(keepVersion: string) {
  const binParent = slskdBinRootDir();
  const exe = managedSlskdExecutableName();
  const siblings = await fsPromises.readdir(binParent).catch(() => []);
  for (const entry of siblings) {
    if (entry !== keepVersion) {
      const siblingDir = path.join(binParent, entry);
      try {
        await fsPromises.rm(path.join(siblingDir, exe), { force: true });
      } catch {
        continue;
      }
      await fsPromises.rm(siblingDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

function isStopping() {
  return stopping;
}

function isRunningProc(proc: RunningProcess) {
  return running === proc;
}

function hasProcessExited(child: RunningProcess["child"]) {
  return child.exitCode !== null || child.signalCode !== null;
}

function parseLatestSlskdReleaseAsset(
  release: v.InferOutput<typeof githubReleaseSchema>,
  asset: NonNullable<ReturnType<typeof managedSlskdAsset>>,
) {
  const version = release.tag_name.replace(/^v/i, "").trim();
  if (!SLSKD_VERSION_PATTERN.test(version)) {
    throw new ManagedSlskdError(502, `Unexpected slskd release version: ${release.tag_name}`);
  }
  const assetName = `slskd-${version}-${asset.suffix}.zip`;
  const match = release.assets?.find((entry) => entry.name === assetName);
  if (!match) {
    throw new ManagedSlskdError(
      502,
      `slskd ${version} does not include an archive for ${process.platform}-${process.arch}.`,
    );
  }
  const digestMatch = match.digest ? SHA256_DIGEST_PATTERN.exec(match.digest) : null;
  const sha256 =
    digestMatch?.[1]?.toLowerCase() ?? (version === MANAGED_SLSKD_VERSION ? asset.sha256 : null);
  if (!sha256) {
    throw new ManagedSlskdError(
      502,
      `slskd ${version} is missing a SHA-256 digest on GitHub and cannot be verified.`,
    );
  }
  return {
    version,
    assetName,
    downloadUrl: match.browser_download_url,
    sha256,
    executable: asset.executable,
    url: release.html_url || `https://github.com/slskd/slskd/releases/tag/${version}`,
  };
}

async function fetchLatestSlskdRelease(): Promise<SlskdDownloadTarget & { url: string }> {
  const asset = managedSlskdAsset();
  if (!asset) {
    throw new ManagedSlskdError(
      400,
      `Automatic slskd setup is not available for ${process.platform}-${process.arch}.`,
    );
  }
  const response = await fetch(LATEST_RELEASE_API_URL, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "Aurral" },
    signal: AbortSignal.any([
      AbortSignal.timeout(UPDATE_CHECK_TIMEOUT_MS),
      shutdownController.signal,
    ]),
  });
  if (!response.ok) {
    throw new ManagedSlskdError(
      502,
      `Could not check for slskd updates (GitHub answered ${response.status}).`,
    );
  }
  const parsed = v.safeParse(githubReleaseSchema, await response.json().catch(() => null));
  if (!parsed.success) {
    throw new ManagedSlskdError(502, "Could not read the latest slskd release from GitHub.");
  }
  return parseLatestSlskdReleaseAsset(parsed.output, asset);
}

export async function checkManagedSlskdUpdate() {
  if (!isManagedSlskdSupported() || String(process.env.AURRAL_MANAGED_SLSKD_BIN || "").trim()) {
    return null;
  }
  if (stopping) return null;
  try {
    const latest = await fetchLatestSlskdRelease();
    const record = { version: latest.version, url: latest.url };
    dbOps.setJSONSetting(SLSKD_LATEST_RELEASE_SETTING, record);
    return record;
  } catch (error) {
    logger.debug("slskd", "Could not check GitHub for slskd updates", {
      message: asAppError(error)?.message || String(error),
    });
    return null;
  }
}

export function getManagedSlskdAvailableUpdate() {
  if (!isManagedSlskdSupported() || String(process.env.AURRAL_MANAGED_SLSKD_BIN || "").trim()) {
    return null;
  }
  const slskd = dbOps.getSettings().integrations.slskd;
  if (slskd?.mode !== "managed" || slskd.enabled !== true) return null;
  const current = installedManagedSlskdVersion();
  if (!current) return null;
  const cached = dbOps.getJSONSetting(SLSKD_LATEST_RELEASE_SETTING, slskdLatestReleaseSchema);
  if (!cached || compareSlskdVersions(cached.version, current) <= 0) return null;
  return {
    current,
    latest: cached.version,
    url: cached.url,
  };
}

function resolveDownloadTarget(customTarget?: SlskdDownloadTarget): SlskdDownloadTarget {
  if (customTarget) return customTarget;
  const asset = managedSlskdAsset();
  if (!asset) {
    throw new ManagedSlskdError(
      400,
      `Automatic slskd setup is not available for ${process.platform}-${process.arch}.`,
    );
  }
  return {
    version: MANAGED_SLSKD_VERSION,
    assetName: asset.asset,
    downloadUrl: `${RELEASES_BASE}/${asset.asset}`,
    sha256: asset.sha256,
    executable: asset.executable,
  };
}

async function downloadZipWithChecksum(target: SlskdDownloadTarget, tempZip: string) {
  logger.info("slskd", `Downloading slskd ${target.version}`, { asset: target.assetName });
  const response = await fetch(target.downloadUrl, {
    signal: AbortSignal.any([AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS), shutdownController.signal]),
  });
  if (!response.ok || !response.body) {
    throw new ManagedSlskdError(
      502,
      `Could not download slskd (GitHub answered ${response.status}).`,
    );
  }
  const hash = crypto.createHash("sha256");
  const fileHandle = await fsPromises.open(tempZip, "w");
  try {
    const reader = response.body.getReader();
    let chunk = await reader.read();
    while (!chunk.done) {
      if (isStopping()) {
        await reader.cancel().catch(() => undefined);
        throw new ManagedSlskdError(503, "Aurral is shutting down.");
      }
      hash.update(chunk.value);
      await fileHandle.write(chunk.value);
      chunk = await reader.read();
    }
    if (isStopping()) {
      await reader.cancel().catch(() => undefined);
      throw new ManagedSlskdError(503, "Aurral is shutting down.");
    }
  } finally {
    await fileHandle.close();
  }
  if (hash.digest("hex") !== target.sha256) {
    throw new ManagedSlskdError(
      502,
      "The downloaded slskd archive failed checksum verification. Try again.",
    );
  }
}

async function extractBinaryFromArchive(
  tempZip: string,
  tempBin: string,
  targetPath: string,
  executable: string,
) {
  const entries = await readZipEntries(tempZip);
  const exeEntry = entries.find(
    (entry) => entry.name === executable || entry.name === `./${executable}`,
  );
  if (!exeEntry) {
    throw new ManagedSlskdError(500, `The slskd archive did not contain ${executable}.`);
  }
  await extractZipEntry(tempZip, exeEntry, tempBin, { allowDeflate: true });
  if (process.platform !== "win32") await fsPromises.chmod(tempBin, 0o755);
  await fsPromises.rename(tempBin, targetPath);
}

async function installDownloadedBinary(
  target: ReturnType<typeof resolveDownloadTarget>,
  targetDir: string,
  targetPath: string,
  pendingMarker: string,
) {
  await fsPromises.mkdir(targetDir, { recursive: true });
  if (target.markPending) await fsPromises.writeFile(pendingMarker, "", "utf8");
  const tempZip = path.join(slskdRootDir(), `.slskd-${crypto.randomUUID()}.zip`);
  const tempBin = path.join(targetDir, `.${target.executable}-${crypto.randomUUID()}.tmp`);

  try {
    await downloadZipWithChecksum(target, tempZip);
    await extractBinaryFromArchive(tempZip, tempBin, targetPath, target.executable);
    if (target.cleanupOld !== false) await cleanupOldBinVersions(target.version);
    return targetPath;
  } catch (error) {
    await fsPromises.rm(tempBin, { force: true }).catch(() => undefined);
    if (error instanceof ManagedSlskdError) throw error;
    throw new ManagedSlskdError(
      502,
      `Could not install slskd: ${asAppError(error)?.message || String(error)}`,
    );
  } finally {
    await fsPromises.rm(tempZip, { force: true }).catch(() => undefined);
  }
}

async function downloadAndExtractBinary(customTarget?: SlskdDownloadTarget) {
  if (isStopping()) throw new ManagedSlskdError(503, "Aurral is shutting down.");
  if (!customTarget && isManagedSlskdInstalled()) return managedSlskdBinaryPath();

  const target = resolveDownloadTarget(customTarget);
  const targetDir = slskdBinDir(target.version);
  const targetPath = path.join(targetDir, target.executable);
  const pendingMarker = path.join(targetDir, PENDING_VERSION_MARKER);
  if (isExecutableFile(targetPath) && !fs.existsSync(pendingMarker)) {
    if (target.cleanupOld !== false) await cleanupOldBinVersions(target.version);
    return targetPath;
  }
  return installDownloadedBinary(target, targetDir, targetPath, pendingMarker);
}

async function fetchSlskdJson(url: string, apiKey: string, endpoint: string, method = "GET") {
  const response = await fetch(`${url.replace(/\/+$/, "")}${endpoint}`, {
    method,
    headers: { "X-API-Key": apiKey },
    signal: AbortSignal.any([
      AbortSignal.timeout(LIVE_QUERY_TIMEOUT_MS),
      shutdownController.signal,
    ]),
  });
  if (!response.ok) return null;
  if (method !== "GET") return {};
  return (await response.json().catch(() => null)) as unknown;
}

function parseAppSharesProbe(shares: v.InferOutput<typeof applicationResponseSchema>["shares"]) {
  const sharedFiles = typeof shares?.files === "number" ? shares.files : null;
  if (sharedFiles !== null) lastKnownSharedFiles = sharedFiles;
  return {
    sharedFiles,
    scanningShares: shares?.scanning === true,
    sharesReady: shares?.ready !== false,
    sharesFaulted: shares?.faulted === true,
    sharesCancelled: shares?.cancelled === true,
  };
}

async function probeLive(url: string, apiKey: string) {
  const appRaw = await fetchSlskdJson(url, apiKey, "/api/v0/application").catch(() => null);
  const app = v.safeParse(applicationResponseSchema, appRaw);
  if (!app.success) return null;
  const rawVersion = app.output.version?.current;
  return {
    version: rawVersion ? rawVersion.replace(/\.0$/, "") : null,
    connected: app.output.server?.isConnected === true,
    loggedIn: app.output.server?.isLoggedIn === true,
    serverState: app.output.server?.state ?? null,
    ...parseAppSharesProbe(app.output.shares),
  };
}

function clearRestartTimer() {
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = null;
}

function clearRescanTimer() {
  if (rescanTimer) clearTimeout(rescanTimer);
  rescanTimer = null;
}

async function readSavedShareFingerprint() {
  try {
    return (await fsPromises.readFile(slskdFingerprintPath(), "utf8")).trim();
  } catch {
    return null;
  }
}

async function writeSavedShareFingerprint(fingerprint: string | null) {
  if (!fingerprint) return;
  try {
    await fsPromises.mkdir(slskdRootDir(), { recursive: true });
    await fsPromises.writeFile(slskdFingerprintPath(), fingerprint, "utf8");
  } catch {
    // non-fatal; next restart will rescan
  }
}

async function readRecordedVolumeMirrorPath() {
  try {
    const raw = (await fsPromises.readFile(slskdVolumeMirrorRecordPath(), "utf8")).trim();
    return raw || null;
  } catch {
    return null;
  }
}

async function isOwnedMirrorContainer(containerDir: string): Promise<boolean> {
  if (path.basename(containerDir) !== VOLUME_SHARE_DIR_NAME) return false;
  let dirStat: fs.Stats;
  try {
    dirStat = await fsPromises.lstat(containerDir);
  } catch {
    return false;
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
  const markerPath = path.join(containerDir, MIRROR_OWNER_FILE);
  try {
    const markerStat = await fsPromises.lstat(markerPath);
    if (markerStat.isSymbolicLink() || !markerStat.isFile()) return false;
    const raw = (await fsPromises.readFile(markerPath, "utf8")).trim();
    return raw === MIRROR_OWNER_PAYLOAD;
  } catch {
    return false;
  }
}

async function ensureOwnedMirrorContainerDir(containerDir: string): Promise<boolean> {
  let existing: fs.Stats | null = null;
  try {
    existing = await fsPromises.lstat(containerDir);
  } catch (error) {
    if (asAppError(error)?.code !== "ENOENT") return false;
  }
  if (existing) {
    if (await isOwnedMirrorContainer(containerDir)) return true;
    logger.warn("slskd", "Skipped unmanaged .aurral-slskd-shared path", { path: containerDir });
    return false;
  }
  try {
    await fsPromises.mkdir(containerDir);
    await fsPromises.writeFile(path.join(containerDir, MIRROR_OWNER_FILE), MIRROR_OWNER_PAYLOAD, {
      encoding: "utf8",
      flag: "wx",
    });
    return true;
  } catch {
    return isOwnedMirrorContainer(containerDir);
  }
}

async function ensureOwnedVolumeMirror(containerDir: string): Promise<string | null> {
  if (path.basename(containerDir) !== VOLUME_SHARE_DIR_NAME) return null;
  if (!(await ensureOwnedMirrorContainerDir(containerDir))) return null;
  const filesDir = path.join(containerDir, VOLUME_SHARE_FILES_SUBDIR);
  try {
    const filesStat = await fsPromises.lstat(filesDir);
    if (filesStat.isSymbolicLink() || !filesStat.isDirectory()) return null;
  } catch (error) {
    if (asAppError(error)?.code !== "ENOENT") return null;
    try {
      await fsPromises.mkdir(filesDir);
    } catch {
      return null;
    }
  }
  return filesDir;
}

async function isSameDirectory(left: string, right: string | null) {
  if (!right) return false;
  if (left === right) return true;
  try {
    const [leftStat, rightStat, leftReal, rightReal] = await Promise.all([
      fsPromises.lstat(left),
      fsPromises.lstat(right),
      fsPromises.realpath(left),
      fsPromises.realpath(right),
    ]);
    if (leftReal === rightReal) return true;
    return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino && leftStat.ino !== 0;
  } catch {
    return false;
  }
}

async function removeOwnedVolumeMirror(containerDir: string) {
  if (!(await isOwnedMirrorContainer(containerDir))) return;
  await fsPromises.rm(containerDir, { recursive: true, force: true }).catch(() => undefined);
}

async function cleanupVolumeMirrors() {
  const candidates = new Set<string>();
  const recorded = await readRecordedVolumeMirrorPath();
  if (recorded) candidates.add(recorded);
  const downloadRoot = path.resolve(resolveDownloadRoot());
  candidates.add(path.join(downloadRoot, VOLUME_SHARE_DIR_NAME));
  for (const dir of candidates) {
    await removeOwnedVolumeMirror(dir);
  }
  await fsPromises.rm(slskdVolumeMirrorRecordPath(), { force: true }).catch(() => undefined);
}

function terminateChildGracefully(child: RunningProcess["child"], timeoutMs: number) {
  if (timeoutMs <= 0) {
    try {
      child.kill("SIGKILL");
    } catch {}
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      done();
    }, timeoutMs);
    child.once("exit", done);
    try {
      child.kill("SIGTERM");
    } catch {
      done();
    }
  });
}

async function stopCurrentProcess(timeoutMs = STOP_TIMEOUT_MS) {
  clearRestartTimer();
  const current = running;
  running = null;
  const idleState = () => (isManagedSlskdInstalled() ? "stopped" : "not_installed");
  if (!current) {
    if (runtimeState === "running" || runtimeState === "starting") runtimeState = idleState();
    return;
  }
  current.activeScanGeneration = null;
  current.activeScanFingerprint = null;
  if (!hasProcessExited(current.child)) await terminateChildGracefully(current.child, timeoutMs);
  runtimeState = idleState();
}

function updateStoredSlskd(patch: Record<string, unknown>) {
  const current = dbOps.getSettings();
  const nextSlskd = {
    ...(current.integrations.slskd || {}),
    ...patch,
  };
  const nextIntegrations = {
    ...current.integrations,
    slskd: nextSlskd,
  };
  dbOps.updateSettings({ integrations: nextIntegrations });
  downloadClientRegistry.updateConfig(nextIntegrations);
  return nextSlskd;
}

async function ensureSingleRealDirectory(dirPath: string) {
  try {
    const stat = await fsPromises.lstat(dirPath);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch (error) {
    if (asAppError(error)?.code !== "ENOENT") return false;
    try {
      await fsPromises.mkdir(dirPath);
      return true;
    } catch {
      const recheck = await fsPromises.lstat(dirPath).catch(() => null);
      return Boolean(recheck && !recheck.isSymbolicLink() && recheck.isDirectory());
    }
  }
}

async function isValidMirrorRoot(root: string, mirrorDirCache: Map<string, boolean>) {
  const cached = mirrorDirCache.get(root);
  if (cached !== undefined) return cached;
  const rootStat = await fsPromises.lstat(root).catch(() => null);
  const valid = Boolean(rootStat && !rootStat.isSymbolicLink() && rootStat.isDirectory());
  mirrorDirCache.set(root, valid);
  return valid;
}

async function ensureCachedDirectory(dirPath: string, mirrorDirCache: Map<string, boolean>) {
  const cached = mirrorDirCache.get(dirPath);
  if (cached !== undefined) return cached;
  const ok = await ensureSingleRealDirectory(dirPath);
  mirrorDirCache.set(dirPath, ok);
  return ok;
}

async function ensureRealDirectoryPath(
  root: string,
  targetDir: string,
  mirrorDirCache: Map<string, boolean>,
  signal?: AbortSignal,
) {
  assertNotAborted(signal);
  const cachedTarget = mirrorDirCache.get(targetDir);
  if (cachedTarget !== undefined) return cachedTarget;
  if (!(await isValidMirrorRoot(root, mirrorDirCache))) return false;
  if (targetDir === root) return true;

  const rel = path.relative(root, targetDir);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;

  let current = root;
  for (const segment of rel.split(path.sep)) {
    assertNotAborted(signal);
    current = path.join(current, segment);
    if (!(await ensureCachedDirectory(current, mirrorDirCache))) {
      mirrorDirCache.set(targetDir, false);
      return false;
    }
  }
  return true;
}

async function pruneMirrorEntry(
  full: string,
  entry: fs.Dirent,
  desired: ReadonlySet<string>,
  root: string,
  signal?: AbortSignal,
) {
  if (entry.isSymbolicLink()) {
    await fsPromises.unlink(full).catch(() => undefined);
    return { keptAny: false, changed: true };
  }
  if (entry.isDirectory()) {
    const child = await pruneMirrorDirectory(full, desired, root, signal);
    if (!child.keptAny) {
      await fsPromises.rm(full, { recursive: true, force: true });
      return { keptAny: false, changed: true };
    }
    return child;
  }
  const key = process.platform === "win32" ? full.toLowerCase() : full;
  if (desired.has(key)) return { keptAny: true, changed: false };
  await fsPromises.rm(full, { force: true });
  return { keptAny: false, changed: true };
}

async function pruneMirrorDirectory(
  dir: string,
  desired: ReadonlySet<string>,
  root: string,
  signal?: AbortSignal,
): Promise<{ keptAny: boolean; changed: boolean }> {
  assertNotAborted(signal);
  const dirStat = await fsPromises.lstat(dir).catch(() => null);
  if (!dirStat) return { keptAny: false, changed: false };
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { keptAny: dir === root, changed: false };
  }
  const entries = await fsPromises.readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!entries) return { keptAny: false, changed: false };
  let keptAny = false;
  let changed = false;
  for (const entry of entries) {
    assertNotAborted(signal);
    const outcome = await pruneMirrorEntry(
      path.join(dir, entry.name),
      entry,
      desired,
      root,
      signal,
    );
    if (outcome.keptAny) keptAny = true;
    if (outcome.changed) changed = true;
  }
  return { keptAny: keptAny || dir === root, changed };
}

async function verifyNonSymlinkDescendant(
  root: string,
  rootReal: string,
  filePath: string,
  segments: string[],
  dirCache: Map<string, boolean>,
  signal?: AbortSignal,
): Promise<fs.Stats | null> {
  let current = root;
  for (const segment of segments.slice(0, -1)) {
    assertNotAborted(signal);
    current = path.join(current, segment);
    const cached = dirCache.get(current);
    if (cached === false) return null;
    if (cached === undefined) {
      let stat: fs.Stats;
      try {
        stat = await fsPromises.lstat(current);
      } catch {
        dirCache.set(current, false);
        return null;
      }
      const valid = !stat.isSymbolicLink() && stat.isDirectory();
      dirCache.set(current, valid);
      if (!valid) return null;
    }
  }
  assertNotAborted(signal);
  let srcStat: fs.Stats;
  try {
    srcStat = await fsPromises.lstat(filePath);
  } catch {
    return null;
  }
  if (srcStat.isSymbolicLink() || !srcStat.isFile()) return null;
  let fileReal: string;
  try {
    fileReal = await fsPromises.realpath(filePath);
  } catch {
    return null;
  }
  if (!isPathWithin(rootReal, fileReal)) return null;
  return srcStat;
}

type ResolvedShareRoot = { path: string; realPath: string; isDownloadRoot: boolean };

async function ensureDataMirrorDirectory() {
  const dataMirrorDir = managedSlskdShareDir();
  await fsPromises.mkdir(slskdRootDir(), { recursive: true });
  try {
    const stat = await fsPromises.lstat(dataMirrorDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new ManagedSlskdError(500, "Managed slskd share directory is not a regular folder.");
    }
    return { dataMirrorDir, dataMirrorStat: stat };
  } catch (error) {
    if (asAppError(error)?.code !== "ENOENT") throw error;
    await fsPromises.mkdir(dataMirrorDir);
    return { dataMirrorDir, dataMirrorStat: await fsPromises.lstat(dataMirrorDir) };
  }
}

async function resolveRealShareRoots(signal?: AbortSignal) {
  const rawRoots = await resolveManagedShareDirs(signal);
  const resolvedRoots: ResolvedShareRoot[] = [];
  for (const [index, rootPath] of rawRoots.entries()) {
    assertNotAborted(signal);
    try {
      resolvedRoots.push({
        path: rootPath,
        realPath: await fsPromises.realpath(rootPath),
        isDownloadRoot: index === 0,
      });
    } catch {}
  }
  return resolvedRoots;
}

async function resolveVolumeShareMirrors(
  resolvedRoots: ResolvedShareRoot[],
  dataMirrorDir: string,
  dataVolume: number | bigint,
  getVolumeId: (targetPath: string, stat: fs.Stats) => number | bigint,
) {
  const volumeMirrors = new Map<number | bigint, string>([[dataVolume, dataMirrorDir]]);
  let activeVolumeMirrorContainer: string | null = null;
  let activeVolumeMirrorFilesDir: string | null = null;
  const downloadRootEntry = resolvedRoots.find((entry) => entry.isDownloadRoot);
  if (downloadRootEntry) {
    try {
      const downloadStat = await fsPromises.stat(downloadRootEntry.path);
      const downloadVolume = getVolumeId(downloadRootEntry.path, downloadStat);
      if (downloadVolume !== dataVolume) {
        const container = path.join(downloadRootEntry.path, VOLUME_SHARE_DIR_NAME);
        const filesDir = await ensureOwnedVolumeMirror(container);
        if (filesDir) {
          activeVolumeMirrorContainer = container;
          activeVolumeMirrorFilesDir = filesDir;
          volumeMirrors.set(downloadVolume, filesDir);
        }
      }
    } catch {
      activeVolumeMirrorContainer = null;
      activeVolumeMirrorFilesDir = null;
    }
  }
  const previousVolumeMirror = await readRecordedVolumeMirrorPath();
  if (
    previousVolumeMirror &&
    !(await isSameDirectory(previousVolumeMirror, activeVolumeMirrorContainer))
  ) {
    await removeOwnedVolumeMirror(previousVolumeMirror);
  }
  if (activeVolumeMirrorContainer) {
    await fsPromises.mkdir(slskdRootDir(), { recursive: true });
    await fsPromises
      .writeFile(slskdVolumeMirrorRecordPath(), activeVolumeMirrorContainer, "utf8")
      .catch(() => undefined);
  } else if (previousVolumeMirror) {
    await fsPromises.rm(slskdVolumeMirrorRecordPath(), { force: true }).catch(() => undefined);
  }
  return { volumeMirrors, activeVolumeMirrorFilesDir };
}

function assignShareRootLabels(resolvedRoots: ResolvedShareRoot[]) {
  const rootLabels = new Map<string, string>();
  const usedLabels = new Set<string>();
  for (const [index, root] of resolvedRoots.entries()) {
    if (resolvedRoots.length === 1) {
      rootLabels.set(root.path, "");
      continue;
    }
    const base = root.isDownloadRoot ? "Library" : path.basename(root.path) || `folder-${index}`;
    let label = base;
    for (let suffix = 2; usedLabels.has(label.toLowerCase()); suffix += 1) {
      label = `${base}-${suffix}`;
    }
    usedLabels.add(label.toLowerCase());
    rootLabels.set(root.path, label);
  }
  return rootLabels;
}

async function isAlreadyHardlinked(target: string, srcStat: fs.Stats) {
  try {
    const dstStat = await fsPromises.lstat(target);
    return (
      !dstStat.isSymbolicLink() &&
      dstStat.isFile() &&
      dstStat.dev === srcStat.dev &&
      dstStat.ino === srcStat.ino
    );
  } catch {
    return false;
  }
}

async function resolveShareableAudioFile(
  rawPath: string,
  rootsBySpecificity: ResolvedShareRoot[],
  dirCache: Map<string, boolean>,
  signal?: AbortSignal,
) {
  const filePath = path.resolve(String(rawPath || "").trim());
  if (!filePath || !AUDIO_EXTENSIONS.has(path.extname(filePath).toLowerCase())) return null;
  const root = rootsBySpecificity.find((candidate) => isPathWithin(candidate.path, filePath));
  if (!root) return null;
  const rel = path.relative(root.path, filePath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const segments = rel.split(path.sep);
  if (
    segments.slice(0, -1).some((segment) => isLibraryScanExcludedDirectory(segment)) ||
    segments.at(-1)?.startsWith(".")
  ) {
    return null;
  }
  const srcStat = await verifyNonSymlinkDescendant(
    root.path,
    root.realPath,
    filePath,
    segments,
    dirCache,
    signal,
  );
  if (!srcStat) return null;
  return { filePath, root, rel, srcStat };
}

async function replaceMirrorHardlink(filePath: string, target: string): Promise<boolean> {
  try {
    await fsPromises.rm(target, { recursive: true, force: true });
    await fsPromises.link(filePath, target);
    return true;
  } catch (error) {
    if (asAppError(error)?.code !== "EXDEV") {
      logger.info("slskd", "Skipped sharing audio file", {
        path: filePath,
        error: asAppError(error)?.message || String(error),
      });
    }
    return false;
  }
}

async function linkSingleMirroredAudioFile(params: {
  rawPath: string;
  rootsBySpecificity: ResolvedShareRoot[];
  volumeMirrors: Map<number | bigint, string>;
  desiredByMirror: Map<string, Set<string>>;
  linkedByMirror: Map<string, number>;
  rootLabels: Map<string, string>;
  dirCache: Map<string, boolean>;
  mirrorDirCache: Map<string, boolean>;
  manifestEntries: string[];
  getVolumeId: (targetPath: string, stat: fs.Stats) => number | bigint;
  signal?: AbortSignal;
}): Promise<"ignored" | "skipped" | "unchanged" | "linked"> {
  const resolved = await resolveShareableAudioFile(
    params.rawPath,
    params.rootsBySpecificity,
    params.dirCache,
    params.signal,
  );
  if (!resolved) return "ignored";
  const { filePath, root, rel, srcStat } = resolved;
  const mirrorDir = params.volumeMirrors.get(params.getVolumeId(filePath, srcStat));
  const desired = mirrorDir ? params.desiredByMirror.get(mirrorDir) : undefined;
  if (!mirrorDir || !desired) return "skipped";
  const label = params.rootLabels.get(root.path) || "";
  const target = label ? path.join(mirrorDir, label, rel) : path.join(mirrorDir, rel);
  if (
    !(await ensureRealDirectoryPath(
      mirrorDir,
      path.dirname(target),
      params.mirrorDirCache,
      params.signal,
    ))
  ) {
    return "skipped";
  }
  const key = process.platform === "win32" ? target.toLowerCase() : target;
  const manifestEntry = `${mirrorDir}\0${path.relative(mirrorDir, target)}\0${srcStat.dev}:${srcStat.ino}:${srcStat.size}:${Math.trunc(srcStat.mtimeMs)}`;
  const recordLinked = () => {
    desired.add(key);
    params.linkedByMirror.set(mirrorDir, (params.linkedByMirror.get(mirrorDir) || 0) + 1);
    params.manifestEntries.push(manifestEntry);
  };
  if (await isAlreadyHardlinked(target, srcStat)) {
    recordLinked();
    return "unchanged";
  }
  if (!(await replaceMirrorHardlink(filePath, target))) return "skipped";
  recordLinked();
  return "linked";
}

function selectActiveShareDirs(
  activeVolumeMirrorFilesDir: string | null,
  dataMirrorDir: string,
  linkedByMirror: Map<string, number>,
) {
  const primaryMirror = activeVolumeMirrorFilesDir ?? dataMirrorDir;
  const orderedMirrors = activeVolumeMirrorFilesDir
    ? [activeVolumeMirrorFilesDir, dataMirrorDir]
    : [dataMirrorDir];
  const nonEmptyMirrors = orderedMirrors.filter((dir) => (linkedByMirror.get(dir) || 0) > 0);
  const shareDirs = nonEmptyMirrors.length > 0 ? nonEmptyMirrors : [primaryMirror];
  return { shareDir: shareDirs[0] ?? primaryMirror, shareDirs };
}

async function pruneAllMirrorDirectories(
  desiredByMirror: Map<string, Set<string>>,
  signal?: AbortSignal,
) {
  let changed = false;
  for (const [mirrorDir, desired] of desiredByMirror) {
    const prune = await pruneMirrorDirectory(mirrorDir, desired, mirrorDir, signal);
    if (prune.changed) changed = true;
  }
  return changed;
}

export async function syncManagedShareMirror(options?: {
  signal?: AbortSignal;
  volumeId?: (targetPath: string, stat: fs.Stats) => number | bigint;
}) {
  const signal = options?.signal;
  const getVolumeId = options?.volumeId ?? ((_targetPath: string, stat: fs.Stats) => stat.dev);
  assertNotAborted(signal);

  const { dataMirrorDir, dataMirrorStat } = await ensureDataMirrorDirectory();
  const resolvedRoots = await resolveRealShareRoots(signal);
  const { volumeMirrors, activeVolumeMirrorFilesDir } = await resolveVolumeShareMirrors(
    resolvedRoots,
    dataMirrorDir,
    getVolumeId(dataMirrorDir, dataMirrorStat),
    getVolumeId,
  );
  const rootLabels = assignShareRootLabels(resolvedRoots);
  const rootsBySpecificity = [...resolvedRoots].sort(
    (left, right) => right.path.length - left.path.length,
  );
  const desiredByMirror = new Map<string, Set<string>>([[dataMirrorDir, new Set()]]);
  const linkedByMirror = new Map<string, number>([[dataMirrorDir, 0]]);
  if (activeVolumeMirrorFilesDir) {
    desiredByMirror.set(activeVolumeMirrorFilesDir, new Set());
    linkedByMirror.set(activeVolumeMirrorFilesDir, 0);
  }

  const dirCache = new Map<string, boolean>();
  const mirrorDirCache = new Map<string, boolean>();
  const manifestEntries: string[] = [];
  let skippedFiles = 0;
  let linked = 0;
  let changed = false;

  const rows = listAvailableLibraryAudioPathsStmt.all();
  await mapWithConcurrency(
    rows,
    MIRROR_LINK_CONCURRENCY,
    async (row) => {
      assertNotAborted(signal);
      const outcome = await linkSingleMirroredAudioFile({
        rawPath: row.path,
        rootsBySpecificity,
        volumeMirrors,
        desiredByMirror,
        linkedByMirror,
        rootLabels,
        dirCache,
        mirrorDirCache,
        manifestEntries,
        getVolumeId,
        signal,
      });
      if (outcome === "skipped") skippedFiles += 1;
      if (outcome === "unchanged" || outcome === "linked") linked += 1;
      if (outcome === "linked") changed = true;
    },
    { stopOnError: true },
  );

  lastSkippedShareFiles = skippedFiles;
  if (skippedFiles > 0) {
    logger.info(
      "slskd",
      `Skipped ${skippedFiles} audio file(s) that could not be hardlinked into a share mirror`,
    );
  }

  if (await pruneAllMirrorDirectories(desiredByMirror, signal)) changed = true;

  const { shareDir, shareDirs } = selectActiveShareDirs(
    activeVolumeMirrorFilesDir,
    dataMirrorDir,
    linkedByMirror,
  );
  const fingerprint = crypto
    .createHash("sha256")
    .update(manifestEntries.sort().join("\n"))
    .digest("hex");

  return {
    shareDir,
    shareDirs,
    linked,
    skippedFiles,
    changed,
    fingerprint,
    roots: resolvedRoots.length,
  };
}

export function buildManagedSlskdArgs(options: {
  appDir: string;
  downloadsDir: string;
  incompleteDir: string;
  port: number;
  shareDirs: string[];
  forceShareScan?: boolean;
}) {
  const args = [
    "--headless",
    "--no-logo",
    "--no-https",
    "--no-version-check",
    "--no-config-watch",
    "--no-disk-logger",
    "--app-dir",
    options.appDir,
    "--downloads",
    options.downloadsDir,
    "--incomplete",
    options.incompleteDir,
    "--http-ip-address",
    "127.0.0.1",
    "--http-port",
    String(options.port),
    "--upload-slots",
    String(UPLOAD_SLOTS),
    "--upload-speed-limit",
    String(UPLOAD_SPEED_LIMIT_KIB),
  ];
  if (options.forceShareScan) args.push("--force-share-scan");
  for (const [index, shareDir] of options.shareDirs.entries()) {
    const alias = index === 0 ? "Library" : `Library-${index + 1}`;
    args.push("--shared", `[${alias}]${shareDir}`);
  }
  return args;
}

type LaunchCommitMode = "enable" | "sync" | "updateCredentials";

function createManagedExitHandler(
  proc: RunningProcess,
  state: { committed: boolean; exitHandled: boolean },
) {
  return (code: number | null, signal: NodeJS.Signals | null) => {
    if (!state.committed || state.exitHandled) return;
    state.exitHandled = true;
    if (!isRunningProc(proc)) return;
    running = null;
    proc.activeScanGeneration = null;
    proc.activeScanFingerprint = null;
    if (isStopping()) {
      runtimeState = "stopped";
      return;
    }
    const isFastCrash = Date.now() - proc.startedAt < FAST_CRASH_WINDOW_MS;
    restartAttempts = isFastCrash ? restartAttempts + 1 : 1;
    const lastLine = proc.tail.trim().split(/\r?\n/).filter(Boolean).at(-1);
    logger.warn("slskd", `Managed slskd stopped (${signal || code})`, {
      attempt: restartAttempts,
      detail: lastLine,
    });
    if (restartAttempts > MAX_FAST_CRASHES) {
      runtimeState = "error";
      runtimeError =
        process.platform === "win32"
          ? "slskd stopped repeatedly. Check Windows Security protection history or your Soulseek login, then try again."
          : lastLine || "Managed slskd stopped repeatedly. Check logs and try again.";
      return;
    }
    runtimeState = "starting";
    const delay =
      RESTART_DELAYS_MS[Math.min(restartAttempts - 1, RESTART_DELAYS_MS.length - 1)] ?? 5_000;
    clearRestartTimer();
    restartTimer = setTimeout(() => {
      restartTimer = null;
      void syncManagedSlskd();
    }, delay);
    restartTimer.unref();
  };
}

function formatLaunchFailureMessage(
  spawnFailure: NodeJS.ErrnoException | null,
  child: RunningProcess["child"],
  tail: string,
) {
  if (spawnFailure) return formatSpawnError(spawnFailure, tail);
  if (process.platform === "win32" && child.exitCode !== null) {
    return "slskd exited right after starting. If Windows Security blocked slskd.exe, allow it and try again.";
  }
  return (
    tail.trim().split(/\r?\n/).filter(Boolean).at(-1) || "slskd did not respond before timing out."
  );
}

function isProcStartupStillActive(
  proc: RunningProcess,
  spawnErrorRef: { value: NodeJS.ErrnoException | null },
) {
  return (
    !isStopping() && isRunningProc(proc) && !spawnErrorRef.value && !hasProcessExited(proc.child)
  );
}

async function pollUntilStartupReady(
  proc: RunningProcess,
  url: string,
  apiKey: string,
  spawnErrorRef: { value: NodeJS.ErrnoException | null },
) {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline && isProcStartupStillActive(proc, spawnErrorRef)) {
    const probe = await probeLive(url, apiKey);
    if (probe) return probe;
    await waitOrAbort(STARTUP_POLL_MS, shutdownController.signal);
  }
  return null;
}

async function waitForManagedStartup(
  proc: RunningProcess,
  url: string,
  apiKey: string,
  spawnErrorRef: { value: NodeJS.ErrnoException | null },
) {
  const readyProbe = await pollUntilStartupReady(proc, url, apiKey, spawnErrorRef);
  if (readyProbe && isProcStartupStillActive(proc, spawnErrorRef)) {
    return readyProbe;
  }
  if (isRunningProc(proc)) running = null;
  if (!hasProcessExited(proc.child)) {
    try {
      proc.child.kill("SIGKILL");
    } catch {}
  }
  if (isStopping()) {
    runtimeState = "stopped";
    throw new ManagedSlskdError(503, "Aurral is shutting down.");
  }
  const message = formatLaunchFailureMessage(spawnErrorRef.value, proc.child, proc.tail);
  runtimeState = "error";
  runtimeError = message;
  throw new ManagedSlskdError(500, message);
}

async function commitManagedLaunchSettings(
  config: { username: string; password: string; apiKey: string; commitMode: LaunchCommitMode },
  url: string,
  port: number,
) {
  if (config.commitMode === "sync") {
    const latest = dbOps.getSettings().integrations.slskd;
    if (latest?.mode !== "managed" || latest.enabled !== true) {
      await stopCurrentProcess();
      return false;
    }
    updateStoredSlskd({ url, apiKey: config.apiKey, managedPort: port });
    return true;
  }
  if (config.commitMode === "updateCredentials") {
    const latest = dbOps.getSettings().integrations.slskd;
    if (latest?.mode !== "managed") {
      await stopCurrentProcess();
      return false;
    }
    if (latest.enabled !== true) {
      updateStoredSlskd({
        username: config.username,
        password: config.password,
        apiKey: config.apiKey,
      });
      await stopCurrentProcess();
      return false;
    }
    updateStoredSlskd({
      url,
      apiKey: config.apiKey,
      username: config.username,
      password: config.password,
      managedPort: port,
    });
    return true;
  }
  updateStoredSlskd({
    enabled: true,
    mode: "managed",
    url,
    apiKey: config.apiKey,
    username: config.username,
    password: config.password,
    managedPort: port,
    promptDismissed: true,
  });
  return true;
}

async function settleStartupShareScan(
  proc: RunningProcess,
  readyProbe: NonNullable<Awaited<ReturnType<typeof probeLive>>>,
  mirror: Awaited<ReturnType<typeof syncManagedShareMirror>>,
  mirrorGeneration: number,
  forceShareScan: boolean,
) {
  if (!forceShareScan) {
    if (hasPendingRescan(proc)) scheduleNextRescanTimer(RESCAN_RETRY_MS);
    return;
  }
  const startupScanDone =
    !readyProbe.scanningShares &&
    readyProbe.sharesReady &&
    !readyProbe.sharesFaulted &&
    !readyProbe.sharesCancelled &&
    readyProbe.sharedFiles === mirror.linked;
  if (startupScanDone) {
    ackedRescanGeneration = Math.max(ackedRescanGeneration, mirrorGeneration);
    await writeSavedShareFingerprint(mirror.fingerprint);
    if (isRunningProc(proc) && !isStopping() && hasPendingRescan(proc)) {
      scheduleNextRescanTimer(RESCAN_RETRY_MS);
    }
    return;
  }
  proc.activeScanGeneration = mirrorGeneration;
  proc.activeScanFingerprint = mirror.fingerprint;
  scheduleNextRescanTimer(RESCAN_RETRY_MS);
}

async function prepareLaunchDirectoriesAndMirror(binary: string, preferredPort?: number) {
  const appDir = slskdAppDir();
  const downloadsDir = slskdDownloadsDir();
  const incompleteDir = slskdIncompleteDir();
  const wwwrootDir = path.join(path.dirname(binary), "wwwroot");
  await Promise.all([
    fsPromises.mkdir(appDir, { recursive: true }),
    fsPromises.mkdir(downloadsDir, { recursive: true }),
    fsPromises.mkdir(incompleteDir, { recursive: true }),
    fsPromises.mkdir(wwwrootDir, { recursive: true }),
  ]);
  if (isStopping()) throw new ManagedSlskdError(503, "Aurral is shutting down.");
  const sharedDirs = await resolveManagedShareDirs(shutdownController.signal);
  const mirrorGeneration = rescanGeneration;
  const mirror = await syncManagedShareMirror({ signal: shutdownController.signal });
  const savedFingerprint = await readSavedShareFingerprint();
  const forceShareScan = mirror.changed || savedFingerprint !== mirror.fingerprint;
  const port = await chooseLocalPort(preferredPort);
  const args = buildManagedSlskdArgs({
    appDir,
    downloadsDir,
    incompleteDir,
    port,
    shareDirs: mirror.shareDirs,
    forceShareScan,
  });
  return {
    sharedDirs,
    mirrorGeneration,
    mirror,
    forceShareScan,
    port,
    url: `http://127.0.0.1:${port}`,
    args,
  };
}

async function launchManagedProcess(config: {
  username: string;
  password: string;
  apiKey: string;
  preferredPort?: number;
  commitMode: LaunchCommitMode;
  version?: string;
}) {
  if (isStopping()) throw new ManagedSlskdError(503, "Aurral is shutting down.");
  const binary = managedSlskdBinaryPath(config.version);
  if ((!config.version && !isManagedSlskdInstalled()) || !isExecutableFile(binary)) {
    runtimeState = "not_installed";
    throw new ManagedSlskdError(400, "Managed slskd is not installed yet.");
  }
  const prep = await prepareLaunchDirectoriesAndMirror(binary, config.preferredPort);
  if (isStopping()) throw new ManagedSlskdError(503, "Aurral is shutting down.");

  runtimeState = "starting";
  runtimeError = null;
  const child = spawn(binary, prep.args, {
    cwd: path.dirname(binary),
    env: {
      ...process.env,
      SLSKD_API_KEY: config.apiKey,
      SLSKD_SLSK_USERNAME: config.username,
      SLSKD_SLSK_PASSWORD: config.password,
      SLSKD_USERNAME: `u_${crypto.randomBytes(8).toString("hex")}`,
      SLSKD_PASSWORD: crypto.randomBytes(24).toString("hex"),
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const proc: RunningProcess = {
    child,
    port: prep.port,
    apiKey: config.apiKey,
    username: config.username,
    password: config.password,
    sharedDirs: prep.sharedDirs,
    mirrorDirs: prep.mirror.shareDirs,
    startedAt: Date.now(),
    tail: "",
    activeScanGeneration: null,
    activeScanFingerprint: null,
    idleNotReadyPolls: 0,
  };
  running = proc;
  const capture = (chunk: Buffer) => {
    proc.tail = (proc.tail + chunk.toString()).slice(-OUTPUT_TAIL_CHARS);
  };
  child.stdout.on("data", capture);
  child.stderr.on("data", capture);

  const spawnErrorRef = { value: null as NodeJS.ErrnoException | null };
  child.on("error", (error: NodeJS.ErrnoException) => {
    spawnErrorRef.value = error;
  });
  const exitState = { committed: false, exitHandled: false };
  const handleExit = createManagedExitHandler(proc, exitState);
  child.once("exit", handleExit);

  const readyProbe = await waitForManagedStartup(proc, prep.url, config.apiKey, spawnErrorRef);
  if (!(await commitManagedLaunchSettings(config, prep.url, prep.port))) return null;

  runtimeState = "running";
  runtimeError = null;
  exitState.committed = true;

  if (hasProcessExited(child)) {
    handleExit(child.exitCode, child.signalCode);
    return null;
  }
  await settleStartupShareScan(
    proc,
    readyProbe,
    prep.mirror,
    prep.mirrorGeneration,
    prep.forceShareScan,
  );
  return isRunningProc(proc) ? { url: prep.url, port: prep.port } : null;
}

function sameStringList(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

const generateManagedApiKey = () => crypto.randomBytes(32).toString("hex");

function resolveManagedApiKeyAndPort(
  slskd: ReturnType<typeof dbOps.getSettings>["integrations"]["slskd"],
) {
  const rawApiKey = slskd?.mode === "managed" ? slskd.apiKey?.trim() : undefined;
  const apiKey = rawApiKey && rawApiKey.length >= 16 ? rawApiKey : generateManagedApiKey();
  const preferredPort =
    typeof slskd?.managedPort === "number" && Number.isInteger(slskd.managedPort)
      ? slskd.managedPort
      : undefined;
  return { apiKey, preferredPort };
}

async function reuseRunningManagedProcess(username: string, password: string) {
  const desiredShares = await resolveManagedShareDirs(shutdownController.signal);
  if (
    !running ||
    running.child.exitCode !== null ||
    running.username !== username ||
    running.password !== password
  ) {
    return false;
  }
  const mirror = await syncManagedShareMirror({ signal: shutdownController.signal });
  if (!sameStringList(running.mirrorDirs, mirror.shareDirs)) return false;
  if (!sameStringList(running.sharedDirs, desiredShares) || mirror.changed) {
    running.sharedDirs = desiredShares;
    scheduleManagedSlskdShareRescan();
  }
  return true;
}

async function resolveManagedSyncTarget() {
  const slskd = dbOps.getSettings().integrations.slskd;
  if (slskd?.mode !== "managed" || slskd.enabled !== true) {
    await stopCurrentProcess();
    runtimeError = null;
    return null;
  }
  if (!isManagedSlskdInstalled()) {
    await stopCurrentProcess();
    runtimeState = "not_installed";
    return null;
  }
  const username = String(slskd.username || "").trim();
  const password = String(slskd.password || "");
  if (!username || !password) {
    await stopCurrentProcess();
    runtimeState = "stopped";
    return null;
  }
  return { slskd, username, password };
}

export async function syncManagedSlskd() {
  if (!isManagedSlskdSupported() || isStopping()) return;
  return serialize(async () => {
    if (isStopping()) return;
    const target = await resolveManagedSyncTarget();
    if (!target) return;
    if (await reuseRunningManagedProcess(target.username, target.password)) return;
    await stopCurrentProcess();
    const { apiKey, preferredPort } = resolveManagedApiKeyAndPort(target.slskd);
    try {
      await launchManagedProcess({
        username: target.username,
        password: target.password,
        apiKey,
        preferredPort,
        commitMode: "sync",
      });
    } catch (error) {
      logger.warn("slskd", "Could not start managed slskd", {
        message: asAppError(error)?.message || String(error),
      });
    }
  });
}

async function waitForManagedLoginSettle(
  url: string,
  apiKey: string,
  keepWaiting: () => boolean = () => true,
) {
  const settleDeadline = Date.now() + LOGIN_SETTLE_MS;
  while (!isStopping() && keepWaiting() && Date.now() < settleDeadline) {
    const probe = await probeLive(url, apiKey);
    if (probe?.connected && probe.loggedIn) break;
    await waitOrAbort(400, shutdownController.signal);
  }
}

async function installManagedBinaryOrRecordError() {
  restartAttempts = 0;
  runtimeState = "installing";
  runtimeError = null;
  try {
    await downloadAndExtractBinary();
  } catch (error) {
    runtimeState = isStopping() ? "stopped" : "error";
    runtimeError = isStopping() ? null : asAppError(error)?.message || String(error);
    throw error;
  }
}

export async function setupManagedSlskd(input: {
  username: unknown;
  password: unknown;
  updateOnly?: boolean;
}) {
  if (!isManagedSlskdSupported()) {
    throw new ManagedSlskdError(400, "Automatic slskd setup is only available in Aurral Desktop.");
  }
  const { username, password } = validateManagedCredentials(input.username, input.password);
  const updateOnly = input.updateOnly === true;
  return serialize(async () => {
    if (isStopping()) throw new ManagedSlskdError(503, "Aurral is shutting down.");
    if (updateOnly) {
      assertManagedModeForMutation();
      if (dbOps.getSettings().integrations.slskd?.enabled !== true) {
        await stopCurrentProcess();
        runtimeError = null;
        updateStoredSlskd({ username, password });
        return getManagedSlskdStatus();
      }
    }
    await stopCurrentProcess();
    await installManagedBinaryOrRecordError();
    const { apiKey, preferredPort } = resolveManagedApiKeyAndPort(
      dbOps.getSettings().integrations.slskd,
    );
    const launched = await launchManagedProcess({
      username,
      password,
      apiKey,
      preferredPort,
      commitMode: updateOnly ? "updateCredentials" : "enable",
    });
    if (!launched) return getManagedSlskdStatus();
    await waitForManagedLoginSettle(launched.url, apiKey);
    return getManagedSlskdStatus();
  });
}

function assertManagedModeForMutation() {
  if (!isManagedSlskdSupported()) {
    throw new ManagedSlskdError(400, "Automatic slskd setup is only available in Aurral Desktop.");
  }
  const existing = dbOps.getSettings().integrations.slskd;
  if (existing?.mode !== "managed") {
    throw new ManagedSlskdError(400, "slskd is not configured in managed mode.");
  }
  return existing;
}

export function rotateManagedSlskdApiKey() {
  return serialize(async () => {
    const slskd = assertManagedModeForMutation();
    if (isStopping()) throw new ManagedSlskdError(503, "Aurral is shutting down.");
    const apiKey = generateManagedApiKey();
    if (!running || !slskd.enabled) {
      if (running) await stopCurrentProcess();
      updateStoredSlskd({ apiKey });
    } else {
      const { username, password, port } = running;
      await stopCurrentProcess();
      await launchManagedProcess({
        username,
        password,
        apiKey,
        preferredPort: port,
        commitMode: "updateCredentials",
      });
    }
    return getManagedSlskdStatus();
  });
}

async function removePendingVersionDir(pendingBinary: string, pendingDir: string) {
  try {
    await fsPromises.rm(pendingBinary, { force: true });
  } catch {
    return;
  }
  await fsPromises.rm(pendingDir, { recursive: true, force: true }).catch(() => undefined);
}

async function rollbackManagedUpdate(params: {
  pendingBinary: string;
  pendingDir: string;
  wasRunning: boolean;
  currentVersion: string | null;
  username: string;
  password: string;
  apiKey: string;
  preferredPort: number | undefined;
}) {
  await removePendingVersionDir(params.pendingBinary, params.pendingDir);
  const after = dbOps.getSettings().integrations.slskd;
  if (
    !params.wasRunning ||
    !params.currentVersion ||
    isStopping() ||
    after?.mode !== "managed" ||
    after.enabled !== true
  ) {
    return;
  }
  await launchManagedProcess({
    username: params.username,
    password: params.password,
    apiKey: params.apiKey,
    preferredPort: params.preferredPort,
    commitMode: "sync",
    version: params.currentVersion,
  }).catch(() => undefined);
}

async function launchAndVerifyUpdatedSlskd(params: {
  latest: SlskdDownloadTarget & { url: string };
  currentVersion: string | null;
  pendingDir: string;
  pendingBinary: string;
  pendingMarker: string;
  wasRunning: boolean;
  username: string;
  password: string;
  apiKey: string;
  preferredPort: number | undefined;
}) {
  const rollback = () => rollbackManagedUpdate(params);
  let launched: { url: string; port: number } | null;
  try {
    launched = await launchManagedProcess({
      username: params.username,
      password: params.password,
      apiKey: params.apiKey,
      preferredPort: params.preferredPort,
      commitMode: "sync",
      version: params.latest.version,
    });
  } catch (error) {
    await rollback();
    throw error;
  }
  if (!launched) {
    await rollback();
    const after = dbOps.getSettings().integrations.slskd;
    if (!isStopping() && after?.mode === "managed" && after.enabled === true) {
      throw new ManagedSlskdError(500, "Updated slskd exited right after starting.");
    }
    return getManagedSlskdStatus();
  }
  const launchedProc = running;
  const isStillRunning = () =>
    launchedProc !== null && isRunningProc(launchedProc) && !hasProcessExited(launchedProc.child);
  await waitForManagedLoginSettle(launched.url, params.apiKey, isStillRunning);
  if (!isStopping() && !isStillRunning()) {
    clearRestartTimer();
    await rollback();
    throw new ManagedSlskdError(500, "Updated slskd exited right after starting.");
  }
  try {
    await fsPromises.rm(params.pendingMarker, { force: true });
  } catch (error) {
    await stopCurrentProcess();
    await rollback();
    throw error;
  }
  await cleanupOldBinVersions(params.latest.version);
  logger.info("slskd", `Updated managed slskd to ${params.latest.version}`, {
    from: params.currentVersion,
    to: params.latest.version,
  });
  return getManagedSlskdStatus();
}

export async function updateManagedSlskd() {
  assertManagedModeForMutation();
  if (String(process.env.AURRAL_MANAGED_SLSKD_BIN || "").trim()) {
    throw new ManagedSlskdError(
      400,
      "Managed slskd binary is overridden by AURRAL_MANAGED_SLSKD_BIN.",
    );
  }
  function requireEnabledManagedUpdateConfig(errorStatus: number, errorMessage: string) {
    const slskd = dbOps.getSettings().integrations.slskd;
    const username = String(slskd?.username || "").trim();
    const password = String(slskd?.password || "");
    if (slskd?.mode !== "managed" || slskd.enabled !== true || !username || !password) {
      throw new ManagedSlskdError(errorStatus, errorMessage);
    }
    return { slskd, username, password };
  }

  async function runSerializedManagedUpdate() {
    assertManagedModeForMutation();
    if (isStopping()) throw new ManagedSlskdError(503, "Aurral is shutting down.");
    const latest = await fetchLatestSlskdRelease();
    dbOps.setJSONSetting(SLSKD_LATEST_RELEASE_SETTING, {
      version: latest.version,
      url: latest.url,
    });
    const currentVersion = installedManagedSlskdVersion();
    if (currentVersion && compareSlskdVersions(latest.version, currentVersion) <= 0) {
      return getManagedSlskdStatus();
    }
    requireEnabledManagedUpdateConfig(400, "Enable managed slskd before updating it.");
    await downloadAndExtractBinary({ ...latest, cleanupOld: false, markPending: true });
    const pendingDir = slskdBinDir(latest.version);
    const pendingBinary = path.join(pendingDir, latest.executable);
    const pendingMarker = path.join(pendingDir, PENDING_VERSION_MARKER);
    const wasRunning = running !== null && running.child.exitCode === null;
    await stopCurrentProcess();

    let enabledConfig: ReturnType<typeof requireEnabledManagedUpdateConfig>;
    try {
      enabledConfig = requireEnabledManagedUpdateConfig(
        409,
        "slskd was disabled before the update finished.",
      );
    } catch (error) {
      await removePendingVersionDir(pendingBinary, pendingDir);
      throw error;
    }
    restartAttempts = 0;
    const { apiKey, preferredPort } = resolveManagedApiKeyAndPort(enabledConfig.slskd);
    return launchAndVerifyUpdatedSlskd({
      latest,
      currentVersion,
      pendingDir,
      pendingBinary,
      pendingMarker,
      wasRunning,
      username: enabledConfig.username,
      password: enabledConfig.password,
      apiKey,
      preferredPort,
    });
  }

  return serialize(runSerializedManagedUpdate);
}

export async function uninstallManagedSlskd() {
  assertManagedModeForMutation();
  return serialize(async () => {
    assertManagedModeForMutation();
    clearRescanTimer();
    ackedRescanGeneration = rescanGeneration;
    await stopCurrentProcess();
    await cleanupVolumeMirrors();
    await fsPromises.rm(slskdRootDir(), { recursive: true, force: true });
    lastKnownSharedFiles = null;
    lastSkippedShareFiles = 0;
    runtimeState = "not_installed";
    runtimeError = null;
    updateStoredSlskd({
      enabled: false,
      mode: undefined,
      url: "",
      apiKey: "",
      username: "",
      password: "",
      managedPort: undefined,
    });
    return getManagedSlskdStatus();
  });
}

export async function switchManagedSlskdToManual() {
  assertManagedModeForMutation();
  return serialize(async () => {
    assertManagedModeForMutation();
    clearRescanTimer();
    ackedRescanGeneration = rescanGeneration;
    await stopCurrentProcess();
    await cleanupVolumeMirrors();
    lastSkippedShareFiles = 0;
    runtimeError = null;
    updateStoredSlskd({
      enabled: false,
      mode: "external",
      url: "",
      apiKey: "",
      username: "",
      password: "",
      managedPort: undefined,
    });
    return getManagedSlskdStatus();
  });
}

export function dismissManagedSlskdPrompt() {
  if (!isManagedSlskdSupported()) {
    throw new ManagedSlskdError(400, "Automatic slskd setup is only available in Aurral Desktop.");
  }
  updateStoredSlskd({ promptDismissed: true });
}

function hasPendingRescan(proc: RunningProcess | null = running) {
  return ackedRescanGeneration < rescanGeneration || proc?.activeScanGeneration != null;
}

async function settleActiveRescan(
  proc: RunningProcess,
  live: NonNullable<Awaited<ReturnType<typeof probeLive>>>,
  idleNotReady: boolean,
): Promise<"continue" | "wait" | "done"> {
  if (proc.activeScanGeneration === null) return "continue";
  if (live.scanningShares) return "wait";
  if (idleNotReady && proc.idleNotReadyPolls === 1) return "wait";
  if (live.sharesFaulted || live.sharesCancelled || !live.sharesReady) {
    proc.activeScanGeneration = null;
    proc.activeScanFingerprint = null;
    return idleNotReady ? "continue" : "wait";
  }
  ackedRescanGeneration = Math.max(ackedRescanGeneration, proc.activeScanGeneration);
  await writeSavedShareFingerprint(proc.activeScanFingerprint);
  proc.activeScanGeneration = null;
  proc.activeScanFingerprint = null;
  return ackedRescanGeneration >= rescanGeneration ? "done" : "continue";
}

async function recordShareRescanProbeOutcome(
  proc: RunningProcess,
  after: NonNullable<Awaited<ReturnType<typeof probeLive>>>,
  targetGen: number,
  mirror: { linked: number; fingerprint: string },
) {
  if (after.sharesFaulted || after.sharesCancelled) return false;
  if (after.scanningShares || !after.sharesReady) {
    proc.activeScanGeneration = targetGen;
    proc.activeScanFingerprint = mirror.fingerprint;
    proc.idleNotReadyPolls = after.scanningShares ? 0 : 1;
    lastRescanAt = Date.now();
    return false;
  }
  if (after.sharedFiles === mirror.linked) {
    ackedRescanGeneration = Math.max(ackedRescanGeneration, targetGen);
    lastRescanAt = Date.now();
    await writeSavedShareFingerprint(mirror.fingerprint);
    return ackedRescanGeneration >= rescanGeneration;
  }
  return false;
}

async function triggerAndCheckShareRescan(proc: RunningProcess, url: string) {
  const targetGen = rescanGeneration;
  const mirror = await syncManagedShareMirror({ signal: shutdownController.signal });
  if (isStopping() || !isRunningProc(proc)) return true;
  if (!sameStringList(proc.mirrorDirs, mirror.shareDirs)) {
    void syncManagedSlskd();
    return true;
  }
  const ok = await fetchSlskdJson(url, proc.apiKey, "/api/v0/shares", "PUT");
  if (isStopping() || !isRunningProc(proc) || !ok) return false;
  const after = await probeLive(url, proc.apiKey);
  if (isStopping() || !isRunningProc(proc) || !after) return false;
  return recordShareRescanProbeOutcome(proc, after, targetGen, mirror);
}

function isLiveShareIdleNotReady(live: NonNullable<Awaited<ReturnType<typeof probeLive>>>) {
  return !live.scanningShares && !live.sharesReady && !live.sharesFaulted && !live.sharesCancelled;
}

function isManagedProcessActive(proc: RunningProcess) {
  return !isStopping() && isRunningProc(proc) && !hasProcessExited(proc.child);
}

async function advanceManagedShareRescan(proc: RunningProcess): Promise<boolean> {
  return serialize(async () => {
    if (!isManagedProcessActive(proc) || !hasPendingRescan(proc)) return true;
    const url = `http://127.0.0.1:${proc.port}`;
    const live = await probeLive(url, proc.apiKey);
    if (isStopping() || !isRunningProc(proc) || !live) return false;
    const idleNotReady = isLiveShareIdleNotReady(live);
    proc.idleNotReadyPolls = idleNotReady ? proc.idleNotReadyPolls + 1 : 0;
    const activeOutcome = await settleActiveRescan(proc, live, idleNotReady);
    if (activeOutcome === "done") return true;
    if (activeOutcome === "wait" || live.scanningShares) return false;
    if (idleNotReady && proc.idleNotReadyPolls === 1) return false;
    return triggerAndCheckShareRescan(proc, url);
  });
}

export async function rescanManagedSlskdShares() {
  assertManagedModeForMutation();
  const proc = running;
  if (!proc || proc.child.exitCode !== null) {
    throw new ManagedSlskdError(400, "Managed slskd is not running.");
  }
  clearRescanTimer();
  rescanGeneration += 1;
  const completed = await advanceManagedShareRescan(proc);
  if (!completed && running === proc && !stopping) {
    scheduleNextRescanTimer(RESCAN_RETRY_MS);
  }
  return getManagedSlskdStatus();
}

export async function pollManagedSlskdRescanForTests() {
  const proc = running;
  if (!proc || proc.child.exitCode !== null) return true;
  return advanceManagedShareRescan(proc);
}

function scheduleNextRescanTimer(delay: number) {
  if (rescanTimer || !running || stopping || !hasPendingRescan()) return;
  rescanTimer = setTimeout(() => {
    rescanTimer = null;
    const proc = running;
    if (!proc || proc.child.exitCode !== null || stopping || !hasPendingRescan(proc)) return;
    void advanceManagedShareRescan(proc)
      .then((completed) => {
        if (!completed && running === proc && !stopping && hasPendingRescan(proc)) {
          scheduleNextRescanTimer(RESCAN_RETRY_MS);
        }
      })
      .catch(() => {
        if (running === proc && !stopping && hasPendingRescan(proc)) {
          scheduleNextRescanTimer(RESCAN_RETRY_MS);
        }
      });
  }, delay);
  rescanTimer.unref();
}

export function scheduleManagedSlskdShareRescan() {
  if (!isManagedSlskdSupported()) return;
  if (process.send && !running) {
    try {
      process.send({ type: "rescan-managed-slskd-shares" });
    } catch {
      // worker ipc closed
    }
    return;
  }
  if (!running || stopping) return;
  rescanGeneration += 1;
  if (rescanTimer) return;
  const elapsed = Date.now() - lastRescanAt;
  const delay =
    lastKnownSharedFiles === 0
      ? EMPTY_LIBRARY_RESCAN_DELAY_MS
      : Math.max(EMPTY_LIBRARY_RESCAN_DELAY_MS, NORMAL_RESCAN_COOLDOWN_MS - elapsed);
  scheduleNextRescanTimer(delay);
}

function resolveManagedSlskdMode(
  slskd: ReturnType<typeof dbOps.getSettings>["integrations"]["slskd"],
  supported: boolean,
): "managed" | "external" {
  if (slskd?.mode === "managed") return "managed";
  if (slskd?.mode === "external" || String(slskd?.url || "").trim()) return "external";
  return supported ? "managed" : "external";
}

function resolveManagedRuntimeState(installed: boolean): ManagedSlskdRuntimeState {
  if (running && running.child.exitCode === null) return "running";
  if (runtimeState === "installing" || runtimeState === "starting" || runtimeState === "error") {
    return runtimeState;
  }
  return installed ? "stopped" : "not_installed";
}

function liveStatusFields(live: Awaited<ReturnType<typeof probeLive>>) {
  return {
    connected: live?.connected ?? false,
    loggedIn: live?.loggedIn ?? false,
    serverState: live?.serverState ?? null,
    sharedFiles: live?.sharedFiles ?? null,
    scanningShares: live?.scanningShares ?? false,
  };
}

function updateStatusFields(availableUpdate: ReturnType<typeof getManagedSlskdAvailableUpdate>) {
  return {
    latestVersion: availableUpdate?.latest ?? null,
    updateAvailable: availableUpdate !== null,
    updateUrl: availableUpdate?.url ?? null,
  };
}

function slskdSettingsStatusFields(
  slskd: ReturnType<typeof dbOps.getSettings>["integrations"]["slskd"],
  supported: boolean,
) {
  return {
    mode: resolveManagedSlskdMode(slskd, supported),
    enabled: slskd?.enabled === true,
    username: String(slskd?.username || "").trim(),
    promptDismissed: slskd?.promptDismissed === true,
  };
}

export async function getManagedSlskdStatus(): Promise<ManagedSlskdStatus> {
  const supported = isManagedSlskdSupported();
  const slskd = dbOps.getSettings().integrations.slskd;
  const installed = supported && isManagedSlskdInstalled();
  const live =
    running && running.child.exitCode === null
      ? await probeLive(`http://127.0.0.1:${running.port}`, running.apiKey)
      : null;
  const installedVersion = installed
    ? (installedManagedSlskdVersion() ?? MANAGED_SLSKD_VERSION)
    : null;

  return {
    supported,
    installed,
    status: resolveManagedRuntimeState(installed),
    version: live?.version ?? installedVersion,
    ...slskdSettingsStatusFields(slskd, supported),
    ...updateStatusFields(getManagedSlskdAvailableUpdate()),
    ...liveStatusFields(live),
    sharedFolders: running ? running.sharedDirs.length : null,
    skippedFiles: lastSkippedShareFiles,
    error: runtimeError,
  };
}

export async function stopManagedSlskd() {
  stopping = true;
  shutdownController.abort();
  clearRestartTimer();
  clearRescanTimer();
  const deadline = Date.now() + STOP_TIMEOUT_MS;
  await stopCurrentProcess(STOP_TIMEOUT_MS);
  const remaining = Math.max(0, deadline - Date.now());
  if (remaining > 0) {
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        transition,
        new Promise<void>((resolve) => {
          waitTimer = setTimeout(resolve, remaining);
        }),
      ]);
    } finally {
      if (waitTimer) clearTimeout(waitTimer);
    }
  }
  await stopCurrentProcess(Math.max(0, deadline - Date.now()));
}

export function resetManagedSlskdForTests() {
  stopping = false;
  shutdownController = new AbortController();
  clearRestartTimer();
  clearRescanTimer();
  rescanGeneration = 0;
  ackedRescanGeneration = 0;
  runtimeState = "stopped";
  runtimeError = null;
  restartAttempts = 0;
  lastRescanAt = 0;
  lastKnownSharedFiles = null;
  lastSkippedShareFiles = 0;
}
