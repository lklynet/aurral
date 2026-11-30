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

export async function removeSabnzbdDownloadFolder(
  historyItem: { storage?: string | null; name?: string | null } | null | undefined,
  directories: SabnzbdDirectories,
  category: unknown,
  client: { key: string; name: string },
  otherStorages: string[] = [],
) {
  const storage = String(historyItem?.storage || "").trim();
  if (!storage) return;

  const mappings = getPathMappings(client.key);
  const toLocal = (value: unknown) => {
    const raw = String(value || "").trim();
    if (!raw) return null;
    const local = resolveLocalPath(raw, mappings);
    return path.isAbsolute(raw) || local !== path.resolve(raw) ? local : null;
  };
  const target = toLocal(storage);
  if (!target) throw new Error(`${client.name} download folder is missing or unmapped`);

  const stat = await fs.lstat(target).catch((error) => {
    if (asAppError(error)?.code === "ENOENT") return null;
    throw error;
  });
  if (!stat) return;

  const rootPaths = [directories.completedPath, directories.destDir]
    .map((root) => String(root || "").trim())
    .filter(Boolean);
  const roots = rootPaths.map(toLocal).filter(isPresent);
  const categoryDestDir = String(directories.categoryDestDir || "").trim();
  if (categoryDestDir.endsWith("*")) {
    throw new Error(
      `${client.name}'s category folder ends in *, so its downloads share one folder that Aurral leaves alone`,
    );
  }
  const categoryDestParts = safePathParts(categoryDestDir);
  const configuredCategoryDirs = isAbsoluteExternalPath(categoryDestDir)
    ? [toLocal(categoryDestDir)].filter(isPresent)
    : categoryDestParts.length
      ? rootPaths
          .map((root) => toLocal(appendExternalPath(root, categoryDestParts)))
          .filter(isPresent)
      : [];
  const categoryParts = safePathParts(category);
  const defaultCategoryDirs = categoryParts.length
    ? rootPaths.map((root) => toLocal(appendExternalPath(root, categoryParts))).filter(isPresent)
    : [];
  const parents = await Promise.all(
    [...roots, ...configuredCategoryDirs, ...defaultCategoryDirs].map(realpathOr),
  );
  const outside = () =>
    new Error(`${client.name} download folder is not inside ${client.name}'s completed folders`);
  // SABnzbd reports a download that holds a single file or folder by that item's path,
  // so the download is the ancestor named for the job, with nothing else on the way up.
  // Without the category folder there is no telling a job folder from a shared one.
  const below: string[] = [];
  let download = target;
  let completedFolder = await fs.realpath(path.dirname(download));
  while (!parents.includes(completedFolder)) {
    const parent = path.dirname(download);
    if (
      parent === download ||
      typeof directories.categoryDestDir !== "string" ||
      (await fs.lstat(parent)).isSymbolicLink() ||
      (await fs.readdir(parent)).length !== 1
    ) {
      throw outside();
    }
    below.unshift(path.basename(download));
    download = parent;
    completedFolder = await fs.realpath(path.dirname(download));
  }
  const realTarget = path.join(completedFolder, path.basename(download));
  const name = String(historyItem?.name || "").trim();
  const suffix = path.basename(download).slice(name.length);
  const namedForJob =
    Boolean(name) && path.basename(download).startsWith(name) && /^(\.\d+)?$/.test(suffix);
  if (below.length && !namedForJob) throw outside();
  const holdsAnother = otherStorages.some((other) => {
    const local = toLocal(other);
    return local !== null && (local === download || isPathInsideRoot(local, download));
  });
  if (below.length && holdsAnother) {
    throw new Error(`${client.name} download folder holds another download`);
  }
  if (parents.includes(realTarget)) throw outside();
  if (!(await fs.lstat(realTarget)).isDirectory()) {
    throw new Error(`${client.name} download folder is not a directory`);
  }

  const libraries = [resolveDownloadRoot(), ...readOnlyFolderPaths()];
  for (const library of await Promise.all(
    libraries.map((root) => realpathOr(path.resolve(root))),
  )) {
    if (
      library === realTarget ||
      isPathInsideRoot(library, realTarget) ||
      isPathInsideRoot(realTarget, library)
    ) {
      throw new Error(`${client.name} download folder overlaps a music library`);
    }
  }

  // Only what SABnzbd reported goes recursively, so a file that lands beside it survives.
  await fs.rm(path.join(realTarget, ...below), { recursive: true, force: true });
  while (below.pop()) await fs.rmdir(path.join(realTarget, ...below));
}
