import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { asAppError } from "../../lib/errors.ts";
import { resolveAurralDataDir } from "../config/data-dir.ts";
import { logger } from "./logger.ts";

const RELEASES_URL = "https://github.com/yt-dlp/yt-dlp/releases";
const VERSION = /^\d+(?:\.\d+)+$/u;
const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;
const VERSION_TIMEOUT_MS = 60 * 1000;
const runFile = promisify(execFile);

// The release file that this install's yt-dlp came from. Where Aurral brings no
// yt-dlp of its own, the one on PATH is the admin's to update.
const releaseAsset = () => String(process.env.AURRAL_YTDLP_ASSET || "").trim();

const updatesFolder = () => path.join(resolveAurralDataDir(), "yt-dlp");
const binaryOf = (version: string) => path.join(updatesFolder(), version, "yt-dlp");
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
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const newestUpdate = () => updatedVersions().find((version) => isExecutable(binaryOf(version)));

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
    const binary = path.join(staged, "yt-dlp");
    await fsPromises.writeFile(binary, file, { mode: 0o755 });
    const reported = await reportedVersion(binary);
    if (reported !== version) throw new Error(`yt-dlp ${version} says it is ${reported}`);
    await fsPromises.mkdir(path.dirname(binaryOf(version)), { recursive: true });
    await fsPromises.rename(binary, binaryOf(version));
  } finally {
    await fsPromises.rm(staged, { recursive: true, force: true });
  }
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
  if (replaced && isExecutable(binaryOf(replaced)))
    await fsPromises.chmod(binaryOf(replaced), 0o644);
  for (const version of unused)
    await fsPromises.rm(path.dirname(binaryOf(version)), { recursive: true, force: true });
  try {
    const latest = await latestVersion();
    if (compareVersions(latest, current) <= 0) return;
    await install(latest, asset);
    logger.info("ytdlp", "Updated yt-dlp", { from: current, to: latest });
  } catch (error) {
    logger.info("ytdlp", "Could not update yt-dlp", {
      current,
      error: asAppError(error)?.message || String(error),
    });
  }
}
