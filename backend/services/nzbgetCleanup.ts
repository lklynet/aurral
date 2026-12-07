import fs from "node:fs/promises";
import path from "node:path";
import { isPathInsideRoot, resolveDownloadRoot } from "./downloadPaths.ts";
import { getPathMappings, resolveLocalPath } from "./pathMappings.ts";
import { readOnlyFolderPaths } from "./libraryFolders.ts";
import type { NzbgetClient } from "./nzbgetClient.ts";
import { asAppError } from "../../lib/errors.ts";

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

const realpathOr = (dir: string) => fs.realpath(dir).catch(() => dir);

function buildNzbgetLocalMapper() {
  const mappings = getPathMappings("nzbget");
  return (value: string | null | undefined) => {
    const raw = String(value || "").trim();
    if (!raw) return null;
    const local = resolveLocalPath(raw, mappings);
    // An unmapped Windows path would otherwise land under the app folder.
    return path.isAbsolute(raw) || local !== path.resolve(raw) ? local : null;
  };
}

function resolveNzbgetCleanupFolders(
  historyItem: NzbgetHistoryItem | null | undefined,
  toLocal: (value: string | null | undefined) => string | null,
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
  toLocal: (value: string | null | undefined) => string | null,
) {
  const roots = [directories.completedPath, directories.categoryDestDir, directories.destDir]
    .map(toLocal)
    .filter((root): root is string => Boolean(root));
  // NZBGet nests a category such as "music/aurral", but ".." must not widen
  // the folders that cleanup accepts.
  const categoryParts = String(category || "").split(/[\\/]/);
  const categoryDirs = categoryParts.every((part) => part && part !== "." && part !== "..")
    ? roots.map((root) => path.join(root, ...categoryParts))
    : [];
  return Promise.all(
    [...roots, ...categoryDirs, toLocal(directories.interDir)]
      .filter((dir): dir is string => Boolean(dir))
      .map(realpathOr),
  );
}

function assertNzbgetNotOverlappingLibrary(realTarget: string, libraries: string[]) {
  for (const library of libraries) {
    if (
      library === realTarget ||
      isPathInsideRoot(library, realTarget) ||
      isPathInsideRoot(realTarget, library)
    ) {
      throw new Error("NZBGet download folder overlaps a music library");
    }
  }
}

async function validateNzbgetFolder(folder: string, parents: string[], libraries: string[]) {
  const stat = await fs.lstat(folder).catch((error: unknown) => {
    if (asAppError(error)?.code === "ENOENT") return null;
    throw error;
  });
  if (!stat) return null;
  if (!stat.isDirectory()) throw new Error("NZBGet download folder is not a directory");
  const realTarget = path.join(await fs.realpath(path.dirname(folder)), path.basename(folder));
  if (!parents.includes(path.dirname(realTarget)) || parents.includes(realTarget)) {
    throw new Error("NZBGet download folder is not inside NZBGet's download folders");
  }
  assertNzbgetNotOverlappingLibrary(realTarget, libraries);
  return realTarget;
}

// NZBGet cannot delete a finished download, so Aurral removes the folder that
// NZBGet created for the job. That folder is always a direct child of the
// completed folder (or of the intermediate folder for a failed job). A failed
// job can have two: NZBGet moves what it unpacked into the completed folder
// and reports it as FinalDir, while DestDir stays in the intermediate folder.
// Anything else is refused, so a misreported path cannot reach a shared folder
// or a music library.
export async function removeNzbgetDownloadFolder(
  historyItem: NzbgetHistoryItem | null | undefined,
  directories: NzbgetDownloadDirectories,
  category: string | null | undefined,
) {
  // A download that failed before it started, such as an NZB NZBGet could not
  // fetch, has no folder.
  const toLocal = buildNzbgetLocalMapper();
  const folders = resolveNzbgetCleanupFolders(historyItem, toLocal);
  if (folders.length === 0) return;

  const parents = await resolveNzbgetAllowedParents(directories, category, toLocal);
  const libraries = await Promise.all(
    [resolveDownloadRoot(), ...readOnlyFolderPaths()].map((root) => realpathOr(path.resolve(root))),
  );
  const checked: string[] = [];
  for (const folder of folders) {
    const realTarget = await validateNzbgetFolder(folder, parents, libraries);
    if (realTarget) checked.push(realTarget);
  }
  for (const realTarget of checked) {
    await fs.rm(realTarget, { recursive: true, force: true });
  }
}
