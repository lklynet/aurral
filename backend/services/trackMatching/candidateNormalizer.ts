import { isOwnKey } from "../../../lib/ownKey.ts";
// Canonical candidate-track model and provider result normalization.
//
// Different download sources expose very different evidence. The normalizer
// keeps only what a source actually provides and
// never fabricates values.

import { foldDiacritics, getNormalizedText } from "../providers/metadataRanking.ts";
import { isSilenceTrack } from "./titleText.ts";

export const SOURCE_CAPABILITIES = {
  deemix: {
    structuredArtist: true,
    structuredAlbum: true,
    structuredDuration: true,
    providerTrackId: true,
    filename: false,
    directoryContext: false,
    releaseContext: false,
  },
  ytdlp: {
    structuredArtist: false,
    structuredAlbum: false,
    structuredDuration: true,
    providerTrackId: true,
    uploaderChannel: true,
    filename: false,
    directoryContext: false,
    releaseContext: false,
  },
  soulseek: {
    structuredArtist: false,
    structuredAlbum: false,
    structuredDuration: false,
    providerTrackId: false,
    filename: true,
    directoryContext: true,
    advertisedDuration: true,
    releaseContext: false,
  },
  plugin: {
    structuredArtist: true,
    structuredAlbum: true,
    structuredDuration: true,
    providerTrackId: true,
    filename: false,
    directoryContext: false,
    releaseContext: false,
  },
  usenet: {
    structuredArtist: false,
    structuredAlbum: false,
    structuredDuration: false,
    providerTrackId: false,
    filename: true,
    filenameMayBeUnavailablePreDownload: true,
    releaseContext: true,
    directoryContext: true,
  },
};

type SourceCapabilities = {
  structuredArtist: boolean;
  structuredAlbum: boolean;
  structuredDuration: boolean;
  providerTrackId: boolean;
  filename: boolean;
  directoryContext: boolean;
  releaseContext: boolean;
  uploaderChannel?: boolean;
  advertisedDuration?: boolean;
  filenameMayBeUnavailablePreDownload?: boolean;
};

const DEFAULT_CAPABILITIES: SourceCapabilities = Object.freeze({
  structuredArtist: false,
  structuredAlbum: false,
  structuredDuration: false,
  providerTrackId: false,
  filename: false,
  directoryContext: false,
  releaseContext: false,
});

export function getCapabilities(source?: string): SourceCapabilities {
  const key = String(source || "")
    .toLowerCase()
    .replace(/^plugin:.*/, "plugin");
  return (
    (isOwnKey(SOURCE_CAPABILITIES, key) ? SOURCE_CAPABILITIES[key] : undefined) || {
      ...DEFAULT_CAPABILITIES,
    }
  );
}

export function cleanText(value: unknown) {
  return String(value ?? "").trim() || null;
}

function positiveNumber(value: unknown) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function readDurationMs(value: unknown) {
  if (value == null) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  return Math.round(number);
}

export function getPathParts(filePath: unknown) {
  return String(filePath || "")
    .split(/[\\/]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function getFileName(filePath: unknown) {
  const text = String(filePath || "");
  let end = text.length;
  while (end > 0) {
    while (end > 0 && (text[end - 1] === "/" || text[end - 1] === "\\")) end -= 1;
    if (end === 0) return "";
    let start = end;
    while (start > 0 && text[start - 1] !== "/" && text[start - 1] !== "\\") start -= 1;
    const segment = text.slice(start, end).trim();
    if (segment) return segment;
    end = start;
  }
  return "";
}

export function getFileExtension(filePath: unknown) {
  const fileName = getFileName(filePath);
  const dot = fileName.lastIndexOf(".");
  if (dot <= 0) return "";
  return fileName.slice(dot).toLowerCase();
}

export function getFileBaseName(filePath: unknown) {
  const fileName = getFileName(filePath);
  const dot = fileName.lastIndexOf(".");
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

export type RawCandidate = {
  file?: unknown;
  path?: unknown;
  filename?: unknown;
  title?: unknown;
  durationMs?: unknown;
  durationSec?: unknown;
  length?: unknown;
  artists?: unknown;
  artistName?: unknown;
  artist?: unknown;
  format?: unknown;
  ext?: unknown;
  bitrate?: unknown;
  bitRate?: unknown;
  bitDepth?: unknown;
  sampleRate?: unknown;
  album?: unknown;
  albumName?: unknown;
  year?: unknown;
  trackNumber?: unknown;
  track?: unknown;
  discNumber?: unknown;
  disc?: unknown;
  recordingMbid?: unknown;
  trackMbid?: unknown;
  releaseMbid?: unknown;
  id?: unknown;
  guid?: unknown;
  user?: unknown;
  channel?: unknown;
  uploader?: unknown;
  uploaderId?: unknown;
  speed?: unknown;
  slots?: unknown;
  locked?: unknown;
  isLocked?: unknown;
  url?: unknown;
  downloadUrl?: unknown;
};

type NormalizeOptions = {
  capabilities?: Partial<SourceCapabilities>;
  parseFilename?: boolean;
  knownArtistNames?: string[];
};

export type CandidateTrack<Raw extends RawCandidate = RawCandidate> = NonNullable<
  ReturnType<typeof normalizeCandidate<Raw>>
> & {
  sizeBytes?: number;
};

const LOSSLESS_EXTENSIONS = new Set([".flac", ".alac", ".ape", ".wav", ".aiff", ".aif", ".wv"]);
const LOSSY_EXTENSIONS = new Set([".mp3", ".aac", ".m4a", ".ogg", ".oga", ".opus", ".wma"]);
// Real Soulseek listings put every real lossless file
// above 77 kbit/s and every real lossy file at 16 kbit/s or more. Generated
// silence, truncated shares, and game stems sit below these floors.
const MIN_KBPS = { lossless: 48, lossy: 12 };

function resolveAudioCompressionKind(lossless: boolean | null, extension: string) {
  if (lossless === true || (lossless == null && LOSSLESS_EXTENSIONS.has(extension))) {
    return "lossless" as const;
  }
  if (lossless === false || LOSSY_EXTENSIONS.has(extension)) {
    return "lossy" as const;
  }
  return null;
}

// The encoded bitrate of a file whose size cannot hold music of its length,
// or null. A ".m4a" may hold ALAC, so it gets the lossy floor unless
// `lossless` says what the file holds. A track MusicBrainz titles
// "[silence]" is digital silence on the release, and its real file is tiny.
export function implausibleBitrateKbps({
  path: filePath,
  lossless = null,
  sizeBytes,
  durationMs,
  trackTitle = null,
}: {
  path?: unknown;
  lossless?: boolean | null;
  sizeBytes?: unknown;
  durationMs?: unknown;
  trackTitle?: unknown;
}) {
  if (isSilenceTrack(trackTitle)) return null;
  const kind = resolveAudioCompressionKind(lossless, getFileExtension(filePath));
  const size = positiveNumber(sizeBytes);
  const duration = positiveNumber(durationMs);
  if (!kind || !size || !duration) return null;
  const kbps = (size * 8) / duration;
  return kbps < MIN_KBPS[kind] ? kbps : null;
}

const SCENE_ARTIST_JOINER = /\s+(?:feat|ft|featuring|and|with|x)\s+/u;

function matchesKnownSceneArtist(artist: string, known: string[]) {
  const normalized = getNormalizedText(artist);
  if (!normalized) return false;
  if (known.includes(normalized)) return true;
  return normalized.split(SCENE_ARTIST_JOINER).some((part) => known.includes(part.trim()));
}

export function splitSceneArtistTitle(text: string, names: string[]) {
  if (!text.includes("-") || /\s/u.test(text)) return null;
  const known = names.map(getNormalizedText).filter(Boolean);
  if (known.length === 0) return null;
  const label = text.replaceAll("_", " ");
  for (let dash = label.indexOf("-"); dash !== -1; dash = label.indexOf("-", dash + 1)) {
    const artist = label.slice(0, dash).trim();
    const title = label.slice(dash + 1).trim();
    if (artist && title && matchesKnownSceneArtist(artist, known)) return { artist, title };
  }
  return null;
}

// Splits "Artist - Title" style segments. Returns null when the text does not
// look like an artist/title pair.
export function splitArtistTitleSegments(text: string | null | undefined) {
  const segments = String(text || "")
    .split(/\s+(?:-|–|—)\s+/)
    .map((segment) => segment.trim())
    .filter(Boolean);
  return segments.length >= 2 ? segments : null;
}

// Unstructured sources commonly expose "Artist - Title (Descriptor)" in one
// string. The trailing segment is the strongest available claim about the
// track title; the full string stays in `title` for evidence.
export function claimedTitle(title: string | null | undefined) {
  const segments = splitArtistTitleSegments(title);
  if (!segments) return cleanText(title);
  return segments[segments.length - 1];
}

function readArtists(raw: RawCandidate, capabilities: Partial<SourceCapabilities>) {
  if (capabilities.structuredArtist !== true) return [];
  if (Array.isArray(raw.artists)) {
    const names = raw.artists.map((entry) => cleanText(entry)).filter(Boolean);
    if (names.length > 0) return names;
  }
  const artist = cleanText(raw.artistName || raw.artist);
  return artist ? [artist] : [];
}

function readQuality(
  raw: RawCandidate,
  capabilities: Partial<SourceCapabilities>,
  fileExtension?: string,
) {
  const extFallback =
    fileExtension !== undefined
      ? fileExtension.slice(1)
      : getFileExtension(raw.file || raw.path || "").slice(1);
  const format = cleanText(raw.format || raw.ext || extFallback) || null;
  const bitrate = positiveNumber(raw.bitrate ?? raw.bitRate);
  return {
    format: format ? format.toLowerCase() : null,
    bitrate: bitrate ? Math.round(bitrate) : null,
    bitDepth: positiveNumber(raw.bitDepth),
    sampleRate: positiveNumber(raw.sampleRate),
    advertised: Boolean(capabilities.advertisedDuration || format || bitrate),
  };
}

function readCandidateDurationMs(raw: RawCandidate) {
  const fromMs = readDurationMs(raw.durationMs);
  if (fromMs !== null) return fromMs;
  if (positiveNumber(raw.durationSec)) return Math.round(Number(raw.durationSec) * 1000);
  if (positiveNumber(raw.length)) return Math.round(Number(raw.length) * 1000);
  return null;
}

function roundedPositiveOrNull(value: unknown) {
  return positiveNumber(value) ? Math.round(Number(value)) : null;
}

function readCandidateProvider(raw: RawCandidate) {
  return {
    id: cleanText(raw.id || raw.guid),
    uploader: cleanText(raw.user || raw.channel || raw.uploader || raw.uploaderId),
    speed: positiveNumber(raw.speed),
    url: cleanText(raw.url || raw.downloadUrl),
    slots: raw.slots === true || Number(raw.slots) > 0,
    locked: raw.locked === true || raw.isLocked === true,
  };
}

function mergeFilenameArtist(
  artists: (string | null)[],
  filenameArtist: string | null | undefined,
) {
  if (!filenameArtist) return artists;
  const lower = filenameArtist.toLowerCase();
  if (!artists.some((name) => name !== null && name.toLowerCase() === lower)) {
    artists.push(filenameArtist);
  }
  return artists;
}

function readCandidateMetadataFields(raw: RawCandidate) {
  return {
    album: cleanText(raw.album || raw.albumName),
    durationMs: readCandidateDurationMs(raw),
    year: roundedPositiveOrNull(raw.year),
    trackNumber: roundedPositiveOrNull(raw.trackNumber ?? raw.track),
    discNumber: roundedPositiveOrNull(raw.discNumber ?? raw.disc),
    recordingMbid: cleanText(raw.recordingMbid || raw.trackMbid),
    releaseMbid: cleanText(raw.releaseMbid),
  };
}

function readPathComponents(raw: RawCandidate) {
  const filePath = cleanText(raw.file || raw.path || raw.filename);
  if (!filePath) {
    return { filePath: null, fileName: null, baseName: null, directoryPath: null, extension: "" };
  }
  const parts = getPathParts(filePath);
  const fileName = parts.at(-1) ?? null;
  const dot = fileName ? fileName.lastIndexOf(".") : -1;
  const extension = fileName && dot > 0 ? fileName.slice(dot).toLowerCase() : "";
  let baseName: string | null = null;
  if (fileName) {
    baseName = dot > 0 ? fileName.slice(0, dot) : fileName;
  }
  return {
    filePath,
    fileName,
    baseName,
    directoryPath: parts.length > 1 ? parts.slice(0, -1).join("/") : "",
    extension,
  };
}

export function normalizeCandidate<Raw extends RawCandidate = RawCandidate>(
  source: string | undefined,
  raw: Raw,
  options: NormalizeOptions = {},
) {
  const capabilities = options.capabilities || getCapabilities(source);
  const { filePath, fileName, baseName, directoryPath, extension } = readPathComponents(raw);
  const title = cleanText(raw.title) || baseName;
  if (!title) return null;

  const { artist: filenameArtist, title: filenameTitle } = options.parseFilename
    ? parseFilenameArtistTitle(baseName, options.knownArtistNames || [])
    : { artist: null, title: null };
  const artists = mergeFilenameArtist(readArtists(raw, capabilities), filenameArtist);

  return {
    source,
    title,
    cleanedTitle: capabilities.structuredArtist ? title : claimedTitle(title),
    filenameTitle,
    artists,
    ...readCandidateMetadataFields(raw),
    filename: fileName,
    path: filePath,
    quality: readQuality(raw, capabilities, raw.file || raw.path ? extension : undefined),
    provider: readCandidateProvider(raw),
    directoryPath,
    raw,
  };
}

// Parses "Artist - Title" file names using the known artist names as anchors
// so numeric artist names ("50 Cent") survive a leading track number.
export function parseFilenameArtistTitle(
  baseName: string | null | undefined,
  knownArtistNames: (string | null | undefined)[] = [],
) {
  const base = String(baseName || "");
  const stripped = base.replace(/^\s*\d{1,3}(?:\s*[-._)\]]|\s+)/, "").trim();
  const candidates = stripped ? [stripped, base] : [base];

  for (const text of candidates) {
    const segments = splitArtistTitleSegments(text);
    if (!segments) continue;
    const artist = segments[0];
    const match = knownArtistNames.some((name) => {
      const left = foldDiacritics(name).toLowerCase();
      return left && foldDiacritics(artist).toLowerCase() === left;
    });
    if (match || knownArtistNames.length === 0) {
      return { artist, title: segments.slice(1).join(" - ") };
    }
  }
  return { artist: null, title: null };
}
