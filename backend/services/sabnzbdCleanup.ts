import fs from "node:fs/promises";
import path from "node:path";
import { isPathInsideRoot, resolveDownloadRoot } from "./downloadPaths.ts";
import { asAppError } from "../../lib/errors.ts";
import { getPathMappings, resolveLocalPath } from "./pathMappings.ts";
import { readOnlyFolderPaths } from "./libraryFolders.ts";

const isPresent = (value: string | null): value is string => Boolean(value);

const realpathOr = (dir: string) => fs.realpath(dir).catch(() => dir);

function safePathParts(value: unknown) {
  const parts = String(value || "").split(/[\\/]/);
  return parts.length > 0 && parts.every((part) => part && part !== "." && part !== "..")
    ? parts
    : [];
}

function isAbsoluteExternalPath(value: unknown) {
  const raw = String(value || "").trim();
  return path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw) || /^\\\\/.test(raw);
}

function appendExternalPath(root: unknown, parts: string[]) {
  const raw = String(root || "").trim();
  const base = raw.replace(/[\\/]+$/, "");
  return `${base || (raw.startsWith("/") ? "/" : "")}${base ? "/" : ""}${parts.join("/")}`;
}

type SabnzbdDirectories = {
  completedPath?: unknown;
  destDir?: unknown;
  categoryDestDir?: unknown;
};

function buildSabnzbdLocalMapper(clientKey: string) {
  const mappings = getPathMappings(clientKey);
  return (value: unknown) => {
    const raw = String(value || "").trim();
    if (!raw) return null;
    const local = resolveLocalPath(raw, mappings);
    return path.isAbsolute(raw) || local !== path.resolve(raw) ? local : null;
  };
}

function resolveConfiguredCategoryDirs(
  categoryDestDir: string,
  rootPaths: string[],
  toLocal: (value: unknown) => string | null,
) {
  if (isAbsoluteExternalPath(categoryDestDir)) {
    return [toLocal(categoryDestDir)].filter(isPresent);
  }
  const parts = safePathParts(categoryDestDir);
  if (!parts.length) return [];
  return rootPaths.map((root) => toLocal(appendExternalPath(root, parts))).filter(isPresent);
}

async function resolveSabnzbdAllowedParents(
  directories: SabnzbdDirectories,
  category: unknown,
  clientName: string,
  toLocal: (value: unknown) => string | null,
) {
  const rootPaths = [directories.completedPath, directories.destDir]
    .map((root) => String(root || "").trim())
    .filter(Boolean);
  const roots = rootPaths.map(toLocal).filter(isPresent);
  const categoryDestDir = String(directories.categoryDestDir || "").trim();
  if (categoryDestDir.endsWith("*")) {
    throw new Error(
      `${clientName}'s category folder ends in *, so its downloads share one folder that Aurral leaves alone`,
    );
  }
  const configuredCategoryDirs = resolveConfiguredCategoryDirs(categoryDestDir, rootPaths, toLocal);
  const categoryParts = safePathParts(category);
  const defaultCategoryDirs = categoryParts.length
    ? rootPaths.map((root) => toLocal(appendExternalPath(root, categoryParts))).filter(isPresent)
    : [];
  return Promise.all([...roots, ...configuredCategoryDirs, ...defaultCategoryDirs].map(realpathOr));
}

async function locateSabnzbdJobFolder({
  target,
  parents,
  hasCategoryDestDir,
  clientName,
}: {
  target: string;
  parents: string[];
  hasCategoryDestDir: boolean;
  clientName: string;
}) {
  const outside = () =>
    new Error(`${clientName} download folder is not inside ${clientName}'s completed folders`);
  const below: string[] = [];
  let download = target;
  let completedFolder = await fs.realpath(path.dirname(download));
  while (!parents.includes(completedFolder)) {
    const parent = path.dirname(download);
    if (
      parent === download ||
      !hasCategoryDestDir ||
      (await fs.lstat(parent)).isSymbolicLink() ||
      (await fs.readdir(parent)).length !== 1
    ) {
      throw outside();
    }
    below.unshift(path.basename(download));
    download = parent;
    completedFolder = await fs.realpath(path.dirname(download));
  }
  return { download, below, realTarget: path.join(completedFolder, path.basename(download)) };
}

async function assertNotOverlappingLibrary(realTarget: string, clientName: string) {
  const libraries = [resolveDownloadRoot(), ...readOnlyFolderPaths()];
  for (const library of await Promise.all(
    libraries.map((root) => realpathOr(path.resolve(root))),
  )) {
    if (
      library === realTarget ||
      isPathInsideRoot(library, realTarget) ||
      isPathInsideRoot(realTarget, library)
    ) {
      throw new Error(`${clientName} download folder overlaps a music library`);
    }
  }
}

function assertSafeAncestryMatch({
  below,
  download,
  jobName,
  otherStorages,
  toLocal,
  clientName,
}: {
  below: string[];
  download: string;
  jobName: string;
  otherStorages: string[];
  toLocal: (value: unknown) => string | null;
  clientName: string;
}) {
  if (!below.length) return;
  const folderName = path.basename(download);
  const suffix = folderName.slice(jobName.length);
  const namedForJob =
    Boolean(jobName) && folderName.startsWith(jobName) && /^(\.\d+)?$/.test(suffix);
  if (!namedForJob) {
    throw new Error(
      `${clientName} download folder is not inside ${clientName}'s completed folders`,
    );
  }
  const holdsAnother = otherStorages.some((other) => {
    const local = toLocal(other);
    return local !== null && (local === download || isPathInsideRoot(local, download));
  });
  if (holdsAnother) {
    throw new Error(`${clientName} download folder holds another download`);
  }
}

export async function removeSabnzbdDownloadFolder(
  historyItem: { storage?: string | null; name?: string | null } | null | undefined,
  directories: SabnzbdDirectories,
  category: unknown,
  client: { key: string; name: string },
  otherStorages: string[] = [],
) {
  const storage = String(historyItem?.storage || "").trim();
  if (!storage) return;

  const toLocal = buildSabnzbdLocalMapper(client.key);
  const target = toLocal(storage);
  if (!target) throw new Error(`${client.name} download folder is missing or unmapped`);

  const stat = await fs.lstat(target).catch((error) => {
    if (asAppError(error)?.code === "ENOENT") return null;
    throw error;
  });
  if (!stat) return;

  const parents = await resolveSabnzbdAllowedParents(directories, category, client.name, toLocal);
  // SABnzbd reports a download that holds a single file or folder by that item's path,
  // so the download is the ancestor named for the job, with nothing else on the way up.
  // Without the category folder there is no telling a job folder from a shared one.
  const { download, below, realTarget } = await locateSabnzbdJobFolder({
    target,
    parents,
    hasCategoryDestDir: typeof directories.categoryDestDir === "string",
    clientName: client.name,
  });
  assertSafeAncestryMatch({
    below,
    download,
    jobName: String(historyItem?.name || "").trim(),
    otherStorages,
    toLocal,
    clientName: client.name,
  });
  if (parents.includes(realTarget)) {
    throw new Error(
      `${client.name} download folder is not inside ${client.name}'s completed folders`,
    );
  }
  if (!(await fs.lstat(realTarget)).isDirectory()) {
    throw new Error(`${client.name} download folder is not a directory`);
  }

  await assertNotOverlappingLibrary(realTarget, client.name);

  // Only what SABnzbd reported goes recursively, so a file that lands beside it survives.
  await fs.rm(path.join(realTarget, ...below), { recursive: true, force: true });
  while (below.pop()) await fs.rmdir(path.join(realTarget, ...below));
}
