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
  "yt-dlp",
]);

const isServerStateEntry = (name: string) =>
  SERVER_STATE_DIRS.has(name) ||
  name === "aurral.db" ||
  name.startsWith("aurral.db-") ||
  name.startsWith("aurral.db.") ||
  name === ".backup-snapshot.db" ||
  name.startsWith("before-restore-");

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
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

export function removeLocalServerData(
  userData: string,
  dataDir: string,
  preservePaths: readonly string[] = [],
) {
  const resolvedRoot = path.resolve(userData);
  const resolvedData = path.resolve(dataDir);
  if (
    resolvedData === resolvedRoot ||
    !resolvedData.startsWith(`${resolvedRoot}${path.sep}`) ||
    path.basename(resolvedData) !== "server"
  ) {
    throw new Error(`Refusing to remove unexpected server data path: ${resolvedData}`);
  }
  if (!fs.existsSync(resolvedData)) return;

  const protectedPaths = preservePaths
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map(canonicalPath);

  for (const entry of fs.readdirSync(resolvedData)) {
    if (!isServerStateEntry(entry)) continue;
    const entryPath = canonicalPath(path.join(resolvedData, entry));
    if (protectedPaths.some((protectedPath) => isSameOrWithin(protectedPath, entryPath))) {
      continue;
    }
    fs.rmSync(path.join(resolvedData, entry), { recursive: true, force: true });
  }

  if (fs.readdirSync(resolvedData).length === 0) {
    fs.rmdirSync(resolvedData);
  }
}
