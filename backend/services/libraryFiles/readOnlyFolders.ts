import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { db } from "../../config/db-sqlite.ts";
import { resolveDownloadRoot } from "../downloadPaths.ts";
import { enqueueSystemTask } from "../jobs/systemTasks.ts";
import { isPathWithin, readOnlyFolderPaths, saveReadOnlyFolderPaths } from "../libraryFolders.ts";
import { isLibraryScanActive, scheduleLibraryScan } from "../libraryScanWorker.ts";

export class ReadOnlyFolderError extends Error {
  declare code: "READ_ONLY_FOLDER_INVALID";

  constructor(message: string) {
    super(message);
    this.code = "READ_ONLY_FOLDER_INVALID";
  }
}

const realPath = (value: string) => fs.realpath(value).catch(() => path.resolve(value));

function assertNoFolderOverlap(folder: string, downloadRoot: string) {
  if (isPathWithin(downloadRoot, folder)) {
    throw new ReadOnlyFolderError(
      "This folder is in the Library folder, which Aurral manages. Choose a folder outside it.",
    );
  }
  if (isPathWithin(folder, downloadRoot)) {
    throw new ReadOnlyFolderError(
      "The Library folder is inside this folder. Choose a folder that does not contain it.",
    );
  }
  for (const existing of readOnlyFolderPaths()) {
    if (existing === folder) throw new ReadOnlyFolderError("This folder is already in the list.");
    if (isPathWithin(existing, folder) || isPathWithin(folder, existing)) {
      throw new ReadOnlyFolderError(
        `This folder overlaps ${existing}, which is already in the list.`,
      );
    }
  }
}

async function resolveNewFolder(requested: unknown) {
  const value = String(requested || "").trim();
  if (!value || !path.isAbsolute(value)) {
    throw new ReadOnlyFolderError("Enter the full path of the folder.");
  }
  const stat = await fs.stat(value).catch(() => null);
  if (!stat) throw new ReadOnlyFolderError("The folder does not exist, or Aurral cannot see it.");
  if (!stat.isDirectory()) throw new ReadOnlyFolderError("Choose a folder, not a file.");
  try {
    await fs.access(value, fsConstants.R_OK | fsConstants.X_OK);
  } catch {
    throw new ReadOnlyFolderError("Aurral cannot read this folder. Check its permissions.");
  }
  const folder = await fs.realpath(value);
  const downloadRoot = await realPath(resolveDownloadRoot());
  assertNoFolderOverlap(folder, downloadRoot);
  return folder;
}

const countTracksStmt = db
  .prepare<[string, number, string], number>(
    `SELECT COUNT(DISTINCT track_id) FROM library_media_files
   WHERE source = 'readonly' AND available = 1
     AND (path = ? OR substr(path, 1, ?) = ?)`,
  )
  .pluck();

async function describeFolder(folder: string, libraryFolder: string) {
  const prefix = folder.endsWith(path.sep) ? folder : `${folder}${path.sep}`;
  const readable = await fs.access(folder, fsConstants.R_OK | fsConstants.X_OK).then(
    () => true,
    () => false,
  );
  return {
    path: folder,
    readable,
    insideLibraryFolder: isPathWithin(libraryFolder, folder),
    tracks: countTracksStmt.get(folder, prefix.length, prefix) ?? 0,
  };
}

export async function describeReadOnlyFolders() {
  const libraryFolder = resolveDownloadRoot();
  return {
    folders: await Promise.all(
      readOnlyFolderPaths().map((folder) => describeFolder(folder, libraryFolder)),
    ),
    scanning: isLibraryScanActive(),
  };
}

async function applyFolderChange(folders: string[], changedPaths: string[] | null) {
  saveReadOnlyFolderPaths(folders);
  scheduleLibraryScan({ includeReadOnly: true, changedPaths });
  const { refreshLibraryFileWatcher } = await import("../libraryFileWatcher.ts");
  await refreshLibraryFileWatcher();
  void import("../managedSlskd.ts")
    .then(({ syncManagedSlskd }) => syncManagedSlskd())
    .catch(() => undefined);
}

export async function addReadOnlyFolder(requested: unknown) {
  const folder = await resolveNewFolder(requested);
  await applyFolderChange([...readOnlyFolderPaths(), folder], [folder]);
  return describeReadOnlyFolders();
}

export async function removeReadOnlyFolder(requested: unknown) {
  const folder = path.resolve(String(requested || "").trim() || "/");
  const folders = readOnlyFolderPaths();
  if (!folders.includes(folder)) {
    throw new ReadOnlyFolderError("This folder is not in the list.");
  }
  // Its files leave the Library when a scan of every folder finds no root for them.
  await applyFolderChange(
    folders.filter((entry) => entry !== folder),
    null,
  );
  enqueueSystemTask({ kind: "read-only-folder-release", folders: [folder] });
  return describeReadOnlyFolders();
}
