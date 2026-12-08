import fs from "node:fs";
import path from "node:path";

const SERVER_STATE_DIRS = new Set([
  "_staging",
  "browse-covers",
  "custom-artwork",
  "flac-cache",
  "friend-downloads",
  "image-proxy",
  "library-artwork",
  "logs",
  "plugin-data",
  "plugins",
  "restore",
  "share-downloads",
  "slskd",
  "yt-dlp",
]);

const isServerStateFile = (name: string) =>
  name === "aurral.db" ||
  name.startsWith("aurral.db-") ||
  name.startsWith("aurral.db.") ||
  name === "server-owner.sqlite" ||
  name.startsWith("server-owner.sqlite-") ||
  name === ".backup-snapshot.db" ||
  name.startsWith("aurral.pre-job-queue.db") ||
  name.startsWith("aurral.pre-lidarr-conversion.db");

const isServerStateDir = (name: string) =>
  SERVER_STATE_DIRS.has(name) || name.startsWith("before-restore-");

const canonicalPath = (target: string) => {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
};

const isSameOrWithin = (candidate: string, container: string) => {
  const rel = path.relative(container, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

const overlaps = (a: string, b: string) => isSameOrWithin(a, b) || isSameOrWithin(b, a);

function assertSafeServerDataDir(resolvedRoot: string, resolvedData: string) {
  if (
    resolvedData === resolvedRoot ||
    !resolvedData.startsWith(`${resolvedRoot}${path.sep}`) ||
    path.basename(resolvedData) !== "server"
  ) {
    throw new Error(`Refusing to remove unexpected server data path: ${resolvedData}`);
  }
}

function assertSafeRealServerDataDir(resolvedRoot: string, resolvedData: string) {
  const dataStat = fs.lstatSync(resolvedData);
  const realRoot = canonicalPath(resolvedRoot);
  const realData = canonicalPath(resolvedData);
  if (
    dataStat.isSymbolicLink() ||
    !dataStat.isDirectory() ||
    realData === realRoot ||
    !isSameOrWithin(realData, realRoot) ||
    path.basename(realData) !== "server"
  ) {
    throw new Error(`Refusing to remove unexpected server data path: ${resolvedData}`);
  }
}

export function removeLocalServerData(
  userData: string,
  dataDir: string,
  preservePaths: readonly string[] = [],
) {
  const resolvedRoot = path.resolve(userData);
  const resolvedData = path.resolve(dataDir);
  assertSafeServerDataDir(resolvedRoot, resolvedData);
  if (!fs.existsSync(resolvedData)) return;
  assertSafeRealServerDataDir(resolvedRoot, resolvedData);

  const protectedPaths = preservePaths
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map(canonicalPath);

  for (const entry of fs.readdirSync(resolvedData)) {
    const rawPath = path.join(resolvedData, entry);
    const entryIsDir = fs.lstatSync(rawPath).isDirectory();
    if (entryIsDir ? !isServerStateDir(entry) : !isServerStateFile(entry)) continue;
    const entryPath = canonicalPath(rawPath);
    const isProtected = entryIsDir
      ? protectedPaths.some((protectedPath) => overlaps(entryPath, protectedPath))
      : protectedPaths.some((protectedPath) => isSameOrWithin(protectedPath, entryPath));
    if (isProtected) continue;
    fs.rmSync(rawPath, { recursive: entryIsDir, force: true });
  }

  if (fs.readdirSync(resolvedData).length === 0) {
    fs.rmdirSync(resolvedData);
  }
}
