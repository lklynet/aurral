import fs from "node:fs/promises";
import path from "node:path";
import { asAppError } from "../../lib/errors.ts";
import { isPathInsideRoot, resolveDownloadRoot } from "./downloadPaths.ts";
import { readOnlyFolderPaths } from "./libraryFolders.ts";
import { getPathMappings, resolveLocalPath } from "./pathMappings.ts";
import type { NzbgetClient } from "./nzbgetClient.ts";

const isPresent = (value: string | null): value is string => Boolean(value);
const realpathOr = (dir: string) => fs.realpath(dir).catch(() => dir);

function safePathParts(value: unknown) {
  const parts = String(value || "").split(/[\\/]/);
  return parts.length > 0 && parts.every((part) => part && part !== "." && part !== "..")
    ? parts
    : [];
}

function buildExternalLocalMapper(clientKey: string) {
  const mappings = getPathMappings(clientKey);
  return (value: unknown) => {
    const raw = String(value || "").trim();
    if (!raw) return null;
    const local = resolveLocalPath(raw, mappings);
    // An unmapped Windows path would otherwise land under the app folder.
    return path.isAbsolute(raw) || local !== path.resolve(raw) ? local : null;
  };
}

function lstatIfExists(target: string) {
  return fs.lstat(target).catch((error: unknown) => {
    if (asAppError(error)?.code === "ENOENT") return null;
    throw error;
  });
}

function resolveLibraryRealpaths() {
  return Promise.all(
    [resolveDownloadRoot(), ...readOnlyFolderPaths()].map((root) => realpathOr(path.resolve(root))),
  );
}

function assertNotOverlappingLibraries(
  realTarget: string,
  libraries: string[],
  clientName: string,
) {
  for (const library of libraries) {
    if (
      library === realTarget ||
      isPathInsideRoot(library, realTarget) ||
      isPathInsideRoot(realTarget, library)
    ) {
      throw new Error(`${clientName} download folder overlaps a music library`);
    }
  }
}

type NzbgetHistoryItem = {
  DestDir?: string | null;
  FinalDir?: string | null;
  Status?: string | null;
};
export const isFailedNzbgetJob = (item: NzbgetHistoryItem | null | undefined) =>
  String(item?.Status || "").startsWith("FAILURE");
type NzbgetDownloadDirectories = Partial<
  Awaited<ReturnType<NzbgetClient["getDownloadDirectories"]>>
>;

function resolveNzbgetCleanupFolders(
  historyItem: NzbgetHistoryItem | null | undefined,
  toLocal: (value: unknown) => string | null,
) {
  if (!String(historyItem?.DestDir || "").trim()) return [];
  const target = toLocal(historyItem?.DestDir);
  if (!target) throw new Error("NZBGet download folder is missing or unmapped");
  const folders = [target];
  const rawFinalDir = String(historyItem?.FinalDir || "").trim();
  if (!rawFinalDir) return folders;
  const finalDir = toLocal(rawFinalDir);
  if (finalDir === target) return folders;
  if (!isFailedNzbgetJob(historyItem)) {
    throw new Error("A post-processing script moved the NZBGet download");
  }
  if (!finalDir) throw new Error("NZBGet download folder is missing or unmapped");
  folders.push(finalDir);
  return folders;
}

async function resolveNzbgetAllowedParents(
  directories: NzbgetDownloadDirectories,
  category: string | null | undefined,
  toLocal: (value: unknown) => string | null,
) {
  const roots = [directories.completedPath, directories.categoryDestDir, directories.destDir]
    .map(toLocal)
    .filter(isPresent);
  const categoryParts = safePathParts(category);
  const categoryDirs = categoryParts.length
    ? roots.map((root) => path.join(root, ...categoryParts))
    : [];
  return Promise.all(
    [...roots, ...categoryDirs, toLocal(directories.interDir)].filter(isPresent).map(realpathOr),
  );
}

async function validateNzbgetFolder(folder: string, parents: string[], libraries: string[]) {
  const stat = await lstatIfExists(folder);
  if (!stat) return null;
  if (!stat.isDirectory()) throw new Error("NZBGet download folder is not a directory");
  const realTarget = path.join(await fs.realpath(path.dirname(folder)), path.basename(folder));
  if (!parents.includes(path.dirname(realTarget)) || parents.includes(realTarget)) {
    throw new Error("NZBGet download folder is not inside NZBGet's download folders");
  }
  assertNotOverlappingLibraries(realTarget, libraries, "NZBGet");
  return realTarget;
}

// NZBGet cannot delete a finished download, so Aurral removes the folder that
// NZBGet created for the job (DestDir, plus FinalDir for a failed unpack).
export async function removeNzbgetDownloadFolder(
  historyItem: NzbgetHistoryItem | null | undefined,
  directories: NzbgetDownloadDirectories,
  category: string | null | undefined,
) {
  const toLocal = buildExternalLocalMapper("nzbget");
  const folders = resolveNzbgetCleanupFolders(historyItem, toLocal);
  if (folders.length === 0) return;

  const parents = await resolveNzbgetAllowedParents(directories, category, toLocal);
  const libraries = await resolveLibraryRealpaths();
  const checked: string[] = [];
  for (const folder of folders) {
    const realTarget = await validateNzbgetFolder(folder, parents, libraries);
    if (realTarget) checked.push(realTarget);
  }
  for (const realTarget of checked) {
    await fs.rm(realTarget, { recursive: true, force: true });
  }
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
  const [completed, configured, defaults] = await Promise.all([
    Promise.all(roots.map(realpathOr)),
    Promise.all(configuredCategoryDirs.map(realpathOr)),
    Promise.all(defaultCategoryDirs.map(realpathOr)),
  ]);
  return {
    parents: [...completed, ...configured, ...defaults],
    categoryParents: configured.filter((dir) => !completed.includes(dir)),
  };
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

async function removeSabnzbdStorage({
  realTarget,
  below,
  categoryParents,
  status,
  otherStorages,
  toLocal,
  client,
}: {
  realTarget: string;
  below: string[];
  categoryParents: string[];
  status?: string | null;
  otherStorages: string[];
  toLocal: (value: unknown) => string | null;
  client: { key: string; name: string };
}) {
  const entry = await fs.lstat(realTarget);
  const singleFile =
    entry.isFile() &&
    client.key === "sabnzbd" &&
    status === "Completed" &&
    categoryParents.includes(path.dirname(realTarget));
  if (!entry.isDirectory() && !singleFile) {
    throw new Error(`${client.name} download folder is not a directory`);
  }
  assertNotOverlappingLibraries(realTarget, await resolveLibraryRealpaths(), client.name);
  if (singleFile) {
    const others = await Promise.all(otherStorages.map(toLocal).filter(isPresent).map(realpathOr));
    if (others.some((other) => other === realTarget || isPathInsideRoot(realTarget, other))) {
      throw new Error(`${client.name} download file belongs to another download`);
    }
    await fs.unlink(realTarget);
    return;
  }

  // Only what SABnzbd reported goes recursively, so a file that lands beside it survives.
  await fs.rm(path.join(realTarget, ...below), { recursive: true, force: true });
  while (below.pop()) await fs.rmdir(path.join(realTarget, ...below));
}

async function checkMissingSabnzbdStorage(
  target: string,
  parents: string[],
  client: string,
  status?: string | null,
) {
  if (client !== "sabnzbd" || status !== "Completed") return;
  // A reachable download root does not imply its separately mounted category is reachable.
  const [parent] = parents
    .filter((candidate) => isPathInsideRoot(target, candidate))
    .sort((a, b) => b.length - a.length);
  if (!parent || !(await lstatIfExists(parent))?.isDirectory())
    throw new Error("SABnzbd completed download path is unavailable");
}

export async function removeSabnzbdDownloadFolder(
  historyItem:
    | { storage?: string | null; name?: string | null; status?: string | null }
    | null
    | undefined,
  directories: SabnzbdDirectories,
  category: unknown,
  client: { key: string; name: string },
  otherStorages: string[] = [],
) {
  const { storage: reportedStorage, name, status } = historyItem ?? {};
  const storage = String(reportedStorage || "").trim();
  if (!storage) return;

  const toLocal = buildExternalLocalMapper(client.key);
  const target = toLocal(storage);
  if (!target) throw new Error(`${client.name} download folder is missing or unmapped`);

  const { parents, categoryParents } = await resolveSabnzbdAllowedParents(
    directories,
    category,
    client.name,
    toLocal,
  );
  if (!(await lstatIfExists(target))) {
    await checkMissingSabnzbdStorage(target, parents, client.key, status);
    return;
  }
  const { download, below, realTarget } = await locateSabnzbdJobFolder({
    target,
    parents,
    hasCategoryDestDir: typeof directories.categoryDestDir === "string",
    clientName: client.name,
  });
  assertSafeAncestryMatch({
    below,
    download,
    jobName: String(name || "").trim(),
    otherStorages,
    toLocal,
    clientName: client.name,
  });
  if (parents.includes(realTarget)) {
    throw new Error(
      `${client.name} download folder is not inside ${client.name}'s completed folders`,
    );
  }
  await removeSabnzbdStorage({
    realTarget,
    below,
    categoryParents,
    status,
    otherStorages,
    toLocal,
    client,
  });
}
