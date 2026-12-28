import type { IAudioMetadata, ICommonTagsResult, TagPatch } from "music-metadata/node";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { chmod, chown, copyFile, realpath, rename, stat, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";

let musicMetadataNodeReady: Promise<typeof import("music-metadata/node")> | undefined;
const loadMusicMetadataNode = () => (musicMetadataNodeReady ??= import("music-metadata/node"));
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { tagValues } from "../../lib/artistCredit.ts";
import { UUID_REGEX } from "../../lib/uuid.ts";
import type { NormalizedRelease, NormalizedTrack } from "./providers/metadataMappers.ts";
export const AURRAL_IDENTITY_TAG = "AURRAL_IDS";
const AURRAL_IDENTITY_PREFIX = `${AURRAL_IDENTITY_TAG}=`;
type TagFieldValue = string | number | boolean | string[] | null | undefined;

// ID3 serialization rejects a text frame that carries a NUL, and a NUL can reach
// Aurral through a tag an uploader left behind. Drop the byte so the rest of the
// tags are still written.
const stripNulls = (value: string) => value.replace(/\0\uFEFF?/g, "");
const text = (value: unknown) => stripNulls(value == null ? "" : String(value)).trim();
const first = (values: unknown) => text(Array.isArray(values) ? values[0] : values);
const positive = (value: unknown) => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
};
const toEntryList = (value: unknown): readonly unknown[] => {
  if (Array.isArray(value)) return value;
  return text(value) ? [value] : [];
};
const list = (value: unknown) =>
  toEntryList(value)
    .flatMap((entry) => String(entry).split(";"))
    .map(text)
    .filter(Boolean);
const texts = (value: unknown) =>
  (Array.isArray(value) ? value : [value]).map(text).filter(Boolean);

const FIELDS = {
  title: "title",
  artist: "artist",
  artists: "artists",
  albumArtist: "albumArtist",
  album: "album",
  year: "year",
  trackNumber: "trackNumber",
  discNumber: "discNumber",
  genres: "genres",
  artistMbid: "mbArtistId",
  albumArtistMbid: "mbAlbumArtistId",
  releaseGroupMbid: "mbReleaseGroupId",
  releaseMbid: "mbReleaseId",
  recordingMbid: "mbRecordingId",
  trackTotal: "trackTotal",
  discTotal: "discTotal",
  date: "date",
  releaseCountry: "releaseCountry",
  label: "labels",
  media: "media",
  barcode: "barcode",
  catalogNumber: "catalogNumber",
  releaseTrackMbid: "mbReleaseTrackId",
  compilation: "compilation",
  discSubtitle: "discSubtitle",
} as const;
export type AudioTagField = keyof typeof FIELDS;

const isAudioTagField = (field: string): field is AudioTagField => Object.hasOwn(FIELDS, field);

const AUDIO_TAG_FIELDS: AudioTagField[] = Object.keys(FIELDS).filter(isAudioTagField);

export class UnsupportedTagFormatError extends Error {
  declare code: string;

  constructor(filePath: string, kind = "", cause?: Error) {
    const format = kind + (path.extname(filePath) || "this kind of");
    super(`Aurral cannot write tags to ${format} files${cause ? `: ${cause.message}` : ""}`, {
      cause,
    });
    this.code = "TAGS_UNSUPPORTED";
  }
}

function readMp4BoxLength(header: Buffer, remaining: number) {
  const boxSize = header.readUInt32BE(0);
  if (boxSize === 1) return Number(header.readBigUInt64BE(8));
  return boxSize === 0 ? remaining : boxSize;
}

function isFragmentedMp4(filePath: string) {
  const fd = openSync(filePath, "r");
  try {
    const size = fstatSync(fd).size;
    const header = Buffer.alloc(16);
    for (let offset = 0; offset + 8 <= size;) {
      readSync(fd, header, 0, 16, offset);
      const type = header.toString("latin1", 4, 8);
      if (offset === 0 && type !== "ftyp") return false;
      if (type === "moof") return true;
      const length = readMp4BoxLength(header, size - offset);
      if (length < 8) return false;
      offset += length;
    }
    return false;
  } finally {
    closeSync(fd);
  }
}

// music-metadata edits an existing ID3v2.4 tag in place only when its header has
// no flags, an empty revision and no footer. Tag editors set them anyway, and a
// rebuild tags the file where refusing would leave it untagged.
function id3TagNeedsRebuild(filePath: string) {
  const fd = openSync(filePath, "r");
  try {
    const header = Buffer.alloc(10);
    if (readSync(fd, header, 0, header.length, 0) < header.length) return false;
    if (header.subarray(0, 3).toString("latin1") !== "ID3") return false;
    return (
      header.readUInt8(3) === 4 &&
      (header.readUInt8(4) !== 0 || (header.readUInt8(5) & ~0x20) !== 0)
    );
  } finally {
    closeSync(fd);
  }
}

async function readMetadata(filePath: string) {
  if (isFragmentedMp4(filePath)) throw new UnsupportedTagFormatError(filePath, "fragmented ");
  const { parseFile, UnsupportedFileTypeError, CouldNotDetermineFileTypeError } =
    await loadMusicMetadataNode();
  try {
    return await parseFile(filePath, { skipCovers: true });
  } catch (error) {
    if (
      error instanceof UnsupportedFileTypeError ||
      error instanceof CouldNotDetermineFileTypeError
    )
      throw new UnsupportedTagFormatError(filePath);
    throw error;
  }
}
const FIELD_NORMALIZERS: Record<AudioTagField, (value: unknown) => TagFieldValue> = {
  trackNumber: positive,
  discNumber: positive,
  year: positive,
  trackTotal: positive,
  discTotal: positive,
  genres: list,
  artists: texts,
  artistMbid: texts,
  albumArtistMbid: texts,
  label: texts,
  catalogNumber: texts,
  discSubtitle: texts,
  compilation: (value) => (typeof value === "boolean" ? value : undefined),
  title: text,
  artist: text,
  albumArtist: text,
  album: text,
  releaseGroupMbid: text,
  releaseMbid: text,
  recordingMbid: text,
  date: text,
  releaseCountry: text,
  media: text,
  barcode: text,
  releaseTrackMbid: text,
};

function normalize(field: AudioTagField, value: unknown) {
  return FIELD_NORMALIZERS[field](value);
}
function isEmpty(value: unknown) {
  if (typeof value === "boolean") return false;
  return Array.isArray(value) ? value.length === 0 : !value;
}
const UNKNOWN_ARTIST_TAG = /^unknown(?:\s+artist)?$/i;
const UNKNOWN_ALBUM_TAG = /^unknown(?:\s+album)?$/i;

export function isMissingAudioTagValue(field: string, value: unknown) {
  if (isEmpty(value)) return true;
  if (typeof value !== "string") return false;
  if (field === "artist" || field === "albumArtist") return UNKNOWN_ARTIST_TAG.test(value);
  if (field === "album") return UNKNOWN_ALBUM_TAG.test(value);
  return false;
}
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

function readFields(metadata: IAudioMetadata) {
  const c = metadata.common;
  return {
    title: first(c.title),
    artist: first(c.artist),
    artists: texts(c.artists),
    albumArtist: first(c.albumArtist),
    album: first(c.album),
    year: positive(c.year),
    trackNumber: positive(c.trackNumber),
    discNumber: positive(c.discNumber),
    genres: list(c.genres),
    artistMbid: texts(c.mbArtistId),
    albumArtistMbid: texts(c.mbAlbumArtistId),
    releaseGroupMbid: first(c.mbReleaseGroupId),
    releaseMbid: first(c.mbReleaseId),
    recordingMbid: first(c.mbRecordingId),
    trackTotal: positive(c.trackTotal),
    discTotal: positive(c.discTotal),
    date: first(c.date),
    releaseCountry: first(c.releaseCountry),
    label: texts(c.labels),
    media: first(c.media),
    barcode: first(c.barcode),
    catalogNumber: texts(c.catalogNumber),
    releaseTrackMbid: first(c.mbReleaseTrackId),
    compilation: typeof c.compilation === "boolean" ? c.compilation : undefined,
    discSubtitle: texts(c.discSubtitle),
  };
}
function parseIdentity(value: unknown) {
  const raw = text(value);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(
      raw.startsWith(AURRAL_IDENTITY_PREFIX) ? raw.slice(AURRAL_IDENTITY_PREFIX.length) : raw,
    );
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readIdentity(metadata: IAudioMetadata) {
  for (const tags of Object.values(metadata.native)) {
    for (const tag of tags) {
      if (tag.id.split(":").at(-1)?.toUpperCase() === AURRAL_IDENTITY_TAG)
        return parseIdentity(tag.value);
    }
  }
  return null;
}
function isRedundantSoloArtistsChange(
  field: AudioTagField,
  current: Record<string, TagFieldValue>,
  values: Record<string, TagFieldValue>,
  wanted: TagFieldValue,
) {
  return (
    field === "artists" &&
    isEmpty(current.artists) &&
    same(wanted, [text(values.artist) || current.artist])
  );
}

function clearMismatchedReleasePair(
  changes: Record<string, TagFieldValue>,
  current: Record<string, TagFieldValue>,
  values: Record<string, TagFieldValue>,
) {
  if (values.releaseGroupMbid && current.releaseMbid && !values.releaseMbid) {
    changes.releaseMbid = null;
  }
  if (values.releaseMbid && current.releaseGroupMbid && !values.releaseGroupMbid) {
    changes.releaseGroupMbid = null;
  }
}

// Changes only the fields Aurral has a value for. The exception is the release
// pair: uploaders name different releases, and media servers split an album by
// them. Files placed under an album carry its release and release group or none.
function planChanges(
  current: Record<string, TagFieldValue>,
  values: Record<string, TagFieldValue>,
  fillOnly: boolean,
) {
  const changes: Record<string, TagFieldValue> = {};
  for (const field of AUDIO_TAG_FIELDS) {
    if (values[field] == null) continue;
    const wanted = normalize(field, values[field]);
    if (isEmpty(wanted) || same(wanted, current[field])) continue;
    // Aurral can represent a solo credit without writing a redundant artist list.
    if (isRedundantSoloArtistsChange(field, current, values, wanted)) continue;
    if (fillOnly && !isMissingAudioTagValue(field, current[field])) continue;
    changes[field] = wanted;
  }
  if (!fillOnly) clearMismatchedReleasePair(changes, current, values);
  return changes;
}

// TXXX descriptions mapped into music-metadata's common model, so upgrades
// don't re-write mapped or cleared values through native.
const MAPPED_ID3_TXXX = new Set([
  "acoustid fingerprint",
  "acoustid id",
  "acoustid_id",
  "albumartists",
  "artists",
  "asin",
  "barcode",
  "catalogid",
  "catalognumber",
  "director",
  "discogs_album_artists",
  "discogs_artist_id",
  "discogs_artist_name",
  "discogs_artists",
  "discogs_catalog",
  "discogs_country",
  "discogs_date",
  "discogs_label",
  "discogs_label_id",
  "discogs_master_release_id",
  "discogs_rating",
  "discogs_release_id",
  "discogs_released",
  "discogs_votes",
  "disctotal",
  "gapless",
  "hdvideo",
  "isrc",
  "itunes_cddb_1",
  "license",
  "longdescription",
  "mp3gain_album_minmax",
  "mp3gain_minmax",
  "mp3gain_undo",
  "musicbrainz album artist id",
  "musicbrainz album id",
  "musicbrainz album release country",
  "musicbrainz album status",
  "musicbrainz album type",
  "musicbrainz artist id",
  "musicbrainz composer id",
  "musicbrainz disc id",
  "musicbrainz original album id",
  "musicbrainz original artist id",
  "musicbrainz release group id",
  "musicbrainz release track id",
  "musicbrainz trm id",
  "musicbrainz work id",
  "musicip puid",
  "musicmagic fingerprint",
  "notes",
  "originalyear",
  "performer",
  "performer:instrument",
  "releasecountry",
  "replaygain_album_gain",
  "replaygain_album_peak",
  "replaygain_album_range",
  "replaygain_reference_loudness",
  "replaygain_track_gain",
  "replaygain_track_gain_ratio",
  "replaygain_track_peak",
  "replaygain_track_peak_ratio",
  "replaygain_track_range",
  "script",
  "showmovement",
  "stik",
  "style",
  "technician",
  "tracktotal",
  "tvepisode",
  "tvepisodeid",
  "tvnetwork",
  "tvseason",
  "tvshow",
  "tvshowsort",
  "work",
  "writer",
]);

const ID3_LANGUAGE = /^[a-zA-Z]{3}$/;

function cleanNested(value: unknown): unknown {
  if (typeof value === "string") return value.includes("\0") ? stripNulls(value) : value;
  if (Array.isArray(value)) return value.map(cleanNested);
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, cleanNested(entry)]),
    );
  }
  return value;
}

function cleanLanguageEntry(value: unknown) {
  const cleaned = cleanNested(value);
  if (
    cleaned &&
    typeof cleaned === "object" &&
    "language" in cleaned &&
    (typeof cleaned.language !== "string" || !ID3_LANGUAGE.test(cleaned.language))
  ) {
    return Object.fromEntries(Object.entries(cleaned).filter(([key]) => key !== "language"));
  }
  return cleaned;
}

function cleanLegacyArrayEntry(
  entry: unknown,
  cleanObject: (value: unknown) => unknown,
): unknown[] {
  if (typeof entry !== "string") return [cleanObject(entry)];
  return entry.includes("\0") ? tagValues(entry) : [entry];
}

// ID3v2.3 multi-value frames from editors like Mp3tag carry raw NUL/BOM bytes in
// common text fields, and legacy COMM/USLT frames often carry empty or malformed
// 3-byte language codes. A tempo or original year that isn't a number reads as
// NaN. ID3v2.4 serialization rejects all of them.
function cleanLegacyCommon(common: ICommonTagsResult): TagPatch {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(common)) {
    if (value === undefined || typeof value === "function" || Number.isNaN(value)) continue;
    if (typeof value === "string") {
      const clean = value.includes("\0") ? tagValues(value)[0] : value;
      if (clean !== undefined) cleaned[key] = clean;
    } else if (Array.isArray(value)) {
      const cleanObject = key === "comments" || key === "lyrics" ? cleanLanguageEntry : cleanNested;
      const items = value.flatMap((entry) => cleanLegacyArrayEntry(entry, cleanObject));
      if (items.length) cleaned[key] = items;
    } else {
      cleaned[key] = cleanNested(value);
    }
  }
  return cleaned;
}

// TXXX descriptions written by Aurral's common patch fields, used to avoid
// resurrecting a replaced or cleared ID3v2.2 TXX tag through native.
const PATCH_TXXX_FIELDS: readonly [keyof TagPatch, readonly string[]][] = [
  ["artists", ["artists", "discogs_artists", "discogs_artist_name"]],
  ["albumArtists", ["albumartists", "discogs_album_artists"]],
  ["genres", ["style"]],
  ["mbArtistId", ["musicbrainz artist id"]],
  ["mbAlbumArtistId", ["musicbrainz album artist id"]],
  ["mbReleaseGroupId", ["musicbrainz release group id", "musicbrainz album id"]],
  ["mbReleaseId", ["musicbrainz album id", "musicbrainz release group id"]],
  ["mbReleaseTrackId", ["musicbrainz release track id"]],
  ["releaseCountry", ["musicbrainz album release country", "releasecountry"]],
  ["barcode", ["barcode"]],
  ["catalogNumber", ["catalognumber"]],
  ["trackTotal", ["tracktotal", "totaltracks"]],
  ["discTotal", ["disctotal", "totaldiscs"]],
];

function parseLegacyTxxxTag(tag: IAudioMetadata["native"][string][number]) {
  if (typeof tag.value !== "string") return null;
  if (tag.id.startsWith("TXXX:")) {
    return { desc: stripNulls(tag.id.slice(5)), raw: tag.value, isV22: false };
  }
  if (tag.id !== "TXX") return null;
  const separator = tag.value.indexOf("\0");
  if (separator <= 0) return null;
  return {
    desc: tag.value.slice(0, separator).replace(/^\uFEFF/, ""),
    raw: tag.value.slice(separator + 1),
    isV22: true,
  };
}

function isSkippedLegacyTxxx(
  parsed: NonNullable<ReturnType<typeof parseLegacyTxxxTag>>,
  lower: string,
  overriddenV22: ReadonlySet<string>,
) {
  if (!lower) return true;
  if (!parsed.isV22 && lower === AURRAL_IDENTITY_TAG.toLowerCase()) return true;
  return parsed.isV22 ? overriddenV22.has(lower) : MAPPED_ID3_TXXX.has(lower);
}

function collectOverriddenV22Descriptions(patch: TagPatch) {
  const overridden = new Set<string>();
  for (const [field, descriptions] of PATCH_TXXX_FIELDS) {
    if (patch[field] !== undefined) {
      for (const description of descriptions) overridden.add(description);
    }
  }
  return overridden;
}

function unmappedLegacyTxxx(tags: IAudioMetadata["native"][string], patch: TagPatch) {
  const overriddenV22 = collectOverriddenV22Descriptions(patch);
  const preserved = new Map<string, { key: string; values: string[] }>();
  for (const tag of tags) {
    const parsed = parseLegacyTxxxTag(tag);
    if (!parsed) continue;
    const lower = parsed.desc.toLowerCase();
    if (isSkippedLegacyTxxx(parsed, lower, overriddenV22)) continue;
    const values = parsed.raw.includes("\0") ? tagValues(parsed.raw) : [parsed.raw];
    if (!values.length) continue;
    const existing = preserved.get(lower);
    if (existing) existing.values.push(...values);
    else preserved.set(lower, { key: `TXXX:${parsed.desc}`, values });
  }
  const native: Record<string, string | string[]> = {};
  for (const { key, values } of preserved.values()) {
    const [single] = values;
    native[key] = values.length === 1 && single !== undefined ? single : values;
  }
  return native;
}

const isId3Container = (container: string) =>
  container === "MPEG" || container === "WAVE" || container.startsWith("ADTS/");

function cleanPatchComments(comments: TagPatch["comments"]) {
  if (!Array.isArray(comments)) return undefined;
  return (comments as readonly NonNullable<ICommonTagsResult["comments"]>[number][]).map(
    ({ language, descriptor, text: commentText }) => ({
      ...(descriptor !== undefined && { descriptor: stripNulls(descriptor) }),
      ...(commentText !== undefined && { text: stripNulls(commentText) }),
      ...(language !== undefined && ID3_LANGUAGE.test(language) && { language }),
    }),
  );
}

function buildId3ReplacementPatch(source: IAudioMetadata, patch: TagPatch): TagPatch {
  // A file can carry more than one ID3 tag, such as a v2.3 tag followed by a
  // v2.4 tag. The writer drops user-defined TXXX frames from both, so keep
  // them from every tag the file has.
  const id3Tags = [
    ...(source.native["ID3v2.3"] ?? []),
    ...(source.native["ID3v2.2"] ?? []),
    ...(source.native["ID3v2.4"] ?? []),
  ];
  const native: Record<string, NonNullable<TagPatch["native"]>[string]> = unmappedLegacyTxxx(
    id3Tags,
    patch,
  );
  const identity = readIdentity(source);
  if (identity) native[`TXXX:${AURRAL_IDENTITY_TAG}`] = JSON.stringify(identity);
  for (const [key, value] of Object.entries(patch.native ?? {})) {
    const existing = Object.keys(native).find((k) => k.toLowerCase() === key.toLowerCase());
    if (existing && existing !== key) delete native[existing];
    native[key] = value;
  }
  const comments = cleanPatchComments(patch.comments);
  return { ...cleanLegacyCommon(source.common), ...patch, ...(comments && { comments }), native };
}

// The writer refuses a file another user saved: it cannot open it for writing, or
// cannot give its replacement the same owner. Aurral tagged such files up to 3.1.0
// by tagging a copy it owns and moving that over the original.
function isRefusedForOwner(error: unknown) {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : null;
  if (!cause || !("syscall" in cause) || !("code" in cause)) return false;
  const refusal = `${String(cause.syscall)} ${String(cause.code)}`;
  return refusal === "open EACCES" || refusal === "chown EPERM";
}

type UpdateFile = typeof import("music-metadata/node").updateFile;

async function replaceWithTaggedCopy(
  updateFile: UpdateFile,
  ...[filePath, patch, options]: Parameters<UpdateFile>
) {
  const target = await realpath(filePath);
  const copy = path.join(path.dirname(target), `.${randomUUID()}.tmp`);
  try {
    const { mode, gid } = await stat(target);
    await copyFile(target, copy);
    await updateFile(copy, patch, options);
    await chown(copy, -1, gid).catch((groupError) => {
      // Readers that only have the old group would lose the file.
      if ((mode & 0o044) === 0o040) throw groupError;
    });
    await chmod(copy, mode & 0o7777);
    await rename(copy, target);
  } finally {
    await unlink(copy).catch(() => {});
  }
}

async function updateAudioFile(...args: Parameters<UpdateFile>) {
  const { updateFile } = await loadMusicMetadataNode();
  const [filePath, , options] = args;
  if (options?.dryRun) {
    await updateFile(...args);
    return;
  }
  // The writer changes a hardlinked file in place, which would also change the copy a torrent seeds.
  if ((await stat(filePath)).nlink > 1) {
    await replaceWithTaggedCopy(updateFile, ...args);
    return;
  }
  try {
    await updateFile(...args);
  } catch (error) {
    if (!isRefusedForOwner(error)) throw error;
    await replaceWithTaggedCopy(updateFile, ...args).catch(() => {
      throw error;
    });
  }
}

async function updateTags(
  filePath: string,
  metadata: IAudioMetadata,
  patch: TagPatch,
  dryRun = false,
) {
  const { parseFile, UnsupportedFormatError, UnsupportedFeatureError } =
    await loadMusicMetadataNode();
  try {
    const hasLegacyTag = Boolean(metadata.native["ID3v2.3"] ?? metadata.native["ID3v2.2"]);
    const replaceTag =
      isId3Container(metadata.format.container || "") &&
      (hasLegacyTag || (Boolean(metadata.native["ID3v2.4"]) && id3TagNeedsRebuild(filePath)));
    if (replaceTag) {
      // Actual replacement needs embedded artwork skipped during planning.
      const source = dryRun ? metadata : await parseFile(filePath);
      await updateAudioFile(filePath, buildId3ReplacementPatch(source, patch), {
        replaceId3: true,
        dryRun,
      });
    } else {
      await updateAudioFile(filePath, patch, { dryRun });
    }
  } catch (error) {
    if (error instanceof UnsupportedFormatError || error instanceof UnsupportedFeatureError)
      throw new UnsupportedTagFormatError(filePath, "", error);
    throw error;
  }
}

export async function readAudioTags(filePath: string) {
  const metadata = await readMetadata(filePath);
  // Parsing supports more formats and tag variants than the writer can edit.
  await updateTags(filePath, metadata, {}, true);
  return { ...readFields(metadata), identity: readIdentity(metadata) };
}

export async function readAudioTagsForPlanning(
  filePath: string,
  { probeWritable = true }: { probeWritable?: boolean } = {},
) {
  const metadata = await readMetadata(filePath);
  let unsupportedReason: string | null = null;
  if (probeWritable) {
    try {
      await updateTags(filePath, metadata, {}, true);
    } catch (error) {
      if (error instanceof UnsupportedTagFormatError) {
        unsupportedReason = `${error.message}, so its tags stay as they are.`;
      } else {
        throw error;
      }
    }
  }
  return { ...readFields(metadata), identity: readIdentity(metadata), unsupportedReason };
}

export const writeAudioCover = async (filePath: string, data: Uint8Array, format: string) =>
  updateAudioFile(filePath, {
    picture: [{ data, format, type: "Cover (front)" }],
  });

const PATCH_APPLIERS: Record<AudioTagField, (patch: TagPatch, value: TagFieldValue) => void> = {
  title: (patch, value) => {
    patch.title = value === null ? null : text(value);
  },
  artist: (patch, value) => {
    patch.artist = value === null ? null : text(value);
  },
  artists: (patch, value) => {
    patch.artists = value === null ? null : texts(value);
  },
  albumArtist: (patch, value) => {
    patch.albumArtist = value === null ? null : text(value);
  },
  album: (patch, value) => {
    patch.album = value === null ? null : text(value);
  },
  year: (patch, value) => {
    if (value === null) patch.year = null;
    else patch.date = String(value);
  },
  trackNumber: (patch, value) => {
    patch.trackNumber = value === null ? null : positive(value);
  },
  discNumber: (patch, value) => {
    patch.discNumber = value === null ? null : positive(value);
  },
  genres: (patch, value) => {
    patch.genres = value === null ? null : texts(value);
  },
  artistMbid: (patch, value) => {
    patch.mbArtistId = value === null ? null : texts(value);
  },
  albumArtistMbid: (patch, value) => {
    patch.mbAlbumArtistId = value === null ? null : texts(value);
  },
  releaseGroupMbid: (patch, value) => {
    patch.mbReleaseGroupId = value === null ? null : text(value);
  },
  releaseMbid: (patch, value) => {
    patch.mbReleaseId = value === null ? null : text(value);
  },
  recordingMbid: (patch, value) => {
    patch.mbRecordingId = value === null ? null : text(value);
  },
  trackTotal: (patch, value) => {
    patch.trackTotal = value === null ? null : positive(value);
  },
  discTotal: (patch, value) => {
    patch.discTotal = value === null ? null : positive(value);
  },
  date: (patch, value) => {
    patch.date = value === null ? null : text(value);
  },
  releaseCountry: (patch, value) => {
    patch.releaseCountry = value === null ? null : text(value);
  },
  label: (patch, value) => {
    patch.labels = value === null ? null : texts(value);
  },
  media: (patch, value) => {
    patch.media = value === null ? null : text(value);
  },
  barcode: (patch, value) => {
    patch.barcode = value === null ? null : text(value);
  },
  catalogNumber: (patch, value) => {
    patch.catalogNumber = value === null ? null : texts(value);
  },
  releaseTrackMbid: (patch, value) => {
    patch.mbReleaseTrackId = value === null ? null : text(value);
  },
  compilation: (patch, value) => {
    patch.compilation = value === null ? null : Boolean(value);
  },
  discSubtitle: (patch, value) => {
    patch.discSubtitle = value === null ? null : texts(value);
  },
};

function buildTagPatchFromChanges(
  changes: Record<string, TagFieldValue>,
  changed: AudioTagField[],
) {
  const patch: TagPatch = {};
  for (const field of changed) {
    PATCH_APPLIERS[field](patch, changes[field]);
  }
  return patch;
}

function identityTagPrefix(metadata: IAudioMetadata) {
  const container = metadata.format.container || "";
  const isMp4 =
    !container.startsWith("ADTS/") &&
    (/MPEG-4|M4A|isom|mp4/i.test(container) || Boolean(metadata.native.iTunes));
  if (isMp4) return "----:com.apple.iTunes:";
  return isId3Container(container) ? "TXXX:" : "";
}

function applyIdentityTagPatch(metadata: IAudioMetadata, identity: object, patch: TagPatch) {
  const native: Record<string, string | string[] | null> = {};
  const marker = (value: unknown) => text(value).startsWith(AURRAL_IDENTITY_PREFIX);
  const serialized = JSON.stringify(identity);
  if (!isDeepStrictEqual(JSON.parse(serialized), readIdentity(metadata))) {
    native[identityTagPrefix(metadata) + AURRAL_IDENTITY_TAG] = serialized;
  }
  if (marker(metadata.common.grouping)) patch.grouping = null;
  // Vorbis combines COMMENT and DESCRIPTION in the common model. Edit each native field in place.
  if (!metadata.native.vorbis && metadata.common.comments?.some((c) => marker(c.text))) {
    patch.comments = metadata.common.comments.filter((c) => !marker(c.text));
  }
  for (const [type, tags] of Object.entries(metadata.native)) {
    const fields = type === "vorbis" ? ["COMMENT", "DESCRIPTION"] : ["DESCRIPTION", "TXXX:comment"];
    for (const id of fields) {
      const matching = tags.filter((t) => t.id.toUpperCase() === id.toUpperCase());
      const firstMatch = matching[0];
      if (firstMatch && matching.some((t) => marker(t.value))) {
        native[firstMatch.id] = matching
          .filter((t) => !marker(t.value))
          .map((t) => String(t.value));
      }
    }
  }
  if (Object.keys(native).length) patch.native = { ...patch.native, ...native };
}

function reconcileAlbumArtistAliases(
  metadata: IAudioMetadata,
  patch: TagPatch,
  changed: AudioTagField[],
  targetAlbumArtist: string,
  clearingAlbumArtist: boolean,
) {
  if (!targetAlbumArtist && !clearingAlbumArtist) return;
  const hasVorbisSpaceAlias = metadata.native.vorbis?.some(
    (tag) => tag.id.toUpperCase() === "ALBUM ARTIST",
  );
  if (hasVorbisSpaceAlias) {
    patch.native = { ...patch.native, "ALBUM ARTIST": null };
    if (targetAlbumArtist) patch.albumArtist = targetAlbumArtist;
    if (!changed.includes("albumArtist")) changed.push("albumArtist");
  }
  const currentAlbumArtists = texts(metadata.common.albumArtists);
  if (
    currentAlbumArtists.length > 0 &&
    (clearingAlbumArtist || (targetAlbumArtist && !same(currentAlbumArtists, [targetAlbumArtist])))
  ) {
    patch.albumArtists = null;
    if (!changed.includes("albumArtist")) changed.push("albumArtist");
  }
}

export function releaseEditionTags(
  release: NormalizedRelease,
  disc: number,
  track: NormalizedTrack | null = null,
) {
  const medium = release.media.find((entry) => entry.position === disc);
  const trackTotal = release.tracks.filter((entry) => (entry.mediumNumber || 1) === disc).length;
  const discTotal = release.media.length;
  const values = {
    trackTotal: trackTotal > 0 ? trackTotal : undefined,
    discTotal: discTotal > 0 ? discTotal : undefined,
    releaseTrackMbid: track && UUID_REGEX.test(track.id) ? track.id : "",
    releaseCountry: release.country[0] ?? "",
    label: release.label,
    media: medium?.format ?? "",
    discSubtitle: medium?.name.trim() ?? "",
  };
  const optional = [
    "releaseTrackMbid",
    "releaseCountry",
    "label",
    "media",
    "discSubtitle",
  ] as const;
  const clear: AudioTagField[] = [
    ...optional.filter((field) => !values[field].length),
    "barcode",
    "catalogNumber",
  ];
  return { values, clear };
}

function resolveTargetAlbumArtist(
  changes: Record<string, TagFieldValue>,
  values: Record<string, TagFieldValue>,
  fillOnly: boolean,
) {
  if (typeof changes.albumArtist === "string") return changes.albumArtist;
  if (!fillOnly && values.albumArtist != null) return text(values.albumArtist);
  return "";
}

// Without a resolved release, keep the source edition unless the destination
// contradicts it. An album-wide track count is not a per-disc total.
function conflictsWithEdition(
  current: ReturnType<typeof readFields>,
  values: Record<string, TagFieldValue>,
) {
  if (current.trackTotal && positive(values.trackNumber) > current.trackTotal) return true;
  if (current.discTotal && positive(values.discNumber) > current.discTotal) return true;
  if (current.releaseMbid && values.releaseMbid) {
    return current.releaseMbid.toLowerCase() !== text(values.releaseMbid).toLowerCase();
  }
  return (["album", "releaseGroupMbid"] as const).some(
    (key) =>
      current[key] && values[key] && current[key].toLowerCase() !== text(values[key]).toLowerCase(),
  );
}

const SOURCE_EDITION_FIELDS: AudioTagField[] = [
  "releaseMbid",
  "releaseGroupMbid",
  "trackTotal",
  "discTotal",
  "releaseTrackMbid",
  "releaseCountry",
  "label",
  "media",
  "barcode",
  "catalogNumber",
  "discSubtitle",
];

function fieldsToClear(
  current: ReturnType<typeof readFields>,
  values: Record<string, TagFieldValue>,
  clear: AudioTagField[],
  unresolvedEdition?: boolean,
) {
  if (!unresolvedEdition || !conflictsWithEdition(current, values)) return clear;
  return [...clear, ...SOURCE_EDITION_FIELDS.filter((field) => isEmpty(values[field]))];
}

type AudioCoverPicture = {
  data: Uint8Array;
  format: string;
};

export async function writeAudioTags(
  filePath: string,
  values: Record<string, TagFieldValue> = {},
  {
    fillOnly = false,
    identity = null,
    clear = [],
    unresolvedEdition,
    cover = null,
  }: {
    fillOnly?: boolean;
    identity?: object | null;
    clear?: AudioTagField[];
    unresolvedEdition?: boolean;
    cover?: AudioCoverPicture | null;
  } = {},
) {
  const metadata = await readMetadata(filePath);
  const current = readFields(metadata);
  const changes = planChanges(current, values, fillOnly);
  for (const field of fieldsToClear(current, values, clear, unresolvedEdition)) {
    if (!isEmpty(current[field])) changes[field] = null;
  }
  const changed = Object.keys(changes).filter(isAudioTagField);
  const patch = buildTagPatchFromChanges(changes, changed);
  const targetAlbumArtist = resolveTargetAlbumArtist(changes, values, fillOnly);
  reconcileAlbumArtistAliases(
    metadata,
    patch,
    changed,
    targetAlbumArtist,
    changes.albumArtist === null,
  );
  if (identity) applyIdentityTagPatch(metadata, identity, patch);
  if (cover) {
    patch.picture = [{ data: cover.data, format: cover.format, type: "Cover (front)" }];
  }
  if (Object.keys(patch).length) await updateTags(filePath, metadata, patch);
  return changed;
}
