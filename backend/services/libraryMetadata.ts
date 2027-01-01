import { isRecord } from "../../lib/isRecord.ts";
import { dbHelpers } from "../config/db-sqlite.ts";
import { logger } from "./logger.ts";

interface LibraryImage {
  remoteUrl?: string | null;
  imageUrl?: string | null;
  url?: string | null;
  Url?: string | null;
  coverType?: string | null;
  kind?: string | null;
  CoverType?: string | null;
  [key: string]: unknown;
}

export interface LibraryMetadata {
  id?: string | number | null;
  artistId?: string | number | null;
  monitored?: boolean | null;
  foreignArtistId?: string | null;
  foreignAlbumId?: string | null;
  foreignRecordingId?: string | null;
  foreignTrackId?: string | null;
  librarySource?: string | null;
  images?: LibraryImage[] | null;
  path?: string | null;
  added?: string | null;
  monitorNewItems?: string | null;
  qualityProfile?: { name?: string | null; [key: string]: unknown } | null;
  albumType?: string | null;
  releaseType?: string | null;
  disambiguation?: string | null;
  nativeName?: string | null;
  nativeTitle?: string | null;
  secondaryTypes?: string[];
  edition?: string;
  requestedRelease?: string | null;
  trackList?: { release?: string | null; [key: string]: unknown } | null;
  trackListComplete?: boolean;
  artistAliases?: string[];
  durationMs?: number | null;
  [key: string]: unknown;
}

const nullableString = (value: unknown): string | null | undefined =>
  typeof value === "string" || value === null ? value : undefined;

const nullableId = (value: unknown): string | number | null | undefined =>
  typeof value === "string" || typeof value === "number" || value === null ? value : undefined;

const nullableBool = (value: unknown): boolean | null | undefined =>
  typeof value === "boolean" || value === null ? value : undefined;

const nullableNum = (value: unknown): number | null | undefined =>
  typeof value === "number" || value === null ? value : undefined;

const stringList = (value: unknown): string[] | undefined =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : undefined;

const IMAGE_STRING_KEYS = [
  "remoteUrl",
  "imageUrl",
  "url",
  "Url",
  "coverType",
  "kind",
  "CoverType",
] as const;

function normalizeImage(raw: unknown): LibraryImage | null {
  if (!isRecord(raw)) return null;
  for (const key of IMAGE_STRING_KEYS) {
    if (key in raw) {
      const value = raw[key];
      if (value !== null && typeof value !== "string") raw[key] = undefined;
    }
  }
  return raw;
}

function normalizeImages(value: unknown): LibraryImage[] | null | undefined {
  if (value === null) return null;
  if (!Array.isArray(value)) return undefined;
  const images: LibraryImage[] = [];
  for (const item of value) {
    const normalized = normalizeImage(item);
    if (normalized) images.push(normalized);
  }
  return images;
}

function normalizeNestedName(
  value: unknown,
  field: string,
): Record<string, unknown> | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  if (field in value && value[field] !== null && typeof value[field] !== "string") {
    value[field] = undefined;
  }
  return value;
}

const NULLABLE_STRING_KEY_SET = new Set<string>([
  "foreignArtistId",
  "foreignAlbumId",
  "foreignRecordingId",
  "foreignTrackId",
  "librarySource",
  "path",
  "added",
  "monitorNewItems",
  "albumType",
  "releaseType",
  "disambiguation",
  "nativeName",
  "nativeTitle",
  "requestedRelease",
]);

const METADATA_NORMALIZERS: Record<string, (value: unknown) => unknown> = {
  id: nullableId,
  artistId: nullableId,
  monitored: nullableBool,
  images: normalizeImages,
  qualityProfile: (value) => normalizeNestedName(value, "name"),
  secondaryTypes: stringList,
  edition: (value) => (typeof value === "string" ? value : undefined),
  trackList: (value) => normalizeNestedName(value, "release"),
  trackListComplete: (value) => (typeof value === "boolean" ? value : undefined),
  artistAliases: stringList,
  durationMs: nullableNum,
};

function normalizeMetadataFields(obj: Record<string, unknown>): LibraryMetadata {
  for (const key of Object.keys(obj)) {
    if (NULLABLE_STRING_KEY_SET.has(key)) {
      obj[key] = nullableString(obj[key]);
      continue;
    }
    const normalize = METADATA_NORMALIZERS[key];
    if (normalize) obj[key] = normalize(obj[key]);
  }
  return obj;
}

export const readLibraryMetadata = (text: string | null | undefined): LibraryMetadata | null => {
  if (!text || text === "{}") return text === "{}" ? {} : null;
  const value = dbHelpers.parseJSON(text);
  if (value == null) return null;
  if (!isRecord(value)) {
    logger.warn("database", "Ignored stored data Aurral can't read", {
      source: "library metadata",
      issue: "Expected an object",
    });
    return null;
  }
  return normalizeMetadataFields(value);
};

export const readRawLibraryMetadata = (
  text: string | null | undefined,
): Record<string, unknown> => {
  if (!text || text === "{}") return {};
  const value = dbHelpers.parseJSON(text);
  return isRecord(value) ? value : {};
};
