import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { asAppError } from "../../lib/errors.ts";
import { resolveAurralDataDir } from "../config/data-dir.ts";
import { sendWorkerClientRequest } from "./downloadJobs/downloadOwnerClient.ts";
import { logger } from "./logger.ts";
import { extractZipEntry, readZipEntries } from "./zip.ts";

const RELEASES_URL = "https://github.com/yt-dlp/yt-dlp/releases";
const VERSION = /^\d+(?:\.\d+)+$/u;
const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;
const VERSION_TIMEOUT_MS = 60 * 1000;
const REPLACED_MARKER = ".replaced";
const runFile = promisify(execFile);

// The release file that this install's yt-dlp came from. Where Aurral brings no
// yt-dlp of its own, the one on PATH is the admin's to update.
const releaseAsset = () => String(process.env.AURRAL_YTDLP_ASSET || "").trim();

const exeName = () => (process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");
const updatesFolder = () => path.join(resolveAurralDataDir(), "yt-dlp");
const versionFolder = (version: string) => path.join(updatesFolder(), version);
const binaryOf = (version: string) => path.join(versionFolder(version), exeName());
const compareVersions = (left: string, right: string) =>
  left.localeCompare(right, "en", { numeric: true });

function updatedVersions() {
  try {
    return fs
      .readdirSync(updatesFolder())
      .filter((name) => VERSION.test(name))
      .sort((left, right) => compareVersions(right, left));
  } catch {
    return [];
  }
}

const isExecutable = (file: string) => {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (process.platform !== "win32") fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const isUsableVersion = (version: string) =>
  !fs.existsSync(path.join(versionFolder(version), REPLACED_MARKER)) &&
  isExecutable(binaryOf(version));

const newestUpdate = () => updatedVersions().find(isUsableVersion);

export function updatedYtdlp() {
  const version = releaseAsset() && newestUpdate();
  return version ? binaryOf(version) : undefined;
}

async function reportedVersion(binary: string) {
  const { stdout } = await runFile(binary, ["--version"], { timeout: VERSION_TIMEOUT_MS });
  return stdout.trim();
}

async function latestVersion() {
  const response = await fetch(`${RELEASES_URL}/latest`, {
    method: "HEAD",
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const version = response.headers.get("location")?.split("/").at(-1) ?? "";
  if (!VERSION.test(version)) throw new Error(`GitHub answered ${response.status} without one`);
  return version;
}

async function download(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

async function extractZipBundle(zipBuffer: Buffer, staged: string, version: string) {
  const tempZip = path.join(updatesFolder(), `.yt-dlp-${version}.zip`);
  await fsPromises.writeFile(tempZip, zipBuffer);
  try {
    const entries = await readZipEntries(tempZip);
    const stagedRoot = path.resolve(staged);
    for (const entry of entries) {
      const normalized = entry.name.replace(/\\/g, "/").replace(/^\.\//, "");
      if (!normalized || normalized.endsWith("/")) continue;
      const target = path.resolve(stagedRoot, normalized);
      if (target !== stagedRoot && !target.startsWith(`${stagedRoot}${path.sep}`)) {
        throw new Error(`Unexpected path in yt-dlp archive: ${entry.name}`);
      }
      await fsPromises.mkdir(path.dirname(target), { recursive: true });
      await extractZipEntry(tempZip, entry, target, { allowDeflate: true });
    }
    const targetBinary = path.join(stagedRoot, exeName());
    for (const candidate of [exeName(), "yt-dlp_macos", "yt-dlp"]) {
      const candidatePath = path.join(stagedRoot, candidate);
      if (fs.existsSync(candidatePath)) {
        if (candidatePath !== targetBinary) {
          await fsPromises.rename(candidatePath, targetBinary);
        }
        if (process.platform !== "win32") {
          await fsPromises.chmod(targetBinary, 0o755);
        }
        return targetBinary;
      }
    }
    throw new Error(`The yt-dlp archive did not contain ${exeName()}`);
  } finally {
    await fsPromises.rm(tempZip, { force: true }).catch(() => undefined);
  }
}

async function install(version: string, asset: string) {
  const release = `${RELEASES_URL}/download/${version}`;
  const sums = (await download(`${release}/SHA2-256SUMS`)).toString("utf8");
  const file = await download(`${release}/${asset}`);
  const digest = createHash("sha256").update(file).digest("hex");
  if (!sums.split("\n").includes(`${digest}  ${asset}`))
    throw new Error(`The checksum of ${asset} ${version} does not match its release`);
  const staged = path.join(updatesFolder(), "new");
  await fsPromises.rm(staged, { recursive: true, force: true });
  await fsPromises.mkdir(staged, { recursive: true });
  try {
    let binary: string;
    if (asset.endsWith(".zip")) {
      binary = await extractZipBundle(file, staged, version);
    } else {
      binary = path.join(staged, exeName());
      await fsPromises.writeFile(binary, file, { mode: 0o755 });
    }
    const reported = await reportedVersion(binary);
    if (reported !== version) throw new Error(`yt-dlp ${version} says it is ${reported}`);
    const targetDir = versionFolder(version);
    await fsPromises.rm(targetDir, { recursive: true, force: true });
    await fsPromises.rename(staged, targetDir);
  } finally {
    await fsPromises.rm(staged, { recursive: true, force: true });
  }
}

// The main server keeps yt-dlp running, so it switches to the new one before the next song.
function startNewYtdlp() {
  if (!process.env.AURRAL_BACKGROUND_WORKER_GROUP) return;
  void sendWorkerClientRequest("ytdlp:updated", [], 5000).catch(() => undefined);
}

// YouTube changes break yt-dlp between Aurral releases. A running yt-dlp reads
// its own file as it goes, so each version gets its own folder, and the last one
// replaced stays, where new runs cannot use it.
export async function updateYtdlp() {
  const asset = releaseAsset();
  if (!asset) return;
  const bundled = await reportedVersion("yt-dlp").catch(() => "");
  const newest = newestUpdate() ?? "";
  const current = compareVersions(newest, bundled) > 0 ? newest : bundled;
  const [replaced, ...unused] = updatedVersions().filter((version) => version !== current);
  if (replaced && isUsableVersion(replaced)) {
    if (process.platform === "win32") {
      await fsPromises.writeFile(path.join(versionFolder(replaced), REPLACED_MARKER), "");
    } else {
      await fsPromises.chmod(binaryOf(replaced), 0o644);
    }
  }
  for (const version of unused)
    await fsPromises.rm(versionFolder(version), { recursive: true, force: true }).catch(() => {});
  try {
    const latest = await latestVersion();
    if (compareVersions(latest, current) <= 0) return;
    await install(latest, asset);
    logger.info("ytdlp", "Updated yt-dlp", { from: current, to: latest });
    startNewYtdlp();
  } catch (error) {
    logger.info("ytdlp", "Could not update yt-dlp", {
      current,
      error: asAppError(error)?.message || String(error),
    });
  }
}
