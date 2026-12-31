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
import { AUDIO_EXTENSIONS, buildMetadataRecord, isRecycleBin } from "../libraryFileScanner.ts";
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
import { downloadTracker } from "../downloadJobs/downloadTracker.ts";
import { classifyAudioQuality } from "../qualityProfileModel.ts";
import { writeAudioTags } from "../audioTags.ts";
import { rekeyLibraryAlbum } from "../libraryMediaStore.ts";
import { playlistManager } from "../playlists/playlistManager.ts";
import {
  adoptLibraryFileIdentity,
  commitDuplicateRemoval,
  commitLibraryMove,
} from "./fileIdentity.ts";
import { findLibraryTrackAtPath, matchLibraryRecord } from "./libraryMatch.ts";
import {
  SAME_LENGTH_MS,
  type Recording,
  compareQuality,
  differentTracks,
  formatGap,
  readRecording,
} from "./recordings.ts";
import { planTagFill, type IsrcFillHint } from "./tagFill.ts";
import { isrcKey } from "../importLists/catalogueIds.ts";
import { lookupIds } from "../providers/metadataProvider.ts";
import {
  addLibraryFileOperationItems,
  deleteLibraryFileOperationItems,
  getLibraryFileOperation,
  type IngestOperation,
  listLibraryFileOperationItems,
  readItemDetails,
  restoreUnfinishedReview,
  updateLibraryFileOperation,
  updateLibraryFileOperationItem,
} from "./operationStore.ts";
import { scheduleLibraryScan } from "../libraryScanWorker.ts";

const CHUNK = 200;
const ISRC_PLAN_BATCH = 50;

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
    if (entry.isDirectory()) {
      if (!isRecycleBin(entry.name)) yield* walkAudioFiles(entryPath);
    } else if (entry.isFile() && AUDIO_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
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

function hasRecordMbid(record: LibraryFileRecord) {
  return Boolean(
    record.releaseGroupMbid || record.albumMbid || record.releaseTrackMbid || record.trackMbid,
  );
}

function resolveFillAlbumTitle(record: LibraryFileRecord, match: LibraryMatch) {
  const hideFolderTitle = record.albumFromFolder && !match.album && hasRecordMbid(record);
  return hasUnknownAlbum(match.albumName) || hideFolderTitle ? "" : match.albumName;
}

function buildFillAlbumInput(
  record: LibraryFileRecord,
  match: LibraryMatch,
  metadata: IAudioMetadata,
) {
  const album = match.album;
  return {
    releaseGroupMbid: record.releaseGroupMbid || album?.release_group_mbid || null,
    releaseMbid: record.albumMbid || album?.mbid || null,
    title: resolveFillAlbumTitle(record, match),
    year: record.releaseDate || metadata.common.year || album?.release_date || null,
  };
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
    isrcHint = null,
  }: { allowTrackLookup?: boolean; probeWritable?: boolean; isrcHint?: IsrcFillHint | null } = {},
) {
  const durationS = Number(metadata.format.duration);
  const fallbackDuration = Number.isFinite(durationS) ? Math.round(durationS * 1000) : null;
  return planTagFill(
    {
      filePath: item.sourcePath,
      album: buildFillAlbumInput(record, match, metadata),
      artist: {
        name: hasUnknownArtist(match.artistName) ? "" : match.artistName,
        mbid: match.artistMbid,
      },
      file: {
        title: record.title,
        trackNumber: record.trackNumber || null,
        discNumber: record.discNumber || null,
        durationMs: recording.durationMs ?? fallbackDuration,
      },
      isrcHint,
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
  const sourceDuration = source.durationMs;
  const measured =
    sourceDuration == null
      ? []
      : copies.flatMap((copy) =>
          copy.durationMs == null ? [] : [{ ...copy, gap: sourceDuration - copy.durationMs }],
        );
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
      reason: `This copy of ${title} is better than the Library's.`,
      better: true,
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

function resolvePlannedArtistFields(
  record: LibraryFileRecord,
  tags: TagFillTags,
  applyAlbumArtist: boolean,
) {
  const resolvedAlbumArtist = tagText(tags.albumArtist);
  const resolvedArtist = resolvedAlbumArtist || tagText(tags.artist);
  const useAlbumArtist = applyAlbumArtist && Boolean(resolvedAlbumArtist);
  const artistName =
    (hasUnknownArtist(record.artistName) && resolvedArtist) ||
    (useAlbumArtist && resolvedAlbumArtist) ||
    record.artistName;
  const artistMbid =
    (useAlbumArtist ? tagText(tags.albumArtistMbid) : null) ||
    record.artistMbid ||
    tagText(tags.albumArtistMbid) ||
    tagText(tags.artistMbid) ||
    null;
  return { artistName, artistMbid };
}

function resolvePlannedAlbumName(record: LibraryFileRecord, tags: TagFillTags) {
  const resolvedAlbum = tagText(tags.album);
  if (!resolvedAlbum) return record.albumName;
  return hasUnknownAlbum(record.albumName) || record.albumFromFolder
    ? resolvedAlbum
    : record.albumName;
}

function resolvePlannedAlbumAndIds(record: LibraryFileRecord, tags: TagFillTags) {
  return {
    albumName: resolvePlannedAlbumName(record, tags),
    trackNumber: record.trackNumber || tagNumber(tags.trackNumber) || 0,
    discNumber: tagNumber(tags.discNumber) || record.discNumber,
    trackMbid: record.trackMbid || tagText(tags.recordingMbid) || null,
    releaseGroupMbid: record.releaseGroupMbid || tagText(tags.releaseGroupMbid) || null,
    albumMbid: record.albumMbid || tagText(tags.releaseMbid) || null,
  };
}

const plannedIdentity = (
  record: LibraryFileRecord,
  tags: TagFillTags = {},
  { applyAlbumArtist = false }: { applyAlbumArtist?: boolean } = {},
) => {
  const planned = {
    ...record,
    ...resolvePlannedArtistFields(record, tags, applyAlbumArtist),
    ...resolvePlannedAlbumAndIds(record, tags),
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

function classifyProvisionalMatch(record: LibraryFileRecord, match: LibraryMatch) {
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
  return {
    recordingOnlyMatch,
    provisionalAlbumMatch: recordingOnlyMatch || folderMatchWithReleaseTrack,
  };
}

function isDifferentResolvedAlbum(match: LibraryMatch, fill: Awaited<ReturnType<typeof planFill>>) {
  const resolvedGroup = tagText(fill.tags?.releaseGroupMbid)?.toLowerCase() ?? null;
  if (!resolvedGroup) return false;
  const matchedGroup = match.album?.release_group_mbid?.trim().toLowerCase() ?? null;
  if (matchedGroup) return resolvedGroup !== matchedGroup;
  const resolvedAlbum = tagText(fill.tags?.album);
  return Boolean(resolvedAlbum && !isSameLibraryName(resolvedAlbum, match.albumName));
}

function resolvedUnknownIdentity(match: LibraryMatch, byIds: LibraryMatch) {
  return (
    (hasUnknownArtist(match.artistName) && !hasUnknownArtist(byIds.artistName)) ||
    (hasUnknownAlbum(match.albumName) && !hasUnknownAlbum(byIds.albumName))
  );
}

function isBetterResolvedMatch(
  match: LibraryMatch,
  byIds: LibraryMatch | null,
  record: LibraryFileRecord,
  resolvedAlbum: string | null,
  canWriteAlbumArtist: boolean,
): byIds is LibraryMatch {
  if (!byIds) return false;
  if (
    byIds.files.length ||
    (byIds.album && !match.album) ||
    resolvedUnknownIdentity(match, byIds)
  ) {
    return true;
  }
  if (match.album) return false;
  const resolvedFolderAlbum =
    record.albumFromFolder &&
    Boolean(resolvedAlbum) &&
    !isSameLibraryName(match.albumName, byIds.albumName);
  const resolvedAlbumArtist =
    canWriteAlbumArtist && !isSameLibraryName(match.artistName, byIds.artistName);
  return resolvedFolderAlbum || resolvedAlbumArtist;
}

function pickProvisionalMatch(params: {
  match: LibraryMatch;
  fillMatch: LibraryMatch;
  byIds: LibraryMatch | null;
  fill: Awaited<ReturnType<typeof planFill>>;
  recordingOnlyMatch: boolean;
  differentAlbum: boolean;
}) {
  if (params.differentAlbum && params.byIds) return params.byIds;
  if (params.match.files.length) {
    if (params.recordingOnlyMatch && params.fill.unmatched) return params.match;
    return params.fill.unmatched ? { ...params.match, files: [] } : params.match;
  }
  return params.fill.tags ? null : params.fillMatch;
}

function pickPlacedMatch(params: {
  match: LibraryMatch;
  fillMatch: LibraryMatch;
  byIds: LibraryMatch | null;
  record: LibraryFileRecord;
  fill: Awaited<ReturnType<typeof planFill>>;
  recordingOnlyMatch: boolean;
  provisionalAlbumMatch: boolean;
  canWriteAlbumArtist: boolean;
}): LibraryMatch {
  const { byIds } = params;
  if (params.provisionalAlbumMatch) {
    const provisional = pickProvisionalMatch({
      ...params,
      differentAlbum: isDifferentResolvedAlbum(params.match, params.fill),
    });
    if (provisional) return provisional;
  } else if (params.match.files.length) {
    return params.fill.unmatched ? { ...params.match, files: [] } : params.match;
  }
  const resolvedAlbum = tagText(params.fill.tags?.album);
  if (
    isBetterResolvedMatch(
      params.match,
      byIds,
      params.record,
      resolvedAlbum,
      params.canWriteAlbumArtist,
    )
  ) {
    return byIds;
  }
  return params.match;
}

function buildFillMatchInput(
  record: LibraryFileRecord,
  match: LibraryMatch,
  provisionalAlbumMatch: boolean,
) {
  if (!provisionalAlbumMatch) return match;
  return {
    ...match,
    album: null,
    albumName: record.albumFromFolder ? "Unknown Album" : record.albumName,
    artistName: record.artistName,
    artistMbid: record.artistMbid ?? null,
  };
}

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
    root,
    allowTrackLookup,
    fillTags,
    isrcHint = null,
  }: {
    root: string;
    allowTrackLookup: boolean;
    fillTags: boolean;
    isrcHint?: IsrcFillHint | null;
  },
) {
  const sameTrack = async (found: LibraryMatch) => {
    const files = [];
    for (const file of found.files)
      if (isPathInsideRoot(file, root) && !differentTracks(recording, await readRecording(file)))
        files.push(file);
    return { ...found, files };
  };
  const match = await sameTrack(matchLibraryRecord(record));
  const { recordingOnlyMatch, provisionalAlbumMatch } = classifyProvisionalMatch(record, match);
  if (match.files.length && !record.releaseTrackMbid && !provisionalAlbumMatch) {
    return { match, fill: null };
  }
  const fillMatch = buildFillMatchInput(record, match, provisionalAlbumMatch);
  const fill = await planFill(item, record, fillMatch, metadata, albums, recording, {
    allowTrackLookup,
    probeWritable: fillTags,
    isrcHint,
  });
  const canWriteAlbumArtist = Boolean(
    fillTags && fill.writable !== false && tagText(fill.tags?.albumArtist),
  );
  const planned = plannedIdentity(record, fill.tags, { applyAlbumArtist: canWriteAlbumArtist });
  const byIds = planned ? await sameTrack(matchLibraryRecord(planned)) : null;
  return {
    match: pickPlacedMatch({
      match,
      fillMatch,
      byIds,
      record,
      fill,
      recordingOnlyMatch,
      provisionalAlbumMatch,
      canWriteAlbumArtist,
    }),
    fill,
  };
}

async function readIngestSourceMetadata(
  sourcePath: string,
): Promise<
  { ok: true; metadata: IAudioMetadata } | { ok: false; result: { status: string; reason: string } }
> {
  try {
    const stat = await fs.stat(sourcePath);
    if (stat.size === 0)
      return { ok: false, result: { status: "skipped", reason: "The file is empty." } };
    const metadata = await parseFile(sourcePath, { skipCovers: true, duration: false });
    return { ok: true, metadata };
  } catch {
    return { ok: false, result: { status: "skipped", reason: "Aurral could not read this file." } };
  }
}

async function findIdenticalLibraryCopy(sourcePath: string, candidates: string[]) {
  for (const candidate of candidates) {
    if (await filesIdentical(sourcePath, candidate).catch(() => false)) return candidate;
  }
  return null;
}

function buildIdenticalCopyResult(
  mode: TransferMode,
  targetPath: string,
  details: Record<string, unknown>,
) {
  return mode === "move"
    ? { status: "pending", targetPath, details: { ...details, action: "remove-duplicate" } }
    : { status: "duplicate", targetPath, reason: "The Library already has this file.", details };
}

const fileStamps = (...files: string[]) =>
  Promise.all(
    files.map(async (file) => {
      const { size, mtimeMs } = await fs.stat(file);
      return `${size}:${mtimeMs}`;
    }),
  );

async function buildSameRecordingResult(
  sourcePath: string,
  mode: TransferMode,
  recording: Recording,
  candidates: string[],
  title: string,
  details: Record<string, unknown>,
) {
  const verdict = await compareWithLibrary(recording, candidates, title);
  if (verdict.better) {
    const compared = await fileStamps(sourcePath, verdict.targetPath);
    return {
      status: "skipped",
      targetPath: verdict.targetPath,
      reason: verdict.reason,
      details: { ...details, replaceable: true, compared },
    };
  }
  if (verdict.reason) {
    return {
      status: "skipped",
      targetPath: verdict.targetPath,
      reason: verdict.reason,
      details,
    };
  }
  return {
    status: "duplicate",
    targetPath: verdict.targetPath,
    reason: "The Library already has this track in a different file.",
    details: mode === "move" ? { ...details, removable: true } : details,
  };
}

async function planTakenTarget(params: {
  sourcePath: string;
  taken: string;
  mode: TransferMode;
  recording: Recording;
  record: LibraryFileRecord;
  match: LibraryMatch;
  fill: Awaited<ReturnType<typeof planFill>> | null;
  trackNumber: number;
  discNumber: number;
  details: Record<string, unknown>;
}) {
  if (await findIdenticalLibraryCopy(params.sourcePath, [params.taken])) {
    return buildIdenticalCopyResult(params.mode, params.taken, params.details);
  }
  const conflictingReleaseTrack = Boolean(params.record.releaseTrackMbid && params.fill?.unmatched);
  const occupant = conflictingReleaseTrack
    ? null
    : findLibraryTrackAtPath(params.taken, {
        ...params.record,
        artistName: params.match.artistName,
        albumName: params.match.albumName,
        trackNumber: params.trackNumber,
        discNumber: params.discNumber,
      });
  if (occupant) {
    return buildSameRecordingResult(
      params.sourcePath,
      params.mode,
      params.recording,
      [params.taken],
      occupant.title,
      params.details,
    );
  }
  return {
    status: "skipped",
    targetPath: params.taken,
    reason: TAKEN_NAME_REASON,
    details: params.details,
  };
}

function buildPendingIngestItem(
  operation: LibraryFileOperation,
  target: string,
  match: LibraryMatch,
  fill: Awaited<ReturnType<typeof planFill>> | null,
  canWriteTags: boolean,
  details: Record<string, unknown>,
) {
  if (!operation.options.fillTags) {
    return { status: "pending", targetPath: target, details: { ...details, action: "file" } };
  }
  return {
    status: "pending",
    targetPath: target,
    reason: fill?.reason || null,
    details: {
      ...details,
      action: "file",
      ...(canWriteTags &&
        fill && {
          actions: ["file", "tags"],
          tags: fill.tags,
          tagFields: fill.fields,
          albumId: match.album?.id || null,
        }),
    },
  };
}

function formatClaimConflictReason(title: string, discNumber: number, trackNumber: number) {
  const claim = [discNumber > 1 && `disc ${discNumber}`, trackNumber && `track ${trackNumber}`]
    .filter(Boolean)
    .join(", ");
  return `Its tags say it is ${claim ? `${claim}, ` : ""}${title}, which another file in this folder also claims. Retag it and ingest again.`;
}

async function planPlacedTarget(params: {
  operation: LibraryFileOperation;
  sourcePath: string;
  root: string;
  recording: Recording;
  record: LibraryFileRecord;
  match: LibraryMatch;
  fill: Awaited<ReturnType<typeof planFill>> | null;
  canWriteTags: boolean;
  trackNumber: number;
  discNumber: number;
  details: Record<string, unknown>;
  plannedTargets: Set<string>;
}) {
  const {
    operation,
    sourcePath,
    root,
    recording,
    record,
    match,
    fill,
    trackNumber,
    discNumber,
    details,
  } = params;
  if (match.files.length) {
    const identical = await findIdenticalLibraryCopy(sourcePath, match.files);
    if (identical) return buildIdenticalCopyResult(operation.options.mode, identical, details);
    return buildSameRecordingResult(
      sourcePath,
      operation.options.mode,
      recording,
      match.files,
      match.track?.title || record.title,
      details,
    );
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
    path.extname(sourcePath),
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
    return planTakenTarget({
      sourcePath,
      taken,
      mode: operation.options.mode,
      recording,
      record,
      match,
      fill,
      trackNumber,
      discNumber,
      details,
    });
  }
  if (params.plannedTargets.has(libraryPathKey(target))) {
    return {
      status: "skipped",
      targetPath: target,
      reason: formatClaimConflictReason(record.title, discNumber, trackNumber),
      details,
    };
  }
  params.plannedTargets.add(libraryPathKey(target));
  return buildPendingIngestItem(operation, target, match, fill, params.canWriteTags, details);
}

function resolveUnknownMatchSkipReason(
  match: LibraryMatch,
  fill: Awaited<ReturnType<typeof planFill>> | null,
  triedLookup: boolean,
) {
  if (!unknownIdentity({ artistName: match.artistName, albumName: match.albumName })) return null;
  const planningReason = fill?.reason && !fill.unmatched ? fill.reason : null;
  return (
    planningReason ||
    unknownIdentityReason({ artistName: match.artistName, albumName: match.albumName }, triedLookup)
  );
}

function resolveIngestPositionAndTagWrite(
  operation: LibraryFileOperation,
  record: LibraryFileRecord,
  fill: Awaited<ReturnType<typeof planFill>> | null,
) {
  const canWriteTags = Boolean(operation.options.fillTags && fill?.tags && fill.writable !== false);
  const trackNumber = (canWriteTags && tagNumber(fill?.tags?.trackNumber)) || record.trackNumber;
  const discNumber = (canWriteTags && tagNumber(fill?.tags?.discNumber)) || record.discNumber;
  return { canWriteTags, trackNumber, discNumber };
}

type PreparedPlanItem = {
  item: LibraryFileItem;
  read: Awaited<ReturnType<typeof readIngestSourceMetadata>>;
  record: LibraryFileRecord | null;
  isrcKeys: string[];
  isrcHint: IsrcFillHint | null;
};

function extractIsrcKeys(metadata: IAudioMetadata): string[] {
  const list = Array.isArray(metadata.common.isrcs) ? metadata.common.isrcs : [];
  return [
    ...new Set(list.map((value) => isrcKey(value)).filter((key): key is string => Boolean(key))),
  ];
}

function folderConsensusAlbum(group: PreparedPlanItem[]): string | null {
  if (group.length < 2) return null;
  const albumCounts = new Map<string, number>();
  for (const entry of group) {
    const albumMbid = entry.isrcHint?.albumMbid;
    if (albumMbid) albumCounts.set(albumMbid, (albumCounts.get(albumMbid) ?? 0) + 1);
  }
  const [top, second] = [...albumCounts.entries()].sort((left, right) => right[1] - left[1]);
  if (!top || top[1] < 2 || (second && second[1] === top[1])) return null;
  return top[0];
}

function applyFolderIsrcConsensus(entries: PreparedPlanItem[]) {
  const byGroup = new Map<string, PreparedPlanItem[]>();
  for (const entry of entries) {
    if (!entry.record || !entry.isrcHint?.recordingMbid) continue;
    const albumKey = hasUnknownAlbum(entry.record.albumName)
      ? ""
      : entry.record.albumName.trim().toLowerCase();
    const groupKey = `${path.dirname(entry.item.sourcePath)}\u0000${albumKey}`;
    const list = byGroup.get(groupKey);
    if (list) list.push(entry);
    else byGroup.set(groupKey, [entry]);
  }
  for (const group of byGroup.values()) {
    const albumMbid = folderConsensusAlbum(group);
    if (!albumMbid) continue;
    for (const entry of group) {
      if (entry.isrcHint && !entry.isrcHint.albumMbid) {
        entry.isrcHint = { ...entry.isrcHint, albumMbid };
      }
    }
  }
}

async function prepareIngestBatch(
  operation: LibraryFileOperation,
  batch: LibraryFileItem[],
): Promise<PreparedPlanItem[]> {
  const entries: PreparedPlanItem[] = [];
  const pendingIsrcKeys = new Set<string>();
  for (const item of batch) {
    const read = await readIngestSourceMetadata(item.sourcePath);
    if (!read.ok) {
      entries.push({ item, read, record: null, isrcKeys: [], isrcHint: null });
      continue;
    }
    const record = buildMetadataRecord(
      read.metadata,
      item.sourcePath,
      operation.options.sourcePath,
    );
    const isrcKeys = !hasRecordMbid(record) ? extractIsrcKeys(read.metadata) : [];
    for (const key of isrcKeys) pendingIsrcKeys.add(key);
    entries.push({ item, read, record, isrcKeys, isrcHint: null });
  }
  if (pendingIsrcKeys.size > 0) {
    const lookedUp = await lookupIds([...pendingIsrcKeys]).catch(() => null);
    if (lookedUp && lookedUp.size > 0) {
      for (const entry of entries) {
        if (!entry.isrcKeys.length) continue;
        const hits = entry.isrcKeys
          .map((key) => lookedUp.get(key))
          .filter(
            (
              hit,
            ): hit is {
              trackMbid: string;
              albumMbid: string | null;
              artistMbid: string | null;
            } => typeof hit?.trackMbid === "string" && hit.trackMbid.length > 0,
          );
        const recordings = [...new Set(hits.map((hit) => hit.trackMbid))];
        if (recordings.length === 1 && hits[0]) {
          entry.isrcHint = {
            recordingMbid: hits[0].trackMbid,
            albumMbid: hits[0].albumMbid,
          };
        }
      }
      applyFolderIsrcConsensus(entries);
    }
  }
  return entries;
}

function resolvePlanInputs(
  operation: LibraryFileOperation,
  record: LibraryFileRecord,
  isrcHint: IsrcFillHint | null,
) {
  const hasEmbeddedMbid = hasRecordMbid(record);
  const hasIsrcHint = Boolean(isrcHint?.recordingMbid);
  const canLookupMissingAlbum =
    operation.options.fillTags === true &&
    !hasUnknownArtist(record.artistName) &&
    hasUnknownAlbum(record.albumName) &&
    Boolean(record.title);
  const hasLookupPath = hasEmbeddedMbid || canLookupMissingAlbum || hasIsrcHint;
  return { canLookupMissingAlbum, hasLookupPath };
}

async function planItem(
  operation: LibraryFileOperation,
  plannedTargets: Set<string>,
  albums: TagFillAlbums,
  prepared: PreparedPlanItem,
) {
  const root = resolveDownloadRoot();
  const { item, read, record, isrcHint } = prepared;
  if (!read.ok || !record)
    return read.ok
      ? { status: "skipped", reason: "Aurral could not read this file." }
      : read.result;
  const { canLookupMissingAlbum, hasLookupPath } = resolvePlanInputs(operation, record, isrcHint);
  if (unknownIdentity(record) && !hasLookupPath) {
    return { status: "skipped", reason: unknownIdentityReason(record) };
  }
  const recording = await readRecording(item.sourcePath, read.metadata);
  const { match, fill } = await placeRecord(item, record, read.metadata, albums, recording, {
    root,
    allowTrackLookup: canLookupMissingAlbum,
    fillTags: operation.options.fillTags === true,
    isrcHint,
  });
  const unknownReason = resolveUnknownMatchSkipReason(match, fill, hasLookupPath);
  if (unknownReason) return { status: "skipped", reason: unknownReason };
  const { canWriteTags, trackNumber, discNumber } = resolveIngestPositionAndTagWrite(
    operation,
    record,
    fill,
  );
  return planPlacedTarget({
    operation,
    sourcePath: item.sourcePath,
    root,
    recording,
    record,
    match,
    fill,
    canWriteTags,
    trackNumber,
    discNumber,
    details: {
      artistName: match.artistName,
      albumName: match.albumName,
      title: record.title,
      trackNumber: trackNumber || null,
      existingAlbum: Boolean(match.album),
    },
    plannedTargets,
  });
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
    for (let start = 0; start < batch.length; start += ISRC_PLAN_BATCH) {
      const slice = batch.slice(start, start + ISRC_PLAN_BATCH);
      const prepared = await prepareIngestBatch(operation, slice);
      for (const entry of prepared) {
        updateLibraryFileOperationItem(
          operation.id,
          entry.item.position,
          await planItem(operation, plannedTargets, albums, entry),
        );
        if (Date.now() >= deadline) return false;
      }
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

async function whyKeepLibraryCopy(item: FiledItem, target: string) {
  const { sourcePath: source, targetPath: old } = item;
  if (!(await fileExists(old))) {
    return "The Library copy is missing. Import again to file this one.";
  }
  if (String(await fileStamps(source, old)) !== String(item.details.compared)) {
    return "One of the files changed since the import. Import again to compare them.";
  }
  return target !== old && (await fileExists(target)) ? TAKEN_NAME_REASON : null;
}

// The source stays until the end, so Move links or copies it like the others.
async function placeOverLibraryCopy(
  source: string,
  old: string,
  target: string,
  mode: TransferMode,
) {
  const staged = path.join(
    path.dirname(old),
    `.aurral-replace-${randomUUID()}${path.extname(target)}`,
  );
  try {
    await placeFile(source, staged, mode === "copy" ? "copy" : "hardlink").catch((error) => {
      if (mode !== "move") throw error;
      return placeFile(source, staged, "copy");
    });
    if (target === old) await fs.rename(staged, target);
    else await placeFile(staged, target, "move");
  } finally {
    await fs.rm(staged, { force: true }).catch(() => {});
  }
}

// The import matched and compared the two files, so a file that changed since
// then is not replaced. The new file is in place before the old one goes, so a stop at any
// point leaves a playable file, and running it again finishes the job.
async function replaceLibraryCopy({ options: { mode } }: LibraryFileOperation, item: FiledItem) {
  const { sourcePath: source, targetPath: old } = item;
  const details = { ...item.details, replaceable: false };
  const renamed = `${old.slice(0, -path.extname(old).length)}${path.extname(source)}`;
  const target = libraryPathKey(renamed) === libraryPathKey(old) ? old : renamed;
  if (!(await fileExists(source))) {
    return { status: "skipped", reason: "The source file is gone.", details };
  }
  if (!(await filesIdentical(source, target).catch(() => false))) {
    const reason = await whyKeepLibraryCopy(item, target);
    if (reason) return { status: "skipped", reason, details };
    try {
      await placeOverLibraryCopy(source, old, target, mode);
    } catch (error) {
      const failure = asAppError(error);
      return {
        status: "failed",
        reason: `Aurral could not replace the Library's copy: ${failure?.code || failure?.message}`,
        details,
      };
    }
  }
  if (target !== old) {
    await fs.rm(old, { force: true });
    commitLibraryMove(old, target);
  }
  await adoptLibraryFileIdentity(target);
  downloadTracker.updateQualityByPath(
    target,
    classifyAudioQuality(await parseFile(target, { duration: true }), target),
  );
  if (mode === "move") await fs.unlink(source);
  await transferSidecars(source, target, mode).catch(() => {});
  return {
    status: "done",
    targetPath: target,
    reason: "Replaced the Library's copy.",
    details: { ...details, ...(target !== old && { relocated: true }) },
  };
}

async function handleExistingTargetFile(
  source: string,
  target: string,
  mode: TransferMode,
  sourceStat: Awaited<ReturnType<typeof fs.lstat>> | null,
) {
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
  return null;
}

async function fileItem(operation: LibraryFileOperation, item: FiledItem, retryOnExist = true) {
  const { mode } = operation.options;
  const source = item.sourcePath;
  const target = item.targetPath;
  const sourceStat = await fs.lstat(source).catch(() => null);
  const targetStat = await fs.lstat(target).catch(() => null);
  if (targetStat) {
    const existingResult = await handleExistingTargetFile(source, target, mode, sourceStat);
    if (existingResult) return existingResult;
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

async function validateIngestItemSafety(item: FiledItem) {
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
  return null;
}

type IngestResult = {
  status: string;
  targetPath?: string;
  reason?: string | null;
  details?: Record<string, unknown>;
};

async function fileIngestItem(
  operation: LibraryFileOperation,
  item: FiledItem,
): Promise<IngestResult> {
  const blocked = await validateIngestItemSafety(item);
  if (blocked) return blocked;
  if (item.details.action === "remove-duplicate") return removeDuplicateSource(item);
  if (item.details.action === "remove-source") return removeKeptSource(item);
  if (item.details.action === "replace-library") return replaceLibraryCopy(operation, item);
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
    ? { ...(await fillTags(item)), details: "details" in result ? result.details : undefined }
    : result;
}

export async function applyIngestItem(operation: LibraryFileOperation, item: FiledItem) {
  const result = await fileIngestItem(operation, item);
  if (
    operation.options.mode !== "move" ||
    (result.status !== "done" && result.status !== "duplicate")
  )
    return result;
  if (!getLibraryMediaFile({ source: "aurral", path: item.sourcePath })) return result;
  const target = result.targetPath ?? item.targetPath;
  if (getLibraryMediaFile({ source: "aurral", path: target })) {
    commitDuplicateRemoval(item.sourcePath, target);
  } else {
    commitLibraryMove(item.sourcePath, target);
  }
  const details = ("details" in result && result.details) || item.details;
  return { ...result, details: { ...details, relocated: true } };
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

type FinishIngestRow = Pick<
  LibraryFileOperationItemsRow,
  "position" | "source_path" | "target_path" | "status" | "details_json"
>;

function keptInSource(details: ReturnType<typeof readItemDetails>) {
  return details === null || details.removable === true;
}

function collectIngestFolderSummary(items: FinishIngestRow[], mode: TransferMode) {
  const folders = new Map<string, Set<string>>();
  const unfiled = new Set<string>();
  const filedFrom = new Map<string, FinishIngestRow[]>();
  let relocated = false;
  for (const item of items) {
    const folder = path.dirname(item.source_path);
    if (item.status === "done") {
      const filed = filedFrom.get(folder) ?? [];
      filed.push(item);
      filedFrom.set(folder, filed);
    }
    const details = readItemDetails(item.details_json);
    const kept = mode === "move" && item.status === "duplicate" && keptInSource(details);
    if (!item.target_path || kept || !["done", "duplicate"].includes(item.status)) {
      unfiled.add(folder);
      continue;
    }
    if (details?.relocated === true) relocated = true;
    const targets = folders.get(folder) ?? new Set<string>();
    targets.add(path.dirname(item.target_path));
    folders.set(folder, targets);
  }
  return { folders, unfiled, filedFrom, relocated };
}

async function transferFolderAlbumArt(
  operationId: number,
  folder: string,
  target: string,
  mode: TransferMode,
  filedItems: FinishIngestRow[],
) {
  const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => []);
  const art: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !ALBUM_IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      continue;
    }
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
  if (!art.length) return;
  for (const item of filedItems) {
    const details = readItemDetails(item.details_json);
    if (details) {
      updateLibraryFileOperationItem(operationId, item.position, { details: { ...details, art } });
    }
  }
}

function updatePostIngestSummary(operation: LibraryFileOperation, items: FinishIngestRow[]) {
  const filed = items.some((item) => item.status === "done");
  const monitor = filed && !operation.summary.monitor && operation.options.monitor !== "none";
  const doubles = filed && !operation.summary.doubles;
  if (!monitor && !doubles && !operation.summary.removingSources && !operation.summary.replacing)
    return;
  updateLibraryFileOperation(operation.id, {
    summary: {
      removingSources: null,
      replacing: null,
      ...(monitor && { monitor: "pending" }),
      ...(doubles && { doubles: "pending" }),
    },
  });
}

// Album art beside the music follows it when the whole folder went to one
// album. A moved folder that is left empty is removed. A source that Move kept
// because the Library already has its track keeps its folder and art.
export async function finishIngest(operation: LibraryFileOperation) {
  const { sourcePath: sourceRoot, mode } = operation.options;
  restoreUnfinishedReview(operation.id);
  const items = db
    .prepare<[number], FinishIngestRow>(
      "SELECT position, source_path, target_path, status, details_json FROM library_file_operation_items WHERE operation_id = ?",
    )
    .all(operation.id);
  const { folders, unfiled, filedFrom, relocated } = collectIngestFolderSummary(items, mode);
  for (const [folder, targets] of folders) {
    const [target] = targets;
    if (!target || targets.size !== 1 || unfiled.has(folder)) continue;
    await transferFolderAlbumArt(operation.id, folder, target, mode, filedFrom.get(folder) || []);
  }
  if (mode === "move") {
    if (relocated) playlistManager.requestPlaylistSync();
    const deepestFirst = [...folders.keys()].sort((left, right) => right.length - left.length);
    for (const folder of deepestFirst) await removeEmptyDirectories(folder, sourceRoot);
  }
  updatePostIngestSummary(operation, items);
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

async function revertDuplicateFiledCopy(
  operation: LibraryFileOperation,
  item: SettledItem,
  targetPath: string | undefined,
  details: NonNullable<ReturnType<typeof readItemDetails>>,
  sidecars: readonly (readonly [string, string])[],
) {
  if (operation.options.mode === "move") {
    if (await fileExists(item.source_path)) return null;
    await placeFile(item.target_path, item.source_path, "move");
    for (const [from, to] of sidecars) await placeFile(from, to, "move").catch(() => {});
    updateLibraryFileOperationItem(operation.id, item.position, {
      status: "duplicate",
      targetPath,
      reason: "The Library already has this track in a different file.",
      details: { ...details, removable: true },
    });
    return [item.target_path, item.source_path];
  }
  await fs.unlink(item.target_path);
  for (const [from] of sidecars) await fs.rm(from, { force: true }).catch(() => {});
  updateLibraryFileOperationItem(operation.id, item.position, {
    status: "duplicate",
    targetPath,
    reason:
      "The Library already had this track in a different file, so Aurral removed the copy it filed.",
  });
  return [item.target_path];
}

// Where a filed copy is the second file of its track on its album, the same
// recording the Library already had, the ingest takes it back out: Copy and
// Hardlink remove it, since the source still has it, and Move returns it to
// the source folder to be offered for removal like any source the Library has.
// On a disk that ignores letter case, the scan can list the filed copy itself under another
// spelling, which is not a second file.
async function takeBackDouble(
  operation: LibraryFileOperation,
  item: SettledItem,
  media: LibraryMediaFilesRow,
  removed: Set<string>,
) {
  const root = resolveDownloadRoot();
  const filedKey = libraryPathKey(item.target_path);
  const others = db
    .prepare<[number, number | null], string>(
      `SELECT path FROM library_media_files
     WHERE track_id = ? AND album_id IS ? AND source = 'aurral' AND available = 1
     ORDER BY id`,
    )
    .pluck()
    .all(media.track_id, media.album_id)
    .filter(
      (other) =>
        libraryPathKey(other) !== filedKey && !removed.has(other) && isPathInsideRoot(other, root),
    );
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
  if (verdict.reason || !verdict.targetPath) return null;
  const sidecars = (details.sidecars || []).map(
    (extension: string) =>
      [
        `${item.target_path.slice(0, -path.extname(item.target_path).length)}${extension}`,
        `${item.source_path.slice(0, -path.extname(item.source_path).length)}${extension}`,
      ] as const,
  );
  const reverted = await revertDuplicateFiledCopy(
    operation,
    item,
    verdict.targetPath,
    details,
    sidecars,
  );
  if (reverted) {
    removed.add(item.target_path);
    if (details.relocated === true) {
      commitDuplicateRemoval(item.target_path, verdict.targetPath);
    }
  }
  return reverted;
}

async function monitorTracks(operation: LibraryFileOperation, placed: Placed[]) {
  const albumIds = new Set(placed.map(({ media }) => media.album_id).filter(Boolean));
  const monitorAlbumTrack = db.prepare<[number, number]>(
    "UPDATE library_album_tracks SET monitored = 1 WHERE album_id = ? AND track_id = ?",
  );
  const monitorAllTrackLinks = db.prepare<[number]>(
    "UPDATE library_album_tracks SET monitored = 1 WHERE track_id = ?",
  );
  db.transaction(() => {
    for (const { media } of placed) {
      if (media.album_id != null) monitorAlbumTrack.run(media.album_id, media.track_id);
      else monitorAllTrackLinks.run(media.track_id);
    }
  })();
  invalidateLibraryQueryCache({ persistedGenres: false });
  if (operation.options.monitor === "albums") {
    const { libraryManager } = await import("../libraryManager.ts");
    const { isLibraryFailure } = await import("../library/shared.ts");
    for (const albumId of albumIds) {
      const result = await libraryManager.setAlbumMonitoring(albumId, { monitored: true });
      if (isLibraryFailure(result)) {
        logger.warn("library-files", "Ingest could not monitor an album", {
          albumId,
          reason: result.error,
        });
      }
    }
  }
}

async function settleIngestDoubles(operation: LibraryFileOperation, placed: Placed[]) {
  const removed = new Set<string>();
  const changed: string[] = [];
  const art = new Map<string, Map<string, string>>();
  let relocated = false;
  for (const entry of placed) {
    try {
      const taken = await takeBackDouble(operation, entry.item, entry.media, removed);
      if (!taken) continue;
      changed.push(...taken);
      const folder = path.dirname(entry.item.target_path);
      const images = art.get(folder) || new Map<string, string>();
      const details = readItemDetails(entry.item.details_json);
      if (details?.relocated === true) relocated = true;
      for (const name of details?.art || []) {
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
  if (relocated) playlistManager.requestPlaylistSync();
  for (const [folder, images] of art) {
    await takeBackAlbumArt(folder, images, operation.options.mode);
  }
  updateLibraryFileOperation(operation.id, { summary: { doubles: "checked" } });
  await rescan(changed, { includeReadOnly: operation.options.mode === "move" });
  return placed.filter(({ item }) => !removed.has(item.target_path));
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
    placed = await settleIngestDoubles(operation, placed);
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
