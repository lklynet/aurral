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
  if (!String(historyItem?.DestDir || "").trim()) return;
  const mappings = getPathMappings("nzbget");
  const toLocal = (value: string | null | undefined) => {
    const raw = String(value || "").trim();
    if (!raw) return null;
    const local = resolveLocalPath(raw, mappings);
    // An unmapped Windows path would otherwise land under the app folder.
    return path.isAbsolute(raw) || local !== path.resolve(raw) ? local : null;
  };
  const target = toLocal(historyItem?.DestDir);
  if (!target) throw new Error("NZBGet download folder is missing or unmapped");
  const failed = isFailedNzbgetJob(historyItem);
  const folders = [target];
  if (String(historyItem?.FinalDir || "").trim()) {
    const finalDir = toLocal(historyItem!.FinalDir);
    if (finalDir !== target) {
      if (!failed) throw new Error("A post-processing script moved the NZBGet download");
      if (!finalDir) throw new Error("NZBGet download folder is missing or unmapped");
      folders.push(finalDir);
    }
  }

  const roots = [directories.completedPath, directories.categoryDestDir, directories.destDir]
    .map(toLocal)
    .filter((root): root is string => Boolean(root));
  // NZBGet nests a category such as "music/aurral", but ".." must not widen
  // the folders that cleanup accepts.
  const categoryParts = String(category || "").split(/[\\/]/);
  const categoryDirs = categoryParts.every((part) => part && part !== "." && part !== "..")
    ? roots.map((root) => path.join(root, ...categoryParts))
    : [];
  const parents = await Promise.all(
    [...roots, ...categoryDirs, toLocal(directories.interDir)]
      .filter((dir): dir is string => Boolean(dir))
      .map(realpathOr),
  );
  const libraries = await Promise.all(
    [resolveDownloadRoot(), ...readOnlyFolderPaths()].map((root) => realpathOr(path.resolve(root))),
  );

  const checked: string[] = [];
  for (const folder of folders) {
    const stat = await fs.lstat(folder).catch((error: unknown) => {
      if (asAppError(error)?.code === "ENOENT") return null;
      throw error;
    });
    if (!stat) continue;
    if (!stat.isDirectory()) throw new Error("NZBGet download folder is not a directory");
    const realTarget = path.join(await fs.realpath(path.dirname(folder)), path.basename(folder));
    if (!parents.includes(path.dirname(realTarget)) || parents.includes(realTarget)) {
      throw new Error("NZBGet download folder is not inside NZBGet's download folders");
    }
    for (const library of libraries) {
      if (
        library === realTarget ||
        isPathInsideRoot(library, realTarget) ||
        isPathInsideRoot(realTarget, library)
      ) {
        throw new Error("NZBGet download folder overlaps a music library");
      }
    }
    checked.push(realTarget);
  }
  for (const realTarget of checked) await fs.rm(realTarget, { recursive: true, force: true });
}
