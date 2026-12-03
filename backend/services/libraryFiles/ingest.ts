import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { asAppError } from "../../../lib/errors.ts";
import type { IAudioMetadata } from "music-metadata";
import { parseFile } from "../musicMetadata.ts";
import { db } from "../../config/db-sqlite.ts";
import type {
  LibraryAlbumsRow,
  LibraryFileOperationItemsRow,
  LibraryMediaFilesRow,
} from "../../db/rows.ts";
import {
  buildLibraryTrackPath,
  libraryAlbumFolder,
  findLibraryFileVariant,
  isPathInsideRoot,
  libraryPathKey,
  resolveDownloadRoot,
} from "../downloadPaths.ts";
import { AUDIO_EXTENSIONS, buildMetadataRecord } from "../libraryFileScanner.ts";
import { isPathWithin, readOnlyFolderPaths } from "../libraryFolders.ts";
import { getLibraryMediaFile, isSameLibraryName } from "../libraryMediaStore.ts";
import { invalidateLibraryQueryCache } from "../libraryQueryService.ts";
import { logger, safeLogDiagnostic } from "../logger.ts";
import {
  ALBUM_IMAGE_EXTENSIONS,
  LINKED_FOLDER_REASON,
  TRANSFER_MODES,
  filesIdentical,
  isSameFile,
  passesThroughLinkedFolder,
  placeFile,
  probeHardlink,
  removeEmptyDirectories,
  transferSidecars,
} from "./fileTransfer.ts";
import { writeAudioTags } from "../audioTags.ts";
import { rekeyLibraryAlbum } from "../libraryMediaStore.ts";
import { findLibraryTrackAtPath, matchLibraryRecord } from "./libraryMatch.ts";
import {
  SAME_LENGTH_MS,
  type Recording,
  compareQuality,
  differentTracks,
  formatGap,
  readRecording,
} from "./recordings.ts";
import { planTagFill } from "./tagFill.ts";
import {
  addLibraryFileOperationItems,
  deleteLibraryFileOperationItems,
  getLibraryFileOperation,
  type IngestOperation,
  listLibraryFileOperationItems,
  readItemDetails,
  restoreUnremovedDuplicates,
  updateLibraryFileOperation,
  updateLibraryFileOperationItem,
} from "./operationStore.ts";
import { scheduleLibraryScan } from "../libraryScanWorker.ts";

const CHUNK = 200;

type LibraryFileOperation = IngestOperation;
type LibraryFileItem = ReturnType<typeof listLibraryFileOperationItems>[number];
export type FiledItem = LibraryFileItem & { targetPath: string };
type LibraryFileRecord = ReturnType<typeof buildMetadataRecord>;
type LibraryMatch = ReturnType<typeof matchLibraryRecord>;
type TagFillAlbums = NonNullable<Parameters<typeof planTagFill>[1]>;
type TagFillTags = NonNullable<Awaited<ReturnType<typeof planTagFill>>["tags"]>;
type TransferMode = Parameters<typeof placeFile>[2];
type SettledItem = Pick<
  LibraryFileOperationItemsRow,
  "position" | "source_path" | "details_json"
> & {
  target_path: string;
};
type Placed = { item: SettledItem; media: LibraryMediaFilesRow };

export class IngestSourceError extends Error {
  declare code: string;
  constructor(message: string) {
    super(message);
    this.code = "INGEST_SOURCE_INVALID";
  }
}

async function* walkAudioFiles(directory: string): AsyncGenerator<string> {
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    throw new IngestSourceError(
      `Aurral cannot read ${directory}. Give Aurral access to it, or move it out of the folder.`,
    );
  }
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* walkAudioFiles(entryPath);
    else if (entry.isFile() && AUDIO_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
      yield entryPath;
  }
}

const overlaps = (left: string, right: string) =>
  isPathWithin(left, right) || isPathWithin(right, left);

export async function resolveIngestSource(
  sourcePath: unknown,
  { downloadRoot = resolveDownloadRoot() }: { downloadRoot?: string } = {},
) {
  const requested = String(sourcePath || "").trim();
  if (!requested || !path.isAbsolute(requested)) {
    throw new IngestSourceError("Enter the full path of the folder to ingest.");
  }
  const stat = await fs.stat(requested).catch(() => null);
  if (!stat) throw new IngestSourceError("The folder does not exist, or Aurral cannot read it.");
  if (!stat.isDirectory()) throw new IngestSourceError("Choose a folder, not a file.");
  const source = await fs.realpath(requested);
  const root = await fs.realpath(downloadRoot).catch(() => path.resolve(downloadRoot));
  if (isPathWithin(root, source)) {
    throw new IngestSourceError(
      "This folder is already in the Library folder. Use Clean up Library to rename files there.",
    );
  }
  if (isPathWithin(source, root)) {
    throw new IngestSourceError(
      "The Library folder is inside this folder. Choose a folder outside it.",
    );
  }
  return source;
}

export async function checkIngestSource({ sourcePath }: { sourcePath?: unknown } = {}) {
  const downloadRoot = resolveDownloadRoot();
  const source = await resolveIngestSource(sourcePath, { downloadRoot });
  let audioFiles = 0;
  let firstFile = null;
  for await (const filePath of walkAudioFiles(source)) {
    firstFile ||= filePath;
    audioFiles += 1;
  }
  return {
    sourcePath: source,
    downloadRoot: path.resolve(downloadRoot),
    audioFiles,
    hardlink: firstFile
      ? await probeHardlink(firstFile, downloadRoot)
      : { available: false, reason: "The folder has no music files." },
    readOnlyFolder: readOnlyFolderPaths().find((root) => overlaps(root, source)) || null,
  };
}

const MONITOR_CHOICES = new Set<unknown>(["none", "tracks", "albums"]);

export function validateIngestOptions({
  mode,
  monitor,
}: { mode?: unknown; monitor?: unknown } = {}) {
  if (!TRANSFER_MODES.has(mode)) throw new IngestSourceError("Choose Move, Copy, or Hardlink.");
  if (!MONITOR_CHOICES.has(monitor))
    throw new IngestSourceError("Choose None, Tracks, or Albums to monitor.");
}

async function listSourceFiles(operation: LibraryFileOperation) {
  deleteLibraryFileOperationItems(operation.id, ["new"]);
  const files = [];
  for await (const filePath of walkAudioFiles(operation.options.sourcePath)) {
    files.push({ sourcePath: filePath, status: "new" });
    if (files.length >= 500) {
      addLibraryFileOperationItems(operation.id, files.splice(0));
    }
  }
  if (files.length) addLibraryFileOperationItems(operation.id, files);
}

const hasUnknownArtist = (artistName: string) => artistName === "Unknown Artist";
const hasUnknownAlbum = (albumName: string) => albumName === "Unknown Album";
const unknownIdentity = (record: { artistName: string; albumName: string }) =>
  hasUnknownArtist(record.artistName) || hasUnknownAlbum(record.albumName);

function unknownIdentityReason(
  record: { artistName: string; albumName: string },
  triedLookup = false,
) {
  const missingArtist = hasUnknownArtist(record.artistName);
  const missingAlbum = hasUnknownAlbum(record.albumName);
  if (missingArtist && missingAlbum) {
    return "Artist and album unknown. Add tags or use an Artist/Album folder.";
  }
  if (missingAlbum) {
    return triedLookup
      ? "Album unknown and MusicBrainz had no confident match. Add an Album tag or use an Artist/Album folder."
      : "Album unknown. Add an Album tag, use an Artist/Album folder, or enable Fill in missing tags.";
  }
  return "Artist unknown. Add an Artist tag or use an Artist/Album folder.";
}

async function planFill(
  item: LibraryFileItem,
  record: LibraryFileRecord,
  match: LibraryMatch,
  metadata: IAudioMetadata,
  albums: TagFillAlbums,
  recording: Recording,
  {
    allowTrackLookup = false,
    probeWritable = false,
  }: { allowTrackLookup?: boolean; probeWritable?: boolean } = {},
) {
  const durationS = Number(metadata.format?.duration);
  const albumTitleFromFolderWithMbid = Boolean(
    record.albumFromFolder &&
    !match.album &&
    (record.releaseGroupMbid || record.albumMbid || record.releaseTrackMbid || record.trackMbid),
  );
  return planTagFill(
    {
      filePath: item.sourcePath,
      album: {
        releaseGroupMbid: record.releaseGroupMbid || match.album?.release_group_mbid || null,
        releaseMbid: record.albumMbid || match.album?.mbid || null,
        title:
          hasUnknownAlbum(match.albumName) || albumTitleFromFolderWithMbid ? "" : match.albumName,
        year: record.releaseDate || metadata.common?.year || match.album?.release_date || null,
      },
      artist: {
        name: hasUnknownArtist(match.artistName) ? "" : match.artistName,
        mbid: match.artistMbid,
      },
      file: {
        title: record.title,
        trackNumber: record.trackNumber || null,
        discNumber: record.discNumber || null,
        durationMs:
          recording.durationMs ??
          (Number.isFinite(durationS) ? Math.round(durationS * 1000) : null),
      },
      allowTrackLookup,
      requireWritable: false,
      probeWritable,
    },
    albums,
  );
}

const TAKEN_NAME_REASON =
  "A different file already has this name in the Library. Aurral never replaces a file. Rename or remove one of them, then ingest again.";

// Matching tags are not proof: a mistagged demo can claim to be an album
// track. The Library has the same recording only when the lengths agree.
async function compareWithLibrary(source: Recording, candidates: string[], title: string) {
  const copies = await Promise.all(
    candidates.map(async (targetPath) => ({ targetPath, ...(await readRecording(targetPath)) })),
  );
  const measured =
    source.durationMs == null
      ? []
      : copies
          .filter((copy) => copy.durationMs != null)
          .map((copy) => ({ ...copy, gap: source.durationMs! - copy.durationMs! }));
  if (!measured.length) {
    return {
      targetPath: candidates[0],
      reason: `Matches ${title}, but track lengths could not be compared. Check both files.`,
    };
  }
  const same = measured.filter((copy) => Math.abs(copy.gap) <= SAME_LENGTH_MS);
  const [firstSame] = same;
  if (!firstSame) {
    const nearest = measured.reduce((best, copy) =>
      Math.abs(copy.gap) < Math.abs(best.gap) ? copy : best,
    );
    return {
      targetPath: nearest.targetPath,
      reason: `Matches ${title}, but differs by ${formatGap(nearest.gap)}. Check its tags.`,
    };
  }
  const asGood = same.filter((copy) => compareQuality(copy, source) >= 0);
  const [firstGood] = asGood;
  if (!firstGood) {
    return {
      targetPath: firstSame.targetPath,
      reason: `This copy of ${title} is better than the Library's. To replace the Library's copy, remove it and import again.`,
    };
  }
  return {
    targetPath: (asGood.find((copy) => copy.lossless === source.lossless) ?? firstGood).targetPath,
  };
}

const tagText = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim() : null;

const tagNumber = (value: unknown) => {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

const plannedIdentity = (
  record: LibraryFileRecord,
  tags: TagFillTags = {},
  { applyAlbumArtist = false }: { applyAlbumArtist?: boolean } = {},
) => {
  const resolvedAlbumArtist = tagText(tags.albumArtist);
  const resolvedArtist = resolvedAlbumArtist || tagText(tags.artist);
  const resolvedAlbum = tagText(tags.album);
  const useAlbumArtist = applyAlbumArtist && Boolean(resolvedAlbumArtist);
  const planned = {
    ...record,
    artistName:
      (hasUnknownArtist(record.artistName) && resolvedArtist) ||
      (useAlbumArtist && resolvedAlbumArtist) ||
      record.artistName,
    artistMbid:
      (useAlbumArtist ? tagText(tags.albumArtistMbid) : null) ||
      record.artistMbid ||
      tagText(tags.albumArtistMbid) ||
      tagText(tags.artistMbid) ||
      null,
    albumName:
      (hasUnknownAlbum(record.albumName) || record.albumFromFolder) && resolvedAlbum
        ? resolvedAlbum
        : record.albumName,
    trackNumber: record.trackNumber || tagNumber(tags.trackNumber) || 0,
    discNumber: tagNumber(tags.discNumber) || record.discNumber,
    trackMbid: record.trackMbid || tagText(tags.recordingMbid) || null,
    releaseGroupMbid: record.releaseGroupMbid || tagText(tags.releaseGroupMbid) || null,
    albumMbid: record.albumMbid || tagText(tags.releaseMbid) || null,
  };
  const changed = (
    [
      "artistName",
      "artistMbid",
      "albumName",
      "trackNumber",
      "discNumber",
      "trackMbid",
      "releaseGroupMbid",
      "albumMbid",
    ] as const
  ).some((field) => planned[field] !== record[field]);
  return changed ? planned : null;
};

// A source's own tags can miss the Library's copy of its track, such as when
// they number the disc differently. The MusicBrainz IDs the ingest would fill
// in are what the Library scan matches the filed copy by, so the ingest looks
// the track up by them too, whether or not it writes them.
async function placeRecord(
  item: LibraryFileItem,
  record: LibraryFileRecord,
  metadata: IAudioMetadata,
  albums: TagFillAlbums,
  recording: Recording,
  {
    allowTrackLookup = false,
    fillTags = false,
  }: { allowTrackLookup?: boolean; fillTags?: boolean } = {},
) {
  const sameTrack = async (found: LibraryMatch) => {
    const files = [];
    for (const file of found.files)
      if (!differentTracks(recording, await readRecording(file))) files.push(file);
    return { ...found, files };
  };
  const match = await sameTrack(matchLibraryRecord(record));
  const recordingOnlyMatch = Boolean(
    match.album &&
    !record.releaseGroupMbid &&
    !record.albumMbid &&
    !record.releaseTrackMbid &&
    hasUnknownAlbum(record.albumName) &&
    record.trackMbid,
  );
  const folderMatchWithReleaseTrack = Boolean(
    match.album &&
    record.albumFromFolder &&
    !record.releaseGroupMbid &&
    !record.albumMbid &&
    record.releaseTrackMbid,
  );
  const provisionalAlbumMatch = recordingOnlyMatch || folderMatchWithReleaseTrack;
  if (match.files.length && !record.releaseTrackMbid && !provisionalAlbumMatch) {
    return { match, fill: null };
  }
  const fillMatch = provisionalAlbumMatch
    ? {
        ...match,
        album: null,
        albumName: record.albumFromFolder ? "Unknown Album" : record.albumName,
        artistName: record.artistName,
        artistMbid: record.artistMbid ?? null,
      }
    : match;
  const fill = await planFill(item, record, fillMatch, metadata, albums, recording, {
    allowTrackLookup,
    probeWritable: fillTags,
  });
  const resolvedGroup = tagText(fill.tags?.releaseGroupMbid)?.toLowerCase() ?? null;
  const matchedGroup = match.album?.release_group_mbid?.trim().toLowerCase() ?? null;
  const resolvedAlbum = tagText(fill.tags?.album);
  const differentAlbum = Boolean(
    (resolvedGroup && matchedGroup && resolvedGroup !== matchedGroup) ||
    (resolvedGroup &&
      !matchedGroup &&
      resolvedAlbum &&
      !isSameLibraryName(resolvedAlbum, match.albumName)),
  );
  const canWriteAlbumArtist = Boolean(
    fillTags && fill.writable !== false && tagText(fill.tags?.albumArtist),
  );
  const planned = plannedIdentity(record, fill.tags, { applyAlbumArtist: canWriteAlbumArtist });
  const byIds = planned ? await sameTrack(matchLibraryRecord(planned)) : null;
  if (match.files.length) {
    if (provisionalAlbumMatch) {
      if (differentAlbum && byIds) return { match: byIds, fill };
      if (recordingOnlyMatch && fill.unmatched) return { match, fill };
    }
    return {
      match: fill.unmatched ? { ...match, files: [] } : match,
      fill,
    };
  }
  if (provisionalAlbumMatch) {
    if (differentAlbum && byIds) return { match: byIds, fill };
    if (!fill.tags) return { match: fillMatch, fill };
  }
  const resolvedUnknown =
    byIds !== null &&
    ((hasUnknownArtist(match.artistName) && !hasUnknownArtist(byIds.artistName)) ||
      (hasUnknownAlbum(match.albumName) && !hasUnknownAlbum(byIds.albumName)));
  const resolvedFolderAlbum =
    byIds !== null &&
    !match.album &&
    record.albumFromFolder &&
    Boolean(resolvedAlbum) &&
    !isSameLibraryName(match.albumName, byIds.albumName);
  const resolvedAlbumArtist =
    byIds !== null &&
    !match.album &&
    canWriteAlbumArtist &&
    !isSameLibraryName(match.artistName, byIds.artistName);
  const better =
    byIds &&
    (byIds.files.length ||
      (byIds.album && !match.album) ||
      resolvedUnknown ||
      resolvedFolderAlbum ||
      resolvedAlbumArtist);
  return { match: better ? byIds : match, fill };
}

async function planItem(
  operation: LibraryFileOperation,
  item: LibraryFileItem,
  plannedTargets: Set<string>,
  albums: TagFillAlbums,
) {
  const { sourcePath: sourceRoot, mode } = operation.options;
  const root = resolveDownloadRoot();
  let metadata;
  try {
    const stat = await fs.stat(item.sourcePath);
    if (stat.size === 0) return { status: "skipped", reason: "The file is empty." };
    metadata = await parseFile(item.sourcePath, { skipCovers: true, duration: false });
  } catch {
    return { status: "skipped", reason: "Aurral could not read this file." };
  }
  const record = buildMetadataRecord(metadata, item.sourcePath, sourceRoot);
  const hasEmbeddedMbid = Boolean(
    record.releaseGroupMbid || record.albumMbid || record.trackMbid || record.releaseTrackMbid,
  );
  const canLookupMissingAlbum =
    operation.options.fillTags === true &&
    !hasUnknownArtist(record.artistName) &&
    hasUnknownAlbum(record.albumName) &&
    Boolean(record.title);
  if (unknownIdentity(record) && !hasEmbeddedMbid && !canLookupMissingAlbum) {
    return {
      status: "skipped",
      reason: unknownIdentityReason(record),
    };
  }
  const recording = await readRecording(item.sourcePath, metadata);
  const { match, fill } = await placeRecord(item, record, metadata, albums, recording, {
    allowTrackLookup: canLookupMissingAlbum,
    fillTags: operation.options.fillTags === true,
  });
  if (unknownIdentity({ artistName: match.artistName, albumName: match.albumName })) {
    const planningReason = fill?.reason && !fill.unmatched ? fill.reason : null;
    return {
      status: "skipped",
      reason:
        planningReason ||
        unknownIdentityReason(
          { artistName: match.artistName, albumName: match.albumName },
          canLookupMissingAlbum || hasEmbeddedMbid,
        ),
    };
  }
  const canWriteTags = Boolean(operation.options.fillTags && fill?.tags && fill.writable !== false);
  const trackNumber = (canWriteTags && tagNumber(fill?.tags?.trackNumber)) || record.trackNumber;
  const discNumber = (canWriteTags && tagNumber(fill?.tags?.discNumber)) || record.discNumber;
  const details = {
    artistName: match.artistName,
    albumName: match.albumName,
    title: record.title,
    trackNumber: trackNumber || null,
    existingAlbum: Boolean(match.album),
  };
  const libraryCopy = async (candidates: string[]) => {
    for (const candidate of candidates) {
      if (await filesIdentical(item.sourcePath, candidate).catch(() => false)) return candidate;
    }
    return null;
  };
  const identicalCopy = (targetPath: string) =>
    mode === "move"
      ? { status: "pending", targetPath, details: { ...details, action: "remove-duplicate" } }
      : { status: "duplicate", targetPath, reason: "The Library already has this file.", details };
  const sameRecording = async (candidates: string[], title: string) => {
    const verdict = await compareWithLibrary(recording, candidates, title);
    if (verdict.reason)
      return { status: "skipped", targetPath: verdict.targetPath, reason: verdict.reason, details };
    return {
      status: "duplicate",
      targetPath: verdict.targetPath,
      reason: "The Library already has this track in a different file.",
      details: mode === "move" ? { ...details, removable: true } : details,
    };
  };
  if (match.files.length) {
    const identical = await libraryCopy(match.files);
    return identical ? identicalCopy(identical) : sameRecording(match.files, match.track!.title);
  }
  const target = buildLibraryTrackPath(
    root,
    {
      artistName: match.artistName,
      albumFolder: libraryAlbumFolder(match.album),
      albumName: match.albumName,
      trackName: record.title,
      trackNumber,
      discNumber,
    },
    path.extname(item.sourcePath),
  );
  if (!isPathInsideRoot(target, root)) {
    return {
      status: "skipped",
      reason: "The file's name does not fit inside the Library folder.",
      details,
    };
  }
  const taken = findLibraryFileVariant(target);
  if (taken) {
    if (await libraryCopy([taken])) return identicalCopy(taken);
    const conflictingReleaseTrack = Boolean(record.releaseTrackMbid && fill?.unmatched);
    const occupant = conflictingReleaseTrack
      ? null
      : findLibraryTrackAtPath(taken, {
          ...record,
          artistName: match.artistName,
          albumName: match.albumName,
          trackNumber,
          discNumber,
        });
    if (occupant) return sameRecording([taken], occupant.title);
    return { status: "skipped", targetPath: taken, reason: TAKEN_NAME_REASON, details };
  }
  if (plannedTargets.has(libraryPathKey(target))) {
    const claim = [discNumber > 1 && `disc ${discNumber}`, trackNumber && `track ${trackNumber}`]
      .filter(Boolean)
      .join(", ");
    return {
      status: "skipped",
      targetPath: target,
      reason: `Its tags say it is ${claim ? `${claim}, ` : ""}${record.title}, which another file in this folder also claims. Retag it and ingest again.`,
      details,
    };
  }
  plannedTargets.add(libraryPathKey(target));
  if (!operation.options.fillTags) {
    return { status: "pending", targetPath: target, details: { ...details, action: "file" } };
  }
  return {
    status: "pending",
    targetPath: target,
    reason: fill!.reason || null,
    details: {
      ...details,
      action: "file",
      ...(canWriteTags && {
        actions: ["file", "tags"],
        tags: fill!.tags,
        tagFields: fill!.fields,
        albumId: match.album?.id || null,
      }),
    },
  };
}

export async function planIngest(operation: LibraryFileOperation, deadline: number) {
  if (!operation.summary.listed) {
    await listSourceFiles(operation);
    updateLibraryFileOperation(operation.id, { summary: { listed: true } });
  }
  const plannedTargets = new Set(
    db
      .prepare<[number], string>(
        `SELECT target_path FROM library_file_operation_items
     WHERE operation_id = ? AND status = 'pending' AND target_path IS NOT NULL`,
      )
      .pluck()
      .all(operation.id)
      .map(libraryPathKey),
  );
  const albums: TagFillAlbums = new Map();
  while (Date.now() < deadline) {
    const batch = listLibraryFileOperationItems(operation.id, { statuses: ["new"], limit: CHUNK });
    if (!batch.length) return true;
    for (const item of batch) {
      updateLibraryFileOperationItem(
        operation.id,
        item.position,
        await planItem(operation, item, plannedTargets, albums),
      );
      if (Date.now() >= deadline) return false;
    }
  }
  return false;
}

async function removeDuplicateSource(item: FiledItem) {
  if (!(await fs.lstat(item.sourcePath).catch(() => null))) {
    await transferSidecars(item.sourcePath, item.targetPath, "move").catch(() => {});
    return { status: "duplicate", reason: "The Library already has this file." };
  }
  if (!(await filesIdentical(item.sourcePath, item.targetPath).catch(() => false))) {
    return { status: "skipped", reason: "Library copy changed. Import again to compare it." };
  }
  await transferSidecars(item.sourcePath, item.targetPath, "move").catch(() => {});
  await fs.unlink(item.sourcePath);
  return {
    status: "duplicate",
    reason: "The Library already had this file, so the source copy was removed.",
  };
}

// Removing a source the user asked to remove checks it against the Library's
// copy again, since either file may have changed since the ingest.
async function removeKeptSource(item: FiledItem) {
  const details = { ...item.details, removable: false };
  if (!(await fs.lstat(item.sourcePath).catch(() => null))) {
    return {
      status: "duplicate",
      reason: "The Library already has this track, and the source file is gone.",
      details: { ...details, sourceRemoved: true },
    };
  }
  if (!(await fs.stat(item.targetPath).catch(() => null))) {
    return {
      status: "skipped",
      reason: "Kept this file because the Library copy is missing. Import again to file it.",
      details,
    };
  }
  const verdict = await compareWithLibrary(
    await readRecording(item.sourcePath),
    [item.targetPath],
    item.details.title,
  );
  if (verdict.reason) return { status: "skipped", reason: verdict.reason, details };
  await transferSidecars(item.sourcePath, item.targetPath, "move").catch(() => {});
  await fs.unlink(item.sourcePath);
  return {
    status: "duplicate",
    reason: "The Library already had this track, so the source copy was removed.",
    details: { ...details, sourceRemoved: true },
  };
}

async function fileItem(operation: LibraryFileOperation, item: FiledItem, retryOnExist = true) {
  const { mode } = operation.options;
  const source = item.sourcePath;
  const target = item.targetPath;
  const sourceStat = await fs.lstat(source).catch(() => null);
  const targetStat = await fs.lstat(target).catch(() => null);
  if (targetStat) {
    if (!sourceStat) {
      if (mode !== "move") return { status: "failed", reason: "The source file is gone." };
      await transferSidecars(source, target, mode).catch(() => {});
      return { status: "done" };
    }
    if (!(await filesIdentical(source, target).catch(() => false))) {
      return { status: "skipped", reason: TAKEN_NAME_REASON };
    }
    if (mode === "hardlink" && !(await isSameFile(source, target))) {
      return { status: "duplicate", reason: "The Library already has this file." };
    }
    if (mode === "move") await fs.unlink(source);
  } else {
    if (!sourceStat) return { status: "failed", reason: "The source file is gone." };
    try {
      await placeFile(source, target, mode);
    } catch (error) {
      const failure = asAppError(error);
      if (failure?.code === "EEXIST" && retryOnExist) return fileItem(operation, item, false);
      return {
        status: "failed",
        reason: `Aurral could not ${mode} this file: ${failure?.code || failure?.message}`,
      };
    }
  }
  const sidecars = await transferSidecars(source, target, mode).catch(() => []);
  return { status: "done", details: { ...item.details, sidecars } };
}

const resolvesToSameFile = async (left: string, right: string) => {
  const [a, b] = await Promise.all([
    fs.realpath(left).catch(() => null),
    fs.realpath(right).catch(() => null),
  ]);
  return Boolean(a) && a === b;
};

// A file that gains a release group ID would otherwise start a second copy of
// the untagged album it joined.
function keepAlbumTogether(albumId: number | null, tags: TagFillTags = {}) {
  if (!albumId || !tags.releaseGroupMbid) return;
  const album = db
    .prepare<[number], Pick<LibraryAlbumsRow, "release_group_mbid">>(
      "SELECT release_group_mbid FROM library_albums WHERE id = ?",
    )
    .get(albumId);
  if (album && !album.release_group_mbid)
    rekeyLibraryAlbum(albumId, `release-group:${tags.releaseGroupMbid}`);
}

// Tags are filled in on the Library's copy once it is in place, so the
// source keeps its own tags.
async function fillTags(item: FiledItem) {
  try {
    await writeAudioTags(item.targetPath, item.details.tags, { fillOnly: true });
  } catch (error) {
    return {
      status: "done",
      reason: `Filed, but Aurral could not write the tags: ${asAppError(error)?.message || error}`,
    };
  }
  keepAlbumTogether(item.details.albumId, item.details.tags);
  return { status: "done" };
}

// A restart can stop an ingest after the tags were filled in on the Library's
// copy. That copy is the source with the planned tags filled in, so the resume
// finishes it instead of calling it a conflict.
async function isFilledCopy({ sourcePath, targetPath, details }: FiledItem) {
  if (
    !(await fs.stat(sourcePath).catch(() => null)) ||
    !(await fs.stat(targetPath).catch(() => null))
  )
    return false;
  const scratch = path.join(
    path.dirname(targetPath),
    `.${randomUUID()}.filled${path.extname(targetPath)}`,
  );
  try {
    await fs.copyFile(sourcePath, scratch, fs.constants.COPYFILE_FICLONE);
    if (!(await writeAudioTags(scratch, details.tags, { fillOnly: true })).length) return false;
    return await filesIdentical(scratch, targetPath);
  } catch {
    return false;
  } finally {
    await fs.rm(scratch, { force: true });
  }
}

export async function applyIngestItem(operation: LibraryFileOperation, item: FiledItem) {
  const root = resolveDownloadRoot();
  if (!isPathInsideRoot(item.targetPath, root)) {
    return { status: "failed", reason: "The destination is outside the Library folder." };
  }
  if (await passesThroughLinkedFolder(root, item.targetPath)) {
    return { status: "skipped", reason: LINKED_FOLDER_REASON };
  }
  if (await resolvesToSameFile(item.sourcePath, item.targetPath)) {
    return {
      status: "failed",
      reason: "Skipped: a link in the Library folder already points to this file.",
    };
  }
  if (item.details.action === "remove-duplicate") return removeDuplicateSource(item);
  if (item.details.action === "remove-source") return removeKeptSource(item);
  const tagging = item.details.actions?.includes("tags");
  if (tagging && (await isFilledCopy(item))) {
    if (operation.options.mode === "move") await fs.rm(item.sourcePath, { force: true });
    const sidecars = await transferSidecars(
      item.sourcePath,
      item.targetPath,
      operation.options.mode,
    ).catch(() => []);
    return { ...(await fillTags(item)), details: { ...item.details, sidecars } };
  }
  const result = await fileItem(operation, item);
  return result.status === "done" && tagging
    ? { ...(await fillTags(item)), details: result.details }
    : result;
}

export function ingestScanRequest(
  operation: LibraryFileOperation,
  items: { status: string; sourcePath: string; targetPath?: string | null }[],
) {
  const changedPaths = items.flatMap((item) =>
    ["done", "duplicate"].includes(item.status) && item.targetPath ? [item.targetPath] : [],
  );
  if (operation.options.mode === "move") changedPaths.push(...items.map((item) => item.sourcePath));
  return { includeReadOnly: operation.options.mode === "move", changedPaths };
}

// Album art beside the music follows it when the whole folder went to one
// album. A moved folder that is left empty is removed. A source that Move kept
// because the Library already has its track keeps its folder and art.
export async function finishIngest(operation: LibraryFileOperation) {
  const { sourcePath: sourceRoot, mode } = operation.options;
  restoreUnremovedDuplicates(operation.id);
  const folders = new Map<string, Set<string>>();
  const unfiled = new Set<string>();
  const items = db
    .prepare<
      [number],
      Pick<
        LibraryFileOperationItemsRow,
        "position" | "source_path" | "target_path" | "status" | "details_json"
      >
    >(
      "SELECT position, source_path, target_path, status, details_json FROM library_file_operation_items WHERE operation_id = ?",
    )
    .all(operation.id);
  const filedFrom = new Map<string, typeof items>();
  for (const item of items) {
    const folder = path.dirname(item.source_path);
    if (item.status === "done") filedFrom.set(folder, [...(filedFrom.get(folder) || []), item]);
    const details = readItemDetails(item.details_json);
    const kept =
      mode === "move" &&
      item.status === "duplicate" &&
      (details === null || details.removable === true);
    if (!["done", "duplicate"].includes(item.status) || !item.target_path || kept) {
      unfiled.add(folder);
      continue;
    }
    const targets = folders.get(folder) || new Set<string>();
    targets.add(path.dirname(item.target_path));
    folders.set(folder, targets);
  }
  for (const [folder, targets] of folders) {
    const [target] = targets;
    if (!target || targets.size !== 1 || unfiled.has(folder)) continue;
    const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => []);
    const art: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !ALBUM_IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
        continue;
      const from = path.join(folder, entry.name);
      const to = path.join(target, entry.name);
      await placeFile(from, to, mode).then(
        () => art.push(entry.name),
        async (error) => {
          if (
            mode === "move" &&
            asAppError(error)?.code === "EEXIST" &&
            (await filesIdentical(from, to).catch(() => false))
          ) {
            await fs.rm(from, { force: true });
          }
        },
      );
    }
    if (!art.length) continue;
    for (const item of filedFrom.get(folder) || []) {
      const details = readItemDetails(item.details_json);
      if (details)
        updateLibraryFileOperationItem(operation.id, item.position, {
          details: { ...details, art },
        });
    }
  }
  if (mode === "move") {
    const deepestFirst = [...folders.keys()].sort((left, right) => right.length - left.length);
    for (const folder of deepestFirst) await removeEmptyDirectories(folder, sourceRoot);
  }
  const filed = items.some((item) => item.status === "done");
  const monitor =
    filed &&
    !operation.summary.monitor &&
    operation.options.monitor &&
    operation.options.monitor !== "none";
  const doubles = filed && !operation.summary.doubles;
  if (monitor || doubles || operation.summary.removingSources) {
    updateLibraryFileOperation(operation.id, {
      summary: {
        removingSources: null,
        ...(monitor && { monitor: "pending" }),
        ...(doubles && { doubles: "pending" }),
      },
    });
  }
  return ingestScanRequest(
    operation,
    items.map((item) => ({
      status: item.status,
      sourcePath: item.source_path,
      targetPath: item.target_path,
    })),
  );
}

const fileExists = (filePath: string) =>
  fs.lstat(filePath).then(
    () => true,
    () => false,
  );

async function rescan(changedPaths: string[], { includeReadOnly }: { includeReadOnly: boolean }) {
  if (!changedPaths.length) return;
  scheduleLibraryScan({ includeReadOnly, changedPaths });
}

// Album art this ingest brought along goes with the last music it filed in a
// folder: Move returns each image to its source folder, and Copy and Hardlink
// remove theirs.
async function takeBackAlbumArt(folder: string, art: Map<string, string>, mode: TransferMode) {
  const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => null);
  if (!entries) return;
  if (
    entries.some(
      (entry) =>
        !entry.isFile() || !ALBUM_IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase()),
    )
  ) {
    return;
  }
  for (const [name, sourceFolder] of art) {
    const from = path.join(folder, name);
    if (mode === "move")
      await placeFile(from, path.join(sourceFolder, name), "move").catch(() => {});
    else await fs.rm(from, { force: true }).catch(() => {});
  }
  await removeEmptyDirectories(folder, resolveDownloadRoot());
}

// Where a filed copy is the second file of its track on its album, the same
// recording the Library already had, the ingest takes it back out: Copy and
// Hardlink remove it, since the source still has it, and Move returns it to
// the source folder to be offered for removal like any source the Library has.
async function takeBackDouble(
  operation: LibraryFileOperation,
  item: SettledItem,
  media: LibraryMediaFilesRow,
  removed: Set<string>,
) {
  const others = db
    .prepare<[number, number | null, string], string>(
      `SELECT path FROM library_media_files
     WHERE track_id = ? AND album_id IS ? AND source = 'aurral' AND available = 1 AND path != ?
     ORDER BY id`,
    )
    .pluck()
    .all(media.track_id, media.album_id, item.target_path)
    .filter((other) => !removed.has(other));
  const filed = await readRecording(item.target_path);
  const kept = [];
  for (const other of others) {
    if ((await fileExists(other)) && !differentTracks(filed, await readRecording(other)))
      kept.push(other);
  }
  if (!kept.length) return null;
  const details = readItemDetails(item.details_json);
  if (!details) return null;
  const title =
    db
      .prepare<[number], string>("SELECT title FROM library_tracks WHERE id = ?")
      .pluck()
      .get(media.track_id) || details.title;
  const verdict = await compareWithLibrary(filed, kept, title);
  if (verdict.reason) return null;
  const sidecars = (details.sidecars || []).map(
    (extension: string) =>
      [
        `${item.target_path.slice(0, -path.extname(item.target_path).length)}${extension}`,
        `${item.source_path.slice(0, -path.extname(item.source_path).length)}${extension}`,
      ] as const,
  );
  if (operation.options.mode === "move") {
    if (await fileExists(item.source_path)) return null;
    await placeFile(item.target_path, item.source_path, "move");
    for (const [from, to] of sidecars) await placeFile(from, to, "move").catch(() => {});
    updateLibraryFileOperationItem(operation.id, item.position, {
      status: "duplicate",
      targetPath: verdict.targetPath,
      reason: "The Library already has this track in a different file.",
      details: { ...details, removable: true },
    });
  } else {
    await fs.unlink(item.target_path);
    for (const [from] of sidecars) await fs.rm(from, { force: true }).catch(() => {});
    updateLibraryFileOperationItem(operation.id, item.position, {
      status: "duplicate",
      targetPath: verdict.targetPath,
      reason:
        "The Library already had this track in a different file, so Aurral removed the copy it filed.",
    });
  }
  removed.add(item.target_path);
  return operation.options.mode === "move"
    ? [item.target_path, item.source_path]
    : [item.target_path];
}

async function monitorTracks(operation: LibraryFileOperation, placed: Placed[]) {
  const trackIds = new Set(placed.map(({ media }) => media.track_id));
  const albumIds = new Set(placed.map(({ media }) => media.album_id).filter(Boolean));
  const monitorTrack = db.prepare("UPDATE library_tracks SET monitored = 1 WHERE id = ?");
  db.transaction(() => {
    for (const trackId of trackIds) monitorTrack.run(trackId);
  })();
  invalidateLibraryQueryCache({ persistedGenres: false });
  if (operation.options.monitor === "albums") {
    const { libraryManager } = await import("../libraryManager.ts");
    for (const albumId of albumIds) {
      const result = await libraryManager.setAlbumMonitoring(albumId, { monitored: true });
      if (result?.error) {
        logger.warn("library-files", "Ingest could not monitor an album", {
          albumId,
          reason: result.error,
        });
      }
    }
  }
}

async function settleIngest(operation: LibraryFileOperation) {
  const items = db
    .prepare<[number], SettledItem>(
      `SELECT position, source_path, target_path, details_json FROM library_file_operation_items
     WHERE operation_id = ? AND status = 'done' AND target_path IS NOT NULL ORDER BY position`,
    )
    .all(operation.id);
  let placed: Placed[] = [];
  for (const item of items) {
    const media = getLibraryMediaFile({ source: "aurral", path: item.target_path });
    if (media?.available === 1) placed.push({ item, media });
    else if (await fileExists(item.target_path)) return;
  }
  if (operation.summary.doubles === "pending") {
    const removed = new Set<string>();
    const changed = [];
    const art = new Map<string, Map<string, string>>();
    for (const entry of placed) {
      try {
        const taken = await takeBackDouble(operation, entry.item, entry.media, removed);
        if (!taken) continue;
        changed.push(...taken);
        const folder = path.dirname(entry.item.target_path);
        const images = art.get(folder) || new Map<string, string>();
        for (const name of readItemDetails(entry.item.details_json)?.art || []) {
          images.set(name, path.dirname(entry.item.source_path));
        }
        art.set(folder, images);
      } catch (error) {
        logger.warn("library-files", "Ingest could not take back a file the Library already had", {
          operationId: operation.id,
          path: entry.item.target_path,
          reason: safeLogDiagnostic(error),
        });
      }
    }
    for (const [folder, images] of art)
      await takeBackAlbumArt(folder, images, operation.options.mode);
    placed = placed.filter(({ item }) => !removed.has(item.target_path));
    updateLibraryFileOperation(operation.id, { summary: { doubles: "checked" } });
    await rescan(changed, { includeReadOnly: operation.options.mode === "move" });
  }
  if (operation.summary.monitor === "pending") {
    await monitorTracks(operation, placed);
    updateLibraryFileOperation(operation.id, { summary: { monitor: "applied" } });
  }
}

// The Library learns about ingested files from a scan, so the check for
// tracks it already had and the ingest's Monitor choice wait until the scan
// has indexed every file the ingest placed.
export async function settleIngestedMusic() {
  const pending = db
    .prepare<[], number>(
      `SELECT id FROM library_file_operations
     WHERE kind = 'ingest' AND status IN ('complete', 'cancelled') AND (
       json_extract(summary_json, '$.monitor') = 'pending'
       OR json_extract(summary_json, '$.doubles') = 'pending')
     ORDER BY id`,
    )
    .pluck()
    .all();
  for (const id of pending) {
    try {
      const operation = getLibraryFileOperation(id);
      if (operation?.kind === "ingest") await settleIngest(operation);
    } catch (error) {
      logger.warn("library-files", "Ingest could not finish checking its music", {
        operationId: id,
        reason: safeLogDiagnostic(error),
      });
    }
  }
}
